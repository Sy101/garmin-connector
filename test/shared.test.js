// Unit tests for the shared result contract (src/shared.js): run(), result(), compact().
// SHARED_MODULE=<file url> points the suite at another copy, e.g. the pre-change baseline.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const mod = await import(process.env.SHARED_MODULE ?? new URL('../src/shared.js', import.meta.url).href);
const { run, UserError } = mod;
const result = (...a) => {
  assert.equal(typeof mod.result, 'function', 'shared.js exports result()');
  return mod.result(...a);
};
const LIMIT = 80_000;

const textOf = (r) => r.content[0].text;
// Every successful answer must be whole JSON inside the limit.
function parsed(r) {
  assert.ok(!r.isError, `unexpected error: ${textOf(r)}`);
  const t = textOf(r);
  assert.ok(t.length <= LIMIT, `text is ${t.length} characters`);
  return JSON.parse(t);
}

// Deterministic pseudo-random generator, so failures reproduce.
function rng(seed) {
  return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
const ALPHABET = ['a', 'Z', '7', ' ', 'é', '中', '😀', '"', '\\', '\n', 'ß', '🏃‍♀️'];
const word = (rand, len) => Array.from({ length: len }, () => ALPHABET[Math.floor(rand() * ALPHABET.length)]).join('');
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);

