// TrainingPeaks calendar (iCal feed, RFC 5545): link validation, bounded fetch, parsing and the feed-window metadata.
// The link is a secret (anyone with it can read the calendar): it never appears in a result, error or log.
import { UserError, shiftDate } from './shared.js';

// TrainingPeaks help ("Sync your calendar"): a cached feed with 5 days of history and 14 days of future workouts.
export const FEED_WINDOW = { days_back: 5, days_ahead: 14 };
const FEED_DELAY = 'TrainingPeaks can take up to 24 hours to show calendar changes in this feed.';
const MAX_LINK = 2048;
const MAX_FEED_BYTES = 5 * 1024 * 1024; // three weeks of workouts is a few hundred KB
const TIMEOUT_MS = 20_000; // whole operation: connect, redirects and body
const MAX_REDIRECTS = 3;
const DAY_MS = 86_400_000;

export const HOW_TO_LINK =
  'Tell the user how to fix it: 1) on trainingpeaks.com click your name (top right) > Settings > Account > Calendar and copy the calendar link (it starts with webcal://), ' +
  '2) in Claude Desktop open Settings > Extensions, click TrainingPeaks, paste it into "Calendar link" and save, 3) switch the extension off and on again.';

// Static texts only: nothing from the link or the response is ever put in a message.
const LINK_PROBLEMS = {
  unset: `No TrainingPeaks calendar link is set up yet. ${HOW_TO_LINK}`,
  not_a_link: `The calendar link setting does not hold exactly one link (check for extra text, spaces or line breaks). ${HOW_TO_LINK}`,
  scheme: `The calendar link should start with webcal:// or https://. ${HOW_TO_LINK}`,
  credentials: `The calendar link contains a user name or password, which a TrainingPeaks calendar link never does. ${HOW_TO_LINK}`,
  too_long: `The calendar link is too long to be a TrainingPeaks calendar link. ${HOW_TO_LINK}`,
  loopback: `The calendar link points at this computer, not at TrainingPeaks. ${HOW_TO_LINK}`,
  private: `The calendar link points at a private network address, not at TrainingPeaks. ${HOW_TO_LINK}`,
};
const FETCH_PROBLEMS = {
  // TrainingPeaks answers a reset or unknown link with HTTP 400 "Invalid key".
  rejected: `TrainingPeaks did not accept the calendar link (it may have been reset, or Premium has ended). ${HOW_TO_LINK}`,
  busy: 'TrainingPeaks is busy or unavailable right now. Try again in a few minutes.',
  http_error: 'TrainingPeaks gave an unexpected answer for the calendar. Try again in a few minutes.',
  unreachable: 'Could not reach TrainingPeaks. Check the internet connection and try again.',
  timeout: 'TrainingPeaks took too long to send the calendar. Try again in a few minutes.',
  too_large: 'The calendar feed is too large to read. Try again later; if it keeps happening, the link may not be a TrainingPeaks calendar.',
  not_calendar: `That link did not return a calendar. ${HOW_TO_LINK}`,
  redirected: `The calendar link redirected somewhere that is not a valid calendar link. ${HOW_TO_LINK}`,
};
const fail = (reason) => Object.assign(new UserError(FETCH_PROBLEMS[reason]), { reason });

