// The router's mutations, one guard before each: a pause, a stop, a change by someone else or a moved pin stops the
// next write. Reads are never guarded; a stop is the one thing that goes through a pause.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError } from '../router/config.ts';
import { ControlBlocked } from '../router/control.ts';
import type { Action, IssueSnapshot } from '../router/decide.ts';
import { addLabel, createComment, type Gh, markReady, setStageLabel } from '../router/github.ts';
import { type FactoryState, parseState, renderState } from '../router/markers.ts';
import { type Apply, applyActions, classify, guardedGh, type MutationGuard, reportConfigError, stopAnnouncements, stopOnlyGh } from '../router/mutations.ts';
import type { Loaded } from '../router/snapshot.ts';
import { ATTEMPT, controls, FAILURE, ISSUE, NOT_PAUSED, OTHER_SHA, PAUSED, RESULT, SHA, stageCaller, state, type World, world } from './guard-fixtures.ts';

const REPO = 'o/app';
const COMMENTS = `POST /repos/${REPO}/issues/${ISSUE}/comments`;
const LABELS = `POST /repos/${REPO}/issues/${ISSUE}/labels`;
const DISPATCH = `POST /repos/${REPO}/actions/workflows/factory-stage.yml/dispatches`;
const CANCEL = `POST /repos/${REPO}/actions/runs/900/cancel`;
const unlabel = (label: string) => `DELETE /repos/${REPO}/issues/${ISSUE}/labels/${encodeURIComponent(label)}`;

function loaded(st: FactoryState | null, labels: string[] = []): Map<number, Loaded> {
  const snap: IssueSnapshot = { number: ISSUE, state: st, retiredKey: false, labels, queuedBy: null, brief: null, pr: null, review: null, lastCommand: null, lastChangesRequested: null, lastRun: null };
  return new Map([[ISSUE, { snap, stateCommentId: null, prNodeId: 'PR_node', newerState: false }]]);
}

function applying(w: World, control = NOT_PAUSED as Parameters<typeof controls>[1], extra: Partial<Apply> = {}): { a: Apply; reads: () => number } {
  const c = controls(w, control);
  return { a: { ref: 'main', dry: false, control: c.deps, factorySha: SHA, ...extra }, reads: c.reads };
}

const save = (st: FactoryState): Action => ({ kind: 'save', issue: ISSUE, state: st });
const reasons = (blocked: readonly ControlBlocked[]) => blocked.map((b) => b.reason);

test('graphql reads and writes are told apart by the operation, not by every POST', () => {
  assert.equal(classify('GET', '/repos/o/app/issues/7', undefined), 'read');
  assert.equal(classify('POST', '/graphql', { query: 'query($ids: [ID!]!) { nodes(ids: $ids) { id } }' }), 'read');
  assert.equal(classify('POST', '/graphql', { query: '# a comment about a mutation\nquery { viewer { login } }' }), 'read');
  assert.equal(classify('POST', '/graphql', { query: 'query($n: String) { search(query: "mutation") { issueCount } }', variables: { n: 'mutation' } }), 'read', 'the word in a string is not an operation');
  assert.equal(classify('POST', '/graphql', { query: 'mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { clientMutationId } }' }), 'write');
  assert.equal(classify('POST', '/graphql', { query: 'query A { viewer { login } }\nmutation B { addStar(input: {}) { clientMutationId } }' }), 'write', 'a document that holds a mutation is a write');
  for (const query of ['{ viewer { login } }', 'subscription { x }', '', undefined, 7]) assert.equal(classify('POST', '/graphql', { query }), 'write', String(query));
  assert.equal(classify('POST', '/graphql', undefined), 'write');
  for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) assert.equal(classify(method, '/repos/o/app/issues/7/comments', {}), 'write', method);
});

test('a guarded client guards every write, immediately before it, and no read', async () => {
  const w = world();
  const log: string[] = [];
  const guard: MutationGuard = async () => {
    log.push('guard');
  };
  const gh: Gh = {
    repo: w.gh.repo,
    call: async (m, p, b) => {
      log.push(`${m} ${p}`);
      return w.gh.call(m, p, b);
    },
  };
  const g = guardedGh(gh, guard);
  await g.call('GET', `/repos/${REPO}/issues/${ISSUE}/comments?page=1`);
  assert.deepEqual(log, [`GET /repos/${REPO}/issues/${ISSUE}/comments?page=1`], 'a read');
  log.length = 0;
  await createComment(g, ISSUE, 'hello');
  assert.deepEqual(log, ['guard', COMMENTS]);
  log.length = 0;
  await markReady(g, 'PR_node');
  assert.deepEqual(log, ['guard', 'POST /graphql']);
  assert.equal(g.repo, gh.repo);
});

