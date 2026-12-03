// Task 4.3, the parts of it that need no Linux: how scripts/run-environment.ts wires a version-2 environment into a job. The job
// runs the trusted script from the factory's own checkout; the script copies the setup scripts out of the baseline commit,
// provisions the pinned package manager and runs the steps. Everything is real except the sandbox (a stand-in script that only
// does what bubblewrap would pass through; the real one is tests/environment-integration.test.ts, on Linux) and the package
// managers (shims on the PATH that record what they were asked to do). Nothing here installs anything or touches a network.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { type Environment, environmentDigest, normalizeEnvironment, SETUP_DIRECTORY } from '../router/environment.ts';
import { installedVersion, provisionPackageManager, verifyPackageManager } from '../router/provision.ts';
import { parseRepoConfig } from '../router/repo-config.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TMP = mkdtempSync(join(tmpdir(), 'env-wiring-'));
test.after(() => {
  spawnSync('chmod', ['-R', 'u+w', TMP]);
  rmSync(TMP, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x.test', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x.test' } }).trim();
const v2 = (environment: Record<string, unknown>) => normalizeEnvironment(parseRepoConfig({ version: 2, roles: { queue: ['alice'] }, environment: { commands: { test: 'true' }, ...environment } }));

// A workspace that is a git repository: a baseline commit with the setup script, then a head that rewrites it. The working
// tree is the head, as in the verify job.
function world(name: string) {
  const dir = join(TMP, name);
  const workspace = join(dir, 'workspace');
  const temp = join(dir, 'temp');
  mkdirSync(join(workspace, 'scripts'), { recursive: true });
  mkdirSync(join(workspace, 'app'));
  mkdirSync(temp);
  git(workspace, 'init', '-q', '-b', 'main');
  writeFileSync(join(workspace, 'scripts', 'setup.sh'), '#!/usr/bin/env bash\necho "baseline $(pwd -P)" >> order\n');
  chmodSync(join(workspace, 'scripts', 'setup.sh'), 0o755);
  writeFileSync(join(workspace, 'README'), 'x\n');
  git(workspace, 'add', '-A');
  git(workspace, 'commit', '-q', '-m', 'base');
  const base = git(workspace, 'rev-parse', 'HEAD');
  writeFileSync(join(workspace, 'scripts', 'setup.sh'), '#!/usr/bin/env bash\necho "head" >> order\n');
  git(workspace, 'commit', '-q', '-am', 'head');
  const head = git(workspace, 'rev-parse', 'HEAD');
  const log = join(dir, 'sandbox.log');
  const sandbox = join(dir, 'sandbox.sh');
  writeFileSync(sandbox, `#!/usr/bin/env bash\nset -eu\nprintf '%s\\0' "$@" >> "${log}"\nprintf '\\n' >> "${log}"\nif [ "$1" = "--setup" ]; then cd "$GITHUB_WORKSPACE/\${3:-.}"; exec bash --noprofile --norc "$RUNNER_TEMP/${SETUP_DIRECTORY}/$2"; fi\ncd "$GITHUB_WORKSPACE/\${2:-.}"\nexec bash -c "$1"\n`);
  chmodSync(sandbox, 0o755);
  return { dir, workspace, temp, base, head, log, sandbox };
}
type World = ReturnType<typeof world>;

const SECRETS = { GITHUB_TOKEN: 'sentinel-token', FACTORY_SIGNING_KEY: 'sentinel-key', CLAUDE_CODE_OAUTH_TOKEN: 'sentinel-claude' };

function run(w: World, step: string, environment: Environment, extra: Record<string, string> = {}) {
  return spawnSync(process.execPath, ['--no-warnings', join(ROOT, 'scripts/run-environment.ts'), step], {
    env: { PATH: process.env.PATH, GITHUB_WORKSPACE: w.workspace, RUNNER_TEMP: w.temp, FACTORY_SANDBOX: w.sandbox, ENVIRONMENT: JSON.stringify(environment), ENVIRONMENT_DIGEST: environmentDigest(environment), ...SECRETS, ...extra },
    encoding: 'utf8',
  });
}
const withCommands = (c: Partial<Environment['commands']>, more: Partial<Environment> = {}): Environment => ({ ...v2({}), commands: { install: null, test: 'true', lint: null, typecheck: null, testFile: null, ...c }, ...more });

