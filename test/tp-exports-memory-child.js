// Child process for tp-exports-memory.test.js: builds one hostile-but-in-limits export, reads it with default
// limits, prints a JSON summary. Run with a small --max-old-space-size so a regression crashes this child only.
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createExportStore, EXPORT_LIMITS } from '../src/tp-exports.js';
import { NOW, zip } from './tp-exports-helpers.js';

const MiB = 2 ** 20;
const W_HEAD = '"Title","WorkoutType","WorkoutDay","TimeTotalInHours","TSS"\n';
const W_ROW = '"Ride","Bike","2026-12-10","1","50"\n';
const M_HEAD = '"Timestamp","Type","Value"\n';
const M_ROW = '"2026-12-10 00:00:00","HRV","50"\n';
const pad = (head, s, total) => head + s.repeat(Math.floor((total - head.length) / s.length)); // at most `total` chars
const rows = (head, n, row) => head + row.repeat(n);

const cases = {
  newlines: () => ['workouts.csv', W_HEAD + W_ROW + '\n'.repeat(8 * MiB)],
  crlf: () => ['workouts.csv', W_HEAD + W_ROW + '\r\n'.repeat(4 * MiB)],
  separators: () => ['workouts.csv', W_HEAD + W_ROW + ',,,\n'.repeat(2 * MiB)],
  wide_separator_line: () => ['workouts.csv', W_HEAD + W_ROW + ','.repeat(8 * MiB)],
  long_line: () => ['workouts.csv', W_HEAD + W_ROW + 'x'.repeat(8 * MiB)],
  long_quoted_field: () => ['workouts.csv', W_HEAD + W_ROW + '"' + 'ab""'.repeat(2 * MiB) + '","Bike","2026-12-11","1","40"\n'],
  zip_padded_to_entry_limit: () => ['WorkoutExport-pad.zip', zip({ 'workouts.csv': pad(W_HEAD + W_ROW, '\n', EXPORT_LIMITS.maxEntryBytes) })],
  loose_padded_to_entry_limit: () => ['workouts.csv', pad(W_HEAD + W_ROW, '\n', EXPORT_LIMITS.maxEntryBytes)],
  rows_at_limit: () => ['workouts.csv', rows(W_HEAD, EXPORT_LIMITS.maxRows, W_ROW)],
  rows_over_limit: () => ['workouts.csv', rows(W_HEAD, EXPORT_LIMITS.maxRows + 1, W_ROW)],
  metrics_newlines: () => ['metrics.csv', M_HEAD + M_ROW + '\n'.repeat(8 * MiB)],
  metrics_rows_over_limit: () => ['MetricsExport-x.zip', zip({ 'metrics.csv': rows(M_HEAD, EXPORT_LIMITS.maxRows + 1, M_ROW) })],
};

const name = process.argv[2];
const dir = await mkdtemp(join(tmpdir(), 'tp-mem-'));
try {
  const [file, content] = cases[name]();
  await writeFile(join(dir, file), content);
  const kind = /metrics/i.test(file) ? 'metrics' : 'workouts';
  const t0 = performance.now();
  const v = await createExportStore({ dir, now: NOW }).read(kind);
  const ms = performance.now() - t0;
  console.log(JSON.stringify({
    status: v.status, records: v.records.length, skipped: v.skipped, invalid_rows: v.snapshots[0]?.invalid_rows ?? null,
    ms: Math.round(ms), max_rss_mb: Math.round(process.resourceUsage().maxRSS / 1024), max_rows: EXPORT_LIMITS.maxRows,
  }));
} finally {
  await rm(dir, { recursive: true, force: true });
}
