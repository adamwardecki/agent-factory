// The installer on a real terminal. Unit tests inject the prompts; these run the real CLI under a pseudo-terminal
// (tests/fixtures/installer-pty.py, Python's standard library), with a fake `gh` and `git` on PATH and GitHub replaced by
// the in-memory fake (tests/fixtures/pty-github.ts). No network, no credential, and an isolated HOME and TMPDIR whose
// names contain spaces. A scenario types only after each prompt appears, because that is how a person uses it.
//
// Where the harness cannot run (no python3, or no pty module) these tests are skipped with the reason, locally. CI sets
// FACTORY_PTY_REQUIRED=1, and then the same condition is a failure: a skip is not a test of the terminal path.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PIN } from './cli-fixtures.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const fixtures = join(root, 'tests', 'fixtures');
const harness = join(fixtures, 'installer-pty.py');
const preload = pathToFileURL(join(fixtures, 'pty-github.ts')).href;
const required = process.env.FACTORY_PTY_REQUIRED === '1';

const probe = spawnSync('python3', ['-I', '-c', 'import os, pty, select, termios'], { encoding: 'utf8' });
const unavailable = probe.status === 0 ? null : `the Python pty harness cannot run here (${probe.error ? probe.error.message : probe.stderr.trim() || 'python3 failed'})`;
const skip = unavailable !== null && !required ? { skip: unavailable } : {};

test('the terminal harness can run', skip, () => {
  assert.equal(unavailable, null, `FACTORY_PTY_REQUIRED is set, so a skip is a failure: ${unavailable}`);
});

type Step = { expect: string; send?: string; snapshot?: string[] };
type Result = { exitCode: number; timedOut: boolean; failedStep: number | null; output: string; snapshots: { step: number; files: Record<string, string | null> }[] };

