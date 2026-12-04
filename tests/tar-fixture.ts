// A raw ustar writer for building archives the extractor must refuse. It writes whatever it is told, byte for byte: a name
// with `..`, a symlink, a hardlink, a device, a pax header. (The real packager writes only regular files.) Also a way to
// gzip one the way the release does.

import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

export type TarEntry = { name: string; data?: string | Buffer; type?: string; linkname?: string; mode?: number; prefix?: string; size?: number };

const octal = (n: number, width: number) => `${n.toString(8).padStart(width - 1, '0')}\0`;

export function tarHeader(e: TarEntry): Buffer {
  const data = Buffer.from(e.data ?? '');
  const h = Buffer.alloc(512);
  h.write(e.name, 0, 100, 'latin1');
  h.write(octal(e.mode ?? 0o644, 8), 100, 'latin1');
  h.write(octal(0, 8), 108, 'latin1');
  h.write(octal(0, 8), 116, 'latin1');
  h.write(octal(e.size ?? data.length, 12), 124, 'latin1');
  h.write(octal(1796000000, 12), 136, 'latin1');
  h.fill(0x20, 148, 156);
  h.write(e.type ?? '0', 156, 'latin1');
  if (e.linkname) h.write(e.linkname, 157, 100, 'latin1');
  h.write('ustar\0', 257, 'latin1');
  h.write('00', 263, 'latin1');
  if (e.prefix) h.write(e.prefix, 345, 155, 'latin1');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return h;
}

export function tar(entries: TarEntry[], opts: { end?: boolean } = {}): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.data ?? '');
    parts.push(tarHeader(e), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  if (opts.end !== false) parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

export const gz = (buf: Buffer) => gzipSync(buf);
export const sha256 = (buf: Buffer | string) => createHash('sha256').update(buf).digest('hex');