// Rule, for the typed link and every redirect hop alike: loopback is refused unless the synthetic-test opt-in is set, and
// private, link-local, site-local, shared (CGNAT), benchmarking, 0.x, multicast and reserved literal addresses are always
// refused, also when written as IPv4-mapped, IPv4-compatible, IPv4-translated or NAT64 (64:ff9b::/96) IPv6. Only literal
// addresses are checked: a name that resolves to a private address is out of scope (no DNS lookup here). WHATWG URL
// already turns 0x7f.1, 2130706433 and [::ffff:127.0.0.1] into canonical forms.
function v4Kind([a, b]) {
  if (a === 127) return 'loopback';
  if (a === 0 || a === 10 || a >= 224 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19))) return 'private';
  return undefined;
}
// "[a:b::c]" (canonical, as URL serializes it) -> eight 16-bit groups, or null.
function ipv6Groups(host) {
  const s = host.slice(1, -1), [l, r] = s.split('::');
  const part = (x) => (x ? x.split(':').map((g) => (/^[0-9a-f]{1,4}$/i.test(g) ? parseInt(g, 16) : NaN)) : []);
  const g = s.includes('::') ? [...part(l), ...Array(Math.max(0, 8 - part(l).length - part(r).length)).fill(0), ...part(r)] : part(s);
  return g.length === 8 && g.every(Number.isInteger) ? g : null;
}
function addressKind(host) {
  if (/(^|\.)localhost\.?$/i.test(host)) return 'loopback';
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return v4Kind(host.split('.').map(Number));
  if (!host.startsWith('[')) return undefined;
  const g = ipv6Groups(host);
  if (!g) return 'private'; // an IPv6 literal we cannot read is not followed
  const zero = (i, j) => g.slice(i, j).every((x) => x === 0);
  if (zero(0, 7) && g[7] <= 1) return g[7] ? 'loopback' : 'private'; // ::1 and ::
  if ((zero(0, 5) && (g[5] === 0xffff || g[5] === 0)) || (zero(0, 4) && g[4] === 0xffff && g[5] === 0) || (g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6))) {
    return v4Kind([g[6] >> 8, g[6] & 255]); // IPv4-mapped, -compatible, -translated, NAT64
  }
  if ((g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0 || (g[0] & 0xff00) === 0xff00) return 'private'; // fc00::/7, fe80::/10, fec0::/10, ff00::/8
  return undefined;
}

// The documented form is a webcal:// link from Settings > Account > Calendar; webcal(s) becomes https. The host is not
// restricted because TrainingPeaks does not document it. Plain HTTP is allowed only for loopback with the test opt-in.
export function validateCalendarLink(raw, { allowLoopback = false } = {}) {
  const no = (problem) => ({ ok: false, problem, message: LINK_PROBLEMS[problem] });
  const v = (raw ?? '').trim();
  if (!v || v.includes('${')) return no('unset'); // Claude Desktop passes an unset setting as literal "${...}"
  if (v.length > MAX_LINK) return no('too_long');
  if (/[\s\x00-\x1f\x7f]/.test(v)) return no('not_a_link'); // whitespace and control characters: a bad paste
  let u;
  try {
    u = new URL(v.replace(/^webcals?:\/\//i, 'https://'));
  } catch {
    return no('not_a_link');
  }
  if (u.username || u.password) return no('credentials');
  const kind = addressKind(u.hostname), loop = kind === 'loopback';
  if (kind === 'private') return no('private');
  if (loop && !allowLoopback) return no('loopback');
  if (u.protocol !== 'https:' && !(loop && u.protocol === 'http:')) return no('scheme');
  u.hash = '';
  return { ok: true, url: u.href };
}

// For a status tool: a local check only, never the link itself.
export function calendarLinkState(raw, opts) {
  const v = validateCalendarLink(raw, opts);
  if (v.ok) return { state: 'configured' };
  return v.problem === 'unset' ? { state: 'unset', message: v.message } : { state: 'invalid', problem: v.problem, message: v.message };
}

// For a status tool's explicit live check: one fetch, and only counts come back (no titles, descriptions or link).
export async function probeCalendar(raw, opts = {}) {
  const v = calendarLinkState(raw, opts);
  if (v.state !== 'configured') return v;
  try {
    const p = parseIcs(await fetchCalendarText(validateCalendarLink(raw, opts).url, opts));
    return { state: 'ok', events: p.events.length, complete: p.complete, retrieved_at: new Date().toISOString(), feed_delay: FEED_DELAY };
  } catch (err) {
    if (err?.reason) return { state: 'failed', reason: err.reason, message: err.message };
    throw err;
  }
}

// GET with one deadline for everything, a byte cap while streaming, and redirects re-validated hop by hop.
export async function fetchCalendarText(url, { allowLoopback = false, timeoutMs = TIMEOUT_MS, maxBytes = MAX_FEED_BYTES } = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    for (let hop = 0; ; hop++) {
      const res = await fetch(url, { signal, redirect: 'manual', headers: { accept: 'text/calendar, */*;q=0.5' } });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel();
        const loc = res.headers.get('location');
        const next = loc && URL.canParse(loc, url) ? validateCalendarLink(new URL(loc, url).href, { allowLoopback }) : { ok: false };
        if (!next.ok || hop >= MAX_REDIRECTS) throw fail('redirected');
        url = next.url;
        continue;
      }
      const refuse = [400, 401, 403, 404, 410].includes(res.status) ? 'rejected' : res.status === 429 || res.status >= 500 ? 'busy' : !res.ok ? 'http_error'
        : Number(res.headers.get('content-length')) > maxBytes ? 'too_large' : null;
      if (refuse) {
        await res.body?.cancel().catch(() => {}); // release the connection
        throw fail(refuse);
      }
      const chunks = [];
      let n = 0;
      for await (const c of res.body ?? []) {
        if ((n += c.length) > maxBytes) throw fail('too_large'); // leaving the loop cancels the stream
        chunks.push(c);
      }
      // RFC 5545 folds octets, so a fold can split a UTF-8 character: unfold the bytes before decoding (latin1 maps bytes 1:1).
      const text = new TextDecoder().decode(Buffer.from(Buffer.concat(chunks).toString('latin1').replace(/(?:\r\n?|\n)[ \t]/g, ''), 'latin1'));
      if (!/BEGIN:VCALENDAR/i.test(text)) throw fail('not_calendar');
      return text;
    }
  } catch (err) {
    if (err?.reason) throw err;
    throw fail(signal.aborted ? 'timeout' : 'unreachable');
  }
}

