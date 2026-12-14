// get_health_data: date handling, ordered chunked reads, per-part outcomes and a reply that fits.
// `data` is always an ordered list that accounts for every requested day exactly once:
// range metrics give { start_date, end_date, data | status }, per-day metrics give { date, data | status }.
// status: empty (Garmin answered with nothing), not_found (Garmin said 404: not recorded or not available, never a zero),
// not_shared (403), unavailable (that part failed), skipped (not fetched after an earlier failure),
// too_large (cannot be sent even alone: `chars`, and for several days a strictly smaller `narrower` request),
// omitted (left out to fit; ask again from there). `meta` follows the shared result contract (docs/dev-results.md).
import { UserError, compact, daysBetween, shiftDate, localDate } from './shared.js';
import { KEY_PAGE } from './garmin.js';

export const CHUNK_DAYS = 28; // smallest per-request window reported for Garmin range endpoints; longer ranges are split
export const MAX_RANGE_DAYS = 366;
const DEFAULT_DAYS = 7;
const MAX_REPLY = 80_000; // shared run()'s limit for the whole JSON text, `today` and meta included
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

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
const PRIVATE_KEY = /^(user(Profile)?(PK|Id|Number)|user(Name|DisplayName|FullName)|profileId|owner\w*|displayName|fullName|firstName|lastName|nickname|e?mail(Address)?|birthDate|dateOfBirth|gender|uuid|locationName|profileImage\w*)$|latitude|longitude/i;

// Default span: the last min(7, cap) days ending at end_date (default today).
export function resolveDays(metric, start_date, end_date, today = localDate(new Date())) {
  const cap = DAY_METRICS[metric]?.maxDays ?? MAX_RANGE_DAYS;
  const end = end_date ?? today;
  const start = start_date ?? shiftDate(end, 1 - Math.min(DEFAULT_DAYS, cap));
  if (start > end) throw new UserError(end_date ? 'start_date is after end_date.' : `start_date is after today (${end}); there is no data for future days yet.`);
  const days = daysBetween(start, end, cap);
  if (days.length > cap) throw new UserError(`${metric} allows at most ${cap} days per request; ask for ${start} to ${shiftDate(start, cap - 1)} or fewer days.`);
  return days;
}

// Key-fix text kept here so no client message is ever passed through (mirrors garmin.js HOW_TO_FIX).
const KEY_FIX =
  `Tell the user how to fix it: 1) open ${KEY_PAGE} (signed in to Garmin Connect), ` +
  '2) click "Create Key", accept the terms, choose "1 year", and copy the key, ' +
  '3) in Claude Desktop open Settings > Extensions, click the Garmin Connect extension, paste the new key into its settings and save, ' +
  '4) switch the extension off and on again (or restart Claude Desktop) so the new key is used.';
const KEY_PROBLEM = {
  missing_key: 'No Garmin key has been set up yet.',
  placeholder_key: 'The Garmin key setting is still empty (Claude Desktop passed a placeholder instead of a key).',
  malformed_key: 'The Garmin key setting does not look like a key: it contains spaces, line breaks, quotes or other characters a key never has, probably from copying.',
  bad_key: 'Garmin did not accept the key: it is mistyped, expired, or was deleted.',
};
const CANCELLED = 'The request was cancelled before Garmin answered.';
const SKIP = new Error('skipped after an earlier failure'); // our abort reason
// shortcut: the current client has no err.code, so its fixed key, network and skip messages are recognised by their start;
// drop these once the transport with err.code is merged.
const LEGACY = [
  [/^No Garmin key has been set up yet\./, 'missing_key'],
  [/^Garmin did not accept the key:/, 'bad_key'],
  [/^Could not reach Garmin \(no connection\)/, 'offline'],
  [/^Could not reach Garmin \(timed out\)/, 'timeout'],
  [/^Skipped: an earlier part of this request failed\./, 'skipped'],
];

// One kind per failure, from status and code only (never from free text, except the legacy prefixes above).
function kind(err) {
  if (err === SKIP) return 'skipped';
  const code = err?.code ?? (typeof err?.message === 'string' ? LEGACY.find(([re]) => re.test(err.message))?.[1] : undefined);
  if (Object.hasOwn(KEY_PROBLEM, code) || err?.status === 401) return Object.hasOwn(KEY_PROBLEM, code) ? code : 'bad_key';
  if (code === 'cancelled' || code === 'skipped' || code === 'offline' || code === 'timeout') return code;
  if (err?.status === 404) return 'not_found';
  if (err?.status === 403 || code === 'not_shared') return 'not_shared';
  if (err?.status === 429 || err?.status === 503 || code === 'busy') return 'busy';
  return 'unavailable';
}

