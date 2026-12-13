// End-to-end: runs the built server/index.mjs over stdio against a fake Garmin API.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const jwt = (exp) => ['e30', Buffer.from(JSON.stringify({ exp })).toString('base64url'), 'sig'].join('.');
const garmin = { tokenCalls: 0, rejectNextGet: false, paths: [] };
let fake, baseUrl;

before(async () => {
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
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify([{ activityId: 1, activityName: 'Morning Run', emptyField: null, tags: [] }]));
  }).listen(0, '127.0.0.1');
  await once(fake, 'listening');
  baseUrl = `http://127.0.0.1:${fake.address().port}`;
});
after(() => fake.close());

function startServer(apiKey) {
  const child = spawn(process.execPath, ['server/index.mjs'], {
    env: { ...process.env, GARMIN_PERSONAL_API_KEY: apiKey, GARMIN_PERSONAL_API_BASE_URL: baseUrl },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const pending = new Map();
  let buf = '', id = 0;
  child.stdout.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
      const msg = JSON.parse(buf.slice(0, i));
      pending.get(msg.id)?.(msg);
    }
  });
  const send = (m) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  const rpc = (method, params) => new Promise((resolve) => { pending.set(++id, resolve); send({ id, method, params }); });
  const ready = rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    .then(() => send({ method: 'notifications/initialized' }));
  const call = async (name, args = {}) => { await ready; return (await rpc('tools/call', { name, arguments: args })).result; };
  return { call, list: async () => { await ready; return (await rpc('tools/list')).result; }, stop: () => child.kill() };
}

test('lists the four tools, all read-only', async () => {
  const s = startServer('good-key');
  const { tools } = await s.list();
  assert.deepEqual(tools.map((t) => t.name).sort(), ['get_activity', 'get_health_data', 'get_profile', 'list_activities']);
  assert.ok(tools.every((t) => t.annotations.readOnlyHint));
  s.stop();
});

test('fetches data, drops empty fields, and reuses the token', async () => {
  const s = startServer('good-key');
  const before = garmin.tokenCalls;
  const r1 = await s.call('list_activities', { limit: 5 });
  const r2 = await s.call('get_health_data', { metric: 'sleep', start_date: '2026-12-01', end_date: '2026-12-07' });
  assert.ok(!r1.isError && !r2.isError);
  const body = JSON.parse(r1.content[0].text);
  assert.match(body.today, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(body.data, [{ activityId: 1, activityName: 'Morning Run', tags: [] }]);
  assert.equal(garmin.tokenCalls - before, 1);
  assert.ok(garmin.paths.some((p) => p.includes('startDate=2026-12-01') && p.includes('endDate=2026-12-07')));
  s.stop();
});

test('re-exchanges the key once when Garmin rejects a token early', async () => {
  const s = startServer('good-key');
  await s.call('get_profile');
  const before = garmin.tokenCalls;
  garmin.rejectNextGet = true;
  const r = await s.call('get_activity', { activity_id: '1' });
  assert.ok(!r.isError);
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

test('per-day detail is capped and bad input is rejected before calling Garmin', async () => {
  const s = startServer('good-key');
  const r = await s.call('get_health_data', { metric: 'heart_rate', start_date: '2026-11-01', end_date: '2026-11-30' });
  assert.ok(r.isError);
  assert.match(r.content[0].text, /at most 14 days/);
  const bad = await s.call('get_activity', { activity_id: '../../evil' });
  assert.ok(bad.isError);
  s.stop();
});
