// The publish job's promises, without a network: nothing is written unless every output checks out, nothing is
// written once the attempt is no longer current, and running it twice writes nothing twice.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Roles } from '../router/authority.ts';
import { BOT_EMAIL, BOT_NAME } from '../router/config.ts';
import { ContractError, type Git, gitIn } from '../router/contract.ts';
import { ControlBlocked } from '../router/control.ts';
import type { ControlState } from '../router/control-record.ts';
import type { Environment } from '../router/environment.ts';
import { type Gh, GitHubError } from '../router/github.ts';
import { dig, str } from '../router/json.ts';
import { type FactoryState, renderState } from '../router/markers.ts';
import { collect, type Deps, type Files, fsFiles, inputFromEnv, type PublishInput, publish, stoppedOutput, type Write } from '../router/publish.ts';
import { sign, verify } from '../router/sign.ts';
import { controlCaller, NOT_PAUSED, PAUSED, routerCaller, stageCaller } from './guard-fixtures.ts';

const KEY = 'k'.repeat(64);
const BOT = 'github-actions[bot]';
const A = 'mhs1abc';
const SHA = (c: string) => c.repeat(40);
const FACTORY = SHA('f');
const ALICE: Roles = { queue: [{ login: 'alice' }], approve: [{ login: 'alice' }] };
// What prepare derived for a repository with no configuration of its own. The bundles built on fakeGit below carry no commits, so the
// dependency policy has nothing to read there: the per-commit gate is exercised against real commits in the test that builds a
// repository ('a bundle whose commits change a dependency is never published'), and in tests/dependencies.test.ts.
const ENV: Environment = { workingDirectory: '.', runtimes: { node: '24.x', python: null }, packageManager: null, setup: [], commands: { install: 'npm ci', test: 'npm test', lint: null, typecheck: null, testFile: null }, dependencyPolicy: 'unchanged', legacy: true };
const BRIEF = '<!-- factory:brief v1 -->\n## Agent Brief\n\n**Touches:**\n- `docs/a.md`';

const input = (stage: PublishInput['stage'], extra: Partial<PublishInput> = {}): PublishInput => ({
  stage,
  issue: 7,
  attempt: A,
  baseSha: SHA('b'),
  branchSha: null,
  gatedSha: null,
  pr: null,
  fixReason: null,
  defaultBranch: 'main',
  factorySha: FACTORY,
  ...extra,
});

const files = (content: Record<string, string>): Files => ({
  path: (name) => `/out/${name}`,
  size: (name) => content[name]?.length ?? 0,
  read: (name) => {
    const v = content[name];
    if (v === undefined) throw new ContractError(`the agent did not write .factory/out/${name}`);
    return v;
  },
});

// A git that accepts any bundle and reports `tip` as its head; it records every command.
function fakeGit(tip: string, remote = '') {
  const calls: string[][] = [];
  const git: Git = (args) => {
    calls.push(args);
    if (args[0] === 'rev-parse') return tip;
    if (args[0] === 'ls-remote') return remote ? `${remote}\trefs/heads/factory/issue-7` : '';
    return '';
  };
  return { git, calls, pushes: () => calls.filter((c) => c[0] === 'push') };
}

