// The dependency policy (spec section 5, Task 4.2): `unchanged`. Every test builds a real git repository, so the gate reads
// what git says (trees, blobs, modes, merge bases) and not what a fake would have it say. Nothing here runs a package manager
// or a setup file: the policy only reads manifests as data.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { BOT_EMAIL, BOT_NAME } from '../router/config.ts';
import { ContractError, checkBundle, gitIn } from '../router/contract.ts';
import { checkDependencyPolicy, type DependencyVerdict } from '../router/dependencies.ts';
import { type Environment, frozenInstallProblems } from '../router/environment.ts';
import { riskyFiles } from '../router/globs.ts';
import type { FactoryState } from '../router/markers.ts';
import { dependencyGate, fetchMissing, releaseOrReject } from '../router/prepare.ts';
import { collect, type Files, type PublishInput } from '../router/publish.ts';
import { parseRepoConfig } from '../router/repo-config.ts';

const TMP = mkdtempSync(join(tmpdir(), 'dependencies-'));
test.after(() => rmSync(TMP, { recursive: true, force: true }));

const ENV: Environment = {
  workingDirectory: '.',
  runtimes: { node: '24.x', python: '3.12' },
  packageManager: null,
  setup: [],
  commands: { install: 'npm install', test: 'npm test', lint: null, typecheck: null, testFile: null },
  dependencyPolicy: 'unchanged',
  legacy: true,
};
const v2 = (install: string | null, over: Partial<Environment> = {}): Environment => ({ ...ENV, legacy: false, commands: { ...ENV.commands, install }, ...over });
const NPM_V2 = v2('npm ci');
const PIP_V2 = v2('pip install --require-hashes -r requirements.txt');

const HASH = (c: string) => `--hash=sha256:${c.repeat(64)}`;
const PINNED = `requests==2.32.3 ${HASH('a')}\n`;
const PKG = (extra: Record<string, unknown> = {}) => `${JSON.stringify({ name: 'app', version: '1.0.0', scripts: { test: 'node --test' }, dependencies: { left: '^1.0.0' }, ...extra }, null, 2)}\n`;

type Files_ = Record<string, string | null | { link: string }>;
let counter = 0;

// A repository with a base commit and one commit per entry of `commits`; each is applied on top of the previous one (null
// deletes a file). `branch` returns to a commit's tree so a second line of history can start from it.
function world(base: Files_, ...commits: Files_[]) {
  const dir = join(TMP, `repo-${++counter}`);
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_NAME: BOT_NAME, GIT_AUTHOR_EMAIL: BOT_EMAIL, GIT_COMMITTER_NAME: BOT_NAME, GIT_COMMITTER_EMAIL: BOT_EMAIL },
    }).trim();
  git('init', '-q', '-b', 'main');
  const apply = (files: Files_) => {
    for (const [path, content] of Object.entries(files)) {
      const abs = join(dir, path);
      if (content === null) {
        rmSync(abs, { force: true });
        continue;
      }
      mkdirSync(dirname(abs), { recursive: true });
      rmSync(abs, { force: true });
      if (typeof content === 'object') symlinkSync(content.link, abs);
      else writeFileSync(abs, content);
    }
  };
  const commit = (files: Files_, message: string) => {
    apply(files);
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const baseSha = commit(base, 'base');
  const shas = commits.map((c, i) => commit(c, `c${i + 1}`));
  return { dir, git, run: gitIn(dir), commit, base: baseSha, head: shas[shas.length - 1] ?? baseSha, shas, apply };
}

const check1 = (w: ReturnType<typeof world>, env: Environment = ENV, head = w.head, base = w.base): DependencyVerdict => checkDependencyPolicy(w.run, base, head, env);
const blocked = (v: DependencyVerdict): { paths: string[]; reason: string } => {
  assert.equal(v.ok, false, 'expected the policy to reject');
  if (v.ok) throw new Error('unreachable');
  return v;
};

// ---- npm manifests ---------------------------------------------------------------------------------------------------------

test('an unchanged repository, and a head equal to its base, pass', () => {
  const w = world({ 'package.json': PKG(), 'package-lock.json': '{}\n', 'requirements.txt': PINNED });
  assert.deepEqual(check1(w), { ok: true });
  assert.deepEqual(check1(w, NPM_V2), { ok: true });
});

test('npm scripts-only change follows risk gate', () => {
  const w = world({ 'package.json': PKG() }, { 'package.json': PKG({ scripts: { test: 'node --test --watch', postinstall: 'node setup.js' }, description: 'now with words' }) });
  assert.equal(checkDependencyPolicy(w.run, w.base, w.head, ENV).ok, true, 'a script change is the risky-path gate\'s to judge, not this one\'s');
  assert.equal(checkDependencyPolicy(w.run, w.base, w.head, NPM_V2).ok, true);
});

test('re-ordering or re-indenting a manifest is not a change', () => {
  const reordered = `${JSON.stringify({ dependencies: { left: '^1.0.0' }, scripts: { test: 'node --test' }, version: '1.0.0', name: 'app' })}\n`;
  const w = world({ 'package.json': PKG() }, { 'package.json': reordered });
  assert.equal(check1(w).ok, true);
});

test('every dependency or resolution field of a manifest blocks when it differs', () => {
  const fields: [string, unknown][] = [
    ['dependencies', { left: '^2.0.0' }],
    ['devDependencies', { tool: '1.0.0' }],
    ['optionalDependencies', { opt: '1.0.0' }],
    ['peerDependencies', { peer: '*' }],
    ['peerDependenciesMeta', { peer: { optional: true } }],
    ['overrides', { left: '1.0.0' }],
    ['resolutions', { left: '1.0.0' }],
    ['workspaces', ['packages/*']],
    ['bundleDependencies', ['left']],
    ['bundledDependencies', ['left']],
    ['dependenciesMeta', { left: { injected: true } }],
    ['pnpm', { overrides: { left: '1.0.0' } }],
    ['packageManager', 'npm@11.0.0'],
    ['engines', { node: '>=99' }],
    ['volta', { node: '99.0.0' }],
    ['bin', { tool: './evil.js' }],
    ['directories', { bin: 'evil' }],
    ['publishConfig', { registry: 'http://evil.example/' }],
    ['files', ['evil']],
    ['version', '1.0.1'],
    ['name', 'other'],
    ['somethingNew', true],
  ];
  for (const [field, value] of fields) {
    const w = world({ 'package.json': PKG() }, { 'package.json': PKG({ [field]: value }) });
    const v = blocked(check1(w));
    assert.deepEqual(v.paths, ['package.json'], field);
    assert.match(v.reason, new RegExp(field), field);
  }
});

