// healthData() directly with a fake get: meta per the shared result contract (docs/dev-results.md on the shared
// branch), cancellation, and how client errors are classified. Errors are built the way both the current client
// (message, status) and the pending transport (code, retryAt) produce them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { healthData } from '../src/health.js';
import { GarminError, KEY_PAGE } from '../src/garmin.js';

const today = '2026-06-10';
const SECRET = 'SECRET-MARKER-91c2';
const err = (message, status, info) => Object.assign(new GarminError(message, status), info);
const dateOf = (path, params) => params?.date ?? params?.startDate ?? path.match(/\d{4}-\d{2}-\d{2}/)[0];
const COMPLETENESS = ['complete', 'empty', 'partial', 'unsupported', 'stale', 'unavailable', 'invalid_input'];

test('meta: requested and observed {start, end}, missing dates and windows, no continuation when all is sent', async () => {
  const get = async (path, params) => {
    const d = dateOf(path, params);
    if (d === '2026-06-02') throw err('no data', 404);
    if (d === '2026-06-03') throw err(`Garmin returned HTTP 502 for /x: ${SECRET}`, 502);
    return { d };
  };
  const { data, meta } = await healthData(get, { metric: 'hrv_detail', end_date: '2026-06-04' }, { today });
  assert.equal(meta.source, 'garmin');
  assert.deepEqual(meta.requested, { start: '2026-05-29', end: '2026-06-04' });
  assert.equal(meta.completeness, 'partial');
  assert.ok(meta.missing_dates.includes('2026-06-02') && meta.missing_dates.includes('2026-06-03'));
  assert.ok(!meta.missing_dates.includes('2026-05-29'));
  assert.deepEqual(meta.observed, { start: '2026-05-29', end: '2026-06-04' });
  assert.ok(!JSON.stringify(meta).includes(SECRET) && !JSON.stringify(meta).includes('/x'));
  assert.equal(meta.continuation, undefined);
  assert.equal(data.length, 7);
});

test('meta: a 7-day daily series with one dated row is not complete; absent days are listed, not presented as rest', async () => {
  const { meta } = await healthData(async () => [{ calendarDate: '2026-06-06', totalSteps: 4000 }], { metric: 'steps' }, { today });
  assert.notEqual(meta.completeness, 'complete');
  assert.ok(COMPLETENESS.includes(meta.completeness));
  assert.deepEqual(meta.missing_dates, ['2026-06-04', '2026-06-05', '2026-06-07', '2026-06-08', '2026-06-09', '2026-06-10']);
  assert.deepEqual(meta.observed, { start: '2026-06-06', end: '2026-06-06' });
});

test('meta: every day present is complete, zero is data; undated replies are honest about unknown coverage', async () => {
  const all = await healthData(async (p, q) => [{ calendarDate: q.startDate, totalSteps: 0 }], { metric: 'daily_summary', start_date: '2026-06-01', end_date: '2026-06-01' }, { today });
  assert.equal(all.meta.completeness, 'complete');
  assert.deepEqual(all.meta.missing_dates ?? [], []);
  const undated = await healthData(async () => ({ values: [[1, 2]] }), { metric: 'body_battery', start_date: '2026-06-01', end_date: '2026-06-07' }, { today });
  assert.notEqual(undated.meta.completeness, 'complete');
  assert.ok(undated.meta.warnings.some((w) => /not checked|unknown|unverified/i.test(w)), JSON.stringify(undated.meta));
  assert.deepEqual(undated.meta.missing_dates ?? [], []); // no claim that a day is absent either
  const none = await healthData(async () => [], { metric: 'steps', start_date: '2026-06-01', end_date: '2026-06-02' }, { today });
  assert.equal(none.meta.completeness, 'empty');
});

test('meta: continuation holds the next input fields; the whole reply with meta fits 80,000 characters', async () => {
  const get = async (path) => ({ s: 'ü'.repeat(30_000), d: dateOf(path) });
  const { data, meta } = await healthData(get, { metric: 'food_log', start_date: '2026-06-01', end_date: '2026-06-05' }, { today });
  assert.deepEqual(meta.continuation, { start_date: '2026-06-03', end_date: '2026-06-05' });
  assert.equal(meta.completeness, 'partial');
  assert.ok(JSON.stringify({ today, data, meta }).length <= 80_000);
});

test('meta: a long range with many missing dates still fits with its meta', async () => {
  const get = async (p, q) => [{ calendarDate: q.startDate, pad: 'x'.repeat(5_000) }];
  const { data, meta } = await healthData(get, { metric: 'daily_summary', start_date: '2025-06-01', end_date: '2026-05-31' }, { today });
  assert.ok(JSON.stringify({ today, data, meta }).length <= 80_000);
  assert.ok(meta.missing_dates.length > 300);
});

test('cancel: an already aborted call sends nothing', async () => {
  let calls = 0;
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(healthData(async () => { calls++; return []; }, { metric: 'steps' }, { today, signal: ac.signal }), /cancel/i);
  assert.equal(calls, 0);
});

