// What a guard decides, before any mutation: the control record and the captured pause, the installed caller pins,
// the issue's fresh signed state, and a /stop that arrived but was not yet reconciled.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ROUTER_LOGIN, STATE_VERSION } from '../router/config.ts';
import { ControlBlocked, type ControlDeps, checkControl, checkPins, parsePins } from '../router/control.ts';
import { type ControlRecord, readControl, recordHash, renderControlRecord } from '../router/control-record.ts';
import type { Gh } from '../router/github.ts';
import { renderState } from '../router/markers.ts';
import { guardPublication } from '../router/mutations.ts';
import type { PublishInput } from '../router/publish.ts';
import { parseReleaseManifest } from '../router/release-manifest.ts';
import { sign } from '../router/sign.ts';
import { fake, fakeRepo } from './fake-github.ts';
import { AFTER, ATTEMPT, BEFORE, controlCaller, controls, FAILURE, ISSUE, KEY, NOT_PAUSED, OTHER_SHA, PAUSED, PR, person, RESULT, routerCaller, SHA, stageCaller, state, world } from './guard-fixtures.ts';

const input = (extra: Partial<PublishInput> = {}): PublishInput => ({
  stage: 'build',
  issue: ISSUE,
  attempt: ATTEMPT,
  baseSha: 'b'.repeat(40),
  branchSha: null,
  gatedSha: null,
  pr: null,
  fixReason: null,
  defaultBranch: 'main',
  factorySha: SHA,
  preparedSha: SHA,
  outputVersion: 1,
  runId: '9001',
  runAttempt: 1,
  ...extra,
});

const reason = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof ControlBlocked, `a ControlBlocked, not ${String(err)}`);
    return err.reason;
  }
  return 'allowed';
};

// A guard that cannot read something must stop, whatever it is that the API refuses.
const failing = (gh: Gh, pattern: RegExp): Gh => ({
  repo: gh.repo,
  call: async (method, path, body) => {
    if (pattern.test(`${method} ${path}`)) throw new Error('GitHub answered 500');
    return gh.call(method, path, body);
  },
});

test('with nothing wrong, a publication guard lets the write through', async () => {
  const w = world();
  await guardPublication(input(), controls(w).deps);
});

test('a pause in the signed record blocks, and so does the captured FACTORY_PAUSED value', async () => {
  const w = world();
  assert.equal(await reason(guardPublication(input(), controls(w, PAUSED).deps)), 'paused');
  // A resume record does not lift the value the caller captured when the run started.
  assert.equal(await reason(guardPublication(input(), controls(w, NOT_PAUSED, { captured: '1' }).deps)), 'paused');
  assert.equal(await reason(checkControl(controls(w, { record: null, retired: true }).deps)), 'paused', 'a retired key means paused');
  assert.equal(await reason(checkControl(controls(w, { record: null, retired: false, broken: 'the control issue is missing' }).deps)), 'paused', 'so does a broken control issue');
});

test('the pause is read fresh on every guard call, not once', async () => {
  const w = world();
  let paused = false;
  const c = controls(w, () => (paused ? PAUSED : NOT_PAUSED));
  await guardPublication(input(), c.deps);
  paused = true;
  assert.equal(await reason(guardPublication(input(), c.deps)), 'paused');
  assert.equal(c.reads(), 2);
});

test('an unreadable control fails closed, however it fails', async () => {
  const w = world();
  const throwing = controls(w, () => {
    throw new Error('GitHub answered 403');
  });
  assert.equal(await reason(guardPublication(input(), throwing.deps)), 'control-unreadable');
  const c = controls(w);
  // The real reader over a control issue GitHub cannot answer for.
  const repo = fake(fakeRepo({ issues: [{ number: 3, labels: [], author: ROUTER_LOGIN, thread: [] }] }));
  const down: ControlDeps = { ...c.deps, gh: failing(repo.host.gh, /graphql/), readControl: (gh, key) => readControl(gh, key, '3') };
  assert.equal(await reason(checkControl(down)), 'control-unreadable');
});