// --- parsing ---

const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
// NAME;PARAM=value;PARAM="quoted: ; ,":value — the value starts at the first colon outside quotes.
const PROP = /^([A-Za-z0-9-]+)((?:;[A-Za-z0-9-]+=(?:"[^"]*"|[^";:])*)*):(.*)$/s;
function prop(line) {
  const m = PROP.exec(line);
  if (!m) return null;
  const params = {};
  for (const [, k, v] of m[2].matchAll(/;([A-Za-z0-9-]+)=((?:"[^"]*"|[^";:])*)/g)) params[k.toUpperCase()] = v.replace(/^"(.*)"$/s, '$1');
  return { name: m[1].toUpperCase(), params, value: m[3] };
}
const unescape = (v) => v?.replace(/\\([\\;,nN])/g, (_, c) => (c === 'n' || c === 'N' ? '\n' : c));

// DATE (all day) or DATE-TIME (floating, UTC with Z, or TZID). wallMs is the wall clock read as if it were UTC.
function icsTime(p) {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(p?.value.trim() ?? '');
  if (!m || (p.params.VALUE?.toUpperCase() === 'DATE' && m[4])) return null;
  const [y, mo, d, h = 0, mi = 0, s = 0] = m.slice(1, 7).map((x) => (x === undefined ? undefined : Number(x)));
  const wallMs = Date.UTC(y, mo - 1, d, h, mi, s);
  const t = new Date(wallMs);
  if (t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d || h > 23 || mi > 59 || s > 59) return null;
  return { day: `${m[1]}-${m[2]}-${m[3]}`, hasTime: !!m[4], utc: !!m[7], tzid: m[7] ? undefined : p.params.TZID, wallMs };
}

