// A minimal, bounded reader for the one kind of zip the CLI downloads: an Actions artifact holding a single small file.
// Zero dependencies (node:zlib only). It reads the central directory, never trusts a local header's sizes, refuses
// zip64, encryption, more than one entry, an entry whose name is not the one asked for, and anything larger than the
// limit, and it checks the CRC. It is not a general unzip: it exists so the CLI never extracts to disk.

import { crc32, inflateRawSync } from 'node:zlib';

const u16 = (b: Uint8Array, at: number) => (b[at] ?? 0) | ((b[at + 1] ?? 0) << 8);
const u32 = (b: Uint8Array, at: number) => (u16(b, at) | (u16(b, at + 2) << 16)) >>> 0;

const bad = (why: string): never => {
  throw new Error(`the downloaded artifact is not the expected zip: ${why}`);
};

// The bytes of the single file `name` in the zip, at most `max` bytes uncompressed.
export function readZipFile(zip: Uint8Array, name: string, max: number): Buffer {
  if (zip.length < 22) return bad('too short');
  // The end-of-central-directory record is in the last 22 bytes plus a comment of up to 65535.
  let eocd = -1;
  for (let at = zip.length - 22; at >= Math.max(0, zip.length - 22 - 0xffff); at--) {
    if (u32(zip, at) === 0x06054b50 && at + 22 + u16(zip, at + 20) === zip.length) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) return bad('no end of central directory');
  const entries = u16(zip, eocd + 10);
  const dirSize = u32(zip, eocd + 12);
  const dirAt = u32(zip, eocd + 16);
  if (entries === 0xffff || dirSize === 0xffffffff || dirAt === 0xffffffff) return bad('zip64 is not supported');
  if (u16(zip, eocd + 4) !== 0 || u16(zip, eocd + 6) !== 0 || u16(zip, eocd + 8) !== entries) return bad('a multi-disk archive');
  if (entries !== 1) return bad(`${entries} entries, expected exactly one`);
  if (dirAt + 46 > zip.length || dirAt + dirSize > eocd || u32(zip, dirAt) !== 0x02014b50) return bad('a damaged central directory');
  const flags = u16(zip, dirAt + 8);
  const method = u16(zip, dirAt + 10);
  const crc = u32(zip, dirAt + 16);
  const compressed = u32(zip, dirAt + 20);
  const size = u32(zip, dirAt + 24);
  const nameLength = u16(zip, dirAt + 28);
  const local = u32(zip, dirAt + 42);
  if (dirAt + 46 + nameLength > eocd) return bad('a damaged entry name');
  const entry = Buffer.from(zip.subarray(dirAt + 46, dirAt + 46 + nameLength)).toString('utf8');
  if (entry !== name) return bad(`the entry is ${JSON.stringify(entry.slice(0, 80))}, expected ${JSON.stringify(name)}`);
  if (flags & 1) return bad('an encrypted entry');
  if (size > max || compressed > max) return bad(`the entry is larger than ${max} bytes`);
  if (local + 30 > zip.length || u32(zip, local) !== 0x04034b50) return bad('a damaged local header');
  // The local header must say the same as the directory: its name, and its sizes (zeros when a data descriptor follows
  // the data, and then the descriptor must say what the directory says).
  const localName = u16(zip, local + 26);
  const start = local + 30 + localName + u16(zip, local + 28);
  if (local + 30 + localName > zip.length || Buffer.from(zip.subarray(local + 30, local + 30 + localName)).toString('utf8') !== entry) return bad('the local header names another file than the directory');
  if (start + compressed > dirAt) return bad('an entry that runs past its place');
  if (flags & 8) {
    // A data descriptor: optional signature, then crc, compressed and uncompressed sizes.
    let at = start + compressed;
    if (u32(zip, at) === 0x08074b50) at += 4;
    if (at + 12 > dirAt || u32(zip, at) !== crc || u32(zip, at + 4) !== compressed || u32(zip, at + 8) !== size) return bad('the data descriptor disagrees with the directory');
  } else if (u32(zip, local + 14) !== crc || u32(zip, local + 18) !== compressed || u32(zip, local + 22) !== size) {
    return bad('the local header disagrees with the directory about the entry\'s size');
  }
  const data = zip.subarray(start, start + compressed);
  let out: Buffer;
  if (method === 0) {
    if (compressed !== size) return bad('a stored entry whose sizes differ');
    out = Buffer.from(data);
  } else if (method === 8) {
    try {
      out = inflateRawSync(data, { maxOutputLength: max });
    } catch {
      return bad('a damaged or oversized deflate stream');
    }
  } else return bad(`compression method ${method} is not supported`);
  if (out.length !== size) return bad('the entry is not the size the directory says');
  if (crc32(out) !== crc) return bad('the entry fails its checksum');
  return out;
}
