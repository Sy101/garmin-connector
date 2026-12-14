// Unit tests for TrainingPeaks export ingestion (src/tp-exports.js). Synthetic data only.
// Expectations come from docs/PLAN-1.0.md ("TrainingPeaks ingestion") and audit cases T1, T2, T4, T6 and S3.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { symlink, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { parseCsvStrict, parseExportTable, createExportStore, reconcileExports, EXPORT_LIMITS } from '../src/tp-exports.js';
import * as tpx from '../src/tp-exports.js';
const readBounded = (...a) => tpx.readBounded(...a); // looked up at call time: a missing export fails its test only
import { TODAY, NOW, D, W_COLS, w, done, plan, workoutsCsv, metricsCsv, zip, tempDir, put } from './tp-exports-helpers.js';

const store = (dir, opts = {}) => createExportStore({ dir, now: NOW, ...opts });
// Combining several distinct exports needs a folder the user chose for one athlete (PLAN-1.0, identity).
const merged = (dir, opts = {}) => store(dir, { dedicatedFolder: true, ...opts });
const dates = (records) => records.map((r) => r.date).sort();
const noLeak = (view, ...secrets) => {
  const s = JSON.stringify(view);
  for (const x of secrets) assert.ok(!s.includes(x), `response must not contain ${JSON.stringify(x)}`);
};

// ---------- strict CSV ----------

test('csv: quoted commas, doubled quotes, line breaks, BOM and blank lines', () => {
  const t = parseCsvStrict('﻿"a","b"\r\n"x, y","say ""hi""\nthere"\r\n\r\n1,2\n');
  assert.deepEqual(t.headers, ['a', 'b']);
  assert.deepEqual(t.rows, [['x, y', 'say "hi"\nthere'], ['1', '2']]);
  assert.equal(t.invalidRows, 0);
  assert.equal(t.error, undefined);
});

test('csv: a row with the wrong number of fields is rejected and counted, not shifted', () => {
  const t = parseCsvStrict('a,b,c\n1,2,3\n4,5\n6,7,8,9\n');
  assert.deepEqual(t.rows, [['1', '2', '3']]);
  assert.equal(t.invalidRows, 2);
});

test('csv: an unterminated quote (partially written file) fails the whole file', () => {
  const t = parseCsvStrict('a,b\n1,"never closed\n2,3\n');
  assert.equal(t.error, 'unterminated_quote');
});

// ---------- schema recognition and normalization ----------

test('schema: a Workout Summary is recognised and normalised, a WorkoutDay column alone is not enough', () => {
  const t = parseExportTable(workoutsCsv([done(D(-1), '80'), plan(D(2))]), { today: TODAY });
  assert.equal(t.kind, 'workouts');
  assert.equal(t.rows.length, 2);
  const [a, b] = t.rows.sort((x, y) => x.date.localeCompare(y.date));
  assert.equal(a.status, 'completed');
  assert.equal(a.tss, 80);
  assert.equal(a.hours, 1.5);
  assert.equal(b.status, 'planned');
  assert.equal(b.tss, null);
  // workoutNotes.csv-like or unrelated tables with a WorkoutDay column
  assert.equal(parseExportTable('"WorkoutDay","Note"\n"2026-12-01","hello"\n', { today: TODAY }).kind, null);
  assert.equal(parseExportTable('"WorkoutDay","Amount"\n"2026-01-01","5"\n', { today: TODAY }).kind, null);
  assert.equal(parseExportTable('just some text\n', { today: TODAY }).kind, null);
});

test('schema: impossible dates are rejected per row, partial numbers are not truncated, zero TSS is kept', () => {
  const t = parseExportTable(workoutsCsv([
    done('2026-02-30', '50'), // February 30 does not exist
    done('2026/12/01', '50'), // not ISO: D/M vs M/D cannot be told apart
    done(D(-3), '9.1xyz'),
    done(D(-2), '0'),
    done(D(-1), '-5'),
    done(D(-4), '.5'),
  ]), { today: TODAY });
  assert.equal(t.issues.invalid_rows, 2);
  assert.equal(t.complete, false);
  const by = Object.fromEntries(t.rows.map((r) => [r.date, r]));
  assert.equal(by[D(-3)].tss, null, '9.1xyz must not become 9.1');
  assert.equal(by[D(-3)].status, 'completed');
  assert.ok(t.issues.invalid_values >= 2);
  assert.equal(by[D(-2)].tss, 0, 'an explicit zero is a score');
  assert.equal(by[D(-1)].tss, null, 'negative TSS is invalid');
  assert.equal(by[D(-4)].tss, 0.5);
});

test('schema: headers are matched per file regardless of capitalisation, order and extra columns', () => {
  const cols = ['workoutday', 'TSS', 'Extra Column', 'title', 'WORKOUTTYPE', 'timetotalinhours'];
  const t = parseExportTable([cols.join(','), `${D(-1)},70,zzz,Run easy,Run,1`].join('\n'), { today: TODAY });
  assert.equal(t.kind, 'workouts');
  assert.deepEqual([t.rows[0].date, t.rows[0].tss, t.rows[0].title, t.rows[0].type], [D(-1), 70, 'Run easy', 'Run']);
  assert.ok(t.issues.ignored_columns >= 1);
});

test('schema: metrics accept reordered and additional columns, convert offsets, keep text values', () => {
  const t = parseExportTable(metricsCsv([
    ['HRV', '62', `${D(-1)} 00:00:00`, 'x'],
    ['Body Battery', 'Min : 25 / Max : 68', `${D(-1)} 06:00:00`, ''],
    ['Weight', '0', `${D(-2)}`, ''],
    ['HRV', '60', '2026-02-30 00:00:00', ''],
  ], ['Type', 'Value', 'Timestamp', 'Note']), { today: TODAY });
  assert.equal(t.kind, 'metrics');
  assert.equal(t.rows.length, 3);
  assert.equal(t.issues.invalid_rows, 1);
  const hrv = t.rows.find((r) => r.type === 'HRV');
  assert.equal(hrv.number, 62);
  assert.equal(t.rows.find((r) => r.type === 'Weight').number, 0);
  assert.equal(t.rows.find((r) => r.type === 'Body Battery').number, null);
  // a timestamp with an explicit offset is an instant: its day follows the local clock
  const inst = parseExportTable(metricsCsv([['2026-12-10T23:30:00Z', 'HRV', '50']]), { today: TODAY }).rows[0];
  const local = new Date('2026-12-10T23:30:00Z');
  assert.equal(inst.date, `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, '0')}-${String(local.getDate()).padStart(2, '0')}`);
});

test('schema: a completed row dated after today is not counted as completed', () => {
  const t = parseExportTable(workoutsCsv([done(D(3), '60')]), { today: TODAY });
  assert.notEqual(t.rows[0].status, 'completed');
});

// ---------- discovery ----------

