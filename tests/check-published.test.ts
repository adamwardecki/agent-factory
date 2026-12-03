import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkPublished } from '../scripts/check-published.ts';

const asset = (name: string, extra: Record<string, unknown> = {}) => ({ name, state: 'uploaded', size: 1234, browser_download_url: `https://github.com/o/agent-factory/releases/download/v1.0.0/${name}`, ...extra });
const release = (extra: Record<string, unknown> = {}) => ({ tag_name: 'v1.0.0', draft: false, assets: [asset('agent-factory.tar.gz'), asset('agent-factory.tar.gz.sha256')], ...extra });
const answer = (status: number, body: unknown) => async () => ({ status, json: async () => body });

test('a latest release with both assets is published', async () => {
  const urls: string[] = [];
  const headers: (Record<string, string> | undefined)[] = [];
  const r = await checkPublished('o/agent-factory', async (url, init) => { urls.push(url); headers.push(init?.headers); return { status: 200, json: async () => release() }; });
  assert.deepEqual(r, { ok: true, tag: 'v1.0.0', problems: [] });
  assert.deepEqual(urls, ['https://api.github.com/repos/o/agent-factory/releases/latest']);
  assert.equal(headers[0]?.authorization, undefined, 'no credential unless one is given');
  let sent: Record<string, string> | undefined;
  await checkPublished('o/agent-factory', async (_u, init) => { sent = init?.headers; return { status: 200, json: async () => release() }; }, 'tok');
  assert.equal(sent?.authorization, 'Bearer tok');
});

test('no release, a missing asset, an unfinished or empty upload and a draft are each reported', async () => {
  const none = await checkPublished('o/agent-factory', answer(404, {}));
  assert.equal(none.ok, false);
  assert.match(none.problems.join(), /has no published release/);
  assert.match((await checkPublished('o/agent-factory', answer(500, {}))).problems.join(), /answered 500/);
  const cases: [string, Record<string, unknown>, RegExp][] = [
    ['no checksum', { assets: [asset('agent-factory.tar.gz')] }, /no asset named agent-factory\.tar\.gz\.sha256/],
    ['no archive', { assets: [asset('agent-factory.tar.gz.sha256')] }, /no asset named agent-factory\.tar\.gz\b/],
    ['another name', { assets: [asset('agent-factory-1.0.tar.gz'), asset('agent-factory.tar.gz.sha256')] }, /no asset named agent-factory\.tar\.gz$/],
    ['starter upload', { assets: [asset('agent-factory.tar.gz', { state: 'starter' }), asset('agent-factory.tar.gz.sha256')] }, /not fully uploaded/],
    ['empty', { assets: [asset('agent-factory.tar.gz', { size: 0 }), asset('agent-factory.tar.gz.sha256')] }, /is empty/],
    ['elsewhere', { assets: [asset('agent-factory.tar.gz', { browser_download_url: 'https://example.com/a' }), asset('agent-factory.tar.gz.sha256')] }, /not https:\/\/github\.com\/o\/agent-factory\/releases\/download\/v1\.0\.0\/agent-factory\.tar\.gz/],
    ['draft', { draft: true }, /is a draft/],
    ['bad tag', { tag_name: '../x' }, /no usable tag name/],
  ];
  for (const [what, change, why] of cases) {
    const r = await checkPublished('o/agent-factory', answer(200, release(change)));
    assert.equal(r.ok, false, what);
    assert.match(r.problems.join('\n'), why, what);
  }
  const down = await checkPublished('o/agent-factory', async () => { throw new Error('offline'); });
  assert.match(down.problems.join(), /could not reach GitHub: offline/);
  await assert.rejects(checkPublished('not a repo', answer(200, release())), /not an owner\/repo/);
});

test('the npm script exists, usage needs a repository, and the README says the installer needs a published release', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { scripts: Record<string, string> };
  assert.match(pkg.scripts['check-published'] ?? '', /scripts\/check-published\.ts/);
  const r = spawnSync(process.execPath, ['--no-warnings', fileURLToPath(new URL('../scripts/check-published.ts', import.meta.url))], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage/);
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.match(readme, /needs a published release[\s\S]{0,400}check-published/i);
});