test('plain return values keep the old shape: today and data', async () => {
  const o = parsed(await run(() => [{ id: 1, name: 'Run' }]));
  assert.match(o.today, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(o.data, [{ id: 1, name: 'Run' }]);
  assert.deepEqual(parsed(await run(async () => undefined)).data, null);
});

test('compaction keeps zero, false and array positions, drops null and empty fields', async () => {
  const o = parsed(await run(() => ({ steps: 0, ok: false, note: '', gone: null, empty: {}, row: [1, null, 0], nested: { a: null } })));
  assert.deepEqual(o.data, { steps: 0, ok: false, row: [1, null, 0] });
});

test('a day without data stays visible as a null gap in a day-keyed series', async () => {
  const o = parsed(await run(() => ({ '2026-12-01': { v: 1 }, '2026-12-02': null, '2026-12-03': { v: null }, '2026-12-04': { v: 0 } })));
  assert.deepEqual(o.data, { '2026-12-01': { v: 1 }, '2026-12-02': null, '2026-12-03': null, '2026-12-04': { v: 0 } });
});

test('result() adds meta, merged over run defaults, and keeps zeros and extensions', async () => {
  const meta = {
    requested: { start: '2026-12-01', end: '2026-12-07' }, observed: { start: '2026-12-01', end: '2026-12-06' },
    units: { distance: 'm' }, completeness: 'partial', missing_dates: ['2026-12-07'], warnings: [], count: 0, extra_field: { x: 0 },
  };
  const o = parsed(await run(() => result([0], meta), { source: 'garmin', completeness: 'complete' }));
  assert.deepEqual(o.data, [0]);
  assert.deepEqual(o.meta, { source: 'garmin', ...meta });
});

test('every completeness value is accepted; an unknown one is a safe error', async () => {
  for (const c of ['complete', 'empty', 'partial', 'unsupported', 'stale', 'unavailable', 'invalid_input']) {
    assert.equal(parsed(await run(() => result(null, { completeness: c }))).meta.completeness, c);
  }
  const r = await run(() => result(null, { completeness: 'mostly' }));
  assert.equal(r.isError, true);
});

test('UserError text is shown as-is; other errors leak neither message nor stack, to the answer or the log', async () => {
  const u = await run(() => { throw new UserError('Ask for at most 7 days.'); });
  assert.deepEqual(u, { content: [{ type: 'text', text: 'Ask for at most 7 days.' }], isError: true });

  const secret = 'SECRET-MARKER-c0ffee /Users/someone/exports/athlete.zip';
  const logged = [];
  const orig = console.error;
  console.error = (...a) => logged.push(a.map((x) => (x instanceof Error ? `${x.message}\n${x.stack}` : String(x))).join(' '));
  try {
    for (const thrown of [new Error(secret), new TypeError(secret), Object.assign(new Error(secret), { code: 'ENOENT' }), secret]) {
      const r = await run(async () => { throw thrown; });
      assert.equal(r.isError, true);
      assert.ok(r.content[0].text.length > 0);
      assert.ok(!r.content[0].text.includes('SECRET-MARKER') && !r.content[0].text.includes('/Users/'), r.content[0].text);
    }
  } finally {
    console.error = orig;
  }
  assert.ok(logged.every((l) => !l.includes('SECRET-MARKER') && !l.includes('/Users/')), logged.join('\n'));
});

test('sizes below, at and above the limit always give whole JSON within 80,000 characters', async () => {
  const rand = rng(7);
  for (let target = 79_000; target <= 81_000; target += 97) {
    const filler = word(rand, Math.floor(target / 3));
    for (const shape of ['string', 'array', 'object']) {
      const data = shape === 'string' ? filler : shape === 'array' ? [filler, filler.slice(1)] : { a: filler, b: { c: filler.slice(2) } };
      const o = parsed(await run(() => data));
      if (o.meta?.completeness === undefined) assert.deepEqual(o.data, data); // sent whole means sent exactly
      else assert.equal(o.meta.completeness, 'partial');
    }
  }
});

test('an answer that fits exactly is sent whole, one character more is not', async () => {
  const base = (await run(() => 'x')).content[0].text.length - 1; // envelope with data:"" (an empty string compacts to null)
  const exact = parsed(await run(() => 'x'.repeat(LIMIT - base)));
  assert.equal(exact.data.length, LIMIT - base);
  assert.equal(exact.meta, undefined);
  const over = parsed(await run(() => 'x'.repeat(LIMIT - base + 1)));
  assert.equal(over.meta.completeness, 'partial');
  assert.ok(over.meta.warnings.length > 0);
});

// Pages a record list from `offset` the way a tool would, following continuation until done.
async function pageRecords(all, offset = 0) {
  const pages = [];
  for (let guard = 0; guard < 1000; guard++) {
    const slice = all.slice(offset);
    const o = parsed(await run(() => result(slice, { source: 'test' }, { next: (n) => ({ offset: offset + n }) })));
    pages.push(o);
    if (!o.meta.continuation) return pages;
    assert.ok(o.meta.continuation.offset > offset, 'continuation moves forward');
    offset = o.meta.continuation.offset;
  }
  assert.fail('paging did not finish');
}

test('long record lists page on whole records and reconstruct exactly (varied Unicode sizes)', async () => {
  for (const seed of [1, 2, 3]) {
    const rand = rng(seed);
    const all = Array.from({ length: 300 }, (_, i) => ({ activityId: i, zero: 0, description: word(rand, Math.floor(rand() * 1500)) }));
    const pages = await pageRecords(all);
    assert.ok(pages.length > 1);
    assert.deepEqual(pages.flatMap((p) => p.data), all);
    for (const p of pages.slice(0, -1)) {
      assert.equal(p.meta.completeness, 'partial');
      assert.equal(p.meta.returned.count, p.data.length);
      assert.equal(p.meta.source, 'test');
    }
    assert.equal(pages.at(-1).meta.continuation, undefined);
  }
});

test('a record too big to send alone is replaced in place by a size note, and paging still moves on', async () => {
  const all = [{ id: 0 }, { id: 1, blob: 'y'.repeat(200_000) }, { id: 2 }];
  const pages = await pageRecords(all);
  const got = pages.flatMap((p) => p.data);
  assert.equal(got.length, 3);
  assert.deepEqual([got[0], got[2]], [{ id: 0 }, { id: 2 }]);
  assert.equal(got[1]._omitted, 'too_large');
  assert.ok(got[1].chars > LIMIT);
  assert.ok(pages.some((p) => p.meta.completeness === 'partial' && p.meta.warnings.length));
});

test('a plain oversized list without paging info is cut on whole records and says so', async () => {
  const all = Array.from({ length: 100 }, (_, i) => ({ activityId: i, description: 'x'.repeat(850) })); // audit S1 case
  const o = parsed(await run(() => all));
  assert.ok(o.data.length > 0 && o.data.length < 100);
  assert.deepEqual(o.data, all.slice(0, o.data.length));
  assert.equal(o.meta.completeness, 'partial');
  assert.deepEqual(o.meta.returned, { count: o.data.length, total: 100 });
  assert.equal(o.meta.continuation, undefined);
});

test('day series page on whole days with date continuation, gaps and metadata kept accurate', async () => {
  const rand = rng(11);
  const start = '2026-01-01', end = '2026-03-31';
  const full = {};
  for (let d = start; d <= end; d = addDays(d, 1)) full[d] = d.endsWith('5') ? null : { calendarDate: d, value: d.endsWith('0') ? 0 : 1, text: word(rand, 600) };
  const missing = Object.keys(full).filter((d) => full[d] === null);
  const got = {};
  let from = start, pages = 0;
  for (; pages < 100; pages++) {
    const part = Object.fromEntries(Object.entries(full).filter(([d]) => d >= from));
    const meta = { requested: { start: from, end }, observed: { start: from, end }, missing_dates: missing.filter((d) => d >= from), completeness: 'complete' };
    const o = parsed(await run(() => result(part, meta)));
    const days = Object.keys(o.data);
    assert.ok(days.length > 0);
    Object.assign(got, o.data);
    if (!o.meta.continuation) { assert.equal(o.meta.completeness, 'complete'); break; }
    const last = days.at(-1);
    assert.equal(o.meta.completeness, 'partial');
    assert.deepEqual(o.meta.continuation, { start_date: addDays(last, 1), end_date: end });
    assert.ok(o.meta.missing_dates.every((d) => d <= last), 'missing dates only for days covered by this page');
    assert.ok(o.meta.observed.end <= last);
    from = o.meta.continuation.start_date;
  }
  assert.ok(pages >= 1, 'needed more than one page');
  assert.deepEqual(got, full);
});

test('one enormous day is noted in place rather than blocking the series', async () => {
  const data = { '2026-12-01': { v: 1 }, '2026-12-02': { samples: Array.from({ length: 20_000 }, (_, i) => [i, 60]) }, '2026-12-03': { v: 0 } };
  const o = parsed(await run(() => result(data, { requested: { start: '2026-12-01', end: '2026-12-03' } })));
  assert.deepEqual(o.data['2026-12-01'], { v: 1 });
  assert.equal(o.data['2026-12-02']._omitted, 'too_large');
  assert.deepEqual(o.data['2026-12-03'], { v: 0 });
  assert.equal(o.meta.completeness, 'partial');
});

test('a single oversized object (e.g. an arbitrary GET) returns a structured outline, not cut JSON', async () => {
  const o = parsed(await run(() => ({ big: 'z'.repeat(100_000), small: 1 })));
  assert.equal(o.meta.completeness, 'partial');
  assert.ok(o.meta.warnings.length > 0);
  assert.equal(o.data._omitted, 'too_large');
  assert.deepEqual(o.data.keys, ['big', 'small']);
});

test('an inner list can be paged while the rest of the object is kept', async () => {
  const samples = Array.from({ length: 5000 }, (_, i) => ({ t_s: i, hr: 0, note: 'n'.repeat(30) }));
  const o = parsed(await run(() => result({ laps: [{ lap: 1 }], samples }, {}, { list: 'samples', next: (n) => ({ from_sample: n }) })));
  assert.deepEqual(o.data.laps, [{ lap: 1 }]);
  assert.deepEqual(o.data.samples, samples.slice(0, o.data.samples.length));
  assert.deepEqual(o.meta.continuation, { from_sample: o.data.samples.length });
});

test('a first record just under the limit, too big beside the envelope, is noted rather than failing', async () => {
  for (const len of [79_900, 79_990, 80_000]) {
    const all = [{ id: 0, blob: 'w'.repeat(len - 20) }, { id: 1 }];
    const pages = await pageRecords(all);
    const got = pages.flatMap((p) => p.data);
    assert.equal(got.length, 2);
    assert.deepEqual(got[1], { id: 1 });
  }
});

test('without a requested period, a day series continues up to its own last day', async () => {
  const data = {};
  for (let d = '2026-12-01'; d <= '2026-12-03'; d = addDays(d, 1)) data[d] = { text: 'd'.repeat(30_000) };
  const o = parsed(await run(() => data)); // a plain return, as today's per-day tools do
  assert.deepEqual(Object.keys(o.data), ['2026-12-01', '2026-12-02']);
  assert.deepEqual(o.meta.continuation, { start_date: '2026-12-03', end_date: '2026-12-03' });
});

// --- review round 1 (against 622a4bd) ---

test('an oversized single object keeps caller metadata and defaults, and drops a stale continuation', async () => {
  const meta = {
    requested: { start: '2026-12-01', end: '2026-12-07' }, observed: { start: '2026-12-01', end: '2026-12-06' },
    units: { distance: 'm' }, missing_dates: ['2026-12-07'], missing_windows: [{ start: '2026-12-07', end: '2026-12-07' }],
    extra: { x: 0 }, completeness: 'stale', warnings: ['Export is 40 days old.'], continuation: { offset: 5 },
  };
  const o = parsed(await run(() => result({ big: 'z'.repeat(100_000), n: 0 }, meta), { source: 'garmin', default_ext: 0 }));
  assert.equal(o.data._omitted, 'too_large');
  assert.deepEqual(o.data.keys, ['big', 'n']);
  const { continuation, warnings, ...kept } = meta;
  for (const [k, v] of Object.entries({ ...kept, source: 'garmin', default_ext: 0 })) assert.deepEqual(o.meta[k], v, k);
  assert.equal(o.meta.continuation, undefined);
  assert.equal(o.meta.warnings[0], warnings[0]);
  assert.ok(o.meta.warnings.length === 2);
});

test('metadata too large to send is a bounded, explicit error, never silently dropped', async () => {
  const missing_dates = Array.from({ length: 8000 }, (_, i) => `2000-01-01#${i}`);
  const r = await run(() => result([1], { missing_dates }));
  assert.equal(r.isError, true);
  assert.ok(r.content[0].text.length < 500);
  assert.match(r.content[0].text, /too large/i);
  assert.ok(!r.content[0].text.includes('2000-01-01'));
});

test('a huge sibling beside a paged inner list gives a structured outline with metadata, no continuation', async () => {
  for (const samples of [[], Array.from({ length: 10 }, (_, i) => ({ t_s: i }))]) {
    const o = parsed(await run(() => result({ laps: 'L'.repeat(100_000), samples }, { source: 'garmin', units: { t_s: 's' } }, { list: 'samples', next: (n) => ({ from_sample: n }) })));
    assert.equal(o.data._omitted, 'too_large');
    assert.deepEqual(o.data.keys, ['laps', 'samples']);
    assert.equal(o.meta.source, 'garmin');
    assert.deepEqual(o.meta.units, { t_s: 's' });
    assert.equal(o.meta.completeness, 'partial');
    assert.equal(o.meta.continuation, undefined);
  }
});

// Pages a day series the way a tool would: each call re-asks from continuation.start_date to end.
async function pageDays(full, metaFor) {
  const got = {}, metas = [];
  let from = Object.keys(full).sort()[0];
  for (let guard = 0; guard < 200; guard++) {
    const part = Object.fromEntries(Object.entries(full).filter(([d]) => d >= from));
    const o = parsed(await run(() => result(part, metaFor(from))));
    const days = Object.keys(o.data).sort();
    assert.ok(days.length > 0, 'every page sends at least one day');
    Object.assign(got, o.data);
    metas.push({ meta: o.meta, first: days[0], last: days.at(-1) });
    const c = o.meta.continuation;
    if (!c) return { got, metas };
    assert.ok(c.start_date > days.at(-1) && c.start_date <= c.end_date, `continuation ${JSON.stringify(c)}`);
    from = c.start_date;
  }
  assert.fail('paging did not finish');
}

function assertPageMeta({ meta, first, last }) {
  if (meta.observed) {
    assert.ok(meta.observed.start <= meta.observed.end, `inverted observed ${JSON.stringify(meta.observed)}`);
    assert.ok(meta.observed.start >= first && meta.observed.end <= last, 'observed inside the sent days');
  }
  for (const d of meta.missing_dates ?? []) assert.ok(d >= first && d <= last, d);
  for (const w of meta.missing_windows ?? []) assert.ok(w.start <= w.end && w.start >= first && w.end <= last, JSON.stringify(w));
}

test('a leading empty day before a near-limit day keeps observed bounds valid and pages on', async () => {
  const full = { '2026-12-01': null, '2026-12-02': { t: 'x'.repeat(79_900) }, '2026-12-03': { v: 1 } };
  const { got, metas } = await pageDays(full, (from) => ({
    requested: { start: from, end: '2026-12-03' },
    observed: { start: from <= '2026-12-02' ? '2026-12-02' : from, end: '2026-12-03' },
    missing_dates: ['2026-12-01'].filter((d) => d >= from),
    missing_windows: [{ start: '2026-12-01', end: '2026-12-01' }].filter((w) => w.start >= from),
  }));
  metas.forEach(assertPageMeta);
  assert.deepEqual(Object.keys(got).sort(), Object.keys(full));
  assert.equal(got['2026-12-01'], null);
  assert.deepEqual(got['2026-12-03'], { v: 1 });
});

test('missing windows and dates are clipped to each page and together cover the originals', async () => {
  const full = {};
  const inWindow = (d) => (d >= '2026-01-20' && d <= '2026-02-05') || (d >= '2026-03-01' && d <= '2026-03-02');
  for (let d = '2026-01-01'; d <= '2026-03-31'; d = addDays(d, 1)) full[d] = inWindow(d) ? null : { v: 0, t: 'é'.repeat(3000) };
  const windows = [{ start: '2026-01-20', end: '2026-02-05', reason: 'not worn' }, { start: '2026-03-01', end: '2026-03-02', reason: 'not worn' }];
  const { got, metas } = await pageDays(full, (from) => ({
    requested: { start: from, end: '2026-03-31' },
    missing_windows: windows.filter((w) => w.end >= from).map((w) => (w.start < from ? { ...w, start: from } : w)),
    missing_dates: Object.keys(full).filter((d) => d >= from && inWindow(d)),
  }));
  assert.ok(metas.length > 1);
  metas.forEach(assertPageMeta);
  assert.deepEqual(got, full);
  const covered = new Set(metas.flatMap(({ meta }) => (meta.missing_windows ?? []).flatMap((w) => {
    assert.equal(w.reason, 'not worn');
    const out = [];
    for (let d = w.start; d <= w.end; d = addDays(d, 1)) out.push(d);
    return out;
  })));
  assert.deepEqual([...covered].sort(), Object.keys(full).filter(inWindow));
  assert.deepEqual(metas.flatMap(({ meta }) => meta.missing_dates ?? []), Object.keys(full).filter(inWindow));
});

test('impossible date keys are not paged as calendar days', async () => {
  const o = parsed(await run(() => ({ '2026-02-30': 'x'.repeat(50_000), '2026-02-31': 'y'.repeat(50_000) })));
  assert.equal(o.meta.continuation, undefined);
  assert.equal(o.data._omitted, 'too_large');
});

test('a first record that fits on the final page is not discarded (non-monotonic paging overhead)', async () => {
  for (let len = 79_500; len <= 79_750; len += 25) {
    const all = [{ id: 0, blob: 'a'.repeat(len) }, { id: 1, blob: 'b'.repeat(100_000) }];
    const o = parsed(await run(() => result(all, {}, { next: (n) => ({ offset: n, limit: 100 }) })));
    assert.deepEqual(o.data[0], all[0], `len ${len}`);
    assert.equal(o.data[1]._omitted, 'too_large');
    assert.equal(o.meta.continuation, undefined);
  }
});

test('merged defaults are validated and warnings are never split into characters', async () => {
  assert.equal((await run(() => [1], { completeness: 'mostly' })).isError, true);
  for (const warnings of ['Export is old.', 42]) {
    const r = await run(() => result({ big: 'z'.repeat(100_000) }, { warnings }));
    if (r.isError) continue; // rejecting a malformed shape is acceptable
    const o = parsed(r);
    assert.ok(Array.isArray(o.meta.warnings));
    assert.ok(o.meta.warnings.every((w) => typeof w === 'string' && w.length > 1), JSON.stringify(o.meta.warnings));
  }
});

test('logs never carry an error name or code, whatever it looks like', async () => {
  const logged = [];
  const orig = console.error;
  console.error = (...a) => logged.push(a.map(String).join(' '));
  try {
    const e = Object.assign(new Error('x'), { name: 'PRIVATE_MARKER', code: 'PRIVATE_MARKER' });
    assert.equal((await run(async () => { throw e; })).isError, true);
  } finally {
    console.error = orig;
  }
  assert.ok(logged.length > 0);
  assert.ok(logged.every((l) => !l.includes('PRIVATE_MARKER')), logged.join('\n'));
});

test('a UserError longer than the limit gives a short, safe error', async () => {
  const r = await run(() => { throw new UserError(`Bad: ${'p'.repeat(100_000)}`); });
  assert.equal(r.isError, true);
  assert.ok(r.content[0].text.length <= 1000);
  assert.ok(!r.content[0].text.includes('ppppp'));
});