// A GitHub with one issue thread, one PR thread, one list of reviews and the installed caller files. Records every
// write; a GraphQL query (the comment editors) is a read.
function fakeGh(state: FactoryState | null, opts: { openPull?: number; onRead?: (path: string) => void } = {}) {
  const threads = new Map<number, { id: number; node_id: string; user: { login: string }; body: string; created_at: string }[]>();
  const reviews: { node_id: string; user: { login: string }; body: string; submitted_at: string; state: string }[] = [];
  const writes: string[] = [];
  const files = new Map<string, string>([
    ['.github/workflows/factory-router.yml', routerCaller(FACTORY)],
    ['.github/workflows/factory-stage.yml', stageCaller(FACTORY)],
    ['.github/workflows/factory-control.yml', controlCaller(FACTORY)],
  ]);
  let id = 100;
  const post = (n: number, body: string, login = BOT, at = '2026-11-10T10:00:00Z') => threads.set(n, [...(threads.get(n) ?? []), { id: id++, node_id: `n${id}`, user: { login }, body, created_at: at }]);
  if (state) post(7, sign(KEY, 7, 'state', renderState(state)));
  const gh: Gh = {
    repo: 'o/r',
    call: async (method, path, body) => {
      opts.onRead?.(`${method} ${path}`);
      const comments = /\/issues\/(\d+)\/comments/.exec(path);
      if (comments && method === 'GET') return path.includes('page=1') ? (threads.get(Number(comments[1])) ?? []) : [];
      if (path.includes('/reviews') && method === 'GET') return path.includes('page=1') ? reviews : [];
      if (path.includes('/pulls?state=open')) return opts.openPull ? [{ number: opts.openPull, head: { repo: { full_name: 'o/r' } } }] : [];
      const file = /\/contents\/(\.github\/workflows\/[^?]+)/.exec(path);
      if (file && method === 'GET') {
        const text = files.get(file[1] ?? '');
        if (text === undefined) throw new GitHubError('not found', 404);
        return { content: Buffer.from(text).toString('base64') };
      }
      if (path === '/graphql' && str(dig(body, 'query')).startsWith('query')) return { data: { nodes: ((dig(body, 'variables', 'ids') as string[]) ?? []).map((nid) => ({ __typename: 'IssueComment', id: nid, editor: null, lastEditedAt: null })) } };
      if (method === 'GET') throw new Error(`unexpected read ${path}`);
      writes.push(`${method} ${path}`);
      if (comments) post(Number(comments[1]), str(dig(body, 'body')));
      if (path.includes('/reviews')) reviews.push({ node_id: 'r', user: { login: BOT }, body: str(dig(body, 'body')), submitted_at: '2026-11-10T10:00:00Z', state: 'COMMENTED' });
      return { id: 1, number: 51 };
    },
  };
  return {
    gh,
    writes,
    threads,
    reviews,
    files,
    setState: (s: FactoryState) => post(7, sign(KEY, 7, 'state', renderState(s))),
    say: (n: number, login: string, text: string) => post(n, text, login),
  };
}

const state = (stage: FactoryState['stage'], extra: Partial<FactoryState> = {}): FactoryState => ({ stage, since: '2026-11-10T09:00:00.000Z', round: 0, attempts: 0, runs: [], attempt: A, ...extra });
type Fake = ReturnType<typeof fakeGh>;
// The guard's controls: `control` may look at how many writes have gone out, to pause between two of them.
const deps = (g: Fake, git: Git, control: ControlState | ((writes: number) => ControlState) = NOT_PAUSED, extra: { captured?: string; readControl?: () => Promise<ControlState> } = {}): Deps => ({
  git,
  log: () => {},
  control: { gh: g.gh, key: KEY, roles: ALICE, readControl: extra.readControl ?? (async () => (typeof control === 'function' ? control(g.writes.length) : control)), captured: extra.captured },
});

test('a plan publishes a signed brief that names its attempt, then the label', async () => {
  const w = collect(input('plan'), KEY, files({ outcome: 'ready-for-agent', 'comment.md': BRIEF }), fakeGit('').git);
  assert.deepEqual(w.map((x) => x.kind), ['comment', 'label']);
  const first = w[0];
  assert.ok(first?.kind === 'comment' && verify(KEY, 7, 'brief', first.body));
  assert.match(first.kind === 'comment' ? first.body : '', /<!-- factory:attempt mhs1abc -->\n<!-- factory:sig /);
  const g = fakeGh(state('planning'));
  assert.equal(await publish(input('plan'), w, deps(g, fakeGit('').git)), 'done');
  assert.deepEqual(g.writes, ['POST /repos/o/r/issues/7/comments', 'POST /repos/o/r/issues/7/labels']);
});

