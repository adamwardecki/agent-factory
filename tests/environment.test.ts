// The normalized repository environment and its shared execution helpers (spec section 5): one value that prepare derives
// every workflow command from, a digest that binds it, and a runner that decides each step from the exit status of the
// process the trusted parent ran, never from anything the repository's own commands wrote.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FAILURE_STEPS } from '../router/config.ts';
import { type Environment, environmentDigest, environmentWarnings, normalizeEnvironment, parseEnvironment, runEnvironment, type SandboxRunner } from '../router/environment.ts';
import type { FactoryState } from '../router/markers.ts';
import { outputs } from '../router/prepare.ts';
import { parseRepoConfig } from '../router/repo-config.ts';

const config = parseRepoConfig({
  version: 1,
  roles: { queue: ['alice'] },
  toolchain: { node: '24.x' },
  commands: { install: 'npm ci', typecheck: 'npm run typecheck', lint: 'npm run lint', test: 'npm test', testFile: 'node --test' },
});
const env = normalizeEnvironment(config);

const ROOT = fileURLToPath(new URL('..', import.meta.url));

test('v1 normalizes without behavior change', () => {
  assert.equal(env.workingDirectory, '.');
  assert.equal(env.legacy, true);
  assert.equal(env.commands.test, config.commands.test);
  assert.deepEqual(env.commands, config.commands);
  assert.deepEqual(env.runtimes, { node: '24.x', python: null });
  // Version 1 pins no package manager, so none is invented; it runs the commands the repo wrote.
  assert.equal(env.packageManager, null);
  assert.deepEqual(env.setup, []);
  assert.equal(env.dependencyPolicy, 'unchanged');
  // The value is a copy: changing it cannot reach the config it came from.
  env.commands.test = 'x';
  assert.equal(config.commands.test, 'npm test');
  env.commands.test = 'npm test';
});

const reordered = (e: Environment): Environment => {
  // The same value with every object's keys in the opposite order.
  const flip = (v: unknown): unknown => (Array.isArray(v) ? v.map(flip) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, flip(x)])) : v);
  return flip(e) as Environment;
};

test('the digest does not depend on key order, and changes with any command or runtime', () => {
  assert.notDeepEqual(Object.keys(reordered(env)), Object.keys(env), 'the fixture really reorders');
  assert.equal(environmentDigest(reordered(env)), environmentDigest(env));
  assert.match(environmentDigest(env), /^[0-9a-f]{64}$/);
  // Canonical JSON: keys sorted at every depth, array order kept, no whitespace.
  const small: Environment = {
    workingDirectory: '.',
    runtimes: { node: null, python: '3.13' },
    packageManager: null,
    setup: ['b', 'a'],
    commands: { install: null, test: 't', lint: null, typecheck: null, testFile: null },
    dependencyPolicy: 'unchanged',
    legacy: true,
  };
  const canonical = '{"commands":{"install":null,"lint":null,"test":"t","testFile":null,"typecheck":null},"dependencyPolicy":"unchanged","legacy":true,"packageManager":null,"runtimes":{"node":null,"python":"3.13"},"setup":["b","a"],"workingDirectory":"."}';
  assert.equal(environmentDigest(small), createHash('sha256').update(canonical).digest('hex'));
  const base = environmentDigest(env);
  const variants: [string, Environment][] = [
    ['test command', { ...env, commands: { ...env.commands, test: 'npm run test:ci' } }],
    ['install command', { ...env, commands: { ...env.commands, install: null } }],
    ['node runtime', { ...env, runtimes: { ...env.runtimes, node: '22.x' } }],
    ['python runtime', { ...env, runtimes: { ...env.runtimes, python: '3.13' } }],
    ['working directory', { ...env, workingDirectory: 'app' }],
    ['setup', { ...env, setup: ['./setup.sh'] }],
    ['legacy', { ...env, legacy: false }],
  ];
  for (const [what, changed] of variants) assert.notEqual(environmentDigest(changed), base, what);
});