// A thrown value as plain fields, read once. Anything that throws while being read (a hostile getter, a Proxy, a code
// whose toString throws) is just 'unavailable', so no raw error escapes and siblings are still stopped.
function classify(err, ours) {
  try {
    let k = kind(err);
    // After our own stop (not the caller's), however a client reports an aborted request it is a skipped part.
    if (ours && (k === 'cancelled' || err?.name === 'AbortError')) k = 'skipped';
    const status = err?.status;
    const at = err?.retryAt;
    return { k, status: Number.isInteger(status) ? status : undefined, at: typeof at === 'number' && Math.abs(at) <= 8.64e15 ? at : undefined }; // Date's range
  } catch {
    return { k: 'unavailable' };
  }
}
const iso = (at) => (at === undefined ? undefined : new Date(at).toISOString());

function message(metric, k, info = {}) {
  if (Object.hasOwn(KEY_PROBLEM, k)) return `${KEY_PROBLEM[k]} ${KEY_FIX}`;
  if (k === 'cancelled') return CANCELLED;
  if (k === 'not_shared') return `Garmin does not share ${metric} through the Personal API.`;
  if (k === 'offline') return 'Could not reach Garmin (no connection). Check the internet connection and try again.';
  if (k === 'timeout') return 'Garmin did not answer in time. Try again in a few minutes, or ask for fewer days.';
  if (k === 'busy') {
    const at = iso(info.at);
    return `Garmin is limiting requests right now. ${at ? `Try again after ${at}` : 'Wait a few minutes'}, and ask for fewer days at a time.`;
  }
  return `Garmin could not provide ${metric} right now${info.status ? ` (HTTP ${info.status})` : ''}. Try again later or ask for fewer days.`;
}

