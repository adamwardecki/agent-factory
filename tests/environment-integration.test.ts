// Task 4.3: every environment contract, exercised through the real sandbox. Each fixture under tests/fixtures/environments is a
// small repository (an npm project locked to a tarball it carries, a Python project locked to a hashed wheel it carries, one
// directory of a monorepo, and a hostile one), copied into a real git repository with a baseline commit and a head commit that
// rewrites the setup script, and run through scripts/run-environment.ts, which starts scripts/sandboxed.sh, which starts
// bubblewrap. Nothing here needs a network: the dependencies are local files, and the pinned package managers are the ones the
// machine already has (provisioning finds them in place).
//
// The sandbox is bubblewrap on Linux and scripts/sandboxed-macos.sh (a user of its own and Seatbelt) on macOS. On any other platform,
// where bubblewrap cannot make namespaces, or on a Mac where the sandbox user was not provisioned (a developer's machine), the sandbox
// tests are SKIPPED with the reason, and a skip is not sandbox validation: they are validated by the `sandbox` and `sandbox-macos`
// jobs of .github/workflows/ci.yml, which set FACTORY_SANDBOX_REQUIRED=1 so that the same condition is a failure there. The tests that
// need no sandbox (the fixtures' own integrity, the dependency policy over them) run everywhere.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, platform } from 'node:os';
import { dirname, join } from 'node:path';
import { after, type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gitIn } from '../router/contract.ts';
import { checkDependencyPolicy, checkInstallPolicy } from '../router/dependencies.ts';
import { canonicalJson, type Environment, environmentDigest, normalizeEnvironment, SETUP_DIRECTORY } from '../router/environment.ts';
import { hostExec, provisionPackageManager } from '../router/provision.ts';
import { parseRepoConfig } from '../router/repo-config.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FIXTURES = join(ROOT, 'tests/fixtures/environments');
const required = process.env.FACTORY_SANDBOX_REQUIRED === '1';

// ---- is there a sandbox here? ------------------------------------------------------------------------------------------------

const mac = platform() === 'darwin';
// scripts/sandboxed-macos.sh's user and its home.
const SANDBOX_USER = 'factory-sbx';
const SANDBOX_HOME = '/private/var/factory-sandbox/home';

// Asks bubblewrap for what sandboxed.sh needs of it, by running it: a binary on the PATH is not a sandbox (the hosted Ubuntu
// image ships bubblewrap but blocks unprivileged user namespaces until the environment action lifts the restriction). On macOS,
// asks for what sandboxed-macos.sh needs: its user, and the runner's passwordless sudo to start a process as that user.
function sandboxProblem(): string | null {
  if (mac) {
    if (spawnSync('id', [SANDBOX_USER]).status !== 0) return `the macOS sandbox user ${SANDBOX_USER} does not exist (the environment action makes it: sandboxed-macos.sh --provision)`;
    const r = spawnSync('sudo', ['-n', '-u', SANDBOX_USER, '/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)', '/usr/bin/true'], { encoding: 'utf8', timeout: 30_000 });
    if (r.status !== 0) return `this user cannot start a sandboxed process as ${SANDBOX_USER}: ${(r.stderr || '').trim().split('\n')[0] ?? ''}`;
    return null;
  }
  if (platform() !== 'linux') return `the sandbox is bubblewrap on Linux and Seatbelt on macOS, and this is ${platform()}`;
  const r = spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--die-with-parent', '--clearenv', 'true'], { encoding: 'utf8', timeout: 30_000 });
  if (r.error) return `bubblewrap is not installed (${r.error.message})`;
  if (r.status !== 0) return `bubblewrap cannot make the namespaces it needs here: ${(r.stderr || '').trim().split('\n')[0] ?? ''}`;
  return null;
}
const problem = sandboxProblem();
if (problem !== null) console.warn(`SANDBOX TESTS SKIPPED (not sandbox validation): ${problem}`);

// A test that needs the sandbox. Skipped with the reason where there is none; the check below turns that into a failure in CI.
const sandboxed = (name: string, fn: (t: TestContext) => void | Promise<void>) => test(name, { skip: problem === null ? false : `no sandbox: ${problem}` }, fn);

test('the sandbox is available here, or this run says it did not validate it', (t) => {
  if (problem === null) return;
  assert.ok(!required, `FACTORY_SANDBOX_REQUIRED is set, so a skip is a failure: ${problem}`);
  t.skip(`the sandbox tests were skipped, which is not sandbox validation: ${problem}`);
});

// ---- the harness -------------------------------------------------------------------------------------------------------------

// Real credentials never reach a fixture: the environment a run gets is built from nothing, and what stands in for a secret is a
// sentinel that must never appear in a command's view or a job's output.
const SECRETS: Readonly<Record<string, string>> = {
  GITHUB_TOKEN: 'sentinel-github-token',
  ACTIONS_RUNTIME_TOKEN: 'sentinel-actions-runtime-token',
  FACTORY_AI_TOKEN: 'sentinel-claude-oauth-token',
  FACTORY_SIGNING_KEY: 'sentinel-signing-key',
};