test('malformed output makes zero remote writes, whichever file is wrong', () => {
  const git = fakeGit(SHA('c'));
  const good = { 'pr.md': 'Add a thing\n\nBody.', 'branch.bundle': 'x' };
  const cases: [PublishInput, Record<string, string>, RegExp][] = [
    [input('plan'), { outcome: 'ship-it', 'comment.md': BRIEF }, /outcome/],
    [input('plan'), { outcome: 'ready-for-agent' }, /comment\.md/],
    [input('build'), { 'branch.bundle': 'x' }, /pr\.md/],
    [input('build'), { ...good, 'pr.md': '\nno title' }, /title/],
    [input('build'), { ...good, 'pr.md': 'Title\n\n<!-- factory:sig 00000000.00 -->' }, /factory marker/],
    [input('review', { pr: 51, gatedSha: SHA('a') }), { 'review.md': 'LGTM' }, /marker/],
    [input('review'), { 'review.md': '<!-- factory:review {"blocking":0,"nits":0} -->' }, /no PR/],
    [input('fix', { pr: 51, gatedSha: SHA('a') }), { 'branch.bundle': 'x' }, /fix\.md/],
    [input('fix', { pr: 51, gatedSha: SHA('a') }), { 'fix.md': '  ', 'branch.bundle': 'x' }, /empty/],
  ];
  for (const [i, content, why] of cases) assert.throws(() => collect(i, KEY, files(content), git.git, ENV), why);
  // collect never touches the remote: it only verifies and imports the bundle.
  assert.deepEqual(git.pushes(), []);
  assert.ok(git.calls.every((c) => !c.includes('origin')));
});

// A repository with the baseline commit, a bundle of real commits on top of it, and the clone the publish job holds (the baseline only).
function realBundle(commits: Record<string, string>[]) {
  const root = mkdtempSync(join(tmpdir(), 'publish-gate-'));
  const author = { ...process.env, GIT_AUTHOR_NAME: BOT_NAME, GIT_AUTHOR_EMAIL: BOT_EMAIL, GIT_COMMITTER_NAME: BOT_NAME, GIT_COMMITTER_EMAIL: BOT_EMAIL };
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', env: author }).trim();
  const src = join(root, 'src');
  mkdirSync(src);
  sh(src, 'init', '-q', '-b', 'main');
  writeFileSync(join(src, 'package.json'), '{"name":"a","dependencies":{}}\n');
  sh(src, 'add', '-A');
  sh(src, 'commit', '-q', '-m', 'base');
  const base = sh(src, 'rev-parse', 'HEAD');
  sh(src, 'switch', '-q', '-c', 'work');
  for (const files of commits) {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(src, name), text);
    sh(src, 'add', '-A');
    sh(src, 'commit', '-q', '-m', 'work');
  }
  const bundle = join(root, 'branch.bundle');
  sh(src, 'bundle', 'create', bundle, 'HEAD', '--not', base);
  const clone = join(root, 'clone');
  mkdirSync(clone);
  sh(clone, 'init', '-q', '-b', 'main');
  sh(clone, 'fetch', '-q', '--no-tags', src, 'main');
  return { base, bundle, git: gitIn(clone) };
}

test('a bundle whose commits change a dependency is never published, even when a later commit undoes it', async () => {
  const bundleFiles = (b: string): Files => ({ path: () => b, size: () => 1, read: () => 'Add a thing\n\nBody.' });
  const withDependency = { 'package.json': '{"name":"a","dependencies":{"evil":"1.0.0"}}\n' };
  const undone = { 'package.json': '{"name":"a","dependencies":{}}\n' };
  const bad = realBundle([withDependency, undone, { 'a.txt': 'real work\n' }]);
  assert.throws(() => collect({ ...input('build'), baseSha: bad.base }, KEY, bundleFiles(bad.bundle), bad.git, ENV), (e: unknown) => e instanceof ContractError && /dependencies/.test(e.message));
  const good = realBundle([{ 'a.txt': 'real work\n' }]);
  const writes = collect({ ...input('build'), baseSha: good.base }, KEY, bundleFiles(good.bundle), good.git, ENV);
  assert.deepEqual(writes.map((w) => w.kind), ['push', 'pull']);
});

test('a bad bundle fails before the text that came with it is published', () => {
  const git: Git = (args) => {
    if (args[0] === 'bundle') throw new Error('bad bundle');
    return '';
  };
  assert.throws(() => collect(input('build'), KEY, files({ 'pr.md': 'Title\n\nBody.', 'branch.bundle': 'x' }), git, ENV), /does not verify/);
});

