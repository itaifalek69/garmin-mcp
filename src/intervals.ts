import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Env } from "./env";

// Intervals.icu (https://intervals.icu): an official Garmin Training API partner. Workouts planned here are
// sent to the Garmin Connect calendar, and from there to the watch, by Intervals.icu itself once the user ticks
// "Upload planned workouts" in Intervals.icu's Garmin settings. It uploads the next 7 days, every day.
// API: https://intervals.icu/api-docs.html. Auth is HTTP Basic with the user name "API_KEY".
const BASE_URL = "https://intervals.icu/api/v1";

export class IntervalsError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

function config(env: Env): { auth: string; athlete: string } {
  const key = env.INTERVALS_API_KEY?.trim();
  const athlete = env.INTERVALS_ATHLETE_ID?.trim() || "0"; // "0" means "the athlete who owns this key"
  if (!key) {
    throw new IntervalsError(500, "INTERVALS_API_KEY secret is not set. Create a key in Intervals.icu (Settings > Developer Settings) and add it to the Worker's secrets.");
  }
  return { auth: "Basic " + btoa(`API_KEY:${key}`), athlete: encodeURIComponent(athlete) };
}

type Query = Record<string, string | number | boolean | undefined>;

async function call(env: Env, method: string, path: string, query: Query = {}, body?: unknown): Promise<unknown> {
  const { auth, athlete } = config(env);
  const url = new URL(BASE_URL + path.replace("{athlete}", athlete));
  for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, String(v));
  const res = await fetch(url, {
    method,
    headers: { Accept: "application/json", Authorization: auth, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = (await res.text()).slice(0, 300);
    const hint = res.status === 401 || res.status === 403 ? " Check INTERVALS_API_KEY and INTERVALS_ATHLETE_ID." : "";
    throw new IntervalsError(res.status, `Intervals.icu ${res.status} for ${method} ${url.pathname}: ${text}${hint}`);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const round = (n: unknown, d = 1) => (typeof n === "number" && Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : undefined);

function text(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 1) ?? "null" }] };
}

