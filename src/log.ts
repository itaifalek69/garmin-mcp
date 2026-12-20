// Turn Garmin's very wide activity rows (~4 KB each) into short rows a coach can read a year of at once.

import { pace } from "./fit";

type Raw = Record<string, unknown>;
const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const r = (v: number | undefined, d = 0) => (v === undefined ? undefined : Math.round(v * 10 ** d) / 10 ** d);

const RUN = /run/;
const RIDE = /cycl|bik|ride/;
const STRENGTH = /strength/;

function exercises(a: Raw) {
  const sets = a.summarizedExerciseSets;
  if (!Array.isArray(sets)) return undefined;
  return sets
    .filter((s: Raw) => s && (n(s.sets) ?? 0) > 0)
    .map((s: Raw) => {
      const top = n(s.maxWeight);
      return {
        exercise: String(s.category ?? "UNKNOWN").toLowerCase().replace(/_/g, " "),
        sets: n(s.sets),
        reps: n(s.reps),
        top_kg: top ? r(top / 1000, 1) : undefined, // Garmin stores grams
        volume_kg: n(s.volume) ? r((s.volume as number) / 1000) : undefined,
      };
    });
}

export function trainingLog(raw: unknown[]) {
  const rows = (raw as Raw[]).map((a) => {
    const type = String((a.activityType as Raw | undefined)?.typeKey ?? "unknown");
    const dist = n(a.distance);
    const isStrength = STRENGTH.test(type);
    // Moving time for distance sports; the whole session for the gym (moving time there is only the sets).
    const dur = isStrength ? n(a.duration) : n(a.movingDuration) ?? n(a.duration);
    const km = dist ? dist / 1000 : undefined;
    const row: Record<string, unknown> = {
      id: a.activityId,
      date: String(a.startTimeLocal ?? "").slice(0, 16),
      type,
      name: a.activityName,
      minutes: dur ? r(dur / 60) : undefined,
      km: km && km >= 0.1 ? r(km, 2) : undefined,
      avg_hr: n(a.averageHR),
      max_hr: n(a.maxHR),
      load: r(n(a.activityTrainingLoad)),
      effect: a.trainingEffectLabel ?? undefined,
      aerobic_te: r(n(a.aerobicTrainingEffect), 1),
      anaerobic_te: r(n(a.anaerobicTrainingEffect), 1),
    };
    if (RUN.test(type) && km && dur) {
      row.pace = pace(dur / km);
      const gap = n(a.avgGradeAdjustedSpeed);
      if (gap) row.gap_pace = pace(1000 / gap);
      row.cadence = r(n(a.averageRunningCadenceInStepsPerMinute));
      row.ascent_m = r(n(a.elevationGain));
      row.laps = n(a.lapCount);
      const z = [1, 2, 3, 4, 5].map((i) => n(a[`hrTimeInZone_${i}`]));
      if (z.some((x) => x)) row.hr_zone_min = z.map((x) => r((x ?? 0) / 60));
      row.vo2max = n(a.vO2MaxValue);
    } else if (RIDE.test(type) && km && dur) {
      row.kmh = r(km / (dur / 3600), 1);
      row.avg_power = n(a.avgPower);
    }
    if (isStrength || Array.isArray(a.summarizedExerciseSets)) {
      row.total_sets = n(a.activeSets) ?? n(a.totalSets);
      row.total_reps = n(a.totalReps);
      row.exercises = exercises(a);
    }
    for (const k of Object.keys(row)) if (row[k] === undefined || row[k] === null) delete row[k];
    return row;
  });
  rows.sort((x, y) => String(x.date).localeCompare(String(y.date)));
  return { count: rows.length, note: "Oldest first. Strength weights in kg (Garmin stores grams). km/pace use moving time.", activities: rows };
}