test('the signed record read through the real reader pauses a guard, and a resume record releases it', async () => {
  const rec = (rev: number, prev: string | null, paused: boolean): ControlRecord => ({ version: 1, rev, prev, paused, actor: 'alice', at: '2026-11-10T08:00:00.000Z' });
  const first = renderControlRecord(KEY, 3, rec(1, null, false));
  const second = renderControlRecord(KEY, 3, rec(2, recordHash(first), true));
  const third = renderControlRecord(KEY, 3, rec(3, recordHash(second), false));
  const guard = async (bodies: string[]) => {
    const repo = fake(fakeRepo({ issues: [{ number: 3, labels: [], author: ROUTER_LOGIN, thread: bodies.map((body) => ({ author: ROUTER_LOGIN, body })) }] }));
    const c = controls(world(), NOT_PAUSED, { gh: repo.host.gh, readControl: (gh, key) => readControl(gh, key, '3') });
    return reason(checkControl(c.deps));
  };
  assert.equal(await guard([first, second]), 'paused');
  assert.equal(await guard([first, second, third]), 'allowed');
});

test('installed caller pins must all equal the commit the guard runs from', async () => {
  const mismatch = async (pins: Record<string, string | null>) => reason(checkPins(world(state('building'), { pins }).gh, 'main', SHA));
  assert.equal(await mismatch({}), 'allowed');
  assert.equal(await mismatch({ 'factory-router.yml': routerCaller(OTHER_SHA) }), 'pin-mismatch');
  assert.equal(await mismatch({ 'factory-stage.yml': stageCaller(SHA, OTHER_SHA) }), 'pin-mismatch', 'one stale pin among several is a mismatch');
  assert.equal(await mismatch({ 'factory-stage.yml': stageCaller(OTHER_SHA, SHA) }), 'pin-mismatch');
  assert.equal(await mismatch({ 'factory-control.yml': controlCaller(OTHER_SHA) }), 'pin-mismatch', 'the control caller counts like the others');
  assert.equal(await mismatch({ 'factory-control.yml': controlCaller(SHA) }), 'allowed');
  // A legacy install has no control caller: unsigned status is never trusted, so nothing is written until it has one.
  assert.equal(await mismatch({ 'factory-control.yml': null }), 'pin-unreadable', 'the control caller is required');
  assert.equal(await mismatch({ 'factory-control.yml': 'name: factory-control\n' }), 'pin-unreadable', 'a control caller with no pin');
  await assert.rejects(checkPins(world(state('building'), { pins: { 'factory-control.yml': null } }).gh, 'main', SHA), /factory-control\.yml is missing.*upgrade/);
  assert.equal(await mismatch({ 'factory-router.yml': null }), 'pin-unreadable', 'a required caller that is gone');
  assert.equal(await mismatch({ 'factory-stage.yml': 'name: factory-stage\n' }), 'pin-unreadable', 'a caller with no pin');
  assert.equal(await mismatch({ 'factory-stage.yml': stageCaller('main') }), 'pin-mismatch', 'a moving ref is not a pin');
});

test('a reference the guard cannot read blocks, even beside a readable one', async () => {
  const at = (file: string) => `o/agent-factory/.github/workflows/${file}@${SHA}`;
  const blocked = async (text: string) => reason(checkPins(world(state('building'), { pins: { 'factory-stage.yml': text } }).gh, 'main', SHA));
  const plain = `jobs:\n  a:\n    uses: ${at('stage.yml')}\n`;
  assert.equal(await blocked(plain), 'allowed');
  // Quoted, templated and flow-style references were skipped by the old reader, so a caller with one plain reference at the running pin
  // and one of these read as a single, healthy pin.
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub expression, written into a caller
  const templated = 'jobs:\n  b:\n    uses: ${{ vars.REF }}\n';
  const cases: [string, string][] = [
    ['a double-quoted reference', `${plain}  b:\n    uses: "o/agent-factory/.github/workflows/verify.yml@${OTHER_SHA}"\n`],
    ['a single-quoted reference', `${plain}  b:\n    uses: 'o/agent-factory/.github/workflows/verify.yml@${OTHER_SHA}'\n`],
    ['a templated reference', `${plain}${templated.replace('jobs:\n', '')}`],
    ['a flow mapping', `${plain}  b: { uses: o/agent-factory/.github/workflows/verify.yml@${OTHER_SHA} }\n`],
    ['a value on the next line', `${plain}  b:\n    uses:\n      o/agent-factory/.github/workflows/verify.yml@${OTHER_SHA}\n`],
    ['an anchor', `${plain}  b:\n    uses: &ref o/agent-factory/.github/workflows/verify.yml@${OTHER_SHA}\n`],
  ];
  for (const [what, text] of cases) assert.equal(await blocked(text), 'pin-unreadable', what);
  await assert.rejects(checkPins(world(state('building'), { pins: { 'factory-stage.yml': cases[0]?.[1] ?? '' } }).gh, 'main', SHA), /factory-stage\.yml.*line 5/s);
  assert.equal(await blocked(`${plain}  b:\n    uses: "o/agent-factory/.github/workflows/verify.yml@${SHA}"\n`), 'pin-unreadable', 'quoted at the right pin is still unread, never assumed');
  assert.equal(await blocked(`${plain}  b:\n    uses: ${at('verify.yml')} # the same pin\n`), 'allowed', 'a trailing comment is fine');
});