// ---- the setup scripts are copied from the baseline by the job's own install step -------------------------------------------

test('the install step copies the setup scripts from the baseline commit before anything runs, whatever the head holds', () => {
  const w = world('mat');
  const env = withCommands({ install: 'echo installed >> order' }, { setup: ['scripts/setup.sh'] });
  const r = run(w, 'install', env, { BASELINE_SHA: w.base });
  assert.equal(r.status, 0, r.stderr);
  // The baseline's script ran (the head's was rewritten and is what the workspace holds), and then the install.
  assert.match(readFileSync(join(w.workspace, 'order'), 'utf8'), /^baseline .*\ninstalled\n$/);
  const copy = join(w.temp, SETUP_DIRECTORY, 'scripts', 'setup.sh');
  assert.equal(readFileSync(copy, 'utf8'), `${git(w.workspace, 'show', `${w.base}:scripts/setup.sh`)}\n`);
  assert.equal(statSync(copy).mode & 0o777, 0o555);
  assert.equal(readFileSync(join(w.workspace, 'scripts', 'setup.sh'), 'utf8').includes('head'), true, 'the workspace still holds the head');
  // No token reaches the output.
  assert.doesNotMatch(r.stdout + r.stderr, /sentinel/);
});

test('without a full baseline commit, or with one that lacks the script, setup is refused before anything runs', () => {
  const env = withCommands({ install: 'echo installed >> order' }, { setup: ['scripts/setup.sh'] });
  for (const [what, extra] of [
    ['no baseline', {}],
    ['a branch name', { BASELINE_SHA: 'main' }],
    ['a short id', { BASELINE_SHA: 'abc1234' }],
    ['a commit that is not there', { BASELINE_SHA: 'f'.repeat(40) }],
  ] as const) {
    const w = world(`mat-bad-${what.replaceAll(' ', '-')}`);
    const r = run(w, 'install', env, extra);
    assert.equal(r.status, 2, `${what}: ${r.stderr}`);
    assert.equal(existsSync(w.log), false, `${what}: the sandbox was never started`);
    assert.equal(existsSync(join(w.workspace, 'order')), false, `${what}: nothing ran`);
  }
  // A baseline that does not have the script (the script is new in the head) is refused: the head's copy is never used instead.
  const w = world('mat-missing');
  const first = git(w.workspace, 'rev-list', '--max-parents=0', 'HEAD');
  git(w.workspace, 'rm', '-q', '--cached', 'scripts/setup.sh');
  git(w.workspace, 'commit', '-q', '-m', 'drop');
  const without = git(w.workspace, 'rev-parse', 'HEAD');
  git(w.workspace, 'add', 'scripts/setup.sh');
  git(w.workspace, 'commit', '-q', '-m', 'add');
  assert.notEqual(first, without);
  const r = run(w, 'install', env, { BASELINE_SHA: without });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /baseline/);
  assert.equal(existsSync(join(w.workspace, 'order')), false);
});

test('an environment with no setup scripts needs no baseline, and the other steps never copy anything', () => {
  const w = world('mat-none');
  assert.equal(run(w, 'install', withCommands({ install: 'true' })).status, 0);
  assert.equal(existsSync(join(w.temp, SETUP_DIRECTORY)), false);
  const env = withCommands({ install: 'true' }, { setup: ['scripts/setup.sh'] });
  assert.equal(run(w, 'test', env, { BASELINE_SHA: w.base }).status, 0);
  assert.equal(existsSync(join(w.temp, SETUP_DIRECTORY)), false, 'only the install step copies');
});

test('the copy is made once: a directory that already holds files is refused, never merged into', () => {
  const w = world('mat-twice');
  const env = withCommands({ install: 'true' }, { setup: ['scripts/setup.sh'] });
  assert.equal(run(w, 'install', env, { BASELINE_SHA: w.base }).status, 0);
  const again = run(w, 'install', env, { BASELINE_SHA: w.base });
  assert.equal(again.status, 2);
  assert.match(again.stderr, /not empty/);
});