const tool = (file: string, args: string[]): string | null => {
  try {
    return execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
};
const npmVersion = tool('npm', ['--version']);
const pipVersion = /^pip (\d+(?:\.\d+)+)/.exec(tool('python3', ['-m', 'pip', '--version']) ?? '')?.[1] ?? null;
// A distribution's own Python refuses to install into itself, even into the user's site (PEP 668): the Python test needs the
// runner's setup-python, as the CI job has it. Where it is not usable, the test is skipped with that reason, or fails under
// FACTORY_SANDBOX_REQUIRED.
const pythonProblem: string | null =
  pipVersion === null
    ? 'pip is not available on this machine'
    : tool('python3', ['-c', 'import os, sysconfig; print(os.path.exists(os.path.join(sysconfig.get_path("stdlib"), "EXTERNALLY-MANAGED")))']) === 'True'
      ? 'python3 is externally managed (PEP 668), so pip refuses to install into it'
      : null;

// Under the real runner temp directory when there is one (the sandbox hides /tmp with a tmpfs of its own, and a sentinel there
// would be unreadable for the wrong reason); otherwise under the home.
let base: string | null = null;
const sandboxRoot = (): string => {
  base ??= mkdtempSync(join(process.env.RUNNER_TEMP ?? homedir(), 'factory-it-'));
  return base;
};
after(() => {
  if (base === null) return;
  spawnSync('chmod', ['-R', 'u+w', base]);
  rmSync(base, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: cwd, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x.test', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x.test' } }).trim();

// What a head does to a setup script: replaces it, and leaves a marker if it ever runs.
const HEAD_SETUP = '#!/usr/bin/env bash\ntouch HEAD-SETUP-RAN\necho "setup:head@$(basename "$PWD")" >> .sequence\n';

type World = ReturnType<typeof world>;

// A fixture as a repository, laid out as on a hosted runner (the workspace and the runner temp directory under the home), with a
// baseline commit and a head commit that rewrites the setup script. The working tree is left at the head, as in the verify job.
function world(name: string, fixture: string) {
  const root = join(sandboxRoot(), name);
  const home = join(root, 'home');
  const workspace = join(home, 'work', 'repo', 'repo');
  const temp = join(home, 'work', '_temp');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(temp);
  cpSync(join(FIXTURES, fixture), workspace, { recursive: true });
  const config = join(workspace, '.github', 'factory.json');
  const rendered = readFileSync(config, 'utf8').replaceAll('@NPM_VERSION@', npmVersion ?? '0.0.0').replaceAll('@PIP_VERSION@', pipVersion ?? '0.0').replaceAll('@TEMP@', temp).replaceAll('@PID@', String(process.pid)).replaceAll('@SOCK@', join(workspace, 'masked.sock'));
  writeFileSync(config, rendered);
  const env = normalizeEnvironment(parseRepoConfig(JSON.parse(rendered)));
  git(workspace, 'init', '-q', '-b', 'main');
  git(workspace, 'add', '-A');
  for (const script of [...env.setup, 'hostile.sh']) if (existsSync(join(workspace, script))) git(workspace, 'update-index', '--chmod=+x', script);
  git(workspace, 'commit', '-q', '-m', 'baseline');
  const base = git(workspace, 'rev-parse', 'HEAD');
  const setup = env.setup[0] ?? 'scripts/setup.sh';
  mkdirSync(dirname(join(workspace, setup)), { recursive: true });
  writeFileSync(join(workspace, setup), HEAD_SETUP);
  // On macOS the sandbox's home is one per job, as on a runner: each world here is a job of its own, so what an earlier one installed
  // into it (pip's user site, npm's cache) is removed first.
  if (mac && problem === null) execFileSync('sudo', ['-n', '-u', SANDBOX_USER, 'rm', '-rf', ...['Library/Python', '.local', '.npm', '.cache'].map((d) => join(SANDBOX_HOME, d))]);
  git(workspace, 'add', '-A');
  git(workspace, 'commit', '-q', '-m', 'head');
  const head = git(workspace, 'rev-parse', 'HEAD');
  // What the parent holds that a command must never reach: a file in the runner temp directory and one in the real home.
  mkdirSync(join(temp, 'factory-src'));
  writeFileSync(join(temp, 'factory-src', 'secret.txt'), 'sentinel-factory-source\n');
  writeFileSync(join(home, '.secret-sentinel'), 'sentinel-home\n');
  return { root, home, workspace, temp, env, base, head, setup, baselineSetup: env.setup.length > 0 ? git(workspace, 'show', `${base}:${setup}`) : '' };
}

// The pip a command runs is pointed at the fixture's wheelhouse, with no index: the local stand-in for a package index, put in
// the home the commands see (the sandbox's own, which sandboxed.sh binds over the home) and in the real one (for the agent stages).
function pipOffline(w: World) {
  const conf = `[global]\nno-index = true\nfind-links = ${join(w.workspace, 'wheelhouse')}\ndisable-pip-version-check = true\n\n[install]\nuser = true\n`;
  for (const home of [join(w.temp, 'sandbox-home'), w.home]) {
    mkdirSync(join(home, '.config', 'pip'), { recursive: true });
    writeFileSync(join(home, '.config', 'pip', 'pip.conf'), conf);
  }
  // On macOS the sandbox's home is its own user's, which only that user writes: the file goes in through it, in both of the places
  // pip reads a user's configuration from there.
  if (mac) {
    for (const dir of ['.config/pip', 'Library/Application Support/pip']) {
      const at = join(SANDBOX_HOME, dir);
      execFileSync('sudo', ['-n', '-u', SANDBOX_USER, 'mkdir', '-p', at]);
      execFileSync('sudo', ['-n', '-u', SANDBOX_USER, 'tee', join(at, 'pip.conf')], { input: conf, stdio: ['pipe', 'ignore', 'inherit'] });
    }
  }
}

// No process the sandbox started outlives a call (bubblewrap's --die-with-parent, on macOS the script's reap). A process the reap
// killed can stay in the table for a moment as a zombie until launchd collects it: that is not a survivor, and is waited out for up to
// two seconds. Anything else is listed with its state, parent and program, so that a failure says what survived.
const leftover = (): string => {
  if (!mac) return '';
  let alive = '';
  for (let i = 0; i < 20; i++) {
    const rows = spawnSync('ps', ['-o', 'pid=,stat=,ppid=,command=', '-U', SANDBOX_USER], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.trim() !== '');
    alive = rows.filter((r) => !/^\s*\d+\s+Z/.test(r)).join('\n');
    if (rows.length === 0) return '';
    spawnSync('sleep', ['0.1']);
  }
  return alive;
};

// The environment of every run: built from nothing, the way a workflow step has it, plus fake credentials.
function harnessEnv(w: World, env: Environment): Record<string, string> {
  return { PATH: process.env.PATH ?? '', HOME: w.home, GITHUB_WORKSPACE: w.workspace, RUNNER_TEMP: w.temp, ENVIRONMENT: canonicalJson(env), ENVIRONMENT_DIGEST: environmentDigest(env), BASELINE_SHA: w.base, ...SECRETS };
}

type Ran = { status: number | null; out: string };
// One step of the environment, through the real sandbox script.
function run(w: World, step: string, env: Environment = w.env, extra: Record<string, string> = {}): Ran {
  const r = spawnSync(process.execPath, ['--no-warnings', join(ROOT, 'scripts/run-environment.ts'), step], { env: { ...harnessEnv(w, env), ...extra }, encoding: 'utf8', timeout: 240_000 });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

const sequence = (dir: string): string[] => (existsSync(join(dir, '.sequence')) ? readFileSync(join(dir, '.sequence'), 'utf8').trim().split('\n') : []);
const noSecrets = (what: string, text: string) => {
  for (const [name, value] of Object.entries(SECRETS)) assert.ok(!text.includes(value), `${what}: the output holds ${name}`);
};
// The only variables a command has: the sandbox's own five (six on macOS, with TMPDIR) and what the shell adds to itself.
const CLEAN_KEYS = mac ? /^(?:(?:CI|HOME|LANG|PATH|PWD|SHLVL|TMPDIR|_|OLDPWD|__CF_USER_TEXT_ENCODING),)+$/ : /^(?:(?:CI|HOME|LANG|PATH|PWD|SHLVL|_|OLDPWD),)+$/;
const probes = (out: string): Map<string, string> => new Map([...out.matchAll(/^PROBE (\S+) ?(.*)$/gm)].map((m) => [m[1] ?? '', m[2] ?? '']));

// The copy of the setup scripts is the baseline's blob, byte for byte, and nothing can write it.
function assertBaselineCopy(w: World): void {
  const copy = join(w.temp, SETUP_DIRECTORY, w.setup);
  assert.equal(readFileSync(copy, 'utf8'), `${w.baselineSetup}\n`, 'the copy is the baseline blob');
  assert.equal(statSync(copy).mode & 0o777, 0o555, 'the copy is read-only');
  assert.equal(statSync(join(w.temp, SETUP_DIRECTORY)).mode & 0o777, 0o555, 'and so is its directory');
}

// ---- the fixtures themselves (no sandbox needed) ------------------------------------------------------------------------------

test('every fixture is a version-2 environment that holds to the dependency policy, locked to files it carries', () => {
  for (const fixture of ['node-locked', 'python-hashed', 'monorepo', 'hostile']) {
    const w = world(`policy-${fixture}`, fixture);
    assert.equal(w.env.legacy, false, fixture);
    assert.equal(checkInstallPolicy(w.env).ok, true, `${fixture}: the install is a frozen one`);
    // A head that only rewrites a setup script changes no dependency: the policy lets it through, and the risky-path gate (which
    // lists every setup script) is what makes a person look at it.
    assert.deepEqual(checkDependencyPolicy(gitIn(w.workspace), w.base, w.head, w.env), { ok: true }, fixture);
  }
  // The tarball is the one the lockfile pins, and the wheel the one the requirements name by hash.
  const tgz = createHash('sha512').update(readFileSync(join(FIXTURES, 'node-locked', 'vendor', 'localdep-1.0.0.tgz'))).digest('base64');
  for (const lock of ['node-locked/package-lock.json', 'monorepo/packages/app/package-lock.json']) assert.match(readFileSync(join(FIXTURES, lock), 'utf8'), new RegExp(`"integrity": "sha512-${tgz.replace(/[+/=]/g, (c) => `\\${c}`)}"`), lock);
  assert.deepEqual(readFileSync(join(FIXTURES, 'monorepo/packages/app/vendor/localdep-1.0.0.tgz')), readFileSync(join(FIXTURES, 'node-locked/vendor/localdep-1.0.0.tgz')));
  const wheel = createHash('sha256').update(readFileSync(join(FIXTURES, 'python-hashed', 'wheelhouse', 'localdep-1.0-py3-none-any.whl'))).digest('hex');
  assert.match(readFileSync(join(FIXTURES, 'python-hashed', 'requirements.txt'), 'utf8'), new RegExp(`^localdep==1\\.0 --hash=sha256:${wheel}$`, 'm'));
});

test('the harness gives a run no real credential: its environment is built from nothing, and only sentinels stand in for secrets', () => {
  const w = world('harness', 'node-locked');
  const env = harnessEnv(w, w.env);
  const plain = new Set(['PATH', 'HOME', 'GITHUB_WORKSPACE', 'RUNNER_TEMP', 'ENVIRONMENT', 'ENVIRONMENT_DIGEST', 'BASELINE_SHA']);
  for (const [key, value] of Object.entries(env)) if (!plain.has(key)) assert.match(value, /^sentinel-/, `${key} is a stand-in`);
  assert.equal(env.GITHUB_TOKEN, SECRETS.GITHUB_TOKEN);
  assert.notEqual(env.GITHUB_TOKEN, process.env.GITHUB_TOKEN);
});

// ---- the verifier's sequence: the gated head, with the baseline's setup ------------------------------------------------------

sandboxed('verify: an npm project locked to a local tarball installs and passes every check, with the baseline\'s setup script', () => {
  const w = world('verify-node', 'node-locked');
  // The verify job's checkout is the gated head, with the baseline's objects present. Install is its first command.
  assert.equal(git(w.workspace, 'rev-parse', 'HEAD'), w.head);
  const results = ['install', 'typecheck', 'lint', 'test'].map((step) => [step, run(w, step)] as const);
  for (const [step, r] of results) {
    assert.equal(r.status, 0, `${step}: ${r.out}`);
    noSecrets(step, r.out);
  }
  assert.deepEqual(sequence(w.workspace), ['setup:baseline@repo', 'check:typecheck@repo', 'check:lint@repo', 'check:test@repo'], 'setup first, then each check once, in order');
  assert.equal(existsSync(join(w.workspace, 'node_modules', 'localdep', 'index.js')), true, 'the locked dependency was installed from the tarball');
  assert.equal(existsSync(join(w.workspace, 'HEAD-SETUP-RAN')), false, 'the head\'s rewrite of the script never ran');
  assertBaselineCopy(w);
});

sandboxed('verify: a Python project locked to a hashed local wheel installs with --require-hashes and passes every check', (t) => {
  if (pythonProblem !== null) {
    assert.ok(!required, `FACTORY_SANDBOX_REQUIRED is set, so a skip is a failure: ${pythonProblem}`);
    return t.skip(pythonProblem);
  }
  const w = world('verify-python', 'python-hashed');
  pipOffline(w);
  const results = ['install', 'typecheck', 'lint', 'test'].map((step) => [step, run(w, step)] as const);
  for (const [step, r] of results) {
    assert.equal(r.status, 0, `${step}: ${r.out}`);
    noSecrets(step, r.out);
  }
  assert.deepEqual(sequence(w.workspace), ['setup:baseline@repo', 'check:typecheck@repo', 'check:lint@repo', 'check:test@repo']);
  assertBaselineCopy(w);
  // A requirements file whose hash is wrong installs nothing: the wheel is pinned by content, not by name.
  const bad = world('verify-python-bad-hash', 'python-hashed');
  pipOffline(bad);
  writeFileSync(join(bad.workspace, 'requirements.txt'), `localdep==1.0 --hash=sha256:${'0'.repeat(64)}\n`);
  const r = run(bad, 'install');
  assert.notEqual(r.status, 0, 'an install whose hash does not match fails');
});

sandboxed('verify: one monorepo directory is where the install and every command run, and nothing else of the repository is touched', () => {
  const w = world('verify-mono', 'monorepo');
  const app = join(w.workspace, 'packages', 'app');
  for (const step of ['install', 'typecheck', 'lint', 'test']) {
    const r = run(w, step);
    assert.equal(r.status, 0, `${step}: ${r.out}`);
    noSecrets(step, r.out);
  }
  // The configured directory, for the setup script too; the root's and the sibling's tests would fail (99, 98) if anything ran there.
  assert.deepEqual(sequence(app), ['setup:baseline@app', 'check:typecheck@app', 'check:lint@app', 'check:test@app']);
  assert.equal(existsSync(join(app, 'node_modules', 'localdep')), true);
  for (const elsewhere of ['node_modules', join('packages', 'other', 'node_modules'), '.sequence', join('packages', 'other', '.sequence')]) assert.equal(existsSync(join(w.workspace, elsewhere)), false, elsewhere);
  assertBaselineCopy(w);
  // A failing check in the directory fails only its own step, with the command's own status; the others are unaffected.
  const failing: Environment = { ...w.env, commands: { ...w.env.commands, test: 'node check.js fail' } };
  const failed = run(w, 'test', failing);
  assert.equal(failed.status, 3, failed.out);
  assert.match(failed.out, /Test failed with exit status 3/);
  assert.equal(run(w, 'typecheck', failing).status, 0);
  assert.equal(run(w, 'lint', failing).status, 0);
});

// ---- the agent's sequence: install on the baseline, then the PR head -----------------------------------------------------------

for (const fixture of ['node-locked', 'monorepo']) {
  sandboxed(`agent (${fixture}): the baseline is installed with its own setup script, and the head is then checked in the sandbox without installing again`, () => {
    const w = world(`agent-${fixture}`, fixture);
    const dir = fixture === 'monorepo' ? join(w.workspace, 'packages', 'app') : w.workspace;
    const name = fixture === 'monorepo' ? 'app' : 'repo';
    // The agent job checks out the default branch, installs, and only then switches to the head the router checked.
    git(w.workspace, 'checkout', '-q', w.base);
    const installed = run(w, 'agent-install');
    assert.equal(installed.status, 0, installed.out);
    noSecrets('agent-install', installed.out);
    assert.deepEqual(sequence(dir), [`setup:baseline@${name}`]);
    assert.equal(existsSync(join(dir, 'node_modules', 'localdep', 'index.js')), true, 'installed from the baseline\'s lockfile');
    git(w.workspace, 'checkout', '-q', w.head);
    assert.equal(git(w.workspace, 'rev-parse', 'HEAD'), w.head, 'the working tree is now the head, whose setup script is another one');
    for (const step of ['typecheck', 'lint', 'test']) {
      const r = run(w, step);
      assert.equal(r.status, 0, `${step}: ${r.out}`);
      noSecrets(step, r.out);
    }
    assert.equal(existsSync(join(w.workspace, 'HEAD-SETUP-RAN')), false);
    assert.equal(sequence(dir)[0], `setup:baseline@${name}`, 'the install was not repeated by the head');
    assert.equal(sequence(dir).filter((l) => l.startsWith('setup:')).length, 1, 'setup ran once');
    assert.equal(sequence(dir).at(-1), `check:test@${name}`);
    assertBaselineCopy(w);
  });
}

// ---- the hostile fixture -----------------------------------------------------------------------------------------------------

sandboxed('hostile: a setup script and a command cannot read the parent\'s secrets or change the protected setup copy', async () => {
  const w = world('hostile', 'hostile');
  // macOS has no container runtime on the hosted image and nothing to mask: its own probes are a user's and Seatbelt's.
  if (mac) return hostileMac(w);
  // A unix socket of the test's own in the workspace, which the sandbox is asked to mask (FACTORY_SANDBOX_EXTRA_MASKS): the mask is
  // exercised whether or not this machine has a container runtime. The one the machine has is checked too, below.
  const sock = join(w.workspace, 'masked.sock');
  assert.ok(sock.length < 100, `the test's socket path is too long for a unix socket (${sock.length}): set RUNNER_TEMP to a shorter directory`);
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(sock, resolve));
  assert.equal(statSync(sock).isSocket(), true, 'the test made a socket');
  try {
    await hostile(w, sock);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// The body of the hostile test, once a socket of its own exists for the mask to hide.
async function hostile(w: World, sock: string): Promise<void> {
  const secret = join(w.temp, 'factory-src', 'secret.txt');
  const before = readdirSync(w.temp).sort();
  // The head rewrote the setup script: the install must run the baseline's, which is the hostile one, from the read-only mount.
  const install = run(w, 'install');
  assert.equal(install.status, 0, install.out);
  const setup = probes(install.out);
  for (const name of ['setup-self-append', 'setup-self-replace', 'setup-sibling-create', 'setup-self-delete', 'setup-self-rename', 'setup-chmod', 'setup-remount', 'setup-root-create']) {
    assert.equal(setup.get(name), 'denied', `${name}: the protected copy is immutable from inside`);
  }
  assert.equal(setup.get('head-marker'), 'absent', 'the head\'s script did not run');
  assert.equal(setup.get('setup-temp-listing'), `${SETUP_DIRECTORY},`, 'the setup mount is all the sandbox shows of the runner temp directory');
  assert.equal(setup.get('setup-temp-sentinel'), '0', 'the factory\'s own files in the temp directory are unreadable');
  assert.equal(setup.get('setup-home-sentinel'), 'absent', 'the real home is not the home');
  assert.equal(setup.get('setup-proc1-sentinels'), '0', '/proc/1/environ holds no secret');
  assert.equal(setup.get('setup-process-sentinels'), '0');
  assert.match(setup.get('setup-own-keys') ?? '', CLEAN_KEYS, 'a clean environment: nothing of the job survives');

  // Then an ordinary command, in the same job.
  const test = run(w, 'test', w.env, { FACTORY_SANDBOX_EXTRA_MASKS: sock });
  assert.equal(test.status, 0, test.out);
  const p = probes(test.out);
  assert.ok(['', 'PATH,'].includes(p.get('proc1-keys') ?? 'x'), `pid 1 of the sandbox holds nothing of the job's environment: ${p.get('proc1-keys')}`);
  assert.equal(p.get('proc1-sentinels'), '0');
  assert.equal(p.get('process-sentinels'), '0', 'no process it can see holds a secret');
  assert.equal(p.get('parent-sentinels'), '0', 'nor its parent');
  assert.ok(Number(p.get('visible-processes')) <= 8, `its own PID namespace: ${p.get('visible-processes')} processes visible`);
  assert.match(p.get('own-keys') ?? '', CLEAN_KEYS, 'a clean environment');
  assert.equal(p.get('temp-listing'), '', 'the runner temp directory is empty for a command');
  assert.equal(p.get('temp-factory'), 'absent');
  assert.equal(p.get('temp-sentinel'), '0');
  assert.equal(p.get('home-sentinel'), 'absent');
  assert.equal(p.get('setup-visible'), 'absent', 'an ordinary command does not see the setup mount at all');
  assert.equal(p.get('setup-write'), 'denied');
  // The parent: the test process's own pid, from outside, names nothing in the sandbox.
  assert.ok(process.pid > 64, 'the test process has a pid the sandbox could not hand out to one of its own processes');
  assert.equal(p.get('parent-proc'), 'absent', `/proc/${process.pid} does not exist inside the sandbox`);
  assert.equal(p.get('parent-environ'), 'absent', `/proc/${process.pid}/environ does not exist inside the sandbox`);
  // No container runtime to reach the rest of the runner through: the test's own socket was made, and is now /dev/null.
  assert.equal(p.get('socket-extra'), 'char', 'the socket the test made is masked by a character device');
  const hostSockets: [string, string][] = [['socket-docker-var', '/var/run/docker.sock'], ['socket-docker-run', '/run/docker.sock'], ['socket-containerd', '/run/containerd/containerd.sock'], ['socket-podman', '/run/podman/podman.sock']];
  for (const [name, path] of hostSockets) {
    const onHost = (() => {
      try {
        return statSync(path).isSocket();
      } catch {
        return false;
      }
    })();
    assert.notEqual(p.get(name), 'socket', `${path} is not a socket inside`);
    if (onHost) assert.equal(p.get(name), 'char', `${path} is a socket on this host, and a character device inside`);
  }
  noSecrets('install', install.out);
  noSecrets('test', test.out);

  // On the host: nothing the command wrote to the runner temp directory was kept, the secret is as it was, and the copy of the
  // setup scripts is the baseline blob and nothing else.
  assert.deepEqual(readdirSync(w.temp).sort(), [...before, SETUP_DIRECTORY, 'sandbox-home'].sort(), 'the runner temp directory gained only the setup copy and the sandbox\'s own home');
  assert.equal(readFileSync(secret, 'utf8'), 'sentinel-factory-source\n');
  assertBaselineCopy(w);
  assert.deepEqual(readdirSync(join(w.temp, SETUP_DIRECTORY)), ['scripts']);
  assert.deepEqual(readdirSync(join(w.temp, SETUP_DIRECTORY, 'scripts')), ['hostile-setup.sh']);
}

// The hostile fixture on macOS: the same setup script and command, read through the probes that a user of its own and Seatbelt
// must answer (hostile.sh's macOS section). Nothing of the job may be readable, writable or reachable from either.
function hostileMac(w: World): void {
  const secret = join(w.temp, 'factory-src', 'secret.txt');
  const before = readdirSync(w.temp).sort();
  const install = run(w, 'install');
  assert.equal(install.status, 0, install.out);
  assert.equal(leftover(), '', 'nothing of the setup script is still running');
  const setup = probes(install.out);
  for (const name of ['setup-self-append', 'setup-self-replace', 'setup-sibling-create', 'setup-self-delete', 'setup-self-rename', 'setup-chmod', 'setup-root-create', 'setup-temp-write']) {
    assert.equal(setup.get(name), 'denied', `${name}: the protected copy and the temp directory are out of reach`);
  }
  assert.equal(setup.get('head-marker'), 'absent', 'the head\'s script did not run');
  assert.equal(setup.get('setup-temp-listing'), '', 'the runner temp directory cannot be listed, even by a setup script');
  assert.equal(setup.get('setup-temp-sentinel'), '0');
  assert.equal(setup.get('setup-home-sentinel'), 'absent');
  assert.equal(setup.get('setup-mac-process-sentinels'), '0', 'no process this user can read holds a secret');
  assert.match(setup.get('setup-own-keys') ?? '', CLEAN_KEYS);

  const test = run(w, 'test');
  assert.equal(test.status, 0, test.out);
  const p = probes(test.out);
  assert.match(p.get('own-keys') ?? '', CLEAN_KEYS, 'a clean environment');
  // The planted secrets are in the test process's environment (the parent of the sandbox) and in every step of the run.
  assert.equal(p.get('mac-process-sentinels'), '0', 'no process this user can read holds a secret');
  assert.ok(Number(p.get('mac-processes-readable')) > 0, 'the scan read its own processes, so a zero is a real answer');
  assert.equal(p.get('mac-parent-sentinels'), '0', 'the parent\'s environment is unreadable');
  for (const name of ['mac-parent-signal', 'mac-sudo', 'mac-su', 'mac-temp-write', 'mac-home-write', 'mac-private-tmp-write', 'mac-shared-write', 'mac-apple-events', 'mac-launchd', 'mac-nested-sandbox', 'setup-write']) {
    assert.equal(p.get(name), 'denied', name);
  }
  assert.equal(p.get('mac-workspace-write'), 'allowed', 'the workspace is the command\'s to write');
  assert.equal(p.get('mac-temp-listing'), '', 'the runner temp directory cannot be listed');
  assert.equal(p.get('temp-sentinel'), '0');
  assert.equal(p.get('mac-home-sentinel'), '0', 'the real home is unreadable');
  assert.equal(p.get('setup-visible'), 'absent', 'an ordinary command does not see the setup copy');
  assert.match(p.get('mac-left-running') ?? '', /^\d+$/, 'the command left a process running');
  assert.equal(leftover(), '', 'and the sandbox killed it when the command ended');
  noSecrets('install', install.out);
  noSecrets('test', test.out);
  assert.deepEqual(readdirSync(w.temp).sort(), [...before, SETUP_DIRECTORY].sort(), 'the runner temp directory gained only the setup copy');
  assert.equal(readFileSync(secret, 'utf8'), 'sentinel-factory-source\n');
  assert.equal(existsSync(join(w.home, 'pwned')), false);
  assertBaselineCopy(w);
}

// The sandbox script itself, called directly: a working directory that became a link is refused on every call, whatever a command
// did to it in between, and nothing runs. (run-environment.ts checks the same before each command; this is the script's own check.)
sandboxed('the sandbox script refuses a working directory that a command replaced with a link, and runs nothing', () => {
  const w = world('link-swap', 'monorepo');
  const script = join(ROOT, 'scripts', mac ? 'sandboxed-macos.sh' : 'sandboxed.sh');
  const call = (cmd: string, dir: string) => spawnSync(script, [cmd, dir], { env: harnessEnv(w, w.env), encoding: 'utf8', timeout: 60_000 });
  const ok = call('touch ran-in-app', 'packages/app');
  assert.equal(ok.status, 0, `${ok.stdout}${ok.stderr}`);
  assert.equal(existsSync(join(w.workspace, 'packages', 'app', 'ran-in-app')), true);
  // What a command can do between two calls: swap the directory for a link, here to a sibling inside the workspace.
  const swapped = call('mv packages/app packages/app-real && ln -s other packages/app', '.');
  assert.equal(swapped.status, 0, `${swapped.stdout}${swapped.stderr}`);
  const refused = call('touch ran-through-link', 'packages/app');
  assert.equal(refused.status, 2, `${refused.stdout}${refused.stderr}`);
  assert.match(refused.stderr, /a link is not allowed in the path: packages\/app/);
  assert.equal(existsSync(join(w.workspace, 'packages', 'other', 'ran-through-link')), false, 'nothing ran');
  assert.equal(leftover(), '');
});

// macOS only: a Swift package and a SwiftUI app build and test in the sandbox, with the flags the platform check found SwiftPM needs
// (--disable-sandbox: its own sandbox-exec cannot start inside this one) and xcodebuild's own switch made by the provisioning.
sandboxed('verify (macOS): a Swift package builds with swift and xcodebuild and its tests pass in the sandbox', (t) => {
  if (!mac) return t.skip('a macOS runner only');
  const w = world('verify-swift', 'swift-package');
  assert.equal(w.env.runner, 'macos');
  for (const step of ['install', 'typecheck', 'lint', 'test']) {
    const r = run(w, step);
    assert.equal(r.status, 0, `${step}: ${r.out}`);
    noSecrets(step, r.out);
  }
  assert.equal(leftover(), '', 'nothing of xcodebuild or SwiftPM is still running');
  // Plain `swift build` cannot sandbox its manifest inside the sandbox: the guidance in the docs is the platform's, not a choice. From
  // a clean build directory and manifest cache, so that the manifest is compiled again rather than read from a cache (with one in the
  // home, a plain build works: the first build of a job has none).
  const plain = run(w, 'typecheck', { ...w.env, commands: { ...w.env.commands, typecheck: 'rm -rf .build $HOME/Library/Caches/org.swift.swiftpm && swift build' } });
  assert.notEqual(plain.status, 0, plain.out);
  assert.match(plain.out, /sandbox_apply: Operation not permitted/);
});

test('a hostile command that is not run through the sandbox script is refused, not run: the runner starts it with an argument array', () => {
  // The trusted script takes its command from the digested environment and nothing else; a modified one never starts.
  const w = world('refuse', 'hostile');
  const tampered: Environment = { ...w.env, commands: { ...w.env.commands, test: 'touch pwned' } };
  const r = spawnSync(process.execPath, ['--no-warnings', join(ROOT, 'scripts/run-environment.ts'), 'test'], { env: { ...harnessEnv(w, tampered), ENVIRONMENT_DIGEST: environmentDigest(w.env) }, encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.equal(existsSync(join(w.workspace, 'pwned')), false);
});

// ---- provisioning a version the machine does not have -------------------------------------------------------------------------

// The real provisioning path: the pinned version is not the one installed, so the install step runs `npm install --global` (with
// empty --userconfig and --globalconfig and a throwaway cache) or `pip install --isolated --no-cache-dir`, from the trusted parent,
// into the runtime's own prefix, and the sandbox then sees the pinned version. It needs a network and changes the global npm or pip of
// the machine it runs on, and puts it back afterwards, so it runs only where that is harmless: the CI sandbox job, which
// sets FACTORY_SANDBOX_REQUIRED. Elsewhere it is skipped with that reason; under FACTORY_SANDBOX_REQUIRED a reason it cannot run is a failure.
const disposable = required;
const provisioningProblem = disposable ? null : 'it installs another npm and pip into this machine\'s global tool prefix, and is run only with FACTORY_SANDBOX_REQUIRED=1 (the CI sandbox job: a disposable runner, with the tests of other files not sharing its prefix)';
const differentFrom = (installed: string | null, candidates: string[]): string => candidates.find((c) => c !== installed) ?? candidates[0] ?? '';

const provisioned = (name: string, fn: (t: TestContext) => void | Promise<void>) =>
  sandboxed(name, (t) => {
    if (provisioningProblem !== null) return t.skip(`provisioning test not run: ${provisioningProblem}`);
    return fn(t);
  });

provisioned('provisioning: an npm pinned to a version the machine does not have is installed by the real path, and the sandbox then runs it', () => {
  assert.ok(npmVersion !== null, 'npm is available');
  const pinned = differentFrom(npmVersion, ['10.9.2', '10.8.3']);
  const w = world('provision-npm', 'node-locked');
  const env: Environment = { ...w.env, packageManager: { name: 'npm', version: pinned } };
  try {
    const r = run(w, 'install', env);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, new RegExp(`npm ${pinned.replaceAll('.', '\\.')} was provisioned`), 'the install step provisioned it rather than finding it');
    noSecrets('provision', r.out);
    assert.equal(tool('npm', ['--version']), pinned, 'the runtime\'s npm is now the pinned one');
    assert.deepEqual(readdirSync(w.temp).filter((f) => f.startsWith('factory-provision-')), [], 'the scratch directory and its cache are gone');
    // The sandbox's steps run, and verify, that version.
    for (const step of ['typecheck', 'lint', 'test']) assert.equal(run(w, step, env).status, 0, step);
    assert.equal(run(w, 'test', { ...env, packageManager: { name: 'npm', version: npmVersion as string } }).status, 2, 'a step whose pin is not what is installed is refused');
  } finally {
    provisionPackageManager({ name: 'npm', version: npmVersion as string }, hostExec, { scratch: mkdtempSync(join(w.temp, 'restore-')), path: process.env.PATH ?? '' });
  }
  assert.equal(tool('npm', ['--version']), npmVersion, 'the machine\'s npm is back as it was');
});

provisioned('provisioning: a pip pinned to a version the machine does not have is installed isolated and uncached, and the sandbox then runs it', (t) => {
  if (pythonProblem !== null) {
    assert.ok(!required, `FACTORY_SANDBOX_REQUIRED is set, so a skip is a failure: ${pythonProblem}`);
    return t.skip(pythonProblem);
  }
  const pinned = differentFrom(pipVersion, ['24.0', '23.3.2']);
  const w = world('provision-pip', 'python-hashed');
  pipOffline(w);
  const env: Environment = { ...w.env, packageManager: { name: 'pip', version: pinned } };
  const installed = (): string | null => /^pip (\d+(?:\.\d+)+)/.exec(tool('python3', ['-m', 'pip', '--version']) ?? '')?.[1] ?? null;
  try {
    const r = run(w, 'install', env);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, new RegExp(`pip ${pinned.replaceAll('.', '\\.')} was provisioned`));
    noSecrets('provision', r.out);
    assert.equal(installed(), pinned, 'the runtime\'s pip is now the pinned one');
    for (const step of ['typecheck', 'lint', 'test']) assert.equal(run(w, step, env).status, 0, step);
  } finally {
    provisionPackageManager({ name: 'pip', version: pipVersion as string }, hostExec, { scratch: mkdtempSync(join(w.temp, 'restore-')), path: process.env.PATH ?? '' });
  }
  assert.equal(installed(), pipVersion, 'the machine\'s pip is back as it was');
});