const formats = new Map();
// The wall clock in `zone` at instant ms, read as if it were UTC.
function wallIn(ms, zone) {
  if (formats.size > 500) formats.clear(); // bounded: zone names come from feeds
  if (!formats.has(zone)) formats.set(zone, new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  const o = Object.fromEntries(formats.get(zone).formatToParts(ms).map((x) => [x.type, x.value]));
  return Date.UTC(+o.year, o.month - 1, +o.day, +o.hour, +o.minute, +o.second);
}
const show = (wall) => { const s = new Date(wall).toISOString(); return { date: s.slice(0, 10), time: s.slice(11, 16) }; };

// libical, Mozilla and Citadel write IANA names behind these prefixes, e.g. /freeassociation.sourceforge.net/Tzfile/Europe/Zurich.
const VENDOR_PREFIX = /^\/(freeassociation\.sourceforge\.net\/(Tzfile\/)?|mozilla\.org\/[^/]+\/|softwarestudio\.org\/(Olson_[^/]+|Tzfile)\/|citadel\.org\/[^/]+\/)/i;
const ianaCache = new Map();
// The whole TZID, or the part after a listed vendor prefix, must be an IANA name; a label merely ending in one is not. Windows names are not guessed.
function ianaZone(tzid) {
  if (!ianaCache.has(tzid)) {
    const name = tzid.replace(VENDOR_PREFIX, '');
    let found;
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: name });
      found = name;
    } catch {}
    if (ianaCache.size > 500) ianaCache.clear(); // bounded: TZIDs come from feeds
    ianaCache.set(tzid, found);
  }
  return ianaCache.get(tzid);
}

// RFC 5545 3.3.5: a repeated wall time means its first occurrence; a skipped one uses the offset from before the gap.
function wallToInstant(wall, zone) {
  const before = wallIn(wall - DAY_MS, zone) - (wall - DAY_MS), after = wallIn(wall + DAY_MS, zone) - (wall + DAY_MS);
  const hits = [...new Set([before, after])].map((o) => wall - o).filter((ms) => wallIn(ms, zone) === wall).sort((a, b) => a - b);
  if (hits.length > 1) return { ms: hits[0], time_note: 'ambiguous' };
  if (hits.length) return { ms: hits[0] };
  return { ms: wall - before, time_note: 'nonexistent' };
}

// -> { date, time?, timing, ms? (an instant) | wall? (a wall clock in an unknown or floating zone), time_note? }
function resolve(t, zone, fixedZones) {
  if (!t.hasTime) return { date: t.day, timing: 'all_day' };
  const at = (ms, extra) => ({ ...show(wallIn(ms, zone)), timing: t.utc ? 'utc' : 'zoned', ms, ...extra });
  if (t.utc) return at(t.wallMs);
  if (t.tzid === undefined) return { ...show(t.wallMs), timing: 'floating', wall: t.wallMs }; // TZID="" is a zone we cannot read, below
  const iana = ianaZone(t.tzid); // a known name beats a feed's VTIMEZONE, which may list only one of its offsets
  if (iana) {
    const { ms, time_note } = wallToInstant(t.wallMs, iana);
    return at(ms, time_note && { time_note });
  }
  if (fixedZones.has(t.tzid)) return at(t.wallMs - fixedZones.get(t.tzid));
  return { ...show(t.wallMs), timing: 'unknown_zone', wall: t.wallMs, tzid: t.tzid };
}

// RFC 5545 UTC-OFFSET: +hhmm[ss], hours 00-23, minutes and seconds 00-59. Anything else is NaN and never used.
const offsetMs = (v) => { const m = /^([+-])([01]\d|2[0-3])([0-5]\d)([0-5]\d)?$/.exec(v.trim()); return m ? (m[1] === '-' ? -1 : 1) * ((+m[2] * 60 + +m[3]) * 60 + +(m[4] ?? 0)) * 1000 : NaN; };
function durationMs(v) {
  const m = /^\+?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(v.trim());
  return m ? ((((+(m[1] ?? 0) * 7 + +(m[2] ?? 0)) * 24 + +(m[3] ?? 0)) * 60 + +(m[4] ?? 0)) * 60 + +(m[5] ?? 0)) * 1000 : NaN;
}

