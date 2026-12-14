// FIT activity samples (audit G4, S1, S3): runs the built Garmin server over stdio against a fake
// download service that serves synthetic FIT files by activity id.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { startMcp, killAll } from './mcp-client.js';
import { fitFile, seconds, zip } from './fit-fixtures.js';

const FILES = {};
let fake, s, env;
const id = (() => { let n = 1000; return (bytes) => { FILES[++n] = bytes; return String(n); }; })();

before(async () => {
  fake = createServer((req, res) => {
    if (req.method === 'POST') return res.end('token');
    const m = req.url.match(/^\/download-service\/files\/activity\/(\d+)$/);
    if (!m || !FILES[m[1]]) return res.writeHead(404).end();
    res.end(Buffer.from(FILES[m[1]]));
  }).listen(0, '127.0.0.1');
  await once(fake, 'listening');
  env = { GARMIN_PERSONAL_API_KEY: 'k', GARMIN_PERSONAL_API_BASE_URL: `http://127.0.0.1:${fake.address().port}` };
  s = startMcp('server/index.mjs', env);
});
after(() => { killAll(); fake.closeAllConnections(); fake.close(); });

const samples = async (bytes, points) => {
  const r = await s.call('get_activity_samples', { activity_id: id(bytes), ...(points && { points }) });
  return { r, text: r.content[0].text, ...(r.isError ? {} : JSON.parse(r.content[0].text)) };
};
const ts = (d) => d.samples.map((x) => x.t_s);
const strictlyIncreasing = (a) => a.every((x, i) => i === 0 || x > a[i - 1]);

test('201 one-second records at 200 points: 200 distinct samples from start to finish', async () => {
  const { r, data } = await samples(zip({ 'a.fit': fitFile({ records: seconds(201, (i) => ({ heartRate: 100 + (i % 50) })) }) }), 200);
  assert.ok(!r.isError);
  const t = ts(data);
  assert.equal(t.length, 200);
  assert.equal(t[0], 0);
  assert.equal(t.at(-1), 200);
  assert.ok(strictlyIncreasing(t));
});

test('100 records at 10 points: elapsed-time targets, finish included', async () => {
  const { data } = await samples(zip({ 'a.fit': fitFile({ records: seconds(100, (i) => ({ heartRate: 120 + (i % 30), distance: i * 3 })) }) }), 10);
  assert.deepEqual(ts(data), [0, 11, 22, 33, 44, 55, 66, 77, 88, 99]);
  assert.deepEqual(data.samples.at(-1), { t_s: 99, hr: 120 + (99 % 30), distance_m: 297 });
  assert.equal(data.total_samples_in_file, 100);
});

test('fewer records than points: every usable record once, no duplicates', async () => {
  const { data } = await samples(fitFile({ records: seconds(7) }), 10);
  assert.deepEqual(ts(data), [0, 1, 2, 3, 4, 5, 6]);
});

test('a single record gives one sample; no records gives an empty answer', async () => {
  assert.deepEqual(ts((await samples(fitFile({ records: [{ t: 0, heartRate: 90 }] }))).data), [0]);
  const empty = await samples(fitFile({ laps: [{ start: 0, n: 60, totalElapsedTime: 60, totalTimerTime: 60 }] }));
  assert.ok(!empty.r.isError, empty.text);
  assert.equal(empty.meta.completeness, 'empty');
  assert.equal(empty.data.laps.length, 1);
  assert.equal(empty.data.samples?.length ?? 0, 0);
});