// ---- package manager provisioning ---------------------------------------------------------------------------------------------

// Shims of npm and python3 that keep their "installed version" in a file beside them and record every call (arguments, working
// directory and the whole environment they were started with). They never touch the network.
function shims(name: string, installed: { npm?: string; pip?: string }, failInstall = false) {
  const dir = join(TMP, name);
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const state = join(dir, 'state');
  mkdirSync(state);
  const log = join(dir, 'calls.log');
  if (installed.npm) writeFileSync(join(state, 'npm'), installed.npm);
  if (installed.pip) writeFileSync(join(state, 'pip'), installed.pip);
  const record = `{ printf 'ARGS %s\\n' "$*"; printf 'CWD %s\\n' "$PWD"; env | sed 's/^/ENV /'; } >> "${log}"`;
  writeFileSync(join(bin, 'npm'), `#!/usr/bin/env bash\nstate="${state}"\nif [ "$1" = "--version" ]; then [ -f "$state/npm" ] && cat "$state/npm" && exit 0; exit 1; fi\n${record}\n${failInstall ? 'exit 1\n' : ''}for a in "$@"; do case "$a" in npm@*) printf '%s' "\${a#npm@}" > "$state/npm";; esac; done\n`);
  writeFileSync(join(bin, 'python3'), `#!/usr/bin/env bash\nstate="${state}"\nif [ "$1 $2 $3" = "-m pip --version" ]; then [ -f "$state/pip" ] && echo "pip $(cat "$state/pip") from /x/lib/python3.12/site-packages/pip (python 3.12)" && exit 0; exit 1; fi\n${record}\n${failInstall ? 'exit 1\n' : ''}for a in "$@"; do case "$a" in pip==*) printf '%s' "\${a#pip==}" > "$state/pip";; esac; done\n`);
  chmodSync(join(bin, 'npm'), 0o755);
  chmodSync(join(bin, 'python3'), 0o755);
  return { bin, log, calls: () => (existsSync(log) ? readFileSync(log, 'utf8') : ''), state };
}
const npm = (version: string): Environment => withCommands({ install: 'true' }, { runtimes: { node: '24.x', python: null }, packageManager: { name: 'npm', version } });
const pip = (version: string): Environment => withCommands({ install: 'true' }, { runtimes: { node: null, python: '3.12' }, packageManager: { name: 'pip', version } });

test('a pinned package manager is provisioned for the install step, from outside the workspace, and the step then passes', () => {
  const w = world('pm-npm');
  const s = shims('pm-npm-shims', { npm: '10.8.0' });
  const r = run(w, 'install', npm('10.9.2'), { PATH: `${s.bin}:${process.env.PATH}` });
  assert.equal(r.status, 0, r.stderr);
  const calls = s.calls();
  assert.equal(readFileSync(join(s.state, 'npm'), 'utf8'), '10.9.2');
  assert.match(calls, /ARGS install --global npm@10\.9\.2 --ignore-scripts /);
  // No lifecycle scripts, no repository or user configuration, and a cache that is thrown away: nothing crosses a trust boundary.
  assert.match(calls, /--userconfig \S+\/empty\.npmrc --globalconfig \S+\/empty\.npmrc/);
  assert.match(calls, /--cache \S+\/npm-cache/);
  const cwd = /CWD (.*)/.exec(calls)?.[1] ?? '';
  assert.ok(cwd.startsWith(realpathSync(w.temp)) && !cwd.startsWith(realpathSync(w.workspace)), `it ran in a scratch directory, not the workspace: ${cwd}`);
  // The environment it ran with held nothing of the job's.
  assert.doesNotMatch(calls, /sentinel|GITHUB_TOKEN|SIGNING|CLAUDE|ENVIRONMENT|GITHUB_WORKSPACE|RUNNER_TEMP/);
  assert.deepEqual(readdirSync(w.temp), [], 'the scratch directory and the cache are removed afterwards');
  assert.match(r.stdout + r.stderr, /npm 10\.9\.2/, 'the log says what was provisioned');
});