test('discovery: only recognised names, one extracted folder level, kinds read independently, nothing named in the result', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    await put(dir, 'WorkoutExport-Alex-2026.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-5), '50')]) }), 1);
    await put(dir, 'WorkoutExport-Alex-extracted/workouts.csv', workoutsCsv([done(D(-4), '40')]), 1); // auto-extracted by a browser
    await put(dir, 'WorkoutExport-Alex-extracted/deeper/workouts.csv', workoutsCsv([done(D(-3), '30')]), 1); // two levels: ignored
    await put(dir, 'misc/workouts.csv', workoutsCsv([done(D(-3), '30')]), 1); // unrelated folder: ignored
    await put(dir, 'workoutNotes.csv', workoutsCsv([done(D(-2), '999')]), 1);
    await put(dir, 'bank-statement.csv', '"WorkoutDay","Amount"\n"2026-01-01","5"\n', 1);
    await put(dir, 'WorkoutFileExport-Alex.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-2), '999')]) }), 1);
    await put(dir, 'MetricsExport-Alex.zip', 'not a zip at all', 1); // must not be opened for workouts
    const s = merged(dir);
    const v = await s.read('workouts');
    assert.equal(v.kind, 'workouts');
    assert.deepEqual(dates(v.records), [D(-5), D(-4)]);
    assert.equal(v.skipped.corrupt ?? 0, 0, 'the metrics archive belongs to the other kind');
    noLeak(v, dir, 'Alex', 'WorkoutExport', '.zip', '.csv');
    const m = await s.read('metrics');
    assert.equal(m.status, 'partial');
    assert.equal(m.skipped.corrupt, 1);
    assert.equal(m.records.length, 0);
    noLeak(m, dir, 'Alex');
  } finally { await cleanup(); }
});

test('discovery: symbolic links are never followed', async (t) => {
  const { dir, cleanup } = await tempDir();
  const outside = await tempDir();
  try {
    const target = await put(outside.dir, 'real.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-1), '10')]) }));
    try { await symlink(target, join(dir, 'WorkoutExport-link.zip')); } catch { t.skip('symlinks need extra rights on this OS'); return; }
    const v = await store(dir).read('workouts');
    assert.equal(v.records.length, 0);
    assert.equal(v.status, 'none');
  } finally { await cleanup(); await outside.cleanup(); }
});

test('discovery: missing folder, empty folder and a wrong export are distinguished', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    assert.deepEqual([(await store(join(dir, 'nope')).read('workouts')).status, (await store(join(dir, 'nope')).read('workouts')).reason], ['unavailable', 'folder_missing']);
    assert.equal((await store(dir).read('workouts')).status, 'none');
    await put(dir, 'WorkoutExport-x.zip', zip({ 'metrics.csv': metricsCsv([[D(-1), 'HRV', '50']]) }));
    const v = await store(dir).read('workouts');
    assert.equal(v.records.length, 0);
    assert.equal(v.skipped.wrong_kind, 1);
  } finally { await cleanup(); }
});

test('discovery: an unreadable folder is reported without its path', { skip: process.platform === 'win32' }, async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const locked = join(dir, 'locked');
    await put(locked, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-1), '10')]) }));
    await chmod(locked, 0o000);
    const v = await store(locked).read('workouts');
    await chmod(locked, 0o755);
    if (v.status === 'ok') return; // running as root
    assert.deepEqual([v.status, v.reason], ['unavailable', 'folder_unreadable']);
    noLeak(v, dir);
  } finally { await cleanup(); }
});

// ---------- snapshots, duplicates and reconciliation ----------

test('duplicates: download copies and renamed archives with the same content count once', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const content = workoutsCsv([done(D(-3), '50'), done(D(-2), '60')]);
    await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': content }), 3);
    await put(dir, 'WorkoutExport-a (1).zip', zip({ 'workouts.csv': content }, 0), 1); // different packaging, same content
    await put(dir, 'WorkoutExport-renamed.zip', zip({ 'workouts.csv': content }), 0);
    const v = await store(dir).read('workouts');
    assert.equal(v.snapshots.length, 1);
    assert.equal(v.snapshots[0].copies, 3);
    assert.deepEqual(v.records.map((r) => r.tss).sort(), [50, 60]);
    assert.equal(v.disputes.length, 0);
  } finally { await cleanup(); }
});

test('T2: a sparse newer export neither deletes nor double counts older rows', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    await put(dir, 'WorkoutExport-old.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-60), '100'), done(D(-59), '100')]) }), 5);
    await put(dir, 'WorkoutExport-new.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-61), '100'), done(D(-1), '100')]) }), 0);
    const v = await merged(dir).read('workouts');
    const all = [...v.records.map((r) => r.date), ...v.disputes.map((d) => d.date)].sort();
    assert.deepEqual(all, [D(-61), D(-60), D(-59), D(-1)], 'every observed day is accounted for exactly once');
    // the newer export spans D-61..D-1 yet lacks D-60/D-59: that is a difference to flag, not a deletion
    assert.deepEqual(v.disputes.map((d) => d.date).sort(), [D(-60), D(-59)]);
    assert.ok(v.disputes.every((d) => d.kind === 'presence' && d.affects_completed));
    assert.deepEqual(v.coverage.disputed_days, [D(-60), D(-59)]);
  } finally { await cleanup(); }
});

test('reconcile: two sessions on one day and identical rows are kept as separate workouts', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const rows = [done(D(-2), '40', { title: 'Swim' }), done(D(-2), '40', { title: 'Swim' }), done(D(-2), '70', { title: 'Ride' })];
    await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv(rows) }), 2);
    await put(dir, 'WorkoutExport-b.zip', zip({ 'workouts.csv': workoutsCsv([...rows, done(D(-1), '30')]) }), 0);
    const v = await merged(dir).read('workouts');
    assert.equal(v.records.filter((r) => r.date === D(-2)).length, 3);
    assert.equal(v.records.filter((r) => r.date === D(-2)).reduce((a, r) => a + r.tss, 0), 150);
    assert.equal(v.disputes.length, 0);
  } finally { await cleanup(); }
});

test('reconcile: a changed score is a dispute, excluded from records, whatever the file dates', async () => {
  for (const [ageA, ageB] of [[5, 0], [0, 5]]) {
    const { dir, cleanup } = await tempDir();
    try {
      await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-3), '50'), done(D(-2), '60')]) }), ageA);
      await put(dir, 'WorkoutExport-b.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-3), '55'), done(D(-2), '60')]) }), ageB);
      const v = await merged(dir).read('workouts');
      assert.deepEqual(dates(v.records), [D(-2)]);
      assert.equal(v.disputes.length, 1);
      assert.equal(v.disputes[0].kind, 'values');
      assert.deepEqual(v.disputes[0].versions.map((x) => x.records[0].tss).sort(), [50, 55]);
    } finally { await cleanup(); }
  }
});

// Changed from round 1: "fuller version wins" picked a winner without chronology. Review and PLAN-1.0
// ("Match only unambiguous revisions ... Flag unresolved differences") require a dispute instead.
test('reconcile: planned vs completed, added or cleared comments and cleared scores stay disputes', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv([plan(D(-2)), done(D(-5), '30'), done(D(-7), '20', { coach: 'Old note' }), done(D(-9), '44')]) }), 4);
    await put(dir, 'WorkoutExport-b.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-2), '75', { planned: '1.5' }), done(D(-5), '30', { coach: 'Nice' }), done(D(-7), '20'), done(D(-9), '')]) }), 0);
    for (const order of [[4, 0], [0, 4]]) {
      await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv([plan(D(-2)), done(D(-5), '30'), done(D(-7), '20', { coach: 'Old note' }), done(D(-9), '44')]) }), order[0]);
      const v = await merged(dir).read('workouts');
      assert.deepEqual(v.disputes.map((d) => d.date), [D(-9), D(-7), D(-5), D(-2)]);
      assert.ok(v.disputes.every((d) => d.kind === 'values' && d.affects_completed));
      assert.equal(v.records.length, 0);
      assert.ok(v.records.every((r) => !r.revision));
    }
  } finally { await cleanup(); }
});

test('reconcile: an old export taken before a session was done is not evidence it never happened', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    // old export: completed up to D-10, plus a planned session on D-3 with another title
    await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-10), '40'), plan(D(-3), { title: 'Tempo' })]) }), 9);
    await put(dir, 'WorkoutExport-b.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-10), '40'), done(D(-3), '65', { title: 'Tempo run', type: 'Run' })]) }), 0);
    const v = await merged(dir).read('workouts');
    assert.ok(v.records.some((r) => r.date === D(-3) && r.status === 'completed' && r.tss === 65));
    assert.ok(!v.coverage.disputed_days.includes(D(-3)), 'only the plan changed');
    assert.ok(v.disputes.every((d) => !d.affects_completed));
  } finally { await cleanup(); }
});

