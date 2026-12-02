import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readZipFile } from '../cli/zip.ts';
import { zipOf } from './zip-fixture.ts';

const NAME = 'control-report.json';

test('the zip reader returns the one expected file, stored or deflated', () => {
  const text = JSON.stringify({ hello: 'world'.repeat(50) });
  for (const method of [0, 8] as const) assert.equal(readZipFile(zipOf(NAME, text, method), NAME, 4096).toString('utf8'), text);
});

test('the zip reader refuses what it was not asked for: a name, a checksum, a size, encryption, damage, zip64', () => {
  const ok = zipOf(NAME, 'x'.repeat(100));
  assert.throws(() => readZipFile(zipOf('other.json', 'x'), NAME, 4096), /expected "control-report\.json"/);
  assert.throws(() => readZipFile(zipOf('../control-report.json', 'x'), NAME, 4096), /expected/);
  assert.throws(() => readZipFile(zipOf(NAME, 'x', 0, { crc: 1 }), NAME, 4096), /checksum/);
  assert.throws(() => readZipFile(zipOf(NAME, 'x', 0, { flags: 1 }), NAME, 4096), /encrypted/);
  assert.throws(() => readZipFile(ok, NAME, 50), /larger than 50 bytes/);
  // A deflate bomb inside the limit's compressed size still may not expand past it.
  assert.throws(() => readZipFile(zipOf(NAME, Buffer.alloc(1_000_000)), NAME, 4096), /larger than|damaged or oversized/);
  assert.throws(() => readZipFile(ok.subarray(0, ok.length - 5), NAME, 4096), /no end of central directory/);
  assert.throws(() => readZipFile(new Uint8Array(10), NAME, 4096), /too short/);
  const two = Buffer.from(ok);
  two.writeUInt16LE(2, ok.length - 22 + 10);
  two.writeUInt16LE(2, ok.length - 22 + 8);
  assert.throws(() => readZipFile(new Uint8Array(two), NAME, 4096), /2 entries/);
  const big = Buffer.from(ok);
  big.writeUInt32LE(0xffffffff, ok.length - 22 + 16);
  assert.throws(() => readZipFile(new Uint8Array(big), NAME, 4096), /zip64/);
});
