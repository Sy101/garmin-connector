// get_health_data contract (audit G1, G2 health part, S1/S2 for this tool), end to end over stdio
// against a fake Garmin whose answers each test sets. All data is synthetic.
//
// Contract under test: `data` is always an ordered list that accounts for every requested day exactly once.
// Range metrics: { start_date, end_date, data } or { start_date, end_date, status }.
// Per-day metrics: { date, data } or { date, status }.
// status: empty (Garmin answered with nothing), not_found (404, no claim of zero), unavailable (failed),
// skipped (not fetched after an earlier failure), omitted (left out to fit the reply; ask again from there).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { startMcp, killAll } from './mcp-client.js';

const RANGE = ['daily_summary', 'sleep', 'hrv', 'body_battery', 'stress', 'steps', 'vo2max', 'weight', 'hydration', 'wellness_activities'];
const CAPS = { sleep_detail: 3, heart_rate: 3, spo2: 3, hrv_detail: 7, fitness_age: 14, food_log: 14 };
const PER_DAY = Object.keys(CAPS);
const SECRET = 'SECRET-MARKER-7f3a'; // must never reach a reply

let gets = []; // { path, query }
let answer; // (path, query) => { status = 200, body, delay }
let srv, baseUrl, s;

before(async () => {
  srv = createServer((req, res) => {
    if (req.method === 'POST') {
      if (req.headers.authorization !== 'ApiKey good-key') return res.writeHead(401).end();
      return res.end('fake-token');
    }
    const url = new URL(req.url, 'http://x');
    const query = Object.fromEntries(url.searchParams);
    gets.push({ path: url.pathname, query });
    const { status = 200, body = '[]', delay = 0 } = answer(url.pathname, query) ?? {};
    setTimeout(() => res.writeHead(status, { 'content-type': 'application/json' }).end(typeof body === 'string' ? body : JSON.stringify(body)), delay);
  }).listen(0, '127.0.0.1');
  await once(srv, 'listening');
  baseUrl = `http://127.0.0.1:${srv.address().port}`;
  s = start();
});
after(() => { killAll(); srv.closeAllConnections(); srv.close(); });
beforeEach(() => { gets = []; answer = () => ({ body: [{ value: 1 }] }); });

const start = (key = 'good-key') => startMcp('server/index.mjs', { GARMIN_PERSONAL_API_KEY: key, GARMIN_PERSONAL_API_BASE_URL: baseUrl });
const call = (args) => s.call('get_health_data', args);
const parse = (r) => { const text = r.content[0].text; assert.ok(!r.isError, text); return JSON.parse(text); };

