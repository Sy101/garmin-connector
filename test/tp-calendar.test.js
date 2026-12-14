// Unit tests for the TrainingPeaks calendar (iCal) module: parsing, time zones, revisions, link validation, window metadata.
// Synthetic feeds only. Expected instants are worked out by hand from the published zone rules, not from the code under test.
import { blocked } from './no-network.js'; // first: no test below can reach a non-loopback host
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { parseIcs, validateCalendarLink, selectPlanned, FEED_WINDOW, calendarLinkState, probeCalendar, fetchCalendarText } from '../src/tp-calendar.js';

const cal = (...lines) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', ...lines, 'END:VCALENDAR'].join('\r\n');
const ev = (uid, ...lines) => ['BEGIN:VEVENT', `UID:${uid}`, 'DTSTAMP:20261201T000000Z', ...lines, 'END:VEVENT'];
const one = (text, zone = 'UTC') => {
  const p = parseIcs(text, { zone });
  assert.equal(p.events.length, 1, JSON.stringify(p));
  return p.events[0];
};
const pick = (e) => ({ date: e.date, time: e.time, timing: e.timing });

// --- time zones ---

test('UTC instants are shown in the local zone', () => {
  assert.deepEqual(pick(one(cal(...ev('a', 'DTSTART:20261213T043000Z', 'SUMMARY:x')), 'Europe/Zurich')), { date: '2026-12-13', time: '05:30', timing: 'utc' });
  assert.deepEqual(pick(one(cal(...ev('a', 'DTSTART:20261213T043000Z')), 'America/Los_Angeles')), { date: '2026-12-12', time: '20:30', timing: 'utc' });
});

test('a named zone (audit T5: 23:30 New York on the 12th is 05:30 on the 13th in Zurich)', () => {
  assert.deepEqual(pick(one(cal(...ev('a', 'DTSTART;TZID=America/New_York:20261212T233000')), 'Europe/Zurich')), { date: '2026-12-13', time: '05:30', timing: 'zoned' });
  // quoted TZID, lower-case parameter name, summer time (EDT, UTC-4)
  assert.deepEqual(pick(one(cal(...ev('a', 'DTSTART;tzid="America/New_York":20260701T200000')), 'Asia/Tokyo')), { date: '2026-07-02', time: '09:00', timing: 'zoned' });
});

test('floating times are wall-clock times, the same in every zone', () => {
  for (const zone of ['UTC', 'Pacific/Auckland', 'America/Los_Angeles']) {
    assert.deepEqual(pick(one(cal(...ev('a', 'DTSTART:20261212T233000')), zone)), { date: '2026-12-12', time: '23:30', timing: 'floating' });
  }
});

test('an unknown zone keeps the time as written and is flagged', () => {
  const p = parseIcs(cal(...ev('a', 'DTSTART;TZID="(UTC+01:00) Amsterdam, Berlin":20261212T233000')), { zone: 'Asia/Tokyo' });
  assert.deepEqual(pick(p.events[0]), { date: '2026-12-12', time: '23:30', timing: 'unknown_zone' });
  assert.equal(p.stats.unknown_zone, 1);
  assert.match(p.warnings.join(' '), /time zone/i);
});

test('a fixed-offset VTIMEZONE in the feed is honoured; one with changing offsets and no known name is not guessed', () => {
  const fixed = cal('BEGIN:VTIMEZONE', 'TZID:Coach Time', 'BEGIN:STANDARD', 'DTSTART:19700101T000000', 'TZOFFSETFROM:+0530', 'TZOFFSETTO:+0530', 'END:STANDARD', 'END:VTIMEZONE',
    ...ev('a', 'DTSTART;TZID=Coach Time:20261213T080000'));
  assert.deepEqual(pick(one(fixed, 'UTC')), { date: '2026-12-13', time: '02:30', timing: 'zoned' });
  const dst = cal('BEGIN:VTIMEZONE', 'TZID:Coach DST', 'BEGIN:STANDARD', 'DTSTART:19701025T030000', 'TZOFFSETFROM:+0200', 'TZOFFSETTO:+0100', 'END:STANDARD',
    'BEGIN:DAYLIGHT', 'DTSTART:19700329T020000', 'TZOFFSETFROM:+0100', 'TZOFFSETTO:+0200', 'END:DAYLIGHT', 'END:VTIMEZONE',
    ...ev('a', 'DTSTART;TZID=Coach DST:20261213T080000'));
  assert.deepEqual(pick(one(dst, 'UTC')), { date: '2026-12-13', time: '08:00', timing: 'unknown_zone' });
});

test('DST: a repeated wall time uses the first occurrence; a skipped one moves forward (RFC 5545 3.3.5)', () => {
  // 1 Nov 2026 01:30 happens twice in New York: first at EDT (UTC-4) = 05:30Z.
  const amb = one(cal(...ev('a', 'DTSTART;TZID=America/New_York:20261101T013000')), 'UTC');
  assert.deepEqual(pick(amb), { date: '2026-11-01', time: '05:30', timing: 'zoned' });
  assert.equal(amb.time_note, 'ambiguous');
  // 25 Oct 2026 02:30 happens twice in Zurich: first at CEST (UTC+2) = 00:30Z.
  assert.equal(one(cal(...ev('a', 'DTSTART;TZID=Europe/Zurich:20261025T023000')), 'UTC').time, '00:30');
  // 8 Mar 2026 02:30 does not exist in New York; RFC 5545 uses the offset before the gap (UTC-5) = 07:30Z = 03:30 EDT.
  const gap = one(cal(...ev('a', 'DTSTART;TZID=America/New_York:20260308T023000')), 'America/New_York');
  assert.deepEqual(pick(gap), { date: '2026-03-08', time: '03:30', timing: 'zoned' });
  assert.equal(gap.time_note, 'nonexistent');
  // An ordinary time has no note.
  assert.equal(one(cal(...ev('a', 'DTSTART;TZID=America/New_York:20261101T033000')), 'UTC').time_note, undefined);
});

test('all-day events keep their date in every zone; multi-day ones report an inclusive end', () => {
  for (const zone of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
    const e = one(cal(...ev('a', 'DTSTART;VALUE=DATE:20261215', 'DTEND;VALUE=DATE:20261216')), zone);
    assert.deepEqual([e.date, e.time, e.timing, e.end_date], ['2026-12-15', undefined, 'all_day', undefined]);
  }
  assert.equal(one(cal(...ev('a', 'DTSTART:20261215'))).timing, 'all_day'); // bare 8-digit value
  assert.equal(one(cal(...ev('a', 'DTSTART;VALUE=DATE:20261215', 'DTEND;VALUE=DATE:20261218'))).end_date, '2026-12-17');
  assert.equal(one(cal(...ev('a', 'DTSTART;VALUE=DATE:20261215', 'DURATION:P2D'))).end_date, '2026-12-16');
});

// --- duration ---