test('1000 points from an hour of full records: one valid response under the cap, endpoints kept', async () => {
  const records = seconds(3600, (i) => ({
    heartRate: 100 + (i % 80), enhancedSpeed: 3.123 + (i % 7) / 10, power: 200 + (i % 150), cadence: 85 + (i % 10),
    enhancedAltitude: 400.25 + (i % 100), distance: i * 3.217,
  }));
  const { r, text, data, meta } = await samples(zip({ 'a.fit': fitFile({ records }) }), 1000);
  assert.ok(!r.isError, text);
  assert.ok(text.length <= 80_000, `${text.length} chars`);
  const t = ts(data);
  assert.equal(t[0], 0);
  assert.equal(t.at(-1), 3599);
  assert.ok(strictlyIncreasing(t));
  // 1000 such samples are ~105k characters, so the cap must cut, and say so
  assert.ok(t.length < 1000);
  assert.equal(meta.completeness, 'partial');
  assert.ok(meta.warnings.some((w) => /\d+ of 1000/i.test(w)), meta.warnings.join(' | '));
  // as many as fit: with up to 4,000 characters kept for `today` and meta, one more sample would not fit
  const perSample = JSON.stringify(data.samples).length / t.length;
  assert.ok(80_000 - text.length < 4_000 + perSample, `${t.length} samples, ${text.length} chars, ${perSample.toFixed(0)} per sample`);
  // evenly spread over elapsed time: no step more than twice the ideal
  const ideal = 3599 / (t.length - 1);
  assert.ok(t.every((x, i) => i === 0 || x - t[i - 1] <= 2 * ideal + 1));
});

test('irregular recording with a pause: sampled by elapsed time, the gap is reported', async () => {
  const records = [...seconds(60), ...seconds(60).map(({ t }) => ({ t: 300 + t }))]; // 0..59, then 300..359
  const { data, meta } = await samples(fitFile({ records }), 10);
  const t = ts(data);
  assert.equal(t[0], 0);
  assert.equal(t.at(-1), 359);
  assert.ok(t.length < 10); // several targets fall in the pause
  assert.equal(meta.completeness, 'complete'); // nothing was cut for size
  assert.ok(!(meta.warnings ?? []).some((w) => /fits/.test(w)), String(meta.warnings));
  assert.ok(strictlyIncreasing(t));
  assert.equal(data.duration_s, 359);
  assert.deepEqual(data.gaps, [{ from_s: 59, to_s: 300 }]);
  // targets every ~40 s land on the nearest recorded second, never inside the pause
  assert.ok(t.every((x) => x <= 59 || x >= 300));
});

test('an hour with a 60 s stop at 1000 points: fewer distinct samples is noted, not called partial', async () => {
  const records = seconds(3660).filter(({ t }) => t < 1800 || t >= 1860).map(({ t }) => ({ t, heartRate: 130 }));
  const { r, text, data, meta } = await samples(fitFile({ records }), 1000);
  assert.ok(!r.isError, text);
  const t = ts(data);
  assert.ok(t.length < 1000 && t.length > 900, `${t.length}`);
  assert.equal(t.at(-1), 3659);
  assert.deepEqual(data.gaps, [{ from_s: 1799, to_s: 1860 }]);
  assert.equal(meta.completeness, 'complete');
  assert.ok(!meta.warnings.some((w) => /fits/.test(w)), meta.warnings.join(' | '));
  assert.ok(meta.warnings.some((w) => new RegExp(`${t.length} distinct samples`).test(w) && /pause|gap/.test(w)), meta.warnings.join(' | '));
});

test('records without a timestamp or with a repeated one are skipped and counted', async () => {
  const records = [{ t: null, heartRate: 1 }, ...seconds(5, (i) => ({ heartRate: 100 + i })), { t: 2, heartRate: 99 }, { t: null, heartRate: 2 }, { t: 5, heartRate: 105 }];
  const { r, text, data, meta } = await samples(fitFile({ records }), 10);
  assert.ok(!r.isError, text);
  assert.deepEqual(ts(data), [0, 1, 2, 3, 4, 5]);
  assert.equal(data.samples[2].hr, 102); // the first record for a second wins
  assert.equal(data.total_samples_in_file, 9);
  assert.deepEqual(data.skipped_records, { no_timestamp: 2, duplicate_timestamp: 1 });
  assert.ok(meta.warnings.some((w) => /skipped/i.test(w)));
});

