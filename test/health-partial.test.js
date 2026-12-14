// healthData() with a fake get: what an internal stop is (skipped siblings) versus a caller cancellation, and the
// smaller review-round-2 contracts (retry time, inherited codes, size boundary, private fields, meta keys, dates).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { healthData } from '../src/health.js';
import { GarminError, KEY_PAGE } from '../src/garmin.js';

const today = '2026-12-01';
const err = (message, status, info) => Object.assign(new GarminError(message, status), info);
const START = '2026-01-01';
const WINDOWS = 8; // more than the client's six at once
const shift = (day, n) => { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const windowStart = (i) => shift(START, 28 * i);
const END = shift(START, 28 * WINDOWS - 1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// How a client rejects a request whose signal was aborted.
const STYLES = {
  reason: (signal) => signal.reason, // passes the abort reason through
  cancelled: () => err('The request was cancelled before Garmin answered.', undefined, { code: 'cancelled' }), // the transport
  abortError: () => new DOMException('This operation was aborted', 'AbortError'), // fetch
};

// Window `fail` rejects after 10 ms with `failure`; window `quick` answers at once; window `stubborn` ignores its
// signal and answers after 100 ms; the rest answer after 200 ms unless their signal aborts first, then reject in `style`.
function fakeGet({ fail, failure, style, quick, stubborn }) {
  return (path, params, signal) => {
    const i = Math.round((Date.parse(params.startDate) - Date.parse(START)) / 864e5 / 28);
    if (i === quick) return Promise.resolve([{ calendarDate: params.startDate }]);
    if (i === stubborn) return sleep(100).then(() => [{ calendarDate: params.startDate }]);
    if (i === fail) return sleep(10).then(() => { throw failure(); });
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => resolve([{ calendarDate: params.startDate }]), 200);
      signal?.addEventListener('abort', () => { clearTimeout(t); reject(STYLES[style](signal)); }, { once: true });
    });
  };
}
const args = { metric: 'daily_summary', start_date: START, end_date: END };

for (const style of Object.keys(STYLES)) {
  for (const [where, fail] of [['first', 0], ['middle', 3], ['last', WINDOWS - 1]]) {
    const quick = fail === 0 ? 1 : 0;
    test(`a sibling failure (${where}, ${style}) keeps answered parts and marks the rest skipped, not cancelled`, async () => {
      for (const failure of [() => err('x', 500), () => err('x', 429), () => err('x', 503, { code: 'busy' }), () => err('x', 403, { code: 'not_shared' })]) {
        const { data, meta } = await healthData(fakeGet({ fail, failure, style, quick }), args, { today });
        assert.equal(data.length, WINDOWS);
        assert.deepEqual(data[quick].data, [{ calendarDate: windowStart(quick) }]);
        assert.ok(['unavailable', 'not_shared'].includes(data[fail].status), JSON.stringify(data[fail]));
        for (let i = 0; i < WINDOWS; i++) if (i !== fail && i !== quick) assert.equal(data[i].status, 'skipped', `window ${i}`);
        assert.equal(meta.completeness, 'partial');
        assert.ok(meta.missing_windows.some((w) => w.start === windowStart(fail)));
      }
    });
    test(`a key problem (${where}, ${style}) still wins over skipped siblings`, async () => {
      for (const failure of [() => err('x', 401), () => err('x', 403, { code: 'bad_key' })]) {
        await assert.rejects(healthData(fakeGet({ fail, failure, style, quick }), args, { today }), (e) => /Create Key/.test(e.message) && e.message.includes(KEY_PAGE));
      }
    });
  }
  test(`a real caller abort (${style}) before, during or after a sibling failure still cancels`, async () => {
    for (const at of [0, 5, 50]) {
      const ac = new AbortController();
      if (at === 0) ac.abort();
      else setTimeout(() => ac.abort(), at);
      // abort at 50 ms: after the sibling failure (10 ms), while window 5 is still in flight (until 100 ms)
      await assert.rejects(healthData(fakeGet({ fail: 3, failure: () => err('x', 500), style, quick: 0, stubborn: 5 }), args, { today, signal: ac.signal }), /cancelled/, `abort at ${at} ms`);
    }
  });
}

test('a cancelled answer that arrives before anything else failed is a cancellation', async () => {
  const get = (p, q) => (q.startDate === START ? Promise.reject(err('raw', undefined, { code: 'cancelled' })) : Promise.resolve([]));
  await assert.rejects(healthData(get, args, { today }), /cancelled/);
});