type Call = { step: string; command: string; cwd: string };
// A runner that records what it was asked and answers from a table of exit codes.
function recording(exits: Record<string, number> = {}): { runner: SandboxRunner; calls: Call[] } {
  const calls: Call[] = [];
  const runner: SandboxRunner = async (input) => {
    calls.push(input);
    return { exitCode: exits[input.step] ?? 0, durationMs: 7 };
  };
  return { runner, calls };
}
const names = (r: { step: string; status: string }[]) => r.map((x) => `${x.step}:${x.status}`);

test('install is one step; the checks run typecheck, lint, then test, each in the working directory', async () => {
  const a = recording();
  assert.deepEqual(names(await runEnvironment(env, 'install', a.runner)), ['Install:passed']);
  assert.deepEqual(a.calls, [{ step: 'Install', command: 'npm ci', cwd: '.' }]);
  const b = recording();
  const results = await runEnvironment({ ...env, workingDirectory: 'app' }, 'checks', b.runner);
  assert.deepEqual(names(results), ['Typecheck:passed', 'Lint:passed', 'Test:passed']);
  assert.deepEqual(
    b.calls.map((c) => [c.step, c.command, c.cwd]),
    [['Typecheck', 'npm run typecheck', 'app'], ['Lint', 'npm run lint', 'app'], ['Test', 'npm test', 'app']],
  );
  assert.deepEqual(results.map((r) => [r.exitCode, r.durationMs]), [[0, 7], [0, 7], [0, 7]]);
  // The names are the ones the router classifies a failed run by.
  assert.deepEqual(results.map((r) => r.step), [FAILURE_STEPS.typecheck, FAILURE_STEPS.lint, FAILURE_STEPS.test]);
});

test('an unset install, typecheck or lint is skipped without running anything; test is required', async () => {
  const bare: Environment = { ...env, commands: { install: null, typecheck: null, lint: null, test: 'make test', testFile: null } };
  const a = recording();
  assert.deepEqual(await runEnvironment(bare, 'install', a.runner), [{ step: 'Install', status: 'skipped', exitCode: null, durationMs: 0 }]);
  assert.deepEqual(names(await runEnvironment(bare, 'checks', a.runner)), ['Typecheck:skipped', 'Lint:skipped', 'Test:passed']);
  assert.deepEqual(a.calls.map((c) => c.step), ['Test']);
  // A test command that is missing proves nothing, so it cannot pass.
  const noTest = recording();
  const [t] = await runEnvironment({ ...bare, commands: { ...bare.commands, test: '' } }, 'checks', noTest.runner).then((r) => r.slice(2));
  assert.equal(t?.status, 'failed');
  assert.equal(noTest.calls.length, 0);
});

test('the first failure stops the phase: later steps are skipped and never run', async () => {
  const a = recording({ Lint: 3 });
  const results = await runEnvironment(env, 'checks', a.runner);
  assert.deepEqual(names(results), ['Typecheck:passed', 'Lint:failed', 'Test:skipped']);
  assert.equal(results[1]?.exitCode, 3);
  assert.equal(results[2]?.exitCode, null);
  assert.deepEqual(a.calls.map((c) => c.step), ['Typecheck', 'Lint']);
  // A runner that throws (the process could not start) is a failed step, not a crash that loses the earlier results.
  const boom: SandboxRunner = async ({ step }) => {
    if (step === 'Lint') throw new Error('spawn failed');
    return { exitCode: 0, durationMs: 1 };
  };
  assert.deepEqual(names(await runEnvironment(env, 'checks', boom)), ['Typecheck:passed', 'Lint:failed', 'Test:skipped']);
});

test('one named step can be run alone, which is how the workflow keeps a job step per check', async () => {
  const a = recording();
  assert.deepEqual(names(await runEnvironment(env, 'checks', a.runner, ['Lint'])), ['Lint:passed']);
  assert.deepEqual(a.calls.map((c) => c.step), ['Lint']);
});