// `get(path, params, signal)` is the Garmin client's get. Returns { data, meta }; throws a UserError with fixed text
// when the call is cancelled, the key is the problem, or nothing usable came back.
export async function healthData(get, { metric, start_date, end_date }, { today, signal } = {}) {
  const days = resolveDays(metric, start_date, end_date, today);
  if (signal?.aborted) throw new UserError(CANCELLED);
  const parts = [];
  if (RANGE_METRICS[metric]) {
    for (let i = 0; i < days.length; i += CHUNK_DAYS) {
      const [s, e] = [days[i], days[Math.min(i + CHUNK_DAYS, days.length) - 1]];
      parts.push({ key: { start_date: s, end_date: e }, days: days.slice(i, i + CHUNK_DAYS), req: RANGE_METRICS[metric](s, e) });
    }
  } else {
    for (const d of days) parts.push({ key: { date: d }, days: [d], req: DAY_METRICS[metric].req(d) });
  }

  // In parallel (the client caps how many at once), in date order. A 404 only marks its own part. Any other failure
  // keeps what already arrived and stops sending the rest; a key problem or a cancelled call fails it all.
  const stop = new AbortController();
  const onAbort = () => stop.abort(SKIP);
  signal?.addEventListener('abort', onAbort, { once: true });
  let outcomes;
  try {
    outcomes = await Promise.all(parts.map(async ({ req: [path, params] }) => {
      try {
        return { value: await get(path, params, stop.signal) };
      } catch (err) {
        const info = classify(err, stop.signal.aborted && !signal?.aborted);
        if (info.k !== 'not_found') stop.abort(SKIP);
        return info;
      }
    }));
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  if (signal?.aborted || outcomes.some((o) => o.k === 'cancelled')) throw new UserError(CANCELLED);
  const fatal = outcomes.find((o) => Object.hasOwn(KEY_PROBLEM, o.k));
  if (fatal) throw new UserError(message(metric, fatal.k));
  // The failure to report: the busy one with the latest retry time if any (so warning and retry_at agree), else the first.
  const failures = outcomes.filter((o) => o.k && o.k !== 'not_found' && o.k !== 'skipped');
  const failed = failures.filter((o) => o.at !== undefined).sort((a, b) => a.at - b.at).at(-1) ?? failures[0];
  if (failed && !outcomes.some((o) => 'value' in o)) throw new UserError(message(metric, failed.k, failed));

  const entries = parts.map(({ key }, i) => {
    const o = outcomes[i];
    if (!('value' in o)) return { ...key, status: o.k === 'busy' || o.k === 'offline' || o.k === 'timeout' ? 'unavailable' : o.k };
    const v = compact(minimize(o.value));
    if (v === undefined || (Array.isArray(v) && v.every((x) => x === null))) return { ...key, status: 'empty' };
    return { ...key, data: v };
  });
  const extra = { warnings: failed ? [message(metric, failed.k, failed)] : [], retry_at: iso(failed?.at) };
  const reply = (data) => {
    const meta = describe(metric, days, parts, data, extra);
    return { data, meta, size: JSON.stringify({ today: localDate(new Date()), data, meta }).length };
  };
  const keyOf = (e) => (e.date ? { date: e.date } : { start_date: e.start_date, end_date: e.end_date });
  const omit = (e) => ({ ...keyOf(e), status: 'omitted' });

  // too_large only when an entry cannot be sent even as the only data, with its meta, in one reply.
  entries.forEach((e, i) => {
    if (!e.data || reply(entries.map((x, j) => (j === i ? x : omit(x)))).size <= MAX_REPLY) return;
    const span = parts[i].days;
    const chars = JSON.stringify(e).length;
    // Strictly smaller and inside the window, sized from what did not fit; follow it, then continue from the day after.
    const n = Math.min(span.length - 1, Math.max(1, Math.floor((span.length * MAX_REPLY * 0.9) / chars)));
    entries[i] = { ...keyOf(e), status: 'too_large', chars, ...(e.start_date && span.length > 1 && { narrower: { start_date: span[0], end_date: span[n - 1] } }) };
  });
  // Whole days or windows only: the most leading entries whose reply, meta included, fits; the rest are omitted.
  for (let kept = entries.length; kept > 0; kept--) {
    const r = reply(entries.map((e, i) => (i < kept ? e : omit(e))));
    if (r.size <= MAX_REPLY) return { data: r.data, meta: r.meta };
  }
  throw new UserError(`Too much ${metric} data for one reply. Ask for fewer days at a time.`);
}

// meta per the shared contract: what was asked, which days the data shows, what is missing and where to continue.
// A day counts as present only when the reply shows it: a per-day answer, or a row whose calendarDate names it.
function describe(metric, days, parts, data, { warnings, retry_at }) {
  const present = new Set(), missing = [], windows = [];
  let unverified = false, anyData = false, gaps = false;
  data.forEach((e, i) => {
    const span = parts[i].days;
    const win = { start: span[0], end: span.at(-1) };
    if (e.status === 'omitted') return;
    if (e.status) {
      gaps ||= e.status !== 'empty' && e.status !== 'not_found';
      windows.push({ ...win, reason: e.status, ...(e.narrower && { narrower: e.narrower }) });
      if (e.status !== 'too_large') missing.push(...span);
      return;
    }
    anyData = true;
    if (e.date) return present.add(e.date);
    const rows = Array.isArray(e.data) ? e.data.filter((r) => r !== null) : null;
    if (!rows?.length || !rows.every((r) => typeof r?.calendarDate === 'string' && ISO_DAY.test(r.calendarDate))) return (unverified = true);
    const seen = new Set(rows.map((r) => r.calendarDate));
    for (const d of span) {
      if (seen.has(d)) present.add(d);
      else missing.push(d); // no row for that day: absent, never a zero or a rest day
    }
  });
  const omitted = data.find((e) => e.status === 'omitted');
  const dated = [...present].sort();
  const completeness = !anyData && !gaps && !omitted ? 'empty' : gaps || omitted || missing.length ? 'partial' : unverified ? undefined : 'complete';
  if (unverified) warnings = [...warnings, `Garmin answered, but which days have ${metric} records was not checked; do not treat a day without a record as zero or rest.`];
  return {
    source: 'garmin',
    metric,
    requested: { start: days[0], end: days.at(-1) },
    ...(dated.length && { observed: { start: dated[0], end: dated.at(-1) } }),
    ...(completeness && { completeness }),
    ...(missing.length && { missing_dates: missing.sort() }),
    ...(windows.length && { missing_windows: windows }),
    ...(warnings.length && { warnings }),
    ...(retry_at && { retry_at }),
    ...(omitted && { continuation: { start_date: omitted.date ?? omitted.start_date, end_date: days.at(-1) } }),
  };
}

// Recursively drops PRIVATE_KEY fields; array positions are kept (Garmin uses them as columns).
function minimize(v) {
  if (Array.isArray(v)) return v.map(minimize);
  if (!v || typeof v !== 'object') return v;
  return Object.fromEntries(Object.entries(v).filter(([k]) => !PRIVATE_KEY.test(k)).map(([k, x]) => [k, minimize(x)]));
}
