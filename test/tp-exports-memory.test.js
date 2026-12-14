// S3: memory and time stay bounded for any input within the byte limits. Each case runs in its own child
// process with a 256 MiB heap cap, so a regression fails that child (non-zero exit) instead of the runner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CHILD = fileURLToPath(new URL('./tp-exports-memory-child.js', import.meta.url));
const HEAP_MB = 256;

function run(name) {
  const r = spawnSync(process.execPath, [`--max-old-space-size=${HEAP_MB}`, '--expose-gc', CHILD, name], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(r.status, 0, `${name}: child exited ${r.status ?? r.signal}\n${(r.stderr || '').slice(-600)}`);
  const out = JSON.parse(r.stdout.trim().split('\n').at(-1));
  console.log(`# ${name}: ${JSON.stringify(out)}`); // measured figures for the report
  assert.ok(out.ms < 20_000, `${name}: ${out.ms} ms`);
  return out;
}

// The one valid row is read; the padding is neither stored nor fatal.
for (const name of ['newlines', 'crlf', 'separators', 'whitespace_lines', 'wide_separator_line', 'zip_padded_to_entry_limit', 'loose_padded_to_entry_limit', 'metrics_newlines']) {
  test(`memory: blank or separator-only padding (${name}) is bounded and ignored`, () => {
    const out = run(name);
    assert.equal(out.records, 1);
    assert.equal(out.invalid_rows, 0);
  });
}

// One huge line is one invalid row: counted, not stored, and the rest of the file still reads.
for (const name of ['long_line', 'long_quoted_field']) {
  test(`memory: one enormous line (${name}) is a counted invalid row`, () => {
    const out = run(name);
    assert.equal(out.records, 1);
    assert.equal(out.invalid_rows, 1);
    assert.equal(out.status, 'partial');
  });
}

test('memory: exactly maxRows tiny rows are read; one more is a counted skip', () => {
  const at = run('rows_at_limit');
  assert.equal(at.records, at.max_rows);
  const over = run('rows_over_limit');
  assert.equal(over.records, 0);
  assert.equal(over.skipped.too_many_rows, 1);
  const m = run('metrics_rows_over_limit');
  assert.equal(m.records, 0);
  assert.equal(m.skipped.too_many_rows, 1);
});

// ---------- round 4 ----------

// Wide rows: unused columns are never stored, so a 32 MiB table of 64 or 512 columns reads within the heap cap.
for (const name of ['wide64_loose', 'wide512_loose', 'wide64_zip', 'wide512_zip', 'metrics_wide64', 'metrics_wide512']) {
  test(`memory: wide rows (${name}) are read without storing unused cells`, () => {
    const out = run(name);
    assert.equal(out.skipped.too_many_rows ?? out.skipped.too_many_cells ?? 0, 0);
    assert.ok(out.written > 10_000, `${out.written} rows written`);
    assert.equal(out.records, out.written, 'every row of the file is read');
  });
}

test('memory: every schema column filled is bounded by maxCells, at the limit and one row past it', () => {
  const full = run('full_schema_to_size');
  assert.ok(full.records > 0 || full.skipped.too_many_cells === 1, JSON.stringify(full));
  const at = run('full_cells_at_limit');
  assert.ok(at.records > 0);
  assert.equal(at.skipped.too_many_cells ?? 0, 0);
  const over = run('full_cells_over_limit');
  assert.equal(over.records, 0);
  assert.equal(over.skipped.too_many_cells, 1);
});

// Snapshots: a capped number per read, the rest reported; dispute and source lists stay short.
test('memory: 16 and 32 archives of 64 CSVs are capped at maxSnapshots and reported', () => {
  for (const name of ['snapshots_16x64', 'snapshots_32x64']) {
    const out = run(name);
    assert.ok(out.snapshots <= 64, `${name}: ${out.snapshots}`);
    assert.ok(out.skipped.snapshot_limit >= 1, name);
    assert.ok(out.limits_hit.includes('snapshots'), name);
    assert.equal(out.status, 'partial', name);
    assert.ok(out.max_ids_per_version <= 8 && out.max_sources <= 8, `${name}: lists ${out.max_ids_per_version}/${out.max_sources}`);
    assert.ok(out.ms < 10_000, `${name}: ${out.ms} ms`);
  }
});

test('memory: exactly maxSnapshots are read; one more is a counted skip', () => {
  const at = run('snapshots_at_cap');
  assert.equal(at.skipped.snapshot_limit ?? 0, 0);
  assert.ok(!at.limits_hit.includes('snapshots'));
  const over = run('snapshots_over_cap');
  assert.equal(over.snapshots, at.snapshots);
  assert.ok(over.skipped.snapshot_limit >= 1);
  assert.ok(over.limits_hit.includes('snapshots'));
});

test('memory: retained memory grows about linearly from 8 to 16 to 32 overlapping archives, and the view is costed', () => {
  const [a, b, c] = ['growth_8', 'growth_16', 'growth_32'].map(run);
  assert.ok(a.disputes > 100, 'the archives differ, so reconciliation does real work');
  // quadratic growth would give about 4x per doubling; allow 2.6x (linear plus noise)
  assert.ok(b.retained_mb <= Math.max(4, a.retained_mb * 2.6), `8->16: ${a.retained_mb} -> ${b.retained_mb} MB`);
  assert.ok(c.retained_mb <= Math.max(8, b.retained_mb * 2.6), `16->32: ${b.retained_mb} -> ${c.retained_mb} MB`);
  // the cache's own figure must not undercount what it retains by more than 2x
  assert.ok(c.cache_mb * 2 >= c.retained_mb, `cache says ${c.cache_mb} MB, retained ${c.retained_mb} MB`);
});
