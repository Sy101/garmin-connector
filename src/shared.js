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
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

// A tool body's answer with metadata (see docs/dev-results.md). `paging.next(n)` returns the input
// fields that fetch what follows the first n whole records; `paging.list` pages data[list] instead of data.
export function result(data, meta = {}, paging = {}) {
  if (meta.completeness !== undefined && !COMPLETENESS.includes(meta.completeness)) throw new TypeError('bad completeness');
  return { [RESULT]: true, data, meta, paging };
}

// Runs a tool body and turns its value, a result() or an error into an MCP tool result.
// `defaults` is meta merged under the body's meta. Plain return values work as before.
export async function run(fn, defaults = {}) {
  try {
    const out = await fn();
    const r = out?.[RESULT] ? out : { data: out, meta: {}, paging: {} };
    const text = fit(compact(r.data) ?? null, { ...defaults, ...r.meta }, r.paging);
    if (text) return { content: [{ type: 'text', text }] };
    throw new Error('metadata alone exceeds the size limit');
  } catch (err) {
    if (err instanceof UserError) return { content: [{ type: 'text', text: err.message }], isError: true };
    // Exception messages can carry upstream bodies, paths or personal data: log and show neither.
    console.error(`Unexpected error in tool: ${err?.name ?? typeof err}${/^[A-Z0-9_]+$/.test(err?.code) ? ` (${err.code})` : ''}`);
    return { content: [{ type: 'text', text: 'Unexpected error while reading the data. Try again, or ask for less data at a time.' }], isError: true };
  }
}

const envelope = (data, meta) => JSON.stringify({ today: localDate(new Date()), data, ...(Object.keys(meta).length && { meta }) });
const size = (v) => JSON.stringify(v)?.length ?? 0;
// Stands in for one record or day too big to send even alone, so paging always moves forward.
const tooLarge = (v) => ({ _omitted: 'too_large', chars: size(v), ...(Array.isArray(v) ? { length: v.length } : v && typeof v === 'object' ? { keys: Object.keys(v).slice(0, 50) } : {}) });

// Serializes within MAX_CHARS without cutting JSON: drops trailing whole records (arrays) or whole
// days (objects keyed by YYYY-MM-DD) and says how to continue. Returns undefined if nothing fits.
function fit(data, meta, { next, list } = {}) {
  const full = envelope(data, meta);
  if (full.length <= MAX_CHARS) return full;
  const holder = list !== undefined && data && typeof data === 'object' ? data : null;
  const target = holder ? holder[list] : data;
  const days = !Array.isArray(target) && target && typeof target === 'object' && Object.keys(target).length && Object.keys(target).every((k) => ISO_DAY.test(k));
  if (!Array.isArray(target) && !days) {
    const m = partial(meta, 'Result too large to send whole. Ask for a narrower range, fewer fields or one item.');
    return fitText(tooLarge(data), m);
  }
  const keys = days ? Object.keys(target).sort() : null;
  const units = (days ? keys.map((k) => target[k]) : target).map((u) => (size(u) > MAX_CHARS ? tooLarge(u) : u));
  const build = (n) => {
    const part = days ? Object.fromEntries(keys.slice(0, n).map((k, i) => [k, units[i]])) : units.slice(0, n);
    const omittedHere = units.slice(0, n).some((u) => u?._omitted === 'too_large');
    const m = { ...meta };
    if (n < units.length || omittedHere) Object.assign(m, partial(meta, omittedHere ? 'Some items were too large to send and are replaced by a size note.' : 'Result too large to send whole.'));
    if (n < units.length) {
      m.returned = { count: n, total: units.length };
      const last = days && n ? keys[n - 1] : undefined;
      const cont = next ? next(n) : days && last ? { start_date: shiftDate(last, 1), end_date: meta.requested?.end ?? keys.at(-1) } : undefined;
      if (cont) m.continuation = cont;
      else delete m.continuation;
      m.warnings = [...m.warnings, cont ? 'Call again with meta.continuation for the rest.' : 'Ask for a narrower range or fewer items for the rest.'];
      if (last) {
        if (m.observed?.end > last) m.observed = { ...m.observed, end: last };
        for (const f of ['missing_dates']) if (Array.isArray(m[f])) m[f] = m[f].filter((d) => d <= last);
        if (Array.isArray(m.missing_windows)) m.missing_windows = m.missing_windows.filter((w) => w.start <= last).map((w) => (w.end > last ? { ...w, end: last } : w));
      }
    }
    return envelope(holder ? { ...holder, [list]: part } : part, m);
  };
  // Binary search for the most whole units that fit; length grows with n.
  const most = () => {
    let lo = 0, hi = units.length;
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
  return n ? build(n) : undefined; // undefined: not even a size note fits beside the metadata
}

function partial(meta, warning) {
  const keep = meta.completeness && !['complete', 'empty'].includes(meta.completeness);
  return { completeness: keep ? meta.completeness : 'partial', warnings: [...(meta.warnings ?? []), warning] };
}

const fitText = (data, meta) => {
  const t = envelope(data, meta);
  return t.length <= MAX_CHARS ? t : undefined;
};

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
      else if (ISO_DAY.test(k)) o[k] = null; // a day without data stays visible as a gap
    }
    return Object.keys(o).length ? o : undefined;
  }
  return v === null || v === '' ? undefined : v;
}