// Changed from round 1: a confirmation no longer resolves differences between files. Review reproduced a
// confirmed file silently removing another file's workout; PLAN-1.0 scopes confirmation to one Workout Summary.
test('coverage confirmation: one Workout Summary only, exact content, invalidated on replacement', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    await put(dir, 'WorkoutExport-b.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-6), '50'), done(D(-2), '30'), plan(D(3))]) }), 0);
    const s = store(dir);
    const id = (await s.read('workouts')).snapshots[0].id;
    const v2 = await s.read('workouts', { confirmations: [{ snapshot: id, start: D(-7), end: D(-1) }] });
    assert.ok(v2.confirmations[0].accepted, 'a future planned row does not contradict a historical window');
    assert.deepEqual(v2.coverage.reliable, [{ start: D(-7), end: D(-1) }]);
    assert.deepEqual(v2.coverage.gaps, []);
    // a window that leaves out a completed workout of that file is refused
    const v3 = await s.read('workouts', { confirmations: [{ snapshot: id, start: D(-5), end: D(-1) }] });
    assert.deepEqual([v3.confirmations[0].accepted, v3.confirmations[0].reason], [false, 'contradicts_content']);
    assert.deepEqual(v3.coverage.reliable, []);
    // a confirmed window never claims days after today
    const v5 = await s.read('workouts', { confirmations: [{ snapshot: id, start: D(-7), end: D(5) }] });
    assert.ok(v5.confirmations[0].accepted);
    assert.deepEqual(v5.coverage.reliable, [{ start: D(-7), end: TODAY }]);
    // replacing the file changes its content id: the old confirmation no longer applies
    await put(dir, 'WorkoutExport-b.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-6), '50'), done(D(-2), '31')]) }), 0);
    const v4 = await s.read('workouts', { confirmations: [{ snapshot: id, start: D(-7), end: D(-1) }] });
    assert.equal(v4.confirmations[0].accepted, false);
    assert.deepEqual(v4.coverage.reliable, []);
  } finally { await cleanup(); }
});

test('coverage confirmation: refused when several files are present, and never deletes another file\'s workout', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    // reviewer's reproduction: one file with a workout on day 7 confirmed for days 6-10, another file with day 9
    await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-7), '50')]) }), 0);
    await put(dir, 'WorkoutExport-b.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-5), '60')]) }), 3);
    const s = merged(dir);
    const first = await s.read('workouts');
    const a = first.snapshots.find((x) => x.observed.first === D(-7)).id;
    const v = await s.read('workouts', { confirmations: [{ snapshot: a, start: D(-8), end: D(-4) }] });
    assert.deepEqual([v.confirmations[0].accepted, v.confirmations[0].reason], [false, 'multiple_snapshots']);
    assert.deepEqual(v.coverage.reliable, []);
    assert.ok(v.records.some((r) => r.date === D(-5) && r.tss === 60) || v.disputes.some((d) => d.date === D(-5)), 'day 9 is still visible');
    // confirmations are for Workout Summary only
    await put(dir, 'MetricsExport-a.zip', zip({ 'metrics.csv': metricsCsv([[D(-3), 'HRV', '50']]) }));
    const m = await s.read('metrics');
    const mv = await s.read('metrics', { confirmations: [{ snapshot: m.snapshots[0].id, start: D(-4), end: D(-1) }] });
    assert.equal(mv.confirmations[0].accepted, false);
  } finally { await cleanup(); }
});

// ---------- athlete identity ----------

// Changed from round 1: matching TSS/time fingerprints is no proof of one athlete. Without a common athlete
// id, distinct files are combined only in a folder the user chose for one athlete (review, PLAN-1.0 pilot fallback).
test('identity: distinct files without a common athlete id are not combined outside a dedicated folder', async () => {
  const cases = {
    disjoint: [[done(D(-20), '50')], [done(D(-3), '80')]],
    tiny_overlap: [[done(D(-3), '50')], [done(D(-3), '80', { title: 'Bike ride' })]],
    shared_values: [[done(D(-4), '50'), done(D(-3), '60'), done(D(-2), '70')], [done(D(-4), '50'), done(D(-3), '60'), done(D(-2), '70'), done(D(-1), '40')]],
  };
  for (const [name, [a, b]] of Object.entries(cases)) {
    const { dir, cleanup } = await tempDir();
    try {
      await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv(a) }), 1);
      await put(dir, 'WorkoutExport-b.zip', zip({ 'workouts.csv': workoutsCsv(b) }), 0);
      const v = await store(dir).read('workouts');
      assert.equal(v.status, 'conflict', name);
      assert.equal(v.identity.status, 'ambiguous', name);
      assert.equal(v.action, 'isolate_folder', name);
      assert.equal(v.records.length, 0, `${name}: no merged totals across possible athletes`);
      assert.equal(v.snapshots.length, 2, name);
      const one = await store(dir).readSnapshot('workouts', v.snapshots[0].id);
      assert.equal(one.status, 'ok', name);
      assert.equal(one.records.length, v.snapshots[0].rows, name);
      const ded = await merged(dir).read('workouts');
      assert.notEqual(ded.status, 'conflict', name);
      assert.equal(ded.identity.status, 'single', name);
    } finally { await cleanup(); }
  }
});

test('identity: the same athlete id in every file allows combining; an id in only some files does not', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const cols = [...W_COLS, 'AthleteId'];
    const row = (date, who) => `${done(date, '50')},"${who}"`;
    await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv([row(D(-5), 'id-1001')], cols) }), 1);
    await put(dir, 'WorkoutExport-b.zip', zip({ 'workouts.csv': workoutsCsv([row(D(-2), 'id-1001')], cols) }), 0);
    const v = await store(dir).read('workouts');
    assert.equal(v.identity.status, 'single');
    assert.deepEqual(dates(v.records), [D(-5), D(-2)]);
    noLeak(v, 'id-1001');
    await put(dir, 'WorkoutExport-b.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-2), '50')]) }), 0);
    assert.equal((await store(dir).read('workouts')).identity.status, 'ambiguous');
  } finally { await cleanup(); }
});

test('identity: an athlete column that differs blocks merging even in a dedicated folder', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const cols = [...W_COLS, 'AthleteName'];
    const row = (date, who) => `${done(date, '50')},"${who}"`;
    await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv([row(D(-5), 'Synthetic One')], cols) }));
    await put(dir, 'WorkoutExport-b.zip', zip({ 'workouts.csv': workoutsCsv([row(D(-40), 'Synthetic Two')], cols) }));
    const v = await store(dir, { dedicatedFolder: true }).read('workouts');
    assert.equal(v.status, 'conflict');
    assert.equal(v.identity.status, 'conflict');
    noLeak(v, 'Synthetic One', 'Synthetic Two');
    // one file holding two athletes is refused on its own too
    await put(dir, 'WorkoutExport-b.zip', zip({ 'workouts.csv': workoutsCsv([row(D(-5), 'Synthetic One'), row(D(-4), 'Synthetic Two')], cols) }));
    const one = await store(dir).read('workouts');
    assert.equal(one.status, 'conflict');
  } finally { await cleanup(); }
});

// ---------- coverage evidence (T1) ----------

