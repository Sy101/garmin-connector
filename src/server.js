import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod';
import { createGarminClient, GarminError } from './garmin.js';
import * as shared from './shared.js';
import { READ_ONLY, day, run, result } from './shared.js';
import { healthData, RANGE_METRICS, DAY_METRICS, MAX_RANGE_DAYS } from './health.js';

const garmin = createGarminClient(process.env.GARMIN_PERSONAL_API_KEY);

// shortcut: shared.result(data, meta) is the pending shared result contract; until it lands only `data` reaches the reply
// (gaps stay visible there as per-entry statuses). Wire meta through once shared.js exports it.
const withMeta = (data, meta) => shared.result?.(data, meta) ?? data;

const server = new McpServer(
  { name: 'garmin-connector', version: '0.4.0' },
  {
    instructions:
      "These tools read the user's own Garmin Connect data (activities, laps, heart rate and pace over a workout, sleep, HRV, Body Battery, stress and more), read-only. " +
      "Dates are YYYY-MM-DD in the user's local time. If a tool says the Garmin key is missing or rejected, pass its fix-it steps to the user in plain, friendly language. " +
      'Garmin does not share Training Readiness, Training Status or training load through this API.',
  },
);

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
      'and per-day detail with small day limits: sleep_detail, heart_rate (all-day heart rate) and spo2 (max 3 days), hrv_detail (max 7), fitness_age and food_log (max 14). ' +
      'Without dates: the last 7 days (3 for the 3-day metrics) ending today or end_date. ' +
      'Returns a date-ordered list that covers every requested day once: {start_date, end_date, data} per window for range metrics, {date, data} per day for detail metrics. ' +
      'Instead of data an entry may have status: empty (Garmin returned nothing), not_found (Garmin has no record; not a zero), not_shared (Garmin does not share it), ' +
      'unavailable or skipped (not retrieved; say so, do not treat as zero), too_large (too big to send; ask for its narrower dates if given, then continue from the day after), ' +
      'omitted (left out to keep the reply small; ask again with start_date set to the first omitted day). A day without a record is not a rest day.',
    inputSchema: z.object({
      metric: z.enum([...Object.keys(RANGE_METRICS), ...Object.keys(DAY_METRICS)]),
      start_date: day.optional().describe('First day, YYYY-MM-DD. Default: 6 days before end_date (2 for the 3-day metrics).'),
      end_date: day.optional().describe('Last day, YYYY-MM-DD. Default: today.'),
    }),
    annotations: READ_ONLY,
  },
  ({ metric, start_date, end_date }, ctx) =>
    run(async () => {
      const { data, meta } = await healthData(garmin.get, { metric, start_date, end_date }, { signal: ctx?.mcpReq?.signal });
      return withMeta(data, meta);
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

const nullIfNoData = (err) => {
  if (err instanceof GarminError && err.status === 404) return null;
  throw err;
};

await server.connect(new StdioServerTransport());
