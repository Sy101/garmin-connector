// activitySamples called directly (src/fit.js): honest partial flag, points validation, varied recordings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activitySamples } from '../src/fit.js';
import { fitFile, seconds } from './fit-fixtures.js';

const ts = (r) => r.data.samples.map((x) => x.t_s);
const full = (t, i) => ({ t, heartRate: 100 + (i % 80), enhancedSpeed: 3.123 + (i % 7) / 10, power: 200 + (i % 150), cadence: 85 + (i % 10), enhancedAltitude: 400.25 + (i % 100), distance: i * 3.217 });

test('two blocks an hour apart at 20 points: 8 distinct samples, complete, with a true note', () => {
  const records = [...seconds(600), ...seconds(600).map(({ t }) => ({ t: 3600 + t }))].map((r) => ({ ...r, heartRate: 120 }));
  const r = activitySamples(fitFile({ records }), 20);
  assert.equal(ts(r).length, 8);
  assert.equal(ts(r)[0], 0);
  assert.equal(ts(r).at(-1), 4199);
  assert.equal(r.meta.completeness, 'complete');
  assert.ok(!r.meta.warnings.some((w) => /fits/.test(w)));
  assert.ok(r.meta.warnings.some((w) => /8 distinct samples/.test(w) && /pause|gap/.test(w)), r.meta.warnings.join(' | '));
});

test('control: when the size cap really cuts, it is partial and both endpoints stay', () => {
  const r = activitySamples(fitFile({ records: seconds(3600).map(({ t }, i) => full(t, i)) }), 1000);
  assert.ok(ts(r).length < 1000);
  assert.equal(ts(r)[0], 0);
  assert.equal(ts(r).at(-1), 3599);
  assert.equal(r.meta.completeness, 'partial');
  assert.ok(r.meta.warnings.some((w) => /of 1000 requested/.test(w) && /fits/.test(w)));
});

test('points must be a whole number of at least 2', () => {
  const fit = fitFile({ records: seconds(50) });
  for (const p of [2.5, NaN, 0, -3, 1, '10', Infinity, undefined]) assert.throws(() => activitySamples(fit, p), RangeError, String(p));
  assert.deepEqual(ts(activitySamples(fit, 2)), [0, 49]);
});

// Seeded, so a failure reproduces.
function rng(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('varied recordings: partial if and only if samples were cut for size, or the file is damaged', () => {
  const rand = rng(20261214);
  const int = (a, b) => a + Math.floor(rand() * (b - a + 1));
  for (let c = 0; c < 40; c++) {
    const times = [];
    for (let t = 0, n = int(50, 4000), pauses = int(0, 4); times.length < n; ) {
      times.push(t);
      t += rand() < 0.7 ? 1 : int(2, 8); // 1 s or smart-recording intervals
      if (pauses && rand() < 2 / n) { t += int(20, 2000); pauses--; }
    }
    const rich = rand() < 0.5;
    const points = int(10, 1000);
    const label = `case ${c}: ${times.length} records, ${points} points, rich ${rich}`;
    const bytes = fitFile({ records: times.map((t, i) => (rich ? full(t, i) : { t, heartRate: 120 })) });
    const got = activitySamples(bytes, points);
    // The same timestamps with no sensor values are far too small to hit the cap: what sampling yields uncut.
    const uncut = activitySamples(fitFile({ records: times.map((t) => ({ t })) }), points);
    assert.equal(uncut.meta.completeness, 'complete', label);
    assert.ok(JSON.stringify(got.data).length <= 80_000, label);
    assert.equal(ts(got)[0], 0, label);
    assert.equal(ts(got).at(-1), times.at(-1), label);
    const cut = ts(got).length < ts(uncut).length;
    assert.equal(got.meta.completeness, cut ? 'partial' : 'complete', label);
    assert.equal((got.meta.warnings ?? []).some((w) => /fits/.test(w)), cut, label);
    if (c % 8 === 0) {
      const damaged = activitySamples(bytes.slice(0, Math.floor(bytes.length * (0.3 + 0.6 * rand()))), points);
      assert.equal(damaged.meta.completeness, 'partial', `${label}, damaged`);
    }
  }
});