test('T1: a historical backfill saved today reports where completed data ends, not the save date', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-60), '100'), done(D(-59), '100'), plan(D(2))]) }), 0);
    const v = await store(dir).read('workouts');
    assert.equal(v.coverage.newest_file_modified, TODAY);
    assert.deepEqual(v.coverage.completed, { first: D(-60), last: D(-59), count: 2 });
    assert.equal(v.coverage.scored.last, D(-59));
    assert.equal(v.coverage.planned.after_today, 1);
    assert.deepEqual(v.coverage.reliable, []);
    assert.deepEqual(v.coverage.inferred, [{ start: D(-60), end: D(-59) }]);
  } finally { await cleanup(); }
});

test('coverage: disjoint exports leave an explicit gap; unscored completed days are listed separately from zeros', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-30), '50'), done(D(-25), '0'), done(D(-20), '')]) }), 3);
    await put(dir, 'WorkoutExport-b.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-10), '40'), done(D(-5), '45')]) }), 0);
    const v = await merged(dir).read('workouts');
    assert.deepEqual(v.coverage.inferred, [{ start: D(-30), end: D(-20) }, { start: D(-10), end: D(-5) }]);
    assert.deepEqual(v.coverage.gaps, [{ start: D(-19), end: D(-11) }]);
    assert.deepEqual(v.coverage.unscored_days, [D(-20)]);
    assert.equal(v.coverage.scored.count, 4);
    assert.equal(v.coverage.observed.first, D(-30));
  } finally { await cleanup(); }
});

test('coverage: the audit reference days split across two exports are not one covered span', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-3), '50', { title: 'A' }), done(D(-3), '34', { title: 'B' })]) }), 2);
    await put(dir, 'WorkoutExport-b.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-1), '42')]) }), 0);
    await put(dir, 'WorkoutExport-a (1).zip', zip({ 'workouts.csv': workoutsCsv([done(D(-3), '50', { title: 'A' }), done(D(-3), '34', { title: 'B' })]) }), 1);
    const v = await merged(dir).read('workouts');
    assert.deepEqual(v.coverage.gaps, [{ start: D(-2), end: D(-2) }]);
    assert.equal(v.records.filter((r) => r.date === D(-3)).reduce((a, r) => a + r.tss, 0), 84, 'the duplicate copy is not counted twice');
  } finally { await cleanup(); }
});

test('metrics: sparse types are covered independently and a changed value is disputed', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    await put(dir, 'MetricsExport-a.zip', zip({ 'metrics.csv': metricsCsv([[`${D(-10)} 00:00:00`, 'HRV', '60'], [`${D(-9)} 00:00:00`, 'HRV', '61'], [`${D(-8)} 00:00:00`, 'HRV', '62']]) }), 3);
    await put(dir, 'MetricsExport-b.zip', zip({ 'metrics.csv': metricsCsv([[`${D(-12)} 00:00:00`, 'Weight', '70'], [`${D(-2)} 00:00:00`, 'Weight', '71'], [`${D(-10)} 00:00:00`, 'HRV', '60'], [`${D(-9)} 00:00:00`, 'HRV', '65']]) }), 0);
    const v = await merged(dir).read('metrics');
    assert.deepEqual(v.coverage.types.HRV, { first: D(-10), last: D(-8), count: 3 });
    assert.deepEqual(v.coverage.types.Weight, { first: D(-12), last: D(-2), count: 2 });
    assert.deepEqual(v.disputes.map((d) => [d.date, d.kind]), [[D(-9), 'values']]);
    assert.equal(v.records.length, 4);
  } finally { await cleanup(); }
});

// ---------- limits (S3) ----------

test('limits: one unit above each bound fails that input cleanly, the next call still answers', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const csv = workoutsCsv([done(D(-2), '50')]);
    const bytes = zip({ 'workouts.csv': csv });
    await put(dir, 'WorkoutExport-ok.zip', bytes, 1);
    // file size: exactly at the limit passes, one byte over is skipped
    const atLimit = await store(dir, { limits: { maxFileBytes: bytes.length } }).read('workouts');
    assert.equal(atLimit.records.length, 1);
    const over = await store(dir, { limits: { maxFileBytes: bytes.length - 1 } }).read('workouts');
    assert.deepEqual([over.records.length, over.skipped.too_large, over.status], [0, 1, 'partial']);
    // expanded size of one entry (a highly compressible "bomb")
    const exp = await store(dir, { limits: { maxEntryBytes: csv.length - 1 } }).read('workouts');
    assert.equal(exp.skipped.too_large, 1);
    assert.equal((await store(dir, { limits: { maxEntryBytes: csv.length } }).read('workouts')).records.length, 1);
    // entries per archive
    const many = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`junk${i}.txt`, 'x']));
    await put(dir, 'WorkoutExport-many.zip', zip({ ...many, 'workouts.csv': csv }), 0);
    const ent = await store(dir, { limits: { maxEntries: 5 } }).read('workouts');
    assert.equal(ent.skipped.too_many_entries, 1);
    assert.equal(ent.records.length, 1, 'the other archive is still used');
    // rows per scan
    await put(dir, 'WorkoutExport-many.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-9), '1'), done(D(-8), '1'), done(D(-7), '1')]) }), 0);
    const rows = await store(dir, { limits: { maxRows: 3 } }).read('workouts');
    assert.equal(rows.status, 'partial');
    assert.ok(rows.limits_hit.includes('rows'));
    // files per scan: the newest are kept
    const files = await store(dir, { limits: { maxFiles: 1 } }).read('workouts');
    assert.deepEqual(dates(files.records), [D(-9), D(-8), D(-7)]);
    assert.ok(files.limits_hit.includes('files'));
  } finally { await cleanup(); }
});

test('limits: corrupt, truncated and unsupported archives are skipped by reason and never named', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const good = zip({ 'workouts.csv': workoutsCsv([done(D(-2), '50')]) });
    await put(dir, 'WorkoutExport-good.zip', good);
    await put(dir, 'WorkoutExport-trunc.zip', good.subarray(0, good.length - 30));
    const flipped = Buffer.from(zip({ 'workouts.csv': workoutsCsv([done(D(-3), '50'), done(D(-4), '60')]) }));
    flipped[50] ^= 0xff; // damage compressed data (local header + name end at 42)
    await put(dir, 'WorkoutExport-flip.zip', flipped);
    await put(dir, 'WorkoutExport-partial.zip', zip({ 'workouts.csv': '"Title","WorkoutType","WorkoutDay","TSS"\r\n"x","Bike","' }));
    const v = await store(dir).read('workouts');
    assert.deepEqual(dates(v.records), [D(-2)]);
    assert.equal(v.status, 'partial');
    assert.ok((v.skipped.corrupt ?? 0) + (v.skipped.malformed ?? 0) >= 3);
    noLeak(v, dir, 'trunc', 'flip', 'partial.zip');
  } finally { await cleanup(); }
});

test('limits: the parsed-file cache stays within its byte bound', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const rows = Array.from({ length: 50 }, (_, i) => done(D(-i - 1), '10'));
    for (let i = 0; i < 4; i++) await put(dir, `WorkoutExport-${i}.zip`, zip({ 'workouts.csv': workoutsCsv(rows.slice(i * 10)) }), i);
    const s = merged(dir, { limits: { maxCacheBytes: 20_000 } });
    const v = await s.read('workouts');
    assert.equal(v.records.length, 50);
    assert.ok(s.stats().cacheBytes <= 20_000);
    assert.ok(EXPORT_LIMITS.maxCacheBytes > 0 && EXPORT_LIMITS.maxFileBytes > 0);
  } finally { await cleanup(); }
});

// ---------- 24 overlapping archives: speed and change detection ----------

