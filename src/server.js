import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod';
import { unzipSync } from 'fflate';
import { Decoder, Stream } from '@garmin/fitsdk';
import { createGarminClient, GarminError } from './garmin.js';

const MAX_CHARS = 80_000; // well inside Claude Desktop's ~150k-character tool-result limit
const CHUNK_DAYS = 28; // smallest per-request window reported for Garmin range endpoints; longer ranges are split
const MAX_RANGE_DAYS = 366;

const garmin = createGarminClient(process.env.GARMIN_PERSONAL_API_KEY);

// Range endpoints take a start and end date in one call.
const RANGE_METRICS = {
  daily_summary: (s, e) => ['/usersummary-service/v2/dailysummaries', { startDate: s, endDate: e }],
  sleep: (s, e) => ['/sleep-service/sleep/dailySleepSummariesByDate', { startDate: s, endDate: e }],
  hrv: (s, e) => [`/hrv-service/hrv/daily/${s}/${e}`],
  body_battery: (s, e) => ['/wellness-service/wellness/bodyBattery/reports/daily', { startDate: s, endDate: e }],
  stress: (s, e) => [`/usersummary-service/stats/stress/daily/${s}/${e}`],
  steps: (s, e) => [`/usersummary-service/stats/steps/daily/${s}/${e}`],
  vo2max: (s, e) => [`/metrics-service/metrics/maxmet/daily/${s}/${e}`],
  weight: (s, e) => [`/weight-service/weight/range/${s}/${e}`, { includeAll: 'true' }],
  hydration: (s, e) => [`/usersummary-service/stats/hydration/daily/${s}/${e}`],
  wellness_activities: (s, e) => [`/wellnessactivity-service/activity/summary/range/${s}/${e}`],
};
// Per-day endpoints return detail for one date each; time series are large, so their day caps are small.
const DAY_METRICS = {
  sleep_detail: { maxDays: 3, req: (d) => ['/sleep-service/sleep/dailySleep', { date: d }] },
  heart_rate: { maxDays: 3, req: (d) => ['/wellness-service/wellness/dailyHeartRate', { date: d }] },
  spo2: { maxDays: 3, req: (d) => [`/wellness-service/wellness/daily/spo2acclimation/${d}`] },
  hrv_detail: { maxDays: 7, req: (d) => [`/hrv-service/hrv/${d}`] },
  fitness_age: { maxDays: 14, req: (d) => [`/fitnessage-service/fitnessage/v2/${d}`] },
  food_log: { maxDays: 14, req: (d) => [`/nutrition-service/food/logs/${d}`] },
};

const server = new McpServer(
  { name: 'garmin-connector', version: '0.2.0' },
  {
    instructions:
      "These tools read the user's own Garmin Connect data (activities, laps, heart rate and pace over a workout, sleep, HRV, Body Battery, stress and more), read-only. " +
      "Dates are YYYY-MM-DD in the user's local time. If a tool says the Garmin key is missing or rejected, pass its fix-it steps to the user in plain, friendly language. " +
      'Garmin does not share Training Readiness, Training Status or training load through this API.',
  },
);

const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine((d) => !Number.isNaN(Date.parse(`${d}T12:00:00Z`)) && shiftDate(d, 0) === d, 'Not a real calendar date');
const range = {
  start_date: day.optional().describe('First day, YYYY-MM-DD. Default: 6 days before end_date.'),
  end_date: day.optional().describe('Last day, YYYY-MM-DD. Default: today.'),
};
const activityId = z.string().regex(/^\d+$/, 'Numeric activityId').describe('The activityId from list_activities.');
const READ_ONLY = { readOnlyHint: true, openWorldHint: true };

server.registerTool(
  'list_activities',
  {
    title: 'List Garmin activities',
    description: 'List recorded workouts and activities (runs, rides, swims, strength, etc.), newest first, with summary stats. Use get_activity or get_activity_samples for one activity.',
    inputSchema: z.object({
      start_date: day.optional().describe('Only activities on or after this day, YYYY-MM-DD.'),
      end_date: day.optional().describe('Only activities on or before this day, YYYY-MM-DD.'),
      limit: z.number().int().min(1).max(100).default(20).describe('How many to return (max 100).'),
      offset: z.number().int().min(0).default(0).describe('Skip this many, to page through older activities.'),
      activity_type: z.string().optional().describe('Optional Garmin type key, e.g. running, cycling, swimming, strength_training.'),
    }),
    annotations: READ_ONLY,
  },
  ({ start_date, end_date, limit, offset, activity_type }) =>
    run(() => {
      if (start_date && end_date && start_date > end_date) throw new GarminError('start_date is after end_date.');
      return garmin.get('/activitylist-service/activities/search/activities', {
        start: offset, limit, startDate: start_date, endDate: end_date, activityType: activity_type,
      });
    }),
);