test('the setup caller is checked when installed and never required: an established install keeps working without it', async () => {
  const setup = (sha: string) => `name: factory-setup\njobs:\n  setup:\n    uses: o/agent-factory/.github/workflows/setup.yml@${sha}\n`;
  const mismatch = async (pins: Record<string, string | null>, options?: { requireSetup?: boolean }) => reason(checkPins(world(state('building'), { pins }).gh, 'main', SHA, options));
  assert.equal(await mismatch({}), 'allowed', 'a legacy install without a setup caller still dispatches');
  assert.equal(await mismatch({ 'factory-setup.yml': setup(SHA) }), 'allowed');
  assert.equal(await mismatch({ 'factory-setup.yml': setup(OTHER_SHA) }), 'pin-mismatch', 'an installed setup caller pinned elsewhere is a mixed set');
  assert.equal(await mismatch({ 'factory-setup.yml': 'name: factory-setup\n' }), 'pin-unreadable', 'an installed setup caller with no pin');
  assert.equal(await mismatch({}, { requireSetup: true }), 'pin-unreadable', 'setup verification itself needs the caller');
  await assert.rejects(checkPins(world().gh, 'main', SHA, { requireSetup: true }), /factory-setup\.yml is missing.*predates setup verification.*upgrade/);
  assert.equal(await mismatch({ 'factory-setup.yml': setup(SHA) }, { requireSetup: true }), 'allowed');
});

test('a malformed factory commit, or a pin read that fails, blocks', async () => {
  const w = world();
  for (const factorySha of ['', 'main', SHA.slice(1), SHA.toUpperCase()]) assert.equal(await reason(guardPublication(input({ factorySha }), controls(w).deps)), 'pin-mismatch', factorySha);
  assert.equal(await reason(guardPublication(input(), controls(w, NOT_PAUSED, { gh: failing(w.gh, /contents\/\.github\/workflows/) }).deps)), 'pin-unreadable');
});

test('a pin change while the job runs blocks the next guard', async () => {
  const w = world();
  const c = controls(w);
  await guardPublication(input(), c.deps);
  w.setFile('factory-stage.yml', stageCaller(OTHER_SHA));
  assert.equal(await reason(guardPublication(input(), c.deps)), 'pin-mismatch');
});

test('parsePins reads every workflow pin line, refuses what it cannot read and ignores comments', () => {
  assert.deepEqual(parsePins(stageCaller(SHA, OTHER_SHA)), [SHA, OTHER_SHA]);
  assert.deepEqual(parsePins('# uses: o/agent-factory/.github/workflows/router.yml@aaaa\nname: x\n'), [], 'a comment is not a pin');
  assert.throws(() => parsePins('    uses: o/agent-factory/.github/workflows/router.yml@main # v1\n'), /references main, which is not a full commit SHA/);
  assert.throws(() => parsePins(`    uses: "o/agent-factory/.github/workflows/router.yml@${SHA}"\n`), /not a reference/);
  assert.deepEqual(parsePins('name: x\n'), []);
});

test('a new authorized stop rejects publication before the sweep has reconciled it', async () => {
  const w = world();
  w.say('alice', '/stop');
  await assert.rejects(guardPublication(input(), controls(w).deps), /stop/);
  assert.equal(await reason(guardPublication(input(), controls(w).deps)), 'stop-requested');
});

test('an unauthorized stop is ignored', async () => {
  const w = world();
  w.say('mallory', '/stop');
  await guardPublication(input(), controls(w).deps);
});

test('a stop edited by someone without the role is ignored, and one edited by its author or a role holder stands', async () => {
  const w = world();
  w.say('alice', '/stop', AFTER, 'mallory');
  await guardPublication(input(), controls(w).deps);
  const own = world();
  own.say('alice', '/stop', AFTER, 'alice');
  assert.equal(await reason(guardPublication(input(), controls(own).deps)), 'stop-requested');
});

