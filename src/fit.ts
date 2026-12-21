// Lean reader for Garmin activity files (ZIP → FIT) that runs inside a Cloudflare Worker.
//
// It decodes only the messages a coach needs (session, laps, workout steps, strength sets,
// and a few fields of each per-second record) and skips everything else by length, so a one-hour
// run costs a few milliseconds of CPU – the free Workers plan allows 10 ms per request.

import { EXERCISE_CATEGORY, EXERCISE_NAME } from "./exercises";

const FIT_EPOCH = 631065600; // 1989-12-31T00:00:00Z in Unix seconds

const MSG_SESSION = 18;
const MSG_LAP = 19;
const MSG_RECORD = 20;
const MSG_WORKOUT_STEP = 27;
const MSG_SET = 225;

const INTENSITY = ["active", "rest", "warmup", "cooldown", "recovery", "interval", "other"];
const LAP_TRIGGER = ["manual", "time", "distance", "position_start", "position_lap", "position_waypoint", "position_marked", "session_end", "fitness_equipment"];

// ---------------------------------------------------------------------------- ZIP

/** Return the first .fit entry of a ZIP archive (or the input itself if it already is a FIT file). */
export async function fitFromDownload(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.length >= 12 && bytes[8] === 0x2e && bytes[9] === 0x46 && bytes[10] === 0x49 && bytes[11] === 0x54) return bytes; // ".FIT"
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Prefer the central directory: local headers may carry zero sizes (data descriptor flag).
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("Download is neither a FIT file nor a ZIP archive");
  const entries = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  for (let e = 0; e < entries; e++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const compSize = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const localOff = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (!name.toLowerCase().endsWith(".fit")) continue;

    const lNameLen = dv.getUint16(localOff + 26, true);
    const lExtraLen = dv.getUint16(localOff + 28, true);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const data = bytes.subarray(start, start + compSize);
    if (method === 0) return data;
    if (method === 8) {
      const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    }
    throw new Error(`Unsupported ZIP compression method ${method}`);
  }
  throw new Error("No .fit file found in the activity download");
}

// ---------------------------------------------------------------------------- FIT decoding

type Field = { num: number; size: number; base: number };
type Def = { global: number; little: boolean; fields: Field[]; devSize: number; total: number; wanted: boolean; rec?: RecLayout };
type Slot = { off: number; f: Field } | undefined;
type RecLayout = { ts: Slot; dist: Slot; hr: Slot; alt: Slot; altEnh: Slot; spd: Slot; spdEnh: Slot };
type Msg = Record<number, number | string | number[] | undefined>;

const WANTED = new Set([MSG_SESSION, MSG_LAP, MSG_RECORD, MSG_WORKOUT_STEP, MSG_SET]);

/** uint16 array field (set.category / set.category_subtype), invalid entries dropped. */
function readU16Array(dv: DataView, off: number, f: Field, little: boolean): number[] | undefined {
  const out: number[] = [];
  for (let i = 0; i + 2 <= f.size; i += 2) {
    const v = dv.getUint16(off + i, little);
    if (v !== 0xffff) out.push(v);
  }
  return out.length ? out : undefined;
}

function readValue(dv: DataView, bytes: Uint8Array, off: number, f: Field, little: boolean): number | string | undefined {
  switch (f.base) {
    case 0x00: case 0x02: case 0x0a: case 0x0d: { const v = dv.getUint8(off); return v === 0xff || (f.base === 0x0a && v === 0) ? undefined : v; }
    case 0x01: { const v = dv.getInt8(off); return v === 0x7f ? undefined : v; }
    case 0x84: case 0x8b: { if (f.size < 2) return undefined; const v = dv.getUint16(off, little); return v === 0xffff || (f.base === 0x8b && v === 0) ? undefined : v; }
    case 0x83: { if (f.size < 2) return undefined; const v = dv.getInt16(off, little); return v === 0x7fff ? undefined : v; }
    case 0x86: case 0x8c: { if (f.size < 4) return undefined; const v = dv.getUint32(off, little); return v === 0xffffffff || (f.base === 0x8c && v === 0) ? undefined : v; }
    case 0x85: { if (f.size < 4) return undefined; const v = dv.getInt32(off, little); return v === 0x7fffffff ? undefined : v; }
    case 0x88: { if (f.size < 4) return undefined; const v = dv.getFloat32(off, little); return Number.isFinite(v) ? v : undefined; }
    case 0x89: { if (f.size < 8) return undefined; const v = dv.getFloat64(off, little); return Number.isFinite(v) ? v : undefined; }
    case 0x07: {
      let end = off;
      while (end < off + f.size && bytes[end] !== 0) end++;
      const s = new TextDecoder().decode(bytes.subarray(off, end));
      return s || undefined;
    }
    default: return undefined; // 64-bit ints etc. – not needed here
  }
}

