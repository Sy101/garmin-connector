// Child process for tp-exports-memory.test.js: builds one hostile-but-in-limits folder, reads it with default
// limits, prints a JSON summary. Run with a small --max-old-space-size so a regression crashes this child only.
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createExportStore, parseExportTable, EXPORT_LIMITS } from '../src/tp-exports.js';
import { NOW, TODAY, D, zip } from './tp-exports-helpers.js';

const MiB = 2 ** 20;
const W_HEAD = '"Title","WorkoutType","WorkoutDay","TimeTotalInHours","TSS"\n';
const W_ROW = '"Ride","Bike","2026-12-10","1","50"\n';
const M_HEAD = '"Timestamp","Type","Value"\n';
const M_ROW = '"2026-12-10 00:00:00","HRV","50"\n';
const pad = (head, s, total) => head + s.repeat(Math.floor((total - head.length) / s.length)); // at most `total` chars
const rows = (head, n, row) => head + row.repeat(n);
const fill = (head, row, total) => head + row.repeat(Math.floor((total - head.length) / row.length));

// Wide tables: the schema columns plus unused two-character columns, up to `total` bytes.
const wide = (kind, width) => {
  const base = kind === 'workouts' ? ['Title', 'WorkoutType', 'WorkoutDay', 'TimeTotalInHours', 'TSS'] : ['Timestamp', 'Type', 'Value'];
  const vals = kind === 'workouts' ? ['Ride', 'Bike', '2026-12-10', '1', '50'] : ['2026-12-10 00:00:00', 'HRV', '50'];
  const extra = width - base.length;
  const head = [...base, ...Array.from({ length: extra }, (_, i) => `X${i}`)].join(',') + '\n';
  return fill(head, [...vals, ...Array(extra).fill('zz')].join(',') + '\n', EXPORT_LIMITS.maxEntryBytes);
};
// Every Workout Summary column the schema reads, filled.
const FULL_COLS = ['Title', 'WorkoutType', 'WorkoutDescription', 'PlannedDuration', 'PlannedDistanceInMeters', 'WorkoutDay', 'CoachComments',
  'DistanceInMeters', 'PowerAverage', 'PowerMax', 'Energy', 'CadenceAverage', 'CadenceMax', 'HeartRateAverage', 'HeartRateMax', 'IF', 'TSS',
  ...Array.from({ length: 10 }, (_, i) => `HRZone${i + 1}Minutes`), ...Array.from({ length: 10 }, (_, i) => `PWRZone${i + 1}Minutes`),
  'Rpe', 'Feeling', 'AthleteComments', 'TimeTotalInHours', 'WorkoutId', 'AthleteId'];
const fullRow = (i) => FULL_COLS.map((c) => (c === 'WorkoutDay' ? '2026-12-10' : c === 'WorkoutId' ? `w${i}` : c === 'AthleteId' ? 'a1' : /Title|Type|Desc|Comments/.test(c) ? 'ab' : '1')).join(',') + '\n';
const fullHead = FULL_COLS.join(',') + '\n';
const cellsPerFullRow = () => parseExportTable(fullHead + fullRow(0), { today: TODAY }).cells;
const fullRows = (n) => { let s = fullHead; for (let i = 0; i < n; i++) s += fullRow(i); return s; };
const fullToSize = () => { let s = fullHead, i = 0; for (;;) { const r = fullRow(i++); if (s.length + r.length > EXPORT_LIMITS.maxEntryBytes) return s; s += r; } };

// Many snapshots of one athlete: `archives` ZIPs of `perArchive` CSVs, each spanning a year with its own sparse rows.
const ID_HEAD = '"Title","WorkoutType","WorkoutDay","TimeTotalInHours","TSS","AthleteId"\n';
const sparse = (k) => { let s = ID_HEAD; for (let d = 1 + (k % 6); d <= 360; d += 6) s += `"S${k}","Bike","${D(-d)}","1","${40 + (k % 9)}","a1"\n`; return s; };
const fanOut = (archives, perArchive) => Array.from({ length: archives }, (_, a) => [`WorkoutExport-${a}.zip`,
  zip(Object.fromEntries(Array.from({ length: perArchive }, (_, j) => [perArchive === 1 ? 'workouts.csv' : `d${j}/workouts.csv`, sparse(a * perArchive + j)])))]);
// Overlapping yearly archives, one CSV each, every one slightly different (so many disputes).
const yearly = (k) => { let s = ID_HEAD; for (let d = 7 * k + 1; d <= 7 * k + 365; d++) s += `"Ride","Bike","${D(-d)}","1","${50 + ((d + k) % 3)}","a1"\n`; return s; };
const growth = (n) => Array.from({ length: n }, (_, k) => [`WorkoutExport-${k}.zip`, zip({ 'workouts.csv': yearly(k) })]);