test('a stop from before the stage began is old news, and a later command does not hide a newer stop', async () => {
  const old = world();
  old.say('alice', '/stop', BEFORE);
  await guardPublication(input(), controls(old).deps);
  const hidden = world();
  hidden.say('alice', '/stop', AFTER);
  hidden.say('alice', '/retry', '2026-11-10T09:40:00Z');
  assert.equal(await reason(guardPublication(input(), controls(hidden).deps)), 'stop-requested');
});

test('a stop commented on the PR counts, from the PR the state or the job names', async () => {
  const viaJob = world(state('in-review'));
  viaJob.f.repo.issues.find((i) => i.number === PR)?.thread?.push(person('alice', '/stop'));
  assert.equal(await reason(guardPublication(input({ stage: 'review', pr: PR, gatedSha: 'c'.repeat(40) }), controls(viaJob).deps)), 'stop-requested');
  const viaState = world(state('in-review', { pr: PR }));
  viaState.f.repo.issues.find((i) => i.number === PR)?.thread?.push(person('alice', '/stop'));
  assert.equal(await reason(guardPublication(input({ stage: 'review' }), controls(viaState).deps)), 'stop-requested');
});

test('a stop is judged against the roles in factory.json, including permission levels looked up now', async () => {
  const w = world();
  w.say('bob', '/stop');
  const roles = { queue: [{ level: 'write' as const }], approve: [{ level: 'admin' as const }] };
  // bob is not a collaborator: no permission, no authority.
  await guardPublication(input(), controls(w, NOT_PAUSED, { roles }).deps);
  w.f.repo.collaborators = new Map([['bob', 'write']]);
  // The next run looks the permission up again.
  assert.equal(await reason(guardPublication(input(), controls(w, NOT_PAUSED, { roles }).deps)), 'stop-requested');
});

test('one run looks each login up once, however many guards it passes', async () => {
  const w = world();
  w.say('bob', '/stop');
  w.f.repo.collaborators = new Map([['bob', 'read']]);
  const lookups: string[] = [];
  const counting: Gh = {
    repo: w.gh.repo,
    call: async (method, path, body) => {
      lookups.push(`${method} ${path}`);
      return w.gh.call(method, path, body);
    },
  };
  const deps = controls(w, NOT_PAUSED, { gh: counting, roles: { queue: [{ level: 'write' }], approve: [{ level: 'admin' }] } }).deps;
  for (let i = 0; i < 4; i++) await guardPublication(input(), deps);
  assert.equal(lookups.filter((l) => /collaborators\/bob\/permission/.test(l)).length, 1, 'bob is looked up once for four guards');
  // A role removed mid-run is not seen by this run (documented in router/mutations.ts); a new run sees it.
  w.f.repo.collaborators = new Map([['bob', 'admin']]);
  await guardPublication(input(), deps);
  assert.equal(await reason(guardPublication(input(), controls(w, NOT_PAUSED, { roles: deps.roles }).deps)), 'stop-requested');
});

test('a run that is no longer the current attempt is stale, and state that cannot be read blocks', async () => {
  const stale = [state('blocked', { blockedFrom: 'building', blockedFor: 'stop', attempt: undefined }), state('building', { attempt: 'newer1' }), state('ci'), null];
  for (const st of stale) assert.equal(await reason(guardPublication(input(), controls(world(st)).deps)), 'stale-attempt');
  const w = world();
  assert.equal(await reason(guardPublication(input(), controls(w, NOT_PAUSED, { gh: failing(w.gh, /issues\/7\/comments/) }).deps)), 'state-unreadable');
  assert.equal(await reason(guardPublication(input(), controls(w, NOT_PAUSED, { gh: failing(w.gh, /graphql/) }).deps)), 'allowed', 'no stop comment, so the editors need no lookup');
  w.say('alice', '/stop');
  assert.equal(await reason(guardPublication(input(), controls(w, NOT_PAUSED, { gh: failing(w.gh, /graphql/) }).deps)), 'state-unreadable', 'a stop whose editors cannot be read cannot be dismissed');
});

