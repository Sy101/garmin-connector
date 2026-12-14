// Bounded ZIP reader edge cases and reconciliation invariants. Synthetic data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readZip, ZipError } from '../src/zip-read.js';
import * as zr from '../src/zip-read.js';
const crc32 = (b) => zr.crc32(b); // looked up at call time: a missing export fails its test only
import * as zlib from 'node:zlib';
import { parseExportTable, reconcileExports } from '../src/tp-exports.js';
import { TODAY, D, done, plan, workoutsCsv, zip } from './tp-exports-helpers.js';

const code = (fn) => { try { fn(); } catch (e) { assert.ok(e instanceof ZipError, e.message); return e.code; } return 'ok'; };
const eocd = (b) => b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
const cd = (b) => b.readUInt32LE(eocd(b) + 16);

test('zip: stored and deflated entries read; unwanted entries are never inflated', () => {
  const b = Buffer.from(zip({ 'a.csv': 'x,y\n1,2\n', 'b.txt': 'z'.repeat(1000) }, 0));
  assert.deepEqual(readZip(b, { want: (n) => n.endsWith('.csv') }).map((e) => [e.name, e.data.toString()]), [['a.csv', 'x,y\n1,2\n']]);
  const d = Buffer.from(zip({ 'a.csv': 'q'.repeat(5000) }));
  assert.equal(readZip(d)[0].data.length, 5000);
  // an unwanted entry larger than every limit is ignored rather than failing the archive
  assert.equal(readZip(Buffer.from(zip({ 'a.csv': 'ok', 'huge.bin': 'z'.repeat(10_000) })), { want: (n) => n === 'a.csv', maxEntryBytes: 100 }).length, 1);
});

test('zip: encrypted, ZIP64, lying sizes and budget overruns fail with a code', () => {
  const base = () => Buffer.from(zip({ 'a.csv': 'a'.repeat(2000), 'b.csv': 'b'.repeat(2000) }));
  let b = base(); b.writeUInt16LE(b.readUInt16LE(cd(b) + 8) | 1, cd(b) + 8);
  assert.equal(code(() => readZip(b)), 'encrypted');
  b = base(); b.writeUInt16LE(0xffff, eocd(b) + 10);
  assert.equal(code(() => readZip(b)), 'unsupported');
  b = base(); b.writeUInt32LE(1000, cd(b) + 24); // declares less than it expands to
  assert.ok(['corrupt', 'too_large'].includes(code(() => readZip(b))));
  b = base(); b.writeUInt32LE(3000, cd(b) + 24); // declares more than it holds
  assert.equal(code(() => readZip(b)), 'corrupt');
  assert.equal(code(() => readZip(base(), { maxTotalBytes: 3999 })), 'too_large');
  assert.equal(code(() => readZip(base(), { maxTotalBytes: 4000 })), 'ok');
  assert.equal(code(() => readZip(base(), { maxEntries: 1 })), 'too_many_entries');
  assert.equal(code(() => readZip(Buffer.alloc(0))), 'corrupt');
  assert.equal(code(() => readZip(Buffer.from('PK\x05\x06'))), 'corrupt');
});

const snap = (id, rows, mtime) => ({ id, table: parseExportTable(workoutsCsv(rows), { today: TODAY }), copies: 1, mtime });

test('reconcile: the result does not depend on input order or file dates', () => {
  const a = [done(D(-9), '40'), done(D(-7), '50'), plan(D(-5)), done(D(-3), '60')];
  const b = [done(D(-7), '55'), done(D(-5), '45', { planned: '1.5' }), done(D(-3), '60'), done(D(-1), '30')];
  const c = [done(D(-12), '20'), done(D(-9), '40')];
  const strip = (v) => JSON.stringify({ ...v, snapshots: v.snapshots.map(({ modified, ...s }) => s), coverage: { ...v.coverage, newest_file_modified: 0 } });
  const one = reconcileExports('workouts', [snap('a', a, 1), snap('b', b, 2), snap('c', c, 3)], { today: TODAY, dedicatedFolder: true });
  const two = reconcileExports('workouts', [snap('c', c, 9e12), snap('b', b, 5), snap('a', a, 7e12)], { today: TODAY, dedicatedFolder: true });
  assert.equal(strip(one), strip(two));
  // planned (a) vs completed (b) on D-5 has no known chronology: a dispute, as on D-7 (round 2 change)
  assert.deepEqual(one.disputes.map((d) => d.date), [D(-7), D(-5)]);
});

test('reconcile: a different count of identical sessions on one day is disputed, not merged or doubled', () => {
  const swim = done(D(-2), '40', { title: 'Swim' });
  const v = reconcileExports('workouts', [snap('a', [swim, swim, done(D(-1), '10')], 1), snap('b', [swim, done(D(-1), '10')], 2)], { today: TODAY, dedicatedFolder: true });
  assert.equal(v.records.filter((r) => r.date === D(-2)).length, 0);
  assert.equal(v.disputes.length, 1);
  assert.deepEqual(v.disputes[0].versions.map((x) => x.records.length).sort(), [1, 2]);
  assert.deepEqual(v.coverage.disputed_days, [D(-2)]);
});

test('reconcile: invalid or unknown confirmations are refused with a reason', () => {
  const s = [snap('a', [done(D(-3), '40')], 1)];
  const v = reconcileExports('workouts', s, { today: TODAY, confirmations: [
    { snapshot: 'zzz', start: D(-5), end: D(-1) },
    { snapshot: 'a', start: '2026-02-30', end: D(-1) },
    { snapshot: 'a', start: D(-1), end: D(-5) },
    { snapshot: 'a', start: D(-5), end: D(-1) },
    { snapshot: 'a', start: D(-6), end: D(-1) },
  ] });
  assert.deepEqual(v.confirmations.map((c) => c.reason ?? 'ok'), ['unknown_snapshot', 'invalid_dates', 'invalid_dates', 'ok', 'duplicate']);
  assert.deepEqual(v.coverage.reliable, [{ start: D(-5), end: D(-1) }]);
});

test('zip: an end-record signature inside the archive comment is not mistaken for the real one', () => {
  const b = Buffer.from(zip({ 'a.csv': 'x,y\n1,2\n' }));
  const e = eocd(b);
  const fake = Buffer.concat([Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(18, 0xff)]); // 22 bytes, looks like an end record
  const withComment = Buffer.concat([b, fake]);
  withComment.writeUInt16LE(fake.length, e + 20);
  assert.equal(readZip(withComment)[0].data.toString(), 'x,y\n1,2\n');
  // a comment length that does not reach the end of the file is not an end record
  const wrong = Buffer.concat([b, Buffer.from('trailing')]);
  assert.equal(code(() => readZip(wrong)), 'corrupt');
});

test('zip: the local CRC-32 matches the standard check value and zlib where present', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  assert.equal(crc32(Buffer.alloc(0)), 0);
  const b = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 31) & 255));
  if (zlib.crc32) assert.equal(crc32(b), zlib.crc32(b) >>> 0);
});
