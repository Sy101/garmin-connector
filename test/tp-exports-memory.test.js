// S3: memory and time stay bounded for any input within the byte limits. Each case runs in its own child
// process with a 256 MiB heap cap, so a regression fails that child (non-zero exit) instead of the runner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CHILD = fileURLToPath(new URL('./tp-exports-memory-child.js', import.meta.url));
const HEAP_MB = 256;

function run(name) {
  const r = spawnSync(process.execPath, [`--max-old-space-size=${HEAP_MB}`, CHILD, name], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(r.status, 0, `${name}: child exited ${r.status ?? r.signal}\n${(r.stderr || '').slice(-600)}`);
  const out = JSON.parse(r.stdout.trim().split('\n').at(-1));
  console.log(`# ${name}: ${JSON.stringify(out)}`); // measured figures for the report
  assert.ok(out.ms < 20_000, `${name}: ${out.ms} ms`);
  return out;
}

// The one valid row is read; the padding is neither stored nor fatal.
for (const name of ['newlines', 'crlf', 'separators', 'wide_separator_line', 'zip_padded_to_entry_limit', 'loose_padded_to_entry_limit', 'metrics_newlines']) {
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