test('duration comes from DTEND or DURATION only when reliable', () => {
  const dur = (...l) => one(cal(...ev('a', ...l))).duration_minutes;
  assert.equal(dur('DTSTART:20261213T060000Z', 'DTEND:20261213T073000Z'), 90);
  assert.equal(dur('DTSTART:20261213T060000Z', 'DURATION:PT45M'), 45);
  assert.equal(dur('DTSTART:20261213T060000Z', 'DURATION:P1DT1H'), 1500);
  assert.equal(dur('DTSTART:20261213T060000Z', 'DURATION:P1W'), 10080);
  assert.equal(dur('DTSTART:20261213T060000', 'DTEND:20261213T070500'), 65); // both floating
  assert.equal(dur('DTSTART;TZID=America/New_York:20261213T060000', 'DTEND:20261213T120000Z'), 60); // 11:00Z to 12:00Z
  assert.equal(dur('DTSTART:20261213T060000Z', 'DTEND:20261213T050000Z'), undefined); // ends before it starts
  assert.equal(dur('DTSTART:20261213T060000Z', 'DURATION:-PT5M'), undefined);
  assert.equal(dur('DTSTART:20261213T060000Z', 'DURATION:bogus'), undefined);
  assert.equal(dur('DTSTART;TZID=Nowhere/Land:20261213T060000', 'DTEND:20261213T070000Z'), undefined); // unknown start zone
  assert.equal(dur('DTSTART:20261213T060000Z'), undefined);
});

// --- cancellations, revisions, recurrence ---

test('cancelled events are dropped and counted', () => {
  const p = parseIcs(cal(...ev('a', 'DTSTART:20261213', 'SUMMARY:keep'), ...ev('b', 'DTSTART:20261214', 'STATUS:CANCELLED', 'SUMMARY:gone')), { zone: 'UTC' });
  assert.deepEqual(p.events.map((e) => e.title), ['keep']);
  assert.equal(p.stats.cancelled, 1);
});

test('revisions of one UID: highest SEQUENCE wins, then newest DTSTAMP; a cancelled revision removes it', () => {
  const v = (seq, stamp, title, extra = []) => ['BEGIN:VEVENT', 'UID:w1', `SEQUENCE:${seq}`, `DTSTAMP:${stamp}`, 'DTSTART:20261213', `SUMMARY:${title}`, ...extra, 'END:VEVENT'];
  let p = parseIcs(cal(...v(2, '20261201T000000Z', 'second'), ...v(1, '20261205T000000Z', 'first')), { zone: 'UTC' });
  assert.deepEqual(p.events.map((e) => e.title), ['second']);
  assert.equal(p.stats.revisions, 1);
  p = parseIcs(cal(...v(0, '20261205T000000Z', 'newer'), ...v(0, '20261201T000000Z', 'older')), { zone: 'UTC' });
  assert.deepEqual(p.events.map((e) => e.title), ['newer']);
  p = parseIcs(cal(...v(0, '20261201T000000Z', 'plan'), ...v(1, '20261202T000000Z', 'plan', ['STATUS:CANCELLED'])), { zone: 'UTC' });
  assert.deepEqual(p.events, []);
  assert.equal(p.stats.cancelled, 1);
  // Same day, different UIDs: both kept (doubles are real).
  p = parseIcs(cal(...ev('am', 'DTSTART:20261213T060000Z', 'SUMMARY:AM'), ...ev('pm', 'DTSTART:20261213T170000Z', 'SUMMARY:PM')), { zone: 'UTC' });
  assert.deepEqual(p.events.map((e) => e.title), ['AM', 'PM']);
});

test('recurrence is not expanded but labelled; overrides and EXDATE replace the first occurrence', () => {
  let p = parseIcs(cal(...ev('r', 'DTSTART:20261214T060000Z', 'RRULE:FREQ=WEEKLY;COUNT=4', 'SUMMARY:Weekly')), { zone: 'UTC' });
  assert.equal(p.events.length, 1);
  assert.equal(p.events[0].recurrence, 'not_expanded');
  assert.equal(p.stats.recurrence_not_expanded, 1);
  assert.match(p.warnings.join(' '), /repeat/i);
  p = parseIcs(cal(...ev('r', 'DTSTART:20261214T060000Z', 'RRULE:FREQ=WEEKLY;COUNT=4', 'SUMMARY:Weekly'),
    ...ev('r', 'RECURRENCE-ID:20261214T060000Z', 'DTSTART:20261215T070000Z', 'SUMMARY:Moved')), { zone: 'UTC' });
  assert.deepEqual(p.events.map((e) => [e.date, e.title]), [['2026-12-15', 'Moved']]);
  p = parseIcs(cal(...ev('r', 'DTSTART:20261214T060000Z', 'RRULE:FREQ=WEEKLY;COUNT=4', 'EXDATE:20261214T060000Z', 'SUMMARY:Weekly')), { zone: 'UTC' });
  assert.deepEqual(p.events, []);
});

// --- lexical: folding, escapes, quoting, alarms, minimisation ---

test('folding, escapes, quoted parameters, case and LF-only files', () => {
  const text = ['begin:vcalendar', 'BEGIN:VEVENT', 'UID:x', 'DTSTART;X-NOTE="a:b;c":20261213', 'summary:Bike\\: 3x15\\, hard\\; then \\\\ easy',
    'DESCRIPTION:Line one\\nLine', '\ttwo and', '  three', 'END:VEVENT', 'end:vcalendar'].join('\n');
  const e = one(text);
  assert.equal(e.date, '2026-12-13');
  assert.equal(e.title, 'Bike\\: 3x15, hard; then \\ easy'); // "\:" is not an RFC 5545 escape and stays as written
  assert.equal(e.description, 'Line one\nLinetwo and three');
});