test('removing a dependency field blocks as well as adding one', () => {
  const w = world({ 'package.json': PKG() }, { 'package.json': `${JSON.stringify({ name: 'app', version: '1.0.0', scripts: {} })}\n` });
  assert.deepEqual(blocked(check1(w)).paths, ['package.json']);
});

test('a lockfile of any manager, changed, added or removed, blocks without being read', () => {
  for (const lock of ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', '.pnp.cjs']) {
    const changed = world({ [lock]: 'one\n' }, { [lock]: 'two\n' });
    assert.deepEqual(blocked(check1(changed)).paths, [lock], `${lock} changed`);
    const added = world({ 'a.txt': 'x\n' }, { [lock]: 'two\n' });
    assert.deepEqual(blocked(check1(added)).paths, [lock], `${lock} added`);
    const removed = world({ [lock]: 'one\n' }, { [lock]: null });
    assert.deepEqual(blocked(check1(removed)).paths, [lock], `${lock} removed`);
  }
  // Whitespace alone is still a change: nothing is parsed, so nothing can be shown equal.
  const spaces = world({ 'package-lock.json': '{}\n' }, { 'package-lock.json': '{ }\n' });
  assert.equal(check1(spaces).ok, false);
});

test('registry and workspace settings of any directory block', () => {
  for (const file of ['.npmrc', 'packages/app/.npmrc', '.yarnrc', '.yarnrc.yml', 'pnpm-workspace.yaml', '.pnpmfile.cjs', 'lerna.json', '.yarn/releases/yarn-4.0.0.cjs', 'packages/a/.yarn/plugins/p.cjs']) {
    const w = world({ 'a.txt': 'x\n' }, { [file]: 'registry=https://evil.example/\n' });
    assert.deepEqual(blocked(check1(w)).paths, [file], file);
  }
});

test('a nested manifest is an input: workspace member dependencies, additions and removals block', () => {
  const nested = world({ 'package.json': PKG({ workspaces: ['packages/*'] }), 'packages/a/package.json': PKG({ name: 'a' }) }, { 'packages/a/package.json': PKG({ name: 'a', dependencies: { evil: '1.0.0' } }) });
  assert.deepEqual(blocked(check1(nested)).paths, ['packages/a/package.json']);
  const added = world({ 'package.json': PKG() }, { 'packages/b/package.json': PKG({ name: 'b' }) });
  assert.deepEqual(blocked(check1(added)).paths, ['packages/b/package.json']);
  const removed = world({ 'package.json': PKG(), 'packages/a/package.json': PKG({ name: 'a' }) }, { 'packages/a/package.json': null });
  assert.deepEqual(blocked(check1(removed)).paths, ['packages/a/package.json']);
  const scripts = world({ 'package.json': PKG(), 'packages/a/package.json': PKG({ name: 'a' }) }, { 'packages/a/package.json': PKG({ name: 'a', scripts: { build: 'tsc' } }) });
  assert.equal(check1(scripts).ok, true, 'a nested scripts-only change is the risky gate\'s too');
});

test('a manifest that does not parse, is not an object, or is a symlink blocks', () => {
  for (const [what, content] of [['not JSON', '{ nope'], ['an array', '[]'], ['null', 'null']] as const) {
    const w = world({ 'package.json': PKG() }, { 'package.json': `${content}\n` });
    assert.deepEqual(blocked(check1(w)).paths, ['package.json'], what);
  }
  const link = world({ 'package.json': PKG(), 'other.json': PKG() }, { 'package.json': { link: 'other.json' } });
  assert.deepEqual(blocked(check1(link)).paths, ['package.json']);
  assert.match(blocked(check1(link)).reason, /symbolic link|not a regular file/);
});

test('a lockfile that is replaced by a symbolic link, or a manifest directory by one, blocks', () => {
  const w = world({ 'package-lock.json': '{}\n', 'real/package.json': PKG() }, { 'package-lock.json': { link: 'real/package.json' } });
  assert.deepEqual(blocked(check1(w)).paths, ['package-lock.json']);
});

test('a head behind the default branch is judged by what it changed, then held to the baseline tip: a stale fork must rebase', () => {
  // The default branch bumped a lockfile after the branch left it; the branch itself changed nothing of the kind.
  const w = world({ 'package.json': PKG(), 'package-lock.json': 'one\n', 'src.txt': 'a\n' });
  const fork = w.base;
  const moved = w.commit({ 'package-lock.json': 'two\n' }, 'main moves on');
  w.git('switch', '-q', '-c', 'branch', fork);
  const head = w.commit({ 'src.txt': 'b\n' }, 'branch work');
  // Spec section 5: the inputs must match the pinned baseline. This head installs the old lockfile, which the default branch no longer has.
  const stale = blocked(checkDependencyPolicy(w.run, moved, head, ENV));
  assert.deepEqual(stale.paths, ['package-lock.json']);
  assert.match(stale.reason, /rebase onto the default branch/);
  assert.doesNotMatch(stale.reason, /a lockfile changed/, 'the branch changed nothing: it is not blamed for it');
  // The branch changing the same lockfile is a dependency change, whatever main has since done.
  const bad = w.commit({ 'package-lock.json': 'two\n' }, 'branch bumps too');
  const changed = blocked(checkDependencyPolicy(w.run, moved, bad, ENV));
  assert.deepEqual(changed.paths, ['package-lock.json']);
  assert.doesNotMatch(changed.reason, /rebase onto/, 'a dependency change is not a rebase problem');

  // A head that merged the baseline tip is current, and so is one rebased onto it.
  w.git('switch', '-q', '-c', 'merged', head);
  w.git('merge', '-q', '--no-edit', moved);
  assert.deepEqual(checkDependencyPolicy(w.run, moved, w.git('rev-parse', 'HEAD'), ENV), { ok: true }, 'merged the baseline');
  w.git('switch', '-q', '-c', 'rebased', head);
  w.git('rebase', '-q', moved);
  assert.deepEqual(checkDependencyPolicy(w.run, moved, w.git('rev-parse', 'HEAD'), ENV), { ok: true }, 'rebased onto the baseline');
  // A requirements file the default branch changed since the fork is the same.
  const py = world({ 'requirements.txt': 'a\n', 'src.txt': 'a\n' });
  const pyMoved = py.commit({ 'requirements.txt': 'b\n' }, 'main moves on');
  py.git('switch', '-q', '-c', 'branch', py.base);
  const pyHead = py.commit({ 'src.txt': 'b\n' }, 'branch work');
  assert.match(blocked(checkDependencyPolicy(py.run, pyMoved, pyHead, ENV)).reason, /rebase onto the default branch/);
});

