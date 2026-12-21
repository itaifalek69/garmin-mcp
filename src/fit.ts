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
const MSG_TIME_IN_ZONE = 216;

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
type RecLayout = { ts: Slot; dist: Slot; hr: Slot; alt: Slot; altEnh: Slot; spd: Slot; spdEnh: Slot; extra?: [keyof RecordExtras, Slot, number][] };
type Msg = Record<number, number | string | number[] | undefined>;

const WANTED = new Set([MSG_SESSION, MSG_LAP, MSG_RECORD, MSG_WORKOUT_STEP, MSG_SET, MSG_TIME_IN_ZONE]);

/** Optional per-second columns, decoded only when asked for (they cost CPU). Field number and divisor. */
const RECORD_EXTRAS = {
  cad: [4, 1], // cadence (strides/min for running) – fractional part added from field 53
  pwr: [7, 1], // W
  vo: [39, 10], // vertical oscillation, mm
  gct: [41, 10], // ground contact (stance) time, ms
  vr: [83, 100], // vertical ratio, %
  gctBal: [84, 100], // ground contact balance, % left
  stepLen: [85, 10], // mm
  resp: [108, 100], // breaths/min
  temp: [13, 1], // °C
} as const;
export type RecordExtras = { -readonly [K in keyof typeof RECORD_EXTRAS]: number[] } & { fcad: number[] };

function baseSize(base: number) {
  switch (base) {
    case 0x00: case 0x01: case 0x02: case 0x0a: case 0x0d: return 1;
    case 0x83: case 0x84: case 0x8b: return 2;
    case 0x85: case 0x86: case 0x88: case 0x8c: return 4;
    case 0x89: case 0x8e: case 0x8f: case 0x90: return 8;
    default: return 0;
  }
}

