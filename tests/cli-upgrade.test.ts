// `upgrade`, against the scripted control workflow (tests/control-world.ts): the verified status report is what it reads, so every
// test that moves a release has a world whose status run inspects real signed state comments (router/control-report.ts).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setDryRun } from '../cli/keys.ts';
import { CALLER_PATHS, parsePin } from '../cli/repo.ts';
import { describeUpgrade, planUpgrade, UpgradeRefused, upgrade } from '../cli/upgrade.ts';
import { ROUTER_LOGIN } from '../router/config.ts';
import { inspectControl } from '../router/control-report.ts';
import { GitHubError } from '../router/github.ts';
import { type FactoryState, renderState } from '../router/markers.ts';
import { sign } from '../router/sign.ts';
import { factoryWith, merge, NEXT, PIN } from './cli-fixtures.ts';
import { ATTEMPT, type ControlWorld, controlWorld, HEAD, type Plan, stageRun } from './control-world.ts';
import type { Fake, FakeComment } from './fake-github.ts';
import { KEY, SINCE } from './guard-fixtures.ts';

const PAUSED: () => Plan = () => ({ facts: { paused: true } });
type Setup = (f: Fake) => void;
const world = (change: Setup = () => {}, plan?: () => Plan, name?: string): ControlWorld => controlWorld({ change, ...(plan ? { plan } : {}), ...(name ? { name } : {}) });
const up = (w: ControlWorld, ref = NEXT) => upgrade(w.host, ref, { env: w.env });

// A release that writes state 3, as this one's release.json says: it reads every version, because a healthy state stays at 1.
const READS_ALL = { manifestVersion: 1, version: '1.0.0-state3', minimumNode: '22.18.0', configVersions: [1], callerInterface: 1, stateReadVersions: [1, 2, 3], stateWriteVersion: 3, outputVersions: [1, 2], capabilities: ['fresh-control', 'structured-outputs'], callers: ['factory-router.yml', 'factory-stage.yml', 'factory-control.yml', 'factory-setup.yml'] };

// A signed state comment on an issue, as the router writes it (the control workflow verifies it with the key).
const signed = (issue: number, s: FactoryState): FakeComment => ({ author: ROUTER_LOGIN, body: sign(KEY, issue, 'state', renderState(s)), at: s.since });
const plain: FactoryState = { stage: 'ready', since: SINCE, round: 0, attempts: 0, runs: [] };
// Written at version 2: a blocked state whose reason is one the bridge does not know.
const failed: FactoryState = { stage: 'blocked', since: SINCE, round: 0, attempts: 0, runs: [], blockedFrom: 'ci', blockedFor: 'environment' };
const running = (stage: FactoryState['stage'], extra: Partial<FactoryState> = {}): FactoryState => ({ stage, since: SINCE, round: 0, attempts: 0, runs: [], attempt: ATTEMPT, ...extra });
const issue = (f: Fake, number: number, label: string, ...thread: FakeComment[]) => f.repo.issues.push({ number, labels: [label], author: ROUTER_LOGIN, thread });
// A state comment of a version this release does not write, signed all the same.
const future = (n: number, v: number): FakeComment => ({ author: ROUTER_LOGIN, body: sign(KEY, n, 'state', `<!-- factory:state ${JSON.stringify({ v, stage: 'ready', since: SINCE, round: 0, attempts: 0, runs: [] })} -->\nFactory: **ready**`), at: SINCE });
const withReleases = (f: Fake, versions: Record<string, [number, number]>, manifests: Record<string, Record<string, unknown> | string | null> = {}) => {
  f.factory.commits = factoryWith(versions, manifests).commits;
};
const refusal = async (p: Promise<unknown>): Promise<UpgradeRefused> => {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof UpgradeRefused, String(err));
    return err;
  }
  throw new assert.AssertionError({ message: 'expected the upgrade to be refused' });
};

test('upgrade opens a pull request with the callers at the new pin, keeping the sweep', async () => {
  const w = world((f) => {
    const p = '.github/workflows/factory-router.yml';
    f.repo.branches.get('main')?.set(p, (f.repo.branches.get('main')?.get(p) ?? '').replace("- cron: '*/30 * * * *'", "- cron: '0 * * * *'"));
  });
  const r = await up(w);
  assert.equal(r.pr, 100);
  const files = w.f.repo.branches.get(`factory/upgrade-${NEXT.slice(0, 7)}`);
  for (const p of CALLER_PATHS) assert.equal(parsePin(files?.get(p) ?? '')?.sha, NEXT, p);
  assert.equal(parsePin(files?.get(CALLER_PATHS[0] ?? '') ?? '')?.cron, '0 * * * *');
  const before = w.f.writes.length;
  assert.match((await up(w)).message, /already open/);
  assert.equal(w.f.writes.length, before);
  assert.match((await up(w, PIN)).message, /already pin/);
});