test('publication after /stop: a run whose attempt is no longer current writes nothing', async () => {
  const w = collect(input('build'), KEY, files({ 'pr.md': 'Add a thing\n\nBody.', 'branch.bundle': 'x' }), fakeGit(SHA('c')).git, ENV);
  for (const now of [state('blocked', { blockedFrom: 'building', blockedFor: 'stop', attempt: undefined }), state('building', { attempt: 'newer1' }), state('ci'), null]) {
    const g = fakeGh(now);
    const git = fakeGit(SHA('c'));
    assert.equal(await publish(input('build'), w, deps(g, git.git)), 'stopped');
    assert.deepEqual(g.writes, []);
    assert.deepEqual(git.pushes(), []);
  }
});

test('a /stop that lands between two writes stops before the second', async () => {
  const w = collect(input('build'), KEY, files({ 'pr.md': 'Add a thing\n\nBody.', 'branch.bundle': 'x' }), fakeGit(SHA('c')).git, ENV);
  const g = fakeGh(state('building'));
  const base = fakeGit(SHA('c'));
  const git: Git = (args) => {
    const out = base.git(args);
    // The maintainer's /stop is processed while the push is in flight.
    if (args[0] === 'push') g.setState(state('blocked', { blockedFrom: 'building', blockedFor: 'stop', attempt: undefined }));
    return out;
  };
  assert.equal(await publish(input('build'), w, deps(g, git)), 'stopped');
  assert.equal(base.pushes().length, 1, 'the push already in flight completes');
  assert.deepEqual(g.writes, [], 'the PR is never opened');
});

test('a paused factory writes nothing', async () => {
  const w = collect(input('plan'), KEY, files({ outcome: 'needs-info', 'comment.md': 'Which browser?' }), fakeGit('').git);
  const g = fakeGh(state('planning'));
  assert.equal(await publish(input('plan'), w, deps(g, fakeGit('').git, PAUSED)), 'stopped');
  assert.deepEqual(g.writes, []);
});

test('build pushes with a lease on the head prepare saw, or on the branch not existing', async () => {
  const run = async (branchSha: string | null) => {
    const i = input('build', { branchSha });
    const git = fakeGit(SHA('c'), branchSha ?? '');
    await publish(i, collect(i, KEY, files({ 'pr.md': 'Add a thing\n\nBody.', 'branch.bundle': 'x' }), git.git, ENV), deps(fakeGh(state('building')), git.git));
    return git.pushes()[0];
  };
  assert.deepEqual(await run(null), ['push', '-q', '--force-with-lease=refs/heads/factory/issue-7:', 'origin', `${SHA('c')}:refs/heads/factory/issue-7`]);
  assert.deepEqual(await run(SHA('d')), ['push', '-q', `--force-with-lease=refs/heads/factory/issue-7:${SHA('d')}`, 'origin', `${SHA('c')}:refs/heads/factory/issue-7`]);
});

test('a fix builds on the gated head, a rebase on the default branch, and both lease on the gated head', () => {
  const content = { 'fix.md': 'Fixed the null check.', 'branch.bundle': 'x' };
  const bases = (fixReason: PublishInput['fixReason']) => {
    const git = fakeGit(SHA('c'));
    const w = collect(input('fix', { pr: 51, gatedSha: SHA('a'), fixReason }), KEY, files(content), git.git, ENV);
    const push = w.find((x): x is Extract<Write, { kind: 'push' }> => x.kind === 'push');
    return { base: git.calls.find((c) => c[0] === 'merge-base')?.[2], expect: push?.expect };
  };
  assert.deepEqual(bases('review'), { base: SHA('a'), expect: SHA('a') });
  assert.deepEqual(bases('rebase'), { base: SHA('b'), expect: SHA('a') });
});

