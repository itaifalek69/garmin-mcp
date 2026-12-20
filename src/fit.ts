// Lean reader for Garmin activity files (ZIP → FIT) that runs inside a Cloudflare Worker.
//
// It decodes only the messages a coach needs (session, laps, workout steps, and a few
// fields of each per-second record) and skips everything else by length, so a one-hour
// run costs a few milliseconds of CPU – the free Workers plan allows 10 ms per request.

const FIT_EPOCH = 631065600; // 1989-12-31T00:00:00Z in Unix seconds

const MSG_SESSION = 18;
const MSG_LAP = 19;
const MSG_RECORD = 20;
const MSG_WORKOUT_STEP = 27;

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
type Msg = Record<number, number | string | undefined>;

const WANTED = new Set([MSG_SESSION, MSG_LAP, MSG_RECORD, MSG_WORKOUT_STEP]);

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
export type FitData = { sessions: Msg[]; laps: Msg[]; steps: Msg[]; records: Records };

export function decodeFit(bytes: Uint8Array, opts: { records?: boolean } = {}): FitData {
  const wantRecords = opts.records !== false;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: FitData = { sessions: [], laps: [], steps: [], records: { t: [], d: [], hr: [], alt: [], spd: [] } };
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
      for (const f of def.fields) {
        msg[f.num] = readValue(dv, bytes, q, f, def.little);
        q += f.size;
      }
      p += def.total;
      if (typeof msg[253] === "number") lastTs = msg[253] as number;
      else if (compressedTs !== undefined) msg[253] = compressedTs;

      if (def.global === MSG_LAP) out.laps.push(msg);
      else if (def.global === MSG_SESSION) out.sessions.push(msg);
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