test('retryAt outside the Date range, or not a number, is no retry time and never a raw RangeError', async () => {
  for (const retryAt of [1e20, -1e20, 8.64e15 + 1, Infinity, NaN, '2026-12-01T10:00:00Z', null]) {
    const busy = () => err('x', 429, { code: 'busy', retryAt });
    await assert.rejects(healthData(async () => { throw busy(); }, { metric: 'steps' }, { today }), (e) => /Wait a few minutes/.test(e.message));
    const { meta } = await healthData(async (p, q) => { if (q.startDate !== START) throw busy(); return [{ calendarDate: START }]; }, { metric: 'daily_summary', start_date: START, end_date: shift(START, 40) }, { today });
    assert.equal(meta.retry_at, undefined, String(retryAt));
    assert.ok(meta.warnings.some((w) => /Wait a few minutes/.test(w)));
  }
  const max = 8.64e15;
  const { meta } = await healthData(async (p, q) => { if (q.startDate !== START) throw err('x', 429, { retryAt: max }); return [{ calendarDate: START }]; }, { metric: 'daily_summary', start_date: START, end_date: shift(START, 40) }, { today });
  assert.equal(meta.retry_at, new Date(max).toISOString());
});

test('error codes that are inherited object keys are not key problems', async () => {
  for (const code of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf']) {
    await assert.rejects(healthData(async () => { throw err('x', 500, { code }); }, { metric: 'steps' }, { today }),
      (e) => !/Create Key|function|\[native code\]/.test(e.message), code);
  }
});

test('an entry is too_large only when it cannot fit alone: exact 80,000-character boundary on both sides', async () => {
  const reply = async (k, metric) => {
    const get = async () => (metric === 'food_log' ? { s: 'x'.repeat(k) } : [{ calendarDate: START, s: 'x'.repeat(k) }]);
    const r = await healthData(get, { metric, start_date: START, end_date: START }, { today });
    return { ...r, size: JSON.stringify({ today, ...r }).length };
  };
  for (const metric of ['food_log', 'steps']) {
    const probe = await reply(1000, metric);
    const exact = 1000 + (80_000 - probe.size); // size grows one character per padding character
    const at = await reply(exact, metric);
    assert.equal(at.size, 80_000, metric);
    assert.ok(at.data[0].data, `${metric}: fits exactly, so it is sent`);
    const over = await reply(exact + 1, metric);
    assert.equal(over.data[0].status, 'too_large', metric);
    assert.ok(over.size <= 80_000);
    const mid = await reply(75_000 - 200, metric); // about 75,000 characters: fits alone with its meta
    assert.ok(mid.data[0].data, `${metric}: a 75k entry is sent`);
  }
});

test('private profile fields are dropped; zero, false and array positions stay', async () => {
  const S = 'PRIVATE-7d1e';
  const leak = { userDisplayName: S, userFullName: S, displayName: S, fullName: S, nickname: S, birthDate: S, dateOfBirth: S, gender: S, emailAddress: S, email: S };
  const { data } = await healthData(async () => [{ ...leak, inner: { ...leak, list: [leak, 1] }, totalSteps: 0, flag: false, values: [[1, null, 2]] }],
    { metric: 'daily_summary', start_date: START, end_date: START }, { today });
  assert.ok(!JSON.stringify(data).includes(S), JSON.stringify(data));
  assert.deepEqual(data[0].data, [{ inner: { list: [null, 1] }, totalSteps: 0, flag: false, values: [[1, null, 2]] }]);
});

test('with two failures, the warning and retry_at describe the same failure', async () => {
  const early = Date.UTC(2026, 11, 1, 10), late = Date.UTC(2026, 11, 1, 12);
  for (const [a, b] of [[early, late], [late, early], [undefined, late], [late, undefined]]) {
    const get = async (p, q) => {
      const i = Math.round((Date.parse(q.startDate) - Date.parse(START)) / 864e5 / 28);
      if (i === 1) throw err('x', 429, { code: 'busy', ...(a && { retryAt: a }) });
      if (i === 2) throw err('x', b ? 503 : 500, b ? { code: 'busy', retryAt: b } : {});
      return [{ calendarDate: q.startDate }];
    };
    const { meta } = await healthData(get, { metric: 'daily_summary', start_date: START, end_date: shift(START, 83) }, { today });
    if (meta.retry_at) assert.ok(meta.warnings[0].includes(meta.retry_at), JSON.stringify(meta));
    else assert.ok(!/Try again after/.test(meta.warnings[0]));
    if (a || b) assert.ok(meta.retry_at, 'a known retry time is reported');
  }
});

test('completeness is not set as an own undefined key', async () => {
  const { meta } = await healthData(async () => ({ values: [[1, 2]] }), { metric: 'body_battery', start_date: START, end_date: START }, { today });
  assert.ok(!Object.hasOwn(meta, 'completeness'), JSON.stringify(Object.keys(meta)));
  assert.deepEqual({ ...{ completeness: 'stale' }, ...meta }.completeness, 'stale');
});

test('a future start_date without end_date says what is wrong', async () => {
  await assert.rejects(healthData(async () => [], { metric: 'steps', start_date: '2026-12-05' }, { today }), (e) => /today/.test(e.message) && !/after end_date/.test(e.message));
  await assert.rejects(healthData(async () => [], { metric: 'steps', start_date: '2026-12-05', end_date: '2026-12-04' }, { today }), /start_date is after end_date/);
});
