// Minimal, bounded ZIP reader: lists the central directory and inflates only the entries asked for,
// never more than a byte budget. Used for TrainingPeaks exports; small enough to reuse for FIT archives.
import * as zlib from 'node:zlib';

export class ZipError extends Error {
  constructor(code) {
    super(`zip: ${code}`);
    this.code = code; // corrupt | unsupported | encrypted | too_large | too_many_entries
  }
}

// Returns [{ name, data }] for the entries `want(name)` accepts, in archive order.
// Limits: maxEntries (all entries, wanted or not), maxEntryBytes (one entry expanded), maxTotalBytes (all wanted entries expanded).
export function readZip(buf, { want = () => true, maxEntries = 64, maxEntryBytes = 32 * 2 ** 20, maxTotalBytes = 64 * 2 ** 20 } = {}) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  const u16 = (o) => (o + 2 <= b.length ? b.readUInt16LE(o) : fail('corrupt'));
  const u32 = (o) => (o + 4 <= b.length ? b.readUInt32LE(o) : fail('corrupt'));
  let eocd = -1;
  for (let o = b.length - 22; o >= Math.max(0, b.length - 22 - 0xffff); o--) if (b.readUInt32LE(o) === 0x06054b50 && o + 22 + b.readUInt16LE(o + 20) === b.length) { eocd = o; break; } // its comment must end the file
  if (eocd < 0) fail('corrupt');
  const count = u16(eocd + 10), cdOffset = u32(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) fail('unsupported'); // ZIP64
  if (count > maxEntries) fail('too_many_entries');
  const out = [];
  let total = 0;
  for (let i = 0, o = cdOffset; i < count; i++) {
    if (u32(o) !== 0x02014b50) fail('corrupt');
    const flags = u16(o + 8), method = u16(o + 10), crc = u32(o + 16), csize = u32(o + 20), size = u32(o + 24);
    const nameLen = u16(o + 28), next = o + 46 + nameLen + u16(o + 30) + u16(o + 32), local = u32(o + 42);
    if (next > b.length) fail('corrupt');
    const name = b.subarray(o + 46, o + 46 + nameLen).toString(flags & 0x800 ? 'utf8' : 'latin1');
    o = next;
    if (name.endsWith('/') || !want(name)) continue;
    if (flags & 1) fail('encrypted');
    if (size > maxEntryBytes || total + size > maxTotalBytes) fail('too_large');
    if (u32(local) !== 0x04034b50) fail('corrupt');
    const start = local + 30 + u16(local + 26) + u16(local + 28);
    if (start + csize > b.length) fail('corrupt');
    const raw = b.subarray(start, start + csize);
    let data;
    if (method === 0) data = raw;
    else if (method === 8) {
      try {
        data = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, size) });
      } catch (e) {
        fail(e.code === 'ERR_BUFFER_TOO_LARGE' ? 'too_large' : 'corrupt');
      }
    } else fail('unsupported');
    if (data.length !== size || checksum(data) !== crc) fail('corrupt'); // a lying header or damaged data
    total += size;
    out.push({ name, data });
  }
  return out;
}

// CRC-32 (IEEE). zlib.crc32 exists from Node 20.15 / 22.2; older runtimes use this table version.
const TABLE = Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
const checksum = zlib.crc32 ? (b) => zlib.crc32(b) >>> 0 : crc32;

function fail(code) {
  throw new ZipError(code);
}