test('alarms, attendees, organisers, locations and URLs are not returned', () => {
  const e = one(cal(...ev('a', 'DTSTART:20261213', 'SUMMARY:Run', 'DESCRIPTION:Easy', 'LOCATION:Home address 1', 'URL:https://example.invalid/private',
    'ORGANIZER:mailto:coach@example.invalid', 'ATTENDEE:mailto:me@example.invalid', 'X-SECRET:marker-xyz',
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:ALARM-TEXT', 'TRIGGER:-PT15M', 'END:VALARM')));
  assert.equal(e.description, 'Easy');
  const json = JSON.stringify(e);
  for (const s of ['Home address', 'private', 'coach@', 'me@', 'marker-xyz', 'ALARM-TEXT']) assert.ok(!json.includes(s), s);
});

// --- malformed input ---

test('malformed events are skipped and counted, never thrown', () => {
  const p = parseIcs(cal(...ev('ok', 'DTSTART:20261213', 'SUMMARY:good'), ...ev('bad1', 'DTSTART:20261340'), ...ev('bad2', 'DTSTART:20261213T256000Z'),
    ...ev('bad3', 'SUMMARY:no start'), 'garbage line without colon', ...ev('bad4', 'DTSTART;TZID=America/New_York:2026-12-13')), { zone: 'UTC' });
  assert.deepEqual(p.events.map((e) => e.title), ['good']);
  assert.equal(p.stats.skipped, 4);
  assert.match(p.warnings.join(' '), /could not be read/i);
});

test('a truncated feed is flagged as incomplete', () => {
  const text = ['BEGIN:VCALENDAR', ...ev('a', 'DTSTART:20261213', 'SUMMARY:ok'), 'BEGIN:VEVENT', 'UID:b', 'DTSTART:20261214', 'SUMMARY:cut'].join('\r\n');
  const p = parseIcs(text, { zone: 'UTC' });
  assert.deepEqual(p.events.map((e) => e.title), ['ok']);
  assert.equal(p.complete, false);
  assert.match(p.warnings.join(' '), /incomplete/i);
  assert.equal(parseIcs(cal(...ev('a', 'DTSTART:20261213')), { zone: 'UTC' }).complete, true);
});

test('arbitrary text does not throw', () => {
  for (const t of ['', 'BEGIN:VCALENDAR', 'END:VEVENT\nEND:VCALENDAR', '\u0000\u0001:;"', 'BEGIN:VEVENT\nBEGIN:VEVENT\nDTSTART:20261213\nEND:VEVENT']) {
    assert.doesNotThrow(() => parseIcs(t, { zone: 'UTC' }));
  }
});

test('events sort by local date and time, all-day first, stably', () => {
  const p = parseIcs(cal(...ev('c', 'DTSTART:20261214T090000Z', 'SUMMARY:C'), ...ev('b', 'DTSTART:20261214T060000Z', 'SUMMARY:B'), ...ev('a', 'DTSTART;VALUE=DATE:20261214', 'SUMMARY:A'),
    ...ev('z', 'DTSTART:20261213T230000Z', 'SUMMARY:Z')), { zone: 'Europe/Zurich' });
  assert.deepEqual(p.events.map((e) => e.title), ['A', 'Z', 'B', 'C']); // Z is 00:00 on the 14th in Zurich
});

// --- link validation (documented form: a webcal:// .ics link from Settings > Account > Calendar) ---

const SECRET = 'S3cr3tK3y';
test('valid calendar links become https', () => {
  for (const [raw, url] of [
    [`webcal://www.trainingpeaks.com/ical/${SECRET}.ics`, `https://www.trainingpeaks.com/ical/${SECRET}.ics`],
    [`  WEBCAL://www.trainingpeaks.com/ical/${SECRET}.ics\n`, `https://www.trainingpeaks.com/ical/${SECRET}.ics`],
    [`webcals://www.trainingpeaks.com/ical/${SECRET}.ics`, `https://www.trainingpeaks.com/ical/${SECRET}.ics`],
    [`https://www.trainingpeaks.com/ical/${SECRET}.ics`, `https://www.trainingpeaks.com/ical/${SECRET}.ics`],
  ]) {
    const v = validateCalendarLink(raw);
    assert.equal(v.ok, true, raw);
    assert.equal(v.url, url);
  }
});

test('bad links are rejected locally with a reason that never repeats the link', () => {
  const cases = {
    '': 'unset', '   ': 'unset', '${user_config.tp_calendar_link}': 'unset',
    'my calendar': 'not_a_link', [`http://www.trainingpeaks.com/ical/${SECRET}.ics`]: 'scheme', [`ftp://x/${SECRET}`]: 'scheme', [`javascript:${SECRET}`]: 'scheme',
    [`webcal://www.trainingpeaks.com/ical/${SECRET}.ics webcal://www.trainingpeaks.com/ical/other.ics`]: 'not_a_link',
    [`webcal://www.trainingpeaks.com/ical/${SECRET}\n.ics`]: 'not_a_link',
    [`https://user:${SECRET}@www.trainingpeaks.com/ical/a.ics`]: 'credentials',
    [`https://www.trainingpeaks.com/ical/${'a'.repeat(3000)}`]: 'too_long',
    [`http://127.0.0.1:8080/${SECRET}`]: 'loopback', [`https://localhost/${SECRET}`]: 'loopback', [`https://[::1]/${SECRET}`]: 'loopback', [`https://127.1.2.3/${SECRET}`]: 'loopback',
  };
  for (const [raw, problem] of Object.entries(cases)) {
    const v = validateCalendarLink(raw);
    assert.equal(v.ok, false, raw);
    assert.equal(v.problem, problem, raw);
    assert.equal(v.url, undefined);
    assert.ok(!v.message.includes(SECRET), v.message);
  }
});

test('loopback HTTP only with the synthetic-test opt-in, and only for loopback hosts', () => {
  assert.equal(validateCalendarLink('http://127.0.0.1:8080/feed', { allowLoopback: true }).url, 'http://127.0.0.1:8080/feed');
  assert.equal(validateCalendarLink('http://localhost:8080/feed', { allowLoopback: true }).ok, true);
  assert.equal(validateCalendarLink('http://www.trainingpeaks.com/ical/a.ics', { allowLoopback: true }).problem, 'scheme');
});

// --- requested range vs the feed window ---

const TODAY = '2026-12-14';
const parsed = (...events) => parseIcs(cal(...events.flat()), { zone: 'UTC' });

test('feed window, retrieval time and delay are reported even when the calendar is empty', () => {
  const { list, meta } = selectPlanned(parsed(), { start: TODAY, end: '2026-12-20', today: TODAY, retrievedAt: '2026-12-14T08:00:00.000Z' });
  assert.deepEqual(list, []);
  assert.equal(meta.completeness, 'empty');
  assert.equal(meta.source, 'trainingpeaks_calendar');
  assert.deepEqual(meta.requested, { start: TODAY, end: '2026-12-20' });
  assert.deepEqual(meta.feed_window, { start: '2026-12-09', end: '2026-12-28' });
  assert.equal(meta.retrieved_at, '2026-12-14T08:00:00.000Z');
  assert.match(meta.feed_delay, /24 hours/);
  assert.deepEqual(FEED_WINDOW, { days_back: 5, days_ahead: 14 });
});

test('dates outside the feed window are unavailable, not empty', () => {
  let r = selectPlanned(parsed(), { start: '2026-12-20', end: '2027-01-05', today: TODAY });
  assert.equal(r.meta.completeness, 'partial');
  assert.deepEqual(r.meta.observed, { start: '2026-12-20', end: '2026-12-28' });
  assert.deepEqual(r.meta.missing_windows, [{ start: '2026-12-29', end: '2027-01-05', reason: 'outside_feed_window' }]);
  r = selectPlanned(parsed(), { start: '2026-11-01', end: '2026-11-30', today: TODAY });
  assert.equal(r.meta.completeness, 'unavailable');
  assert.equal(r.meta.observed, undefined);
  assert.deepEqual(r.meta.missing_windows, [{ start: '2026-11-01', end: '2026-11-30', reason: 'outside_feed_window' }]);
  r = selectPlanned(parsed(ev('a', 'DTSTART:20261215', 'SUMMARY:x')), { start: '2026-12-01', end: '2026-12-31', today: TODAY });
  assert.equal(r.meta.completeness, 'partial');
  assert.equal(r.meta.missing_windows.length, 2);
  r = selectPlanned(parsed(ev('a', 'DTSTART:20261215', 'SUMMARY:x')), { start: TODAY, end: '2026-12-20', today: TODAY });
  assert.equal(r.meta.completeness, 'complete');
});

test('filtering uses local dates and keeps multi-day events that overlap the range; offset pages whole events', () => {
  const p = parsed(ev('a', 'DTSTART;VALUE=DATE:20261212', 'DTEND;VALUE=DATE:20261216', 'SUMMARY:camp'), ev('b', 'DTSTART:20261216T060000Z', 'SUMMARY:b'),
    ev('c', 'DTSTART:20261217T060000Z', 'SUMMARY:c'), ev('d', 'DTSTART:20261218T060000Z', 'SUMMARY:d'));
  assert.deepEqual(selectPlanned(p, { start: TODAY, end: '2026-12-17', today: TODAY }).list.map((e) => e.title), ['camp', 'b', 'c']);
  assert.deepEqual(selectPlanned(p, { start: TODAY, end: '2026-12-17', today: TODAY, offset: 1 }).list.map((e) => e.title), ['b', 'c']);
  const r = selectPlanned(parsed(ev('x', 'DTSTART:20261215', 'STATUS:CANCELLED'), ev('y', 'DTSTART:20261216', 'RRULE:FREQ=DAILY')), { start: TODAY, end: '2026-12-20', today: TODAY });
  assert.equal(r.meta.cancelled, 1);
  assert.equal(r.meta.recurrence_not_expanded, 1);
  assert.ok(r.meta.warnings.length);
});

// --- status helpers (for a tp_status tool): local check by default, one explicit minimal probe ---

test('calendarLinkState is local and never returns the link', () => {
  assert.deepEqual(calendarLinkState(''), { state: 'unset', message: validateCalendarLink('').message });
  const bad = calendarLinkState(`http://www.trainingpeaks.com/ical/${SECRET}.ics`);
  assert.deepEqual([bad.state, bad.problem], ['invalid', 'scheme']);
  const good = calendarLinkState(`webcal://www.trainingpeaks.com/ical/${SECRET}.ics`);
  assert.deepEqual(good, { state: 'configured' });
});

test('probeCalendar fetches once and reports only counts and the window, never content or the link', async () => {
  let hits = 0;
  const srv = createServer((req, res) => {
    hits++;
    if (req.url === `/${SECRET}/ok`) res.end(cal(...ev('a', 'DTSTART:20261215', 'SUMMARY:PrivateTitle', 'DESCRIPTION:PrivateText')));
    else res.writeHead(400).end('Invalid key');
  }).listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const url = `http://127.0.0.1:${srv.address().port}/${SECRET}`;
  try {
    const ok = await probeCalendar(`${url}/ok`, { allowLoopback: true });
    assert.equal(ok.state, 'ok');
    assert.equal(ok.events, 1);
    assert.equal(ok.complete, true);
    assert.ok(Date.parse(ok.retrieved_at));
    const bad = await probeCalendar(`${url}/reset`, { allowLoopback: true });
    assert.deepEqual([bad.state, bad.reason], ['failed', 'rejected']);
    const off = await probeCalendar(`${url}/ok`); // no opt-in: refused locally
    assert.deepEqual([off.state, off.problem], ['invalid', 'loopback']);
    assert.equal(hits, 2);
    for (const r of [ok, bad, off]) for (const s of [SECRET, 'PrivateTitle', 'PrivateText', '127.0.0.1']) assert.ok(!JSON.stringify(r).includes(s), s);
  } finally {
    srv.closeAllConnections();
    srv.close();
  }
});

// --- fix round 1: unexpanded recurrence must never read as an empty or complete schedule ---
// Rule: repeats are not expanded. Every repeating series (RRULE/RDATE) that is not cancelled and starts on or before the
// requested end could have a repeat in range, so the reply is 'partial' with a warning and meta.recurrence_not_expanded.

test('(a) a daily series that starts before the range still flags the range', () => {
  const p = parseIcs(cal(...ev('d', 'DTSTART;VALUE=DATE:20261212', 'RRULE:FREQ=DAILY;COUNT=4', 'SUMMARY:Daily')), { zone: 'Europe/Zurich' });
  const r = selectPlanned(p, { start: '2026-12-13', end: '2026-12-13', today: '2026-12-12' });
  assert.deepEqual(r.list, []);
  assert.equal(r.meta.completeness, 'partial');
  assert.equal(r.meta.recurrence_not_expanded, 1);
  assert.match(r.meta.warnings.join(' '), /repeat/i);
});

test('(b) a weekly series whose first date is excluded still flags later dates', () => {
  const p = parsed(ev('w', 'DTSTART:20261214T060000Z', 'RRULE:FREQ=WEEKLY;COUNT=3', 'EXDATE:20261214T060000Z', 'SUMMARY:Weekly'));
  const r = selectPlanned(p, { start: TODAY, end: '2026-12-28', today: TODAY });
  assert.deepEqual(r.list, []);
  assert.equal(r.meta.completeness, 'partial');
  assert.equal(r.meta.recurrence_not_expanded, 1);
  assert.match(r.meta.warnings.join(' '), /repeat/i);
});

test('(c) an override that moves the first occurrence does not hide the rest of the series', () => {
  const p = parsed(ev('r', 'DTSTART:20261214T060000Z', 'RRULE:FREQ=WEEKLY;COUNT=3', 'SUMMARY:Weekly'),
    ev('r', 'RECURRENCE-ID:20261214T060000Z', 'DTSTART:20261215T070000Z', 'SUMMARY:Moved'));
  const r = selectPlanned(p, { start: TODAY, end: '2026-12-28', today: TODAY });
  assert.deepEqual(r.list.map((e) => e.title), ['Moved']);
  assert.equal(r.meta.completeness, 'partial');
  assert.equal(r.meta.recurrence_not_expanded, 1);
  assert.match(r.meta.warnings.join(' '), /repeat/i);
});

test('controls: no recurrence gives empty; a series starting after the range or a cancelled series does not flag it', () => {
  let r = selectPlanned(parsed(ev('a', 'DTSTART:20261215', 'SUMMARY:x')), { start: '2026-12-16', end: '2026-12-16', today: TODAY });
  assert.equal(r.meta.completeness, 'empty');
  assert.equal(r.meta.warnings, undefined);
  r = selectPlanned(parsed(ev('s', 'DTSTART:20261220', 'RRULE:FREQ=DAILY', 'SUMMARY:later')), { start: TODAY, end: '2026-12-15', today: TODAY });
  assert.equal(r.meta.completeness, 'empty');
  assert.equal(r.meta.recurrence_not_expanded, undefined);
  r = selectPlanned(parsed(ev('c', 'DTSTART:20261212', 'RRULE:FREQ=DAILY', 'STATUS:CANCELLED')), { start: TODAY, end: '2026-12-15', today: TODAY });
  assert.equal(r.meta.completeness, 'empty');
  assert.equal(r.meta.recurrence_not_expanded, undefined);
});

test('(d) the events of a METHOD:CANCEL calendar are cancellations, not planned workouts', () => {
  const p = parseIcs(['BEGIN:VCALENDAR', 'VERSION:2.0', 'METHOD:CANCEL', ...ev('a', 'DTSTART:20261215', 'SUMMARY:Gone'), 'END:VCALENDAR'].join('\r\n'), { zone: 'UTC' });
  assert.deepEqual(p.events, []);
  assert.equal(p.stats.cancelled, 1);
  const r = selectPlanned(p, { start: TODAY, end: '2026-12-20', today: TODAY });
  assert.equal(r.meta.cancelled, 1);
  // METHOD:PUBLISH (what subscriptions normally use) changes nothing.
  assert.equal(parseIcs(['BEGIN:VCALENDAR', 'METHOD:PUBLISH', ...ev('a', 'DTSTART:20261215'), 'END:VCALENDAR'].join('\r\n'), { zone: 'UTC' }).events.length, 1);
});

test('(e) a valid IANA TZID wins over a one-offset VTIMEZONE of the same name', () => {
  const text = cal('BEGIN:VTIMEZONE', 'TZID:America/New_York', 'BEGIN:STANDARD', 'DTSTART:19701101T020000', 'TZOFFSETFROM:-0400', 'TZOFFSETTO:-0500', 'END:STANDARD', 'END:VTIMEZONE',
    ...ev('a', 'DTSTART;TZID=America/New_York:20260701T200000'));
  assert.deepEqual(pick(one(text, 'UTC')), { date: '2026-07-02', time: '00:00', timing: 'zoned' }); // EDT, UTC-4
});

test('(f) IPv4-mapped IPv6 loopback and a trailing-dot localhost count as loopback', () => {
  for (const raw of [`https://[::ffff:127.0.0.1]/${SECRET}`, `https://[::ffff:7f00:1]/${SECRET}`, `https://localhost./${SECRET}`, `https://LOCALHOST/${SECRET}`]) {
    assert.equal(validateCalendarLink(raw).problem, 'loopback', raw);
  }
});

// --- fix round 2 ---

const vtz = (id, ...blocks) => ['BEGIN:VTIMEZONE', `TZID:${id}`, ...blocks.flatMap(([kind, from, to]) =>
  [`BEGIN:${kind}`, 'DTSTART:19700101T000000', ...(from === undefined ? [] : [`TZOFFSETFROM:${from}`]), ...(to === undefined ? [] : [`TZOFFSETTO:${to}`]), `END:${kind}`]), 'END:VTIMEZONE'];

test('(1) a malformed VTIMEZONE offset never throws; the event keeps its written time as unknown_zone', () => {
  const bad = ['garbage', '', '+2500', '+0060', '+01', '0100', '+01000', undefined];
  for (const v of bad) {
    for (const block of [['STANDARD', '-0400', v], ['STANDARD', v, '-0400'], ['DAYLIGHT', v, v]]) {
      const text = cal(...vtz('Custom/X', block), ...ev('a', 'DTSTART;TZID=Custom/X:20261215T080000', 'DTEND;TZID=Custom/X:20261215T090000'));
      let p;
      assert.doesNotThrow(() => { p = parseIcs(text, { zone: 'UTC' }); }, JSON.stringify(block));
      assert.deepEqual(pick(p.events[0]), { date: '2026-12-15', time: '08:00', timing: 'unknown_zone' }, JSON.stringify(block));
    }
  }
  const none = parseIcs(cal('BEGIN:VTIMEZONE', 'TZID:Custom/X', 'END:VTIMEZONE', ...ev('a', 'DTSTART;TZID=Custom/X:20261215T080000')), { zone: 'UTC' });
  assert.equal(none.events[0].timing, 'unknown_zone');
});

test('(2) a non-IANA VTIMEZONE is a fixed offset only when every FROM and TO is the same', () => {
  const at = (...blocks) => pick(one(cal(...vtz('Custom/Y', ...blocks), ...ev('a', 'DTSTART;TZID=Custom/Y:20260715T080000')), 'UTC'));
  assert.deepEqual(at(['STANDARD', '-0400', '-0500']), { date: '2026-07-15', time: '08:00', timing: 'unknown_zone' });
  assert.deepEqual(at(['STANDARD', '-0500', '-0500'], ['DAYLIGHT', '-0500', '-0400']), { date: '2026-07-15', time: '08:00', timing: 'unknown_zone' });
  assert.deepEqual(at(['STANDARD', '-0500', '-0500']), { date: '2026-07-15', time: '13:00', timing: 'zoned' });
  assert.deepEqual(at(['STANDARD', '+0530', '+0530'], ['STANDARD', '+0530', '+0530']), { date: '2026-07-15', time: '02:30', timing: 'zoned' });
  assert.deepEqual(at(['STANDARD', undefined, '-0500']), { date: '2026-07-15', time: '08:00', timing: 'unknown_zone' }); // FROM missing
});

test('(3) only a whole IANA name or one behind a listed vendor prefix resolves', () => {
  const t = (tzid) => pick(one(cal(...ev('a', `DTSTART;TZID=${tzid}:20261215T080000`)), 'UTC'));
  for (const tzid of ['Bogus/EST', 'Custom/GB', 'My/Europe/Zurich', '/example.org/Europe/Zurich', 'Zurich']) {
    assert.deepEqual(t(tzid), { date: '2026-12-15', time: '08:00', timing: 'unknown_zone' }, tzid);
  }
  for (const tzid of ['Europe/Zurich', '/freeassociation.sourceforge.net/Tzfile/Europe/Zurich', '/freeassociation.sourceforge.net/Europe/Zurich',
    '/mozilla.org/20070129_1/Europe/Zurich', '/softwarestudio.org/Olson_20011030_5/Europe/Zurich', '/citadel.org/20190914_1/Europe/Zurich']) {
    assert.deepEqual(t(tzid), { date: '2026-12-15', time: '07:00', timing: 'zoned' }, tzid); // CET, UTC+1
  }
  assert.deepEqual(t('EST'), { date: '2026-12-15', time: '13:00', timing: 'zoned' }); // a whole legacy IANA name is still a known zone
});

test('(4) unreadable entries make an empty-looking range partial; none keeps it empty', () => {
  let r = selectPlanned(parsed(ev('bad', 'DTSTART:20261340', 'SUMMARY:x')), { start: TODAY, end: '2026-12-20', today: TODAY });
  assert.equal(r.meta.skipped, 1);
  assert.equal(r.meta.completeness, 'partial');
  r = selectPlanned(parsed(ev('bad', 'DTSTART:20261340'), ev('ok', 'DTSTART:20261215', 'SUMMARY:ok')), { start: TODAY, end: '2026-12-20', today: TODAY });
  assert.equal(r.meta.completeness, 'partial');
  r = selectPlanned(parsed(ev('ok', 'DTSTART:20261215', 'SUMMARY:ok')), { start: '2026-12-16', end: '2026-12-16', today: TODAY });
  assert.equal(r.meta.completeness, 'empty');
});

test('(5) localhost subdomains are loopback, with or without a trailing dot, any case', () => {
  for (const raw of [`https://sub.localhost/${SECRET}.ics`, `https://a.b.LOCALHOST./${SECRET}.ics`, `webcal://x.localhost/${SECRET}.ics`]) {
    assert.equal(validateCalendarLink(raw).problem, 'loopback', raw);
  }
  assert.equal(validateCalendarLink('https://localhost.example.com/a.ics').ok, true); // only the localhost TLD, not a name containing it
  assert.equal(validateCalendarLink('https://notlocalhost/a.ics').ok, true);
});

test('(6) an override or EXDATE on a UID-less entry never suppresses another UID-less entry', () => {
  const noUid = (...l) => ['BEGIN:VEVENT', ...l, 'END:VEVENT'];
  let p = parseIcs(cal(...noUid('DTSTART:20261215T060000Z', 'RRULE:FREQ=WEEKLY', 'SUMMARY:A'), ...noUid('RECURRENCE-ID:20261215T060000Z', 'DTSTART:20261216T060000Z', 'SUMMARY:B')), { zone: 'UTC' });
  assert.deepEqual(p.events.map((e) => e.title), ['A', 'B']);
  p = parseIcs(cal(...noUid('DTSTART:20261215T060000Z', 'RRULE:FREQ=WEEKLY', 'EXDATE:20261215T070000Z', 'SUMMARY:A'), ...noUid('DTSTART:20261215T070000Z', 'RRULE:FREQ=WEEKLY', 'SUMMARY:C')), { zone: 'UTC' });
  assert.deepEqual(p.events.map((e) => e.title), ['A', 'C']);
});

test('(7) refused responses release their connection', async () => {
  const closed = [];
  const srv = createServer((req, res) => {
    res.on('close', () => closed.push(req.url));
    if (req.url === '/reject') { res.writeHead(400); res.write('x'.repeat(1000)); } // never ends
    else { res.writeHead(200, { 'content-length': '10000000' }); res.write('BEGIN:VCALENDAR\r\n'); } // claims too much, never ends
  }).listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    await assert.rejects(fetchCalendarText(`${base}/reject`, { allowLoopback: true }), (e) => e.reason === 'rejected');
    await assert.rejects(fetchCalendarText(`${base}/big`, { allowLoopback: true, maxBytes: 1000 }), (e) => e.reason === 'too_large');
    for (let i = 0; i < 50 && closed.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(closed.sort(), ['/big', '/reject']);
  } finally {
    srv.closeAllConnections();
    srv.close();
  }
});

// --- fix round 3 ---

// D1: an unknown-zone timed event's real local date may be a day either side of its written date.
const ET = 'DTSTART;TZID="(UTC-05:00) Eastern Time":';
const zurich = (...events) => parseIcs(cal(...events.flat()), { zone: 'Europe/Zurich' });

test('D1 repro: an unknown-zone event written the evening before the range makes it partial, not empty', () => {
  const r = selectPlanned(zurich(ev('u', `${ET}20261214T233000`, 'SUMMARY:Late')), { start: '2026-12-15', end: '2026-12-15', today: TODAY });
  assert.deepEqual(r.list, []);
  assert.equal(r.meta.completeness, 'partial');
  assert.equal(r.meta.unknown_zone, 1);
  assert.match(r.meta.warnings.join(' '), /time zone/i);
});

test('D1 edges (widened in round 4): written up to two days around either edge flags the range; three days away does not', () => {
  const range = { start: '2026-12-15', end: '2026-12-17', today: TODAY };
  for (const day of ['20261213', '20261214', '20261215', '20261217', '20261218', '20261219']) {
    const r = selectPlanned(zurich(ev('u', `${ET}${day}T120000`)), range);
    assert.equal(r.meta.completeness, 'partial', day);
    assert.equal(r.meta.unknown_zone, 1, day);
  }
  for (const day of ['20261212', '20261220']) {
    const r = selectPlanned(zurich(ev('u', `${ET}${day}T120000`)), range);
    assert.equal(r.meta.completeness, 'empty', day);
    assert.equal(r.meta.unknown_zone, undefined, day);
    assert.equal(r.meta.warnings, undefined, day);
  }
});

test('D1 controls: all-day and floating events next to the range are certain', () => {
  for (const e of [ev('a', 'DTSTART;VALUE=DATE:20261214'), ev('f', 'DTSTART:20261214T233000')]) {
    const r = selectPlanned(zurich(e), { start: '2026-12-15', end: '2026-12-15', today: TODAY });
    assert.equal(r.meta.completeness, 'empty');
    assert.equal(r.meta.unknown_zone, undefined);
  }
});

test('D1: a range holding only unknown-zone events is partial, and listed events keep their flag', () => {
  const r = selectPlanned(zurich(ev('u', `${ET}20261215T120000`, 'SUMMARY:U')), { start: '2026-12-15', end: '2026-12-15', today: TODAY });
  assert.deepEqual(r.list.map((e) => [e.title, e.timing]), [['U', 'unknown_zone']]);
  assert.equal(r.meta.completeness, 'partial');
  assert.equal(r.meta.unknown_zone, 1);
});

// 1: RFC 5545 folds octets, so a fold may split a UTF-8 character.
test('(r3-1) a fold inside a multi-byte character keeps the character (2, 3 and 4 bytes, every split, CRLF and LF)', async () => {
  const parts = [Buffer.from('BEGIN:VCALENDAR\r\n')];
  const want = [];
  for (const ch of ['é', '€', '😀']) {
    const b = Buffer.from(ch);
    for (let k = 1; k < b.length; k++) {
      for (const fold of ['\r\n ', '\n\t']) {
        const i = want.length;
        want.push(`x${i}${ch}y`);
        parts.push(Buffer.from(`BEGIN:VEVENT\r\nUID:${i}\r\nDTSTART:2026121${i % 10}\r\nSUMMARY:x${i}`), b.subarray(0, k), Buffer.from(fold), b.subarray(k), Buffer.from('y\r\nEND:VEVENT\r\n'));
      }
    }
  }
  parts.push(Buffer.from('END:VCALENDAR\r\n'));
  const srv = createServer((_, res) => res.end(Buffer.concat(parts))).listen(0, '127.0.0.1');
  await once(srv, 'listening');
  try {
    const text = await fetchCalendarText(`http://127.0.0.1:${srv.address().port}/`, { allowLoopback: true });
    assert.deepEqual(parseIcs(text, { zone: 'UTC' }).events.map((e) => e.title).sort(), want.sort());
  } finally {
    srv.closeAllConnections();
    srv.close();
  }
});

// Replaces fetch for one test: records every URL asked for and answers from `route`; it never opens a socket.
async function withFakeFetch(route, fn) {
  const asked = [], saved = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input);
    asked.push(url);
    const r = route(new URL(url));
    if (!r) throw new TypeError('fake fetch: no route');
    return r;
  };
  try {
    await fn(asked);
  } finally {
    globalThis.fetch = saved;
  }
}
const FEED = 'https://feed.example';
const redirectTo = (location) => new Response(null, { status: 302, headers: { location } });

// 2 and 3 (rewritten in round 4): redirect limit and refused targets, with a fake fetch so a missing refusal can never connect.
test('(r3-2, r3-3) redirects: exactly the limit passes, one more and loops are refused; refused targets are never requested', async () => {
  const route = (u) => {
    const m = /^\/r\/(\d+)$/.exec(u.pathname);
    if (u.host !== 'feed.example') return null;
    if (m && +m[1] > 0) return redirectTo(`/r/${+m[1] - 1}`);
    if (m) return new Response(cal(...ev('a', 'DTSTART:20261215', 'SUMMARY:end')));
    if (u.pathname === '/loop') return redirectTo('/loop');
    if (u.pathname === '/to') return redirectTo(u.searchParams.get('t'));
    return new Response('', { status: 404 });
  };
  await withFakeFetch(route, async (asked) => {
    assert.match(await fetchCalendarText(`${FEED}/r/3`), /SUMMARY:end/);
    assert.deepEqual(asked.map((x) => new URL(x).pathname), ['/r/3', '/r/2', '/r/1', '/r/0']);
    asked.length = 0;
    await assert.rejects(fetchCalendarText(`${FEED}/r/4`), (e) => e.reason === 'redirected');
    assert.ok(!asked.some((x) => x.endsWith('/r/0')), 'stops before the fifth request');
    await assert.rejects(fetchCalendarText(`${FEED}/loop`), (e) => e.reason === 'redirected');
    const targets = ['https://10.0.0.1/a.ics', 'https://172.16.5.4/a.ics', 'https://192.168.1.1/a.ics', 'https://169.254.169.254/a.ics', 'https://100.64.0.1/a.ics',
      'https://[fc00::1]/a.ics', 'https://[fd12::1]/a.ics', 'https://[fe80::1]/a.ics', 'https://0.0.0.1/a.ics', 'https://[::ffff:10.0.0.1]/a.ics',
      'https://127.0.0.1/a.ics', 'https://localhost/a.ics', 'https://[::1]/a.ics', 'https://sub.localhost/a.ics', // loopback, no opt-in
      'http://feed2.example/a.ics', 'ftp://feed2.example/a', 'https://user:pw@feed2.example/a.ics']; // scheme and credentials
    asked.length = 0;
    for (const t of targets) await assert.rejects(fetchCalendarText(`${FEED}/to?t=${encodeURIComponent(t)}`), (e) => e.reason === 'redirected', t);
    assert.deepEqual([...new Set(asked.map((x) => new URL(x).host))], ['feed.example'], 'only the first hop was ever requested');
  });
});

test('(r3-3) the typed link: private literals are refused, IPv4-compatible loopback is loopback, public addresses pass', () => {
  for (const h of ['10.0.0.1', '172.31.255.255', '192.168.0.10', '169.254.169.254', '100.127.0.1', '0.0.0.1', '0.0.0.0', '[fc00::1]', '[fe80::1]', '[febf::1]', '[::ffff:192.168.0.1]']) {
    assert.equal(validateCalendarLink(`https://${h}/${SECRET}.ics`).problem, 'private', h);
  }
  assert.equal(validateCalendarLink(`https://[::7f00:1]/${SECRET}.ics`).problem, 'loopback');
  assert.equal(validateCalendarLink(`https://[::127.0.0.1]/${SECRET}.ics`).problem, 'loopback');
  for (const h of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '192.169.0.1', '[2001:db8::1]']) assert.equal(validateCalendarLink(`https://${h}/a.ics`).ok, true, h);
  assert.ok(!validateCalendarLink(`https://10.0.0.1/${SECRET}.ics`).message.includes(SECRET));
});