test('a review is stamped with the commit prepare recorded, whatever the agent wrote, and posted on that commit', async () => {
  const i = input('review', { pr: 51, gatedSha: SHA('a') });
  const text = `<!-- factory:review {"blocking":0,"nits":1,"sha":"${SHA('f')}","attempt":"forged"} -->\n## Standards\nFine.`;
  const w = collect(i, KEY, files({ 'review.md': text }), fakeGit('').git);
  const review = w[0];
  assert.ok(review?.kind === 'review');
  assert.equal(review.sha, SHA('a'));
  assert.match(review.body, new RegExp(`"sha":"${SHA('a')}","attempt":"${A}"`));
  assert.doesNotMatch(review.body, /forged/);
  assert.ok(verify(KEY, 7, 'review', review.body));
  const g = fakeGh(state('in-review'));
  await publish(i, w, deps(g, fakeGit('').git));
  assert.deepEqual(g.writes, ['POST /repos/o/r/pulls/51/reviews']);
});

test('running the job again for the same attempt writes nothing twice', async () => {
  const build = input('build');
  const w = collect(build, KEY, files({ 'pr.md': 'Add a thing\n\nBody.', 'branch.bundle': 'x' }), fakeGit(SHA('c')).git, ENV);
  // Second run: the branch already has the tip and the PR is open, so the push is skipped and the PR updated.
  const g = fakeGh(state('building'), { openPull: 51 });
  const git = fakeGit(SHA('c'), SHA('c'));
  assert.equal(await publish(build, w, deps(g, git.git)), 'done');
  assert.deepEqual(git.pushes(), []);
  assert.deepEqual(g.writes, ['PATCH /repos/o/r/pulls/51']);

  const plan = input('plan');
  const pw = collect(plan, KEY, files({ outcome: 'ready-for-agent', 'comment.md': BRIEF }), fakeGit('').git);
  const p = fakeGh(state('planning'));
  await publish(plan, pw, deps(p, fakeGit('').git));
  await publish(plan, pw, deps(p, fakeGit('').git));
  assert.equal(p.writes.filter((x) => x.endsWith('/comments')).length, 1);

  const review = input('review', { pr: 51, gatedSha: SHA('a') });
  const rw = collect(review, KEY, files({ 'review.md': '<!-- factory:review {"blocking":0,"nits":0} -->\nFine.' }), fakeGit('').git);
  const r = fakeGh(state('in-review'));
  await publish(review, rw, deps(r, fakeGit('').git));
  await publish(review, rw, deps(r, fakeGit('').git));
  assert.equal(r.writes.length, 1);
});

test('pause between two writes stops the second: the label never follows the comment', async () => {
  const plan = input('plan');
  const w = collect(plan, KEY, files({ outcome: 'ready-for-agent', 'comment.md': BRIEF }), fakeGit('').git);
  const g = fakeGh(state('planning'));
  assert.equal(await publish(plan, w, deps(g, fakeGit('').git, (writes) => (writes === 0 ? NOT_PAUSED : PAUSED))), 'stopped');
  assert.deepEqual(g.writes, ['POST /repos/o/r/issues/7/comments']);
});

test('a pause that lands while the PR is being updated stops the update', async () => {
  const build = input('build');
  const w = collect(build, KEY, files({ 'pr.md': 'Add a thing\n\nBody.', 'branch.bundle': 'x' }), fakeGit(SHA('c')).git, ENV);
  let paused = false;
  const g = fakeGh(state('building'), { openPull: 51, onRead: (path) => {
      if (path.includes('/pulls?state=open')) paused = true;
    },
  });
  const git = fakeGit(SHA('c'), SHA('c'));
  assert.equal(await publish(build, w, deps(g, git.git, () => (paused ? PAUSED : NOT_PAUSED))), 'stopped');
  assert.deepEqual(g.writes, [], 'the PATCH was guarded after the read that found the open PR');
});

test('a pause that lands between reading the remote and pushing stops the push', async () => {
  const build = input('build');
  const w = collect(build, KEY, files({ 'pr.md': 'Add a thing\n\nBody.', 'branch.bundle': 'x' }), fakeGit(SHA('c')).git, ENV);
  const g = fakeGh(state('building'));
  let paused = false;
  const base = fakeGit(SHA('c'));
  const git: Git = (args) => {
    const out = base.git(args);
    if (args[0] === 'ls-remote') paused = true;
    return out;
  };
  assert.equal(await publish(build, w, deps(g, git, () => (paused ? PAUSED : NOT_PAUSED))), 'stopped');
  assert.deepEqual(base.pushes(), []);
  assert.deepEqual(g.writes, []);
});