/** Per-second samples as columns (NaN = missing): time (FIT s), distance m, HR, altitude m, speed m/s. */
export type Records = { t: number[]; d: number[]; hr: number[]; alt: number[]; spd: number[] };
export type FitData = { sessions: Msg[]; laps: Msg[]; steps: Msg[]; sets: Msg[]; records: Records };

export function decodeFit(bytes: Uint8Array, opts: { records?: boolean } = {}): FitData {
  const wantRecords = opts.records !== false;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: FitData = { sessions: [], laps: [], steps: [], sets: [], records: { t: [], d: [], hr: [], alt: [], spd: [] } };
  let fileStart = 0;

  // A download can hold several chained FIT files; read them all.
  while (fileStart + 12 <= bytes.length) {
    const headerSize = bytes[fileStart];
    const dataSize = dv.getUint32(fileStart + 4, true);
    if (bytes[fileStart + 8] !== 0x2e || bytes[fileStart + 9] !== 0x46) break;
    let p = fileStart + headerSize;
    const end = Math.min(bytes.length, p + dataSize);
    const defs: (Def | undefined)[] = new Array(16);
    let lastTs = 0;

    while (p < end) {
      const h = bytes[p++];
      if ((h & 0x80) === 0 && (h & 0x40) !== 0) {
        // Definition message
        const local = h & 0x0f;
        const little = bytes[p + 1] === 0;
        const global = little ? dv.getUint16(p + 2, true) : dv.getUint16(p + 2, false);
        const n = bytes[p + 4];
        p += 5;
        const fields: Field[] = [];
        let total = 0;
        for (let i = 0; i < n; i++, p += 3) {
          const f = { num: bytes[p], size: bytes[p + 1], base: bytes[p + 2] };
          fields.push(f);
          total += f.size;
        }
        let devSize = 0;
        if (h & 0x20) {
          const nd = bytes[p++];
          for (let i = 0; i < nd; i++, p += 3) devSize += bytes[p + 1];
        }
        const d: Def = { global, little, fields, devSize, total: total + devSize, wanted: WANTED.has(global) && (wantRecords || global !== MSG_RECORD) };
        if (global === MSG_RECORD && d.wanted) {
          const at = (num: number): Slot => {
            let off = 0;
            for (const f of fields) { if (f.num === num) return { off, f }; off += f.size; }
            return undefined;
          };
          d.rec = { ts: at(253), dist: at(5), hr: at(3), alt: at(2), altEnh: at(78), spd: at(6), spdEnh: at(73) };
        }
        defs[local] = d;
        continue;
      }

      // Data message (normal or compressed-timestamp header)
      let local: number;
      let compressedTs: number | undefined;
      if (h & 0x80) {
        local = (h >> 5) & 0x03;
        const offset = h & 0x1f;
        let ts = (lastTs & ~0x1f) + offset;
        if (offset < (lastTs & 0x1f)) ts += 0x20;
        compressedTs = lastTs = ts;
      } else {
        local = h & 0x0f;
      }
      const def = defs[local];
      if (!def) throw new Error(`FIT: data message for undefined local type ${local} at byte ${p - 1}`);
      if (!def.wanted) { p += def.total; continue; }

      if (def.rec) {
        const L = def.rec, lt = def.little;
        const get = (sl: Slot) => (sl ? readValue(dv, bytes, p + sl.off, sl.f, lt) as number | undefined : undefined);
        let ts = get(L.ts);
        if (ts !== undefined) lastTs = ts; else ts = compressedTs;
        const rc = out.records;
        rc.t.push(ts ?? NaN);
        const dist = get(L.dist); rc.d.push(dist === undefined ? NaN : dist / 100);
        const hr = get(L.hr); rc.hr.push(hr ?? NaN);
        const alt = get(L.altEnh) ?? get(L.alt); rc.alt.push(alt === undefined ? NaN : alt / 5 - 500);
        const spd = get(L.spdEnh) ?? get(L.spd); rc.spd.push(spd === undefined ? NaN : spd / 1000);
        p += def.total;
        continue;
      }

      const msg: Msg = {};
      let q = p;
      const isSet = def.global === MSG_SET;
      for (const f of def.fields) {
        msg[f.num] = isSet && (f.num === 7 || f.num === 8) && (f.base === 0x84 || f.base === 0x8b)
          ? readU16Array(dv, q, f, def.little)
          : readValue(dv, bytes, q, f, def.little);
        q += f.size;
      }
      p += def.total;
      if (typeof msg[253] === "number") lastTs = msg[253] as number;
      else if (compressedTs !== undefined) msg[253] = compressedTs;

      if (def.global === MSG_LAP) out.laps.push(msg);
      else if (def.global === MSG_SESSION) out.sessions.push(msg);
      else if (isSet) out.sets.push(msg);
      else out.steps.push(msg);
    }
    fileStart = end + 2; // skip file CRC
  }
  return out;
}