test('24 overlapping annual exports: fast first and warm reads, then additions, edits and removals detected', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const comment = 'c'.repeat(100);
    const rowFor = (n) => done(D(-n), String(40 + (n % 50)), { coach: comment });
    for (let i = 0; i < 24; i++) {
      const rows = [];
      for (let n = 7 * i + 1; n <= 7 * i + 365; n++) rows.push(rowFor(n));
      await put(dir, `WorkoutExport-${String(i).padStart(2, '0')}.zip`, zip({ 'workouts.csv': workoutsCsv(rows) }), 7 * i);
    }
    const s = merged(dir);
    let t0 = performance.now();
    const first = await s.read('workouts');
    const firstMs = performance.now() - t0;
    assert.equal(first.status, 'ok');
    assert.equal(first.snapshots.length, 24);
    assert.equal(first.records.length, 7 * 23 + 365);
    assert.equal(first.disputes.length, 0);
    assert.ok(firstMs < 500, `first read ${firstMs.toFixed(0)} ms`);
    const warm = [];
    for (let k = 0; k < 30; k++) { t0 = performance.now(); await s.read('workouts'); warm.push(performance.now() - t0); }
    warm.sort((a, b) => a - b);
    assert.ok(warm[Math.floor(warm.length * 0.95)] < 50, `warm p95 ${warm[28].toFixed(1)} ms`);
    const unchanged = await s.read('workouts');
    assert.deepEqual(unchanged.changes, { added: 0, edited: 0, removed: 0, unread: 0, coverage_advanced: false });
    const bytes = s.stats().cacheBytes;
    for (let k = 0; k < 100; k++) await s.read('workouts');
    assert.equal(s.stats().cacheBytes, bytes, 'no growth over repeated unchanged reads');

    await put(dir, 'WorkoutExport-new.zip', zip({ 'workouts.csv': workoutsCsv([rowFor(1), rowFor(0)]) }), 0);
    const added = await s.read('workouts');
    assert.equal(added.changes.added, 1);
    assert.equal(added.changes.coverage_advanced, true);
    assert.equal(added.coverage.completed.last, TODAY);

    await put(dir, 'WorkoutExport-new.zip', zip({ 'workouts.csv': workoutsCsv([rowFor(1), done(D(0), '99')]) }), 0);
    const edited = await s.read('workouts');
    assert.equal(edited.changes.edited, 1);
    assert.deepEqual(edited.disputes.map((d) => d.date), [], 'the only copy of today changed: no older version to dispute');
    assert.equal(edited.records.find((r) => r.date === TODAY).tss, 99);

    const { rm } = await import('node:fs/promises');
    await rm(join(dir, 'WorkoutExport-new.zip'));
    const removed = await s.read('workouts');
    assert.equal(removed.changes.removed, 1);
    assert.ok(!removed.records.some((r) => r.date === TODAY));
  } finally { await cleanup(); }
});

// ---------- round 2: evidence, ids and stricter values ----------

test('evidence: past TSS-only rows (including zero) stay visible as observed scores, not completions', () => {
  const t = parseExportTable(workoutsCsv([
    w({ date: D(-3), tss: '0' }),
    w({ date: D(-2), tss: '55' }),
    w({ date: D(-1), hr: '0' }), // a zero heart rate alone is not evidence of a session
    w({ date: D(-4), hr: '120' }),
  ]), { today: TODAY });
  const by = Object.fromEntries(t.rows.map((r) => [r.date, r]));
  assert.equal(by[D(-3)].status, 'unknown');
  assert.equal(by[D(-3)].tss, 0);
  assert.equal(by[D(-2)].status, 'unknown');
  assert.notEqual(by[D(-1)].status, 'completed');
  assert.equal(by[D(-4)].status, 'completed');
});

test('evidence: coverage reports observed scores separately from completed scores', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-6), '40'), w({ date: D(-3), tss: '0' }), w({ date: D(-2), tss: '55' }), w({ date: D(2), tss: '70' })]) }));
    const v = await store(dir).read('workouts');
    assert.deepEqual(v.coverage.scored, { last: D(-6), count: 1 });
    assert.deepEqual(v.coverage.observed_scores, { last: D(-2), count: 2, days: [D(-3), D(-2)] });
    assert.ok(v.records.some((r) => r.date === D(-3) && r.tss === 0), 'a measured zero is kept');
  } finally { await cleanup(); }
});

test('source ids: a reliable workout id matches sessions across files; an unreliable id is ignored', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const cols = [...W_COLS, 'WorkoutId'];
    const row = (id, tss) => `${done(D(-2), tss, { title: 'Swim' })},"${id}"`;
    await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv([row('w-1', '40'), row('w-2', '40')], cols) }), 1);
    await put(dir, 'WorkoutExport-b.zip', zip({ 'workouts.csv': workoutsCsv([row('w-1', '40'), row('w-2', '45')], cols) }), 0);
    const v = await merged(dir).read('workouts');
    assert.equal(v.records.length, 1, 'the unchanged session is kept');
    assert.equal(v.records[0].tss, 40);
    assert.equal(v.disputes.length, 1);
    assert.deepEqual(v.disputes[0].versions.map((x) => x.records[0].tss).sort(), [40, 45]);
    // duplicate ids within a file are not reliable: fall back to day + type + title for every file
    await put(dir, 'WorkoutExport-b.zip', zip({ 'workouts.csv': workoutsCsv([row('w-1', '40'), row('w-1', '45')], cols) }), 0);
    const u = await merged(dir).read('workouts');
    assert.equal(u.records.length, 0);
    assert.equal(u.disputes.length, 1);
  } finally { await cleanup(); }
});

test('dates: time suffixes are validated, punctuation and 24:00 midnight aliases are rejected', () => {
  const bad = ['2026-12-01 99:99', '2026-12-01!', '2026-12-01 12:00:00 junk', '2026-12-01 24:00:00', '2026-12-01T', '2026-12-01 12:60', '2026-12-01 1:00'];
  const good = ['2026-12-01', '2026-12-01 00:00:00', '2026-12-01T06:30', '2026-12-01 23:59:59.5'];
  const t = parseExportTable(workoutsCsv([...bad, ...good].map((d) => done(d, '10'))), { today: TODAY });
  assert.equal(t.issues.invalid_rows, bad.length);
  assert.equal(t.rows.length, good.length);
  assert.ok(t.rows.every((r) => r.date === '2026-12-01'));
  const m = parseExportTable(metricsCsv([...bad, ...good].map((d) => [d, 'HRV', '50'])), { today: TODAY });
  assert.equal(m.issues.invalid_rows, bad.length);
});

test('values: zone 0 is not a zone; bad values are counted and surface as warnings', async () => {
  const cols = [...W_COLS, 'HRZone0Minutes', 'HRZone1Minutes'];
  const t = parseExportTable(workoutsCsv([`${done(D(-2), '10')},"5","7"`], cols), { today: TODAY });
  assert.deepEqual(t.rows[0].hr_zone_minutes, [7]);
  assert.equal(t.issues.ignored_columns, 1);
  const { dir, cleanup } = await tempDir();
  try {
    await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-2), 'abc'), done('2026-02-30', '5')]) }));
    const v = await store(dir).read('workouts');
    assert.ok(v.warnings.includes('invalid_values'));
    assert.ok(v.warnings.includes('invalid_rows'));
    assert.equal(v.snapshots[0].invalid_values, 1);
  } finally { await cleanup(); }
});

// ---------- round 2: resource bounds (S3) ----------