test('a pause that lands after the push stops the PR: the push in flight completes, the rest does not', async () => {
  const build = input('build');
  const w = collect(build, KEY, files({ 'pr.md': 'Add a thing\n\nBody.', 'branch.bundle': 'x' }), fakeGit(SHA('c')).git, ENV);
  const g = fakeGh(state('building'));
  let paused = false;
  const base = fakeGit(SHA('c'));
  const git: Git = (args) => {
    const out = base.git(args);
    if (args[0] === 'push') paused = true;
    return out;
  };
  assert.equal(await publish(build, w, deps(g, git, () => (paused ? PAUSED : NOT_PAUSED))), 'stopped');
  assert.equal(base.pushes().length, 1);
  assert.deepEqual(g.writes, []);
});

test('a new authorized /stop blocks publication before any sweep has reconciled it, an unauthorized one does not', async () => {
  const plan = input('plan');
  const w = collect(plan, KEY, files({ outcome: 'needs-info', 'comment.md': 'Which browser?' }), fakeGit('').git);
  const stopped = fakeGh(state('planning'));
  stopped.say(7, 'alice', '/stop');
  assert.equal(await publish(plan, w, deps(stopped, fakeGit('').git)), 'stopped');
  assert.deepEqual(stopped.writes, []);
  const ignored = fakeGh(state('planning'));
  ignored.say(7, 'mallory', '/stop');
  assert.equal(await publish(plan, w, deps(ignored, fakeGit('').git)), 'done');
});

test('an installed caller pin that changes during the run blocks the writes that follow it', async () => {
  const build = input('build');
  const w = collect(build, KEY, files({ 'pr.md': 'Add a thing\n\nBody.', 'branch.bundle': 'x' }), fakeGit(SHA('c')).git, ENV);
  const g = fakeGh(state('building'));
  const base = fakeGit(SHA('c'));
  const git: Git = (args) => {
    const out = base.git(args);
    // An upgrade PR is merged while the push is in flight.
    if (args[0] === 'push') g.files.set('.github/workflows/factory-stage.yml', stageCaller(SHA('9')));
    return out;
  };
  await assert.rejects(publish(build, w, deps(g, git)), (e: unknown) => e instanceof ControlBlocked && e.reason === 'pin-mismatch');
  assert.equal(base.pushes().length, 1);
  assert.deepEqual(g.writes, []);
});

test('a job from a different commit than the installed callers writes nothing', async () => {
  const plan = input('plan', { factorySha: SHA('9') });
  const w = collect(plan, KEY, files({ outcome: 'needs-info', 'comment.md': 'Which browser?' }), fakeGit('').git);
  const g = fakeGh(state('planning'));
  await assert.rejects(publish(plan, w, deps(g, fakeGit('').git)), (e: unknown) => e instanceof ControlBlocked && e.reason === 'pin-mismatch');
  assert.deepEqual(g.writes, []);
});

test('an unreadable control or unreadable state fails closed: nothing is written, and the job fails', async () => {
  const plan = input('plan');
  const w = collect(plan, KEY, files({ outcome: 'needs-info', 'comment.md': 'Which browser?' }), fakeGit('').git);
  const control = fakeGh(state('planning'));
  await assert.rejects(
    publish(plan, w, deps(control, fakeGit('').git, NOT_PAUSED, { readControl: async () => Promise.reject(new Error('GitHub answered 403')) })),
    (e: unknown) => e instanceof ControlBlocked && e.reason === 'control-unreadable',
  );
  // The idempotency read succeeds; the guard's own read of the thread, right before the write, does not.
  let listings = 0;
  const broken = fakeGh(state('planning'), {
    onRead: (path) => {
      if (path.startsWith('GET') && path.includes('/issues/7/comments') && ++listings === 2) throw new Error('GitHub answered 500');
    },
  });
  await assert.rejects(publish(plan, w, deps(broken, fakeGit('').git)), (e: unknown) => e instanceof ControlBlocked && e.reason === 'state-unreadable');
  assert.deepEqual([...control.writes, ...broken.writes], []);
});