test('out-of-order records are put in time order', async () => {
  const { data } = await samples(fitFile({ records: [{ t: 2 }, { t: 0 }, { t: 1 }] }), 10);
  assert.deepEqual(ts(data), [0, 1, 2]);
});

test('a bare FIT file reads the same as the zipped one', async () => {
  const fit = fitFile({ records: seconds(30, (i) => ({ heartRate: 140 + i })) });
  const a = await samples(fit, 10);
  const b = await samples(zip({ 'x.FIT': fit }), 10);
  assert.ok(!a.r.isError, a.text);
  assert.deepEqual(a.data, b.data);
});

test('a ZIP with several recordings is refused as ambiguous, without file names', async () => {
  const fit = fitFile({ records: seconds(5) });
  const { r, text } = await samples(zip({ 'secret_one.fit': fit, 'secret_two.fit': fit }));
  assert.ok(r.isError);
  assert.match(text, /more than one|several/i);
  assert.doesNotMatch(text, /secret/);
});

test('unreadable downloads give a clear, safe error', async () => {
  const fit = fitFile({ records: seconds(5) });
  for (const [name, bytes, re] of [
    ['zip without FIT', zip({ 'notes.txt': new TextEncoder().encode('hello') }), /no recorded file/],
    ['corrupt zip', Uint8Array.from([0x50, 0x4b, 3, 4, 1, 2, 3, 4, 5, 6, 7, 8, 9]), /could not be read/],
    ['not FIT', new TextEncoder().encode('<html>oops</html>'), /could not be read/],
    ['empty body', new Uint8Array(0), /could not be read/],
    ['header only', fit.slice(0, 14), /could not be read/],
  ]) {
    const { r, text } = await samples(bytes);
    assert.ok(r.isError, name);
    assert.match(text, re, name);
    assert.doesNotMatch(text, /Unexpected error/, name);
  }
});

test('a damaged or cut-off file returns what was read, marked partial', async () => {
  const fit = fitFile({ records: seconds(100, (i) => ({ heartRate: 100 + (i % 50) })) });
  const cut = fit.slice(0, Math.floor(fit.length * 0.6));
  const { r, text, data, meta } = await samples(cut, 10);
  assert.ok(!r.isError, text);
  assert.equal(meta.completeness, 'partial');
  assert.ok(meta.warnings.some((w) => /damaged|incomplete|cut off/i.test(w)));
  assert.ok(data.samples.length > 1);
  assert.ok(data.samples.at(-1).t_s < 99);
  const flipped = fit.slice(); flipped[fit.length - 1] ^= 0xff; // file CRC
  const f = await samples(flipped, 10);
  assert.ok(!f.r.isError, f.text);
  assert.equal(f.meta.completeness, 'partial');
});

test('over-size or over-crowded ZIPs are refused before decoding', async () => {
  const big = await samples(zip({ 'a.fit': new Uint8Array(33 * 1024 * 1024) }));
  assert.ok(big.r.isError);
  assert.match(big.text, /too large/i);
  const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`f${i}.txt`, new Uint8Array(1)]));
  const crowded = await samples(zip({ ...many, 'a.fit': fitFile({ records: seconds(3) }) }));
  assert.ok(crowded.r.isError);
  assert.match(crowded.text, /too many|could not be read/i);
  // the server still answers normally afterwards
  assert.ok(!(await samples(fitFile({ records: seconds(3) }))).r.isError);
});

test('timer time is labelled as timer time, next to elapsed time, for laps and sessions', async () => {
  const { data } = await samples(fitFile({
    records: seconds(10),
    laps: [{ start: 0, n: 600, totalElapsedTime: 600, totalTimerTime: 540, totalDistance: 1500 }],
    sessions: [{ sport: 'running', totalElapsedTime: 600, totalTimerTime: 540, totalDistance: 1500 }],
  }));
  assert.equal(data.laps[0].elapsed_s, 600);
  assert.equal(data.laps[0].timer_s, 540);
  assert.equal('moving_s' in data.laps[0], false);
  assert.deepEqual(data.sessions.map(({ sport, elapsed_s, timer_s }) => ({ sport, elapsed_s, timer_s })), [{ sport: 'running', elapsed_s: 600, timer_s: 540 }]);
});