// Rule for DTEND and DURATION alike: an end that is not finite, more than 366 days after the start, or after 9999-12-31 is
// not a reliable end, so the entry keeps only its start (no end_date, no duration). This keeps every date calculation in range.
const MAX_SPAN_MS = 366 * DAY_MS;
function addEnd(out, ev, start, zone, fixedZones) {
  const dur = ev.DURATION ? durationMs(ev.DURATION.value) : NaN;
  if (start.timing === 'all_day') {
    const end = ev.DTEND ? icsTime(ev.DTEND) : null;
    const span = end && !end.hasTime ? end.wallMs - Date.parse(`${start.date}T00:00:00Z`) : dur; // DTEND of an all-day event is exclusive
    const days = Math.floor(span / DAY_MS);
    const last = span > 0 && span <= MAX_SPAN_MS && days >= 2 ? shiftDate(start.date, days - 1) : '';
    if (/^\d{4}-/.test(last)) out.end_date = last;
    return;
  }
  let diff = dur;
  const t = !ev.DURATION && ev.DTEND ? icsTime(ev.DTEND) : null;
  if (t?.hasTime) {
    const e = resolve(t, zone, fixedZones);
    if (start.ms !== undefined && e.ms !== undefined) diff = e.ms - start.ms;
    else if (start.wall !== undefined && e.wall !== undefined && start.tzid === e.tzid) diff = e.wall - start.wall;
  }
  if (!(diff > 0 && diff <= MAX_SPAN_MS)) return;
  // The local day of the last moment (an end at midnight does not reach the next day), so ranges overlap like all-day spans.
  const last = show(start.ms !== undefined ? wallIn(start.ms + diff - 1, zone) : start.wall + diff - 1).date;
  if (!/^\d{4}-/.test(last)) return; // past year 9999
  out.duration_minutes = Math.max(1, Math.round(diff / 60_000)); // a positive duration never reads as 0
  if (last > out.date) out.end_date = last;
}

