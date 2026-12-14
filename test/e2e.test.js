// End-to-end: runs the built server/index.mjs over stdio against a fake Garmin API.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { startMcp, killAll, data } from './mcp-client.js';
import { once } from 'node:events';
import { Encoder, Profile } from '@garmin/fitsdk';
import { zipSync } from 'fflate';

const jwt = (exp) => ['e30', Buffer.from(JSON.stringify({ exp })).toString('base64url'), 'sig'].join('.');
const garmin = { tokenCalls: 0, rejectNextGet: false, throttleNext: 0, paths: [], inFlight: 0, maxInFlight: 0 };
let fake, baseUrl;

// A small real FIT activity: 100 one-second records and two laps, zipped like Garmin's download.
function fitZip() {
  const enc = new Encoder();
  const t0 = new Date('2026-12-01T07:00:00Z');
  enc.onMesg(Profile.MesgNum.FILE_ID, { type: 'activity', manufacturer: 'development', product: 1, timeCreated: t0 });
  for (let i = 0; i < 100; i++) {
    enc.onMesg(Profile.MesgNum.RECORD, { timestamp: new Date(t0.getTime() + i * 1000), heartRate: 120 + (i % 30), distance: i * 3, enhancedSpeed: 3 });
  }
  for (const [start, n] of [[0, 50], [50, 50]]) {
    enc.onMesg(Profile.MesgNum.LAP, { timestamp: new Date(t0.getTime() + (start + n) * 1000), startTime: new Date(t0.getTime() + start * 1000), totalElapsedTime: n, totalTimerTime: n, totalDistance: n * 3, avgHeartRate: 135 });
  }
  return zipSync({ '123_ACTIVITY.fit': enc.close() });
}

before(async () => {
  const zip = fitZip();
  fake = createServer((req, res) => {
    if (req.method === 'POST') {
      garmin.tokenCalls++;
      if (req.headers.authorization !== 'ApiKey good-key') return res.writeHead(401).end();
      return res.end(jwt(Math.floor(Date.now() / 1000) + 86400));
    }
    garmin.paths.push(req.url);
    if (!req.headers.authorization?.startsWith('Bearer ') || garmin.rejectNextGet) {
      garmin.rejectNextGet = false;
      return res.writeHead(401).end();
    }
    if (garmin.throttleNext > 0) {
      garmin.throttleNext--;
      return res.writeHead(429, { 'retry-after': '0' }).end();
    }
    const path = req.url.split('?')[0];
    if (path.startsWith('/usersummary-service/stats/steps/')) { // slow, to measure overlap; later months answer first
      const start = path.split('/').at(-2);
      garmin.maxInFlight = Math.max(garmin.maxInFlight, ++garmin.inFlight);
      return setTimeout(() => { garmin.inFlight--; res.end(JSON.stringify([{ calendarDate: start }])); }, 160 - 10 * Number(start.slice(5, 7)));
    }
    if (path.startsWith('/download-service/')) return res.end(zip);
    if (path === '/hrv-service/hrv/2026-12-02') return res.writeHead(404).end(); // a day the watch was not worn
    if (path.startsWith('/hrv-service/hrv/2026-12-0')) return res.end(JSON.stringify({ hrvSummary: { lastNightAvg: 50 } }));
    if (path.startsWith('/usersummary-service/stats/stress/')) return res.end(JSON.stringify([{ calendarDate: path.split('/').at(-2) }]));
    if (path.startsWith('/wellness-service/wellness/bodyBattery/')) return res.end(JSON.stringify({ values: [[1733036400000, null, 45]] }));
    if (path === '/userprofile-service/userprofile/settings') return res.end(JSON.stringify({ userData: { weight: 70000 } })); // an object, as Garmin sends
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify([{ activityId: 1, activityName: 'Morning Run', emptyField: null, tags: [] }]));
  }).listen(0, '127.0.0.1');
  await once(fake, 'listening');
  baseUrl = `http://127.0.0.1:${fake.address().port}`;
});
after(() => { killAll(); fake.closeAllConnections(); fake.close(); });
const startServer = (apiKey) => startMcp('server/index.mjs', { GARMIN_PERSONAL_API_KEY: apiKey, GARMIN_PERSONAL_API_BASE_URL: baseUrl });

test('lists the six tools, all read-only', async () => {
  const s = startServer('good-key');
  const { tools } = await s.list();
  assert.deepEqual(tools.map((t) => t.name).sort(), ['garmin_api_get', 'get_activity', 'get_activity_samples', 'get_health_data', 'get_profile', 'list_activities']);
  assert.ok(tools.every((t) => t.annotations.readOnlyHint));
  s.stop();
});