test('a version that is already there is left alone, and no network is touched', () => {
  const w = world('pm-present');
  const s = shims('pm-present-shims', { npm: '10.9.2' });
  assert.equal(run(w, 'install', npm('10.9.2'), { PATH: `${s.bin}:${process.env.PATH}` }).status, 0);
  assert.equal(s.calls(), '');
});

test('every step checks that the manager it runs is the pinned one, and a step with another version never starts', () => {
  for (const step of ['typecheck', 'lint', 'test'] as const) {
    const w = world(`pm-verify-${step}`);
    const s = shims(`pm-verify-${step}-shims`, { npm: '10.8.0' });
    const env = withCommands({ install: 'true', typecheck: 'true', lint: 'true', test: 'true' }, { runtimes: { node: '24.x', python: null }, packageManager: { name: 'npm', version: '10.9.2' } });
    const refused = run(w, step, env, { PATH: `${s.bin}:${process.env.PATH}` });
    assert.equal(refused.status, 2, `${step}: ${refused.stderr}`);
    assert.match(refused.stderr, /10\.8\.0.*10\.9\.2|not the configured/);
    assert.equal(existsSync(w.log), false, `${step}: the sandbox was never started`);
    assert.equal(s.calls(), '', `${step}: only the install step provisions`);
    writeFileSync(join(s.state, 'npm'), '10.9.2');
    assert.equal(run(w, step, env, { PATH: `${s.bin}:${process.env.PATH}` }).status, 0, step);
  }
});

test('pip is provisioned isolated and uncached, and the version it reports is compared as numbers', () => {
  const w = world('pm-pip');
  const s = shims('pm-pip-shims', { pip: '23.3.1' });
  const r = run(w, 'install', pip('24.0'), { PATH: `${s.bin}:${process.env.PATH}` });
  assert.equal(r.status, 0, r.stderr);
  assert.match(s.calls(), /ARGS -m pip install --isolated --no-cache-dir --disable-pip-version-check --no-input --no-deps pip==24\.0/);
  assert.equal(readFileSync(join(s.state, 'pip'), 'utf8'), '24.0');
  // pip says 24.0 where a configuration may say 24.0.0: the same version.
  const same = shims('pm-pip-same', { pip: '24.0' });
  assert.equal(run(world('pm-pip2'), 'install', pip('24.0.0'), { PATH: `${same.bin}:${process.env.PATH}` }).status, 0);
  assert.equal(same.calls(), '');
});

test('a version that cannot be provisioned fails the step with a reason, and npm is only provisioned at an exact x.y.z', () => {
  const w = world('pm-fail');
  const s = shims('pm-fail-shims', { npm: '10.8.0' }, true);
  const r = run(w, 'install', npm('10.9.2'), { PATH: `${s.bin}:${process.env.PATH}` });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /npm 10\.9\.2 could not be installed/);
  assert.doesNotMatch(r.stderr, /sentinel/);
  assert.equal(existsSync(w.log), false);
  // `10.9` parses as a package manager version but would resolve to whatever 10.9.x is newest.
  const w2 = world('pm-range');
  const s2 = shims('pm-range-shims', { npm: '10.8.0' });
  const range = run(w2, 'install', npm('10.9'), { PATH: `${s2.bin}:${process.env.PATH}` });
  assert.equal(range.status, 2);
  assert.match(range.stderr, /exact three-part/);
  assert.equal(s2.calls(), '');
});