server.registerTool(
  'get_activity',
  {
    title: 'Get one Garmin activity',
    description: 'Summary of one activity by its activityId (from list_activities), including split summaries and any planned workout it was linked to. For laps and heart rate/pace/power over time, use get_activity_samples.',
    inputSchema: z.object({ activity_id: activityId }),
    annotations: READ_ONLY,
  },
  ({ activity_id }) =>
    run(async () => {
      const [activity, workouts] = await Promise.all([
        garmin.get(`/activity-service/activity/${activity_id}`),
        garmin.get(`/activity-service/activity/${activity_id}/workouts`).catch(() => null), // optional extra
      ]);
      return { activity, linked_workouts: workouts };
    }),
);

server.registerTool(
  'get_activity_samples',
  {
    title: 'Get laps and samples of a Garmin activity',
    description: 'Laps (time, distance, heart rate, speed, power, cadence, ascent) and evenly spaced samples over the workout (seconds from start, heart rate, speed in m/s, power, cadence, altitude, distance), read from the activity file.',
    inputSchema: z.object({
      activity_id: activityId,
      points: z.number().int().min(10).max(1000).default(200).describe('How many evenly spaced samples to return (max 1000).'),
    }),
    annotations: READ_ONLY,
  },
  ({ activity_id, points }) => run(async () => activitySamples(await garmin.getBytes(`/download-service/files/activity/${activity_id}`), points)),
);

server.registerTool(
  'get_health_data',
  {
    title: 'Get Garmin health data',
    description:
      `Daily health and wellness data for a date range (up to ${MAX_RANGE_DAYS} days). Metrics: ` +
      'daily_summary (steps, resting heart rate, stress, Body Battery, calories, intensity minutes), sleep (sleep scores and stages), hrv, body_battery, stress, steps, vo2max, weight, hydration, wellness_activities; ' +
      'and per-day detail with small day limits: sleep_detail, heart_rate (all-day heart rate) and spo2 (max 3 days), hrv_detail (max 7), fitness_age and food_log (max 14).',
    inputSchema: z.object({
      metric: z.enum([...Object.keys(RANGE_METRICS), ...Object.keys(DAY_METRICS)]),
      ...range,
    }),
    annotations: READ_ONLY,
  },
  ({ metric, start_date, end_date }) =>
    run(async () => {
      const { start, end } = resolveRange(start_date, end_date);
      const days = daysBetween(start, end);
      if (RANGE_METRICS[metric]) {
        if (days.length > MAX_RANGE_DAYS) throw new GarminError(`Ask for at most ${MAX_RANGE_DAYS} days at a time.`);
        const parts = [];
        for (let i = 0; i < days.length; i += CHUNK_DAYS) {
          const s = days[i], e = days[Math.min(i + CHUNK_DAYS, days.length) - 1];
          parts.push([`${s}/${e}`, await garmin.get(...RANGE_METRICS[metric](s, e))]);
        }
        if (parts.length === 1) return parts[0][1];
        return parts.every(([, p]) => Array.isArray(p)) ? parts.flatMap(([, p]) => p) : Object.fromEntries(parts);
      }
      const { maxDays, req } = DAY_METRICS[metric];
      if (days.length > maxDays) throw new GarminError(`${metric} is detailed per-day data: ask for at most ${maxDays} days at a time.`);
      const out = {};
      for (const d of days) out[d] = await garmin.get(...req(d)).catch(nullIfNoData); // a day without data must not sink the rest
      return out;
    }),
);

server.registerTool(
  'get_profile',
  {
    title: 'Get Garmin profile and zones',
    description: "The user's Garmin profile settings (age, weight, height, units, etc.) and heart rate zones.",
    inputSchema: z.object({}),
    annotations: READ_ONLY,
  },
  () =>
    run(async () => {
      const [profile, heart_rate_zones] = await Promise.all([
        garmin.get('/userprofile-service/userprofile/settings'),
        garmin.get('/biometric-service/heartRateZones/v2').catch(nullIfNoData),
      ]);
      return { profile, heart_rate_zones };
    }),
);

