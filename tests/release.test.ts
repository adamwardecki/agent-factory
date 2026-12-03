// Resolving a release once: a tag or SHA becomes one immutable commit, and the manifest and templates are read at that
// commit and no other. Everything after that, a replan included, uses the resolved release, so a tag that moves cannot
// change what a caller pins.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Host } from '../cli/host.ts';
import { planInit } from '../cli/init.ts';
import type { FilesOperation, InstallPlan } from '../cli/install-plan.ts';
import { factorySource, parseSourceMetadata, resolveRelease, SOURCE_FILE } from '../cli/release.ts';
import { ReleaseManifestError } from '../router/release-manifest.ts';
import { CALLERS } from '../scripts/render-callers.ts';
import { factoryWith, NEXT, PIN, templates } from './cli-fixtures.ts';
import { fake, fakeRepo } from './fake-github.ts';

const filesOperationOf = (p: InstallPlan) => p.operations.find((op): op is FilesOperation => op.kind === 'files');
const options = (factoryRef: string) => ({ factoryRef, sweep: '*/30 * * * *', queue: ['alice'], node: '24.x', python: null, install: 'npm ci', test: 'npm test', lint: null, typecheck: null });

// A factory whose two commits differ in every template, so a release read at the wrong commit shows.
function twoReleases() {
  const factory = factoryWith({ [PIN]: [1, 1], [NEXT]: [1, 1] });
  for (const n of CALLERS) factory.commits.get(NEXT)?.set(`templates/${n}`, `${templates[n]}# the template at the newer release\n`);
  factory.tags = new Map([['v1.0.0', PIN]]);
  return factory;
}

test('a tag resolves to one full SHA, and the manifest and templates are read at that SHA', async () => {
  const f = fake(fakeRepo(), twoReleases());
  const r = await resolveRelease(f.host, 'v1.0.0');
  assert.equal(r.sha, PIN);
  assert.equal(r.repo, 'o/agent-factory');
  assert.equal(r.manifest.version, '1.0.0-test.1');
  assert.deepEqual(Object.keys(r.templates).sort(), [...CALLERS].sort());
  for (const n of CALLERS) assert.equal(r.templates[n], templates[n], `${n} is the template at ${PIN.slice(0, 7)}, not at the newer commit`);
  // A full SHA is its own resolution, and reads its own commit.
  const newer = await resolveRelease(f.host, NEXT);
  assert.equal(newer.sha, NEXT);
  assert.match(newer.templates['factory-router.yml'] ?? '', /the template at the newer release/);
});

test('a tag that moves after resolution does not change what the callers pin', async () => {
  const factory = twoReleases();
  const f = fake(fakeRepo(), factory);
  const { plan, release } = await planInit(f.host, options('v1.0.0'));
  assert.equal(release.sha, PIN);
  const pinned = (p: typeof plan) => (filesOperationOf(p)?.files ?? []).filter((x) => x.path.startsWith('.github/workflows/')).map((x) => /@([0-9a-f]{40})\b/.exec(x.content)?.[1]);
  assert.deepEqual(pinned(plan), [PIN, PIN, PIN, PIN]);
  // The tag moves; a replan against the release already resolved still pins the one the person was shown.
  factory.tags?.set('v1.0.0', NEXT);
  const again = await planInit(f.host, options('v1.0.0'), release);
  assert.deepEqual(pinned(again.plan), [PIN, PIN, PIN, PIN]);
  assert.equal(again.plan.release.sha, PIN);
  // Resolving the name again is a new resolution, and says so.
  assert.equal((await resolveRelease(f.host, 'v1.0.0')).sha, NEXT);
});

test('a fork keeps its own repository in the release and in every pin', async () => {
  const f = fake(fakeRepo(), twoReleases(), 'o/app', 'fork/agent-factory');
  const { plan, release } = await planInit(f.host, options(PIN));
  assert.equal(release.repo, 'fork/agent-factory');
  for (const x of filesOperationOf(plan)?.files ?? []) if (x.path.startsWith('.github/workflows/')) assert.match(x.content, /uses: fork\/agent-factory\/\.github\/workflows\/[a-z-]+\.yml@a{40}/);
});

test('a ref that is not a commit of the factory repo, or not a usable ref at all, is refused', async () => {
  const f = fake(fakeRepo(), twoReleases());
  await assert.rejects(resolveRelease(f.host, 'v9.9.9'), /v9\.9\.9 is not a commit, tag or branch of o\/agent-factory/);
  await assert.rejects(resolveRelease(f.host, 'c'.repeat(40)), /not a commit, tag or branch/);
  for (const bad of ['', '-x', '--upload-pack=evil', 'a..b', 'a b', 'v1\n', 'x/../y', '/abs', 'a//b', 'v1.0.0~1']) await assert.rejects(resolveRelease(f.host, bad), /not a usable release ref/, JSON.stringify(bad));
});