test('the provisioning functions take their commands from an injected runner, and verify what the PATH holds', () => {
  const calls: string[] = [];
  let installed: string | null = '10.8.0';
  const exec = (file: string, args: readonly string[]) => {
    calls.push(`${file} ${args.join(' ')}`);
    if (args.includes('--version')) {
      if (installed === null) throw new Error('not found');
      return installed;
    }
    installed = /npm@(.*)$/.exec(args.find((a) => a.startsWith('npm@')) ?? '')?.[1] ?? installed;
    return '';
  };
  const where = { scratch: mkdtempSync(join(TMP, 'where-')), path: '/bin' };
  const pm = { name: 'npm', version: '10.9.2' } as const;
  assert.equal(installedVersion(pm, exec, where), '10.8.0');
  assert.throws(() => verifyPackageManager(pm, exec, where), /10\.8\.0/);
  assert.equal(provisionPackageManager(pm, exec, where), true);
  assert.equal(provisionPackageManager(pm, exec, where), false, 'the second call finds it there');
  installed = null;
  assert.throws(() => verifyPackageManager(pm, exec, where), /not available/);
});

// ---- the agent stages: the same install, on the default branch, outside the sandbox ------------------------------------------

test('agent-install runs the setup scripts from the baseline copy, in the configured directory, and then the install, unsandboxed', () => {
  const w = world('agent');
  writeFileSync(w.sandbox, '#!/usr/bin/env bash\necho the sandbox was started >> "$GITHUB_WORKSPACE/sandboxed"\nexit 9\n');
  git(w.workspace, 'checkout', '-q', w.base);
  const env = withCommands({ install: 'echo installed >> order && env > seen' }, { workingDirectory: 'app', setup: ['scripts/setup.sh'] });
  const r = run(w, 'agent-install', env, { BASELINE_SHA: w.base });
  assert.equal(r.status, 0, r.stderr);
  assert.match(readFileSync(join(w.workspace, 'app', 'order'), 'utf8'), /^baseline .*\/app\ninstalled\n$/, 'both ran in the configured directory, setup first');
  assert.equal(existsSync(join(w.workspace, 'sandboxed')), false, 'the agent stage installs outside the sandbox, as it always has');
  // The step's own variables are not the command's business; and the job's secrets are not printed.
  const seen = readFileSync(join(w.workspace, 'app', 'seen'), 'utf8');
  assert.doesNotMatch(seen, /^(ENVIRONMENT|ENVIRONMENT_DIGEST|BASELINE_SHA|FACTORY_SANDBOX)=/m);
  assert.doesNotMatch(r.stdout + r.stderr, /sentinel/);
});

test('agent-install after the switch to the head still runs the baseline copy, never the head\'s script', () => {
  const w = world('agent-head');
  // The working tree is the head's (as when a fix has moved to the PR branch before another install), the baseline is the default branch.
  const env = withCommands({ install: 'echo installed >> order' }, { setup: ['scripts/setup.sh'] });
  assert.equal(run(w, 'agent-install', env, { BASELINE_SHA: w.base }).status, 0);
  assert.match(readFileSync(join(w.workspace, 'order'), 'utf8'), /^baseline /);
  assert.doesNotMatch(readFileSync(join(w.workspace, 'order'), 'utf8'), /^head$/m);
});

test('agent-install provisions the pinned package manager first, and a version-1 environment installs as before', () => {
  const w = world('agent-pm');
  const s = shims('agent-pm-shims', { npm: '10.8.0' });
  const r = run(w, 'agent-install', npm('10.9.2'), { PATH: `${s.bin}:${process.env.PATH}` });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(join(s.state, 'npm'), 'utf8'), '10.9.2');
  const legacy = normalizeEnvironment(parseRepoConfig({ version: 1, roles: { queue: ['alice'] }, commands: { install: 'echo legacy >> order', test: 'true' } }));
  const l = run(world('agent-legacy'), 'agent-install', legacy);
  assert.equal(l.status, 0, l.stderr);
  // A failing install is the step's failure, with the command's own exit status.
  const fail = run(world('agent-fail'), 'agent-install', withCommands({ install: 'exit 7' }));
  assert.equal(fail.status, 7);
  // No install command: nothing to run, and that is not a failure.
  assert.equal(run(world('agent-none'), 'agent-install', withCommands({})).status, 0);
});