const one = (file, content) => ({ files: [[file, content]] });
// The exact number of data rows written: header and final newline excluded.
const counted = (file, text, pack = (t) => t) => ({ files: [[file, pack(text)]], written: text.split('\n').length - 2 });
const cases = {
  newlines: () => one('workouts.csv', W_HEAD + W_ROW + '\n'.repeat(8 * MiB)),
  crlf: () => one('workouts.csv', W_HEAD + W_ROW + '\r\n'.repeat(4 * MiB)),
  separators: () => one('workouts.csv', W_HEAD + W_ROW + ',,,\n'.repeat(2 * MiB)),
  whitespace_lines: () => one('workouts.csv', W_HEAD + W_ROW + '  \t \n'.repeat(1 * MiB)),
  wide_separator_line: () => one('workouts.csv', W_HEAD + W_ROW + ','.repeat(8 * MiB)),
  long_line: () => one('workouts.csv', W_HEAD + W_ROW + 'x'.repeat(8 * MiB)),
  long_quoted_field: () => one('workouts.csv', W_HEAD + W_ROW + '"' + 'ab""'.repeat(2 * MiB) + '","Bike","2026-12-11","1","40"\n'),
  zip_padded_to_entry_limit: () => one('WorkoutExport-pad.zip', zip({ 'workouts.csv': pad(W_HEAD + W_ROW, '\n', EXPORT_LIMITS.maxEntryBytes) })),
  loose_padded_to_entry_limit: () => one('workouts.csv', pad(W_HEAD + W_ROW, '\n', EXPORT_LIMITS.maxEntryBytes)),
  rows_at_limit: () => one('workouts.csv', rows(W_HEAD, EXPORT_LIMITS.maxRows, W_ROW)),
  rows_over_limit: () => one('workouts.csv', rows(W_HEAD, EXPORT_LIMITS.maxRows + 1, W_ROW)),
  metrics_newlines: () => one('metrics.csv', M_HEAD + M_ROW + '\n'.repeat(8 * MiB)),
  metrics_rows_over_limit: () => one('MetricsExport-x.zip', zip({ 'metrics.csv': rows(M_HEAD, EXPORT_LIMITS.maxRows + 1, M_ROW) })),
  // round 4: wide rows (unused cells must not be stored)
  wide64_loose: () => counted('workouts.csv', wide('workouts', 64)),
  wide512_loose: () => counted('workouts.csv', wide('workouts', 512)),
  wide64_zip: () => counted('WorkoutExport-w.zip', wide('workouts', 64), (t) => zip({ 'workouts.csv': t })),
  wide512_zip: () => counted('WorkoutExport-w.zip', wide('workouts', 512), (t) => zip({ 'workouts.csv': t })),
  metrics_wide64: () => counted('MetricsExport-w.zip', wide('metrics', 64), (t) => zip({ 'metrics.csv': t })),
  metrics_wide512: () => counted('metrics.csv', wide('metrics', 512)),
  full_schema_to_size: () => one('WorkoutExport-f.zip', zip({ 'workouts.csv': fullToSize() })),
  full_cells_at_limit: () => one('workouts.csv', fullRows(Math.floor(EXPORT_LIMITS.maxCells / cellsPerFullRow()))),
  full_cells_over_limit: () => one('workouts.csv', fullRows(Math.floor(EXPORT_LIMITS.maxCells / cellsPerFullRow()) + 1)),
  // round 4: many snapshots
  snapshots_16x64: () => ({ files: fanOut(16, 64) }),
  snapshots_32x64: () => ({ files: fanOut(32, 64) }),
  snapshots_at_cap: () => ({ files: fanOut(EXPORT_LIMITS.maxSnapshots, 1) }),
  snapshots_over_cap: () => ({ files: [...fanOut(EXPORT_LIMITS.maxSnapshots, 1), ['WorkoutExport-extra.zip', zip({ 'a/workouts.csv': sparse(9001), 'workouts.csv': sparse(9002) })]] }),
  growth_8: () => ({ files: growth(8) }),
  growth_16: () => ({ files: growth(16) }),
  growth_32: () => ({ files: growth(32) }),
};

const name = process.argv[2];
const dir = await mkdtemp(join(tmpdir(), 'tp-mem-'));
try {
  const { files, written } = cases[name]();
  for (const [file, content] of files) {
    await mkdir(dirname(join(dir, file)), { recursive: true });
    await writeFile(join(dir, file), content);
  }
  const kind = files.some(([f]) => /metrics/i.test(f)) ? 'metrics' : 'workouts';
  globalThis.gc?.();
  const heap0 = process.memoryUsage().heapUsed;
  const store = createExportStore({ dir, now: NOW });
  const t0 = performance.now();
  const v = await store.read(kind);
  const ms = performance.now() - t0;
  globalThis.gc?.();
  const retained = process.memoryUsage().heapUsed - heap0; // store and view kept alive below
  const most = (list, f) => list.reduce((m, x) => Math.max(m, f(x)), 0); // no spread: lists may hold 250k items
  console.log(JSON.stringify({
    status: v.status, records: v.records.length, disputes: v.disputes.length, snapshots: v.snapshots.length, skipped: v.skipped,
    limits_hit: v.limits_hit, invalid_rows: v.snapshots[0]?.invalid_rows ?? null, max_ids_per_version: most(v.disputes, (d) => most(d.versions, (x) => x.snapshots.length)),
    max_sources: most(v.records, (r) => r.sources.length), ms: Math.round(ms),
    max_rss_mb: Math.round(process.resourceUsage().maxRSS / 1024), retained_mb: Math.round(retained / MiB),
    cache_mb: Math.round(store.stats().cacheBytes / MiB), max_rows: EXPORT_LIMITS.maxRows, written: written ?? null,
  }));
} finally {
  await rm(dir, { recursive: true, force: true });
}