// Independent date helpers (not imported from src).
const iso = (d) => d.toISOString().slice(0, 10);
const shift = (day, n) => { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
const daysFrom = (a, b) => { const out = []; for (let d = a; d <= b; d = shift(d, 1)) out.push(d); return out; };
const todayLocal = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

// Days of the date in a range request (path segments or startDate/endDate params).
function requestedSpan({ path, query }) {
  if (query.startDate) return [query.startDate, query.endDate];
  if (query.date) return [query.date, query.date];
  const dates = path.match(/\d{4}-\d{2}-\d{2}/g) ?? [];
  return [dates[0], dates.at(-1)];
}
// Every entry's days, in order; asserts each entry has data xor a status.
function coveredDays(data) {
  assert.ok(Array.isArray(data), `data must be a list, got ${JSON.stringify(data)?.slice(0, 200)}`);
  return data.flatMap((e) => {
    assert.ok(('data' in e) !== ('status' in e), `entry needs data or status: ${JSON.stringify(e).slice(0, 200)}`);
    return e.date ? [e.date] : daysFrom(e.start_date, e.end_date);
  });
}

test('G1: every metric works with no dates: the last min(7, cap) days ending today', async () => {
  const today = todayLocal();
  for (const metric of [...RANGE, ...PER_DAY]) {
    gets = [];
    const { data } = parse(await call({ metric }));
    const n = Math.min(7, CAPS[metric] ?? 366);
    const want = daysFrom(shift(today, 1 - n), today);
    assert.deepEqual(coveredDays(data), want, metric);
    const asked = gets.flatMap((g) => daysFrom(...requestedSpan(g)));
    assert.deepEqual(asked, want, `${metric} requests`);
  }
});

test('G1: only end_date gives the same default span ending there', async () => {
  const end = '2026-11-15';
  for (const metric of [...RANGE, ...PER_DAY]) {
    gets = [];
    const { data } = parse(await call({ metric, end_date: end }));
    const n = Math.min(7, CAPS[metric] ?? 366);
    assert.deepEqual(coveredDays(data), daysFrom(shift(end, 1 - n), end), metric);
  }
});

test('G1: explicit ranges at the cap work; one day over is rejected before any request', async () => {
  for (const [metric, cap] of [...Object.entries(CAPS), ['steps', 366], ['sleep', 366]]) {
    const start_date = '2025-03-01';
    gets = [];
    const { data } = parse(await call({ metric, start_date, end_date: shift(start_date, cap - 1) }));
    assert.equal(coveredDays(data).length, cap, metric);
    gets = [];
    const r = await call({ metric, start_date, end_date: shift(start_date, cap) });
    assert.ok(r.isError, `${metric} over cap`);
    assert.equal(gets.length, 0, `${metric} over cap must not call Garmin`);
  }
  const r = await call({ metric: 'steps', start_date: '2026-11-02', end_date: '2026-11-01' });
  assert.ok(r.isError);
});

test('G2: long ranges come back as whole 28-day windows in date order, even when later ones answer first', async () => {
  answer = (path) => {
    const [a] = requestedSpan({ path, query: {} });
    return { body: [{ calendarDate: a, value: 1 }], delay: 200 - Number(a.slice(8, 10)) * 5 - Number(a.slice(5, 7)) * 10 };
  };
  const [a, b] = ['2026-01-05', '2026-04-20'];
  const { data } = parse(await call({ metric: 'steps', start_date: a, end_date: b }));
  assert.deepEqual(coveredDays(data), daysFrom(a, b));
  for (const e of data) assert.equal(e.data[0].calendarDate, e.start_date); // each window holds its own answer
  assert.ok(data.slice(0, -1).every((e) => daysFrom(e.start_date, e.end_date).length === 28));
});

test('G2: one shape for one window or many, arrays, objects and empty answers alike', async () => {
  const bodies = [[{ v: 1 }], { values: [[1, null, 45]] }, '', [], { nothing: null }];
  answer = () => ({ body: bodies[0] });
  const one = parse(await call({ metric: 'body_battery', start_date: '2026-06-01', end_date: '2026-06-01' })).data;
  assert.deepEqual(one, [{ start_date: '2026-06-01', end_date: '2026-06-01', data: [{ v: 1 }] }]);
  // Window k (28 days each from 2026-01-01) answers bodies[(k + 1) % 5], whatever order requests arrive in.
  answer = (path, q) => ({ body: bodies[((daysFrom('2026-01-01', requestedSpan({ path, query: q })[0]).length - 1) / 28 + 1) % bodies.length] });
  const many = parse(await call({ metric: 'body_battery', start_date: '2026-01-01', end_date: '2026-05-29' })).data;
  assert.deepEqual(many.map((e) => e.data ?? e.status), [{ values: [[1, null, 45]] }, 'empty', 'empty', 'empty', [{ v: 1 }], { values: [[1, null, 45]] }]);
  assert.deepEqual(coveredDays(many), daysFrom('2026-01-01', '2026-05-29'));
});

test('G2: a 404 day is listed as not_found, distinct from an empty day, and the others keep their data', async () => {
  answer = (path, q) => {
    const d = q.date ?? path.match(/\d{4}-\d{2}-\d{2}/)?.[0];
    if (d === '2026-03-02') return { status: 404, body: SECRET };
    if (d === '2026-03-03') return { body: '' };
    return { body: { hr: 60, date: d } };
  };
  for (const metric of ['heart_rate', 'hrv_detail']) {
    const r = await call({ metric, start_date: '2026-03-01', end_date: '2026-03-03' });
    const { data } = parse(r);
    assert.deepEqual(data, [
      { date: '2026-03-01', data: { hr: 60, date: '2026-03-01' } },
      { date: '2026-03-02', status: 'not_found' },
      { date: '2026-03-03', status: 'empty' },
    ], metric);
    assert.ok(!r.content[0].text.includes(SECRET));
  }
  // A single day that 404s is still an answer that names the date, not `data: null`.
  answer = () => ({ status: 404 });
  assert.deepEqual(parse(await call({ metric: 'heart_rate', start_date: '2026-03-02', end_date: '2026-03-02' })).data, [{ date: '2026-03-02', status: 'not_found' }]);
  assert.deepEqual(parse(await call({ metric: 'sleep', start_date: '2026-03-02', end_date: '2026-03-02' })).data, [{ start_date: '2026-03-02', end_date: '2026-03-02', status: 'not_found' }]);
});

test('G2: a failing middle window keeps the successful ones and marks the gap; no upstream text leaks', async () => {
  answer = (path, q) => {
    const [a] = requestedSpan({ path, query: q });
    return a === '2026-01-29' ? { status: 500, body: SECRET } : { body: [{ day: a }] };
  };
  const r = await call({ metric: 'stress', start_date: '2026-01-01', end_date: '2026-03-25' });
  const { data } = parse(r);
  assert.deepEqual(coveredDays(data), daysFrom('2026-01-01', '2026-03-25'));
  assert.deepEqual(data[0], { start_date: '2026-01-01', end_date: '2026-01-28', data: [{ day: '2026-01-01' }] });
  assert.equal(data[1].status, 'unavailable');
  for (const e of data.slice(2)) assert.ok(e.data?.[0].day === e.start_date || ['unavailable', 'skipped'].includes(e.status));
  assert.ok(!r.content[0].text.includes(SECRET));
});

test('G2: when nothing succeeds the call fails, without upstream text or paths', async () => {
  answer = () => ({ status: 500, body: SECRET });
  for (const args of [{ metric: 'steps', start_date: '2026-01-01', end_date: '2026-03-01' }, { metric: 'spo2' }]) {
    const r = await call(args);
    assert.ok(r.isError);
    assert.ok(!r.content[0].text.includes(SECRET));
    assert.ok(!r.content[0].text.includes('-service/'), r.content[0].text);
  }
});

test('G2: an authorization failure fails the whole call, even when other parts succeeded', async () => {
  answer = (path, q) => ((q.date ?? path).includes('2026-03-02') ? { status: 401 } : { body: { ok: 1 } });
  const r = await call({ metric: 'heart_rate', start_date: '2026-03-01', end_date: '2026-03-03' });
  assert.ok(r.isError);
  assert.match(r.content[0].text, /Create Key/);
  const bad = start('bad-key');
  const r2 = await bad.call('get_health_data', { metric: 'steps', start_date: '2025-01-01', end_date: '2025-12-31' });
  assert.ok(r2.isError);
  assert.match(r2.content[0].text, /Create Key/);
  bad.stop();
});

test('privacy: account identifiers and locations are dropped from health records, values kept', async () => {
  answer = () => ({ body: [{ userProfilePK: SECRET, userProfileId: SECRET, displayName: SECRET, startLatitude: 47.1, startLongitude: 8.5, nested: { ownerDisplayName: SECRET, uuid: SECRET }, totalSteps: 0, restingHeartRate: 52 }] });
  const r = await call({ metric: 'daily_summary', start_date: '2026-02-01', end_date: '2026-02-01' });
  const { data } = parse(r);
  assert.ok(!r.content[0].text.includes(SECRET));
  assert.ok(!/Latitude|Longitude/.test(r.content[0].text));
  assert.deepEqual(data[0].data, [{ totalSteps: 0, restingHeartRate: 52 }]); // zero is a value, not a gap
});

test('S1: a reply that would be too big ends on a whole day, parses, stays under 80,000 characters and can be continued', async () => {
  const big = (d) => ({ date: d, samples: Array.from({ length: 2500 }, (_, i) => [i, 60 + (i % 40), 'ü']) }); // ~30k chars a day, with non-ASCII
  answer = (path, q) => ({ body: big(q.date ?? path.match(/\d{4}-\d{2}-\d{2}/)[0]) });
  const [a, b] = ['2026-04-01', '2026-04-14'];
  const seen = [];
  let from = a;
  for (let round = 0; round < 20 && from; round++) {
    const r = await call({ metric: 'food_log', start_date: from, end_date: b });
    const text = r.content[0].text;
    assert.ok(text.length <= 80_000, `reply is ${text.length} characters`);
    const { data } = parse(r);
    assert.deepEqual(coveredDays(data), daysFrom(from, b));
    const got = data.filter((e) => e.data);
    assert.ok(got.length > 0, 'progress on every call');
    for (const e of got) assert.deepEqual(e.data, big(e.date)); // whole days only, nothing cut inside one
    seen.push(...got.map((e) => e.date));
    const omitted = data.filter((e) => e.status === 'omitted');
    assert.ok(data.slice(got.length).every((e) => e.status === 'omitted'), 'omitted days come last');
    from = omitted[0]?.date;
  }
  assert.deepEqual(seen, daysFrom(a, b)); // exact reconstruction across calls
});

test('S1: one day too large to return at all is an error that says to narrow, not a cut reply', async () => {
  answer = () => ({ body: { samples: Array.from({ length: 20000 }, (_, i) => [i, 60]) } });
  const r = await call({ metric: 'heart_rate', start_date: '2026-04-01', end_date: '2026-04-01' });
  assert.ok(r.isError);
  assert.ok(r.content[0].text.length < 2000);
});
