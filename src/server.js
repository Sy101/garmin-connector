import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod';
import { createGarminClient, GarminError } from './garmin.js';

const MAX_CHARS = 80_000; // keeps a result well inside Claude's tool-result limit
const MAX_DETAIL_DAYS = 14; // per-day endpoints cost one Garmin call per day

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
};
// Per-day endpoints return detail for one date each.
const DAY_METRICS = {
  sleep_detail: (d) => ['/sleep-service/sleep/dailySleep', { date: d }],
  hrv_detail: (d) => [`/hrv-service/hrv/${d}`],
  heart_rate: (d) => ['/wellness-service/wellness/dailyHeartRate', { date: d }],
  spo2: (d) => [`/wellness-service/wellness/daily/spo2acclimation/${d}`],
  fitness_age: (d) => [`/fitnessage-service/fitnessage/v2/${d}`],
  food_log: (d) => [`/nutrition-service/food/logs/${d}`],
};

const server = new McpServer(
  { name: 'garmin-connector', version: '0.1.0' },
  {
    instructions:
      "These tools read the user's own Garmin Connect data (activities, sleep, HRV, Body Battery, stress, heart rate and more), read-only. " +
      'Dates are YYYY-MM-DD in the user\'s local time. If a tool says the Garmin key is missing or rejected, pass its fix-it steps to the user in plain, friendly language.',
  },
);

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const range = {
  start_date: day.optional().describe('First day, YYYY-MM-DD. Default: 6 days before end_date.'),
  end_date: day.optional().describe('Last day, YYYY-MM-DD. Default: today.'),
};
const READ_ONLY = { readOnlyHint: true, openWorldHint: true };

server.registerTool(
  'list_activities',
  {
    title: 'List Garmin activities',
    description: 'List recorded workouts and activities (runs, rides, swims, strength, etc.), newest first, with summary stats. Use get_activity for one activity in full.',
    inputSchema: z.object({
      ...range,
      limit: z.number().int().min(1).max(100).default(20).describe('How many to return (max 100).'),
      offset: z.number().int().min(0).default(0).describe('Skip this many, to page through older activities.'),
      activity_type: z.string().optional().describe('Optional Garmin type key, e.g. running, cycling, swimming, strength_training.'),
    }),
    annotations: READ_ONLY,
  },
  ({ start_date, end_date, limit, offset, activity_type }) =>
    run(() => {
      const r = start_date || end_date ? resolveRange(start_date, end_date) : undefined; // no dates: newest first, no filter
      return garmin.get('/activitylist-service/activities/search/activities', {
        start: offset, limit, startDate: r?.start, endDate: r?.end, activityType: activity_type,
      });
    }),
);

server.registerTool(
  'get_activity',
  {
    title: 'Get one Garmin activity',
    description: 'Full details of one activity by its activityId (from list_activities), plus any planned workout it was linked to.',
    inputSchema: z.object({ activity_id: z.string().regex(/^\d+$/, 'Numeric activityId').describe('The activityId from list_activities.') }),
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
  'get_health_data',
  {
    title: 'Get Garmin health data',
    description:
      'Daily health and wellness data for a date range. Metrics: ' +
      'daily_summary (steps, resting heart rate, stress, Body Battery, calories, intensity minutes), sleep (sleep scores and stages), hrv, body_battery, stress, steps, vo2max, weight, hydration; ' +
      `and per-day detail (max ${MAX_DETAIL_DAYS} days per call): sleep_detail, hrv_detail, heart_rate (all-day heart rate), spo2, fitness_age, food_log.`,
    inputSchema: z.object({
      metric: z.enum([...Object.keys(RANGE_METRICS), ...Object.keys(DAY_METRICS)]),
      ...range,
    }),
    annotations: READ_ONLY,
  },
  ({ metric, start_date, end_date }) =>
    run(async () => {
      const { start, end } = resolveRange(start_date, end_date);
      if (RANGE_METRICS[metric]) return garmin.get(...RANGE_METRICS[metric](start, end));
      const days = daysBetween(start, end);
      if (days.length > MAX_DETAIL_DAYS) throw new GarminError(`${metric} is per-day detail: ask for at most ${MAX_DETAIL_DAYS} days at a time.`);
      const out = {};
      for (const d of days) out[d] = await garmin.get(...DAY_METRICS[metric](d));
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
        garmin.get('/biometric-service/heartRateZones/v2'),
      ]);
      return { profile, heart_rate_zones };
    }),
);

// Runs a tool body and turns the result or a GarminError into an MCP tool result.
async function run(fn) {
  try {
    let text = JSON.stringify({ today: localDate(new Date()), data: compact(await fn()) });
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
  for (let d = start; d <= end && out.length <= MAX_DETAIL_DAYS; d = shiftDate(d, 1)) out.push(d);
  return out;
}

function shiftDate(isoDay, n) {
  const d = new Date(`${isoDay}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const localDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// Drops nulls, empty strings, empty arrays and empty objects to save space.
function compact(v) {
  if (Array.isArray(v)) return v.map(compact).filter((x) => x !== undefined);
  if (v && typeof v === 'object') {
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
