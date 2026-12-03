// Packaging a release: the files that ship are an allowlist read from the git objects of one commit, the commit is written
// into the archive's metadata (not into any commit), and the result is the same bytes every time.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { factorySource, parseSourceMetadata, resolveRelease, SOURCE_FILE } from '../cli/release.ts';
import { packageRelease } from '../scripts/package-release.ts';
import { factoryWith } from './cli-fixtures.ts';
import { fake, fakeRepo } from './fake-github.ts';
import { builtRelease, git, NOT_SHIPPED, root, sourceRepo } from './release-archive-fixtures.ts';

type Built = Awaited<ReturnType<typeof builtRelease>>;
let release: Built;
before(async () => {
  release = await builtRelease('fork/agent-factory');
});
after(() => release?.done());

// The names in an archive and its contents, read by the system tar: an extractor that is not ours.
const names = (archive: string) => execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).split('\n').filter(Boolean).sort();
function extract(archive: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'factory-extracted-'));
  execFileSync('tar', ['-xzf', archive, '-C', dir]);
  return dir;
}

test('only the allowlist ships, from the commit, and nothing a release must not carry', () => {
  const list = names(release.archive);
  for (const must of ['cli/factory.ts', 'cli/wizard-main.ts', 'cli/release.ts', 'router/release-manifest.ts', 'scripts/render-callers.ts', 'templates/factory-router.yml', 'schemas/release.schema.json', 'release.json', 'package.json', 'install.sh', 'factory.mjs', 'LICENSE', SOURCE_FILE]) assert.ok(list.includes(must), `${must} ships`);
  for (const planted of Object.keys(NOT_SHIPPED)) assert.ok(!list.some((n) => n === planted || n.startsWith(`${planted}/`)), `${planted} does not ship`);
  assert.deepEqual(list.filter((n) => /(^|\/)(\.git|\.context|site|tests|node_modules)(\/|$)|\.env|credential/.test(n)), []);
  assert.deepEqual(list, [...new Set(list)], 'no name twice');
});

test('the archive holds the commit, not the working tree', async () => {
  const src = sourceRepo({
    after: (dir) => {
      writeFileSync(join(dir, 'cli', 'factory.ts'), '// an uncommitted edit\n');
      writeFileSync(join(dir, 'cli', 'untracked.ts'), 'export {};\n');
    },
  });
  const out = mkdtempSync(join(tmpdir(), 'factory-out-'));
  try {
    const r = await packageRelease(src.dir, src.sha, out);
    const dir = extract(r.archive);
    assert.equal(readFileSync(join(dir, 'cli', 'factory.ts'), 'utf8'), execFileSync('git', ['-C', src.dir, 'show', `${src.sha}:cli/factory.ts`], { encoding: 'utf8' }), 'the committed file');
    assert.ok(!names(r.archive).includes('cli/untracked.ts'));
    rmSync(dir, { recursive: true, force: true });
  } finally {
    src.done();
    rmSync(out, { recursive: true, force: true });
  }
});

