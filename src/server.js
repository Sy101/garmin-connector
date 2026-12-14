import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod';
import { createGarminClient, GarminError } from './garmin.js';
import { READ_ONLY, day, run, result, daysBetween, shiftDate, localDate } from './shared.js';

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
  { name: 'garmin-connector', version: '0.4.0' },
  {
    instructions:
      "These tools read the user's own Garmin Connect data (activities, laps, heart rate and pace over a workout, sleep, HRV, Body Battery, stress and more), read-only. " +
      "Dates are YYYY-MM-DD in the user's local time. If a tool says the Garmin key is missing or rejected, pass its fix-it steps to the user in plain, friendly language. " +
      'Garmin does not share Training Readiness, Training Status or training load through this API.',
  },
);

const range = {
  start_date: day.optional().describe('First day, YYYY-MM-DD. Default: 6 days before end_date.'),
  end_date: day.optional().describe('Last day, YYYY-MM-DD. Default: today.'),
};
const activityId = z.string().regex(/^\d+$/, 'Numeric activityId').describe('The activityId from list_activities.');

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
    description:
      'Laps (elapsed and timer time, distance, heart rate, speed, power, cadence, ascent) and samples evenly spaced over elapsed time from start to finish ' +
      '(seconds from start, heart rate, speed in m/s, power, cadence, altitude, distance), read from the activity file. ' +
      'Also reports pauses or gaps in recording, skipped records and how many records carry each sensor value. Units are in meta.units.',
    inputSchema: z.object({
      activity_id: activityId,
      points: z.number().int().min(10).max(1000).default(200).describe('At most this many samples, evenly spaced over elapsed time (max 1000). Fewer are returned if the answer would be too large.'),
    }),
    annotations: READ_ONLY,
  },
  ({ activity_id, points }, ctx) =>
    run(async () => {
      const fit = await loadFit();
      const bytes = await garmin.getBytes(`/download-service/files/activity/${activity_id}`, ctx?.mcpReq?.signal);
      try {
        const { data, meta } = fit.activitySamples(bytes, points);
        return result(data, meta);
      } catch (err) {
        throw err instanceof fit.FitError ? new GarminError(err.message) : err;
      }
    }),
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
      const days = daysBetween(start, end, MAX_RANGE_DAYS);
      if (RANGE_METRICS[metric]) {
        if (days.length > MAX_RANGE_DAYS) throw new GarminError(`Ask for at most ${MAX_RANGE_DAYS} days at a time.`);
        const chunks = [];
        for (let i = 0; i < days.length; i += CHUNK_DAYS) chunks.push([days[i], days[Math.min(i + CHUNK_DAYS, days.length) - 1]]);
        // Chunks are fetched in parallel (the client caps how many at once) and kept in date order.
        const values = await getAll(chunks.map(([s, e]) => RANGE_METRICS[metric](s, e)));
        const parts = chunks.map(([s, e], i) => [`${s}/${e}`, values[i]]);
        if (parts.length === 1) return parts[0][1];
        return parts.every(([, p]) => Array.isArray(p)) ? parts.flatMap(([, p]) => p) : Object.fromEntries(parts);
      }
      const { maxDays, req } = DAY_METRICS[metric];
      if (days.length > maxDays) throw new GarminError(`${metric} is detailed per-day data: ask for at most ${maxDays} days at a time.`);
      const values = await getAll(days.map(req), nullIfNoData); // a day without data must not sink the rest
      return Object.fromEntries(days.map((d, i) => [d, values[i]]));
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

// FIT reading lives in its own module (the only user of the FIT SDK), loaded on first use so a build can omit it.
const loadFit = () =>
  import('./fit.js').catch((err) => {
    // Only fit.js itself being absent means a build without FIT support; anything else is a real defect.
    if (err?.code !== 'ERR_MODULE_NOT_FOUND' || !/^Cannot find module '[^']*[\\/]fit\.js'/.test(err.message)) throw err;
    throw new GarminError('This version of the extension cannot read activity files. Use get_activity for the summary and splits.');
  });

// Fetches [path, params] requests in parallel (the client caps how many at once), results in input order.
// Once one fails, the ones still queued are skipped instead of sent.
function getAll(requests, onError = (err) => { throw err; }) {
  const ac = new AbortController();
  return Promise.all(requests.map(([path, params]) =>
    garmin.get(path, params, ac.signal).catch(onError).catch((err) => { ac.abort(); throw err; })));
}

const nullIfNoData = (err) => {
  if (err instanceof GarminError && err.status === 404) return null;
  throw err;
};

function resolveRange(start, end) {
  const e = end ?? localDate(new Date());
  const s = start ?? shiftDate(e, -6);
  if (s > e) throw new GarminError('start_date is after end_date.');
  return { start: s, end: e };
}

await server.connect(new StdioServerTransport());