test('a guard that refuses means the request is never sent', async () => {
  const w = world();
  const g = guardedGh(w.gh, async () => {
    throw new ControlBlocked('paused', 'the factory is paused');
  });
  await assert.rejects(addLabel(g, ISSUE, 'agent:building'), ControlBlocked);
  await assert.rejects(markReady(g, 'PR_node'), ControlBlocked);
  assert.deepEqual(w.writes, []);
});

test('pause between label writes stops the second', async () => {
  const w = world();
  let allowed = 1;
  const g = guardedGh(w.gh, async () => {
    if (allowed-- <= 0) throw new ControlBlocked('paused', 'the factory is paused');
  });
  await assert.rejects(setStageLabel(g, ISSUE, ['agent:queued'], 'agent:building'), ControlBlocked);
  assert.deepEqual(w.writes, [LABELS]);
});

test('the stop-only client lets through only what persisting a stop needs', async () => {
  const w = world();
  const g = stopOnlyGh(w.gh, async () => {});
  await createComment(g, ISSUE, 'state');
  await g.call('PATCH', `/repos/${REPO}/issues/comments/1`, { body: 'state' });
  await addLabel(g, ISSUE, 'agent:blocked');
  await g.call('DELETE', `/repos/${REPO}/issues/${ISSUE}/labels/agent%3Abuilding`);
  await g.call('POST', `/repos/${REPO}/actions/runs/900/cancel`);
  await g.call('GET', `/repos/${REPO}/issues/${ISSUE}/comments?page=1`);
  const before = w.writes.length;
  for (const [m, p] of [
    ['POST', `/repos/${REPO}/actions/workflows/factory-stage.yml/dispatches`],
    ['POST', `/repos/${REPO}/pulls`],
    ['PATCH', `/repos/${REPO}/pulls/51`],
    ['POST', `/repos/${REPO}/pulls/51/reviews`],
    ['POST', `/repos/${REPO}/pulls/51/requested_reviewers`],
    ['PUT', `/repos/${REPO}/contents/x`],
    ['POST', '/graphql'],
  ] as const) {
    await assert.rejects(g.call(m, p, { query: 'mutation { x }' }), (e: unknown) => e instanceof ControlBlocked && e.reason === 'stop-only', `${m} ${p}`);
  }
  assert.equal(w.writes.length, before, 'nothing else was sent');
});

test('pause between a save and its label stops the label, and dispatch stays unsent', async () => {
  const w = world(state('queued', { attempt: undefined }));
  const next = state('building', { since: '2026-11-10T09:10:00.000Z' });
  const { a } = applying(w, (writes) => (writes === 0 ? NOT_PAUSED : PAUSED));
  const blocked = await applyActions(a, loaded(state('queued', { attempt: undefined }), ['agent:queued']), [save(next), { kind: 'dispatch', issue: ISSUE, workflow: 'build', attempt: ATTEMPT }]);
  assert.deepEqual(w.writes, [COMMENTS], 'the state comment is the one write that went out');
  assert.deepEqual(reasons(blocked), ['paused']);
});

test('after its own save the router may dispatch: the expected state advances', async () => {
  const w = world(state('queued', { attempt: undefined }));
  const next = state('building', { since: '2026-11-10T09:10:00.000Z' });
  const { a } = applying(w);
  const blocked = await applyActions(a, loaded(state('queued', { attempt: undefined }), ['agent:queued']), [save(next), { kind: 'dispatch', issue: ISSUE, workflow: 'build', attempt: ATTEMPT }]);
  assert.deepEqual(blocked, []);
  assert.deepEqual(w.writes, [COMMENTS, LABELS, unlabel('agent:queued'), DISPATCH]);
});

