// End-to-end calendar tests: the built TrainingPeaks server against a synthetic loopback feed (the only place HTTP is allowed,
// and only with the test opt-in). No real feed or account is contacted.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { startMcp, killAll, data } from './mcp-client.js';

// Every server started here loads the test network guard: only loopback hosts can be fetched.
const GUARD = { NODE_OPTIONS: `--import=${pathToFileURL(resolve('test/no-network.js')).href}` };

const ENTRY = 'trainingpeaks/server/index.mjs';
const SECRET = 'feedKeyMarker123';
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
// "Today" as the server sees it in Zurich, so the tests do not depend on the machine's zone.
const zurichToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Zurich' }).format(new Date());
const plus = (day, n) => { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const ics = (day) => day.replaceAll('-', '');
const wrap = (...lines) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...lines, 'END:VCALENDAR'].join('\r\n');

const routes = new Map();
let feed, base;
before(async () => {
  feed = createServer((req, res) => {
    const h = routes.get(req.url.replace(`/${SECRET}`, ''));
    if (!h) return res.writeHead(400).end('Invalid key');
    h(req, res);
  }).listen(0, '127.0.0.1');
  await once(feed, 'listening');
  base = `http://127.0.0.1:${feed.address().port}/${SECRET}`;
});
after(() => { killAll(); feed.closeAllConnections(); feed.close(); });

const serve = (path, body, status = 200, headers = {}) => routes.set(path, (_, res) => res.writeHead(status, headers).end(body));
const start = (path, env = {}) => startMcp(ENTRY, { ...GUARD, TP_CALENDAR_LINK: base + path, TP_TEST_ALLOW_LOOPBACK_HTTP: '1', TZ: 'Europe/Zurich', TP_EXPORT_DIR: '${user_config.tp_export_folder}', ...env });
const meta = (r) => JSON.parse(r.content[0].text).meta;
const noSecret = (r) => assert.ok(!JSON.stringify(r).includes(SECRET), 'the feed link must never appear in a result');

test('a New York evening workout lands on the next Zurich day (audit T5)', async () => {
  const d = plus(zurichToday(), 2);
  serve('/ny', wrap('BEGIN:VEVENT', 'UID:ny', `DTSTART;TZID=America/New_York:${ics(d)}T233000`, 'DTEND;TZID=America/New_York:' + ics(d) + 'T234500', 'SUMMARY:Late run', 'END:VEVENT'));
  const s = start('/ny');
  const r = await s.call('tp_planned_workouts', { start_date: zurichToday(), end_date: plus(zurichToday(), 7) });
  assert.ok(!r.isError, r.content[0].text);
  const [w] = data(r);
  assert.deepEqual([w.date, w.time, w.timing, w.duration_minutes], [plus(d, 1), '05:30', 'zoned', 15]);
  assert.equal(meta(r).local_time_zone, 'Europe/Zurich');
  noSecret(r);
  s.stop();
});

test('an empty calendar is a successful empty answer with the feed window, retrieval time and delay', async () => {
  serve('/empty', wrap());
  const s = start('/empty');
  const r = await s.call('tp_planned_workouts');
  assert.ok(!r.isError, r.content[0].text);
  assert.deepEqual(data(r), []);
  const m = meta(r);
  assert.equal(m.completeness, 'empty');
  assert.deepEqual(m.requested, { start: zurichToday(), end: plus(zurichToday(), 14) });
  assert.deepEqual(m.feed_window, { start: plus(zurichToday(), -5), end: plus(zurichToday(), 14) });
  assert.ok(Date.parse(m.retrieved_at) <= Date.now());
  assert.match(m.feed_delay, /24 hours/);
  s.stop();
});

test('asking beyond the feed window says the dates are unavailable', async () => {
  serve('/empty2', wrap());
  const s = start('/empty2');
  const r = await s.call('tp_planned_workouts', { start_date: plus(zurichToday(), 30), end_date: plus(zurichToday(), 40) });
  assert.ok(!r.isError);
  assert.equal(meta(r).completeness, 'unavailable');
  assert.equal(meta(r).missing_windows[0].reason, 'outside_feed_window');
  s.stop();
});

test('start after end is rejected before any fetch', async () => {
  let hits = 0;
  routes.set('/count', (_, res) => { hits++; res.end(wrap()); });
  const s = start('/count');
  const r = await s.call('tp_planned_workouts', { start_date: plus(zurichToday(), 3), end_date: zurichToday() });
  assert.ok(r.isError);
  assert.equal(hits, 0);
  s.stop();
});

test('loopback HTTP is refused without the test opt-in, with no request and no link in the message', async () => {
  let hits = 0;
  routes.set('/optin', (_, res) => { hits++; res.end(wrap()); });
  const s = start('/optin', { TP_TEST_ALLOW_LOOPBACK_HTTP: '' });
  const r = await s.call('tp_planned_workouts');
  assert.ok(r.isError);
  assert.match(r.content[0].text, /Settings > Account > Calendar/);
  assert.equal(hits, 0);
  noSecret(r);
  s.stop();
});

