// Audit S1 over stdio: the built Garmin server must never send cut JSON, whatever the upstream size.
// GARMIN_ENTRY=<path> runs it against another build, e.g. the pre-change baseline.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { startMcp, killAll } from './mcp-client.js';

let fake, reply;
before(async () => {
  fake = createServer((req, res) => {
    if (req.method === 'POST') return res.end(['e30', Buffer.from(JSON.stringify({ exp: 9e9 })).toString('base64url'), 's'].join('.'));
    res.end(JSON.stringify(reply));
  }).listen(0, '127.0.0.1');
  await once(fake, 'listening');
});
after(() => { killAll(); fake.closeAllConnections(); fake.close(); });

test('oversized upstream answers come back as whole JSON within 80,000 characters', async () => {
  const s = startMcp(process.env.GARMIN_ENTRY ?? 'server/index.mjs', { GARMIN_PERSONAL_API_KEY: 'k', GARMIN_PERSONAL_API_BASE_URL: `http://127.0.0.1:${fake.address().port}` });
  const cases = [
    ['list_activities', { limit: 100 }, Array.from({ length: 100 }, (_, i) => ({ activityId: i, description: 'x'.repeat(850) }))],
    ['list_activities', { limit: 100 }, Array.from({ length: 100 }, (_, i) => ({ activityId: i, description: '🏃‍♀️中é'.repeat(200) }))],
    ['garmin_api_get', { path: '/x-service/y' }, { blob: 'q'.repeat(120_000) }],
  ];
  for (const [tool, args, body] of cases) {
    reply = body;
    const r = await s.call(tool, args);
    const t = r.content[0].text;
    assert.ok(!r.isError, t.slice(0, 200));
    assert.ok(t.length <= 80_000, `${tool}: ${t.length} characters`);
    const o = JSON.parse(t);
    assert.equal(o.meta.completeness, 'partial');
    if (Array.isArray(o.data)) assert.deepEqual(o.data, body.slice(0, o.data.length));
  }
  s.stop();
});