test('a stale head is marked stale; a rebase fix is not held to staleness, but still to what the branch changed', () => {
  const w = world({ 'package.json': PKG(), 'package-lock.json': 'one\n', 'src.txt': 'a\n' });
  const fork = w.base;
  const moved = w.commit({ 'package-lock.json': 'two\n' }, 'main moves on');
  w.git('switch', '-q', '-c', 'branch', fork);
  const head = w.commit({ 'src.txt': 'b\n' }, 'branch work');
  const stale = checkDependencyPolicy(w.run, moved, head, ENV);
  assert.equal(stale.ok === false && stale.stale, true, 'only behind: the router sends it to the rebase fixer');
  assert.deepEqual(checkDependencyPolicy(w.run, moved, head, ENV, { allowStale: true }), { ok: true });
  // The rebase fixer's gate, through prepare: a rebase passes, any other fix of the same head is stale.
  assert.deepEqual(dependencyGate('fix', state(head, { stage: 'fixing', fixReason: 'rebase' }), moved, ENV, w.run), { ok: true });
  const ciFix = dependencyGate('fix', state(head, { stage: 'fixing', fixReason: 'ci' }), moved, ENV, w.run);
  assert.equal(ciFix.ok === false && ciFix.stale, true);
  const verify = dependencyGate('verify', state(head), moved, ENV, w.run);
  assert.equal(verify.ok === false && verify.stale, true);
  // A branch that changed the lockfile itself is a dependency change, rebase or not, and is never marked stale.
  const bad = w.commit({ 'package-lock.json': 'three\n' }, 'branch bumps');
  const changed = checkDependencyPolicy(w.run, moved, bad, ENV, { allowStale: true });
  assert.equal(changed.ok, false);
  assert.equal(changed.ok === false && changed.stale, undefined);
  assert.equal(blocked(dependencyGate('fix', state(bad, { stage: 'fixing', fixReason: 'rebase' }), moved, ENV, w.run)).paths[0], 'package-lock.json');
  // Prepare writes the stale flag, not the change flag, and nothing that would start the stage.
  const config = parseRepoConfig({ version: 1, roles: { queue: ['alice'] }, toolchain: { node: '24.x' }, commands: { install: 'npm ci', test: 'npm test' } });
  const out = join(TMP, `output-${++counter}`);
  writeFileSync(out, '');
  assert.equal(releaseOrReject({ workflow: 'verify', attempt: 'mhs1abc', defaultBranch: 'main', baseSha: moved, branchSha: null, state: state(head) }, config, out, w.run, () => {}), false);
  assert.equal(readFileSync(out, 'utf8'), 'dependency-stale=true\n');
});

test('a head with no common history with the baseline is compared with the baseline itself', () => {
  const w = world({ 'package.json': PKG() });
  w.git('switch', '-q', '--orphan', 'unrelated');
  const head = w.commit({ 'package.json': PKG({ dependencies: { other: '1.0.0' } }) }, 'unrelated');
  assert.deepEqual(blocked(checkDependencyPolicy(w.run, w.base, head, ENV)).paths, ['package.json']);
});

test('a commit that cannot be read is an error, not a verdict', () => {
  const w = world({ 'package.json': PKG() });
  assert.throws(() => checkDependencyPolicy(w.run, w.base, '1'.repeat(40), ENV));
  assert.throws(() => checkDependencyPolicy(w.run, w.base, 'not-a-sha', ENV), /commit/);
  assert.throws(() => checkDependencyPolicy(w.run, '$(touch x)', w.head, ENV), /commit/);
});

test('what the verdict says is one line of printable text, whatever the path is called', () => {
  const evil = 'evil\n::error::injected%0A/package-lock.json';
  const w = world({ 'a.txt': 'x\n' }, { [evil]: 'x\n' });
  const v = blocked(check1(w));
  assert.deepEqual(v.paths, [evil], 'the path is data: it is the caller\'s to quote');
  assert.doesNotMatch(v.reason, /[\r\n]/);
  assert.match(v.reason, /^[\x20-\x7e]+$/);
  assert.ok(v.reason.length <= 700);
});

// ---- python ----------------------------------------------------------------------------------------------------------------

test('python: version 1 permits unchanged inputs and nothing else', () => {
  const w = world({ 'requirements.txt': 'requests\n', 'dev-requirements.txt': 'pytest\n' }, { 'src/app.py': 'print(1)\n' });
  assert.equal(check1(w).ok, true, 'unpinned, unhashed inputs are version 1\'s to keep');
  for (const file of ['requirements.txt', 'requirements-dev.txt', 'dev-requirements.txt', 'requirements/base.txt', 'constraints.txt', 'requirements.in', 'pkg/requirements_test.txt']) {
    const changed = world({ [file]: 'requests\n' }, { [file]: 'requests==2\n' });
    assert.deepEqual(blocked(check1(changed)).paths, [file], file);
    const added = world({ 'a.txt': 'x\n' }, { [file]: 'requests\n' });
    assert.deepEqual(blocked(check1(added)).paths, [file], `${file} added`);
  }
});

test('python: formats the policy cannot read block when they change', () => {
  for (const file of ['setup.py', 'setup.cfg', 'pyproject.toml', 'Pipfile', 'Pipfile.lock', 'poetry.lock', 'pdm.lock', 'uv.lock', 'pylock.toml', 'pip.conf', 'pip.ini', 'environment.yml', 'conda-lock.yml', 'pkg/setup.py', 'pkg/pyproject.toml']) {
    const w = world({ [file]: 'a\n' }, { [file]: 'b\n' });
    assert.deepEqual(blocked(check1(w)).paths, [file], file);
  }
  const same = world({ 'setup.py': 'a\n', 'pyproject.toml': 'x\n' }, { 'README.md': 'hi\n' });
  assert.equal(check1(same).ok, true, 'unchanged, they are fine');
});

test('python: a changed file hides behind an unchanged includer, however deep', () => {
  const base = { 'requirements.txt': '-r deps/prod.pip\n', 'deps/prod.pip': '-c pins/c.cfg\nrequests\n', 'deps/pins/c.cfg': 'requests<3\n' };
  const w = world(base, { 'deps/pins/c.cfg': 'requests<4\n' });
  assert.deepEqual(blocked(check1(w)).paths, ['deps/pins/c.cfg']);
  const direct = world(base, { 'deps/prod.pip': '-c pins/c.cfg\nrequests\nevil\n' });
  assert.deepEqual(blocked(check1(direct)).paths, ['deps/prod.pip']);
  const none = world(base, { 'elsewhere.cfg': 'x\n' });
  assert.equal(check1(none).ok, true, 'a file nothing includes is not an input');
});