test('cadence is passed through as recorded, with an honest unit per sport', async () => {
  const records = seconds(3, () => ({ cadence: 85, fractionalCadence: 0.5 }));
  const run = await samples(fitFile({ records, sessions: [{ sport: 'running' }] }));
  assert.equal(run.data.samples[0].cadence, 85.5); // not doubled into steps/min
  assert.match(run.meta.units.cadence, /not converted/i);
  const ride = await samples(fitFile({ records, sessions: [{ sport: 'cycling' }] }));
  assert.equal(ride.data.samples[0].cadence, 85.5);
  assert.equal(ride.meta.units.cadence, 'rpm');
});

test('sensor coverage and units are visible; missing sensors show as zero counts', async () => {
  const records = seconds(20, (i) => ({ heartRate: 120, ...(i < 5 && { power: 250 }) }));
  const { meta, data } = await samples(fitFile({ records }));
  assert.equal(data.field_counts.hr, 20);
  assert.equal(data.field_counts.power, 5);
  assert.equal(data.field_counts.cadence, 0);
  assert.equal(data.field_counts.speed_mps, 0);
  assert.equal(meta.units.hr, 'bpm');
  assert.equal(meta.units.speed_mps, 'm/s');
  assert.equal(meta.units.power, 'W');
  assert.equal(meta.source, 'garmin_fit');
});

test('thousands of laps still give one valid response under the cap', async () => {
  const laps = Array.from({ length: 3000 }, (_, i) => ({ start: i * 10, n: 10, totalElapsedTime: 10, totalTimerTime: 10, totalDistance: 33.3, avgHeartRate: 140, maxHeartRate: 150, avgSpeed: 3.33, maxSpeed: 4.1, avgPower: 250, avgCadence: 88, totalAscent: 2, totalDescent: 1 }));
  const { r, text, data, meta } = await samples(fitFile({ records: seconds(600), laps }), 200);
  assert.ok(!r.isError, text);
  assert.ok(text.length <= 80_000, `${text.length} chars`);
  assert.equal(meta.completeness, 'partial');
  assert.equal(data.laps_total, 3000);
  assert.ok(data.laps.length < 3000 && data.laps.length > 0);
  assert.equal(data.laps[0].lap, 1);
  assert.equal(ts(data).at(-1), 599); // samples still reach the finish
});

test('the FIT SDK is imported only by src/fit.js, so a build can leave it out', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.doesNotMatch(server, /@garmin\/fitsdk|from 'fflate'/);
  assert.match(readFileSync(new URL('../src/fit.js', import.meta.url), 'utf8'), /@garmin\/fitsdk/);
});

test('a build without fit.js says so; any other load failure gives the generic error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'garmin-nofit-'));
  try {
    await build({
      entryPoints: ['src/server.js'], bundle: true, platform: 'node', format: 'esm', target: 'node20', external: ['./fit.js'],
      outfile: join(dir, 'index.mjs'), logLevel: 'silent',
      banner: { js: "import{createRequire as __cjsRequire}from'module';const require=__cjsRequire(import.meta.url);" },
    });
    const call = async () => {
      const m = startMcp(join(dir, 'index.mjs'), env);
      try { return await m.call('get_activity_samples', { activity_id: id(fitFile({ records: seconds(3) })) }); } finally { m.stop(); }
    };
    const missing = await call();
    assert.ok(missing.isError);
    assert.match(missing.content[0].text, /cannot read activity files/);
    for (const broken of ["throw new Error('boom at /private/path');", "import 'no-such-package-for-fit-test';\nexport const x = 1;"]) {
      writeFileSync(join(dir, 'fit.js'), broken);
      const r = await call();
      assert.ok(r.isError, broken);
      assert.match(r.content[0].text, /Unexpected error/, broken);
      assert.doesNotMatch(r.content[0].text, /cannot read activity files|boom|private|no-such/, broken);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