test('upstream failures give safe, specific messages', async () => {
  serve('/busy', 'secret upstream body ' + SECRET, 503);
  serve('/html', '<html>login</html>');
  routes.delete('/reset');
  for (const [path, re] of [['/reset', /did not accept the calendar link/], ['/busy', /try again/i], ['/html', /did not return a calendar/]]) {
    const s = start(path);
    const r = await s.call('tp_planned_workouts');
    assert.ok(r.isError, path);
    assert.match(r.content[0].text, re);
    assert.ok(!r.content[0].text.includes('upstream body'));
    noSecret(r);
    s.stop();
  }
});

test('redirects are followed only to valid links', async () => {
  serve('/target', wrap('BEGIN:VEVENT', 'UID:t', `DTSTART;VALUE=DATE:${ics(zurichToday())}`, 'SUMMARY:Redirected', 'END:VEVENT'));
  serve('/moved', '', 302, { location: `${base}/target` });
  serve('/away', '', 302, { location: 'http://example.invalid/feed.ics' });
  let s = start('/moved');
  let r = await s.call('tp_planned_workouts');
  assert.deepEqual(data(r).map((w) => w.title), ['Redirected']);
  s.stop();
  s = start('/away');
  r = await s.call('tp_planned_workouts');
  assert.ok(r.isError);
  assert.match(r.content[0].text, /redirected/i); // refused locally, never fetched (a DNS failure would say "Could not reach")
  noSecret(r);
  s.stop();
});

test('an oversized or stalled feed fails cleanly and the next call still works', async () => {
  routes.set('/huge', (_, res) => { res.write('BEGIN:VCALENDAR\r\n'); const chunk = 'X-PAD:' + 'a'.repeat(65_000) + '\r\n'; for (let i = 0; i < 200; i++) res.write(chunk); res.end('END:VCALENDAR'); });
  routes.set('/stall', (_, res) => { res.writeHead(200); res.write('BEGIN:VCALENDAR\r\n'); }); // never ends
  serve('/fine', wrap());
  for (const [path, re] of [['/huge', /too large/i], ['/stall', /took too long|could not reach/i]]) {
    const s = startMcp(ENTRY, { ...GUARD, TP_CALENDAR_LINK: base + path, TP_TEST_ALLOW_LOOPBACK_HTTP: '1', TP_TEST_FEED_TIMEOUT_MS: '500', TZ: 'Europe/Zurich' });
    const t0 = Date.now();
    const r = await s.call('tp_planned_workouts');
    assert.ok(r.isError, path);
    assert.match(r.content[0].text, re);
    assert.ok(Date.now() - t0 < 5000);
    s.stop();
  }
  const s = start('/fine');
  assert.ok(!(await s.call('tp_planned_workouts')).isError);
  s.stop();
});

test('a large calendar pages on whole events and the continuation reconstructs it exactly', async () => {
  const t = zurichToday();
  const events = [];
  for (let i = 0; i < 80; i++) {
    events.push('BEGIN:VEVENT', `UID:e${i}`, `DTSTART:${ics(plus(t, i % 10))}T${String(6 + (i % 12)).padStart(2, '0')}0000Z`,
      `SUMMARY:Session ${i} – ünïcödé`, `DESCRIPTION:${String(i).padStart(3, '0')} ${'é'.repeat(1500)}`, 'END:VEVENT');
  }
  serve('/big', wrap(...events));
  const s = start('/big');
  let args = { start_date: t, end_date: plus(t, 9) };
  const all = [];
  for (let pages = 0; pages < 10; pages++) {
    const r = await s.call('tp_planned_workouts', args);
    assert.ok(!r.isError, r.content[0].text);
    assert.ok(r.content[0].text.length <= 80_000);
    all.push(...data(r));
    const m = meta(r);
    if (!m.continuation) break;
    assert.equal(m.completeness, 'partial');
    args = m.continuation;
  }
  assert.equal(all.length, 80);
  assert.equal(new Set(all.map((w) => w.title)).size, 80);
  const keys = all.map((w) => w.date + w.time);
  assert.deepEqual(keys, [...keys].sort());
  s.stop();
});

test('(r3-4) the tool description promises only what the reply contains', async () => {
  serve('/desc', wrap());
  const s = start('/desc');
  const { tools } = await s.list();
  const d = tools.find((t) => t.name === 'tp_planned_workouts').description;
  assert.doesNotMatch(d, /planned time|distance/i);
  assert.match(d, /title/i);
  assert.match(d, /description/i);
  assert.match(d, /duration/i);
  s.stop();
});

test('(r4-A) an absurd duration does not break the reply; the other entries come back untouched', async () => {
  const t = zurichToday();
  serve('/huge-duration', wrap('BEGIN:VEVENT', 'UID:h', `DTSTART:${ics(t)}T080000Z`, 'DURATION:P999999999D', 'SUMMARY:huge', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:f', `DTSTART:${ics(t)}T090000`, 'DURATION:PT99999999999999H', 'SUMMARY:floating', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:n', `DTSTART:${ics(t)}T100000Z`, 'DURATION:PT45M', 'SUMMARY:normal', 'END:VEVENT'));
  const s = start('/huge-duration');
  const r = await s.call('tp_planned_workouts', { start_date: t, end_date: t });
  assert.ok(!r.isError, r.content[0].text);
  assert.deepEqual(data(r).map((w) => [w.title, w.duration_minutes]).sort(), [['floating', undefined], ['huge', undefined], ['normal', 45]]);
  s.stop();
});