server.registerTool(
  'garmin_api_get',
  {
    title: 'Read any Garmin Personal API endpoint',
    description:
      'Read-only GET of any other Garmin Personal API endpoint, for data the other tools do not cover. Examples: ' +
      '/activity-service/activity/activityTypes/simple (valid activity_type keys), ' +
      '/goal-service/goal/user/effective/weightgoal/{start}/{end}, ' +
      '/periodichealth-service/menstrualcycle/summary/{date}, ' +
      '/periodichealth-service/menstrualcycle/dayview/{date}?todayDate={date}. Prefer the dedicated tools when they fit.',
    inputSchema: z.object({
      path: z
        .string()
        .regex(/^\/[a-z0-9-]+-service\/[A-Za-z0-9/_.-]*$/, 'Path must look like /something-service/...')
        .refine((p) => !p.includes('..'), 'No ".." in paths')
        .describe('Endpoint path starting with /<name>-service/.'),
      params: z.record(z.string(), z.string()).optional().describe('Query parameters.'),
    }),
    annotations: READ_ONLY,
  },
  ({ path, params }) => run(() => garmin.get(path, params)),
);

// Laps and evenly spaced samples from an activity download (a ZIP holding a FIT file, or a bare FIT file).
function activitySamples(bytes, points) {
  let fit = bytes;
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    const files = unzipSync(bytes, { filter: (f) => f.name.toLowerCase().endsWith('.fit') });
    fit = Object.values(files)[0];
    if (!fit) throw new GarminError('This activity has no recorded file (it may have been entered by hand), so there are no laps or samples.');
  }
  const decoder = new Decoder(Stream.fromByteArray(fit));
  if (!decoder.isFIT()) throw new GarminError('Garmin sent an activity file that could not be read.');
  const { messages } = decoder.read();
  const records = messages.recordMesgs ?? [];
  const t0 = records[0]?.timestamp?.getTime();
  const step = Math.max(1, Math.ceil(records.length / points));
  const r2 = (x) => (typeof x === 'number' ? Math.round(x * 100) / 100 : x);
  return {
    laps: (messages.lapMesgs ?? []).map((l, i) => ({
      lap: i + 1, start: l.startTime, elapsed_s: r2(l.totalElapsedTime), moving_s: r2(l.totalTimerTime), distance_m: r2(l.totalDistance),
      avg_hr: l.avgHeartRate, max_hr: l.maxHeartRate, avg_speed_mps: r2(l.enhancedAvgSpeed ?? l.avgSpeed), max_speed_mps: r2(l.enhancedMaxSpeed ?? l.maxSpeed),
      avg_power: l.avgPower, avg_cadence: l.avgCadence, ascent_m: l.totalAscent, descent_m: l.totalDescent, intensity: l.intensity,
    })),
    total_samples_in_file: records.length,
    samples: records.filter((_, i) => i % step === 0).map((r) => ({
      t_s: t0 === undefined ? undefined : Math.round((r.timestamp.getTime() - t0) / 1000),
      hr: r.heartRate, speed_mps: r2(r.enhancedSpeed ?? r.speed), power: r.power, cadence: r.cadence,
      altitude_m: r2(r.enhancedAltitude ?? r.altitude), distance_m: r2(r.distance),
    })),
  };
}

const nullIfNoData = (err) => {
  if (err instanceof GarminError && err.status === 404) return null;
  throw err;
};

// Runs a tool body and turns the result or a GarminError into an MCP tool result.
async function run(fn) {
  try {
    let text = JSON.stringify({ today: localDate(new Date()), data: compact(await fn()) ?? null });
    if (text.length > MAX_CHARS) text = text.slice(0, MAX_CHARS) + '\n[TRUNCATED: result too large. Ask for a shorter date range or fewer items.]';
    return { content: [{ type: 'text', text }] };
  } catch (err) {
    if (!(err instanceof GarminError)) console.error(err); // stderr goes to Claude Desktop's MCP log
    return { content: [{ type: 'text', text: err instanceof GarminError ? err.message : `Unexpected error: ${err.message}` }], isError: true };
  }
}

function resolveRange(start, end) {
  const e = end ?? localDate(new Date());
  const s = start ?? shiftDate(e, -6);
  if (s > e) throw new GarminError('start_date is after end_date.');
  return { start: s, end: e };
}

function daysBetween(start, end) {
  const out = [];
  for (let d = start; d <= end && out.length <= MAX_RANGE_DAYS; d = shiftDate(d, 1)) out.push(d);
  return out;
}

function shiftDate(isoDay, n) {
  const d = new Date(`${isoDay}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const localDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// Drops null and empty fields from objects to save space. Array items are kept in place
// (as null if empty), because Garmin uses array positions as columns, e.g. [timestamp, value].
function compact(v) {
  if (Array.isArray(v)) return v.map((x) => compact(x) ?? null);
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    const o = {};
    for (const [k, x] of Object.entries(v)) {
      const c = compact(x);
      if (c !== undefined) o[k] = c;
    }
    return Object.keys(o).length ? o : undefined;
  }
  return v === null || v === '' ? undefined : v;
}

await server.connect(new StdioServerTransport());
