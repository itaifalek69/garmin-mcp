import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { Env, Props } from "./env";
import { allowedLogin } from "./env";
import { garminGet, garminGetBytes, GarminError, type Query } from "./garmin";
import { activityStream, decodeFit, fitFromDownload, pace, strengthSets, summarise } from "./fit";
import { registerIntervalsTools } from "./intervals";
import { trainingLog } from "./log";
import { chunkRange, daySpan, MAX_CHUNK_DAYS, MAX_RANGE_DAYS, mergeChunks } from "./ranges";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const range = {
  startDate: date.describe(`First day, inclusive (YYYY-MM-DD). Ranges up to ${MAX_RANGE_DAYS} days are fine.`),
  endDate: date.describe("Last day, inclusive (YYYY-MM-DD)"),
};
const day = { date: date.describe("Calendar day (YYYY-MM-DD)") };

const MAX_CHARS = 200_000;

// Fields Garmin returns that Claude doesn't need and that identify you or where you live:
// owner name/ID/photo URLs on activities, and GPS start/end points (often your front door).
const DROP_KEY = /^(owner|userProfilePk$|userProfilePK$|userId$)|(Latitude|Longitude)$|^(polyline|geoPolylineDTO)$/i;

export function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) if (!DROP_KEY.test(k)) out[k] = scrub(v);
    return out;
  }
  return value;
}

function result(data: unknown) {
  let text = JSON.stringify(scrub(data), null, 1) ?? "null";
  if (text.length > MAX_CHARS) text = text.slice(0, MAX_CHARS) + "\n…[truncated: ask for a shorter range]";
  return { content: [{ type: "text" as const, text }] };
}

