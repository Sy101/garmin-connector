// get_health_data: date handling, ordered chunked reads, per-part outcomes and a reply that fits.
// `data` is always an ordered list that accounts for every requested day exactly once:
// range metrics give { start_date, end_date, data | status }, per-day metrics give { date, data | status }.
// status: empty (Garmin answered with nothing), not_found (Garmin said 404: not recorded or not available, never a zero),
// unavailable (that part failed), skipped (not fetched after an earlier failure), omitted (left out to fit; ask again from there).
import { UserError, compact, daysBetween, shiftDate, localDate } from './shared.js';
import { KEY_PAGE } from './garmin.js';

export const CHUNK_DAYS = 28; // smallest per-request window reported for Garmin range endpoints; longer ranges are split
export const MAX_RANGE_DAYS = 366;
const DEFAULT_DAYS = 7;
const REPLY_BUDGET = 72_000; // shared run() cuts at 80,000; leaves room for `today`, meta and omitted markers

// Range endpoints take a start and end date in one call.
export const RANGE_METRICS = {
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
export const DAY_METRICS = {
  sleep_detail: { maxDays: 3, req: (d) => ['/sleep-service/sleep/dailySleep', { date: d }] },
  heart_rate: { maxDays: 3, req: (d) => ['/wellness-service/wellness/dailyHeartRate', { date: d }] },
  spo2: { maxDays: 3, req: (d) => [`/wellness-service/wellness/daily/spo2acclimation/${d}`] },
  hrv_detail: { maxDays: 7, req: (d) => [`/hrv-service/hrv/${d}`] },
  fitness_age: { maxDays: 14, req: (d) => [`/fitnessage-service/fitnessage/v2/${d}`] },
  food_log: { maxDays: 14, req: (d) => [`/nutrition-service/food/logs/${d}`] },
};

// Account identifiers and locations are not health data; they are dropped before anything is returned.
const PRIVATE_KEY = /^(user(Profile)?(PK|Id)|profileId|owner(Id|DisplayName|FullName)|displayName|fullName|uuid)$|latitude|longitude/i;

// Default span: the last min(7, cap) days ending at end_date (default today).
export function resolveDays(metric, start_date, end_date, today = localDate(new Date())) {
  const cap = DAY_METRICS[metric]?.maxDays ?? MAX_RANGE_DAYS;
  const end = end_date ?? today;
  const start = start_date ?? shiftDate(end, 1 - Math.min(DEFAULT_DAYS, cap));
  if (start > end) throw new UserError('start_date is after end_date.');
  const days = daysBetween(start, end, cap);
  if (days.length > cap) throw new UserError(`${metric} allows at most ${cap} days per request; ask for ${start} to ${shiftDate(start, cap - 1)} or fewer days.`);
  return days;
}

// `get(path, params, signal)` is the Garmin client's get. Returns { data, meta }; throws a UserError when nothing usable came back.
export async function healthData(get, { metric, start_date, end_date }, { today, signal } = {}) {
  const days = resolveDays(metric, start_date, end_date, today);
  const parts = [];
  if (RANGE_METRICS[metric]) {
    for (let i = 0; i < days.length; i += CHUNK_DAYS) {
      const [s, e] = [days[i], days[Math.min(i + CHUNK_DAYS, days.length) - 1]];
      parts.push({ key: { start_date: s, end_date: e }, req: RANGE_METRICS[metric](s, e) });
    }
  } else {
    for (const d of days) parts.push({ key: { date: d }, req: DAY_METRICS[metric].req(d) });
  }

  // In parallel (the client caps how many at once), in date order. A 404 only marks its own part.
  // Any other failure keeps what already arrived and stops sending the rest; a sign-in failure or a cancelled call fails it all.
  const stop = new AbortController();
  const sig = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  let fatal, firstError;
  const outcomes = await Promise.all(parts.map(async ({ req: [path, params] }) => {
    try {
      return { value: await get(path, params, sig) };
    } catch (err) {
      if (err.message?.includes(KEY_PAGE) || signal?.aborted) {
        fatal ??= err;
        stop.abort();
        return { status: 'skipped' };
      }
      if (err.status === 404) return { status: 'not_found' };
      const skipped = stop.signal.aborted && err.status === undefined; // the client refuses queued requests once aborted
      if (!skipped) firstError ??= err;
      stop.abort();
      return { status: skipped ? 'skipped' : 'unavailable' };
    }
  }));
  if (fatal) throw fatal;
  if (firstError && !outcomes.some((o) => 'value' in o)) throw new UserError(safeMessage(metric, firstError));

  const entries = parts.map(({ key }, i) => {
    const o = outcomes[i];
    if (!('value' in o)) return { ...key, status: o.status };
    const v = compact(minimize(o.value));
    const empty = v === undefined || (Array.isArray(v) && v.every((x) => x === null));
    return empty ? { ...key, status: 'empty' } : { ...key, data: v };
  });

  // Whole days or windows only: cut before the first entry that would not fit, and say where to continue.
  let size = 0, kept = 0;
  for (const e of entries) {
    size += JSON.stringify(e).length + 1;
    if (size > REPLY_BUDGET) break;
    kept++;
  }
  if (kept === 0) {
    const k = entries[0];
    throw new UserError(k.date
      ? `${metric} for ${k.date} is too large to return in one reply.`
      : `Too much ${metric} data for one reply. Ask for fewer days, for example ${k.start_date} to ${shiftDate(k.start_date, 6)}.`);
  }
  const data = entries.map((e, i) => (i < kept ? e : { ...(e.date ? { date: e.date } : { start_date: e.start_date, end_date: e.end_date }), status: 'omitted' }));
  const missing = data.filter((e) => e.status && e.status !== 'empty').map(({ data: _, ...e }) => e);
  const next = data[kept]?.date ?? data[kept]?.start_date;
  const meta = {
    source: 'garmin',
    metric,
    requested: { start_date: days[0], end_date: days.at(-1), defaulted: !start_date || !end_date },
    complete: missing.length === 0, // every part was answered; says nothing about which days the watch recorded
    missing,
    warnings: firstError ? [safeMessage(metric, firstError)] : [],
    continuation: next ? { tool: 'get_health_data', arguments: { metric, start_date: next, end_date: days.at(-1) } } : undefined,
  };
  return { data, meta };
}

// Recursively drops PRIVATE_KEY fields; array positions are kept (Garmin uses them as columns).
function minimize(v) {
  if (Array.isArray(v)) return v.map(minimize);
  if (!v || typeof v !== 'object') return v;
  return Object.fromEntries(Object.entries(v).filter(([k]) => !PRIVATE_KEY.test(k)).map(([k, x]) => [k, minimize(x)]));
}

// No upstream body or endpoint path in what the user sees.
function safeMessage(metric, err) {
  if (err.status === 429) return err.message;
  if (err.status === 403) return `Garmin does not share ${metric} through the Personal API.`;
  if (/^Could not reach Garmin/.test(err.message)) return err.message;
  return `Garmin could not provide ${metric} right now${err.status ? ` (HTTP ${err.status})` : ''}. Try again later or ask for fewer days.`;
}