// 5: timed events with a reliable end overlap the range like multi-day all-day events.
test('(r3-5) a timed event from the evening before into the range is listed; one ending at midnight is not', () => {
  const p = parsed(ev('n', 'DTSTART:20261214T220000Z', 'DTEND:20261215T020000Z', 'SUMMARY:night'), ev('d', 'DTSTART:20261214T230000Z', 'DURATION:PT2H', 'SUMMARY:dur'),
    ev('m', 'DTSTART:20261214T220000Z', 'DTEND:20261215T000000Z', 'SUMMARY:midnight'), ev('o', 'DTSTART:20261214T220000Z', 'SUMMARY:open'));
  const r = selectPlanned(p, { start: '2026-12-15', end: '2026-12-15', today: TODAY });
  assert.deepEqual(r.list.map((e) => [e.title, e.date, e.end_date]), [['night', '2026-12-14', '2026-12-15'], ['dur', '2026-12-14', '2026-12-15']]);
  assert.equal(p.events.find((e) => e.title === 'midnight').end_date, undefined);
});

// --- fix round 4 ---

test('(r4-C) the test network guard refuses non-loopback hosts before connecting', async () => {
  const before = blocked.length;
  await assert.rejects(fetch('https://10.0.0.1/'), /test network guard/);
  assert.equal(blocked.length, before + 1);
});