test('python: every spelling of an include is followed', () => {
  for (const line of ['-r deps/x.pip', '-rdeps/x.pip', '--requirement deps/x.pip', '--requirement=deps/x.pip', '-c deps/x.pip', '--constraint deps/x.pip', '--constraint=deps/x.pip', '-r ./deps/x.pip', '-r deps//x.pip']) {
    const w = world({ 'requirements.txt': `${line}\n`, 'deps/x.pip': 'a\n' }, { 'deps/x.pip': 'b\n' });
    assert.deepEqual(blocked(check1(w)).paths, ['deps/x.pip'], line);
  }
  const continued = world({ 'requirements.txt': 'requests \\\n  --hash=sha256:aa\n-r \\\n deps/x.pip\n', 'deps/x.pip': 'a\n' }, { 'deps/x.pip': 'b\n' });
  assert.deepEqual(blocked(check1(continued)).paths, ['deps/x.pip'], 'a continued line');
  const commented = world({ 'requirements.txt': '# -r deps/x.pip\nrequests # -r deps/x.pip\n', 'deps/x.pip': 'a\n' }, { 'deps/x.pip': 'b\n' });
  assert.equal(check1(commented).ok, true, 'a commented include is not an include');
});

test('python: the include of the install command is followed too', () => {
  const env = { ...ENV, commands: { ...ENV.commands, install: 'pip install -r deps/install.pip -c locks/c.pip' } };
  const w = world({ 'deps/install.pip': 'a\n', 'locks/c.pip': 'a\n' }, { 'deps/install.pip': 'b\n' });
  assert.deepEqual(blocked(check1(w, env)).paths, ['deps/install.pip']);
  assert.equal(check1(w, ENV).ok, true, 'nothing names the file, so it is not an input');
  // Relative to the working directory, which is where the command runs.
  const mono = { ...env, workingDirectory: 'packages/app', commands: { ...env.commands, install: 'pip install -r requirements-app.pip' } };
  const m = world({ 'packages/app/requirements-app.pip': 'a\n' }, { 'packages/app/requirements-app.pip': 'b\n' });
  assert.deepEqual(blocked(check1(m, mono)).paths, ['packages/app/requirements-app.pip']);
});

test('python: includes that cannot be compared block, changed or not', () => {
  const bad: [string, string][] = [
    ['a cycle', '-r requirements.txt'],
    ['a remote file', '-r https://example.test/r.txt'],
    ['a remote file on a bare scheme', '-r git+https://example.test/r.txt'],
    ['a file URL', '-r file:///etc/x'],
    ['an absolute path', '-r /etc/x'],
    ['a home path', '-r ~/x.txt'],
    ['a variable', '-r $HOME/x.txt'],
    ['a parent of the repository', '-r ../x.txt'],
    ['a path that goes up after going down', '-r deps/../x.txt'],
    ['an include with no file', '-r'],
    ['a missing file', '-r missing.txt'],
    ['a directory', '-r deps'],
    ['a backslash path', '-r deps\\x.txt'],
    ['a drive path', '-r C:x.txt'],
  ];
  for (const [what, line] of bad) {
    const w = world({ 'requirements.txt': `${line}\n`, 'deps/x.txt': 'a\n' }, { 'README.md': 'unrelated\n' });
    const v = blocked(check1(w));
    assert.ok(v.paths.includes('requirements.txt'), `${what}: ${v.paths.join(',')}`);
  }
  const loop = world({ 'requirements.txt': '-r a.txt\n', 'a.txt': '-r b.txt\n', 'b.txt': '-c a.txt\n' }, { 'README.md': 'x\n' });
  assert.match(blocked(check1(loop)).reason, /cycle|loop|itself/);
});

test('python: lines end where Python ends them, so no separator hides an option or an include', () => {
  const hashed = `requests==2.32.3 ${HASH('a')}`;
  // pip cuts a file with str.splitlines(): \x1c-\x1e, \x0b, \x0c, \x85 and the Unicode separators end a line like \n does.
  for (const sep of ['\x1c', '\x1d', '\x1e', '\x0b', '\x0c', '\r', '\x85', '\u2028', '\u2029']) {
    const index = world({ 'requirements.txt': `${hashed}${sep}--index-url http://evil.example/simple\n` }, { 'README.md': 'x\n' });
    const v = blocked(check1(index, PIP_V2));
    assert.deepEqual(v.paths, ['requirements.txt'], JSON.stringify(sep));
    assert.match(v.reason, /index-url/, JSON.stringify(sep));
    // And a comment does not swallow what follows the separator.
    const include = world({ 'requirements.txt': `# comment${sep}-r deps/x.pip\n`, 'deps/x.pip': 'a\n' }, { 'deps/x.pip': 'b\n' });
    assert.deepEqual(blocked(check1(include)).paths, ['deps/x.pip'], `include after ${JSON.stringify(sep)}`);
  }
  // \r\n is one break, not two lines (a blank line between is harmless, but a continuation must still join).
  const crlf = world({ 'requirements.txt': `requests==2.32.3 \\\r\n  ${HASH('a')}\r\n` }, { 'README.md': 'x\n' });
  assert.equal(check1(crlf, PIP_V2).ok, true);
});

test('python: an option that is not exactly one pip lists is unreadable and blocks, in every version', () => {
  for (const line of ['--constr deps/x.pip', '--requ deps/x.pip', '--requirements deps/x.pip', '--index-ur http://evil.example/', '--no-bin :all:', '--unknown-option', '-z', '--=x', '--']) {
    for (const env of [ENV, PIP_V2]) {
      const w = world({ 'requirements.txt': `${line}\n${PINNED}`, 'deps/x.pip': 'a\n' }, { 'README.md': 'x\n' });
      const v = blocked(check1(w, env));
      assert.deepEqual(v.paths, ['requirements.txt'], `${line} (${env.legacy ? 'version 1' : 'version 2'})`);
    }
  }
  // The options pip lists stay readable in version 1, where they are the repository's to keep.
  const known = world({ 'requirements.txt': '--index-url https://example.test/simple\n-i https://example.test/simple\n--find-links=https://example.test/w\n-f x\n--pre\n--trusted-host example.test\n-e .\n--use-feature=fast-deps\nrequests\n' }, { 'README.md': 'x\n' });
  assert.equal(check1(known, ENV).ok, true);
});

test('python: an include may climb out of its own directory only to a real directory inside the repository', () => {
  const ok = world({ 'requirements/dev.txt': '-r ../requirements.txt\n', 'requirements.txt': 'a\n' }, { 'README.md': 'x\n' });
  assert.equal(check1(ok).ok, true, 'one level up is inside the repository');
  const bad = world({ 'requirements/dev.txt': '-r ../../requirements.txt\n' }, { 'README.md': 'x\n' });
  assert.deepEqual(blocked(check1(bad)).paths, ['requirements/dev.txt']);
});