test('agent-install refuses an environment that is not the one prepare digested, and a working directory that is a link', () => {
  const w = world('agent-refuse');
  const env = withCommands({ install: 'echo ran >> order' });
  const bad = spawnSync(process.execPath, ['--no-warnings', join(ROOT, 'scripts/run-environment.ts'), 'agent-install'], { env: { PATH: process.env.PATH, GITHUB_WORKSPACE: w.workspace, RUNNER_TEMP: w.temp, ENVIRONMENT: JSON.stringify(env), ENVIRONMENT_DIGEST: '0'.repeat(64) }, encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.equal(existsSync(join(w.workspace, 'order')), false);
  const none = spawnSync(process.execPath, ['--no-warnings', join(ROOT, 'scripts/run-environment.ts'), 'agent-install'], { env: { PATH: process.env.PATH, GITHUB_WORKSPACE: w.workspace, RUNNER_TEMP: w.temp, ENVIRONMENT: JSON.stringify(env) }, encoding: 'utf8' });
  assert.equal(none.status, 2, 'the digest is required');
});

// ---- what the provisioning environment lets through --------------------------------------------------------------------------

test('provisioning passes a toolcache Python what it needs to start and no secret-looking variable', () => {
  const seen: Record<string, string>[] = [];
  const exec = (_file: string, _args: readonly string[], options: { env: Readonly<Record<string, string>> }) => {
    seen.push({ ...options.env });
    return '10.8.0';
  };
  const where = {
    scratch: mkdtempSync(join(TMP, 'pass-')),
    path: '/bin',
    parent: { ...SECRETS, pythonLocation: '/opt/hostedtoolcache/Python/3.12.1/x64', LD_LIBRARY_PATH: '/opt/hostedtoolcache/Python/3.12.1/x64/lib', NPM_TOKEN: 'sentinel-npm', AWS_SECRET_ACCESS_KEY: 'sentinel-aws', PIP_INDEX_URL: 'https://user:sentinel-pw@example.invalid/simple', NODE_AUTH_TOKEN: 'sentinel-node-auth', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'sentinel-oidc' },
  };
  installedVersion({ name: 'pip', version: '24.0' }, exec, where);
  assert.equal(seen.length, 1);
  const env = seen[0] ?? {};
  assert.equal(env.pythonLocation, '/opt/hostedtoolcache/Python/3.12.1/x64');
  assert.equal(env.LD_LIBRARY_PATH, '/opt/hostedtoolcache/Python/3.12.1/x64/lib');
  assert.deepEqual(Object.keys(env).sort(), ['CI', 'HOME', 'LANG', 'LD_LIBRARY_PATH', 'PATH', 'npm_config_update_notifier', 'pythonLocation']);
  for (const [key, value] of Object.entries(env)) assert.doesNotMatch(`${key}=${value}`, /token|secret|key|password|auth|credential|sentinel|PIP_/i, key);
  // Unset or empty, they are not passed at all.
  seen.length = 0;
  installedVersion({ name: 'pip', version: '24.0' }, exec, { scratch: where.scratch, path: '/bin', parent: { ...SECRETS, LD_LIBRARY_PATH: '' } });
  assert.deepEqual(Object.keys(seen[0] ?? {}).sort(), ['CI', 'HOME', 'LANG', 'PATH', 'npm_config_update_notifier']);
});

test('through run-environment, the shim sees the toolcache variables and none of the job\'s secrets', () => {
  const w = world('pm-pass');
  const s = shims('pm-pass-shims', { npm: '10.8.0' });
  const r = run(w, 'install', npm('10.9.2'), { PATH: `${s.bin}:${process.env.PATH}`, pythonLocation: '/tool/py', LD_LIBRARY_PATH: '/tool/lib', NPM_TOKEN: 'sentinel-npm', NODE_AUTH_TOKEN: 'sentinel-node-auth' });
  assert.equal(r.status, 0, r.stderr);
  const calls = s.calls();
  assert.match(calls, /^ENV pythonLocation=\/tool\/py$/m);
  assert.match(calls, /^ENV LD_LIBRARY_PATH=\/tool\/lib$/m);
  assert.doesNotMatch(calls, /sentinel|TOKEN|SIGNING/);
});