// A: an end more than 366 days after the start, or not finite, is not a reliable end.
const BOUND_MIN = 366 * 1440;
const NORMAL = ev('n', 'DTSTART:20261215T080000Z', 'DTEND:20261215T090000Z', 'SUMMARY:normal');
test('(r4-A) an absurd or out-of-range end never throws; the entry is listed by its start without end or duration', () => {
  const cases = {
    'timed P999999999D': ['DTSTART:20261214T080000Z', 'DURATION:P999999999D'],
    'floating PT99999999999999H': ['DTSTART:20261214T080000', 'DURATION:PT99999999999999H'],
    'zoned P999999999W': ['DTSTART;TZID=Europe/Zurich:20261214T080000', 'DURATION:P999999999W'],
    'unknown zone P999999999D': ['DTSTART;TZID=Nowhere/Land:20261214T080000', 'DURATION:P999999999D'],
    'all-day P999999999D': ['DTSTART;VALUE=DATE:20261214', 'DURATION:P999999999D'],
    'giant digits': ['DTSTART:20261214T080000Z', `DURATION:P${'9'.repeat(400)}D`],
    'timed P367D': ['DTSTART:20261214T080000Z', 'DURATION:P367D'],
    'timed PT8785H': ['DTSTART:20261214T080000Z', 'DURATION:PT8785H'],
    'timed bound + 1 s': ['DTSTART:20261214T080000Z', 'DURATION:P366DT1S'],
    'all-day P367D': ['DTSTART;VALUE=DATE:20261214', 'DURATION:P367D'],
    'all-day DTEND + 367 d': ['DTSTART;VALUE=DATE:20261214', 'DTEND;VALUE=DATE:20271216'],
    'timed DTEND 9999': ['DTSTART:20261214T080000Z', 'DTEND:99991231T235959Z'],
    'zoned DTEND 9999': ['DTSTART;TZID=Europe/Zurich:20261214T080000', 'DTEND;TZID=Europe/Zurich:99991231T235959'],
    'floating DTEND 9999': ['DTSTART:20261214T080000', 'DTEND:99991231T235959'],
    'all-day DTEND 9999': ['DTSTART;VALUE=DATE:20261214', 'DTEND;VALUE=DATE:99991231'],
    'zero': ['DTSTART:20261214T080000Z', 'DURATION:PT0S'],
    'negative': ['DTSTART:20261214T080000Z', 'DURATION:-PT1H'],
    'end before start': ['DTSTART:20261214T080000Z', 'DTEND:20261214T070000Z'],
  };
  for (const [name, lines] of Object.entries(cases)) {
    let p;
    assert.doesNotThrow(() => { p = parseIcs(cal(...ev('x', ...lines, 'SUMMARY:x'), ...NORMAL), { zone: 'Europe/Zurich' }); }, name);
    const x = p.events.find((e) => e.title === 'x');
    assert.equal(x?.date, '2026-12-14', name);
    assert.deepEqual([x.end_date, x.duration_minutes], [undefined, undefined], name);
    assert.deepEqual(p.events.find((e) => e.title === 'normal'), { date: '2026-12-15', time: '09:00', timing: 'utc', time_note: undefined, duration_minutes: 60,
      title: 'normal', description: undefined, status: undefined, recurrence: undefined }, name);
    assert.doesNotThrow(() => selectPlanned(p, { start: TODAY, end: '2026-12-20', today: TODAY }), name);
  }
});