test('a legacy pip install warns about reproducibility and still passes otherwise passing checks', async () => {
  const pip = normalizeEnvironment(parseRepoConfig({ version: 1, roles: { queue: ['alice'] }, toolchain: { python: '3.13' }, commands: { install: 'pip install -r requirements.txt', test: 'pytest' } }));
  const { runner } = recording();
  const results = [...(await runEnvironment(pip, 'install', runner)), ...(await runEnvironment(pip, 'checks', runner))];
  assert.deepEqual(names(results), ['Install:passed', 'Typecheck:skipped', 'Lint:skipped', 'Test:passed']);
  const warnings = environmentWarnings(pip);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? '', /not reproducible/);
  // A hash-checked install, a different manager or a non-legacy environment makes no such claim.
  assert.deepEqual(environmentWarnings({ ...pip, commands: { ...pip.commands, install: 'pip install --require-hashes -r requirements.txt' } }), []);
  assert.deepEqual(environmentWarnings(env), []);
  assert.deepEqual(environmentWarnings({ ...pip, legacy: false, commands: { ...pip.commands, install: 'pip install --require-hashes -r requirements.txt' } }), [], 'a frozen version-2 install says nothing');
  // Version 2 promises a frozen install, so a passing setup verification of one that is not is told so (the dependency policy rejects every run).
  const unfrozen = environmentWarnings({ ...pip, legacy: false });
  assert.equal(unfrozen.length, 1);
  assert.match(unfrozen[0] ?? '', /frozen install/);
  assert.match(unfrozen[0] ?? '', /require-hashes/);
  for (const install of ['python -m pip install -r r.txt', '.venv/bin/pip3 install -e .', 'python -m venv .venv && .venv/bin/pip install -r requirements.txt']) {
    assert.equal(environmentWarnings({ ...pip, commands: { ...pip.commands, install } }).length, 1, install);
  }
});

test('the trusted parent re-validates the value it was handed before running anything', () => {
  assert.deepEqual(parseEnvironment(JSON.stringify(env)), env);
  assert.deepEqual(parseEnvironment(JSON.stringify(reordered(env))), env);
  const bad = (change: (e: Record<string, unknown>) => void, why: RegExp) => {
    const e = JSON.parse(JSON.stringify(env)) as Record<string, unknown>;
    change(e);
    assert.throws(() => parseEnvironment(JSON.stringify(e)), why);
  };
  const cmds = (e: Record<string, unknown>) => e.commands as Record<string, unknown>;
  assert.throws(() => parseEnvironment('not json'), /environment/);
  assert.throws(() => parseEnvironment('[]'), /environment/);
  bad((e) => {
    e.extra = 1;
  }, /unknown field/);
  bad((e) => {
    e.workingDirectory = '/etc';
  }, /workingDirectory/);
  for (const dir of ['..', 'a/../..', '../x', '', '-rf', 'a\nb', 'a\\b']) {
    bad((e) => {
      e.workingDirectory = dir;
    }, /workingDirectory/);
  }
  bad((e) => {
    cmds(e).test = 'npm test\nrm -rf /';
  }, /commands\.test/);
  bad((e) => {
    cmds(e).test = '';
  }, /commands\.test/);
  bad((e) => {
    cmds(e).lint = 5;
  }, /commands\.lint/);
  bad((e) => {
    e.dependencyPolicy = 'update';
  }, /dependencyPolicy/);
  bad((e) => {
    e.legacy = 'yes';
  }, /legacy/);
  bad((e) => {
    e.runtimes = { node: '24.x\n', python: null };
  }, /runtimes\.node/);
  bad((e) => {
    e.setup = 'x';
  }, /setup/);
  bad((e) => {
    e.packageManager = { name: 'yarn', version: '1' };
  }, /packageManager/);
  bad((e) => {
    delete e.commands;
  }, /commands/);
});

const SHA = (c: string) => c.repeat(40);
const state: FactoryState = { stage: 'ci', since: '2026-11-09T11:00:00Z', round: 1, attempts: 0, runs: [], pr: 51, gatedSha: SHA('a'), attempt: 'mhs1abc' };
const prepared = { attempt: 'mhs1abc', defaultBranch: 'main', baseSha: SHA('b'), branchSha: SHA('a'), state };