/** A field value; numeric fields that hold several elements come back as arrays (invalid entries dropped). */
function readField(dv: DataView, bytes: Uint8Array, off: number, f: Field, little: boolean): number | string | number[] | undefined {
  const bs = baseSize(f.base);
  if (bs === 0 || f.size <= bs) return readValue(dv, bytes, off, f, little);
  const out: number[] = [];
  const one = { num: f.num, size: bs, base: f.base };
  for (let i = 0; i + bs <= f.size; i += bs) {
    const v = readValue(dv, bytes, off + i, one, little);
    if (typeof v === "number") out.push(v);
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
export type Records = { t: number[]; d: number[]; hr: number[]; alt: number[]; spd: number[]; x?: RecordExtras };
export type FitData = { sessions: Msg[]; laps: Msg[]; steps: Msg[]; sets: Msg[]; zones: Msg[]; records: Records };

export function decodeFit(bytes: Uint8Array, opts: { records?: boolean; extras?: boolean } = {}): FitData {
  const wantRecords = opts.records !== false;
  const wantExtras = wantRecords && opts.extras === true;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: FitData = { sessions: [], laps: [], steps: [], sets: [], zones: [], records: { t: [], d: [], hr: [], alt: [], spd: [] } };
  if (wantExtras) {
    out.records.x = { fcad: [] } as unknown as RecordExtras;
    for (const k of Object.keys(RECORD_EXTRAS) as (keyof typeof RECORD_EXTRAS)[]) out.records.x[k] = [];
  }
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
          if (wantExtras) {
            d.rec.extra = (Object.entries(RECORD_EXTRAS) as [keyof typeof RECORD_EXTRAS, readonly [number, number]][])
              .map(([k, [num, div]]) => [k, at(num), div] as [keyof RecordExtras, Slot, number]);
            d.rec.extra.push(["fcad", at(53), 128]);
          }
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
        if (L.extra && rc.x) for (const [k, sl, div] of L.extra) { const v = get(sl); rc.x[k].push(v === undefined ? NaN : v / div); }
        p += def.total;
        continue;
      }

      const msg: Msg = {};
      let q = p;
      for (const f of def.fields) {
        msg[f.num] = readField(dv, bytes, q, f, def.little);
        q += f.size;
      }
      p += def.total;
      if (typeof msg[253] === "number") lastTs = msg[253] as number;
      else if (compressedTs !== undefined) msg[253] = compressedTs;

      if (def.global === MSG_LAP) out.laps.push(msg);
      else if (def.global === MSG_SESSION) out.sessions.push(msg);
      else if (def.global === MSG_SET) out.sets.push(msg);
      else if (def.global === MSG_TIME_IN_ZONE) out.zones.push(msg);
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

const SPORT: Record<number, string> = { 0: "generic", 1: "running", 2: "cycling", 4: "fitness_equipment", 5: "swimming", 10: "training", 11: "walking", 17: "hiking" };
const DURATION = ["time", "distance", "hr_less_than", "hr_greater_than", "calories", "open", "repeat_until_steps_cmplt"];

const scaled = (v: unknown, div: number, digits = 1) => {
  const n = num(v);
  return n === undefined ? undefined : Math.round((n / div) * 10 ** digits) / 10 ** digits;
};

/** Running form and other extras shared by session (field numbers differ) and lap messages. */
function dynamics(m: Msg, f: { vo: number; gct: number; vr: number; bal: number; step: number; resp: number }) {
  const step = scaled(m[f.step], 10000, 2); // 0.1 mm → m
  return {
    vertical_oscillation_cm: scaled(m[f.vo], 100),
    ground_contact_ms: scaled(m[f.gct], 10, 0),
    vertical_ratio_pct: scaled(m[f.vr], 100),
    gct_balance_left_pct: scaled(m[f.bal], 100),
    step_length_m: step,
    respiration_brpm: scaled(m[f.resp], 100),
  };
}

/** Planned duration and target of a workout step, in words a coach reads. */
function stepPlan(st: Msg, isRun: boolean) {
  const dType = num(st[1]), dVal = num(st[2]);
  const tType = num(st[3]), tVal = num(st[4]), lo = num(st[5]), hi = num(st[6]);
  let duration: string | undefined;
  if (dType === 0 && dVal) duration = `${Math.round(dVal / 1000)} s`;
  else if (dType === 1 && dVal) duration = `${Math.round(dVal / 100)} m`;
  else if (dType === 2 && dVal) duration = `until HR < ${dVal > 100 ? dVal - 100 : dVal + "%"}`;
  else if (dType === 3 && dVal) duration = `until HR > ${dVal > 100 ? dVal - 100 : dVal + "%"}`;
  else if (dType === 5) duration = "lap button";
  else if (dType === 6) duration = `repeat from step ${dVal} × ${tVal}`;
  else if (dType === 28 && dVal) duration = `${dVal} reps`;
  else if (dType !== undefined) duration = DURATION[dType] ?? `type ${dType}`;

  let target: string | undefined;
  if (dType !== 6) {
    if (tType === 0) {
      if (lo && hi) target = isRun ? `pace ${pace(1000 / (hi / 1000))}–${pace(1000 / (lo / 1000))}/km` : `${r1((lo / 1000) * 3.6)}–${r1((hi / 1000) * 3.6)} km/h`;
      else if (tVal) target = `speed zone ${tVal}`;
    } else if (tType === 1) {
      if (lo && hi) target = lo > 100 ? `HR ${lo - 100}–${hi - 100}` : `HR ${lo}–${hi}% of max`;
      else if (tVal) target = `HR zone ${tVal}`;
    } else if (tType === 3 && lo && hi) target = `cadence ${lo}–${hi}`;
    else if (tType === 4) {
      if (lo && hi) target = lo > 1000 ? `power ${lo - 1000}–${hi - 1000} W` : `power ${lo}–${hi}% FTP`;
      else if (tVal) target = `power zone ${tVal}`;
    }
  }
  return { duration, target, notes: typeof st[8] === "string" ? st[8] : undefined };
}

/** Minutes in each HR zone (zone 0 = below zone 1) from a time_in_zone message. */
function zoneMinutes(z: Msg | undefined) {
  const t = z?.[2];
  return Array.isArray(t) ? t.map((ms) => r1(ms / 60000)) : undefined;
}

function prune<T extends Record<string, unknown>>(o: T): T {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}

export function summarise(fit: FitData, opts: { kmSplits?: boolean } = {}) {
  const s = fit.sessions[0] ?? {};
  const sport = num(s[5]);
  const isRun = sport === 1 || sport === 11; // running, walking
  const steps = new Map<number, { name?: string; intensity?: string; duration?: string; target?: string; notes?: string }>();
  for (const st of fit.steps) {
    const idx = num(st[254]);
    if (idx !== undefined) steps.set(idx, { name: st[0] as string | undefined, intensity: INTENSITY[num(st[7]) ?? -1], ...stepPlan(st, isRun) });
  }
  const lapZones = new Map<number, Msg>();
  let sessionZones: Msg | undefined;
  for (const z of fit.zones) {
    if (num(z[0]) === MSG_LAP && num(z[1]) !== undefined) lapZones.set(z[1] as number, z);
    else if (num(z[0]) === MSG_SESSION) sessionZones ??= z;
  }

  const laps = fit.laps.map((l, i) => {
    const dist = num(l[9]) !== undefined ? (l[9] as number) / 100 : undefined;
    const timer = num(l[8]) !== undefined ? (l[8] as number) / 1000 : undefined;
    const speed = speedOf(l, 110, 13);
    const step = num(l[71]) !== undefined ? steps.get(l[71] as number) : undefined;
    return prune({
      lap: i + 1,
      type: INTENSITY[num(l[23]) ?? 0] ?? "active",
      workout_step: step?.name,
      planned: step && (step.duration || step.target) ? prune({ duration: step.duration, target: step.target }) : undefined,
      trigger: LAP_TRIGGER[num(l[24]) ?? -1],
      distance_m: dist === undefined ? undefined : Math.round(dist),
      time_s: timer === undefined ? undefined : Math.round(timer),
      pace_per_km: isRun ? pace(speed ? 1000 / speed : dist && timer ? timer / (dist / 1000) : undefined) : undefined,
      speed_kmh: !isRun && speed ? r1(speed * 3.6) : undefined,
      avg_hr: num(l[15]),
      max_hr: num(l[16]),
      hr_zone_min: zoneMinutes(lapZones.get(num(l[254]) ?? i)),
      cadence_spm: cadenceSpm(l, 17, 80, isRun),
      avg_power_w: num(l[19]),
      ascent_m: num(l[21]),
      descent_m: num(l[22]),
      ...prune(dynamics(l, { vo: 77, gct: 79, vr: 118, bal: 119, step: 120, resp: 136 })),
    });
  });

  const boundaries = sessionZones?.[6];
  const result: Record<string, unknown> = prune({
    sport: sport === undefined ? undefined : SPORT[sport] ?? sport,
    start: iso(num(s[2])),
    distance_km: num(s[9]) !== undefined ? r1((s[9] as number) / 100000) : undefined,
    moving_time_s: num(s[8]) !== undefined ? Math.round((s[8] as number) / 1000) : undefined,
    elapsed_time_s: num(s[7]) !== undefined ? Math.round((s[7] as number) / 1000) : undefined,
    avg_hr: num(s[16]),
    max_hr: num(s[17]),
    avg_cadence_spm: cadenceSpm(s, 18, 92, isRun),
    avg_power_w: num(s[20]),
    ascent_m: num(s[22]),
    aerobic_te: scaled(s[24], 10),
    anaerobic_te: scaled(s[137], 10),
    training_load: scaled(s[168], 65536, 0),
    avg_temperature_c: num(s[57]),
    feel_0_100: num(s[192]),
    rpe_0_10: scaled(s[193], 10),
    ...prune(dynamics(s, { vo: 89, gct: 91, vr: 132, bal: 133, step: 134, resp: 169 })),
    hr_zone_min: zoneMinutes(sessionZones),
    hr_zone_upper_bpm: Array.isArray(boundaries) ? boundaries : undefined,
    workout_steps: steps.size
      ? [...steps.entries()].sort((a, b) => a[0] - b[0]).map(([idx, st]) => prune({ step: idx, name: st.name, intensity: st.intensity, duration: st.duration, target: st.target, notes: st.notes }))
      : undefined,
    lap_count: laps.length,
    laps,
  });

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

// ---------------------------------------------------------------------------- per-second stream

const MAX_STREAM_ROWS = 720;

/**
 * The per-second data averaged into fixed time buckets, as compact columns: elapsed time, distance, pace,
 * HR, cadence, power, altitude and (when the watch or a HRM-Pro/RD pod records them) running dynamics.
 */
export function activityStream(fit: FitData, intervalS: number) {
  const R = fit.records;
  const x = R.x;
  const s = fit.sessions[0] ?? {};
  const isRun = num(s[5]) === 1 || num(s[5]) === 11;
  const t0 = R.t.find((t) => !Number.isNaN(t));
  if (t0 === undefined) return { note: "This activity has no per-second records." };
  const span = (R.t[R.t.length - 1] ?? t0) - t0;
  const interval = Math.max(intervalS, Math.ceil(span / MAX_STREAM_ROWS));

  type Col = { name: string; get: (i: number) => number; fmt: (v: number) => number | string | null };
  const r = (d: number) => (v: number) => Math.round(v * 10 ** d) / 10 ** d;
  const cols: Col[] = [
    { name: "hr", get: (i) => R.hr[i], fmt: r(0) },
    { name: isRun ? "pace_per_km" : "speed_kmh", get: (i) => R.spd[i], fmt: (v) => (isRun ? pace(v > 0.3 ? 1000 / v : undefined) ?? null : r(1)(v * 3.6)) },
    { name: "altitude_m", get: (i) => R.alt[i], fmt: r(0) },
  ];
  if (x) {
    cols.push(
      { name: "cadence_spm", get: (i) => (Number.isNaN(x.cad[i]) ? NaN : (x.cad[i] + (Number.isNaN(x.fcad[i]) ? 0 : x.fcad[i])) * (isRun ? 2 : 1)), fmt: r(0) },
      { name: "power_w", get: (i) => x.pwr[i], fmt: r(0) },
      { name: "ground_contact_ms", get: (i) => x.gct[i], fmt: r(0) },
      { name: "vertical_oscillation_cm", get: (i) => x.vo[i] / 10, fmt: r(1) },
      { name: "vertical_ratio_pct", get: (i) => x.vr[i], fmt: r(1) },
      { name: "step_length_m", get: (i) => x.stepLen[i] / 1000, fmt: r(2) },
      { name: "respiration_brpm", get: (i) => x.resp[i], fmt: r(0) },
      { name: "temperature_c", get: (i) => x.temp[i], fmt: r(0) },
    );
  }

  const rows: (number | string | null)[][] = [];
  let i = 0;
  while (i < R.t.length) {
    if (Number.isNaN(R.t[i])) { i++; continue; }
    const bucket = Math.floor((R.t[i] - t0) / interval);
    const sums = cols.map(() => 0), ns = cols.map(() => 0);
    let lastD = NaN;
    for (; i < R.t.length && (Number.isNaN(R.t[i]) || Math.floor((R.t[i] - t0) / interval) === bucket); i++) {
      cols.forEach((c, k) => { const v = c.get(i); if (!Number.isNaN(v)) { sums[k] += v; ns[k]++; } });
      if (!Number.isNaN(R.d[i])) lastD = R.d[i];
    }
    rows.push([mmss(bucket * interval), Number.isNaN(lastD) ? null : Math.round(lastD / 10) / 100, ...cols.map((c, k) => (ns[k] ? c.fmt(sums[k] / ns[k]) : null))]);
  }

  // Drop columns the device never recorded.
  const names = ["elapsed", "distance_km", ...cols.map((c) => c.name)];
  const keep = names.map((_, k) => k < 2 || rows.some((row) => row[k] !== null));
  return {
    interval_s: interval,
    note: "Each row averages one interval. elapsed is minutes:seconds from the first record and includes pauses; distance_km is the distance at the end of the interval.",
    columns: names.filter((_, k) => keep[k]),
    rows: rows.map((row) => row.filter((_, k) => keep[k])),
  };
}