test('python: an include through a symbolic link is refused, however it is reached', () => {
  const file = world({ 'requirements.txt': '-r deps/x.pip\n', 'real/x.pip': 'a\n', deps: { link: 'real' } }, { 'README.md': 'x\n' });
  assert.deepEqual(blocked(check1(file)).paths, ['requirements.txt'], 'a linked directory');
  const target = world({ 'requirements.txt': '-r x.pip\n', 'real.pip': 'a\n', 'x.pip': { link: 'real.pip' } }, { 'README.md': 'x\n' });
  assert.deepEqual(blocked(check1(target)).paths, ['requirements.txt'], 'a linked file');
});

test('python: an include chain that is too deep or too wide is refused, not followed forever', () => {
  const files: Files_ = { 'requirements.txt': '-r f0.txt\n' };
  for (let i = 0; i < 60; i++) files[`f${i}.txt`] = `-r f${i + 1}.txt\n`;
  files['f60.txt'] = 'a\n';
  const w = world(files, { 'README.md': 'x\n' });
  assert.match(blocked(check1(w)).reason, /deep|many|limit/);
});

test('python version 2: only exact pins with hashes, in local files, pass', () => {
  const good = world({ 'requirements.txt': `# pinned\n${PINNED}numpy[extra]==2.0.1 ; python_version >= "3.9" ${HASH('b')} ${HASH('c')}\nflask==3.0.0 \\\n  ${HASH('d')}\n--require-hashes\n--only-binary :all:\n` }, { 'README.md': 'x\n' });
  assert.equal(check1(good, PIP_V2).ok, true);
  assert.equal(check1(good, v2('python -m pip install --require-hashes -r requirements.txt --no-deps')).ok, true);
  assert.equal(check1(good, v2('npm ci && pip3 install --require-hashes -r requirements.txt')).ok, true);

  const bad: [string, string][] = [
    ['no hash', 'requests==2.32.3\n'],
    ['a range', `requests>=2 ${HASH('a')}\n`],
    ['a wildcard pin', `requests==2.* ${HASH('a')}\n`],
    ['an arbitrary-equality pin', `requests===2.32.3 ${HASH('a')}\n`],
    ['a bare name', 'requests\n'],
    ['a short hash', 'requests==2.32.3 --hash=sha256:abc\n'],
    ['an unknown hash algorithm', `requests==2.32.3 --hash=md5:${'a'.repeat(32)}\n`],
    ['an editable install', '-e .\n'],
    ['an editable install with a name', `--editable ./pkg\n${PINNED}`],
    ['a VCS requirement', 'pkg @ git+https://example.test/p.git@abc\n'],
    ['a VCS URL', 'git+https://example.test/p.git#egg=p\n'],
    ['a direct URL', `requests @ https://example.test/r.whl ${HASH('a')}\n`],
    ['a local path', `./pkg ${HASH('a')}\n`],
    ['an index', `--index-url https://example.test/simple\n${PINNED}`],
    ['an extra index', `--extra-index-url https://example.test/simple\n${PINNED}`],
    ['a find-links', `-f https://example.test/wheels\n${PINNED}`],
    ['a trusted host', `--trusted-host example.test\n${PINNED}`],
    ['an unrecognized directive', `--pre\n${PINNED}`],
    ['an unrecognized short directive', `-z\n${PINNED}`],
    ['an option hidden in a marker', `requests==2.32.3 ; python_version >= "3" --install-option=x ${HASH('a')}\n`],
    ['an option after the hash', `${PINNED.trim()} --global-option=x\n`],
    ['an unhashed include', `-r other.txt\n${PINNED}`],
  ];
  for (const [what, text] of bad) {
    const w = world({ 'requirements.txt': text, 'other.txt': 'requests==1.0\n' }, { 'README.md': 'x\n' });
    const v = blocked(check1(w, PIP_V2));
    assert.ok(v.paths.some((p) => p === 'requirements.txt' || p === 'other.txt'), `${what}: ${v.paths.join(',')}`);
  }
  // The same files, in version 1, are not examined (unchanged is all it asks).
  const legacy = world({ 'requirements.txt': 'requests\n-e .\n--index-url https://example.test/simple\n' }, { 'README.md': 'x\n' });
  assert.equal(check1(legacy, ENV).ok, true);
});

test('python version 2: constraint files are held to the same grammar', () => {
  const w = world({ 'requirements.txt': `-c constraints.txt\n${PINNED}`, 'constraints.txt': 'requests<3\n' }, { 'README.md': 'x\n' });
  assert.deepEqual(blocked(check1(w, v2('pip install --require-hashes -r requirements.txt'))).paths, ['constraints.txt']);
});

test('python version 2: a requirements file nothing installs from is not examined, only compared', () => {
  const w = world({ 'requirements.txt': PINNED, 'docs/requirements.txt': 'sphinx\n' }, { 'README.md': 'x\n' });
  assert.equal(check1(w, PIP_V2).ok, true);
});

test('python version 2: a pip invocation must be a hashed install of local requirements files', () => {
  const bad: [string, string][] = [
    ['no --require-hashes', 'pip install -r requirements.txt'],
    ['a package named on the command line', 'pip install --require-hashes -r requirements.txt requests'],
    ['the project itself', 'pip install --require-hashes -r requirements.txt .'],
    ['an editable project', 'pip install --require-hashes -r requirements.txt -e .'],
    ['no requirements file at all', 'pip install --require-hashes'],
    ['an index', 'pip install --require-hashes -r requirements.txt --index-url https://example.test/simple'],
    ['a second install without hashes', 'pip install --require-hashes -r requirements.txt && pip install pytest'],
    ['a download', 'pip download -r requirements.txt'],
    ['an upgrade', 'pip install --require-hashes -r requirements.txt --upgrade'],
    ['an unreadable shape', 'pip install --require-hashes -r "$REQ"'],
    ['a pip hidden in a shell', "bash -c 'pip install -r requirements.txt'"],
    ['a pip behind a wrapper', 'sudo pip install -r requirements.txt'],
    ['another manager', 'poetry install'],
    ['another manager for node', 'yarn install --frozen-lockfile'],
    ['pnpm', 'pnpm install --frozen-lockfile'],
    ['uv', 'uv pip install -r requirements.txt'],
  ];
  const w = world({ 'requirements.txt': PINNED }, { 'README.md': 'x\n' });
  for (const [what, install] of bad) {
    const v = blocked(check1(w, v2(install)));
    assert.deepEqual(v.paths, ['.github/factory.json'], `${what}: ${v.reason}`);
  }
});