test('a state someone else saved since the router loaded blocks the write', async () => {
  const w = world(state('queued', { attempt: undefined }));
  const { a } = applying(w);
  // The issue moved on while the router was deciding.
  w.setState(state('building', { since: '2026-11-10T09:05:00.000Z', attempt: 'other1' }));
  const blocked = await applyActions(a, loaded(state('queued', { attempt: undefined })), [save(state('planning', { since: '2026-11-10T09:10:00.000Z' })), { kind: 'dispatch', issue: ISSUE, workflow: 'plan', attempt: ATTEMPT }]);
  assert.deepEqual(w.writes, []);
  assert.deepEqual(reasons(blocked), ['state-changed'], 'the rest of that issue is skipped without another guard');
});

test('unreadable state blocks the write', async () => {
  const w = world(state('queued', { attempt: undefined }));
  const failingGh: Gh = { repo: w.gh.repo, call: async (m, p, b) => (m === 'GET' && p.includes('/comments') ? Promise.reject(new Error('GitHub answered 500')) : w.gh.call(m, p, b)) };
  const { a } = applying(w);
  const blocked = await applyActions({ ...a, control: { ...a.control, gh: failingGh } }, loaded(state('queued', { attempt: undefined })), [{ kind: 'comment', issue: ISSUE, body: 'hello' }]);
  assert.deepEqual(w.writes, []);
  assert.deepEqual(reasons(blocked), ['state-unreadable']);
});

test('a /stop that has not been reconciled blocks a dispatch; an unauthorized one does not', async () => {
  const w = world(state('planning'));
  w.say('alice', '/stop');
  const dispatch: Action = { kind: 'dispatch', issue: ISSUE, workflow: 'plan', attempt: ATTEMPT };
  assert.deepEqual(reasons(await applyActions(applying(w).a, loaded(state('planning')), [dispatch])), ['stop-requested']);
  assert.deepEqual(w.writes, []);
  const other = world(state('planning'));
  other.say('mallory', '/stop');
  assert.deepEqual(await applyActions(applying(other).a, loaded(state('planning')), [dispatch]), []);
  assert.deepEqual(other.writes, [DISPATCH]);
});

test('a moved caller pin stops the router writing, for every issue, without more reads', async () => {
  const w = world(state('planning'));
  const { a } = applying(w, NOT_PAUSED, { factorySha: OTHER_SHA });
  const actions: Action[] = [
    { kind: 'comment', issue: ISSUE, body: 'one' },
    { kind: 'comment', issue: ISSUE, body: 'two' },
  ];
  const blocked = await applyActions(a, loaded(state('planning')), actions);
  assert.deepEqual(w.writes, []);
  assert.deepEqual(reasons(blocked), ['pin-mismatch'], 'one block; the second action is skipped');
});

test('the caller pins are read once per default-branch commit, and read again when the branch moves', async () => {
  const w = world(state('planning'));
  const reads: string[] = [];
  const counting: Gh = {
    repo: w.gh.repo,
    call: async (m, p, b) => {
      if (m === 'GET' && p.includes('/contents/.github/workflows/')) reads.push(p);
      return w.gh.call(m, p, b);
    },
  };
  const c = controls({ ...w, gh: counting });
  const a: Apply = { ref: 'main', dry: false, control: c.deps, factorySha: SHA };
  const comment = (body: string): Action => ({ kind: 'comment', issue: ISSUE, body });
  assert.deepEqual(await applyActions(a, loaded(state('planning')), [comment('one'), comment('two')]), []);
  const once = reads.length;
  assert.ok(once > 0 && once <= 4, `one read of each caller for the first write, none for the second (${once})`);
  assert.ok(reads.every((r) => !r.endsWith('ref=main')), 'read at the commit that was checked, never at the branch name');
  // An upgrade merged mid-run moves the branch: the next write reads the callers again and is stopped.
  w.setFile('factory-stage.yml', stageCaller(OTHER_SHA));
  const blocked = await applyActions(a, loaded(state('planning')), [comment('three')]);
  assert.deepEqual(reasons(blocked), ['pin-mismatch']);
  assert.ok(reads.length > once);
  assert.equal(w.writes.length, 2);
});