// Parses a feed into workouts in the local zone. Never throws on bad input: unreadable entries are counted and left out.
export function parseIcs(text, { zone = localZone() } = {}) {
  const stats = { skipped: 0, cancelled: 0, revisions: 0, unknown_zone: 0, recurrence_not_expanded: 0 };
  const raw = [], fixedZones = new Map(), stack = [];
  let ev = null, tz = null, truncated = 0, ended = false, cancelAll = false;
  for (const line of String(text).replace(/^\uFEFF+/, '').replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '').split('\n')) { // unfold first
    const p = prop(line);
    if (!p) continue;
    if (p.name === 'BEGIN') {
      const c = p.value.trim().toUpperCase();
      if (c === 'VEVENT') {
        if (ev) truncated++; // a VEVENT that never ended
        ev = { _i: raw.length + truncated };
      }
      if (c === 'VTIMEZONE') tz = { id: undefined, observances: [] };
      if ((c === 'STANDARD' || c === 'DAYLIGHT') && tz && stack.at(-1) === 'VTIMEZONE') tz.observances.push({ from: NaN, to: NaN });
      stack.push(c);
      continue;
    }
    if (p.name === 'END') {
      const c = p.value.trim().toUpperCase(), at = stack.lastIndexOf(c);
      if (at < 0) continue;
      const closed = stack.splice(at);
      if (closed.includes('VEVENT') && ev) (c === 'VEVENT' ? raw.push(ev) : truncated++), (ev = null);
      if (c === 'VTIMEZONE' && tz?.id) { // a fixed offset only if every observance has the same valid FROM and TO; else the zone stays unknown
        const all = new Set(tz.observances.flatMap((o) => [o.from, o.to]));
        const [only] = all;
        if (all.size === 1 && Number.isFinite(only)) fixedZones.set(tz.id, only);
      }
      if (c === 'VTIMEZONE') tz = null;
      if (c === 'VCALENDAR') ended = true;
      continue;
    }
    const top = stack.at(-1);
    if (top === 'VEVENT' && ev) {
      if (p.name === 'EXDATE') (ev.EXDATE ??= []).push(...p.value.split(',').map((x) => x.trim()));
      else ev[p.name] = p; // VALARM and other nested components are never read: alarm text is not the workout's
    } else if (top === 'VCALENDAR' && p.name === 'METHOD') cancelAll = p.value.trim().toUpperCase() === 'CANCEL'; // RFC 5546: every entry is a cancellation
    else if (top === 'VTIMEZONE' && tz && p.name === 'TZID') tz.id = p.value.trim();
    else if ((top === 'STANDARD' || top === 'DAYLIGHT') && tz?.observances.length && (p.name === 'TZOFFSETTO' || p.name === 'TZOFFSETFROM')) tz.observances.at(-1)[p.name === 'TZOFFSETTO' ? 'to' : 'from'] = offsetMs(p.value);
  }
  if (ev) truncated++;

  // Revisions of one entry share UID (and RECURRENCE-ID): the highest SEQUENCE wins, then the newest stamp, then the later one.
  const byKey = new Map();
  const uidOf = (e) => e.UID?.value.trim() || undefined; // a blank UID is no UID, everywhere below
  const rank = (e) => [Number.parseInt(e.SEQUENCE?.value, 10) || 0, (e['LAST-MODIFIED'] ?? e.DTSTAMP)?.value.trim() ?? ''];
  for (const e of raw) {
    const uid = uidOf(e);
    const key = uid ? `${uid}\u0000${e['RECURRENCE-ID']?.value.trim() ?? ''}` : `\u0001${e._i}`;
    const old = byKey.get(key);
    if (old) {
      stats.revisions++;
      const [a, b] = [rank(old), rank(e)];
      if (a[0] > b[0] || (a[0] === b[0] && a[1] > b[1])) continue;
    }
    byKey.set(key, e);
  }
  const entries = [...byKey.values()];
  // shortcut: an override or EXDATE matches the first occurrence by its literal value; equal instants written differently are missed.
  const replaced = new Set(entries.filter((e) => e['RECURRENCE-ID'] && uidOf(e)).map((e) => `${uidOf(e)}\u0000${e['RECURRENCE-ID'].value.trim()}`));

  const events = [], cancelledDates = [], series = [];
  for (const e of entries) {
    const t = icsTime(e.DTSTART);
    if (!t) { stats.skipped++; continue; }
    const start = resolve(t, zone, fixedZones);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start.date)) { stats.skipped++; continue; } // local date past year 9999
    // A cancelling revision of a moved entry is counted on its revised (new) date, the only one the winning revision carries.
    if (cancelAll || e.STATUS?.value.trim().toUpperCase() === 'CANCELLED') { stats.cancelled++; cancelledDates.push(start.date); continue; }
    const repeats = !!(e.RRULE || e.RDATE);
    if (repeats) stats.recurrence_not_expanded++, series.push(start.date); // counted even when its first date is replaced or excluded below
    const first = e.DTSTART.value.trim();
    if (repeats && ((uidOf(e) && replaced.has(`${uidOf(e)}\u0000${first}`)) || e.EXDATE?.includes(first))) continue; // shown by its override, or excluded
    const out = { date: start.date, time: start.time, timing: start.timing, time_note: start.time_note };
    if (start.timing === 'unknown_zone') stats.unknown_zone++;
    addEnd(out, e, start, zone, fixedZones);
    Object.assign(out, {
      title: unescape(e.SUMMARY?.value),
      description: unescape(e.DESCRIPTION?.value),
      status: e.STATUS && e.STATUS.value.trim().toUpperCase() !== 'CONFIRMED' ? e.STATUS.value.trim().toLowerCase() : undefined,
      recurrence: repeats ? 'not_expanded' : e['RECURRENCE-ID'] ? 'moved_occurrence' : undefined,
    });
    events.push([`${out.date} ${out.time ?? ''}\u0000${out.title ?? ''}\u0000${uidOf(e) ?? ''}\u0000${String(e._i).padStart(9, '0')}`, out]);
  }
  events.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)); // stable for paging by offset
  const complete = ended && !truncated;
  const parsed = { events: events.map(([, o]) => o), cancelledDates, series, stats, complete, zone };
  parsed.warnings = warnings(parsed, parsed.events.filter((e) => e.timing === 'unknown_zone').length, series.length);
  return parsed;
}