test('prepare derives every workflow command and runtime from the normalized value', () => {
  for (const workflow of ['verify', 'build', 'fix'] as const) {
    const o = outputs({ ...prepared, workflow, state: { ...state, stage: workflow === 'build' ? 'building' : workflow === 'fix' ? 'fixing' : 'ci' } }, config);
    assert.deepEqual(parseEnvironment(o.environment ?? ''), env, workflow);
    assert.equal(o['environment-digest'], environmentDigest(env), workflow);
    assert.equal(o.node, env.runtimes.node, workflow);
    assert.equal(o.python, '', workflow);
    assert.doesNotMatch(o.environment ?? '', /\n/);
  }
  const verify = outputs({ ...prepared, workflow: 'verify' }, config);
  assert.deepEqual({ install: verify.install, typecheck: verify.typecheck, lint: verify.lint, test: verify.test }, { install: env.commands.install, typecheck: env.commands.typecheck, lint: env.commands.lint, test: env.commands.test });
  // A plan runs no repository code, so it carries no install to run.
  assert.equal(outputs({ ...prepared, workflow: 'plan', state: { ...state, stage: 'planning' } }, config).install, '');
});

// run-environment.ts: the trusted parent that the verify job calls once per step.
const TMP = mkdtempSync(join(tmpdir(), 'run-env-'));
test.after(() => rmSync(TMP, { recursive: true, force: true }));

// A stand-in for scripts/sandboxed.sh (bubblewrap is Linux-only): it records the arguments it was given and runs the
// command in the working directory, with this process's environment, as the real one would with its own.
function world(name: string): { workspace: string; log: string; sandbox: string } {
  const dir = join(TMP, name);
  const workspace = join(dir, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const log = join(dir, 'argv.log');
  const sandbox = join(dir, 'sandbox.sh');
  writeFileSync(sandbox, `#!/usr/bin/env bash\nset -eu\nprintf '%s\\0' "$@" >> "${log}"\nprintf '\\n' >> "${log}"\ncd "$GITHUB_WORKSPACE/\${2:-.}"\nexec bash -c "$1"\n`);
  chmodSync(sandbox, 0o755);
  return { workspace, log, sandbox };
}

function run(w: { workspace: string; sandbox: string }, step: string, environment: unknown, extra: Record<string, string> = {}) {
  const e: NodeJS.ProcessEnv = { PATH: process.env.PATH, GITHUB_WORKSPACE: w.workspace, FACTORY_SANDBOX: w.sandbox, ...extra };
  if (environment !== undefined) e.ENVIRONMENT = typeof environment === 'string' ? environment : JSON.stringify(environment);
  // The workflows always pass prepare's digest; a test that is not about the digest passes the matching one.
  if (typeof environment === 'object' && environment !== null && !('ENVIRONMENT_DIGEST' in extra)) e.ENVIRONMENT_DIGEST = environmentDigest(environment as Environment);
  return spawnSync(process.execPath, ['--no-warnings', join(ROOT, 'scripts/run-environment.ts'), step], { env: e, encoding: 'utf8' });
}
const withCommands = (commands: Partial<Environment['commands']>, more: Partial<Environment> = {}): Environment => ({ ...env, commands: { ...env.commands, ...commands }, ...more });

test('the script runs one step through the sandbox as an argument array, and passes on the exit status', () => {
  const w = world('status');
  const ok = run(w, 'test', withCommands({ test: 'echo hello; echo 42 > answer' }));
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(readFileSync(join(w.workspace, 'answer'), 'utf8').trim(), '42');
  // The command is one argument, with the working directory as the second, and nothing else.
  assert.equal(readFileSync(w.log, 'utf8'), 'echo hello; echo 42 > answer\0.\0\n');
  const failed = run(w, 'test', withCommands({ test: 'exit 7' }));
  assert.equal(failed.status, 7, 'the step fails with the command\'s own exit status');
  const inDir = world('dir');
  mkdirSync(join(inDir.workspace, 'app'));
  assert.equal(run(inDir, 'test', withCommands({ test: 'pwd > where' }, { workingDirectory: 'app' })).status, 0);
  assert.equal(existsSync(join(inDir.workspace, 'app', 'where')), true, 'the command ran in the configured directory');
});

test('a file the command writes cannot declare a step passed', () => {
  const w = world('forged');
  // The command fabricates every file a success could be read from, then fails.
  const r = run(w, 'test', withCommands({ test: 'echo passed > results.json; echo passed > status; echo 0 > exitcode; exit 1' }));
  assert.equal(r.status, 1);
  assert.doesNotMatch(r.stdout + r.stderr, /passed/);
  // And one that exits 0 is a pass whatever it printed.
  assert.equal(run(w, 'test', withCommands({ test: 'echo FAILED >&2' })).status, 0);
});

test('an unset optional step is skipped with a notice and the sandbox is never started', () => {
  const w = world('skip');
  const r = run(w, 'lint', withCommands({ lint: null }));
  assert.equal(r.status, 0);
  assert.match(r.stdout + r.stderr, /Lint/);
  assert.equal(existsSync(w.log), false);
  // Test is required: a value without one is refused, not skipped.
  assert.notEqual(run(w, 'test', withCommands({ test: '' })).status, 0);
  assert.equal(existsSync(w.log), false);
});

test('every install-ish command is checked for an unpinned pip install, whatever the shell form', () => {
  const base = withCommands({ install: 'npm ci' });
  const warns = (e: Environment) => environmentWarnings(e).length;
  for (const install of ['pip3.11 install -r r.txt', '(pip install -r r.txt)', "bash -c 'pip install -r r.txt'", 'sh -c "pip3 install x"', 'cd app && pip2.7 install x', 'python -m pip install x', '.venv/bin/pip3.12 install -e .']) {
    assert.equal(warns({ ...base, commands: { ...base.commands, install } }), 1, install);
  }
  // Setup commands are install-ish too, and each is judged on its own: one hashed install does not vouch for another.
  assert.equal(warns({ ...base, setup: ['pip install x'] }), 1, 'a setup command');
  assert.equal(warns({ ...base, commands: { ...base.commands, install: 'pip install --require-hashes -r r.txt' }, setup: ['pip install x'] }), 1, 'hashed install, unhashed setup');
  assert.equal(warns({ ...base, commands: { ...base.commands, install: 'pip install x' }, setup: ['pip install x', 'pip install y'] }), 1, 'said once');
  for (const install of ['pip install --require-hashes -r r.txt', 'npm ci', 'echo pipeline install', 'mypipx install x', 'pip list']) {
    assert.equal(warns({ ...base, commands: { ...base.commands, install } }), 0, install);
  }
});

test('a legacy pip install is reported as a warning by the install step, and does not fail it', () => {
  const w = world('warning');
  const pip = withCommands({ install: 'echo pip install -r requirements.txt' }, { runtimes: { node: null, python: '3.13' } });
  const r = run(w, 'install', pip);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /::warning::.*not reproducible/);
  assert.doesNotMatch(run(w, 'test', pip).stdout, /::warning::/, 'said once, by the install');
});

