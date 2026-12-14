// Helpers shared by the Garmin and TrainingPeaks MCP servers.
import * as z from 'zod';

const MAX_CHARS = 80_000; // well inside Claude Desktop's ~150k-character tool-result limit

// An error whose message is meant for the user (shown as-is, without a stack trace).
export class UserError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export const READ_ONLY = { readOnlyHint: true, openWorldHint: true };

export const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine((d) => !Number.isNaN(Date.parse(`${d}T12:00:00Z`)) && shiftDate(d, 0) === d, 'Not a real calendar date');

export const COMPLETENESS = ['complete', 'empty', 'partial', 'unsupported', 'stale', 'unavailable', 'invalid_input'];
const RESULT = Symbol('result');
const isDay = (k) => /^\d{4}-\d{2}-\d{2}$/.test(k) && !Number.isNaN(Date.parse(`${k}T12:00:00Z`)) && shiftDate(k, 0) === k;
const MAX_MESSAGE = 2_000;
const TOO_LARGE = 'This answer is too large to send, even in part. Ask for a shorter period or fewer items.';
const UNEXPECTED = 'Unexpected error while reading the data. Try again, or ask for less data at a time.';

// A tool body's answer with metadata (see docs/dev-results.md). `paging.next(n)` returns the input
// fields that fetch what follows the first n whole records; `paging.list` pages data[list] instead of data.
export function result(data, meta = {}, paging = {}) {
  return { [RESULT]: true, data, meta, paging };
}

// Runs a tool body and turns its value, a result() or an error into an MCP tool result.
// `defaults` is meta merged under the body's meta. Plain return values work as before.
export async function run(fn, defaults = {}) {
  try {
    const out = await fn();
    const r = out?.[RESULT] ? out : { data: out, meta: {}, paging: {} };
    const meta = { ...defaults, ...r.meta };
    if (meta.completeness !== undefined && !COMPLETENESS.includes(meta.completeness)) throw new TypeError('bad completeness');
    if (meta.warnings !== undefined && !(Array.isArray(meta.warnings) && meta.warnings.every((w) => typeof w === 'string'))) throw new TypeError('bad warnings');
    const text = fit(compact(r.data) ?? null, meta, r.paging);
    return text ? { content: [{ type: 'text', text }] } : failure(TOO_LARGE);
  } catch (err) {
    if (err instanceof UserError) return failure(err.message.length <= MAX_MESSAGE ? err.message : UNEXPECTED);
    // Names, codes and messages can carry upstream bodies, paths or personal data: log and show none of them.
    console.error('Unexpected error in a tool (details withheld).');
    return failure(UNEXPECTED);
  }
}

const failure = (text) => ({ content: [{ type: 'text', text }], isError: true });
const envelope = (data, meta) => JSON.stringify({ today: localDate(new Date()), data, ...(Object.keys(meta).length && { meta }) });
const size = (v) => JSON.stringify(v)?.length ?? 0;
// Stands in for one record or day too big to send even alone, so paging always moves forward.
const tooLarge = (v) => ({ _omitted: 'too_large', chars: size(v), ...(Array.isArray(v) ? { length: v.length } : v && typeof v === 'object' ? { keys: Object.keys(v).slice(0, 50) } : {}) });