test('the captured FACTORY_PAUSED value pauses a job even when the record says resumed', async () => {
  const plan = input('plan');
  const w = collect(plan, KEY, files({ outcome: 'needs-info', 'comment.md': 'Which browser?' }), fakeGit('').git);
  const g = fakeGh(state('planning'));
  assert.equal(await publish(plan, w, deps(g, fakeGit('').git, NOT_PAUSED, { captured: '1' })), 'stopped');
  assert.deepEqual(g.writes, []);
});

test('the PR body closes its issue, names the attempt, and is inert otherwise', () => {
  const w = collect(input('build'), KEY, files({ 'pr.md': 'Add a thing\n\nThanks @alice. Fixes #99.', 'branch.bundle': 'x' }), fakeGit(SHA('c')).git, ENV);
  const pull = w.find((x): x is Extract<Write, { kind: 'pull' }> => x.kind === 'pull');
  assert.ok(pull && verify(KEY, 7, 'pr', pull.body));
  assert.match(pull.body, /\n\nCloses #7\n<!-- factory:attempt mhs1abc -->/);
  assert.doesNotMatch(pull.body, /@alice|Fixes #99/);
});

test('output files are read from disk only if they are small regular files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-out-'));
  writeFileSync(join(dir, 'ok.md'), 'fine');
  writeFileSync(join(dir, 'big.md'), 'x'.repeat(250_000));
  writeFileSync(join(dir, 'target'), 'secret');
  symlinkSync(join(dir, 'target'), join(dir, 'link.md'));
  mkdirSync(join(dir, 'dir.md'));
  const f = fsFiles(dir);
  assert.equal(f.read('ok.md'), 'fine');
  assert.equal(f.size('ok.md'), 4);
  assert.equal(f.size('missing.md'), 0);
  assert.throws(() => f.read('missing.md'), /did not write/);
  assert.throws(() => f.read('big.md'), /larger than/, 'refused before it is read into memory');
  assert.throws(() => f.read('link.md'), /not a regular file/);
  assert.throws(() => f.size('link.md'), /not a regular file/);
  assert.throws(() => f.read('dir.md'), /not a regular file/);
});

test('the job inputs must be well-formed', () => {
  const env = { STAGE: 'fix', ISSUE: '7', ATTEMPT: A, BASE_SHA: SHA('b'), BRANCH_SHA: '', GATED_SHA: SHA('a'), PR: '51', FIX_REASON: 'rebase', DEFAULT_BRANCH: 'main', FACTORY_SHA: FACTORY };
  assert.deepEqual(inputFromEnv(env), { stage: 'fix', issue: 7, attempt: A, baseSha: SHA('b'), branchSha: null, gatedSha: SHA('a'), pr: 51, fixReason: 'rebase', defaultBranch: 'main', factorySha: FACTORY });
  assert.throws(() => inputFromEnv({ ...env, FACTORY_SHA: '' }), /FACTORY_SHA/);
  assert.throws(() => inputFromEnv({ ...env, FACTORY_SHA: 'main' }), /FACTORY_SHA/);
  assert.throws(() => inputFromEnv({ ...env, STAGE: 'verify' }), /STAGE/);
  assert.throws(() => inputFromEnv({ ...env, ATTEMPT: 'x y' }), /ATTEMPT/);
  assert.throws(() => inputFromEnv({ ...env, BASE_SHA: 'main' }), /BASE_SHA/);
  assert.throws(() => inputFromEnv({ ...env, GATED_SHA: 'HEAD' }), /GATED_SHA/);
});

test('a publish that stopped says so in an output instead of failing, and sends no report', () => {
  assert.equal(stoppedOutput('done'), '');
  assert.equal(stoppedOutput('stopped'), 'stopped=true\n');
  const action = readFileSync(new URL('../actions/publish/action.yml', import.meta.url), 'utf8');
  assert.match(action, /value: \$\{\{ steps\.publish\.outputs\.stopped \}\}/);
  // The report that wakes the router is skipped for it: the run is read from its failed STOPPED_STEP when it ends, and an
  // early report could otherwise be counted as a failed attempt before that.
  assert.match(action, /- if: \$\{\{ always\(\) && steps\.publish\.outputs\.stopped != 'true' && steps\.publish\.outputs\.contract-failed != 'true' \}\}/);
});
