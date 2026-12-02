// Builds the zips an Actions artifact download would return, for the tests of the CLI's bounded reader and of the
// control commands: one stored or deflated file, written the way a streaming zipper does (sizes in the directory).

import { crc32, deflateRawSync } from 'node:zlib';

function le(n: number, bytes: number): Buffer {
  const b = Buffer.alloc(bytes);
  if (bytes === 2) b.writeUInt16LE(n);
  else b.writeUInt32LE(n >>> 0);
  return b;
}

export function zipOf(name: string, content: string | Buffer, method: 0 | 8 = 8, edit: { crc?: number; flags?: number } = {}): Uint8Array {
  const raw = Buffer.from(content);
  const data = method === 8 ? deflateRawSync(raw) : raw;
  const nameBytes = Buffer.from(name);
  const crc = edit.crc ?? crc32(raw);
  const flags = edit.flags ?? 0;
  const local = Buffer.concat([le(0x04034b50, 4), le(20, 2), le(flags, 2), le(method, 2), le(0, 2), le(0, 2), le(crc, 4), le(data.length, 4), le(raw.length, 4), le(nameBytes.length, 2), le(0, 2), nameBytes, data]);
  const dir = Buffer.concat([le(0x02014b50, 4), le(20, 2), le(20, 2), le(flags, 2), le(method, 2), le(0, 2), le(0, 2), le(crc, 4), le(data.length, 4), le(raw.length, 4), le(nameBytes.length, 2), le(0, 2), le(0, 2), le(0, 2), le(0, 2), le(0, 4), le(0, 4), nameBytes]);
  const end = Buffer.concat([le(0x06054b50, 4), le(0, 2), le(0, 2), le(1, 2), le(1, 2), le(dir.length, 4), le(local.length, 4), le(0, 2)]);
  return new Uint8Array(Buffer.concat([local, dir, end]));
}