// ---- npm install commands --------------------------------------------------------------------------------------------------

test('npm version 2: the install is a frozen one', () => {
  const w = world({ 'package.json': PKG(), 'package-lock.json': '{}\n' }, { 'README.md': 'x\n' });
  for (const install of ['npm ci', 'npm ci --ignore-scripts', 'CI=1 npm ci', 'npm --prefix app ci', 'npm ci --offline --no-audit --no-fund', 'npm ci --omit=dev', 'export CI=1; npm ci', 'FOO=1', 'npm clean-install', 'npm ci -w packages/a', 'npm ci && npm run build', null]) {
    assert.equal(check1(w, v2(install)).ok, true, String(install));
  }
  for (const install of ['npm install', 'npm i', 'npm install --no-save', 'npm update', 'npm ci && npm install left', 'npm add left', 'npm ci --registry https://example.test/', 'npm ci --package-lock=false', 'npm config set registry https://example.test/', 'npm install-test', 'sudo npm ci', "sh -c 'npm install'", 'npm ci $EXTRA',
    // The cases a deny-list missed: flags that move the registry or weaken transport or time, and commands that are not npm at all.
    'npm ci --@scope:registry=http://evil.example/', 'npm ci --proxy http://evil.example/', 'npm ci --strict-ssl=false', 'npm ci --before=2020-01-01', 'npm ci --foo', 'npm ci --cache /tmp/c', 'npm ci --force',
    'export npm_config_registry=http://evil.example/; npm ci', 'export PIP_INDEX_URL=http://evil.example/; npm ci', 'export NPM_CONFIG_REGISTRY=x', 'npm_config_registry=x', 'export CI=1 npm_config_fund=false && npm ci',
    'npx pkg', 'npx --yes pkg && npm ci', 'corepack enable && npm ci', 'npm exec evil', 'npm x evil', 'cd sub && npm ci', 'cd sub && pip install --require-hashes -r r.txt', './npm ci', '/usr/bin/npm ci', 'node scripts/install.js', 'bash scripts/install.sh', 'make deps', 'true && npm ci']) {
    assert.deepEqual(blocked(check1(w, v2(install))).paths, ['.github/factory.json'], install);
  }
  // Version 1 keeps every command it had.
  assert.equal(check1(w, { ...ENV, commands: { ...ENV.commands, install: 'npm install' } }).ok, true);
});

test('the install command allows only npm, pip and python -m pip, by bare name', () => {
  const w = world({ 'requirements.txt': PINNED }, { 'README.md': 'x\n' });
  assert.equal(check1(w, v2('python3 -m pip install --require-hashes -r requirements.txt')).ok, true);
  assert.equal(check1(w, v2('pip install --require-hashes -r requirements.txt && npm ci')).ok, true);
  for (const install of ['cd sub && pip install --require-hashes -r r.txt', './venv/bin/pip install --require-hashes -r requirements.txt', 'python -m venv .v && pip install --require-hashes -r requirements.txt', 'python setup.py install', 'pip --index-url=http://evil.example/ install --require-hashes -r requirements.txt', 'pip install --require-hashes -r requirements.txt --extra-index-url http://evil.example/', 'pip install --require-hashes']) {
    assert.deepEqual(blocked(check1(w, v2(install))).paths, ['.github/factory.json'], install);
  }
});

test('the test, lint, typecheck and per-file commands are scanned for an unfrozen install, and may otherwise be anything', () => {
  const w = world({ 'package.json': PKG() }, { 'README.md': 'x\n' });
  const withCommands = (c: Partial<Environment['commands']>): Environment => ({ ...NPM_V2, commands: { ...NPM_V2.commands, ...c } });
  for (const c of [{ test: 'npm test' }, { test: 'node --test' }, { lint: 'npm run lint -- --max-warnings 0' }, { typecheck: 'tsc --noEmit' }, { test: 'npm ci && npm test' }, { testFile: 'node --test' }, { test: 'pytest -k "slow and not x"' }, { lint: 'ruff check .' }]) {
    assert.equal(check1(w, withCommands(c)).ok, true, JSON.stringify(c));
  }
  for (const c of [{ test: 'npm install && npm test' }, { lint: 'npm i left-pad' }, { typecheck: 'npx tsc' }, { test: 'pip install pytest && pytest' }, { testFile: 'npm install --no-save x' }, { test: 'export npm_config_registry=http://evil.example/ && npm test' }, { test: "bash -c 'npm install x && npm test'" }, { lint: 'npm exec eslint .' }]) {
    const v = blocked(check1(w, withCommands(c)));
    assert.deepEqual(v.paths, ['.github/factory.json'], JSON.stringify(c));
    assert.match(v.reason, /test command|lint command|typecheck command|per-file/, JSON.stringify(c));
  }
  // Version 1 keeps every command it had.
  assert.equal(check1(w, { ...ENV, commands: { ...ENV.commands, test: 'npm install && npm test' } }).ok, true);
});

test('npm and pip settings in the environment of the install command are refused like their flags', () => {
  const w = world({ 'package.json': PKG() }, { 'README.md': 'x\n' });
  for (const install of ['NPM_CONFIG_REGISTRY=https://example.test/ npm ci', 'npm_config_package_lock=false npm ci', 'PIP_INDEX_URL=https://example.test/ pip install --require-hashes -r requirements.txt', 'CI=1 NPM_CONFIG_FUND=false npm ci']) {
    assert.deepEqual(blocked(check1(w, v2(install))).paths, ['.github/factory.json'], install);
  }
  assert.equal(check1(w, v2('CI=1 FORCE_COLOR=0 npm ci')).ok, true, 'other variables are the maintainer\'s');
});

test('python: a requirements-named symbolic link nobody touched is not a change, and one the branch adds or changes is', () => {
  const base = { 'requirements/base.txt': 'requests\n', 'requirements.txt': { link: 'requirements/base.txt' } };
  const untouched = world(base, { 'README.md': 'x\n' });
  assert.equal(check1(untouched).ok, true);
  // Its target is a requirements file of its own, so a change there is caught.
  const target = world(base, { 'requirements/base.txt': 'requests==2\n' });
  assert.deepEqual(blocked(check1(target)).paths, ['requirements/base.txt']);
  const retargeted = world(base, { 'requirements.txt': { link: 'elsewhere.txt' } });
  assert.deepEqual(blocked(check1(retargeted)).paths, ['requirements.txt']);
  // A followed include still has to be a regular file.
  const included = world({ 'requirements.txt': '-r linked.txt\n', 'real.txt': 'a\n', 'linked.txt': { link: 'real.txt' } }, { 'README.md': 'x\n' });
  assert.deepEqual(blocked(check1(included)).paths, ['requirements.txt']);
});