// Serializes within MAX_CHARS without cutting JSON: drops trailing whole records (arrays) or whole
// days (objects keyed by real YYYY-MM-DD dates) and says how to continue. Returns undefined if nothing fits.
function fit(data, meta, { next, list } = {}) {
  const full = envelope(data, meta);
  if (full.length <= MAX_CHARS) return full;
  // Last resort: a size outline of the whole answer, caller metadata kept, no stale continuation.
  const outline = () => {
    const { continuation, ...m } = meta;
    const t = envelope(tooLarge(data), { ...m, ...partial(meta, 'Result too large to send whole. Ask for a narrower range, fewer fields or one item.') });
    return t.length <= MAX_CHARS ? t : undefined;
  };
  const holder = list !== undefined && data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  const target = holder ? holder[list] : data;
  const keys = target && typeof target === 'object' && !Array.isArray(target) ? Object.keys(target).sort() : null;
  const days = keys?.length > 0 && keys.every(isDay);
  if (!Array.isArray(target) && !days) return outline();
  const units = (days ? keys.map((k) => target[k]) : target).map((u) => (size(u) > MAX_CHARS ? tooLarge(u) : u));
  const build = (n) => {
    const part = days ? Object.fromEntries(keys.slice(0, n).map((k, i) => [k, units[i]])) : units.slice(0, n);
    const omittedHere = units.slice(0, n).some((u) => u?._omitted === 'too_large');
    const m = { ...meta };
    if (n < units.length || omittedHere) Object.assign(m, partial(meta, omittedHere ? 'Some items were too large to send and are replaced by a size note.' : 'Result too large to send whole.'));
    if (n < units.length) {
      m.returned = { count: n, total: units.length };
      const last = days && n ? keys[n - 1] : undefined;
      let cont = next ? next(n) : undefined;
      if (!next && last) {
        const end = meta.requested?.end ?? keys.at(-1);
        if (shiftDate(last, 1) <= end) cont = { start_date: shiftDate(last, 1), end_date: end };
      }
      if (cont) m.continuation = cont;
      else delete m.continuation;
      m.warnings = [...m.warnings, cont ? 'Call again with meta.continuation for the rest.' : 'Ask for a narrower range or fewer items for the rest.'];
      if (last) {
        if (m.observed) {
          const end = m.observed.end > last ? last : m.observed.end;
          if (m.observed.start > end) delete m.observed; // no observed day was sent
          else m.observed = { ...m.observed, end };
        }
        if (Array.isArray(m.missing_dates)) m.missing_dates = m.missing_dates.filter((d) => d <= last);
        if (Array.isArray(m.missing_windows)) m.missing_windows = m.missing_windows.filter((w) => w.start <= last).map((w) => (w.end > last ? { ...w, end: last } : w));
      }
    }
    return envelope(holder ? { ...holder, [list]: part } : part, m);
  };
  // All units with size notes carry no paging overhead, so try them before searching shorter pages.
  const most = () => {
    if (build(units.length).length <= MAX_CHARS) return units.length;
    let lo = 0, hi = units.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (build(mid).length <= MAX_CHARS) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  let n = most();
  if (n === 0 && units.length && units[0]?._omitted !== 'too_large') {
    units[0] = tooLarge(units[0]); // fits alone but not beside the metadata
    n = most();
  }
  return n ? build(n) : outline();
}

function partial(meta, warning) {
  const keep = meta.completeness && !['complete', 'empty'].includes(meta.completeness);
  return { completeness: keep ? meta.completeness : 'partial', warnings: [...(meta.warnings ?? []), warning] };
}

// Every day from start to end inclusive, stopping one past `cap` so callers can detect "too long".
export function daysBetween(start, end, cap) {
  const out = [];
  for (let d = start; d <= end && out.length <= cap; d = shiftDate(d, 1)) out.push(d);
  return out;
}

export function shiftDate(isoDay, n) {
  const d = new Date(`${isoDay}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export const localDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// Drops null and empty fields from objects to save space, except YYYY-MM-DD keys (kept as null gaps). Array items are kept in place
// (as null if empty), because Garmin uses array positions as columns, e.g. [timestamp, value].
export function compact(v) {
  if (Array.isArray(v)) return v.map((x) => compact(x) ?? null);
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    const o = {};
    for (const [k, x] of Object.entries(v)) {
      const c = compact(x);
      if (c !== undefined) o[k] = c;
      else if (isDay(k)) o[k] = null; // a day without data stays visible as a gap
    }
    return Object.keys(o).length ? o : undefined;
  }
  return v === null || v === '' ? undefined : v;
}