test('(r4-A) an end exactly at the bound is kept', () => {
  const end = (...lines) => { const e = one(cal(...ev('x', ...lines)), 'UTC'); return [e.end_date, e.duration_minutes]; };
  assert.deepEqual(end('DTSTART:20261214T080000Z', 'DURATION:P366D'), ['2027-12-15', BOUND_MIN]);
  assert.deepEqual(end('DTSTART:20261214T080000Z', 'DURATION:PT8784H'), ['2027-12-15', BOUND_MIN]);
  assert.deepEqual(end('DTSTART:20261214T080000Z', 'DTEND:20271215T080000Z'), ['2027-12-15', BOUND_MIN]);
  assert.deepEqual(end('DTSTART;VALUE=DATE:20261214', 'DURATION:P366D'), ['2027-12-14', undefined]);
  assert.deepEqual(end('DTSTART;VALUE=DATE:20261214', 'DTEND;VALUE=DATE:20271215'), ['2027-12-14', undefined]); // exclusive end, 366 days
});

// Deterministic fuzz: valid DURATION and DTEND forms with extreme numbers, every timing kind.
test('(r4-A) fuzz: valid but extreme DURATION and DTEND never throw and never exceed the bound', () => {
  let seed = 42;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const pickOne = (a) => a[Math.floor(rnd() * a.length)];
  const num = () => pickOne(['0', '1', '7', '59', '366', '367', '8784', '8785', '99999', '999999999', '9'.repeat(20), '9'.repeat(400)]);
  const year = () => String(pickOne([1, 1000, 1969, 1970, 2026, 2027, 9998, 9999, 1 + Math.floor(rnd() * 9999)])).padStart(4, '0');
  const stamp = () => `${year()}${pickOne(['0101', '0228', '1231', '1215'])}`;
  const time = () => `T${pickOne(['000000', '080000', '235959'])}`;
  const starts = [() => `DTSTART:${stamp()}${time()}Z`, () => `DTSTART:${stamp()}${time()}`, () => `DTSTART;TZID=Europe/Zurich:${stamp()}${time()}`,
    () => `DTSTART;TZID=America/New_York:${stamp()}${time()}`, () => `DTSTART;TZID=Nowhere/Land:${stamp()}${time()}`, () => `DTSTART;VALUE=DATE:${stamp()}`];
  const ends = [() => `DURATION:P${num()}D`, () => `DURATION:P${num()}W`, () => `DURATION:PT${num()}H${num()}M${num()}S`, () => `DURATION:P${num()}DT${num()}H`,
    () => `DURATION:+PT${num()}S`, () => `DURATION:-P${num()}D`, () => `DTEND:${stamp()}${time()}Z`, () => `DTEND:${stamp()}${time()}`,
    () => `DTEND;TZID=Europe/Zurich:${stamp()}${time()}`, () => `DTEND;TZID=Nowhere/Land:${stamp()}${time()}`, () => `DTEND;VALUE=DATE:${stamp()}`];
  for (let i = 0; i < 3000; i++) {
    const lines = [pickOne(starts)(), pickOne(ends)()];
    let p;
    assert.doesNotThrow(() => { p = parseIcs(cal(...ev('x', ...lines)), { zone: pickOne(['UTC', 'Europe/Zurich', 'Pacific/Kiritimati', 'Pacific/Pago_Pago']) }); }, lines.join(' '));
    for (const e of p.events) {
      assert.ok(e.duration_minutes === undefined || (e.duration_minutes > 0 && e.duration_minutes <= BOUND_MIN), lines.join(' '));
      assert.ok(e.end_date === undefined || e.end_date > e.date, lines.join(' '));
      assert.doesNotThrow(() => JSON.stringify(selectPlanned(p, { start: e.date, end: e.end_date ?? e.date, today: TODAY })), lines.join(' '));
    }
  }
});