test('cancel: an abort after the last answer, before returning, still cancels; the raw reason is never shown', async () => {
  const ac = new AbortController();
  const get = async () => { ac.abort(new Error(`${SECRET} /wellness-service/x`)); return [{ calendarDate: today }]; };
  await assert.rejects(healthData(get, { metric: 'steps' }, { today, signal: ac.signal }), (e) => /cancel/i.test(e.message) && !e.message.includes(SECRET));
  const ac2 = new AbortController();
  const hang = (p, q, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(err(`raw ${SECRET}`, undefined, { code: 'cancelled' }))));
  const pending = healthData(hang, { metric: 'steps', start_date: '2026-01-01', end_date: '2026-03-01' }, { today, signal: ac2.signal });
  ac2.abort();
  await assert.rejects(pending, (e) => /cancel/i.test(e.message) && !e.message.includes(SECRET));
});

test('cancel: works without AbortSignal.any (Node 20.0) and leaves no listener on the caller signal', async () => {
  const any = AbortSignal.any;
  const ac = new AbortController();
  let added = 0, removed = 0;
  const add = ac.signal.addEventListener.bind(ac.signal), rem = ac.signal.removeEventListener.bind(ac.signal);
  ac.signal.addEventListener = (...a) => { added++; add(...a); };
  ac.signal.removeEventListener = (...a) => { removed++; rem(...a); };
  try {
    AbortSignal.any = undefined;
    await healthData(async () => [], { metric: 'steps' }, { today, signal: ac.signal });
    await assert.rejects(healthData(async () => { throw err('x', 500); }, { metric: 'steps' }, { today, signal: ac.signal }));
  } finally {
    AbortSignal.any = any;
  }
  assert.equal(added, removed);
});

test('auth: codes and 401 fail the whole call with the key fix; legacy messages only by their known start', async () => {
  const BAD = `Garmin did not accept the key: it is mistyped. Tell the user how to fix it: 1) open ${KEY_PAGE}, 2) click "Create Key"`;
  const cases = [
    err(`weird ${SECRET}`, 403, { code: 'bad_key' }),
    err(`weird ${SECRET}`, undefined, { code: 'missing_key' }),
    err(`weird ${SECRET}`, undefined, { code: 'malformed_key' }),
    err(`weird ${SECRET}`, undefined, { code: 'placeholder_key' }),
    err(`weird ${SECRET}`, 401),
    err(BAD, 403), // current client: a key rejected at sign-in
    err(`No Garmin key has been set up yet. Tell the user how to fix it: 1) open ${KEY_PAGE}, 2) click "Create Key"`),
  ];
  for (const e of cases) {
    const get = async (p, q) => { if (dateOf(p, q) === '2026-06-09') throw e; return { ok: 1 }; };
    await assert.rejects(healthData(get, { metric: 'heart_rate' }, { today }), (x) => /Create Key/.test(x.message) && x.message.includes(KEY_PAGE) && !x.message.includes(SECRET), `${e.code ?? e.status}`);
  }
  // Mentioning the key page is not enough: a 500 body or 403 not_shared is not a sign-in failure.
  for (const e of [err(`Garmin returned HTTP 500 for /x: ${KEY_PAGE} Create Key`, 500), err('Garmin does not share this', 403, { code: 'not_shared' }), err('Garmin does not share this data through the Personal API (/x).', 403)]) {
    await assert.rejects(healthData(async () => { throw e; }, { metric: 'heart_rate' }, { today }), (x) => !/Create Key/.test(x.message) && !x.message.includes('/x'));
  }
});

test('errors: offline, timeout, busy with retryAt and bad replies get distinct safe messages', async () => {
  const at = Date.UTC(2026, 5, 10, 9, 30);
  const msg = async (e) => {
    try { await healthData(async () => { throw e; }, { metric: 'steps' }, { today }); } catch (x) { return x.message; }
    assert.fail('should fail');
  };
  const offline = await msg(err(`Could not reach Garmin (no connection) ${SECRET}`, undefined, { code: 'offline' }));
  assert.match(offline, /reach Garmin|connection/i);
  assert.doesNotMatch(offline, /cancel/i);
  assert.match(await msg(err('Could not reach Garmin (timed out). Check the internet connection and try again.')), /did not answer|time/i); // current client's timeout
  assert.match(await msg(err(`slow ${SECRET}`, undefined, { code: 'timeout' })), /did not answer|time/i);
  const busy = await msg(err(`busy ${SECRET} /x`, 429, { code: 'busy', retryAt: at }));
  assert.ok(busy.includes(new Date(at).toISOString()), busy);
  const busyMeta = await healthData(async (p, q) => { if (q.startDate !== '2026-01-01') throw err(`busy ${SECRET}`, 503, { code: 'busy', retryAt: at }); return [{ calendarDate: '2026-01-01' }]; },
    { metric: 'daily_summary', start_date: '2026-01-01', end_date: '2026-02-15' }, { today });
  assert.equal(busyMeta.meta.retry_at, new Date(at).toISOString());
  for (const e of [err(`busy ${SECRET}`, 429), err(`bad ${SECRET} /x`, undefined, { code: 'bad_reply' }), err(`Garmin sent an unexpected reply for /x ${SECRET}`), new Error(`boom ${SECRET} /x`)]) {
    const m = await msg(e);
    assert.ok(!m.includes(SECRET) && !m.includes('/x'), m);
  }
});