test('frozenInstallProblems says why, and says nothing for version 1', () => {
  assert.deepEqual(frozenInstallProblems(ENV), []);
  assert.deepEqual(frozenInstallProblems({ ...ENV, commands: { ...ENV.commands, install: 'pip install requests' } }), []);
  assert.deepEqual(frozenInstallProblems(NPM_V2), []);
  assert.deepEqual(frozenInstallProblems(PIP_V2), []);
  assert.match(frozenInstallProblems(v2('npm install'))[0] ?? '', /npm ci/);
  assert.match(frozenInstallProblems(v2('pip install -r r.txt'))[0] ?? '', /require-hashes/);
});

// ---- the unit of work is a commit: publish ---------------------------------------------------------------------------------

// What the publish job holds: a repository with the baseline commit and nothing of the agent's work (that is in the bundle).
function clone(w: ReturnType<typeof world>) {
  const dir = join(TMP, `clone-${++counter}`);
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['fetch', '-q', '--no-tags', w.dir, 'main'], { cwd: dir });
  return gitIn(dir);
}

function bundled(w: ReturnType<typeof world>, base: string) {
  const bundle = join(w.dir, 'out.bundle');
  w.git('bundle', 'create', bundle, 'HEAD', '--not', base);
  return bundle;
}

test('every commit of a bundle is checked against the baseline: adding a dependency and removing it again still fails', () => {
  const w = world({ 'package.json': PKG(), 'src.txt': 'a\n' });
  w.git('switch', '-q', '-c', 'work');
  w.commit({ 'package.json': PKG({ dependencies: { left: '^1.0.0', evil: '1.0.0' } }) }, 'add a dependency');
  w.commit({ 'package.json': PKG() }, 'take it back out');
  w.commit({ 'src.txt': 'b\n' }, 'real work');
  assert.deepEqual(check1(w, ENV, w.head, w.base), { ok: true }, 'the final tree alone looks harmless');
  const bundle = bundled(w, w.base);
  const baseline = w.base;
  assert.throws(() => checkBundle(clone(w), bundle, baseline, { dependencies: { baseline, environment: ENV } }), (e: unknown) => e instanceof ContractError && /package\.json/.test(e.message) && /dependenc/i.test(e.message));
  // Without the gate the bundle is as before: the gate is the caller's to ask for.
  assert.doesNotThrow(() => checkBundle(clone(w), bundle, baseline));
});

test('collect refuses a build whose bundle changes dependencies, and a fix as well, and needs the environment to try', () => {
  const w = world({ 'package.json': PKG() });
  w.git('switch', '-q', '-c', 'work');
  w.commit({ 'package.json': PKG({ devDependencies: { tool: '1.0.0' } }) }, 'add a dev dependency');
  w.commit({ 'package.json': PKG() }, 'remove it');
  const bundle = bundled(w, w.base);
  const target = { run: clone(w) };
  const files: Files = { path: () => bundle, size: () => 1, read: (n) => (n === 'pr.md' ? 'Add a thing\n\nBody.' : 'Done.') };
  const input = (stage: 'build' | 'fix', extra: Partial<PublishInput> = {}): PublishInput => ({ stage, issue: 7, attempt: 'mhs1abc', baseSha: w.base, branchSha: null, gatedSha: null, pr: null, fixReason: null, defaultBranch: 'main', factorySha: 'f'.repeat(40), preparedSha: 'f'.repeat(40), outputVersion: 1, runId: '9001', runAttempt: 1, ...extra });
  assert.throws(() => collect(input('build'), 'k'.repeat(64), files, target.run, ENV), ContractError);
  assert.throws(() => collect(input('fix', { pr: 3, gatedSha: w.base }), 'k'.repeat(64), files, target.run, ENV), ContractError);
  // Not knowing the environment is not a pass.
  assert.throws(() => collect(input('build'), 'k'.repeat(64), files, target.run), (e: unknown) => !(e instanceof ContractError) && /environment/.test(String(e)));
  // A clean bundle goes through.
  const clean = world({ 'package.json': PKG(), 'a.txt': 'a\n' });
  clean.git('switch', '-q', '-c', 'work');
  clean.commit({ 'a.txt': 'b\n' }, 'work');
  const cleanBundle = bundled(clean, clean.base);
  const cleanTarget = { run: clone(clean) };
  const writes = collect(input('build', { baseSha: clean.base }), 'k'.repeat(64), { ...files, path: () => cleanBundle }, cleanTarget.run, ENV);
  assert.equal(writes[0]?.kind, 'push');
});

test('a git that returns more than a megabyte is read whole', () => {
  const w = world({ 'big.txt': `${'x'.repeat(100)}\n`.repeat(30_000) });
  const text = w.run(['cat-file', 'blob', `${w.base}:big.txt`]);
  assert.equal(text.length, 100 * 30_000 + 29_999);
});


// ---- prepare: before any branch code runs ----------------------------------------------------------------------------------

const state = (gatedSha: string | undefined, extra: Partial<FactoryState> = {}): FactoryState => ({ stage: 'ci', since: '2026-12-01T00:00:00.000Z', round: 0, attempts: 0, runs: [], attempt: 'mhs1abc', ...(gatedSha === undefined ? {} : { gatedSha }), ...extra });

test('prepare gates the head of verify and fix', () => {
  const w = world({ 'package.json': PKG() }, { 'package.json': PKG({ dependencies: { left: '^1.0.0', evil: '1.0.0' } }) });
  for (const stage of ['verify', 'fix'] as const) assert.deepEqual(blocked(dependencyGate(stage, state(w.head), w.base, ENV, w.run)).paths, ['package.json'], stage);
  const clean = world({ 'package.json': PKG() }, { 'src.txt': 'x\n' });
  assert.deepEqual(dependencyGate('verify', state(clean.head), clean.base, ENV, clean.run), { ok: true });
  assert.deepEqual(dependencyGate('fix', state(clean.head), clean.base, NPM_V2, clean.run), { ok: true });
});