test('limits: an oversized file does not use up the scan budget of smaller valid files', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const small = (n) => zip({ 'workouts.csv': workoutsCsv([done(D(-n), '10')]) });
    const big = zip({ 'workouts.csv': workoutsCsv(Array.from({ length: 400 }, (_, i) => done(D(-i - 20), String(i)))) }, 0);
    await put(dir, 'WorkoutExport-big.zip', big, 0); // newest, read first
    await put(dir, 'WorkoutExport-s1.zip', small(1), 1);
    await put(dir, 'WorkoutExport-s2.zip', small(2), 2);
    const cap = small(1).length + small(2).length;
    const v = await merged(dir, { limits: { maxFileBytes: cap, maxScanBytes: cap } }).read('workouts');
    assert.deepEqual(dates(v.records), [D(-2), D(-1)]);
    assert.equal(v.skipped.too_large, 1);
    assert.equal(v.skipped.scan_limit ?? 0, 0);
    // a file that does not fit the remaining budget is skipped; a later one that fits is still read
    const w2 = await merged(dir, { limits: { maxScanBytes: small(2).length + 1, maxFileBytes: big.length } }).read('workouts');
    assert.ok(w2.skipped.scan_limit >= 1);
    assert.equal(w2.records.length, 1);
  } finally { await cleanup(); }
});

test('limits: rows are bounded while parsing, before a table is kept', () => {
  const csv = workoutsCsv(Array.from({ length: 50 }, (_, i) => done(D(-i - 1), '10')));
  assert.equal(parseCsvStrict(csv, { maxRows: 49 }).error, 'too_many_rows');
  assert.equal(parseCsvStrict(csv, { maxRows: 50 }).rows.length, 50);
  const t = parseExportTable(csv, { today: TODAY, maxRows: 49 });
  assert.deepEqual([t.kind, t.reason], [null, 'too_many_rows']);
});

test('limits: a table larger than the row limit is skipped by reason', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-3), '1'), done(D(-2), '1'), done(D(-1), '1')]) }));
    const v = await store(dir, { limits: { maxRows: 2 } }).read('workouts');
    assert.equal(v.records.length, 0);
    assert.equal(v.status, 'partial');
    assert.ok(v.limits_hit.includes('rows'));
  } finally { await cleanup(); }
});

test('limits: extracted folders count every entry, and only export-named CSVs are read', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    for (let i = 0; i < 5; i++) await put(dir, `WorkoutExport-x/readme${i}.txt`, 'x');
    await put(dir, 'WorkoutExport-x/workouts.csv', workoutsCsv([done(D(-1), '10')]));
    const v = await store(dir, { limits: { maxEntries: 5 } }).read('workouts');
    assert.equal(v.skipped.too_many_entries, 1);
    assert.equal(v.records.length, 0);
    assert.equal((await store(dir, { limits: { maxEntries: 6 } }).read('workouts')).records.length, 1);
  } finally { await cleanup(); }
  const other = await tempDir();
  try {
    // any CSV with the right columns is not enough: the entry name must be an export name too
    await put(other.dir, 'WorkoutExport-y/notes.csv', workoutsCsv([done(D(-1), '10')]));
    await put(other.dir, 'WorkoutExport-z.zip', zip({ 'random.csv': workoutsCsv([done(D(-2), '10')]), 'sub/dir/workouts.csv': workoutsCsv([done(D(-3), '10')]) }));
    const v = await store(other.dir).read('workouts');
    assert.equal(v.records.length, 0);
    assert.equal(v.skipped.unrecognized, 2, 'an export-named archive or folder without an eligible table is reported');
    assert.equal(v.status, 'partial');
  } finally { await other.cleanup(); }
});

test('limits: the cache bound includes retained views', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv(Array.from({ length: 200 }, (_, i) => done(D(-i - 1), '10', { coach: 'n'.repeat(200) }))) }));
    const roomy = store(dir);
    await roomy.read('workouts');
    assert.ok(roomy.stats().viewBytes > 0, 'the retained view is counted');
    assert.ok(roomy.stats().cacheBytes >= roomy.stats().viewBytes);
    const tight = store(dir, { limits: { maxCacheBytes: 50_000 } });
    const v = await tight.read('workouts');
    assert.equal(v.records.length, 200, 'answers are complete even when nothing can be retained');
    assert.ok(tight.stats().cacheBytes <= 50_000);
  } finally { await cleanup(); }
});

test('concurrency: simultaneous reads agree and leave the cache accounting consistent', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    for (let i = 0; i < 3; i++) await put(dir, `WorkoutExport-${i}.zip`, zip({ 'workouts.csv': workoutsCsv([done(D(-i - 1), '10'), done(D(-i - 2), '10')]) }), i);
    const a = merged(dir), b = merged(dir);
    const views = await Promise.all([a.read('workouts'), a.read('workouts'), a.read('metrics'), a.read('workouts')]);
    await b.read('workouts');
    await b.read('metrics');
    assert.deepEqual(views[0].records, views[1].records);
    assert.deepEqual(views[3].records, (await b.read('workouts')).records);
    assert.equal(a.stats().cacheBytes, b.stats().cacheBytes);
    assert.equal(a.stats().files, b.stats().files);
  } finally { await cleanup(); }
});

// ---------- round 3 ----------

// Rule (items 2 and A): a value present but invalid in a completion-evidence field (duration, distance, heart
// rate, power, energy) or in TSS makes the file incomplete: the read is 'partial', the day is listed in
// coverage.invalid_days, and a confirmation is refused ('incomplete_file'). Without other valid evidence the
// row is 'unknown', never 'planned'.
test('evidence: an invalid duration, distance, heart rate, power or energy never makes a row planned', () => {
  const t = parseExportTable(workoutsCsv([
    w({ date: D(-2), planned: '1.5', hours: 'abc' }), // planned-looking, one bad evidence field
    w({ date: D(-3), planned: '1.5', hours: '1:30' }),
    w({ date: D(-4), planned: '1', hours: 'x', dist: 'y', hr: '-1' }), // several bad fields
    w({ date: D(-5), tss: '50', hours: 'abc' }), // TSS-only plus a bad duration
    w({ date: D(-6), hours: '1', dist: 'bad' }), // valid duration, bad distance: still done
    plan(D(-7)),
  ]), { today: TODAY });
  const by = Object.fromEntries(t.rows.map((r) => [r.date, r]));
  for (const d of [D(-2), D(-3), D(-4), D(-5)]) {
    assert.equal(by[d].status, 'unknown', d);
    assert.equal(by[d].invalid_evidence, true, d);
  }
  assert.equal(by[D(-6)].status, 'completed');
  assert.equal(by[D(-6)].invalid_evidence, true);
  assert.equal(by[D(-7)].status, 'planned');
  assert.equal(by[D(-7)].invalid_evidence, undefined);
  assert.equal(t.issues.invalid_values, 7);
  assert.equal(t.complete, false);
});

test('evidence: invalid values make the read partial, list the day, and refuse a confirmation', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv([w({ date: D(-2), hours: 'bad_hours', tss: '9.1xyz' }), done(D(-3), '50')]) }));
    const s = store(dir);
    const v = await s.read('workouts');
    assert.equal(v.status, 'partial');
    assert.equal(v.snapshots[0].complete, false);
    assert.deepEqual(v.coverage.invalid_days, [D(-2)]);
    const c = await s.read('workouts', { confirmations: [{ snapshot: v.snapshots[0].id, start: D(-5), end: D(-1) }] });
    assert.deepEqual([c.confirmations[0].accepted, c.confirmations[0].reason], [false, 'incomplete_file']);
    assert.deepEqual(c.coverage.reliable, []);
  } finally { await cleanup(); }
});