test('fetches data, drops empty fields, and reuses the token', async () => {
  const s = startServer('good-key');
  const before = garmin.tokenCalls;
  const r1 = await s.call('list_activities', { limit: 5 });
  const r2 = await s.call('get_health_data', { metric: 'sleep', start_date: '2026-12-01', end_date: '2026-12-07' });
  assert.ok(!r1.isError && !r2.isError);
  assert.match(JSON.parse(r1.content[0].text).today, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(data(r1), [{ activityId: 1, activityName: 'Morning Run' }]); // null dropped; tags [] is not a summary field
  assert.equal(garmin.tokenCalls - before, 1);
  assert.ok(garmin.paths.some((p) => p.includes('startDate=2026-12-01') && p.includes('endDate=2026-12-07')));
  s.stop();
});

test('parallel first calls share one key exchange; an early token rejection re-exchanges once', async () => {
  const s = startServer('good-key');
  let before = garmin.tokenCalls;
  assert.ok(!(await s.call('get_profile')).isError); // two Garmin calls in parallel
  assert.equal(garmin.tokenCalls - before, 1);
  before = garmin.tokenCalls;
  garmin.rejectNextGet = true;
  assert.ok(!(await s.call('list_activities')).isError);
  assert.equal(garmin.tokenCalls - before, 1);
  s.stop();
});

test('a wrong or missing key gives the user fix-it steps', async () => {
  for (const key of ['bad-key', '']) {
    const s = startServer(key);
    const r = await s.call('list_activities');
    assert.ok(r.isError);
    assert.match(r.content[0].text, /Create Key/);
    s.stop();
  }
});

test('once part of a long pull fails, the queued rest is skipped, not sent', async () => {
  const s = startServer('bad-key');
  const before = garmin.tokenCalls;
  const r = await s.call('get_health_data', { metric: 'stress', start_date: '2025-12-01', end_date: '2026-11-30' }); // 14 chunks
  assert.match(r.content[0].text, /Create Key/);
  await new Promise((resolve) => setTimeout(resolve, 300)); // requests left running would land after the reply
  assert.equal(garmin.tokenCalls - before, 1); // not one sign-in per wave of 6
  s.stop();
});

test('long ranges are split into 28-day requests, one entry per window', async () => {
  const s = startServer('good-key');
  const r = await s.call('get_health_data', { metric: 'stress', start_date: '2026-10-01', end_date: '2026-11-29' });
  assert.ok(!r.isError);
  assert.equal(data(r).length, 3); // 60 days -> 3 requests -> 3 date-ordered window entries
  s.stop();
});

test('a year of data is fetched in parallel, at most 6 requests at once, in date order', async () => {
  const s = startServer('good-key');
  garmin.maxInFlight = 0;
  const r = await s.call('get_health_data', { metric: 'steps', start_date: '2025-12-01', end_date: '2026-11-30' });
  assert.ok(!r.isError, r.content[0].text);
  const starts = data(r).map((x) => x.data[0].calendarDate);
  assert.equal(starts.length, 14); // 365 days -> 14 chunks of 28
  assert.deepEqual(starts, [...starts].sort());
  assert.equal(garmin.maxInFlight, 6); // 1 if the chunks ran one after another
  s.stop();
});

test('a busy Garmin (429) is retried a few times, then reported', async () => {
  const s = startServer('good-key');
  try {
    garmin.throttleNext = 2;
    const r = await s.call('list_activities');
    assert.ok(!r.isError, r.content[0].text);
    assert.equal(garmin.throttleNext, 0);
    garmin.throttleNext = 3;
    assert.match((await s.call('list_activities')).content[0].text, /limiting requests/);
  } finally {
    garmin.throttleNext = 0;
    s.stop();
  }
});

test('array positions survive compaction', async () => {
  const s = startServer('good-key');
  const r = await s.call('get_health_data', { metric: 'body_battery', start_date: '2026-12-01', end_date: '2026-12-01' });
  assert.deepEqual(data(r)[0].data.values, [[1733036400000, null, 45]]);
  s.stop();
});

test('a day without data does not sink the others', async () => {
  const s = startServer('good-key');
  const r = await s.call('get_health_data', { metric: 'hrv_detail', start_date: '2026-12-01', end_date: '2026-12-03' });
  assert.ok(!r.isError);
  const d = data(r);
  assert.deepEqual(d[1], { date: '2026-12-02', status: 'not_found' }); // the 404 day is listed as not_found, not dropped and not an error
  assert.equal(d[2].data.hrvSummary.lastNightAvg, 50);
  s.stop();
});

test('reads laps and downsampled samples from the activity file', async () => {
  const s = startServer('good-key');
  const r = await s.call('get_activity_samples', { activity_id: '123', points: 10 });
  assert.ok(!r.isError, r.content[0].text);
  const d = data(r);
  assert.equal(d.laps.length, 2);
  assert.equal(d.laps[1].distance_m, 150);
  assert.equal(d.total_samples_in_file, 100);
  assert.equal(d.samples.length, 10);
  // 10 elapsed-time targets over 0..99 s, 11 s apart: the finish is included (G4)
  assert.deepEqual(d.samples[1], { t_s: 11, hr: 131, speed_mps: 3, distance_m: 33 });
  assert.deepEqual(d.samples.at(-1), { t_s: 99, hr: 129, speed_mps: 3, distance_m: 297 });
  assert.equal(d.laps[1].timer_s, 50);
  s.stop();
});

test('bad input is rejected before calling Garmin', async () => {
  const s = startServer('good-key');
  const calls = garmin.paths.length;
  for (const [tool, args] of [
    ['get_health_data', { metric: 'heart_rate', start_date: '2026-11-01', end_date: '2026-11-30' }], // over the 3-day cap
    ['get_health_data', { metric: 'sleep', end_date: '2026-02-30' }], // not a real date
    ['get_activity', { activity_id: '../../evil' }],
    ['garmin_api_get', { path: '/activity-service/../../x' }],
    ['garmin_api_get', { path: 'https://evil.example/x' }],
  ]) {
    assert.ok((await s.call(tool, args)).isError, `${tool} ${JSON.stringify(args)}`);
  }
  assert.equal(garmin.paths.length, calls);
  s.stop();
});