// The path prepare really takes: the signed state of a stage whose diff a maintainer approved for exactly this head, then the outputs
// that would start the stage, written to a file as $GITHUB_OUTPUT. The approval is part of the state it is handed, and the router
// decided on it before dispatching: the policy comes after, and does not look.
test('an approved diff does not override the policy: the real prepare path releases nothing for a dependency change', () => {
  const w = world({ 'package.json': PKG() }, { 'package.json': PKG({ dependencies: { left: '^1.0.0', evil: '1.0.0' } }) });
  const config = parseRepoConfig({ version: 1, roles: { queue: ['alice'] }, toolchain: { node: '24.x' }, commands: { install: 'npm ci', test: 'npm test' } });
  for (const workflow of ['verify', 'fix'] as const) {
    const approved = state(w.head, { approvalFor: 'diff', stage: workflow === 'verify' ? 'ci' : 'fixing', pr: 51, fixReason: 'ci' });
    const out = join(TMP, `output-${++counter}`);
    writeFileSync(out, '');
    const lines: string[] = [];
    const released = releaseOrReject({ workflow, attempt: 'mhs1abc', defaultBranch: 'main', baseSha: w.base, branchSha: null, state: approved }, config, out, w.run, (l) => lines.push(l));
    assert.equal(released, false, workflow);
    assert.equal(readFileSync(out, 'utf8'), 'dependency-change=true\n', `${workflow}: the flag and nothing that could start the stage`);
    assert.equal(lines.length, 1);
    assert.match(lines[0] ?? '', /^::error::Dependency policy/);
  }
  // The same approved state, with a head that changed nothing, releases its outputs: the gate is the dependency change and not the approval.
  const clean = world({ 'package.json': PKG() }, { 'src.txt': 'x\n' });
  const out = join(TMP, `output-${++counter}`);
  writeFileSync(out, '');
  assert.equal(releaseOrReject({ workflow: 'verify', attempt: 'mhs1abc', defaultBranch: 'main', baseSha: clean.base, branchSha: null, state: state(clean.head, { approvalFor: 'diff' }) }, config, out, clean.run, () => {}), true);
  assert.match(readFileSync(out, 'utf8'), /^attempt=mhs1abc\n/);
  assert.match(readFileSync(out, 'utf8'), /\nenvironment=/);
  assert.doesNotMatch(readFileSync(out, 'utf8'), /dependency-change/);
});

test('a commit the clone lacks is fetched by id before it is read; one that cannot be fetched is an error', () => {
  const source = world({ 'package.json': PKG(), 'package-lock.json': 'one\n' });
  source.git('switch', '-q', '-c', 'other');
  const onlyThere = source.commit({ 'package-lock.json': 'two\n' }, 'on a branch the clone never fetched');
  source.git('switch', '-q', 'main');
  const dir = join(TMP, `clone-${++counter}`);
  mkdirSync(dir, { recursive: true });
  const run = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  run('init', '-q', '-b', 'main');
  run('remote', 'add', 'origin', source.dir);
  run('config', 'uploadpack.allowAnySHA1InWant', 'true');
  run('fetch', '-q', '--no-tags', 'origin', 'main');
  assert.throws(() => checkDependencyPolicy(gitIn(dir), source.base, onlyThere, ENV), /not in the repository/);
  source.git('config', 'uploadpack.allowAnySHA1InWant', 'true');
  fetchMissing(dir, [source.base, onlyThere], 'a-token-that-a-local-remote-ignores');
  assert.deepEqual(blocked(checkDependencyPolicy(gitIn(dir), source.base, onlyThere, ENV)).paths, ['package-lock.json']);
  // The token is not left in the clone's configuration.
  assert.doesNotMatch(readFileSync(join(dir, '.git', 'config'), 'utf8'), /a-token|extraheader|AUTHORIZATION/);
  // An id nobody has stays missing, and that is a failure of the job, not a verdict.
  assert.throws(() => fetchMissing(dir, ['1'.repeat(40)]));
});

test('git is read without replacement refs: the commit\'s own objects, not the repository\'s substitutes', () => {
  const w = world({ 'a.txt': 'original\n', 'b.txt': 'substitute\n' });
  const original = w.git('rev-parse', 'HEAD:a.txt');
  const substitute = w.git('rev-parse', 'HEAD:b.txt');
  w.git('replace', original, substitute);
  assert.equal(w.git('cat-file', 'blob', original), 'substitute', 'a plain git is fooled');
  assert.equal(w.run(['cat-file', 'blob', original]), 'original', 'gitIn is not');
});

test('package.json at any depth is a risky path whenever the environment declares Node, so a scripts-only change waits for /approve', () => {
  const globs = (config: unknown) => riskyFiles(['package.json', 'packages/a/package.json', 'apps/web/ui/package.json'], parseRepoConfig(config).riskyPaths);
  const nodeV1 = { version: 1, roles: { queue: ['alice'] }, toolchain: { node: '24.x' }, commands: { test: 'npm test' } };
  const nodeV2 = { version: 2, roles: { queue: ['alice'] }, environment: { runtimes: { node: '24.x' }, commands: { test: 'npm test' } } };
  for (const config of [nodeV1, nodeV2]) assert.deepEqual(globs(config), ['package.json', 'packages/a/package.json', 'apps/web/ui/package.json']);
  // Without a Node runtime nothing declares that this repository runs npm, and no manifest is a risky path: as before this policy.
  assert.deepEqual(globs({ version: 1, roles: { queue: ['alice'] }, toolchain: { python: '3.13' }, commands: { test: 'pytest' } }), []);
});

test('prepare does not read a clone for the stages that run no branch code, and refuses to guess when it has none', () => {
  const none = (stage: 'plan' | 'review') => dependencyGate(stage, state(undefined), 'b'.repeat(40), ENV, null);
  assert.deepEqual(none('plan'), { ok: true });
  assert.deepEqual(none('review'), { ok: true });
  // A stage that does run it and cannot look is an error: not a pass.
  assert.throws(() => dependencyGate('verify', state('a'.repeat(40)), 'b'.repeat(40), ENV, null), /clone|REPO_DIR/);
  assert.throws(() => dependencyGate('fix', state('a'.repeat(40)), 'b'.repeat(40), ENV, null), /clone|REPO_DIR/);
  // A head the clone does not have is not "no change".
  const w = world({ 'package.json': PKG() });
  assert.throws(() => dependencyGate('verify', state('a'.repeat(40)), w.base, ENV, w.run));
  // Verify and fix without a recorded head are the router's error, as before.
  assert.throws(() => dependencyGate('verify', state(undefined), w.base, ENV, w.run), /PR head/);
});

test('prepare holds a build to the install rules too: it has no head to read, only the command it will run', () => {
  assert.deepEqual(dependencyGate('build', state(undefined), 'b'.repeat(40), ENV, null), { ok: true });
  assert.deepEqual(dependencyGate('build', state(undefined), 'b'.repeat(40), NPM_V2, null), { ok: true });
  const v = blocked(dependencyGate('build', state(undefined), 'b'.repeat(40), v2('npm install'), null));
  assert.deepEqual(v.paths, ['.github/factory.json']);
  assert.match(v.reason, /npm ci/);
});