// Rule (item 3): rows dated after today never contradict a historical window, whatever their status; the
// TSS column may hold planned scores (unverified). Past non-planned rows outside the window do contradict.
test('confirmation: future TSS-only or completed-looking rows do not block a historical window', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-3), '40'), w({ date: D(2), tss: '60' }), done(D(4), '70')]) }));
    const s = store(dir);
    const id = (await s.read('workouts')).snapshots[0].id;
    const v = await s.read('workouts', { confirmations: [{ snapshot: id, start: D(-5), end: D(-1) }] });
    assert.ok(v.confirmations[0].accepted, JSON.stringify(v.confirmations));
    await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-3), '40'), w({ date: D(-8), tss: '60' })]) }));
    const id2 = (await s.read('workouts')).snapshots[0].id;
    const u = await s.read('workouts', { confirmations: [{ snapshot: id2, start: D(-5), end: D(-1) }] });
    assert.deepEqual([u.confirmations[0].accepted, u.confirmations[0].reason], [false, 'contradicts_content']);
  } finally { await cleanup(); }
});

test('confirmation: refused when another candidate of that kind was skipped or a limit was hit', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    await put(dir, 'WorkoutExport-ok.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-3), '40')]) }));
    await put(dir, 'WorkoutExport-bad.zip', 'not a zip');
    const s = store(dir);
    const id = (await s.read('workouts')).snapshots[0].id;
    const v = await s.read('workouts', { confirmations: [{ snapshot: id, start: D(-5), end: D(-1) }] });
    assert.deepEqual([v.confirmations[0].accepted, v.confirmations[0].reason], [false, 'folder_incomplete']);
    assert.deepEqual(v.coverage.reliable, []);
  } finally { await cleanup(); }
});

test('confirmation: bad caller input is refused, never thrown, also when the folder is empty', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const empty = await store(dir).read('workouts', { confirmations: [{ snapshot: 'abc', start: D(-5), end: D(-1) }] });
    assert.deepEqual(empty.confirmations, [{ snapshot: 'abc', accepted: false, reason: 'unknown_snapshot' }]);
    await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-3), '40')]) }));
    for (const bad of ['x', {}, 5, [null], ['abc']]) {
      const v = await store(dir).read('workouts', { confirmations: bad });
      assert.equal(v.confirmations.length, 1, JSON.stringify(bad));
      assert.equal(v.confirmations[0].accepted, false);
      assert.ok(['invalid_confirmations', 'unknown_snapshot'].includes(v.confirmations[0].reason));
    }
  } finally { await cleanup(); }
});

// Rule (items 4 and F): WorkoutDay is a calendar day. A value with Z or an offset is ambiguous about which
// day it means, so the row is rejected and counted. Metric timestamps with an offset are instants.
test('dates: a WorkoutDay with an offset is rejected; metric times keep their seconds', () => {
  const t = parseExportTable(workoutsCsv([done('2026-12-10T23:30:00Z', '10'), done('2026-12-10T23:30:00+01:00', '10'), done('2026-12-10 23:30:00', '10')]), { today: TODAY });
  assert.equal(t.issues.invalid_rows, 2);
  assert.deepEqual(t.rows.map((r) => r.date), ['2026-12-10']);
  const m = parseExportTable(metricsCsv([['2026-12-10 06:00:10', 'HRV', '50'], ['2026-12-10 06:00:50', 'HRV', '51'], ['2026-12-10 06:01', 'HRV', '52']]), { today: TODAY });
  assert.deepEqual(m.rows.map((r) => r.time), ['06:00:10', '06:00:50', '06:01']);
});

// Item B: a workout matched by WorkoutId that moved carries every date it was seen on.
test('source ids: a moved workout disputes every date it carries, in either snapshot order', () => {
  const cols = [...W_COLS, 'WorkoutId'];
  const row = (date, id) => `${done(date, '40')},"${id}"`;
  const A = [row(D(-6), 'w-0'), row(D(-4), 'w-1')], B = [row(D(-6), 'w-0'), row(D(-2), 'w-1')];
  const tab = (rows) => parseExportTable(workoutsCsv(rows, cols), { today: TODAY });
  for (const [x, y] of [[A, B], [B, A]]) {
    const v = reconcileExports('workouts', [{ id: 'a', table: tab(x), copies: 1, mtime: 1 }, { id: 'b', table: tab(y), copies: 1, mtime: 2 }], { today: TODAY, dedicatedFolder: true });
    assert.equal(v.disputes.length, 1);
    assert.deepEqual(v.disputes[0].dates, [D(-4), D(-2)]);
    assert.deepEqual(v.coverage.disputed_days, [D(-4), D(-2)]);
    assert.equal(v.coverage.observed.last, D(-2));
  }
  // a third export spanning only D-2 (not D-4) and lacking w-1 is still evidence about that workout
  const C = [row(D(-3), 'w-2'), row(D(-1), 'w-3')];
  const v = reconcileExports('workouts', [{ id: 'a', table: tab(A), copies: 1, mtime: 1 }, { id: 'c', table: tab(C), copies: 1, mtime: 2 }], { today: TODAY, dedicatedFolder: true });
  assert.deepEqual(v.disputes.map((d) => d.dates), []);
  const v3 = reconcileExports('workouts', [{ id: 'b', table: tab(B), copies: 1, mtime: 1 }, { id: 'c', table: tab(C), copies: 1, mtime: 2 }], { today: TODAY, dedicatedFolder: true });
  // (B also spans C's D-3 workout and lacks it: a second, separate presence dispute by the T2 rule)
  assert.equal(v3.disputes.length, 2);
  const w1 = v3.disputes.find((d) => d.dates.includes(D(-2)));
  assert.deepEqual([w1.kind, w1.dates], ['presence', [D(-2)]]);
  assert.deepEqual(v3.disputes.find((d) => d !== w1).dates, [D(-3)]);
  // all three: C has no w-1 although it spans D-2, so it is a third version of the moved workout
  const all = reconcileExports('workouts', [{ id: 'a', table: tab(A), copies: 1, mtime: 1 }, { id: 'b', table: tab(B), copies: 1, mtime: 2 }, { id: 'c', table: tab(C), copies: 1, mtime: 3 }], { today: TODAY, dedicatedFolder: true });
  const moved = all.disputes.find((d) => d.dates.includes(D(-4)));
  assert.deepEqual(moved.dates, [D(-4), D(-2)]);
  assert.equal(moved.versions.length, 3);
  assert.ok(moved.versions.some((x) => x.records.length === 0 && x.snapshots.includes('c')));
});

// Item C: athlete columns are compared per column, id first; a column counts only when filled on every row.
test('identity: id and name columns in one file are one athlete; ids compare first; partial columns do not count', async () => {
  const cols = [...W_COLS, 'AthleteId', 'AthleteName'];
  const row = (date, id, name) => `${done(date, '50')},"${id}","${name}"`;
  const tab = (rows) => parseExportTable(workoutsCsv(rows, cols), { today: TODAY });
  const snap = (id, rows) => ({ id, table: tab(rows), copies: 1, mtime: 1 });
  const one = reconcileExports('workouts', [snap('a', [row(D(-3), '1001', 'Synthetic Runner'), row(D(-2), '1001', 'Synthetic Runner')])], { today: TODAY });
  assert.equal(one.identity.status, 'single');
  // same id, different spelling of the name: the id decides
  const same = reconcileExports('workouts', [snap('a', [row(D(-3), '1001', 'Synthetic Runner')]), snap('b', [row(D(-1), '1001', 'S. Runner')])], { today: TODAY });
  assert.deepEqual([same.identity.status, same.identity.basis], ['single', 'athlete_id']);
  // different ids conflict, even in a dedicated folder
  const diff = reconcileExports('workouts', [snap('a', [row(D(-3), '1001', 'X')]), snap('b', [row(D(-1), '1002', 'X')])], { today: TODAY, dedicatedFolder: true });
  assert.equal(diff.identity.status, 'conflict');
  // two ids in one column of one file
  const multi = reconcileExports('workouts', [snap('a', [row(D(-3), '1001', 'X'), row(D(-2), '1002', 'X')])], { today: TODAY, dedicatedFolder: true });
  assert.deepEqual([multi.identity.status, multi.identity.reason], ['conflict', 'multi_athlete_file']);
  // an id on some rows only is not a reliable id: two such files are not proven to be one athlete
  const part = reconcileExports('workouts', [snap('a', [row(D(-3), '1001', ''), row(D(-2), '', '')]), snap('b', [row(D(-1), '1001', '')])], { today: TODAY });
  assert.equal(part.identity.status, 'ambiguous');
});