test('paused, only a stop persists: the blocked state, its labels, the cancellation and its announcement', async () => {
  const w = world(state('building'));
  w.say('alice', '/stop');
  const stopped = state('blocked', { since: '2026-11-10T09:40:00.000Z', blockedFrom: 'building', blockedFor: 'stop', attempt: undefined });
  // The control cannot even be read: the stop does not depend on it.
  const { a, reads } = applying(w, () => {
    throw new Error('GitHub answered 403');
  });
  const actions: Action[] = [save(stopped), { kind: 'cancel', issue: ISSUE, workflow: 'build', attempt: ATTEMPT }, { kind: 'comment', issue: ISSUE, body: 'Factory stopped' }, { kind: 'dispatch', issue: ISSUE, workflow: 'build', attempt: ATTEMPT }];
  const blocked = await applyActions(a, loaded(state('building'), ['agent:building']), actions);
  assert.deepEqual(w.writes, [COMMENTS, LABELS, unlabel('agent:building'), CANCEL, COMMENTS], 'the announcement goes out with the stop');
  assert.deepEqual(reasons(blocked), ['control-unreadable'], 'the dispatch is work, and is blocked');
  assert.ok(reads() > 0);
});

test('a comment is a stop announcement only after a stop save of the same issue in the same batch', () => {
  const stopped = state('blocked', { blockedFrom: 'building', blockedFor: 'stop', attempt: undefined });
  const announce: Action = { kind: 'comment', issue: ISSUE, body: 'Factory stopped' };
  const before: Action = { kind: 'comment', issue: ISSUE, body: 'earlier' };
  const other: Action = { kind: 'comment', issue: ISSUE + 1, body: 'elsewhere' };
  const found = stopAnnouncements([before, save(stopped), announce, other]);
  assert.deepEqual([...found], [announce]);
  assert.equal(stopAnnouncements([save(state('blocked', { blockedFor: 'attempts' })), announce]).size, 0, 'another block is not a stop');
});

test('paused, a save that is not a stop writes nothing', async () => {
  const w = world(state('awaiting-approval', { approvalFor: 'plan', attempt: undefined }));
  w.say('alice', '/approve');
  const { a } = applying(w, PAUSED);
  const blocked = await applyActions(a, loaded(state('awaiting-approval', { approvalFor: 'plan', attempt: undefined })), [save(state('building', { since: '2026-11-10T09:45:00.000Z' })), { kind: 'dispatch', issue: ISSUE, workflow: 'build', attempt: ATTEMPT }]);
  assert.deepEqual(w.writes, []);
  assert.deepEqual(reasons(blocked), ['paused']);
});

test('a stop that is no longer authorized persists nothing and cancels nothing', async () => {
  const w = world(state('building'));
  w.say('mallory', '/stop');
  const stopped = state('blocked', { since: '2026-11-10T09:40:00.000Z', blockedFrom: 'building', blockedFor: 'stop', attempt: undefined });
  const blocked = await applyActions(applying(w, PAUSED).a, loaded(state('building')), [save(stopped), { kind: 'cancel', issue: ISSUE, workflow: 'build', attempt: ATTEMPT }]);
  assert.deepEqual(w.writes, []);
  assert.deepEqual(reasons(blocked), ['stop-withdrawn']);
});

test('cancellation is a control-plane exception: a paused factory still cancels', async () => {
  const w = world(state('building'));
  const blocked = await applyActions(applying(w, PAUSED).a, loaded(state('building')), [{ kind: 'cancel', issue: ISSUE, workflow: 'build', attempt: ATTEMPT }]);
  assert.deepEqual(blocked, []);
  assert.deepEqual(w.writes, [CANCEL]);
});

test('marking a PR ready is guarded as the mutation it is', async () => {
  const w = world(state('ready', { pr: 51, attempt: undefined }));
  const snapshots = loaded(state('ready', { pr: 51, attempt: undefined }));
  const l = snapshots.get(ISSUE);
  if (l) l.snap.pr = { number: 51, headSha: 'h', open: true, base: 'main', draft: true, conflicting: false, files: [], signed: true, attempt: null };
  const blocked = await applyActions(applying(w, PAUSED).a, snapshots, [{ kind: 'pr-ready', issue: ISSUE, pr: 51, reviewer: 'alice' }]);
  assert.deepEqual(w.writes, []);
  assert.deepEqual(reasons(blocked), ['paused']);
  const open = await applyActions(applying(w).a, snapshots, [{ kind: 'pr-ready', issue: ISSUE, pr: 51, reviewer: 'alice' }]);
  assert.deepEqual(open, []);
  assert.deepEqual(w.writes, ['POST /graphql', `POST /repos/${REPO}/pulls/51/requested_reviewers`]);
});

test('a dry run writes nothing and reads no control', async () => {
  const w = world(state('planning'));
  const { a, reads } = applying(w, NOT_PAUSED, { dry: true });
  assert.deepEqual(await applyActions(a, loaded(state('planning')), [{ kind: 'comment', issue: ISSUE, body: 'x' }]), []);
  assert.deepEqual(w.writes, []);
  assert.equal(reads(), 0);
});

