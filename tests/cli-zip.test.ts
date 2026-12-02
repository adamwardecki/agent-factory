import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readCapped } from '../cli/host.ts';
import { readZipFile } from '../cli/zip.ts';
import { zipOf } from './zip-fixture.ts';

const NAME = 'control-report.json';

test('the zip reader returns the one expected file, stored or deflated', () => {
  const text = JSON.stringify({ hello: 'world'.repeat(50) });
  for (const method of [0, 8] as const) assert.equal(readZipFile(zipOf(NAME, text, method), NAME, 4096).toString('utf8'), text);
});

test('the zip reader reads a streaming zip with a data descriptor, and checks the descriptor', () => {
  const text = JSON.stringify({ streamed: 'yes'.repeat(40) });
  for (const method of [0, 8] as const) assert.equal(readZipFile(zipOf(NAME, text, method, { descriptor: true }), NAME, 4096).toString('utf8'), text);
  // A descriptor that disagrees with the directory is refused.
  const z = Buffer.from(zipOf(NAME, text, 0, { descriptor: true }));
  const at = z.indexOf(Buffer.from([0x50, 0x4b, 0x07, 0x08]));
  z.writeUInt32LE(7, at + 8);
  assert.throws(() => readZipFile(new Uint8Array(z), NAME, 4096), /descriptor disagrees/);
});

test('the zip reader refuses a local header that names another file or sizes another entry than the directory does', () => {
  assert.throws(() => readZipFile(zipOf(NAME, 'x'.repeat(20), 0, { localName: 'control-report.jsoX' }), NAME, 4096), /another file than the directory/);
  assert.throws(() => readZipFile(zipOf(NAME, 'x'.repeat(20), 0, { localSize: 3 }), NAME, 4096), /local header disagrees/);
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

test('a download is capped by what arrives, not by what the headers claim', async () => {
  assert.equal((await readCapped(new Response(Buffer.alloc(40)), 50, 'x')).length, 40);
  await assert.rejects(readCapped(new Response(Buffer.alloc(100)), 50, 'artifact 7'), /artifact 7 is larger than 50 bytes/);
  // No content-length: a stream that goes on past the cap is cut off.
  let sent = 0;
  const endless = new ReadableStream({
    pull(c) {
      sent += 10;
      c.enqueue(new Uint8Array(10));
    },
  });
  await assert.rejects(readCapped(new Response(endless), 50, 'artifact 7'), /larger than 50 bytes/);
  assert.ok(sent <= 100, `read ${sent} bytes of an endless stream`);
  await assert.rejects(readCapped(new Response('x', { headers: { 'content-length': '999' } }), 50, 'artifact 7'), /larger than/);
});
