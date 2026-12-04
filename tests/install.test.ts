// The bootstrap, install.sh: what it checks before it downloads, how it installs a release archive, and that an archive
// that is wrong in any way leaves the previous installation exactly as it was. Nothing here touches the network: a fake
// curl (tests/fixtures/pty-bin/curl) serves the releases a test publishes, and the archives are built by the real packager
// or, for the hostile ones, by a raw tar writer that can say what the packager never would.

import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { builtRelease, root } from './release-archive-fixtures.ts';
import { gz, sha256, type TarEntry, tar } from './tar-fixture.ts';

const script = resolve('install.sh');
const fixtureCurl = join(root, 'tests', 'fixtures', 'pty-bin', 'curl');

type Release = Awaited<ReturnType<typeof builtRelease>>;
let release: Release;
let valid: TarEntry[]; // the real release, file by file
before(async () => {
  release = await builtRelease('o/agent-factory');
  const dir = mkdtempSync(join(tmpdir(), 'factory-valid-'));
  try {
    execFileSync('tar', ['-xzf', release.archive, '-C', dir]);
    const walk = (rel: string): TarEntry[] =>
      readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((d) => {
        const path = rel === '' ? d.name : `${rel}/${d.name}`;
        return d.isDirectory() ? walk(path) : [{ name: path, data: readFileSync(join(dir, path)), mode: d.name === 'install.sh' || d.name === 'factory.mjs' ? 0o755 : 0o644 }];
      });
    valid = walk('');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
after(() => release?.done());

function box() {
  const dir = mkdtempSync(join(tmpdir(), 'factory install '));
  const p = { dir, bin: join(dir, 'bin'), serve: join(dir, 'serve'), home: join(dir, 'home dir'), install: join(dir, 'install home'), tmp: join(dir, 'tmp dir'), launched: join(dir, 'launched'), curlLog: join(dir, 'curl.log'), started: join(dir, 'extractor-started'), project: join(dir, 'project') };
  for (const d of [p.bin, p.serve, p.home, p.tmp, p.project]) mkdirSync(d);
  const executable = (name: string, body: string) => writeFileSync(join(p.bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  executable('git', 'exit 0');
  executable('gh', 'exit 0');
  symlinkSync(fixtureCurl, join(p.bin, 'curl'));
  // The real node does the version check, the extraction and the rename; starting the CLI is recorded instead, with the
  // exit status the test asks for. FACTORY_TEST_HANG makes the extractor stop and wait, to be killed.
  executable('node', `for a in "$@"; do case "$a" in */factory.mjs) printf '%s\\n' "$@" > "$FACTORY_TEST_LOG"; exit "\${FACTORY_TEST_STATUS:-0}" ;; esac; done\nif [ -n "\${FACTORY_TEST_HANG:-}" ] && [ "$1" = --input-type=module ]; then : > "$FACTORY_TEST_STARTED"; exec sleep 60; fi\nexec "$REAL_NODE" "$@"`);
  const publish = (tag: string, o: { archive: Buffer; checksum?: string; commit?: string }) => {
    mkdirSync(join(p.serve, tag), { recursive: true });
    writeFileSync(join(p.serve, tag, 'agent-factory.tar.gz'), o.archive);
    writeFileSync(join(p.serve, tag, 'agent-factory.tar.gz.sha256'), o.checksum ?? `${sha256(o.archive)}  agent-factory.tar.gz\n`);
    writeFileSync(join(p.serve, tag, 'commit'), o.commit ?? release.sha);
  };
  const env = (extra: Record<string, string> = {}): Record<string, string> => ({
    PATH: `${p.bin}:/usr/bin:/bin`,
    HOME: p.home,
    TMPDIR: p.tmp,
    FACTORY_HOME: p.install,
    REAL_NODE: process.execPath,
    PTY_RELEASE_DIR: p.serve,
    PTY_CURL_LOG: p.curlLog,
    FACTORY_TEST_LOG: p.launched,
    FACTORY_TEST_STARTED: p.started,
    ...extra,
  });
  const run = (args: string[], extra: Record<string, string> = {}) => spawnSync('/bin/bash', [script, ...args], { encoding: 'utf8', env: env(extra), cwd: p.project, timeout: 60_000 });
  const current = () => (existsSync(join(p.install, 'current')) ? realpathSync(join(p.install, 'current')) : null);
  const releases = () => (existsSync(join(p.install, 'releases')) ? readdirSync(join(p.install, 'releases')).sort() : []);
  return { ...p, publish, env, run, current, releases, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const DOCTOR = ['--doctor', '--repo', 'o/project'];
const GOOD = (): Buffer => gz(tar(valid));

test('bootstrap help works without credentials or a terminal', () => {
  const result = spawnSync('/bin/bash', [script, '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--ref/);
  assert.match(result.stdout, /--factory/);
  assert.match(result.stdout, /--doctor/);
});

test('bootstrap rejects unknown flags and bad values before downloading', () => {
  const result = spawnSync('/bin/bash', [script, '--wrong'], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unknown option/);
  const b = box();
  try {
    for (const [args, why] of [
      [[...DOCTOR, '--ref', 'a'.repeat(40)], /installs a published release by tag/],
      [[...DOCTOR, '--ref', '-x'], /Invalid --ref/],
      [[...DOCTOR, '--ref', 'v1/../x'], /Invalid --ref/],
      [[...DOCTOR, '--ref', 'v1 .0'], /Invalid --ref/],
      [[...DOCTOR, '--factory', 'justaname'], /Invalid --factory/],
      [[...DOCTOR, '--factory', 'a/b/c'], /Invalid --factory/],
      [[...DOCTOR, '--factory', '../x'], /Invalid --factory/],
    ] as const) {
      const r = b.run([...args]);
      assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
      assert.match(r.stderr, why);
    }
    assert.equal(existsSync(b.curlLog), false, 'nothing was downloaded');
  } finally {
    b.done();
  }
});

test('doctor requires a repository instead of guessing', () => {
  const result = spawnSync('/bin/bash', [script, '--doctor'], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--repo/);
});

test('unsupported Node stops before any download', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-node-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  for (const name of ['node', 'git', 'gh', 'curl']) writeFileSync(join(bin, name), '#!/bin/bash\nexit 1\n', { mode: 0o755 });
  try {
    const result = spawnSync('/bin/bash', [script, '--doctor', '--repo', 'o/app'], { encoding: 'utf8', env: { PATH: bin } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Use Node/);
    assert.doesNotMatch(result.stderr, /Downloading/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing tool is named before anything is downloaded', () => {
  const b = box();
  try {
    rmSync(join(b.bin, 'curl'));
    const r = b.run(DOCTOR, { PATH: b.bin });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Missing curl/);
    assert.equal(existsSync(b.curlLog), false);
  } finally {
    b.done();
  }
});

for (const status of [0, 7]) {
  test(`a release is downloaded, verified, installed, run, and the exit status ${status} is preserved`, () => {
    const b = box();
    try {
      b.publish('v1.0.0', { archive: GOOD() });
      const r = b.run([...DOCTOR, '--ref', 'v1.0.0'], { FACTORY_TEST_STATUS: String(status) });
      assert.equal(r.status, status, r.stderr);
      const args = readFileSync(b.launched, 'utf8').trim().split('\n');
      const dir = b.current();
      assert.ok(dir, 'current points at the release');
      assert.equal(args[0], '--no-warnings');
      assert.equal(realpathSync(args[1] ?? ''), join(dir, 'factory.mjs'), 'it runs the installed release, through its launcher');
      assert.deepEqual(args.slice(2), ['doctor', '--repo', 'o/project', '--factory', 'adamwardecki/agent-factory']);
      assert.ok(dir.endsWith(`${release.sha}-${sha256(GOOD()).slice(0, 12)}`) || dir.includes(release.sha), `the release directory is named by its commit: ${dir}`);
      for (const f of ['cli/factory.ts', 'cli/wizard-main.ts', 'router/release-manifest.ts', 'release-source.json', 'release.json', 'factory.mjs']) assert.ok(existsSync(join(dir, f)), f);
      assert.equal(readlinkSync(join(b.install, 'current')).startsWith('releases/'), true, 'a relative link, inside the install home');
      assert.match(r.stderr, new RegExp(`commit ${release.sha}`), 'the resolved commit is shown');
      // Nothing is left behind: the download directory and the staging directory are gone.
      assert.deepEqual(readdirSync(b.tmp), []);
      assert.deepEqual(b.releases().filter((n) => n.startsWith('.')), []);
      // Bounded, https-only downloads.
      const calls = readFileSync(b.curlLog, 'utf8');
      for (const line of calls.trim().split('\n')) assert.match(line, /--proto =https/);
      assert.match(calls, /--max-filesize 33554432/);
      assert.match(calls, /releases\/download\/v1\.0\.0\/agent-factory\.tar\.gz$/m);
      // The installed release runs on its own, with no git beside it.
      const help = spawnSync(process.execPath, ['--no-warnings', join(dir, 'factory.mjs'), '--help'], { encoding: 'utf8', cwd: b.project });
      assert.equal(help.status, 0, help.stderr);
      assert.match(help.stdout, /usage/i);
    } finally {
      b.done();
    }
  });
}

test('with no --ref the latest release is installed, and --factory names the repository it comes from', () => {
  const b = box();
  try {
    b.publish('v2.5.0', { archive: GOOD() });
    const r = b.run([...DOCTOR, '--factory', 'fork/agent-factory'], { PTY_LATEST_TAG: 'v2.5.0' });
    assert.equal(r.status, 0, r.stderr);
    const calls = readFileSync(b.curlLog, 'utf8');
    assert.match(calls, /github\.com\/fork\/agent-factory\/releases\/latest/);
    assert.match(calls, /github\.com\/fork\/agent-factory\/releases\/download\/v2\.5\.0\/agent-factory\.tar\.gz$/m);
    assert.match(calls, /api\.github\.com\/repos\/fork\/agent-factory\/commits\/v2\.5\.0/);
    assert.deepEqual(readFileSync(b.launched, 'utf8').trim().split('\n').slice(2), ['doctor', '--repo', 'o/project', '--factory', 'fork/agent-factory'], 'the CLI is told the fork, so every pin names it');
  } finally {
    b.done();
  }
});

test('installing the same release again changes nothing, and a newer one replaces `current` and leaves the old release', () => {
  const b = box();
  try {
    b.publish('v1.0.0', { archive: GOOD() });
    assert.equal(b.run([...DOCTOR, '--ref', 'v1.0.0']).status, 0);
    const first = b.current();
    const before = b.releases();
    assert.equal(b.run([...DOCTOR, '--ref', 'v1.0.0']).status, 0);
    assert.equal(b.current(), first);
    assert.deepEqual(b.releases(), before);
    // A different archive of the same commit is another release directory (named by its digest).
    b.publish('v1.0.1', { archive: gz(tar(valid.map((e) => (e.name === 'LICENSE' ? { ...e, data: 'changed' } : e)))) });
    assert.equal(b.run([...DOCTOR, '--ref', 'v1.0.1']).status, 0);
    assert.notEqual(b.current(), first);
    assert.ok(existsSync(join(first ?? '', 'factory.mjs')), 'the previous release is still there');
  } finally {
    b.done();
  }
});

// ---- an archive that is wrong in any way installs nothing ---------------------------------------------------------------

const without = (name: string) => valid.filter((e) => e.name !== name);
const replace = (name: string, data: string) => valid.map((e) => (e.name === name ? { ...e, data } : e));
const meta = () => JSON.parse(String(valid.find((e) => e.name === 'release-source.json')?.data)) as Record<string, unknown>;

// A release.json the metadata's digest agrees with (so only the manifest's own content is wrong).
function badManifest(change: Record<string, unknown>): Buffer {
  const manifest = JSON.stringify({ ...JSON.parse(String(valid.find((e) => e.name === 'release.json')?.data)), ...change });
  return gz(tar(replace('release.json', manifest).map((e) => (e.name === 'release-source.json' ? { ...e, data: JSON.stringify({ ...meta(), releaseJsonSha256: sha256(manifest) }) } : e))));
}

type Hostile = { why: string; archive?: () => Buffer; checksum?: (archive: Buffer) => string; commit?: string; refusal: RegExp };
const hostile: Hostile[] = [
  { why: 'a checksum that does not match', checksum: () => `${'0'.repeat(64)}  agent-factory.tar.gz\n`, refusal: /checksum mismatch/ },
  { why: 'a checksum file that is not a checksum', checksum: () => 'looks fine to me\n', refusal: /checksum file is not/ },
  { why: 'a checksum for another file name', checksum: (a) => `${sha256(a)}  other.tar.gz\n`, refusal: /checksum file is not/ },
  { why: 'a parent-directory member', archive: () => gz(tar([...valid, { name: '../evil' }])), refusal: /unsafe path "\.\.\/evil"/ },
  { why: 'a deep traversal member', archive: () => gz(tar([...valid, { name: 'cli/../../evil' }])), refusal: /unsafe path "cli\/\.\.\/\.\.\/evil"/ },
  { why: 'a traversal in the prefix field', archive: () => gz(tar([...valid, { name: 'evil', prefix: '../..' }])), refusal: /unsafe path "\.\.\/\.\.\/evil"/ },
  { why: 'an absolute path', archive: () => gz(tar([...valid, { name: '/tmp/evil' }])), refusal: /unsafe path "\/tmp\/evil"/ },
  { why: 'a backslash path', archive: () => gz(tar([...valid, { name: 'cli\\evil.ts' }])), refusal: /unsafe path "cli\\\\evil\.ts"/ },
  { why: 'a drive-letter path', archive: () => gz(tar([...valid, { name: 'C:/evil' }])), refusal: /unsafe path "C:\/evil"/ },
  { why: 'an empty path component', archive: () => gz(tar([...valid, { name: 'cli//evil' }])), refusal: /unsafe path "cli\/\/evil"/ },
  { why: 'a symlink member', archive: () => gz(tar([...valid, { name: 'link', type: '2', linkname: '/etc' }])), refusal: /an entry of type "2"/ },
  { why: 'a symlink pointing out, then a file through it', archive: () => gz(tar([...valid, { name: 'cli/out', type: '2', linkname: '../..' }, { name: 'cli/out/evil', data: 'x' }])), refusal: /an entry of type "2"/ },
  { why: 'a hardlink member', archive: () => gz(tar([...valid, { name: 'hard', type: '1', linkname: 'release.json' }])), refusal: /an entry of type "1"/ },
  { why: 'a device member', archive: () => gz(tar([...valid, { name: 'dev', type: '3' }])), refusal: /an entry of type "3"/ },
  { why: 'a pax extended header', archive: () => gz(tar([...valid, { name: 'pax', type: 'x', data: '30 path=../../evil\n' }])), refusal: /an entry of type "x"/ },
  { why: 'a GNU long-name header', archive: () => gz(tar([...valid, { name: '././@LongLink', type: 'L', data: '../../evil\0' }])), refusal: /an entry of type "L"/ },
  { why: 'the same path twice', archive: () => gz(tar([...valid, { name: 'release.json', data: '{}' }])), refusal: /release\.json appears twice/ },
  { why: 'two paths that differ only in case', archive: () => gz(tar([...valid, { name: 'CLI/Factory.ts', data: 'x' }])), refusal: /CLI\/Factory\.ts appears twice/ },
  { why: 'a file inside a file', archive: () => gz(tar([...valid, { name: 'release.json/inside', data: 'x' }])), refusal: /release\.json\/inside sits inside a file/ },
  { why: 'a header with a wrong checksum', archive: () => { const t = tar(valid); t[0] = (t[0] ?? 0) ^ 1; return gz(t); }, refusal: /a header whose checksum is wrong/ },
  { why: 'a link target on a regular file', archive: () => gz(tar([...valid, { name: 'x', linkname: 'y' }])), refusal: /names a link target/ },
  { why: 'a truncated gzip stream', archive: () => gz(tar(valid)).subarray(0, 300), refusal: /not a complete gzip/ },
  { why: 'something that is not gzip', archive: () => Buffer.from('<html>rate limited</html>'), refusal: /not a complete gzip/ },
  { why: 'a tar with no end marker', archive: () => gz(tar(valid, { end: false })), refusal: /ends before its end marker/ },
  { why: 'a tar cut off inside a file', archive: () => gz(tar([{ name: 'big.ts', data: 'x'.repeat(2000) }]).subarray(0, 1024)), refusal: /big\.ts is cut off/ },
  { why: 'data after the end marker', archive: () => gz(Buffer.concat([tar(valid), Buffer.from('trailing data')])), refusal: /the end marker is incomplete, or something follows it/ },
  { why: 'an archive that unpacks to far more than it should', archive: () => gz(Buffer.alloc(129 * 1024 * 1024)), refusal: /unpacks to more than 134217728 bytes/ },
  { why: 'a file larger than any file may be', archive: () => gz(tar([...valid, { name: 'big', size: 17 * 1024 * 1024 }])), refusal: /impossible size/ },
  { why: 'a release without its launcher', archive: () => gz(tar(without('factory.mjs'))), refusal: /the release has no factory\.mjs/ },
  { why: 'a release without its source metadata', archive: () => gz(tar(without('release-source.json'))), refusal: /the release has no release-source\.json/ },
  { why: 'metadata with no full commit', archive: () => gz(tar(replace('release-source.json', JSON.stringify({ ...meta(), sourceSha: 'main' })))), refusal: /full source commit SHA/ },
  { why: 'metadata of a newer format', archive: () => gz(tar(replace('release-source.json', JSON.stringify({ ...meta(), metadataVersion: 2 })))), refusal: /newer format/ },
  { why: 'metadata with a field this release does not know', archive: () => gz(tar(replace('release-source.json', JSON.stringify({ ...meta(), extra: true })))), refusal: /exactly the fields/ },
  { why: 'metadata naming a repository that is not owner/name', archive: () => gz(tar(replace('release-source.json', JSON.stringify({ ...meta(), repository: 'not a repo' })))), refusal: /not owner\/name/ },
  { why: 'a manifest with a minimumNode the launcher cannot read, which its own metadata digest covers', archive: () => badManifest({ minimumNode: 'latest' }), refusal: /not a manifest this installer can use/ },
  { why: 'a manifest of an unknown version, which its own metadata digest covers', archive: () => badManifest({ manifestVersion: 2 }), refusal: /not a manifest this installer can use/ },
  { why: 'a manifest that needs a newer Node than this one, which its own metadata digest covers', archive: () => badManifest({ minimumNode: '99.0.0' }), refusal: /this release needs Node 99\.0\.0 or newer, and this is Node \d+/ },
  { why: 'a manifest that is not the one the metadata was built for', archive: () => gz(tar(replace('release.json', '{"manifestVersion":1}'))), refusal: /not the manifest/ },
  { why: 'a release built from another commit than its tag points at', commit: 'e'.repeat(40), refusal: /is eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee in/ },
];

for (const h of hostile) {
  test(`${h.why} installs nothing, never starts the CLI, and leaves the previous installation usable`, () => {
    const b = box();
    try {
      // A previous installation, working.
      b.publish('v1.0.0', { archive: GOOD() });
      assert.equal(b.run([...DOCTOR, '--ref', 'v1.0.0']).status, 0);
      rmSync(b.launched);
      const previous = { current: b.current(), releases: b.releases(), link: readlinkSync(join(b.install, 'current')) };
      // The bad release.
      const archive = h.archive ? h.archive() : GOOD();
      b.publish('v2.0.0', { archive, checksum: h.checksum ? h.checksum(archive) : undefined, commit: h.commit });
      const r = b.run([...DOCTOR, '--ref', 'v2.0.0']);
      assert.notEqual(r.status, 0, r.stdout);
      assert.match(r.stderr, h.refusal);
      assert.match(r.stderr, /Nothing was installed/);
      assert.equal(existsSync(b.launched), false, 'the CLI never started');
      assert.deepEqual({ current: b.current(), releases: b.releases(), link: readlinkSync(join(b.install, 'current')) }, previous, 'the previous installation is exactly as it was');
      assert.equal(existsSync(join(previous.current ?? '', 'factory.mjs')), true);
      assert.deepEqual(readdirSync(b.tmp), [], 'no download left behind');
      for (const stray of ['evil', 'link', 'hard']) for (const where of [b.dir, b.install, b.home, join(b.install, 'releases')]) assert.equal(existsSync(join(where, stray)), false, `${stray} was not written in ${where}`);
      // And it still works.
      const again = b.run([...DOCTOR, '--ref', 'v1.0.0']);
      assert.equal(again.status, 0, again.stderr);
    } finally {
      b.done();
    }
  });
}

// `..foo` is a name, not the parent directory; an extractor that tests the prefix `..` refuses a good release.
test('a path component that merely starts with two dots is a file name, not a traversal', () => {
  const b = box();
  try {
    b.publish('v1.0.0', { archive: gz(tar([...valid, { name: '..foo', data: 'top' }, { name: 'cli/..bar', data: 'nested' }])) });
    const r = b.run([...DOCTOR, '--ref', 'v1.0.0']);
    assert.equal(r.status, 0, r.stderr);
    const dir = b.current() ?? '';
    assert.equal(readFileSync(join(dir, '..foo'), 'utf8'), 'top');
    assert.equal(readFileSync(join(dir, 'cli', '..bar'), 'utf8'), 'nested');
  } finally {
    b.done();
  }
});

test('a repository with no release at all (GitHub answers 200 at /releases) is reported as such, and nothing is downloaded', () => {
  const b = box();
  try {
    const r = b.run(DOCTOR, { PTY_LATEST_NONE: '1' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Could not find a published release of adamwardecki\/agent-factory/);
    assert.doesNotMatch(r.stderr, /Could not read the latest release tag/);
    assert.doesNotMatch(readFileSync(b.curlLog, 'utf8'), /releases\/download/);
    assert.equal(b.current(), null);
  } finally {
    b.done();
  }
});

test('a download that fails, or a release that was never published, installs nothing', () => {
  const b = box();
  try {
    b.publish('v1.0.0', { archive: GOOD() });
    assert.equal(b.run([...DOCTOR, '--ref', 'v1.0.0']).status, 0);
    rmSync(b.launched);
    const previous = b.current();
    const missing = b.run([...DOCTOR, '--ref', 'v9.9.9']);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /Could not download/);
    assert.equal(existsSync(b.launched), false);
    // GitHub's API unreachable: the tag cannot be confirmed, so nothing is installed (it does not skip the check).
    b.publish('v3.0.0', { archive: GOOD() });
    const down = b.run([...DOCTOR, '--ref', 'v3.0.0'], { PTY_API_DOWN: '1' });
    assert.notEqual(down.status, 0);
    assert.match(down.stderr, /Could not confirm which commit v3\.0\.0 is/);
    assert.equal(b.current(), previous);
    assert.equal(existsSync(b.launched), false);
    assert.deepEqual(readdirSync(b.tmp), []);
  } finally {
    b.done();
  }
});

test('killed in the middle of extraction, it leaves the previous installation usable, and a rerun does not use what was left', async () => {
  const b = box();
  try {
    b.publish('v1.0.0', { archive: GOOD() });
    assert.equal(b.run([...DOCTOR, '--ref', 'v1.0.0']).status, 0);
    const previous = b.current();
    const releases = b.releases();
    b.publish('v2.0.0', { archive: GOOD() });
    const child: ChildProcess = spawn('/bin/bash', [script, ...DOCTOR, '--ref', 'v2.0.0'], { env: b.env({ FACTORY_TEST_HANG: '1' }), cwd: b.project, detached: true, stdio: 'ignore' });
    const exited = new Promise<void>((done) => child.on('exit', () => done()));
    for (let i = 0; i < 200 && !existsSync(b.started); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(existsSync(b.started), 'the extractor was reached');
    process.kill(-(child.pid ?? 0), 'SIGKILL');
    await exited;
    assert.equal(b.current(), previous, 'current was not touched');
    assert.equal(existsSync(join(previous ?? '', 'factory.mjs')), true);
    // What a killed run leaves is a staging directory, never a release: the real releases are the same.
    assert.deepEqual(b.releases().filter((n) => !n.startsWith('.')), releases);
    assert.ok(b.releases().some((n) => n.startsWith('.staging.')), 'a killed run cannot clean up after itself');
    // A rerun installs properly, whatever is lying there; a staging directory a day old is swept.
    const stale = join(b.install, 'releases', '.staging.stale');
    mkdirSync(stale);
    writeFileSync(join(stale, 'junk'), 'x');
    const old = new Date(Date.now() - 3 * 86_400_000);
    utimesSync(stale, old, old);
    rmSync(b.started);
    const again = b.run([...DOCTOR, '--ref', 'v2.0.0']);
    assert.equal(again.status, 0, again.stderr);
    assert.ok(b.current()?.includes(release.sha));
    assert.equal(existsSync(stale), false, 'an old staging directory is removed');
  } finally {
    b.done();
  }
});

test('an installation `current` replaced by a plain directory is reported, not clobbered', () => {
  const b = box();
  try {
    b.publish('v1.0.0', { archive: GOOD() });
    mkdirSync(join(b.install, 'current'), { recursive: true });
    writeFileSync(join(b.install, 'current', 'mine'), 'keep');
    const r = b.run([...DOCTOR, '--ref', 'v1.0.0']);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Could not switch to the new release/);
    assert.equal(readFileSync(join(b.install, 'current', 'mine'), 'utf8'), 'keep');
  } finally {
    b.done();
  }
});

// ---- the launcher ---------------------------------------------------------------------------------------------------------

test('the launcher refuses an unsupported Node before any CLI source runs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-launcher-'));
  try {
    for (const f of ['factory.mjs', 'release.json', 'package.json']) writeFileSync(join(dir, f), readFileSync(join(root, f)));
    mkdirSync(join(dir, 'cli'));
    const sentinel = join(dir, 'ran');
    for (const f of ['factory.ts', 'wizard-main.ts']) writeFileSync(join(dir, 'cli', f), `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(sentinel)}, 'cli source ran');\n`);
    const manifest = JSON.parse(readFileSync(join(dir, 'release.json'), 'utf8')) as Record<string, unknown>;
    const attempt = (minimumNode: string, args: string[] = ['doctor']) => {
      writeFileSync(join(dir, 'release.json'), JSON.stringify({ ...manifest, minimumNode }));
      return spawnSync(process.execPath, ['--no-warnings', join(dir, 'factory.mjs'), ...args], { encoding: 'utf8' });
    };
    const refused = attempt('99.0.0');
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /needs Node 99\.0\.0 or newer/);
    assert.equal(existsSync(sentinel), false, 'no CLI source was loaded');
    // Supported: it starts the CLI, as a script node was started with (so the CLI sees itself as the entry point), and `wizard` picks the wizard.
    const ok = attempt(process.versions.node);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(readFileSync(sentinel, 'utf8'), 'cli source ran');
    rmSync(sentinel);
    assert.equal(attempt(process.versions.node, ['wizard', '--help']).status, 0);
    // A release.json the launcher cannot read is not a release.
    writeFileSync(join(dir, 'release.json'), '{');
    assert.match(spawnSync(process.execPath, [join(dir, 'factory.mjs')], { encoding: 'utf8' }).stderr, /no readable release\.json/);
    writeFileSync(join(dir, 'release.json'), JSON.stringify({ ...manifest, minimumNode: 'latest' }));
    assert.match(spawnSync(process.execPath, [join(dir, 'factory.mjs')], { encoding: 'utf8' }).stderr, /needs Node latest or newer/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The bootstrap runs the CLI from the install directory, and on macOS $TMPDIR is under a symlink (/var -> /private/var).
// Node resolves the script's real path for import.meta.url but leaves argv[1] as it was given, so a main-module check
// that compares them runs nothing at all and exits 0.
for (const entry of ['factory.ts', 'wizard-main.ts']) {
  test(`${entry} runs when its directory is reached through a symlink`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-link-'));
    try {
      const link = join(dir, 'a link');
      symlinkSync(resolve('.'), link);
      const result = spawnSync(process.execPath, ['--no-warnings', join(link, 'cli', entry), '--help'], { encoding: 'utf8' });
      assert.match(result.stdout, /usage|Usage/i, `${entry} printed nothing: ${result.stderr}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('the packager is also a command, and it too runs through a symlinked directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-link-'));
  try {
    const link = join(dir, 'a link');
    symlinkSync(resolve('.'), link);
    const result = spawnSync(process.execPath, ['--no-warnings', join(link, 'scripts', 'package-release.ts'), '--help'], { encoding: 'utf8' });
    assert.match(result.stdout, /usage/i, result.stderr);
    assert.match(result.stdout, /publishes nothing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