// B: the true local date can differ from the written one by the user's offset minus the feed zone's: +14 - (-12) = 26 hours.
test('(r4-B) repros: unknown zones up to 26 hours away reach two calendar days', () => {
  for (const [zone, dtstart, day] of [['Pacific/Kiritimati', 'DTSTART;TZID=UTC-11:20261214T233000', '2026-12-16'],
    ['Pacific/Auckland', 'DTSTART;TZID=Dateline Standard Time:20261214T233000', '2026-12-16'],
    ['Pacific/Pago_Pago', 'DTSTART;TZID=Line Islands Standard Time:20261216T003000', '2026-12-14']]) {
    const r = selectPlanned(parseIcs(cal(...ev('u', dtstart)), { zone }), { start: day, end: day, today: TODAY });
    assert.equal(r.meta.completeness, 'partial', zone);
    assert.equal(r.meta.unknown_zone, 1, zone);
    assert.match(r.meta.warnings.join(' '), /time zone/i, zone);
  }
});

test('(r4-B) an empty TZID is unreadable, not floating', () => {
  for (const dtstart of ['DTSTART;TZID="":20261214T233000', 'DTSTART;TZID=:20261214T233000']) {
    assert.deepEqual(pick(one(cal(...ev('u', dtstart)), 'Europe/Zurich')), { date: '2026-12-14', time: '23:30', timing: 'unknown_zone' }, dtstart);
  }
});