test('the script fails closed however it is reached: through a link or a path with a space, a failing command still fails', () => {
  const w = world('entry');
  const linked = join(TMP, 'with space');
  symlinkSync(join(ROOT, 'scripts'), linked);
  // import.meta.url is the real path and argv[1] the one given; a guard comparing them would skip main() and exit 0.
  for (const script of [join(linked, 'run-environment.ts'), join(ROOT, 'scripts', '..', 'scripts', 'run-environment.ts')]) {
    const r = spawnSync(process.execPath, ['--no-warnings', script, 'test'], { env: { PATH: process.env.PATH, GITHUB_WORKSPACE: w.workspace, FACTORY_SANDBOX: w.sandbox, ENVIRONMENT: JSON.stringify(withCommands({ test: 'exit 1' })), ENVIRONMENT_DIGEST: environmentDigest(withCommands({ test: 'exit 1' })) }, encoding: 'utf8' });
    assert.equal(r.status, 1, `${script}: ${r.stderr}`);
    assert.match(r.stderr, /Test failed/);
  }
});

test('the script refuses a step name, an environment or a digest it does not recognise, before running anything', () => {
  const w = world('refuse');
  const matching = withCommands({ lint: 'true' });
  for (const [what, r] of [
    ['an unknown step', run(w, 'deploy', env)],
    ['a step with a path in it', run(w, '../test', env)],
    ['no environment', run(w, 'test', undefined)],
    ['an environment that is not JSON', run(w, 'test', '{')],
    ['an environment with a second command smuggled in', run(w, 'test', withCommands({ test: 'a\nb' }))],
    ['a digest that does not match', run(w, 'test', env, { ENVIRONMENT_DIGEST: 'f'.repeat(64) })],
    ['an empty digest', run(w, 'test', env, { ENVIRONMENT_DIGEST: '' })],
    ['no digest at all', run(w, 'test', JSON.stringify(env))],
    ['a digest that is not a digest', run(w, 'test', env, { ENVIRONMENT_DIGEST: 'x' })],
    ['an escaping directory', run(w, 'test', withCommands({}, { workingDirectory: '../x' }))],
  ] as const) {
    assert.notEqual(r.status, 0, what);
    assert.equal(existsSync(w.log), false, `${what}: nothing ran`);
  }
  assert.equal(run(w, 'lint', matching, { ENVIRONMENT_DIGEST: environmentDigest(matching) }).status, 0, 'the matching digest is accepted');
  // A working directory that is a symlink out of the workspace is an escape too.
  const outside = join(TMP, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, join(w.workspace, 'link'));
  const r = run(w, 'test', withCommands({ test: 'touch escaped' }, { workingDirectory: 'link' }));
  assert.notEqual(r.status, 0);
  assert.equal(existsSync(join(outside, 'escaped')), false);
});

