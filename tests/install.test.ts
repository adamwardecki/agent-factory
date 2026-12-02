import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const script = resolve('install.sh');
test('bootstrap help works without credentials or a terminal', () => {
  const result = spawnSync('/bin/bash', [script, '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--ref/);
  assert.match(result.stdout, /--doctor/);
});

test('bootstrap rejects unknown flags before downloading', () => {
  const result = spawnSync('/bin/bash', [script, '--wrong'], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unknown option/);
});

for (const status of [0, 7]) {
  test(`doctor bootstrap forwards arguments, cleans checkout and preserves exit ${status}`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-bootstrap-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const log = join(dir, 'node-args');
    const executable = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    executable('git', 'exit 0');
    executable('gh', 'exit 0');
    executable('node', `if [ "$1" = "-e" ]; then exit 0; fi\nprintf '%s\\n' "$@" > "$FACTORY_TEST_LOG"\nexit ${status}`);
    try {
      const result = spawnSync('/bin/bash', [script, '--doctor', '--repo', 'o/project', '--ref', 'v1.0'], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, FACTORY_TEST_LOG: log } });
      assert.equal(result.status, status, result.stderr);
      const args = readFileSync(log, 'utf8').trim().split('\n');
      assert.equal(args[0], '--no-warnings');
      assert.match(args[1] ?? '', /\/cli\/factory.ts$/);
      assert.deepEqual(args.slice(2), ['doctor', '--repo', 'o/project']);
      const checkout = (args[1] ?? '').replace('/cli/factory.ts', '');
      assert.ok(checkout.includes('agent-factory.'));
      assert.equal(existsSync(checkout), false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test('doctor requires a repository instead of guessing', () => {
  const result = spawnSync('/bin/bash', [script, '--doctor'], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--repo/);
});

test('failed download removes the temporary checkout and never starts the installer', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-download-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const log = join(dir, 'checkout');
  const executable = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  executable('git', 'if [ "$1" = init ]; then printf "%s" "$3" > "$FACTORY_TEST_LOG"; exit 0; fi\nif [ "$3" = fetch ]; then exit 9; fi\nexit 0');
  executable('node', 'if [ "$1" = -e ]; then exit 0; fi\nexit 99');
  executable('gh', 'exit 0');
  try {
    const result = spawnSync('/bin/bash', [script, '--doctor', '--repo', 'o/app'], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, FACTORY_TEST_LOG: log } });
    assert.equal(result.status, 9, result.stderr);
    const checkout = readFileSync(log, 'utf8');
    assert.ok(checkout.includes('agent-factory.'));
    assert.equal(existsSync(checkout), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('unsupported Node stops before any download', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-node-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  for (const name of ['node', 'git', 'gh']) writeFileSync(join(bin, name), '#!/bin/bash\nexit 1\n', { mode: 0o755 });
  try {
    const result = spawnSync('/bin/bash', [script, '--doctor', '--repo', 'o/app'], { encoding: 'utf8', env: { ...process.env, PATH: bin } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Use Node/);
    assert.doesNotMatch(result.stderr, /Downloading/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The bootstrap runs the CLI from a temporary directory, and on macOS $TMPDIR is under a symlink (/var -> /private/var).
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
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}