test('a config error is reported to queued issues only while the factory is not paused', async () => {
  const w = world(state('queued', { attempt: undefined }));
  w.f.repo.issues[0]?.labels.push('agent:queued');
  const err = new ConfigError('roles is missing');
  const paused = controls(w, PAUSED);
  await reportConfigError({ dry: false, control: paused.deps, ref: 'main', factorySha: SHA }, err);
  assert.deepEqual(w.writes, []);
  const open = controls(w);
  await reportConfigError({ dry: false, control: open.deps, ref: 'main', factorySha: SHA }, err);
  assert.deepEqual(w.writes, [COMMENTS]);
  // The issue whose event woke the run is told once, even when it is also queued.
  w.writes.length = 0;
  await reportConfigError({ dry: false, control: open.deps, ref: 'main', factorySha: SHA }, err, ISSUE);
  assert.deepEqual(w.writes, [COMMENTS]);
});

// The state the router saved and the state GitHub hands back are the same state even when their keys are in another
// order: parseState builds its keys in a fixed order, a transition appends the keys it adds.
const parsed = (st: FactoryState): FactoryState | null => parseState(renderState(st));
const REALISTIC: Partial<FactoryState> = { queuedBy: 'alice', brief: 4, gatedSha: 'c'.repeat(40), verifiedSha: 'c'.repeat(40) };

test('a transition that adds keys behind existing ones is not mistaken for someone else changing the state', async () => {
  const stopping = state('building', REALISTIC);
  const w = world(stopping);
  w.say('alice', '/stop');
  const stopped = { ...stopping, stage: 'blocked' as const, blockedFrom: 'building' as const, blockedFor: 'stop' as const, attempt: undefined, since: '2026-11-10T09:40:00.000Z' };
  // What the router loads is what parseState returns, in its key order.
  const l = loaded(parsed(stopping), ['agent:building']);
  const blocked = await applyActions(applying(w, PAUSED).a, l, [save(stopped), { kind: 'cancel', issue: ISSUE, workflow: 'build', attempt: ATTEMPT }]);
  assert.deepEqual(blocked, []);
  assert.deepEqual(w.writes, [COMMENTS, LABELS, unlabel('agent:building'), CANCEL]);

  const approving = state('awaiting-approval', { ...REALISTIC, approvalFor: 'plan', attempt: undefined, approvedTouches: undefined });
  const v = world(approving);
  const building = { ...approving, approvalFor: undefined, approvedTouches: ['docs/a.md'], attempt: 'next1', stage: 'building' as const, since: '2026-11-10T09:50:00.000Z' };
  const done = await applyActions(applying(v).a, loaded(parsed(approving), ['agent:awaiting-approval']), [save(building), { kind: 'dispatch', issue: ISSUE, workflow: 'build', attempt: 'next1' }]);
  assert.deepEqual(done, []);
  assert.deepEqual(v.writes, [COMMENTS, LABELS, unlabel('agent:awaiting-approval'), DISPATCH]);
});

test('a state that holds a failure and a latest result is read back as the state the router wrote, so its next write goes through', async () => {
  const before = state('building', { ...REALISTIC, attempt: ATTEMPT });
  const w = world(before);
  const blocked: FactoryState = { ...before, stage: 'blocked', blockedFrom: 'building', blockedFor: 'environment', attempt: undefined, since: '2026-11-10T09:40:00.000Z', failure: FAILURE, latestResult: RESULT };
  const done = await applyActions(applying(w).a, loaded(parsed(before), ['agent:building']), [save(blocked), { kind: 'comment', issue: ISSUE, body: 'Factory stopped at **building**.' }]);
  assert.deepEqual(reasons(done), [], 'the guard before the comment found the state it had just written');
  assert.equal(w.writes.filter((x) => x === COMMENTS).length, 2, 'the state comment and the explanation');
  // What it wrote reads as version 2 and comes back whole.
  const body = w.f.repo.issues[0]?.thread?.findLast((c) => /factory:state/.test(c.body))?.body ?? '';
  assert.match(body, /"v":2,/);
  assert.deepEqual(parseState(body)?.failure, FAILURE);
  assert.deepEqual(parseState(body)?.latestResult, RESULT);
});