function failure(err: unknown) {
  const message = err instanceof GarminError ? err.message : `Unexpected error: ${(err as Error)?.message ?? err}`;
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

type Shape = Record<string, z.ZodType>;

function buildServer(env: Env): McpServer {
  const server = new McpServer({ name: "garmin-mcp", version: "0.1.0" });

  const tool = <S extends Shape>(
    name: string,
    description: string,
    inputSchema: S,
    call: (args: z.infer<z.ZodObject<S>>) => [string, Query?],
  ) => {
    server.registerTool(
      name,
      { description, inputSchema, annotations: { readOnlyHint: true, openWorldHint: true } },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (async (args: any) => {
        try {
          if (inputSchema !== (range as unknown)) {
            const [path, query] = call(args);
            return result(await garminGet(env, path, query));
          }
          // Date-range tool: Garmin allows at most 28 days per request, so split longer ranges.
          const span = daySpan(args.startDate, args.endDate);
          if (!(span >= 1)) throw new GarminError(400, "endDate must be on or after startDate.");
          if (span > MAX_RANGE_DAYS) throw new GarminError(400, `Ask for at most ${MAX_RANGE_DAYS} days at a time.`);
          const parts: unknown[] = [];
          for (const [startDate, endDate] of chunkRange(args.startDate, args.endDate, MAX_CHUNK_DAYS)) {
            const [path, query] = call({ ...args, startDate, endDate });
            parts.push(await garminGet(env, path, query));
          }
          return result(mergeChunks(parts));
        } catch (err) {
          return failure(err);
        }
      }) as never,
    );
  };

  tool("get_daily_summaries", "Daily summary per day: steps, calories, distance, intensity minutes, resting heart rate, stress, Body Battery.", range,
    (a) => ["/usersummary-service/v2/dailysummaries", { startDate: a.startDate, endDate: a.endDate }]);

  tool("get_daily_steps", "Total steps and step goal per day.", range,
    (a) => [`/usersummary-service/stats/steps/daily/${a.startDate}/${a.endDate}`]);

  tool("get_daily_stress", "Average and max stress per day.", range,
    (a) => [`/usersummary-service/stats/stress/daily/${a.startDate}/${a.endDate}`]);

  tool("get_sleep_summaries", "Sleep summary per night (matched to the day you woke up): duration, stages, score.", range,
    (a) => ["/sleep-service/sleep/dailySleepSummariesByDate", { startDate: a.startDate, endDate: a.endDate }]);

  tool("get_sleep_detail", "Detailed sleep for one night, including stage timeline, HR, SpO2 and respiration when available.", day,
    (a) => ["/sleep-service/sleep/dailySleep", { date: a.date }]);

  tool("get_daily_heart_rate", "Heart rate through one day, plus resting, min and max HR. Large: ask for one day at a time.", day,
    (a) => ["/wellness-service/wellness/dailyHeartRate", { date: a.date }]);

  tool("get_hrv_summaries", "Overnight heart rate variability (HRV) summary per day, with baseline and status.", range,
    (a) => [`/hrv-service/hrv/daily/${a.startDate}/${a.endDate}`]);

  tool("get_body_battery", "Body Battery per day: charged, drained, highest and lowest.", range,
    (a) => ["/wellness-service/wellness/bodyBattery/reports/daily", { startDate: a.startDate, endDate: a.endDate }]);

  tool("get_spo2", "Blood oxygen (SpO2) for one day.", day,
    (a) => [`/wellness-service/wellness/daily/spo2acclimation/${a.date}`]);

  tool("get_weight", "Weight and body-composition measurements in a date range.", range,
    (a) => [`/weight-service/weight/range/${a.startDate}/${a.endDate}`]);

  tool("get_vo2_max", "VO2 Max estimates per day.", range,
    (a) => [`/metrics-service/metrics/maxmet/daily/${a.startDate}/${a.endDate}`]);

  tool("get_fitness_age", "Fitness age on a given day.", day,
    (a) => [`/fitnessage-service/fitnessage/v2/${a.date}`]);

  tool("get_hydration", "Hydration log per day.", range,
    (a) => [`/usersummary-service/stats/hydration/daily/${a.startDate}/${a.endDate}`]);

  tool("get_hrv_detail", "Overnight HRV for one night in detail: every 5-minute reading, plus the nightly average, baseline and status.", day,
    (a) => [`/hrv-service/hrv/${a.date}`]);

  tool("get_nutrition_log", "Food logged in Garmin Connect for one day: meals, foods, calories and macros.", day,
    (a) => [`/nutrition-service/food/logs/${a.date}`]);

  tool("get_wellness_activities", "Activity summaries Garmin built from all-day tracking (auto-detected moves) per day.", range,
    (a) => [`/wellnessactivity-service/activity/summary/range/${a.startDate}/${a.endDate}`]);

  // The endpoints below are what Garmin Connect itself uses. Garmin does not document them for the Personal
  // API, so they may answer 403/404 for a personal key; the error then says so and nothing else breaks.
  const maybe = " Not in Garmin's documented Personal API: if it returns 403/404, Garmin does not serve it to personal keys.";

  tool("get_training_readiness", "Training Readiness per day: score, level, and its factors (sleep, recovery time, HRV, acute load, stress history)." + maybe, range,
    (a) => [`/metrics-service/metrics/trainingreadiness/${a.startDate}/${a.endDate}`]);

  tool("get_training_status", "Training Status on a day: status (productive, maintaining, strained…), acute and chronic load (ACWR), load balance (low/high aerobic, anaerobic), VO2 Max trend." + maybe, day,
    (a) => [`/metrics-service/metrics/trainingstatus/aggregated/${a.date}`]);

  tool("get_health_status", "Overnight Health Status per day: HRV, resting HR, respiration, skin temperature and SpO2 against your own baseline ranges." + maybe, range,
    (a) => [`/healthstatus-service/healthstatus/summary/${a.startDate}/${a.endDate}`]);

  tool("get_respiration", "Breathing rate through one day and night (average, lowest, highest, sleep)." + maybe, day,
    (a) => [`/wellness-service/wellness/daily/respiration/${a.date}`]);

  let displayName: string | undefined;
  const getDisplayName = async () => {
    if (displayName) return displayName;
    const profile = (await garminGet(env, "/userprofile-service/socialProfile")) as { displayName?: string } | null;
    if (!profile?.displayName) throw new GarminError(404, "Could not read your Garmin display name (needed for this endpoint).");
    return (displayName = profile.displayName);
  };

  const settle = async (parts: Record<string, () => Promise<unknown>>) => {
    const out: Record<string, unknown> = {};
    await Promise.all(Object.entries(parts).map(async ([k, f]) => {
      try {
        out[k] = await f();
      } catch (err) {
        out[k] = { unavailable: err instanceof Error ? err.message : String(err) };
      }
    }));
    return out;
  };

  server.registerTool(
    "get_performance_metrics",
    {
      description:
        "Running performance metrics over a date range, each fetched separately: race predictions (5K, 10K, half, " +
        "marathon), lactate threshold (pace and HR, latest and history), Endurance Score, Hill Score and Running " +
        "Tolerance (weekly)." + maybe + " Metrics Garmin refuses are listed as unavailable.",
      inputSchema: range,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (async (a: { startDate: string; endDate: string }) => {
      try {
        if (!(daySpan(a.startDate, a.endDate) >= 1)) throw new GarminError(400, "endDate must be on or after startDate.");
        if (daySpan(a.startDate, a.endDate) > MAX_RANGE_DAYS) throw new GarminError(400, `Ask for at most ${MAX_RANGE_DAYS} days at a time.`);
        const lt = { sport: "RUNNING", aggregation: "daily", aggregationStrategy: "LATEST" };
        const weekly = { startDate: a.startDate, endDate: a.endDate, aggregation: "weekly" };
        return result(await settle({
          race_predictions: async () => garminGet(env, `/metrics-service/metrics/racepredictions/daily/${await getDisplayName()}`, { fromCalendarDate: a.startDate, toCalendarDate: a.endDate }),
          lactate_threshold_latest: () => garminGet(env, "/biometric-service/biometric/latestLactateThreshold"),
          lactate_threshold_speed: () => garminGet(env, `/biometric-service/stats/lactateThresholdSpeed/range/${a.startDate}/${a.endDate}`, lt),
          lactate_threshold_hr: () => garminGet(env, `/biometric-service/stats/lactateThresholdHeartRate/range/${a.startDate}/${a.endDate}`, lt),
          endurance_score: () => garminGet(env, "/metrics-service/metrics/endurancescore/stats", weekly),
          hill_score: () => garminGet(env, "/metrics-service/metrics/hillscore/stats", weekly),
          running_tolerance: () => garminGet(env, "/metrics-service/metrics/runningtolerance/stats", weekly),
        }));
      } catch (err) {
        return failure(err);
      }
    }) as never,
  );

  server.registerTool(
    "get_personal_records",
    {
      description: "Personal records Garmin has detected (fastest 1K, 5K, 10K, longest run, and so on)." + maybe,
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (async () => {
      try {
        return result(await garminGet(env, `/personalrecord-service/personalrecord/prs/${await getDisplayName()}`));
      } catch (err) {
        return failure(err);
      }
    }) as never,
  );

  server.registerTool(
    "garmin_api_get",
    {
      description:
        "Read any other Garmin Connect endpoint with a GET request, for data no other tool covers. The path starts " +
        "with a service, e.g. /metrics-service/metrics/trainingstatus/daily/2026-12-21 or " +
        "/activity-service/activity/123/hrTimeInZones. Read-only: the Personal API cannot change anything. " +
        "Use the dedicated tools first; this one returns Garmin's raw JSON.",
      inputSchema: {
        path: z.string().regex(/^\/[a-z0-9-]+-service\/[A-Za-z0-9\/_.,:-]*$/, "Path like /metrics-service/metrics/...").describe("Endpoint path, starting with /<name>-service/"),
        query: z.record(z.string(), z.union([z.string(), z.number()])).optional().describe("Query parameters"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (async (a: { path: string; query?: Record<string, string | number> }) => {
      try {
        if (/^\/(download-service|personalapitoken-service)\//.test(a.path) || a.path.includes("..")) {
          throw new GarminError(400, "Use get_activity_splits, get_strength_sets or get_activity_stream for activity files.");
        }
        return result(await garminGet(env, a.path, a.query ?? {}));
      } catch (err) {
        return failure(err);
      }
    }) as never,
  );

  tool(
    "search_activities",
    "List recorded activities (walks, strength training, swims…) newest first, optionally filtered by date and parent activity type.",
    {
      startDate: date.optional().describe("First day, inclusive (YYYY-MM-DD)"),
      endDate: date.optional().describe("Last day, inclusive (YYYY-MM-DD)"),
      activityType: z.string().optional().describe("Parent activity type key, e.g. walking, fitness_equipment. See list_activity_types."),
      start: z.number().int().min(0).default(0).describe("Offset for paging"),
      limit: z.number().int().min(1).max(100).default(20),
    },
    (a) => ["/activitylist-service/activities/search/activities", { startDate: a.startDate, endDate: a.endDate, activityType: a.activityType, start: a.start, limit: a.limit }],
  );

  tool("get_activity", "Full details for one activity by ID (from search_activities).", { activityId: z.union([z.number().int(), z.string().regex(/^\d+$/)]) },
    (a) => [`/activity-service/activity/${a.activityId}`]);

  tool("get_activity_workouts", "Sets and reps logged for a strength workout activity.", { activityId: z.union([z.number().int(), z.string().regex(/^\d+$/)]) },
    (a) => [`/activity-service/activity/${a.activityId}/workouts`]);

  const activityId = z.union([z.number().int(), z.string().regex(/^\d+$/)]);

  server.registerTool(
    "get_activity_splits",
    {
      description:
        "Lap-by-lap breakdown of one activity, read from its original FIT file: each lap or workout step " +
        "(warm-up, intervals, recoveries, cool-down) with distance, time, pace, HR, time in HR zones, cadence, power, " +
        "climb and running dynamics, and the planned target of each workout step next to what was run; session " +
        "training effect, training load and RPE/feel; plus per-km splits and aerobic decoupling. Use this to see how an interval or tempo session actually went. " +
        "If it fails on a very long activity, call it again with km_splits: false (laps only).",
      inputSchema: {
        activityId,
        km_splits: z.boolean().default(true).describe("Also compute per-km splits and HR drift from the per-second data."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (async (args: { activityId: number | string; km_splits: boolean }) => {
      try {
        const zip = await garminGetBytes(env, `/download-service/files/activity/${args.activityId}`);
        const fit = await fitFromDownload(zip);
        const data = decodeFit(fit, { records: args.km_splits });
        return result({ activityId: Number(args.activityId), ...summarise(data, { kmSplits: args.km_splits }) });
      } catch (err) {
        return failure(err);
      }
    }) as never,
  );

  server.registerTool(
    "get_activity_stream",
    {
      description:
        "The second-by-second data of one activity from its FIT file, averaged into time buckets (default 10 s): " +
        "HR, pace or speed, altitude, cadence, power, and running dynamics (ground contact time, vertical " +
        "oscillation and ratio, step length) and breathing rate when the device records them. Use it to see " +
        "exactly how HR and pace behaved inside a rep, a hill, or a long run, and how form held up when tired.",
      inputSchema: {
        activityId,
        interval_s: z.number().int().min(1).max(600).default(10).describe("Bucket length in seconds. Raised automatically so the answer stays under 720 rows."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (async (args: { activityId: number | string; interval_s: number }) => {
      try {
        const zip = await garminGetBytes(env, `/download-service/files/activity/${args.activityId}`);
        const fit = await fitFromDownload(zip);
        const data = decodeFit(fit, { extras: true });
        return result({ activityId: Number(args.activityId), ...activityStream(data, args.interval_s) });
      } catch (err) {
        return failure(err);
      }
    }) as never,
  );

  server.registerTool(
    "get_strength_sets",
    {
      description:
        "Set-by-set breakdown of one strength activity, read from its original FIT file: every active set in order " +
        "with exercise, reps, weight, duration and HR, and every rest period between sets with its length and HR at the " +
        "start and end of the rest. Also groups consecutive sets by exercise with the rest after each set. Use this to " +
        "see how long the user actually rested, how sets were paced, or which sets the watch recorded.",
      inputSchema: { activityId },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (async (args: { activityId: number | string }) => {
      try {
        const zip = await garminGetBytes(env, `/download-service/files/activity/${args.activityId}`);
        const fit = await fitFromDownload(zip);
        const data = decodeFit(fit);
        if (data.sets.length === 0) {
          throw new GarminError(404, "This activity's FIT file has no strength sets. Use get_activity_splits for runs and rides.");
        }
        return result({ activityId: Number(args.activityId), ...strengthSets(data) });
      } catch (err) {
        return failure(err);
      }
    }) as never,
  );

  server.registerTool(
    "get_training_log",
    {
      description:
        "Compact training log for a date range (up to a year): one short row per activity with type, distance, " +
        "time, pace, HR, training load and effect, and for strength sessions every exercise with sets, reps and top " +
        "weight. Prefer this over search_activities for weekly reviews, trends and progress questions.",
      inputSchema: {
        startDate: date.describe("First day, inclusive (YYYY-MM-DD)"),
        endDate: date.describe("Last day, inclusive (YYYY-MM-DD)"),
        activityType: z.string().optional().describe("Optional parent type filter, e.g. running, fitness_equipment."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (async (args: { startDate: string; endDate: string; activityType?: string }) => {
      try {
        if (!(daySpan(args.startDate, args.endDate) >= 1)) throw new GarminError(400, "endDate must be on or after startDate.");
        if (daySpan(args.startDate, args.endDate) > 400) throw new GarminError(400, "Ask for at most about a year at a time.");
        const rows: unknown[] = [];
        for (let start = 0; start < 2000; start += 100) {
          const page = (await garminGet(env, "/activitylist-service/activities/search/activities", {
            startDate: args.startDate, endDate: args.endDate, activityType: args.activityType, start, limit: 100,
          })) as unknown[] | null;
          if (!Array.isArray(page) || page.length === 0) break;
          rows.push(...page);
          if (page.length < 100) break;
        }
        return result(trainingLog(rows));
      } catch (err) {
        return failure(err);
      }
    }) as never,
  );

  tool("list_activity_types", "Activity type keys and their parents, for filtering search_activities.", {},
    () => ["/activity-service/activity/activityTypes/simple"]);

  tool("get_heart_rate_zones", "Your heart rate zones as configured in Garmin Connect.", {},
    () => ["/biometric-service/heartRateZones/v2"]);

  tool("get_profile_settings", "Profile settings: units, time zone, height, weight, etc.", {},
    () => ["/userprofile-service/userprofile/settings"]);

  if (env.INTERVALS_API_KEY) registerIntervalsTools(server, env);

  return server;
}

/** Stateless MCP over Streamable HTTP. Reached only after the OAuth provider has validated the token. */
export const mcpHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext & { props?: Props }): Promise<Response> {
    if (!ctx.props?.login || ctx.props.login.toLowerCase() !== allowedLogin(env)) {
      return new Response("Forbidden", { status: 403 });
    }
    const server = buildServer(env);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(request);
  },
};