test('a friendly release name is resolved once to a full commit, and only the commit is pinned', async () => {
  const w = world((f) => {
    f.factory.tags = new Map([['v1.2.0', NEXT]]);
  });
  const plan = await planUpgrade(w.host, 'v1.2.0', { env: w.env });
  assert.equal(plan.to.sha, NEXT);
  assert.equal(plan.ref, 'v1.2.0');
  assert.match(describeUpgrade(plan).join('\n'), new RegExp(`v1\\.2\\.0 resolved once to ${NEXT}`));
  const r = await up(w, 'v1.2.0');
  // The tag moves after the plan: what was written is the commit, and the tag appears nowhere in a caller.
  w.f.factory.tags?.set('v1.2.0', PIN);
  for (const p of CALLER_PATHS) {
    const text = w.f.repo.branches.get(`factory/upgrade-${NEXT.slice(0, 7)}`)?.get(p) ?? '';
    assert.equal(parsePin(text)?.sha, NEXT);
    assert.doesNotMatch(text, /v1\.2\.0/);
  }
  assert.equal(r.pr, 100);
  await assert.rejects(up(w, 'v9.9.9'), /not a commit, tag or branch/);
});

test('--plan shows the compatibility, the caller diff, the verification and the order, and writes nothing', async () => {
  const w = world((f) => {
    withReleases(f, { [PIN]: [1, 2], [NEXT]: [1, 3] }, { [NEXT]: READS_ALL });
    issue(f, 7, 'agent:building', signed(7, running('building')));
  }, PAUSED);
  // The legacy attempt is what stops this one; the plan still says everything else.
  const plan = await planUpgrade(w.host, NEXT, { env: w.env });
  assert.equal(plan.compatibility.allowed, false);
  assert.equal(plan.compatibility.requiresDryRun, true);
  assert.deepEqual(w.f.writes, []);
  const text = describeUpgrade(plan).join('\n');
  assert.match(text, /Compatibility: refused/);
  assert.match(text, /#7 has a running attempt/);
  // Refused for something only the drain cures: the ordered steps are exactly what the person needs, so they are shown.
  assert.match(text, /Then, in this order[\s\S]*1\. pause --cancel-active[\s\S]*2\. stop each active issue: comment \/stop on #7[\s\S]*3\. wait until[\s\S]*4\. upgrade /);
  assert.match(text, /10\. an issue that was stopped stays stopped|11\. an issue that was stopped stays stopped/);
  assert.match(text, /factory-router\.yml: aaaaaaa -> bbbbbbb/);
  assert.match(text, /Configuration: nothing is rewritten/);
  assert.match(text, /Verification: setup verification binds to the factory commit/);
  // A plan that can go ahead carries the stop/cancel instructions, and the dry-run setting as an operation of its own.
  const ok = world((f) => withReleases(f, { [PIN]: [1, 2], [NEXT]: [1, 3] }, { [NEXT]: READS_ALL }), PAUSED);
  const good = await planUpgrade(ok.host, NEXT, { env: ok.env });
  assert.equal(good.compatibility.allowed, true, good.blockers.join('\n'));
  const steps = good.steps.join('\n');
  const order = ['pause --cancel-active', 'stop each active issue', 'wait until', 'opens the pull request', 'merge the upgrade pull request', 'doctor --status', 'set-dry-run', 'resume', 'verify-setup', 'activate separately', 'stays stopped'];
  let at = -1;
  for (const o of order) {
    const i = steps.indexOf(o, at + 1);
    assert.ok(i > at, `${o} comes after the step before it`);
    at = i;
  }
  const dry = good.operations.find((o) => o.kind === 'setting');
  assert.deepEqual(dry && { name: 'name' in dry ? dry.name : null, desired: 'desired' in dry ? dry.desired : null, expected: 'expected' in dry ? dry.expected : null }, { name: 'FACTORY_DRY_RUN', desired: '1', expected: '1' });
  assert.deepEqual(ok.f.writes, [], 'planning changes nothing');
  assert.equal(ok.f.repo.variables.get('FACTORY_DRY_RUN'), '1');
});

test('a state the target release does not read stops the upgrade, and the message says which versions it does', async () => {
  // The default fixture's target reads 2 and 3 only: a state still at version 1 would be left alone for good.
  const old = world((f) => {
    withReleases(f, { [PIN]: [1, 2], [NEXT]: [1, 3] });
    issue(f, 7, 'agent:ready', signed(7, plain));
  }, PAUSED);
  const err = await refusal(up(old));
  assert.match(err.message, /#7 still holds state version 1/);
  assert.match(err.message, /does not read it \(it reads 2 and 3\)/);
  assert.doesNotMatch(err.message, /reads only/);
  assert.deepEqual(old.f.writes, []);
  // Once the pinned release has rewritten it (any router run rewrites it), it passes.
  const moved = world((f) => {
    withReleases(f, { [PIN]: [1, 2], [NEXT]: [1, 3] });
    issue(f, 7, 'agent:blocked', signed(7, plain), signed(7, failed));
  }, PAUSED);
  assert.equal((await up(moved)).pr, 100);
  // A state from a release newer than the target is not one it reads either, whichever versions the pinned one had.
  const newer = world((f) => {
    withReleases(f, { [PIN]: [1, 2], [NEXT]: [1, 3] }, { [NEXT]: READS_ALL });
    issue(f, 7, 'agent:ready', future(7, 4));
  }, PAUSED);
  assert.match((await refusal(up(newer))).message, /#7 still holds state version 4.*reads 1, 2 and 3/s);
});

test('a healthy version-1 state survives the 2-to-3 upgrade: plain states stay at version 1, and the target reads it', async () => {
  const w = world((f) => {
    withReleases(f, { [PIN]: [1, 2], [NEXT]: [1, 3] }, { [NEXT]: READS_ALL });
    issue(f, 7, 'agent:ready', signed(7, plain));
    issue(f, 8, 'agent:blocked', signed(8, failed));
  }, PAUSED);
  const r = await up(w);
  assert.equal(r.pr, 100);
  assert.match(r.message, /opened upgrade PR #100/);
});

test('a protocol-changing upgrade needs the factory paused, whatever else is true', async () => {
  const w = world((f) => withReleases(f, { [PIN]: [1, 2], [NEXT]: [1, 3] }, { [NEXT]: READS_ALL }));
  const err = await refusal(up(w));
  assert.match(err.message, /not paused/);
  assert.deepEqual(w.f.writes, []);
  // A step that changes nothing about the protocol does not.
  const same = world();
  assert.equal((await up(same)).pr, 100);
});

test('upgrading a still-running attempt is refused: legacy under a protocol change, and a bound one under any release change', async () => {
  for (const stage of ['planning', 'building', 'ci', 'in-review', 'fixing'] as const) {
    const w = world((f) => {
      withReleases(f, { [PIN]: [1, 2], [NEXT]: [1, 3] }, { [NEXT]: READS_ALL });
      issue(f, 7, `agent:${stage}`, signed(7, running(stage)));
    }, PAUSED);
    assert.match((await refusal(up(w))).message, /#7 has a running attempt \(mhs1abc\) that started before protocols/, stage);
    assert.deepEqual(w.f.writes, [], `${stage}: nothing was proposed`);
  }
  // A stage that holds no run (waiting for an approval, ready, blocked) has nothing to strand.
  const idle = world((f) => {
    withReleases(f, { [PIN]: [1, 2], [NEXT]: [1, 3] }, { [NEXT]: READS_ALL });
    issue(f, 7, 'agent:awaiting-approval', signed(7, plain));
  }, PAUSED);
  assert.equal((await up(idle)).pr, 100);
  // A legacy attempt (no protocol, producing release unknown) is bound to nothing: where the protocol does not change, a release that
  // still accepts legacy attempts can finish it.
  const legacy = world((f) => {
    withReleases(f, { [PIN]: [1, 3], [NEXT]: [1, 3] }, { [PIN]: READS_ALL, [NEXT]: READS_ALL });
    issue(f, 7, 'agent:planning', signed(7, running('planning')));
  });
  assert.equal((await up(legacy)).pr, 100, 'no new state version: nothing is stranded');
  // An attempt with an explicit protocol is bound to the release that started it: every other release's prepare and publish refuse it,
  // so even a step that changes no protocol strands it.
  const bound = world((f) => {
    withReleases(f, { [PIN]: [1, 3], [NEXT]: [1, 3] }, { [PIN]: READS_ALL, [NEXT]: READS_ALL });
    issue(f, 7, 'agent:planning', signed(7, running('planning', { protocol: { factorySha: PIN, outputVersion: 2, stateVersion: 3 } })));
  });
  assert.match((await refusal(up(bound))).message, /#7 has a running attempt \(mhs1abc\) bound to release aaaaaaa/);
  assert.deepEqual(bound.f.writes, []);
});

test('an active run refuses the upgrade, with the stop and cancel instructions', async () => {
  const w = world(() => {}, PAUSED);
  w.stageRuns.push(stageRun(100, `factory-build #7 ${ATTEMPT}`));
  const err = await refusal(up(w));
  assert.match(err.message, /factory runs are active \(100\)/);
  assert.match(err.message, /cancel its factory runs and wait until they have ended/);
  assert.deepEqual(w.f.writes, []);
});

test('moving to the commit that is already pinned strands nothing: an attempt bound to it and a run in progress do not stop adding a missing caller', async () => {
  const w = world((f) => {
    withReleases(f, { [PIN]: [1, 3], [NEXT]: [1, 3] }, { [PIN]: READS_ALL, [NEXT]: READS_ALL });
    f.repo.branches.get('main')?.delete('.github/workflows/factory-setup.yml');
    issue(f, 7, 'agent:building', signed(7, running('building', { protocol: { factorySha: PIN, outputVersion: 2, stateVersion: 3 } })));
  });
  w.stageRuns.push(stageRun(100, `factory-build #7 ${ATTEMPT}`));
  const r = await up(w, PIN);
  assert.equal(r.pr, 100, r.message);
  assert.ok(r.plan.files.some((f) => f.path.endsWith('factory-setup.yml')));
  // Another commit still strands both.
  const other = await refusal(up(w, NEXT));
  assert.match(other.message, /bound to release aaaaaaa/);
  assert.match(other.message, /factory runs are active \(100\)/);
});

test('without a control record the "pause first" reason says to create one, since a pause alone cannot clear it', async () => {
  const w = world((f) => withReleases(f, { [PIN]: [1, 2], [NEXT]: [1, 3] }, { [NEXT]: READS_ALL }), () => ({ facts: { issue: null, rev: null, commentId: null, paused: false } }));
  const err = await refusal(up(w));
  assert.match(err.message, /control is not initialised.*run `init`.*then pause/);
  assert.doesNotMatch(err.message, /Pause it first/);
});

test('a policy that cannot be read (no administration access) is an unresolved note, not a crash or a refusal', async () => {
  const w = world();
  const call = w.host.gh.call;
  const host = { ...w.host, gh: { ...w.host.gh, call: async (m: string, p: string, b?: unknown) => (/\/actions\/permissions$/.test(p) ? Promise.reject(new GitHubError('GitHub GET permissions failed with 403', 403)) : call(m, p, b)) } };
  const r = await upgrade(host, NEXT, { env: w.env });
  assert.equal(r.pr, 100);
  assert.match(describeUpgrade(r.plan).join('\n'), /allowed-actions policy could not be read .*unresolved/);
});

test('an invalid signature, or a state the report cannot show, blocks a protocol change but not a plain one', async () => {
  const unsigned: FakeComment = { author: ROUTER_LOGIN, body: renderState(plain), at: SINCE };
  const strict = world((f) => {
    withReleases(f, { [PIN]: [1, 2], [NEXT]: [1, 3] }, { [NEXT]: READS_ALL });
    issue(f, 7, 'agent:ready', unsigned);
  }, PAUSED);
  assert.match((await refusal(up(strict))).message, /#7: its state is signed "unsigned"/);
  const mild = world((f) => issue(f, 7, 'agent:ready', unsigned));
  const r = await up(mild);
  assert.equal(r.pr, 100);
  assert.match(describeUpgrade(r.plan).join('\n'), /#7: its state is signed "unsigned"/);
});

test('state 1 reaches state 3 only through the release in between', async () => {
  const w = world((f) => withReleases(f, { [PIN]: [1, 1], [NEXT]: [1, 3] }, { [NEXT]: READS_ALL }), PAUSED);
  assert.match((await refusal(up(w))).message, /state version 3, more than one step from 1; upgrade to a release with state version 2 first/);
  // And the release in between must carry the guards, or old publishers would run against the new state.
  const unguarded = world((f) => withReleases(f, { [PIN]: [1, 2], [NEXT]: [1, 3] }, { [PIN]: { ...READS_ALL, stateReadVersions: [1, 2], stateWriteVersion: 2, capabilities: [] }, [NEXT]: READS_ALL }), PAUSED);
  assert.match((await refusal(up(unguarded))).message, /fresh-control/);
});

test('upgrade refuses a release more than one version away, and a downgrade that cannot read what is there', async () => {
  const cases: [Record<string, [number, number]>, RegExp][] = [
    [{ [PIN]: [1, 1], [NEXT]: [3, 1] }, /caller interface 3, more than one step from 1; upgrade to a release with caller interface 2 first/],
    [{ [PIN]: [1, 1], [NEXT]: [1, 3] }, /state version 3, more than one step/],
    [{ [PIN]: [2, 1], [NEXT]: [1, 1] }, /caller interface 1, older than/],
  ];
  for (const [versions, re] of cases) {
    const w = world((f) => withReleases(f, versions), PAUSED);
    assert.match((await refusal(up(w))).message, re);
    assert.deepEqual(w.f.writes, []);
  }
  // A downgrade is allowed only to a release that reads what is persisted: a state at version 2 (a blocked issue) is unreadable to a
  // release that reads 1, and so is any attempt that carries a protocol (state 3).
  const blocked = world((f) => {
    withReleases(f, { [PIN]: [1, 2], [NEXT]: [1, 1] });
    issue(f, 7, 'agent:blocked', signed(7, failed));
  }, PAUSED);
  assert.match((await refusal(up(blocked))).message, /#7 holds state version 2, which .* cannot read \(it reads 1\).*downgrade/s);
  const protocol = world((f) => {
    withReleases(f, { [PIN]: [1, 3], [NEXT]: [1, 2] }, { [PIN]: READS_ALL });
    issue(f, 7, 'agent:building', signed(7, running('building', { protocol: { factorySha: PIN, outputVersion: 2, stateVersion: 3 } })));
  }, PAUSED);
  const err = await refusal(up(protocol));
  assert.match(err.message, /#7 holds state version 3, which .* cannot read.*no attempt carries a protocol/s);
  // Nothing in flight, paused, and the older release has the guards: it is allowed, and it is a protocol change like any other.
  const clear = world((f) => withReleases(f, { [PIN]: [1, 2], [NEXT]: [1, 1] }), PAUSED);
  const r = await up(clear);
  assert.equal(r.pr, 100);
  assert.equal(r.plan.compatibility.requiresDryRun, true);
  // Not paused, it is not.
  assert.match((await refusal(up(world((f) => withReleases(f, { [PIN]: [1, 2], [NEXT]: [1, 1] }))))).message, /not paused/);
  // And the older release must still carry the guards.
  const bare = world((f) => withReleases(f, { [PIN]: [1, 2], [NEXT]: [1, 1] }, { [NEXT]: { ...READS_ALL, stateReadVersions: [1], stateWriteVersion: 1, outputVersions: [1], capabilities: [] } }), PAUSED);
  assert.match((await refusal(up(bare))).message, /does not declare the fresh-control guards/);
  await assert.rejects(up(world(), 'd'.repeat(40)), /not a commit, tag or branch/);
});

test('upgrade needs an installation to upgrade', async () => {
  const w = world((f) => f.repo.branches.get('main')?.delete('.github/workflows/factory-router.yml'));
  await assert.rejects(up(w), /run init first/);
});

test('upgrade adds the control caller to a legacy install, at the same pin as the others, with no signed state to read', async () => {
  const w = world((f) => f.repo.branches.get('main')?.delete('.github/workflows/factory-control.yml'));
  const r = await up(w);
  assert.equal(r.pr, 100);
  assert.deepEqual(w.dispatches, [], 'there is no control workflow to ask');
  const files = w.f.repo.branches.get(`factory/upgrade-${NEXT.slice(0, 7)}`);
  assert.deepEqual(CALLER_PATHS.map((p) => parsePin(files?.get(p) ?? '')?.sha), [NEXT, NEXT, NEXT, NEXT]);
  assert.match(describeUpgrade(r.plan).join('\n'), /no signed state was inspected/);
  // Callers that already pin the target, but lack the control caller, still get a PR.
  const half = world((f) => {
    f.repo.branches.get('main')?.delete('.github/workflows/factory-control.yml');
    withReleases(f, { [PIN]: [1, 1], [NEXT]: [1, 1] });
  });
  assert.equal((await up(half, PIN)).pr, 100);
});

test('without a control caller an upgrade never falls back to unsigned comments: work in an active stage stops it, and so does a protocol change', async () => {
  const active = world((f) => {
    f.repo.branches.get('main')?.delete('.github/workflows/factory-control.yml');
    issue(f, 7, 'agent:building', signed(7, running('building')));
  });
  assert.match((await refusal(up(active))).message, /#7 is in an active stage, and this install has no control caller/);
  const change = world((f) => {
    f.repo.branches.get('main')?.delete('.github/workflows/factory-control.yml');
    withReleases(f, { [PIN]: [1, 2], [NEXT]: [1, 3] }, { [NEXT]: READS_ALL });
  }, PAUSED);
  assert.match((await refusal(up(change))).message, /not been verified/);
});

test('upgrade adds the setup caller to an install that has the others, at the same pin', async () => {
  const w = world((f) => f.repo.branches.get('main')?.delete('.github/workflows/factory-setup.yml'));
  const r = await up(w);
  assert.equal(r.pr, 100, r.message);
  const files = w.f.repo.branches.get(`factory/upgrade-${NEXT.slice(0, 7)}`);
  assert.equal(parsePin(files?.get('.github/workflows/factory-setup.yml') ?? '')?.sha, NEXT);
  assert.deepEqual(CALLER_PATHS.map((p) => parsePin(files?.get(p) ?? '')?.sha), [NEXT, NEXT, NEXT, NEXT], 'one pin for every caller');
});

test('upgrade to a release from before the setup caller renders the callers that release declares, not this CLI\'s', async () => {
  // The bridge and state-2 releases are the intermediate steps a protocol upgrade must pass through; they have no setup template.
  const three = { manifestVersion: 1, version: '1.0.0-bridge', minimumNode: '22.18.0', configVersions: [1], callerInterface: 1, stateReadVersions: [1], stateWriteVersion: 1, outputVersions: [1], capabilities: ['fresh-control'], callers: ['factory-router.yml', 'factory-stage.yml', 'factory-control.yml'] };
  for (const [what, manifest] of [['a manifest listing three callers', three], ['no manifest at all', null]] as const) {
    const w = world((f) => {
      f.repo.branches.get('main')?.delete('.github/workflows/factory-setup.yml');
      withReleases(f, { [PIN]: [1, 1], [NEXT]: [1, 1] }, { [NEXT]: manifest });
      f.factory.commits.get(NEXT)?.delete('templates/factory-setup.yml');
    });
    const r = await up(w);
    assert.equal(r.pr, 100, `${what}: ${r.message}`);
    assert.equal(r.plan.to.inferred, manifest === null, 'only a release with no release.json is inferred, and the plan says so');
    const files = w.f.repo.branches.get(`factory/upgrade-${NEXT.slice(0, 7)}`);
    assert.deepEqual(CALLER_PATHS.slice(0, 3).map((p) => parsePin(files?.get(p) ?? '')?.sha), [NEXT, NEXT, NEXT], what);
    assert.equal(files?.has('.github/workflows/factory-setup.yml'), false, `${what}: the release has no setup caller to write`);
  }
});

test('a release from before manifests is inferred from its constants: no capability, so a protocol change from it needs the bridge first', async () => {
  const none = world((f) => withReleases(f, { [PIN]: [1, 1], [NEXT]: [1, 2] }, { [PIN]: null }), PAUSED);
  const err = await refusal(up(none));
  assert.match(err.message, /fresh-control.*bridge|bridge.*fresh-control/s);
  assert.match(err.message, /pre-manifest/, 'the plan names what it inferred');
  assert.deepEqual(none.f.writes, []);
});

test('upgrade to a release with a newer state version needs the pinned release to carry the guards, and says what to do', async () => {
  const bridge = (m: Record<string, unknown> | string | null | undefined) => world((f) => withReleases(f, { [PIN]: [1, 1], [NEXT]: [1, 2] }, m === undefined ? {} : { [PIN]: m }), PAUSED);
  // A pin from before the guards: no release.json. It would meet the new state version as an unknown one and could not
  // tell what a stop means, so it is not upgraded straight to a release that writes it.
  const none = bridge(null);
  await refusal(up(none));
  assert.deepEqual(none.f.writes, []);
  const noCap = bridge({ manifestVersion: 1, version: '0.9.0', minimumNode: '22.18.0', configVersions: [1], callerInterface: 1, stateReadVersions: [1], stateWriteVersion: 1, outputVersions: [1], capabilities: [], callers: [...CALLER_PATHS.map((p) => p.split('/').pop() ?? '')] });
  assert.match((await refusal(up(noCap))).message, /fresh-control/);
  assert.deepEqual(noCap.f.writes, []);
  const broken = bridge('{ not json');
  await assert.rejects(up(broken), /release manifest/);
  assert.deepEqual(broken.f.writes, []);
  // The bridge itself goes through, and so does a release that needs no new state version from any pin.
  assert.equal((await up(bridge(undefined))).pr, 100);
  const same = world((f) => withReleases(f, { [PIN]: [1, 1], [NEXT]: [1, 1] }, { [PIN]: null }));
  assert.equal((await up(same)).pr, 100);
});

test('mixed pins are what upgrade repairs: it is not refused, and the target is checked against every release that is pinned', async () => {
  const OTHER = 'c'.repeat(40);
  const w = world((f) => {
    withReleases(f, { [PIN]: [1, 1], [OTHER]: [1, 1], [NEXT]: [1, 1] });
    const p = '.github/workflows/factory-stage.yml';
    f.repo.branches.get('main')?.set(p, (f.repo.branches.get('main')?.get(p) ?? '').replaceAll(PIN, OTHER));
  });
  const r = await up(w);
  assert.equal(r.pr, 100);
  assert.match(describeUpgrade(r.plan).join('\n'), /some callers pin ccccccc/);
  for (const p of CALLER_PATHS) assert.equal(parsePin(w.f.repo.branches.get(`factory/upgrade-${NEXT.slice(0, 7)}`)?.get(p) ?? '')?.sha, NEXT);
  // One of the pinned releases that cannot be moved from safely stops it, even though the router's pin could.
  const strict = world((f) => {
    withReleases(f, { [PIN]: [1, 2], [OTHER]: [1, 1], [NEXT]: [1, 3] }, { [NEXT]: READS_ALL, [OTHER]: null });
    const p = '.github/workflows/factory-stage.yml';
    f.repo.branches.get('main')?.set(p, (f.repo.branches.get('main')?.get(p) ?? '').replaceAll(PIN, OTHER));
  }, PAUSED);
  assert.match((await refusal(up(strict))).message, /fresh-control/);
});

test('the configuration is never rewritten, and a target that does not read its version stops the upgrade', async () => {
  const w = world((f) => {
    f.repo.branches.get('main')?.set('.github/factory.json', JSON.stringify({ version: 2, roles: { queue: ['alice'] }, environment: { commands: { test: 'npm test' } } }));
  });
  const err = await refusal(up(w));
  assert.match(err.message, /\.github\/factory\.json is version 2, and .* reads 1; change the configuration first \(nothing here rewrites it\)/);
  assert.deepEqual(w.f.writes, []);
  const ok = world();
  const r = await up(ok);
  assert.ok(![...(ok.f.repo.branches.get(`factory/upgrade-${NEXT.slice(0, 7)}`)?.keys() ?? [])].includes('.github/factory.json') || ok.f.repo.branches.get(`factory/upgrade-${NEXT.slice(0, 7)}`)?.get('.github/factory.json') === ok.f.repo.branches.get('main')?.get('.github/factory.json'));
  assert.equal(r.plan.files.some((f) => f.path.endsWith('factory.json')), false);
});

test('the allowed-actions policy is checked against the pins the upgrade would install', async () => {
  const pinnedOnly = (f: Fake) => {
    f.repo.allowedActions = 'selected';
    f.repo.selected = { github_owned_allowed: true, patterns_allowed: [`o/agent-factory/.github/workflows/*@${PIN}`] };
  };
  // A repository of another owner: the policy decides the factory's references too.
  const w = world(pinnedOnly, undefined, 'u/app');
  assert.match((await refusal(up(w))).message, new RegExp(`doesn't admit o/agent-factory/.github/workflows/router\\.yml@${NEXT}`));
  // The factory's owner's repository: GitHub admits them whatever the patterns, so only the third-party action needs one.
  const sameOwner = world((f) => {
    f.repo.allowedActions = 'selected';
    f.repo.selected = { github_owned_allowed: true, patterns_allowed: ['anthropics/*'] };
  });
  assert.equal((await up(sameOwner)).pr, 100);
  // A policy written with syntax this does not evaluate is reported as unresolved, neither passed nor refused.
  const odd = world((f) => {
    f.repo.allowedActions = 'selected';
    f.repo.selected = { github_owned_allowed: true, patterns_allowed: ['o/agent-factory/*', '!o/agent-factory/other'] };
  });
  const r = await up(odd);
  assert.equal(r.pr, 100);
  assert.match(describeUpgrade(r.plan).join('\n'), /uses syntax doctor does not evaluate .*unresolved/);
});

// ---- the dry-run step, and what it never does ---------------------------------------------------------------------------------

// The report a status run makes after the merge: from the release the callers now pin, with the record paused.
const afterMerge = (w: ControlWorld, over: { paused?: boolean; factorySha?: string } = {}) => async () =>
  inspectControl(w.host.gh, KEY, '', { factorySha: over.factorySha ?? NEXT, sourceSha: HEAD, runId: 1, runAttempt: 1, facts: { mode: 'status', result: 'unchanged', issue: 3, rev: 1, commentId: 1, paused: over.paused ?? true } });

test('set-dry-run sets FACTORY_DRY_RUN to 1 once the merged callers, the state and the runs allow it, and does nothing else', async () => {
  const w = world((f) => {
    f.repo.variables.set('FACTORY_PAUSED', '1');
    f.repo.variables.set('FACTORY_DRY_RUN', '0');
  });
  await up(w);
  merge(w.f, `factory/upgrade-${NEXT.slice(0, 7)}`);
  const before = [...w.f.repo.variables];
  const asked = w.dispatches.length;
  const o = await setDryRun(w.host, { report: afterMerge(w) });
  assert.equal(o.code, 0, o.lines.join('\n'));
  assert.equal(w.f.repo.variables.get('FACTORY_DRY_RUN'), '1');
  assert.equal(w.f.repo.variables.get('FACTORY_PAUSED'), '1', 'still paused');
  assert.deepEqual([...w.f.repo.variables].filter(([k]) => k !== 'FACTORY_DRY_RUN'), before.filter(([k]) => k !== 'FACTORY_DRY_RUN'));
  assert.equal(w.dispatches.length, asked, 'it dispatches nothing, a resume least of all: the factory stays paused');
  assert.ok(!w.events.some((e) => /resume|delete FACTORY_PAUSED/.test(e)));
  assert.match(o.lines.join('\n'), /next: `resume`/);
  // Again: it is already 1, and nothing is written.
  const writes = w.f.writes.length;
  assert.match((await setDryRun(w.host, { report: afterMerge(w) })).lines.join('\n'), /already 1/);
  assert.equal(w.f.writes.length, writes);
});

test('set-dry-run refuses an unpaused factory, an unmerged upgrade, an active run and an attempt of another release, and leaves the variable alone', async () => {
  const merged = (change: Setup = () => {}) => {
    const w = world((f) => {
      f.repo.variables.set('FACTORY_PAUSED', '1');
      f.repo.variables.set('FACTORY_DRY_RUN', '0');
      change(f);
    });
    return w;
  };
  const refuses = async (w: ControlWorld, re: RegExp, report = afterMerge(w)) => {
    const o = await setDryRun(w.host, { report });
    assert.equal(o.code, 1);
    assert.match(o.lines.join('\n'), re);
    assert.equal(w.f.repo.variables.get('FACTORY_DRY_RUN'), '0', 'unchanged');
  };
  // Callers still at the old pin: the upgrade pull request is not merged.
  const open = merged();
  await up(open);
  await refuses(open, /the control workflow ran from bbbbbbb, not the callers' aaaaaaa/);
  // Not paused: the variable is not set, or the verified record does not say paused.
  const free = merged((f) => f.repo.variables.delete('FACTORY_PAUSED'));
  merge(free.f, 'main');
  await refuses(free, /the factory is not paused/);
  const record = merged();
  await up(record);
  merge(record.f, `factory/upgrade-${NEXT.slice(0, 7)}`);
  await refuses(record, /the signed control record does not say paused/, afterMerge(record, { paused: false }));
  // A run that has not ended, and an attempt of the release that was replaced (the merge happened before it ended).
  const running_ = merged((f) => {
    withReleases(f, { [PIN]: [1, 3], [NEXT]: [1, 3] }, { [PIN]: READS_ALL, [NEXT]: READS_ALL });
    issue(f, 7, 'agent:building', signed(7, running('building', { protocol: { factorySha: PIN, outputVersion: 2, stateVersion: 3 } })));
  });
  await up(running_).catch(() => undefined);
  merge(running_.f, 'main');
  const stale = running_.f.repo.branches.get('main');
  for (const p of CALLER_PATHS) stale?.set(p, (stale.get(p) ?? '').replaceAll(PIN, NEXT));
  await refuses(running_, /#7 has a running attempt \(mhs1abc\) started by release aaaaaaa, but the callers pin bbbbbbb/);
});

test('set-dry-run refuses while the upgrade pull request is still open, even when the report and the callers agree', async () => {
  const w = world((f) => {
    f.repo.variables.set('FACTORY_PAUSED', '1');
    f.repo.variables.set('FACTORY_DRY_RUN', '0');
  });
  assert.equal((await up(w)).pr, 100, 'the upgrade pull request is open');
  // What a real unmerged upgrade looks like: the control workflow still runs from the pinned release, as the callers do.
  const o = await setDryRun(w.host, { report: afterMerge(w, { factorySha: PIN }) });
  assert.equal(o.code, 1);
  assert.match(o.lines.join('\n'), /upgrade pull request #100 \(factory\/upgrade-bbbbbbb\) is still open/);
  assert.equal(w.f.repo.variables.get('FACTORY_DRY_RUN'), '0', 'unchanged');
});

test('a caller PR merged after the upgrade scan still meets the runtime guards', async () => {
  // The scan passes (nothing is running), the PR is opened, then work starts under the old release and the PR is merged by hand
  // without the drain. The CLI is not what stops it: prepare's pin check and protocol check, and the publisher's guard, are.
  const { checkPins } = await import('../router/control.ts');
  const { assertProtocol } = await import('../router/prepare.ts');
  const { currentRelease } = await import('../router/protocol.ts');
  const w = world((f) => {
    withReleases(f, { [PIN]: [1, 3], [NEXT]: [1, 3] }, { [PIN]: READS_ALL, [NEXT]: READS_ALL });
    f.repo.variables.set('FACTORY_PAUSED', '1');
  });
  assert.equal((await up(w)).pr, 100, 'the scan passed');
  // An attempt starts under PIN, and the PR is merged by hand.
  const attempt = running('building', { protocol: { factorySha: PIN, outputVersion: 2, stateVersion: 3 } });
  merge(w.f, `factory/upgrade-${NEXT.slice(0, 7)}`);
  // 1. Prepare running from the old release finds callers that pin another commit: it blocks the whole install.
  await assert.rejects(checkPins(w.host.gh, 'main', PIN), (e: unknown) => e instanceof Error && 'reason' in e && e.reason === 'pin-mismatch');
  // 2. Prepare running from the new release finds an attempt another release started: it refuses to run it.
  assert.throws(() => assertProtocol(attempt, NEXT, currentRelease()), (e: unknown) => e instanceof Error && 'reason' in e && e.reason === 'protocol-mismatch');
  // 3. And a second scan now says so, instead of letting it look safe.
  w.f.repo.issues.push({ number: 7, labels: ['agent:building'], author: ROUTER_LOGIN, thread: [signed(7, attempt)] });
  const o = await setDryRun(w.host, { report: afterMerge(w) });
  assert.match(o.lines.join('\n'), /started by release aaaaaaa, but the callers pin bbbbbbb/);
});

// An install whose callers were rendered before the AI credential's secret was renamed: they pass CLAUDE_CODE_OAUTH_TOKEN.
const legacySecret = (f: Fake) => {
  const main = f.repo.branches.get('main');
  for (const p of CALLER_PATHS) main?.set(p, (main.get(p) ?? '').replaceAll('FACTORY_AI_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'));
  f.repo.secrets.delete('FACTORY_AI_TOKEN');
  f.repo.secrets.set('CLAUDE_CODE_OAUTH_TOKEN', '***');
};

test('an upgrade that renames the AI credential is refused until the new secret is set, then says to delete the old one', async () => {
  const w = world(legacySecret);
  const refused = await refusal(up(w));
  assert.match(refused.message, /read the AI credential from the secret FACTORY_AI_TOKEN, not CLAUDE_CODE_OAUTH_TOKEN, and FACTORY_AI_TOKEN is not set/);
  assert.match(refused.message, /gh secret set FACTORY_AI_TOKEN --repo o\/app/);
  w.f.repo.secrets.set('FACTORY_AI_TOKEN', '***');
  const plan = await planUpgrade(w.host, NEXT, { env: w.env });
  assert.deepEqual(plan.blockers, []);
  assert.ok(plan.notes.some((n) => /FACTORY_AI_TOKEN is set\. Delete CLAUDE_CODE_OAUTH_TOKEN after the merge/.test(n)), plan.notes.join('\n'));
});