test('a response that is not a full commit SHA is refused rather than trusted', async () => {
  const f = fake(fakeRepo(), twoReleases());
  for (const sha of ['abc1234', 'A'.repeat(40), 42, null, `${PIN}0`]) {
    const host: Host = { ...f.host, factory: { repo: 'o/agent-factory', call: async () => ({ sha }) } };
    await assert.rejects(resolveRelease(host, 'v1.0.0'), /did not answer with a full commit SHA/, String(sha));
  }
  // A full SHA that the API resolves to a different commit is not that SHA.
  const host: Host = { ...f.host, factory: { repo: 'o/agent-factory', call: async () => ({ sha: NEXT }) } };
  await assert.rejects(resolveRelease(host, PIN), /resolved to a different commit/);
});

test('a release without a readable manifest, or without a template it installs, is refused', async () => {
  const none = fake(fakeRepo(), factoryWith({ [PIN]: [1, 1] }, { [PIN]: null }));
  await assert.rejects(resolveRelease(none.host, PIN), /has no release\.json/);
  const invalid = fake(fakeRepo(), factoryWith({ [PIN]: [1, 1] }, { [PIN]: '{"manifestVersion":1}' }));
  await assert.rejects(resolveRelease(invalid.host, PIN), ReleaseManifestError);
  const factory = factoryWith({ [PIN]: [1, 1] });
  factory.commits.get(PIN)?.delete('templates/factory-stage.yml');
  await assert.rejects(resolveRelease(fake(fakeRepo(), factory).host, PIN), /has no templates\/factory-stage\.yml/);
});

// ---- where the CLI's own release comes from ----------------------------------------------------------------------------

const metadata = (extra: Record<string, unknown> = {}) => ({ metadataVersion: 1, sourceSha: PIN, repository: 'fork/agent-factory', version: '1.0.0-test.1', releaseJsonSha256: 'b'.repeat(64), ...extra });

test('the archive metadata is read strictly', () => {
  assert.equal(parseSourceMetadata(JSON.stringify(metadata())).sourceSha, PIN);
  assert.equal(parseSourceMetadata(JSON.stringify(metadata({ repository: null }))).repository, null);
  for (const [k, v] of [['sourceSha', 'main'], ['sourceSha', 'A'.repeat(40)], ['repository', 'not a repo'], ['metadataVersion', 2], ['releaseJsonSha256', 'xyz'], ['version', ''], ['extra', 1]] as const) {
    assert.throws(() => parseSourceMetadata(JSON.stringify(metadata({ [k]: v }))), /release-source/, `${k}=${v}`);
  }
  const { sourceSha: _gone, ...rest } = metadata();
  assert.throws(() => parseSourceMetadata(JSON.stringify(rest)), /sourceSha is missing/);
  assert.throws(() => parseSourceMetadata('{'), /not valid JSON/);
});

// The factory's own commit and repository: from the release it was installed from, and only from a git clone when it is
// one. A copy that sits inside another repository (a target checkout) must never take that repository's HEAD for a pin.
test('the pin comes from --ref, then the archive metadata; git only for a clone that is its own repository', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-source-'));
  try {
    const asked = (extra: Record<string, string> = {}) => extra;
    const calls: string[][] = [];
    const git = (args: string[]) => {
      calls.push(args);
      if (args.includes('--show-toplevel')) return dir;
      if (args.includes('get-url')) return 'https://github.com/o/clone.git';
      return 'd'.repeat(40);
    };
    // An archive: metadata beside the code, and git is not asked anything.
    writeFileSync(join(dir, SOURCE_FILE), JSON.stringify(metadata()));
    assert.deepEqual(factorySource(dir, asked(), git), { repo: 'fork/agent-factory', ref: PIN, from: 'archive' });
    assert.deepEqual(factorySource(dir, asked({ ref: 'v2' }), git), { repo: 'fork/agent-factory', ref: 'v2', from: 'archive' });
    assert.deepEqual(calls, []);
    rmSync(join(dir, SOURCE_FILE));
    assert.deepEqual(factorySource(dir, asked({ ref: 'v2', factory: 'x/y' }), git), { repo: 'x/y', ref: 'v2', from: 'flags' }, 'both flags name the whole release');
    writeFileSync(join(dir, SOURCE_FILE), JSON.stringify(metadata()));
    // Metadata without a repository still needs one: a flag, or an error that says so.
    writeFileSync(join(dir, SOURCE_FILE), JSON.stringify(metadata({ repository: null })));
    assert.throws(() => factorySource(dir, asked(), git), /--factory/);
    assert.equal(factorySource(dir, asked({ factory: 'a/b' }), git).repo, 'a/b');
    rmSync(join(dir, SOURCE_FILE));
    // No metadata and no .git of its own: nothing to pin.
    assert.throws(() => factorySource(dir, asked(), git), /not a git clone and has no release-source\.json/);
    // A clone: its own HEAD and origin, but only when git's top level is this directory.
    mkdirSync(join(dir, '.git'));
    assert.deepEqual(factorySource(dir, asked(), git), { repo: 'o/clone', ref: 'd'.repeat(40), from: 'clone' });
    const enclosing = (args: string[]) => (args.includes('--show-toplevel') ? join(dir, 'elsewhere') : git(args));
    assert.throws(() => factorySource(dir, asked(), enclosing), /not a git clone and has no release-source\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