// D: small hardening.
const CANCEL_FEED = ['BEGIN:VCALENDAR', 'METHOD:CANCEL', ...ev('a', 'DTSTART:20261215', 'SUMMARY:Gone'), 'END:VCALENDAR'].join('\r\n');
test('(r4-D) leading byte order marks are ignored, directly and through the fetch path', async () => {
  for (const bom of ['\uFEFF', '\uFEFF\uFEFF']) {
    const p = parseIcs(bom + CANCEL_FEED, { zone: 'UTC' });
    assert.deepEqual([p.events.length, p.stats.cancelled, p.complete], [0, 1, true], JSON.stringify(bom));
  }
  const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf]), Buffer.from(CANCEL_FEED)]);
  await withFakeFetch((u) => (u.host === 'feed.example' ? new Response(bytes) : null), async () => {
    const p = parseIcs(await fetchCalendarText(`${FEED}/bom`), { zone: 'UTC' });
    assert.deepEqual([p.events.length, p.stats.cancelled], [0, 1]);
  });
});

test('(r4-D) a whitespace-only UID counts as no UID everywhere', () => {
  const raw = (...l) => ['BEGIN:VEVENT', ...l, 'END:VEVENT'];
  const p = parseIcs(cal(...raw('UID: ', 'DTSTART:20261215T060000Z', 'RRULE:FREQ=WEEKLY', 'SUMMARY:series'), ...raw('UID:  ', 'RECURRENCE-ID:20261215T060000Z', 'DTSTART:20261216T060000Z', 'SUMMARY:other')), { zone: 'UTC' });
  assert.deepEqual(p.events.map((e) => e.title), ['series', 'other']);
  assert.equal(p.stats.revisions, 0);
});

test('(r4-D) control characters are refused in a link; any *.localhost is loopback', () => {
  for (const c of ['\x00', '\x01', '\x1b', '\x1f', '\x7f']) assert.equal(validateCalendarLink(`https://www.trainingpeaks.com/ical/a${c}b.ics`).problem, 'not_a_link', JSON.stringify(c));
  for (const h of ['foo_bar.localhost', 'FOO_BAR.LOCALHOST.', 'a-b.c_d.localhost']) assert.equal(validateCalendarLink(`https://${h}/a.ics`).problem, 'loopback', h);
});

test('(r4-D) address rule: full IPv6 groups, NAT64, IPv4-translated, site-local, 198.18/15, multicast and broadcast', () => {
  for (const h of ['[64:ff9b::a00:1]', '[64:ff9b::c0a8:1]', '[::ffff:0:a00:1]', '[fec0::1]', '[feff::1]', '[ff02::1]', '[::]', '198.18.0.1', '198.19.255.255',
    '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255']) {
    assert.equal(validateCalendarLink(`https://${h}/a.ics`).problem, 'private', h);
  }
  assert.equal(validateCalendarLink('https://[::ffff:0:7f00:1]/a.ics').problem, 'loopback');
  assert.equal(validateCalendarLink('https://[64:ff9b::7f00:1]/a.ics').problem, 'loopback');
  for (const h of ['[fc::1]', '[fd::1]', '[fe8::1]', '[2001:db8::1]', '[64:ff9b::808:808]', '[64:ff9c::a00:1]', '198.17.255.255', '198.20.0.1', '223.255.255.254']) {
    assert.equal(validateCalendarLink(`https://${h}/a.ics`).ok, true, h);
  }
});

test('(r4-A) a start that lands after 9999-12-31 locally is skipped, not given a malformed date', () => {
  const p = parseIcs(cal(...ev('x', 'DTSTART:99991231T235959Z', 'SUMMARY:x'), ...NORMAL), { zone: 'Pacific/Kiritimati' });
  assert.deepEqual(p.events.map((e) => e.title), ['normal']);
  assert.equal(p.stats.skipped, 1);
  for (const e of p.events) assert.match(e.date, /^\d{4}-\d{2}-\d{2}$/);
});

test('(r4-A) an end after 9999-12-31 is not a reliable end, even within 366 days', () => {
  for (const lines of [['DTSTART:99991231T120000Z', 'DURATION:P1D'], ['DTSTART:99991231T120000', 'DURATION:PT13H'], ['DTSTART;VALUE=DATE:99991215', 'DURATION:P59D']]) {
    const e = one(cal(...ev('x', ...lines)), 'UTC');
    assert.deepEqual([e.date.slice(0, 4), e.end_date, e.duration_minutes], ['9999', undefined, undefined], lines.join(' '));
  }
});