test('a state version this release does not know is refused by every guard, and one it writes is read', async () => {
  // The newest signed state is from a later release: the guard cannot tell what stage it means, so nothing is written,
  // even though an older state of the right attempt sits above it. (The bridge release meets this with a version-2
  // state from this one, through the same code.)
  for (const newer of [`"v":${STATE_VERSION + 1}`, '"v":"2"', '"v":99']) {
    const w = world();
    w.say(ROUTER_LOGIN, sign(KEY, ISSUE, 'state', renderState(state('building')).replace('"v":1', newer)), AFTER);
    assert.equal(await reason(guardPublication(input(), controls(w).deps)), 'stale-attempt', newer);
  }
  const failed = state('building', { failure: FAILURE, latestResult: RESULT });
  assert.match(renderState(failed), /"v":2,/);
  assert.equal(await reason(guardPublication(input(), controls(world(failed)).deps)), 'allowed', 'a state with a failure is read like any other');
});

test('the reasons are stable and say what stopped the write', async () => {
  const w = world();
  await assert.rejects(guardPublication(input(), controls(w, PAUSED).deps), (e: unknown) => e instanceof ControlBlocked && e.reason === 'paused' && /paused/.test(e.message));
  await assert.rejects(guardPublication(input({ factorySha: OTHER_SHA }), controls(w).deps), (e: unknown) => e instanceof ControlBlocked && e.reason === 'pin-mismatch' && /reconcil/.test(e.message));
});

// ---- the attempt's protocol --------------------------------------------------------------------------------------------------

const bound = (extra: Partial<{ factorySha: string; outputVersion: 1 | 2 }> = {}) => state('building', { protocol: { factorySha: SHA, outputVersion: 2, stateVersion: 3, ...extra } });

test('a publication whose run is the attempt\'s protocol is let through, and any other is not', async () => {
  const same = world(bound());
  await guardPublication(input({ outputVersion: 2 }), controls(same).deps);
  // The contract the publisher was given is not the one the signed state names: a workflow that passed the wrong one, or a state rewritten.
  assert.equal(await reason(guardPublication(input({ outputVersion: 1 }), controls(world(bound())).deps)), 'protocol-mismatch');
  assert.equal(await reason(guardPublication(input({ outputVersion: 2 }), controls(world(bound({ outputVersion: 1 }))).deps)), 'protocol-mismatch');
  // A legacy attempt runs under contract 1 only.
  await guardPublication(input({ outputVersion: 1 }), controls(world(state('building'))).deps);
  assert.equal(await reason(guardPublication(input({ outputVersion: 2 }), controls(world(state('building'))).deps)), 'protocol-mismatch');
});

test('a release other than the one that started the attempt cannot publish, and neither can a publisher that did not prepare it', async () => {
  // The callers pin the running commit, so the pin check passes and the protocol is what stops it.
  const other = { pins: { 'factory-router.yml': routerCaller(OTHER_SHA), 'factory-stage.yml': stageCaller(OTHER_SHA), 'factory-control.yml': controlCaller(OTHER_SHA) } };
  assert.equal(await reason(guardPublication(input({ outputVersion: 2, factorySha: OTHER_SHA, preparedSha: OTHER_SHA }), controls(world(bound(), other)).deps)), 'protocol-mismatch');
  // The same holds for a legacy attempt: prepare and publish must be one commit, and an unknown one matches nothing.
  assert.equal(await reason(guardPublication(input({ preparedSha: OTHER_SHA }), controls(world(state('building'))).deps)), 'protocol-mismatch');
  assert.equal(await reason(guardPublication(input({ preparedSha: '' }), controls(world(state('building'))).deps)), 'protocol-mismatch');
  // It is a guard that could not make the run safe, not a stop: the job fails and says why.
  await assert.rejects(guardPublication(input({ outputVersion: 1 }), controls(world(bound())).deps), (e: unknown) => e instanceof ControlBlocked && e.unverified && /contract 2, but this run was given 1/.test(e.message));
});

test('a release that does not read the attempt\'s contract or state cannot publish for it, whatever its callers pin', async () => {
  const old = parseReleaseManifest({ manifestVersion: 1, version: '1.0.0-old', minimumNode: '22.18.0', configVersions: [1], callerInterface: 1, stateReadVersions: [1, 2], stateWriteVersion: 2, outputVersions: [1], capabilities: [], callers: ['factory-router.yml'] });
  assert.equal(await reason(guardPublication(input({ outputVersion: 2 }), controls(world(bound()), NOT_PAUSED, { release: old }).deps)), 'protocol-mismatch');
  await guardPublication(input({ outputVersion: 1 }), controls(world(state('building')), NOT_PAUSED, { release: old }).deps);
});