// ---------------------------------------------------------------------------- summarising

const num = (v: unknown) => (typeof v === "number" ? v : undefined);
const r1 = (v: number | undefined) => (v === undefined ? undefined : Math.round(v * 10) / 10);
const iso = (fitTs: number | undefined) => (fitTs === undefined ? undefined : new Date((fitTs + FIT_EPOCH) * 1000).toISOString());

/** Seconds per km → "m:ss". */
export function pace(secPerKm: number | undefined): string | undefined {
  if (!secPerKm || !Number.isFinite(secPerKm) || secPerKm <= 0 || secPerKm > 3600) return undefined;
  const s = Math.round(secPerKm);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function speedOf(m: Msg, enhanced: number, plain: number) {
  const v = num(m[enhanced]) ?? num(m[plain]);
  return v === undefined ? undefined : v / 1000;
}

/** Running cadence in FIT is strides/min; report steps/min like Garmin Connect does. */
function cadenceSpm(m: Msg, cadenceField: number, fractionalField: number, isRun: boolean) {
  const c = num(m[cadenceField]);
  if (c === undefined) return undefined;
  const v = c + (num(m[fractionalField]) ?? 0) / 128;
  return Math.round(isRun ? v * 2 : v);
}

export type ActivitySplits = ReturnType<typeof summarise>;

export function summarise(fit: FitData, opts: { kmSplits?: boolean } = {}) {
  const s = fit.sessions[0] ?? {};
  const sport = num(s[5]);
  const isRun = sport === 1 || sport === 11; // running, walking
  const stepNames = new Map<number, { name?: string; intensity?: string }>();
  for (const st of fit.steps) {
    const idx = num(st[254]);
    if (idx !== undefined) stepNames.set(idx, { name: st[0] as string | undefined, intensity: INTENSITY[num(st[7]) ?? -1] });
  }

  const laps = fit.laps.map((l, i) => {
    const dist = num(l[9]) !== undefined ? (l[9] as number) / 100 : undefined;
    const timer = num(l[8]) !== undefined ? (l[8] as number) / 1000 : undefined;
    const speed = speedOf(l, 110, 13);
    const step = num(l[71]) !== undefined ? stepNames.get(l[71] as number) : undefined;
    return {
      lap: i + 1,
      type: INTENSITY[num(l[23]) ?? 0] ?? "active",
      workout_step: step?.name,
      trigger: LAP_TRIGGER[num(l[24]) ?? -1],
      distance_m: dist === undefined ? undefined : Math.round(dist),
      time_s: timer === undefined ? undefined : Math.round(timer),
      pace_per_km: isRun ? pace(speed ? 1000 / speed : dist && timer ? timer / (dist / 1000) : undefined) : undefined,
      speed_kmh: !isRun && speed ? r1(speed * 3.6) : undefined,
      avg_hr: num(l[15]),
      max_hr: num(l[16]),
      cadence_spm: cadenceSpm(l, 17, 80, isRun),
      avg_power_w: num(l[19]),
      ascent_m: num(l[21]),
      descent_m: num(l[22]),
    };
  });

  const result: Record<string, unknown> = {
    sport: sport === 1 ? "running" : sport,
    start: iso(num(s[2])),
    distance_km: num(s[9]) !== undefined ? r1((s[9] as number) / 100000) : undefined,
    moving_time_s: num(s[8]) !== undefined ? Math.round((s[8] as number) / 1000) : undefined,
    elapsed_time_s: num(s[7]) !== undefined ? Math.round((s[7] as number) / 1000) : undefined,
    avg_hr: num(s[16]),
    max_hr: num(s[17]),
    lap_count: laps.length,
    laps,
  };

  if (opts.kmSplits !== false && fit.records.t.length > 1) {
    result.km_splits = kmSplits(fit.records);
    result.hr_drift = hrDrift(fit.records);
  }
  return result;
}

/** Per-kilometre splits from the per-second records, excluding paused time. */
function kmSplits(R: Records) {
  const splits: { km: number; time_s: number; pace_per_km?: string; avg_hr?: number; ascent_m: number; descent_m: number }[] = [];
  let kmStartDist = 0, kmTime = 0, hrSum = 0, hrN = 0, up = 0, down = 0;
  let pt = NaN, pd = NaN, refAlt = NaN; // refAlt: last altitude that counted (2 m hysteresis against GPS/baro noise)
  const close = (km: number, distKm: number) => {
    splits.push({ km, time_s: Math.round(kmTime), pace_per_km: pace(kmTime / distKm), avg_hr: hrN ? Math.round(hrSum / hrN) : undefined, ascent_m: Math.round(up), descent_m: Math.round(down) });
    kmTime = 0; hrSum = 0; hrN = 0; up = 0; down = 0;
  };
  for (let i = 0; i < R.t.length; i++) {
    const t = R.t[i], d = R.d[i];
    if (Number.isNaN(t) || Number.isNaN(d)) continue;
    if (!Number.isNaN(pt)) {
      const dt = t - pt, dd = d - pd;
      // Long gaps with little movement are pauses (auto-pause / stopped watch).
      if (dt > 0 && !(dt > 5 && dd < dt * 0.5)) {
        let segStartD = pd, remainingT = dt;
        while (dd > 0 && d >= kmStartDist + 1000) {
          const boundary = kmStartDist + 1000;
          const tPart = remainingT * ((boundary - segStartD) / (d - segStartD));
          kmTime += tPart; remainingT -= tPart; segStartD = boundary;
          close(splits.length + 1, 1);
          kmStartDist = boundary;
        }
        kmTime += remainingT;
      }
    }
    const alt = R.alt[i];
    if (!Number.isNaN(alt)) {
      if (Number.isNaN(refAlt)) refAlt = alt;
      else if (alt - refAlt >= 2) { up += alt - refAlt; refAlt = alt; }
      else if (refAlt - alt >= 2) { down += refAlt - alt; refAlt = alt; }
    }
    if (!Number.isNaN(R.hr[i])) { hrSum += R.hr[i]; hrN++; }
    pt = t; pd = d;
  }
  const lastDist = Number.isNaN(pd) ? 0 : pd - kmStartDist;
  if (lastDist >= 100) close(r1(splits.length + lastDist / 1000)!, lastDist / 1000);
  return splits;
}

/** Aerobic decoupling: change in speed-per-heartbeat from the first to the second half (moving samples only). */
function hrDrift(R: Records) {
  const s: number[] = [], h: number[] = [];
  for (let i = 0; i < R.t.length; i++) if (R.spd[i] > 1 && R.hr[i] > 0) { s.push(R.spd[i]); h.push(R.hr[i]); }
  if (s.length < 600) return undefined; // under ~10 min of steady data: not meaningful
  const half = s.length >> 1;
  const eff = (a: number, b: number) => { let x = 0, y = 0; for (let i = a; i < b; i++) { x += s[i]; y += h[i]; } return x / y; };
  const e1 = eff(0, half), e2 = eff(half, s.length);
  return { decoupling_pct: r1(((e1 - e2) / e1) * 100), note: "Below ~5% on a steady run means good aerobic durability. Not meaningful for interval sessions." };
}

// ---------------------------------------------------------------------------- strength sets

const SET_TYPE = ["rest", "active"];
const UNKNOWN_CATEGORY = 65534;

function exerciseOf(m: Msg): { exercise?: string; category?: string } {
  const cats = Array.isArray(m[7]) ? (m[7] as number[]) : [];
  const subs = Array.isArray(m[8]) ? (m[8] as number[]) : [];
  const c = cats[0];
  if (c === undefined || c === UNKNOWN_CATEGORY) return {};
  const category = EXERCISE_CATEGORY[c] ?? `category ${c}`;
  const sub = subs[0];
  const name = sub === undefined ? undefined : EXERCISE_NAME[c]?.[sub];
  return { exercise: name || category, category };
}

const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;

/**
 * Every set of a strength activity as the watch recorded it: active sets with reps, weight and exercise,
 * and the rest periods between them, with HR from the per-second records.
 */
export function strengthSets(fit: FitData) {
  const s = fit.sessions[0] ?? {};
  const sessionStart = num(s[2]);
  const stepNames = new Map<number, string>();
  for (const st of fit.steps) {
    const idx = num(st[254]);
    if (idx !== undefined && typeof st[0] === "string") stepNames.set(idx, st[0]);
  }

  const R = fit.records;
  // HR over [from, to] in FIT seconds; records are in time order.
  let cursor = 0;
  const hrIn = (from: number, to: number) => {
    while (cursor > 0 && R.t[cursor - 1] >= from) cursor--;
    while (cursor < R.t.length && !(R.t[cursor] >= from)) cursor++;
    let sum = 0, n = 0, max = 0, first: number | undefined, last: number | undefined;
    for (let i = cursor; i < R.t.length && R.t[i] <= to; i++) {
      const hr = R.hr[i];
      if (Number.isNaN(hr)) continue;
      sum += hr; n++; if (hr > max) max = hr;
      first ??= hr; last = hr;
    }
    return n ? { avg: Math.round(sum / n), max, first, last } : undefined;
  };

  const raw = fit.sets
    .map((m) => {
      const durS = num(m[0]) !== undefined ? (m[0] as number) / 1000 : undefined;
      const end = num(m[254]);
      const start = num(m[6]) ?? (end !== undefined && durS !== undefined ? end - durS : undefined);
      return { m, start, durS };
    })
    .sort((a, b) => (a.start ?? 0) - (b.start ?? 0));

  const sets = raw.map(({ m, start, durS }) => {
    const type = SET_TYPE[num(m[5]) ?? -1] ?? "unknown";
    const hr = start !== undefined && durS !== undefined ? hrIn(start, start + durS) : undefined;
    const row: Record<string, unknown> = {
      type,
      at: start !== undefined && sessionStart !== undefined ? mmss(Math.max(0, start - sessionStart)) : undefined,
      start: iso(start),
      duration_s: durS === undefined ? undefined : Math.round(durS),
    };
    if (type === "active") {
      const step = num(m[11]);
      Object.assign(row, {
        ...exerciseOf(m),
        workout_step: step === undefined ? undefined : stepNames.get(step),
        reps: num(m[3]),
        weight_kg: num(m[4]) !== undefined ? r1((m[4] as number) / 16) : undefined,
        avg_hr: hr?.avg,
        max_hr: hr?.max,
      });
    } else if (hr) {
      Object.assign(row, { hr_start: hr.first, hr_end: hr.last });
    }
    return row;
  });

  // Attach the rest that follows each active set, and number the active sets.
  let setNo = 0;
  for (let i = 0; i < sets.length; i++) {
    if (sets[i].type !== "active") continue;
    sets[i] = { set: ++setNo, ...sets[i] };
    // The rest after the last set is usually just the time until the watch was stopped, so it is left out.
    const next = sets[i + 1];
    const moreSets = sets.slice(i + 2).some((y) => y.type === "active");
    if (next?.type === "rest" && moreSets) sets[i].rest_after_s = next.duration_s;
  }

  // Group consecutive active sets of the same exercise.
  const exercises: { exercise: string; sets: number; reps: (number | null)[]; weight_kg: (number | null)[]; rest_after_s: (number | null)[] }[] = [];
  for (const row of sets) {
    if (row.type !== "active") continue;
    const name = String(row.workout_step ?? row.exercise ?? "unknown");
    let g = exercises[exercises.length - 1];
    if (!g || g.exercise !== name) exercises.push((g = { exercise: name, sets: 0, reps: [], weight_kg: [], rest_after_s: [] }));
    g.sets++;
    g.reps.push((row.reps as number | undefined) ?? null);
    g.weight_kg.push((row.weight_kg as number | undefined) ?? null);
    g.rest_after_s.push((row.rest_after_s as number | undefined) ?? null);
  }

  const active = sets.filter((x) => x.type === "active");
  const rests = active.map((x) => x.rest_after_s as number | undefined).filter((x): x is number => x !== undefined);
  const restTotal = rests.reduce((a, x) => a + x, 0);
  for (const row of sets) for (const k of Object.keys(row)) if (row[k] === undefined) delete row[k];

  return {
    sport: num(s[5]),
    start: iso(sessionStart),
    elapsed_time_s: num(s[7]) !== undefined ? Math.round((s[7] as number) / 1000) : undefined,
    avg_hr: num(s[16]),
    max_hr: num(s[17]),
    active_sets: active.length,
    total_reps: active.reduce((a, x) => a + ((x.reps as number | undefined) ?? 0), 0),
    avg_rest_s: rests.length ? Math.round(restTotal / rests.length) : undefined,
    note:
      "Exercise names and reps come from the watch's automatic detection unless the user edited them, so check them " +
      "against the user's own log. weight_kg is whatever was entered on the watch or in Garmin Connect (0 or missing = none entered). " +
      "rest_after_s is the rest period that followed that set; 'at' is minutes:seconds from the start of the activity.",
    exercises,
    sets,
  };
}
