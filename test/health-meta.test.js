// healthData() directly with a fake get: the meta that the pending shared result contract will carry, and cancellation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { healthData } from '../src/health.js';
import { GarminError, KEY_PAGE } from '../src/garmin.js';

const today = '2026-06-10';

test('meta names the requested span, defaults, each gap and where to continue', async () => {
  const get = async (path, params) => {
    const d = path.match(/\d{4}-\d{2}-\d{2}/)[0];
    if (d === '2026-06-02') throw new GarminError('no data', 404);
    if (d === '2026-06-03') throw new GarminError('Garmin returned HTTP 502 for /x: body', 502);
    return { d };
  };
  const { data, meta } = await healthData(get, { metric: 'hrv_detail', end_date: '2026-06-04' }, { today });
  assert.deepEqual(meta.requested, { start_date: '2026-05-29', end_date: '2026-06-04', defaulted: true });
  assert.equal(meta.complete, false);
  assert.deepEqual(meta.missing.map((m) => [m.date, m.status]), [['2026-06-02', 'not_found'], ['2026-06-03', 'unavailable'], ...meta.missing.slice(2).map((m) => [m.date, 'skipped'])]);
  assert.ok(meta.warnings.every((w) => !w.includes('/x') && !w.includes('body')));
  assert.equal(meta.continuation, undefined);
  assert.equal(data.length, 7);
});

test('a complete answer says so; zero survives', async () => {
  const { data, meta } = await healthData(async () => [{ totalSteps: 0 }], { metric: 'steps' }, { today });
  assert.equal(meta.complete, true);
  assert.deepEqual(meta.missing, []);
  assert.deepEqual(data, [{ start_date: '2026-06-04', end_date: today, data: [{ totalSteps: 0 }] }]);
});

test('continuation starts at the first omitted day', async () => {
  const big = { s: 'x'.repeat(30_000) };
  const { meta } = await healthData(async () => big, { metric: 'food_log', start_date: '2026-06-01', end_date: '2026-06-05' }, { today });
  assert.deepEqual(meta.continuation, { tool: 'get_health_data', arguments: { metric: 'food_log', start_date: '2026-06-03', end_date: '2026-06-05' } });
});

test('the MCP cancel signal reaches every request, and a cancelled or unauthorized call fails as a whole', async () => {
  const ac = new AbortController();
  const seen = [];
  const get = (path, params, signal) => {
    seen.push(signal);
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new GarminError('Skipped'))));
  };
  const p = healthData(get, { metric: 'steps', start_date: '2026-01-01', end_date: '2026-03-01' }, { today, signal: ac.signal });
  ac.abort();
  await assert.rejects(p);
  assert.equal(seen.length, 3);
  assert.ok(seen.every((s) => s.aborted));
  const auth = async (path, params) => { if (params?.date === '2026-06-09') throw new GarminError(`bad key ${KEY_PAGE}`, 401); return { ok: 1 }; };
  await assert.rejects(healthData(auth, { metric: 'heart_rate' }, { today }), /personalApiToken/);
});