function failure(err: unknown) {
  const message = err instanceof IntervalsError ? err.message : `Unexpected error: ${(err as Error)?.message ?? err}`;
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

/** The parts of a planned event worth showing: what will reach the watch and whether Intervals parsed the steps. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function eventRow(e: any) {
  const steps = e?.workout_doc?.steps;
  return {
    id: e.id,
    date: e.start_date_local,
    type: e.type,
    category: e.category,
    name: e.name,
    external_id: e.external_id ?? undefined,
    planned_minutes: round((e.moving_time ?? e.workout_doc?.duration) / 60, 0),
    planned_km: round((e.distance ?? e.workout_doc?.distance) / 1000, 2),
    planned_load: e.icu_training_load ?? undefined,
    parsed_steps: Array.isArray(steps) ? steps.length : undefined,
    description: e.description ?? undefined,
  };
}

/** The athlete's Run sport settings (threshold pace in m/s, LTHR), or undefined if there are none. */
async function runSettings(env: Env): Promise<{ id: number; threshold_pace?: number; lthr?: number } | undefined> {
  const all = (await call(env, "GET", "/athlete/{athlete}/sport-settings")) as unknown[] | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (all ?? []).find((s: any) => Array.isArray(s?.types) && s.types.includes("Run")) as never;
}

const secPerKm = (mps: number) => {
  const s = Math.round(1000 / mps);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}/km`;
};

function shiftDate(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const WORKOUT_SYNTAX =
  "Write the steps in Intervals.icu workout text, one step per line starting with '- ', sections separated by a blank line. " +
  "Durations: 10m, 90s, 1h; distances: 400mtr, 1km, 2.5km (bare 'm' means minutes). Repeats: a line like '6x' or 'Main set 6x' " +
  "above the repeated steps. Targets: absolute pace '4:10/km Pace' or a range '4:05-4:15/km Pace', '%' of threshold pace " +
  "('95-100% Pace'), pace zones ('Z2 Pace'), HR zones ('Z2 HR') or % of LTHR ('85-90% LTHR'). Text before the duration is the " +
  "step cue shown on the watch. Example:\n" +
  "Warm-up\n- 15m Z2 HR\n\nMain set 6x\n- 800mtr 3:40/km Pace\n- 2m Z1 HR\n\nCool-down\n- 10m Z2 HR\n" +
  "Pace targets only reach Garmin when a Run threshold pace is set in Intervals.icu (see intervals_set_run_threshold); " +
  "without it Intervals.icu silently drops them, so this tool refuses pace targets until one is set. Check parsed_steps in the reply (or in intervals_list_planned): 0 or missing means Intervals did not understand the text.";

/** Registers the Intervals.icu tools on the MCP server. Only called when INTERVALS_API_KEY is set. */
export function registerIntervalsTools(server: McpServer, env: Env): void {
  server.registerTool(
    "intervals_get_fitness",
    {
      description:
        "Fitness, fatigue and form per day from Intervals.icu, computed from the full activity history: CTL (fitness, " +
        "42-day load), ATL (fatigue, 7-day load), form (CTL − ATL; very negative = heavy fatigue, positive = fresh), " +
        "ramp rate (CTL change per week) and that day's training load.",
      inputSchema: {
        startDate: date.describe("First day, inclusive (YYYY-MM-DD)"),
        endDate: date.describe("Last day, inclusive (YYYY-MM-DD)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (async (a: { startDate: string; endDate: string }) => {
      try {
        const rows = (await call(env, "GET", "/athlete/{athlete}/wellness", { oldest: a.startDate, newest: a.endDate })) as unknown[] | null;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const days = (rows ?? []).map((w: any) => ({
          date: w.id,
          ctl: round(w.ctl),
          atl: round(w.atl),
          form: round(typeof w.ctl === "number" && typeof w.atl === "number" ? w.ctl - w.atl : undefined),
          ramp_rate: round(w.rampRate),
          load: round(w.ctlLoad ?? w.atlLoad, 0),
        }));
        return text({ days });
      } catch (err) {
        return failure(err);
      }
    }) as never,
  );

  server.registerTool(
    "intervals_list_planned",
    {
      description:
        "Planned workouts and notes on the Intervals.icu calendar in a date range, with their IDs (for update/delete), " +
        "planned time and distance, and whether the steps were parsed. Workouts in the next 7 days are the ones Intervals.icu sends to Garmin.",
      inputSchema: {
        startDate: date.describe("First day, inclusive (YYYY-MM-DD)"),
        endDate: date.describe("Last day, inclusive (YYYY-MM-DD)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (async (a: { startDate: string; endDate: string }) => {
      try {
        const events = (await call(env, "GET", "/athlete/{athlete}/events", { oldest: a.startDate, newest: a.endDate })) as unknown[] | null;
        return text({ events: (events ?? []).map(eventRow) });
      } catch (err) {
        return failure(err);
      }
    }) as never,
  );

  server.registerTool(
    "intervals_upsert_workout",
    {
      description:
        "Create or replace a structured planned workout on the Intervals.icu calendar. Intervals.icu then sends it to " +
        "the Garmin Connect calendar and the watch (within its 7-day window, once a day; the user can also sync from " +
        "Intervals.icu). Calling again with the same external_id deletes the old workout and creates it again (an in-place " +
        "update would not be re-sent to Garmin), so there is never a duplicate. " +
        WORKOUT_SYNTAX,
      inputSchema: {
        date: date.describe("Day of the workout (YYYY-MM-DD)"),
        time: z.string().regex(/^\d{2}:\d{2}$/, "Use HH:MM").optional().describe("Local start time, HH:MM (optional)"),
        name: z.string().min(1).max(80).describe("Workout name as it should appear on the watch"),
        type: z.enum(["Run", "Ride", "Swim", "WeightTraining", "Walk", "Workout"]).default("Run").describe("Sport"),
        description: z.string().min(1).max(5000).describe("The workout steps in Intervals.icu workout text (see the tool description). Free-text notes may go above the steps."),
        external_id: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/).optional().describe("Stable ID for this planned session, e.g. 'coach-2026-12-22-track'. Defaults to 'coach-<date>-<type>'."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (async (a: { date: string; time?: string; name: string; type: string; description: string; external_id?: string }) => {
      try {
        const externalId = a.external_id ?? `coach-${a.date}-${a.type.toLowerCase()}`;
        let threshold: string | undefined;
        if (a.type === "Run" && /\bpace\b/i.test(a.description)) {
          const run = await runSettings(env);
          if (!run?.threshold_pace) {
            throw new IntervalsError(400,
              "This workout has pace targets, but no Run threshold pace is set in Intervals.icu, so Intervals.icu would drop " +
              "them on the way to Garmin. Set one first with intervals_set_run_threshold (or Intervals.icu Settings > Run), " +
              "or use HR targets.");
          }
          threshold = secPerKm(run.threshold_pace);
        }
        // Delete any earlier version (same external_id, within two weeks either side) so Garmin gets a fresh copy.
        const nearby = (await call(env, "GET", "/athlete/{athlete}/events", {
          oldest: shiftDate(a.date, -14), newest: shiftDate(a.date, 14),
        })) as { id: number; external_id?: string }[] | null;
        const replaced: number[] = [];
        for (const old of nearby ?? []) {
          if (old.external_id === externalId) {
            await call(env, "DELETE", `/athlete/{athlete}/events/${old.id}`);
            replaced.push(old.id);
          }
        }
        const event = {
          category: "WORKOUT",
          start_date_local: `${a.date}T${a.time ?? "00:00"}:00`,
          type: a.type,
          name: a.name,
          description: a.description,
          external_id: externalId,
        };
        const saved = (await call(env, "POST", "/athlete/{athlete}/events/bulk", {}, [event])) as unknown[] | null;
        const row = Array.isArray(saved) && saved[0] ? eventRow(saved[0]) : null;
        return text({
          saved: row,
          replaced_event_ids: replaced.length ? replaced : undefined,
          run_threshold_pace: threshold,
          note: row && !row.parsed_steps && a.type !== "WeightTraining"
            ? "No parsed steps came back. Check with intervals_list_planned; if still none, fix the workout text syntax."
            : "Saved. It reaches Garmin within Intervals.icu's 7-day upload window.",
        });
      } catch (err) {
        return failure(err);
      }
    }) as never,
  );

  server.registerTool(
    "intervals_set_run_threshold",
    {
      description:
        "Set the Run threshold pace (and optionally LTHR) in Intervals.icu. Intervals.icu needs a threshold pace to send " +
        "pace targets to Garmin, and derives the pace zones from it. Workouts already planned keep the old export: " +
        "push them again with intervals_upsert_workout.",
      inputSchema: {
        threshold_pace: z.string().regex(/^\d{1,2}:\d{2}$/, "Use m:ss per km, e.g. 4:25").describe("Threshold pace per km, m:ss"),
        lthr: z.number().int().min(100).max(220).optional().describe("Lactate threshold heart rate (bpm), optional"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (async (a: { threshold_pace: string; lthr?: number }) => {
      try {
        const run = await runSettings(env);
        if (!run) throw new IntervalsError(404, "No Run sport settings found in Intervals.icu. Add Run under Settings first.");
        const [m, sec] = a.threshold_pace.split(":").map(Number);
        const mps = 1000 / (m * 60 + sec);
        const body: Record<string, number> = { threshold_pace: Math.round(mps * 10000) / 10000 };
        if (a.lthr) body.lthr = a.lthr;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const saved = (await call(env, "PUT", `/athlete/{athlete}/sport-settings/${run.id}`, {}, body)) as any;
        return text({
          threshold_pace: saved?.threshold_pace ? secPerKm(saved.threshold_pace) : a.threshold_pace,
          lthr: saved?.lthr ?? a.lthr,
          note: "Saved. Re-push planned runs with intervals_upsert_workout so Garmin gets the pace targets.",
        });
      } catch (err) {
        return failure(err);
      }
    }) as never,
  );

  server.registerTool(
    "intervals_delete_workout",
    {
      description: "Delete one planned workout from the Intervals.icu calendar by its event ID (from intervals_list_planned). Intervals.icu also removes it from Garmin.",
      inputSchema: { eventId: z.union([z.number().int(), z.string().regex(/^\d+$/)]).describe("Event ID") },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (async (a: { eventId: number | string }) => {
      try {
        await call(env, "DELETE", `/athlete/{athlete}/events/${a.eventId}`);
        return text({ deleted: Number(a.eventId) });
      } catch (err) {
        return failure(err);
      }
    }) as never,
  );

  server.registerTool(
    "intervals_api_get",
    {
      description:
        "Read any other Intervals.icu endpoint for this athlete as raw JSON, e.g. 'activities' (with oldest/newest), " +
        "'sport-settings' (threshold pace, LTHR, zones) or 'wellness' (with oldest/newest). " +
        "The path is relative to /athlete/<you>/.",
      inputSchema: {
        path: z.string().regex(/^[a-z][A-Za-z0-9\/_.-]*$/, "Relative path like activities or sport-settings").describe("Path under /athlete/<you>/"),
        query: z.record(z.string(), z.union([z.string(), z.number()])).optional().describe("Query parameters, e.g. {\"oldest\":\"2026-12-01\",\"newest\":\"2026-12-21\"}"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (async (a: { path: string; query?: Record<string, string | number> }) => {
      try {
        if (a.path.includes("..")) throw new IntervalsError(400, "Invalid path.");
        const data = await call(env, "GET", `/athlete/{athlete}/${a.path}`, a.query ?? {});
        let out = JSON.stringify(data, null, 1) ?? "null";
        if (out.length > 200_000) out = out.slice(0, 200_000) + "\n…[truncated: ask for a shorter range or use fields=]";
        return { content: [{ type: "text" as const, text: out }] };
      } catch (err) {
        return failure(err);
      }
    }) as never,
  );
}