// scripts/sandboxed.sh itself, with a bubblewrap that only prints its arguments.
function sandboxScript(name: string) {
  const dir = join(TMP, name);
  const bin = join(dir, 'bin');
  const workspace = join(dir, 'ws');
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(workspace, 'packages', 'app'), { recursive: true });
  mkdirSync(join(dir, 'temp'));
  writeFileSync(join(bin, 'bwrap'), '#!/bin/sh\nfor a in "$@"; do printf \'%s\\n\' "$a"; done\n');
  chmodSync(join(bin, 'bwrap'), 0o755);
  const call = (...args: string[]) =>
    spawnSync('bash', [join(ROOT, 'scripts/sandboxed.sh'), ...args], { env: { PATH: `${bin}:${process.env.PATH}`, HOME: join(dir, 'home'), GITHUB_WORKSPACE: workspace, RUNNER_TEMP: join(dir, 'temp') }, encoding: 'utf8' });
  return { call, workspace, dir };
}

test('sandboxed.sh runs in the workspace as before, and in a relative directory inside it when told to', () => {
  const s = sandboxScript('sandboxed');
  const plain = s.call('npm test');
  assert.equal(plain.status, 0, plain.stderr);
  const argv = plain.stdout.split('\n');
  assert.equal(argv[argv.indexOf('--chdir') + 1], s.workspace);
  assert.deepEqual(argv.slice(-3, -1), ['-c', 'npm test']);
  const dot = s.call('npm test', '.').stdout.split('\n');
  assert.equal(dot[dot.indexOf('--chdir') + 1], s.workspace);
  const sub = s.call('npm test', 'packages/app').stdout.split('\n');
  assert.equal(sub[sub.indexOf('--chdir') + 1], join(s.workspace, 'packages', 'app'));
  assert.deepEqual(sub.slice(-3, -1), ['-c', 'npm test']);
  // What follows the command's own name must stay one argument, whatever it holds.
  assert.equal(s.call('echo "$HOME"; $(x)').stdout.split('\n').slice(-2, -1)[0], 'echo "$HOME"; $(x)');
});

test('sandboxed.sh refuses a directory that is absolute, climbs, is missing or leaves the workspace through a link', () => {
  const s = sandboxScript('sandboxed-bad');
  mkdirSync(join(s.dir, 'elsewhere'));
  symlinkSync(join(s.dir, 'elsewhere'), join(s.workspace, 'link'));
  for (const dir of ['/etc', '..', 'packages/../..', '../ws', '-x', 'packages\napp', 'nothing-here', 'link', '']) {
    const r = s.call('npm test', dir);
    assert.notEqual(r.status, 0, JSON.stringify(dir));
    assert.equal(r.stdout, '', `${JSON.stringify(dir)}: bubblewrap was never started`);
  }
  assert.equal(s.call('npm test', 'a', 'b').status, 2, 'at most a command and a directory');
  assert.equal(s.call().status, 2);
});