// Everything the installer is allowed to see lives under one directory whose names have spaces in them.
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'factory pty '));
  const paths = { dir, home: join(dir, 'home dir'), project: join(dir, 'my project'), tmp: join(dir, 'tmp dir'), gh: join(dir, 'gh state'), writeLog: join(dir, 'writes.log') };
  for (const p of [paths.home, paths.project, paths.gh, join(dir, 'real tmp')]) mkdirSync(p);
  // TMPDIR is a symlink, as it is on macOS (/var -> /private/var): the bootstrap's checkout is reached through one.
  symlinkSync(join(dir, 'real tmp'), paths.tmp);
  writeFileSync(join(paths.project, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  const env = (extra: Record<string, string> = {}) => ({
    // Built from nothing: no GH_TOKEN, no HOME, no ambient configuration.
    PATH: [join(fixtures, 'pty-bin'), dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    HOME: paths.home, TMPDIR: paths.tmp, TERM: 'xterm', NO_COLOR: '1', LANG: 'en_US.UTF-8',
    NODE_OPTIONS: `--no-warnings --import=${preload}`,
    PTY_GH_DIR: paths.gh, PTY_WRITE_LOG: paths.writeLog, PTY_FACTORY_SRC: root, PTY_FACTORY_SHA: PIN,
    ...extra,
  });
  const secret = (name: string) => (existsSync(join(paths.gh, 'secrets', name)) ? readFileSync(join(paths.gh, 'secrets', name), 'utf8') : null);
  const writes = () => (existsSync(paths.writeLog) ? readFileSync(paths.writeLog, 'utf8').trim() : '');
  const argv = () => (existsSync(join(paths.gh, 'gh-argv.log')) ? readFileSync(join(paths.gh, 'gh-argv.log'), 'utf8') : '');
  function run(command: string[], steps: Step[], opts: { cwd?: string; env?: Record<string, string>; timeout?: number } = {}): Result {
    const scenario = join(paths.dir, 'scenario.json');
    writeFileSync(scenario, JSON.stringify({ argv: command, cwd: opts.cwd ?? paths.project, env: env(opts.env), timeout: opts.timeout ?? 60, steps }));
    const r = spawnSync('python3', ['-I', harness, scenario], { encoding: 'utf8', timeout: 90_000 });
    assert.equal(r.status, 0, `the harness failed: ${r.stderr}`);
    const result = JSON.parse(r.stdout) as Result;
    assert.equal(result.timedOut, false, `the scenario timed out:\n${result.output}`);
    // The terminal never reached a real network: the fetch the CLI used was ours.
    assert.ok(existsSync(`${paths.writeLog}.loaded`), 'the fake GitHub was not loaded into the installer');
    return result;
  }
  return { ...paths, env, run, secret, writes, argv, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const CR = '\r';
// What shows that something was written by the time a prompt appeared: a GitHub request, or a secret handed to gh.
const written = (sb: ReturnType<typeof sandbox>) => [sb.writeLog, join(sb.gh, 'gh-argv.log'), join(sb.gh, 'secrets', 'FACTORY_SIGNING_KEY')];
function assertNothingWritten(files: Record<string, string | null> | undefined, sb: ReturnType<typeof sandbox>, when: string) {
  assert.ok(files, when);
  for (const path of written(sb)) {
    const content = files[path];
    // gh was asked only what the wizard asks before applying anything (who is signed in); never to set a secret.
    assert.ok(content === null || (path.endsWith('gh-argv.log') && !/^secret set/m.test(content ?? '')), `${when}: ${path} holds ${JSON.stringify(content)}`);
  }
}
const wizard = join(root, 'cli', 'wizard-main.ts');
const factory = join(root, 'cli', 'factory.ts');
const direct = (sb: ReturnType<typeof sandbox>) => [process.execPath, '--no-warnings', wizard, '--project', sb.project];

// Accepting every default up to the confirmation.
const PROMPTS = ['Repository \\(owner/name\\)', 'Queue owner', 'Node version', 'Python version', 'Install command', 'Test command', 'Lint command', 'Typecheck command'];
const accept = (): Step[] => PROMPTS.map((expect) => ({ expect, send: CR }));
const CONFIRM = 'Install into this repository\\?';

test('the wizard shows the plan, and writes nothing before the confirmation', skip, () => {
  const sb = sandbox();
  try {
    const r = sb.run(direct(sb), [...accept(), { expect: CONFIRM, snapshot: written(sb), send: `y${CR}` }, { expect: 'Set the Claude token now', snapshot: [sb.writeLog], send: `n${CR}` }]);
    assert.equal(r.failedStep, null, r.output);
    assert.equal(r.exitCode, 0, r.output);
    const [atConfirm, afterwards] = r.snapshots;
    assertNothingWritten(atConfirm?.files, sb, 'when the confirmation appeared');
    assert.equal(atConfirm?.files[sb.writeLog], null, 'no GitHub request had been written');
    assert.match(afterwards?.files[sb.writeLog] ?? '', /POST \/repos\/o\/app\/pulls/);
    assert.match(sb.secret('FACTORY_SIGNING_KEY') ?? '', /^[0-9a-f]{64}$/, 'and after it, the signing key was handed to gh');
    // The concrete plan was on the screen before the question.
    const plan = r.output.slice(0, r.output.indexOf('Install into this repository?'));
    assert.match(plan, /This will:/);
    assert.match(plan, /open a pull request with .*\.github\/factory\.json/);
    assert.match(plan, /generate the FACTORY_SIGNING_KEY secret/);
    // An open install PR is an explicit incomplete result, with no instruction to go live.
    assert.match(r.output, /INCOMPLETE: the factory is not installed yet/);
    assert.match(r.output, /Review and merge: https:\/\/github\.com\/o\/app\/pull\/100/);
    assert.doesNotMatch(r.output, /go live|--body 0/);
  } finally { sb.done(); }
});

test('Ctrl-C and end of input at the confirmation write nothing', skip, () => {
  for (const [key, label] of [['\x03', 'Ctrl-C'], ['\x04', 'end of input']] as const) {
    const sb = sandbox();
    try {
      const r = sb.run(direct(sb), [...accept(), { expect: CONFIRM, send: key }]);
      assert.equal(r.failedStep, null, `${label}: ${r.output}`);
      assert.equal(r.exitCode, 130, `${label}: ${r.output}`);
      assert.match(r.output, /Setup cancelled/);
      assert.equal(sb.writes(), '', `${label}: nothing was written`);
      assert.equal(sb.secret('FACTORY_SIGNING_KEY'), null, `${label}: no secret was set`);
      assert.doesNotMatch(sb.argv(), /^secret set/m, `${label}: gh was never asked to set one`);
    } finally { sb.done(); }
  }
});

test('credentials are handed to gh and never shown, logged or put in an argument', skip, () => {
  const sb = sandbox();
  const token = 'tok-9f3c1d-not-a-real-credential';
  try {
    const r = sb.run(direct(sb), [
      ...accept(),
      { expect: CONFIRM, send: `y${CR}` },
      { expect: 'Set the Claude token now', send: `y${CR}` },
      { expect: 'Generate a token with claude setup-token first', send: `n${CR}` },
      { expect: 'Paste your secret', send: `${token}${CR}` },
      { expect: 'INCOMPLETE' },
    ]);
    assert.equal(r.failedStep, null, r.output);
    assert.equal(r.exitCode, 0, r.output);
    assert.equal(sb.secret('CLAUDE_CODE_OAUTH_TOKEN'), token, 'gh received what was typed');
    const signing = sb.secret('FACTORY_SIGNING_KEY') ?? '';
    assert.match(signing, /^[0-9a-f]{64}$/, 'gh received the generated signing key on stdin');
    for (const [name, value] of [['the token', token], ['the signing key', signing]]) {
      assert.ok(!r.output.includes(value as string), `${name} is not on the screen`);
      assert.ok(!sb.argv().includes(value as string), `${name} is not in gh's arguments`);
      assert.ok(!sb.writes().includes(value as string), `${name} is not in a GitHub request`);
    }
    assert.doesNotMatch(r.output, /Then paste the token at: gh secret set/, 'it does not say the credential is missing');
  } finally { sb.done(); }
});

test('the piped bootstrap still reads its prompts from the terminal, with spaces in every path', skip, () => {
  const sb = sandbox();
  try {
    // curl | bash: the script is bash's stdin, so the prompts can only come from the terminal.
    const piped = ['/bin/bash', '-c', 'cat "$0" | bash -s -- --repo o/app', join(root, 'install.sh')];
    const r = sb.run(piped, [{ expect: 'Downloading agent-factory' }, ...accept(), { expect: CONFIRM, snapshot: written(sb), send: `y${CR}` }, { expect: 'Set the Claude token now', send: `n${CR}` }, { expect: 'INCOMPLETE' }]);
    assert.equal(r.failedStep, null, r.output);
    assert.equal(r.exitCode, 0, r.output);
    assertNothingWritten(r.snapshots[0]?.files, sb, 'through the bootstrap, when the confirmation appeared');
    assert.match(r.output, /Test command \[npm test\]/, 'the project in the directory with spaces was read');
    assert.match(sb.writes(), /POST \/repos\/o\/app\/pulls/);
    assert.deepEqual(readdirSync(sb.tmp), [], 'the temporary checkout in the directory with spaces was removed');
  } finally { sb.done(); }
});

test('Ctrl-C through the piped bootstrap writes nothing and removes its checkout', skip, () => {
  const sb = sandbox();
  try {
    const piped = ['/bin/bash', '-c', 'cat "$0" | bash -s -- --repo o/app', join(root, 'install.sh')];
    const r = sb.run(piped, [...accept(), { expect: CONFIRM, send: '\x03' }]);
    assert.equal(r.failedStep, null, r.output);
    assert.equal(r.exitCode, 130, r.output);
    assert.equal(sb.writes(), '');
    assert.deepEqual(readdirSync(sb.tmp), []);
  } finally { sb.done(); }
});

test('a failed final check exits 1 and prints no activation instructions', skip, () => {
  const sb = sandbox();
  try {
    const r = sb.run(direct(sb), [{ expect: 'Repository \\(owner/name\\)', send: CR }, { expect: CONFIRM, send: `y${CR}` }, { expect: 'Set the Claude token now', send: `n${CR}` }, { expect: 'SETUP NEEDS ATTENTION' }], { env: { PTY_WORLD: 'broken' } });
    assert.equal(r.failedStep, null, r.output);
    assert.equal(r.exitCode, 1, r.output);
    assert.match(r.output, /CLAUDE_CODE_OAUTH_TOKEN secret is missing/);
    assert.doesNotMatch(r.output, /go live|--body 0|Label an issue/);
  } finally { sb.done(); }
});

test('init --plan --json prints one JSON document and changes nothing', skip, () => {
  const sb = sandbox();
  try {
    const command = [process.execPath, '--no-warnings', factory, 'init', '--plan', '--json', '--repo', 'o/app', '--factory', 'o/agent-factory', '--queue', 'alice', '--test', 'npm test'];
    const r = sb.run(command, []);
    assert.equal(r.exitCode, 0, r.output);
    const doc = JSON.parse(r.output.trim());
    assert.equal(doc.status, 'ready');
    assert.equal(doc.plan.repo, 'o/app');
    assert.equal(sb.writes(), '');
    assert.equal(sb.secret('FACTORY_SIGNING_KEY'), null);
  } finally { sb.done(); }
});

test('init --yes with a missing flag exits 2 and says which', skip, () => {
  const sb = sandbox();
  try {
    const command = [process.execPath, '--no-warnings', factory, 'init', '--yes', '--repo', 'o/app', '--factory', 'o/agent-factory', '--queue', 'alice'];
    const r = sb.run(command, []);
    assert.equal(r.exitCode, 2, r.output);
    assert.match(r.output, /--test/);
    assert.equal(sb.writes(), '');
  } finally { sb.done(); }
});

// Keeps `resolve` used for the checkout paths the scenarios build on, and fails loudly if a fixture path moves.
test('the terminal fixtures are where the scenarios expect them', skip, () => {
  for (const f of ['installer-pty.py', 'pty-github.ts', 'pty-bin/gh', 'pty-bin/git', 'pty-bin/claude']) assert.ok(existsSync(resolve(fixtures, f)), f);
});