test('the source SHA is in the archive metadata, bound to the manifest, and the checksum matches', () => {
  const dir = extract(release.archive);
  try {
    const meta = parseSourceMetadata(readFileSync(join(dir, SOURCE_FILE), 'utf8'));
    assert.equal(meta.sourceSha, release.sha);
    assert.equal(meta.repository, 'fork/agent-factory');
    const manifest = JSON.parse(readFileSync(join(dir, 'release.json'), 'utf8')) as { version: string };
    assert.equal(meta.version, manifest.version);
    assert.equal(meta.releaseJsonSha256, createHash('sha256').update(readFileSync(join(dir, 'release.json'))).digest('hex'));
    // The metadata is not in git: a commit cannot contain its own hash.
    assert.equal(git(release.source.dir, 'ls-files', SOURCE_FILE), '');
    const sums = readFileSync(release.checksum, 'utf8');
    assert.equal(sums, `${createHash('sha256').update(readFileSync(release.archive)).digest('hex')}  agent-factory.tar.gz\n`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the same commit packages to the same bytes, and a different repository only changes the metadata', async () => {
  const out = mkdtempSync(join(tmpdir(), 'factory-out-'));
  try {
    const again = await packageRelease(release.source.dir, release.sha, out, { repository: 'fork/agent-factory' });
    assert.ok(readFileSync(again.archive).equals(readFileSync(release.archive)), 'identical bytes');
    const other = await packageRelease(release.source.dir, release.sha, join(out, 'other'), { repository: 'o/other' });
    assert.ok(!readFileSync(other.archive).equals(readFileSync(release.archive)));
    assert.deepEqual(names(other.archive), names(release.archive));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('a symlink, a submodule or a credential inside a shipped directory is refused, and nothing is written', async () => {
  const cases: [string, (dir: string) => void, RegExp][] = [
    ['a symlink', (dir) => symlinkSync('/etc/passwd', join(dir, 'cli', 'link.ts')), /cli\/link\.ts is a symlink/],
    ['an env file', (dir) => writeFileSync(join(dir, 'router', '.env'), 'X=1\n'), /router\/\.env looks like a credential/],
    ['a key', (dir) => writeFileSync(join(dir, 'templates', 'deploy.pem'), 'x\n'), /templates\/deploy\.pem looks like a credential/],
    ['an odd name', (dir) => writeFileSync(join(dir, 'cli', 'a b.ts'), 'x\n'), /cli\/a b\.ts has a character a release path may not/],
    ['a name too long for the archive', (dir) => { mkdirSync(join(dir, 'cli', 'd'.repeat(120))); writeFileSync(join(dir, 'cli', 'd'.repeat(120), `${'f'.repeat(120)}.ts`), 'x\n'); }, /too long/],
  ];
  for (const [what, change, why] of cases) {
    const src = sourceRepo({ change });
    const out = join(mkdtempSync(join(tmpdir(), 'factory-out-')), 'out');
    try {
      await assert.rejects(packageRelease(src.dir, src.sha, out), why, what);
      assert.equal(existsSync(out), false, `${what}: no output directory`);
    } finally {
      src.done();
      rmSync(join(out, '..'), { recursive: true, force: true });
    }
  }
  // A submodule is a commit pointer, not a file.
  const src = sourceRepo();
  try {
    git(src.dir, 'update-index', '--add', '--cacheinfo', `160000,${src.sha},cli/sub`);
    git(src.dir, 'commit', '--quiet', '-m', 'submodule');
    await assert.rejects(packageRelease(src.dir, git(src.dir, 'rev-parse', 'HEAD'), join(tmpdir(), 'factory-never')), /cli\/sub is a submodule/);
  } finally {
    src.done();
  }
});

test('a commit that is missing something the CLI needs, or has an invalid manifest, is refused', async () => {
  const missing = sourceRepo({ change: (dir) => rmSync(join(dir, 'factory.mjs')) });
  const bad = sourceRepo({ change: (dir) => writeFileSync(join(dir, 'release.json'), '{"manifestVersion":1}') });
  const noTemplate = sourceRepo({ change: (dir) => rmSync(join(dir, 'templates', 'factory-stage.yml')) });
  try {
    await assert.rejects(packageRelease(missing.dir, missing.sha, join(tmpdir(), 'factory-never')), /factory\.mjs is not in commit/);
    await assert.rejects(packageRelease(bad.dir, bad.sha, join(tmpdir(), 'factory-never')), /release manifest/);
    await assert.rejects(packageRelease(noTemplate.dir, noTemplate.sha, join(tmpdir(), 'factory-never')), /templates\/factory-stage\.yml/);
    await assert.rejects(packageRelease(missing.dir, 'not-a-commit', join(tmpdir(), 'factory-never')), /not a commit/);
    await assert.rejects(packageRelease(missing.dir, '--output=x', join(tmpdir(), 'factory-never')), /not a commit/);
  } finally {
    for (const s of [missing, bad, noTemplate]) s.done();
  }
});

test('the extracted release runs from a directory with no git, and from inside someone else\'s repository', () => {
  const dir = extract(release.archive);
  try {
    assert.equal(existsSync(join(dir, '.git')), false);
    for (const entry of ['factory.ts', 'wizard-main.ts']) {
      const r = spawnSync(process.execPath, ['--no-warnings', join(dir, 'cli', entry), '--help'], { encoding: 'utf8', cwd: dir });
      assert.equal(r.status, 0, `${entry}: ${r.stderr}`);
      assert.match(r.stdout, /usage|Usage/i);
    }
    // The launcher is the one entry point a person is told to run, and it needs the same closure.
    const launched = spawnSync(process.execPath, ['--no-warnings', join(dir, 'factory.mjs'), 'doctor', '--help'], { encoding: 'utf8', cwd: dir });
    assert.equal(launched.status, 0, launched.stderr);
    assert.match(launched.stdout, /usage/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The pin is the commit the release was built from. The directory the CLI is extracted into, or the repository it is run
// from, has a git history of its own and must have no say.
test('a target checkout does not set the factory pin', async () => {
  const target = mkdtempSync(join(tmpdir(), 'factory-target-'));
  try {
    git(target, 'init', '--quiet', '--initial-branch=main');
    writeFileSync(join(target, 'README.md'), '# the project being installed into\n');
    git(target, 'add', '-A');
    git(target, 'commit', '--quiet', '-m', 'the target repository');
    const targetHead = git(target, 'rev-parse', 'HEAD');
    // The release extracted inside the target checkout, as a careless install location might be.
    const inside = join(target, '.tools', 'agent-factory');
    mkdirSync(inside, { recursive: true });
    execFileSync('tar', ['-xzf', release.archive, '-C', inside]);
    assert.equal(git(inside, 'rev-parse', 'HEAD'), targetHead, 'git, asked from there, answers with the target\'s HEAD');
    const source = factorySource(inside, {}, (args) => execFileSync('git', args, { encoding: 'utf8' }).trim());
    const meta = parseSourceMetadata(readFileSync(join(inside, SOURCE_FILE), 'utf8'));
    assert.deepEqual(source, { repo: 'fork/agent-factory', ref: release.sha, from: 'archive' });
    const f = fake(fakeRepo(), factoryWith({ [release.sha]: [1, 1], [targetHead]: [1, 1] }), 'o/app', 'fork/agent-factory');
    const resolved = await resolveRelease(f.host, source.ref);
    assert.equal(resolved.sha, meta.sourceSha);
    assert.notEqual(resolved.sha, targetHead);
    assert.equal(resolved.repo, 'fork/agent-factory', 'the fork repository is kept');
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
});

test('the package script is a command, and publishing is not part of it', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  assert.match(pkg.scripts['package-release'] ?? '', /scripts\/package-release\.ts/);
  const text = readFileSync(join(root, 'scripts', 'package-release.ts'), 'utf8');
  assert.doesNotMatch(text, /gh release|git push|git tag|releases\/|fetch\(|https?:\/\//, 'it builds files and prints where they are');
});