function warnings({ stats, complete }, unknown, repeating) {
  return [
    !complete && 'The calendar feed looked incomplete (cut off), so some entries may be missing. Try again later.',
    stats.skipped && `${stats.skipped} calendar entries could not be read and were left out.`,
    unknown && `${unknown} entries use a time zone this extension cannot read; their times are shown as written in the feed and may really fall up to two days earlier or later.`,
    repeating && `${repeating} repeating entries are not expanded: only first dates and moved dates are listed, so other repeats may be missing (a series that has already ended still counts here).`,
  ].filter(Boolean);
}

// The requested days vs what the feed can hold: empty inside the window is "no workouts", outside it is "unknown".
export function selectPlanned(parsed, { start, end, today, offset = 0, retrievedAt = new Date().toISOString() }) {
  const win = { start: shiftDate(today, -FEED_WINDOW.days_back), end: shiftDate(today, FEED_WINDOW.days_ahead) };
  const inRange = parsed.events.filter((e) => e.date <= end && (e.end_date ?? e.date) >= start);
  const observed = { start: start > win.start ? start : win.start, end: end < win.end ? end : win.end };
  const covered = observed.start <= observed.end;
  const missing = [];
  if (start < win.start) missing.push({ start, end: end < win.start ? end : shiftDate(win.start, -1), reason: 'outside_feed_window' });
  if (end > win.end) missing.push({ start: start > win.end ? start : shiftDate(win.end, 1), end, reason: 'outside_feed_window' });
  const cancelled = parsed.cancelledDates.filter((d) => d >= start && d <= end).length;
  // Repeats are never expanded (rule): any live series starting by `end` might repeat in range, even after UNTIL or COUNT
  // ends it (not evaluated), so such a reply is never 'empty' or 'complete'.
  const repeating = parsed.series.filter((d) => d <= end).length;
  // Rule: the true local date of a timed entry in an unreadable zone differs from its written date by the user's UTC offset
  // minus the feed zone's. Real offsets span +14 to -12 hours, so up to 26 hours: two calendar days either way. Any such
  // entry written within two days of the range is counted and makes the reply 'partial', whether or not it is listed.
  const unknown = parsed.events.filter((e) => e.timing === 'unknown_zone' && e.date <= shiftDate(end, 2) && (e.end_date ?? e.date) >= shiftDate(start, -2)).length;
  const warn = [
    ...warnings(parsed, unknown, repeating),
    missing.length && `The TrainingPeaks calendar only covers about ${FEED_WINDOW.days_back} days back and ${FEED_WINDOW.days_ahead} days ahead (${win.start} to ${win.end}), so other dates are unknown, not free. For past workouts use tp_workouts.`,
  ].filter(Boolean);
  const meta = {
    source: 'trainingpeaks_calendar',
    requested: { start, end },
    feed_window: win,
    ...(covered && { observed }),
    retrieved_at: retrievedAt,
    feed_delay: FEED_DELAY,
    local_time_zone: parsed.zone,
    completeness: !covered && !inRange.length ? 'unavailable' : missing.length || !parsed.complete || repeating || unknown || parsed.stats.skipped ? 'partial' : inRange.length ? 'complete' : 'empty',
    ...(missing.length && { missing_windows: missing }),
    ...(cancelled && { cancelled }),
    ...(repeating && { recurrence_not_expanded: repeating }),
    ...(unknown && { unknown_zone: unknown }),
    ...(parsed.stats.skipped && { skipped: parsed.stats.skipped }),
    ...(warn.length && { warnings: warn }),
  };
  return { list: inRange.slice(offset), meta };
}

// The tp_planned_workouts body: validate locally, fetch once, parse, select.
export async function plannedWorkouts({ link, start, end, today, offset = 0, allowLoopback = false, timeoutMs }) {
  const v = validateCalendarLink(link, { allowLoopback });
  if (!v.ok) throw new UserError(v.message);
  const text = await fetchCalendarText(v.url, { allowLoopback, timeoutMs });
  return selectPlanned(parseIcs(text), { start, end, today, offset, retrievedAt: new Date().toISOString() });
}
