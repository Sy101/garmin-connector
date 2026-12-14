// Unit tests for TrainingPeaks export ingestion (src/tp-exports.js). Synthetic data only.
// Expectations come from docs/PLAN-1.0.md ("TrainingPeaks ingestion") and audit cases T1, T2, T4, T6 and S3.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { symlink, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { parseCsvStrict, parseExportTable, createExportStore, EXPORT_LIMITS } from '../src/tp-exports.js';
import { TODAY, NOW, D, W_COLS, w, done, plan, workoutsCsv, metricsCsv, zip, tempDir, put } from './tp-exports-helpers.js';

const store = (dir, opts = {}) => createExportStore({ dir, now: NOW, ...opts });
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
  const inst = parseExportTable(metricsCsv([['HRV', '50', '2026-12-10T23:30:00Z']]), { today: TODAY }).rows[0];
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
    const s = store(dir);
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
    await put(dir, 'WorkoutExport-x.zip', zip({ 'metrics.csv': metricsCsv([['HRV', '50', D(-1)]]) }));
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
    const v = await store(dir).read('workouts');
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
    const v = await store(dir).read('workouts');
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
      const v = await store(dir).read('workouts');
      assert.deepEqual(dates(v.records), [D(-2)]);
      assert.equal(v.disputes.length, 1);
      assert.equal(v.disputes[0].kind, 'values');
      assert.deepEqual(v.disputes[0].versions.map((x) => x.records[0].tss).sort(), [50, 55]);
    } finally { await cleanup(); }
  }
});

test('reconcile: a planned workout later completed, or a comment added, is an additive revision', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv([plan(D(-2)), done(D(-5), '30')]) }), 4);
    await put(dir, 'WorkoutExport-b.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-2), '75', { planned: '1.5' }), done(D(-5), '30', { coach: 'Nice' })]) }), 0);
    const v = await store(dir).read('workouts');
    assert.equal(v.disputes.length, 0);
    const r = Object.fromEntries(v.records.map((x) => [x.date, x]));
    assert.equal(r[D(-2)].status, 'completed');
    assert.equal(r[D(-2)].tss, 75);
    assert.equal(r[D(-5)].coach_comments, 'Nice');
    assert.ok(r[D(-2)].revision && r[D(-5)].revision);
  } finally { await cleanup(); }
});

test('reconcile: an old export taken before a session was done is not evidence it never happened', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    // old export: completed up to D-10, plus a planned session on D-3 with another title
    await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-10), '40'), plan(D(-3), { title: 'Tempo' })]) }), 9);
    await put(dir, 'WorkoutExport-b.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-10), '40'), done(D(-3), '65', { title: 'Tempo run', type: 'Run' })]) }), 0);
    const v = await store(dir).read('workouts');
    assert.ok(v.records.some((r) => r.date === D(-3) && r.status === 'completed' && r.tss === 65));
    assert.ok(!v.coverage.disputed_days.includes(D(-3)), 'only the plan changed');
    assert.ok(v.disputes.every((d) => !d.affects_completed));
  } finally { await cleanup(); }
});

test('coverage confirmation: resolves a removal only for that exact content, and is invalidated on replacement', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-6), '50'), done(D(-4), '40'), done(D(-2), '30')]) }), 5);
    await put(dir, 'WorkoutExport-b.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-6), '50'), done(D(-2), '30')]) }), 0);
    const s = store(dir);
    const v1 = await s.read('workouts');
    assert.deepEqual(v1.disputes.map((d) => d.date), [D(-4)]);
    const b = v1.snapshots.find((x) => x.rows === 2).id;
    const v2 = await s.read('workouts', { confirmations: [{ snapshot: b, start: D(-7), end: D(-1) }] });
    assert.equal(v2.disputes.length, 0);
    assert.deepEqual(dates(v2.records), [D(-6), D(-2)]);
    assert.deepEqual(v2.coverage.reliable, [{ start: D(-7), end: D(-1) }]);
    assert.ok(v2.confirmations[0].accepted);
    // a confirmation that contradicts the content is refused
    const v3 = await s.read('workouts', { confirmations: [{ snapshot: b, start: D(-5), end: D(-1) }] });
    assert.equal(v3.confirmations[0].accepted, false);
    assert.equal(v3.disputes.length, 1);
    // replacing the file changes its content id: the old confirmation no longer applies
    await put(dir, 'WorkoutExport-b.zip', zip({ 'workouts.csv': workoutsCsv([done(D(-6), '50'), done(D(-2), '31')]) }), 0);
    const v4 = await s.read('workouts', { confirmations: [{ snapshot: b, start: D(-7), end: D(-1) }] });
    assert.equal(v4.confirmations[0].accepted, false);
    assert.deepEqual(v4.coverage.reliable, []);
  } finally { await cleanup(); }
});

// ---------- athlete identity ----------

test('identity: overlapping exports with no workout in common stop merging; a single file is still readable', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const a = [], b = [];
    for (let n = 20; n >= 1; n -= 2) a.push(done(D(-n), '50', { hr: '140' })), b.push(done(D(-n), '80', { hr: '150', title: 'Bike ride' }));
    await put(dir, 'WorkoutExport-a.zip', zip({ 'workouts.csv': workoutsCsv(a) }), 1);
    await put(dir, 'WorkoutExport-b.zip', zip({ 'workouts.csv': workoutsCsv(b) }), 0);
    const v = await store(dir).read('workouts');
    assert.equal(v.status, 'conflict');
    assert.equal(v.identity.status, 'ambiguous');
    assert.equal(v.action, 'isolate_folder');
    assert.equal(v.records.length, 0, 'no merged totals across possible athletes');
    assert.equal(v.snapshots.length, 2);
    const one = await store(dir).readSnapshot('workouts', v.snapshots[0].id);
    assert.equal(one.records.length, 10);
    // a dedicated single-athlete folder chosen by the user may combine them, with the differences flagged
    const ded = await store(dir, { dedicatedFolder: true }).read('workouts');
    assert.notEqual(ded.status, 'conflict');
    assert.ok(ded.warnings.includes('disjoint_overlap'));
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
    const v = await store(dir).read('workouts');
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
    const v = await store(dir).read('workouts');
    assert.deepEqual(v.coverage.gaps, [{ start: D(-2), end: D(-2) }]);
    assert.equal(v.records.filter((r) => r.date === D(-3)).reduce((a, r) => a + r.tss, 0), 84, 'the duplicate copy is not counted twice');
  } finally { await cleanup(); }
});

test('metrics: sparse types are covered independently and a changed value is disputed', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    await put(dir, 'MetricsExport-a.zip', zip({ 'metrics.csv': metricsCsv([['HRV', '60', `${D(-10)} 00:00:00`], ['HRV', '61', `${D(-9)} 00:00:00`], ['HRV', '62', `${D(-8)} 00:00:00`]]) }), 3);
    await put(dir, 'MetricsExport-b.zip', zip({ 'metrics.csv': metricsCsv([['Weight', '70', `${D(-12)} 00:00:00`], ['Weight', '71', `${D(-2)} 00:00:00`], ['HRV', '60', `${D(-10)} 00:00:00`], ['HRV', '65', `${D(-9)} 00:00:00`]]) }), 0);
    const v = await store(dir).read('metrics');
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
    const s = store(dir, { limits: { maxCacheBytes: 20_000 } });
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
    const s = store(dir);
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
    assert.deepEqual(unchanged.changes, { added: 0, edited: 0, removed: 0, coverage_advanced: false });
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