// Items 6 and E: ZIP entry names with path tricks are never read.
test('discovery: ZIP entries with absolute, parent, dot, empty or backslash segments are ignored', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const csv = workoutsCsv([done(D(-1), '10')]);
    await put(dir, 'WorkoutExport-a.zip', zip({ '../workouts.csv': csv, '/workouts.csv': csv, 'a/../workouts.csv': csv, './workouts.csv': csv, 'a//workouts.csv': csv, 'a\\workouts.csv': csv, 'a\u0000/workouts.csv': csv }));
    const v = await store(dir).read('workouts');
    assert.equal(v.records.length, 0);
    assert.equal(v.skipped.unrecognized, 1);
  } finally { await cleanup(); }
});

// Item I: a folder that disappears releases that kind's cache.
test('cache: entries are released when the folder disappears', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const sub = join(dir, 'exports');
    await put(sub, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-1), '10')]) }));
    const s = store(sub);
    await s.read('workouts');
    assert.equal(s.stats().files, 1);
    const { rm } = await import('node:fs/promises');
    await rm(sub, { recursive: true, force: true });
    assert.equal((await s.read('workouts')).status, 'unavailable');
    assert.deepEqual([s.stats().files, s.stats().cacheBytes], [0, 0]);
  } finally { await cleanup(); }
});

// ---------- round 4 ----------

test('csv: whitespace-only lines are blank, not invalid rows', () => {
  const t = parseCsvStrict('a,b\n1,2\n   \n \t , \n3,4\n');
  assert.deepEqual(t.rows, [['1', '2'], ['3', '4']]);
  assert.equal(t.invalidRows, 0);
});

test('readBounded: a file that grew or shrank after it was listed is reported as changed, never as complete', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const path = await put(dir, 'f.bin', Buffer.alloc(100, 1));
    assert.equal((await readBounded(path, 100, 1000)).length, 100);
    assert.equal(await readBounded(path, 150, 1000), 'changed', 'shrank (truncated or replaced) since listing');
    assert.equal(await readBounded(path, 50, 1000), 'changed', 'grew since listing');
    assert.equal(await readBounded(path, 100, 99), null, 'over the limit');
  } finally { await cleanup(); }
});

test('schema: invalid HeartRateMax, PowerMax or cadence make the table incomplete without invalid_evidence', () => {
  const cols = [...W_COLS, 'HeartRateMax', 'PowerMax', 'CadenceAverage'];
  const t = parseExportTable(workoutsCsv([`${done(D(-2), '50')},"x","y","z"`], cols), { today: TODAY });
  assert.equal(t.issues.invalid_values, 3);
  assert.equal(t.complete, false);
  assert.equal(t.rows[0].status, 'completed');
  assert.equal(t.rows[0].invalid_evidence, undefined);
});

test('reconcile: dispute and source lists are capped, with full counts', () => {
  const tab = (rows) => parseExportTable(workoutsCsv(rows), { today: TODAY });
  const snaps = Array.from({ length: 12 }, (_, k) => ({ id: `s${String(k).padStart(2, '0')}`, table: tab([done(D(-9), '40'), done(D(-5), String(10 + k)), done(D(-1), '40')]), copies: 1, mtime: k }));
  const v = reconcileExports('workouts', snaps, { today: TODAY, dedicatedFolder: true });
  const same = v.records.find((r) => r.date === D(-9));
  assert.equal(same.sources.length, 8);
  assert.equal(same.source_count, 12);
  const d = v.disputes[0];
  assert.equal(d.versions.length, 12);
  assert.ok(d.versions.every((x) => x.snapshots.length <= 8 && x.snapshot_count === 1));
});

// ---------- round 5 ----------

test('status: files left unread make the result partial even when the read tables hold no rows', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    await put(dir, 'WorkoutExport-old.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-40), '40')]) }), 40);
    for (let i = 0; i < 32; i++) await put(dir, `WorkoutExport-h${i}.zip`, zip({ 'workouts.csv': workoutsCsv([], [...W_COLS, `Extra${i}`]) }), i / 10);
    const v = await merged(dir).read('workouts');
    assert.equal(v.snapshots.length, 32);
    assert.equal(v.skipped.snapshot_limit, 1);
    assert.equal(v.status, 'partial');
    assert.equal(v.action, 'remove_older_exports');
    assert.equal(v.unread_files, 1);
  } finally { await cleanup(); }
});

test('status: a skipped file beside a table without rows is partial, not empty', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    await put(dir, 'WorkoutExport-h.zip', zip({ 'workouts.csv': workoutsCsv([]) }));
    await put(dir, 'WorkoutExport-bad.zip', 'not a zip');
    const v = await store(dir).read('workouts');
    assert.equal(v.skipped.corrupt, 1);
    assert.equal(v.status, 'partial');
  } finally { await cleanup(); }
});

test('changes: files pushed out by a limit are unread, not removed', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    for (let i = 0; i < 33; i++) await put(dir, `WorkoutExport-${i}.zip`, zip({ 'workouts.csv': workoutsCsv([done(D(-1 - i), '40')]) }), 33 - i);
    const s = merged(dir);
    const a = await s.read('workouts');
    assert.deepEqual([a.unread_files, a.changes.unread], [1, 1]);
    await put(dir, 'WorkoutExport-new.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-1), '40'), done(D(-50), '40')]) }), 0);
    const b = await s.read('workouts');
    assert.equal(b.changes.added, 1);
    assert.equal(b.changes.removed, 0, 'every file is still on disk');
    assert.equal(b.changes.unread, 2);
    assert.equal(b.action, 'remove_older_exports');
    assert.equal(b.unread_files, 2);
  } finally { await cleanup(); }
});

// A file locked by a sync or antivirus program (Windows: opened without sharing; POSIX: no read permission).
// Returns a release function. On Windows the lock is held by our own child, released by closing its stdin.
async function lock(path) {
  if (process.platform !== 'win32') { await chmod(path, 0o000); return () => chmod(path, 0o644); }
  const { spawn } = await import('node:child_process');
  const ps = "$f=[IO.File]::Open($env:LOCK_PATH,'Open','Read','None'); 'locked'; [void][Console]::In.ReadLine(); $f.Close()";
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { env: { ...process.env, LOCK_PATH: path }, stdio: ['pipe', 'pipe', 'inherit'] });
  await new Promise((ok, fail) => { child.stdout.on('data', (d) => /locked/.test(d) && ok()); child.on('exit', (c) => fail(new Error(`lock helper exited ${c}`))); });
  return () => new Promise((ok) => { child.removeAllListeners('exit'); child.on('exit', ok); child.stdin.end('\n'); });
}

test('cache: a locked file is reported unreadable, then read on the next call although its timestamps did not change', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const path = await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-2), '40')]) }));
    const s = store(dir);
    const release = await lock(path);
    let a;
    try { a = await s.read('workouts'); } finally { await release(); }
    if (!a.skipped.unreadable) return; // POSIX root ignores permissions: nothing to retry
    assert.equal(a.status, 'partial');
    const b = await s.read('workouts');
    assert.equal(b.records.length, 1);
    assert.equal(b.skipped.unreadable, undefined);
    assert.equal(b.status, 'ok');
  } finally { await cleanup(); }
});
