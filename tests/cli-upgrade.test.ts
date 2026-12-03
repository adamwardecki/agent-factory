import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CALLER_PATHS, parsePin } from '../cli/repo.ts';
import { upgrade } from '../cli/upgrade.ts';
import { factoryWith, installed, NEXT, PIN } from './cli-fixtures.ts';
import { fake } from './fake-github.ts';

test('upgrade opens a pull request with the callers at the new pin, keeping the sweep', async () => {
  const f = installed((r) => {
    const p = '.github/workflows/factory-router.yml';
    r.branches.get('main')?.set(p, (r.branches.get('main')?.get(p) ?? '').replace("- cron: '*/30 * * * *'", "- cron: '0 * * * *'"));
  });
  const r = await upgrade(f.host, NEXT);
  assert.equal(r.pr, 100);
  const files = f.repo.branches.get(`factory/upgrade-${NEXT.slice(0, 7)}`);
  for (const p of CALLER_PATHS) assert.equal(parsePin(files?.get(p) ?? '')?.sha, NEXT, p);
  assert.equal(parsePin(files?.get(CALLER_PATHS[0] ?? '') ?? '')?.cron, '0 * * * *');
  const before = f.writes.length;
  assert.match((await upgrade(f.host, NEXT)).message, /already open/);
  assert.equal(f.writes.length, before);
  assert.match((await upgrade(f.host, PIN)).message, /already pin/);
});

// A release that writes state 3, as this one's release.json says: it reads every version, because a healthy state stays at 1.
const READS_ALL = { manifestVersion: 1, version: '1.0.0-state3', minimumNode: '22.18.0', configVersions: [1], callerInterface: 1, stateReadVersions: [1, 2, 3], stateWriteVersion: 3, outputVersions: [1, 2], capabilities: ['fresh-control', 'structured-outputs'], callers: ['factory-router.yml', 'factory-stage.yml', 'factory-control.yml', 'factory-setup.yml'] };
const stateOf = (v: number, extra = '') => `<!-- factory:state {"v":${v},"stage":"ready","since":"2026-11-14T00:00:00.000Z","round":0,"attempts":0,"runs":[]${extra}} -->\nFactory: **ready**`;

test('a state the target release does not read stops the upgrade, and the message says which versions it does', async () => {
  // The default fixture's target reads 2 and 3 only: a state still at version 1 would be left alone for good.
  const old = installed((r) => r.issues.push({ number: 7, labels: ['agent:ready'], comments: ['hello', stateOf(1)] }));
  old.factory.commits = factoryWith({ [PIN]: [1, 2], [NEXT]: [1, 3] }).commits;
  await assert.rejects(upgrade(old.host, NEXT), (e: unknown) => e instanceof Error && /#7 still holds state version 1/.test(e.message) && /does not read it \(it reads 2 and 3\)/.test(e.message) && !/reads only/.test(e.message));
  assert.deepEqual(old.writes, []);
  // Once the pinned release has rewritten it (any router run does), it passes.
  const moved = installed((r) => r.issues.push({ number: 7, labels: ['agent:ready'], comments: [stateOf(1), stateOf(2)] }));
  moved.factory.commits = factoryWith({ [PIN]: [1, 2], [NEXT]: [1, 3] }).commits;
  assert.equal((await upgrade(moved.host, NEXT)).pr, 100);
  // A state from a release newer than the target is not one it reads either, whichever versions the pinned one had.
  const future = installed((r) => r.issues.push({ number: 7, labels: ['agent:ready'], comments: [stateOf(4)] }));
  future.factory.commits = factoryWith({ [PIN]: [1, 2], [NEXT]: [1, 3] }, { [NEXT]: READS_ALL }).commits;
  await assert.rejects(upgrade(future.host, NEXT), /#7 still holds state version 4.*reads 1, 2 and 3/s);
});

test('a healthy version-1 state survives the 2-to-3 upgrade: plain states stay at version 1, and the target reads it', async () => {
  const f = installed((r) => {
    r.issues.push({ number: 7, labels: ['agent:ready'], comments: [stateOf(1)] });
    r.issues.push({ number: 8, labels: ['agent:blocked'], comments: [stateOf(2, ',"blockedFrom":"ci","blockedFor":"environment"')] });
  });
  f.factory.commits = factoryWith({ [PIN]: [1, 2], [NEXT]: [1, 3] }, { [NEXT]: READS_ALL }).commits;
  const r = await upgrade(f.host, NEXT);
  assert.equal(r.pr, 100);
  assert.match(r.message, /opened upgrade PR #100/);
});

test('upgrading a still-running attempt that has no protocol is refused: it would finish under a publisher that cannot read its contract', async () => {
  const running = (stage: string, extra = '') => `<!-- factory:state {"v":2,"stage":"${stage}","since":"2026-11-14T00:00:00.000Z","round":0,"attempts":0,"runs":[],"attempt":"mhs1abc"${extra}} -->\nFactory: **${stage}**`;
  for (const stage of ['planning', 'building', 'ci', 'in-review', 'fixing']) {
    const f = installed((r) => r.issues.push({ number: 7, labels: [`agent:${stage}`], comments: [running(stage)] }));
    f.factory.commits = factoryWith({ [PIN]: [1, 2], [NEXT]: [1, 3] }, { [NEXT]: READS_ALL }).commits;
    await assert.rejects(upgrade(f.host, NEXT), /#7 has a running attempt \(mhs1abc\) that started before protocols/, stage);
    assert.deepEqual(f.writes, [], `${stage}: nothing was proposed`);
  }
  // A stage that holds no run (waiting for an approval, ready, blocked) has nothing to strand; and an attempt that carries a protocol
  // already runs under one the next release reads.
  const idle = installed((r) => r.issues.push({ number: 7, labels: ['agent:awaiting-approval'], comments: [stateOf(1)] }));
  idle.factory.commits = factoryWith({ [PIN]: [1, 2], [NEXT]: [1, 3] }, { [NEXT]: READS_ALL }).commits;
  assert.equal((await upgrade(idle.host, NEXT)).pr, 100);
  const same = installed((r) => r.issues.push({ number: 7, labels: ['agent:planning'], comments: [running('planning')] }));
  same.factory.commits = factoryWith({ [PIN]: [1, 3], [NEXT]: [1, 3] }, { [PIN]: READS_ALL, [NEXT]: READS_ALL }).commits;
  assert.equal((await upgrade(same.host, NEXT)).pr, 100, 'no new state version: nothing is stranded');
});

test('state 1 reaches state 3 only through the release in between', async () => {
  const f = installed();
  f.factory.commits = factoryWith({ [PIN]: [1, 1], [NEXT]: [1, 3] }, { [NEXT]: READS_ALL }).commits;
  await assert.rejects(upgrade(f.host, NEXT), /state version 3, more than one step from 1; upgrade to a release with state version 2 first/);
  // And the release in between must carry the guards, or old publishers would run against the new state.
  const unguarded = installed();
  unguarded.factory.commits = factoryWith({ [PIN]: [1, 2], [NEXT]: [1, 3] }, { [PIN]: { ...READS_ALL, stateReadVersions: [1, 2], stateWriteVersion: 2, capabilities: [] }, [NEXT]: READS_ALL }).commits;
  await assert.rejects(upgrade(unguarded.host, NEXT), /fresh-control/);
});

test('upgrade refuses a release more than one version away, a downgrade, and an unknown commit', async () => {
  const cases: [Record<string, [number, number]>, RegExp][] = [
    [{ [PIN]: [1, 1], [NEXT]: [3, 1] }, /caller interface 3, more than one step from 1; upgrade to a release with caller interface 2 first/],
    [{ [PIN]: [1, 1], [NEXT]: [1, 3] }, /state version 3, more than one step/],
    [{ [PIN]: [1, 2], [NEXT]: [1, 1] }, /older than the pinned release/],
  ];
  for (const [versions, re] of cases) {
    const f = installed();
    f.factory.commits = factoryWith(versions).commits;
    await assert.rejects(upgrade(f.host, NEXT), re);
    assert.deepEqual(f.writes, []);
  }
  await assert.rejects(upgrade(installed().host, 'd'.repeat(40)), /isn't a commit/);
  await assert.rejects(upgrade(fake(undefined, factoryWith()).host, NEXT), /run init first/);
});

test('upgrade adds the control caller to a legacy install, at the same pin as the others', async () => {
  const f = installed((r) => r.branches.get('main')?.delete('.github/workflows/factory-control.yml'));
  const r = await upgrade(f.host, NEXT);
  assert.equal(r.pr, 100);
  const files = f.repo.branches.get(`factory/upgrade-${NEXT.slice(0, 7)}`);
  assert.deepEqual(CALLER_PATHS.map((p) => parsePin(files?.get(p) ?? '')?.sha), [NEXT, NEXT, NEXT, NEXT]);
  // Callers that already pin the target, but lack the control caller, still get a PR.
  const half = installed((r) => r.branches.get('main')?.delete('.github/workflows/factory-control.yml'));
  half.factory.commits = factoryWith({ [PIN]: [1, 1], [NEXT]: [1, 1] }).commits;
  const same = await upgrade(half.host, PIN);
  assert.equal(same.pr, 100, same.message);
});

test('upgrade adds the setup caller to an install that has the others, at the same pin', async () => {
  const f = installed((r) => r.branches.get('main')?.delete('.github/workflows/factory-setup.yml'));
  const r = await upgrade(f.host, NEXT);
  assert.equal(r.pr, 100, r.message);
  const files = f.repo.branches.get(`factory/upgrade-${NEXT.slice(0, 7)}`);
  assert.equal(parsePin(files?.get('.github/workflows/factory-setup.yml') ?? '')?.sha, NEXT);
  assert.deepEqual(CALLER_PATHS.map((p) => parsePin(files?.get(p) ?? '')?.sha), [NEXT, NEXT, NEXT, NEXT], 'one pin for every caller');
});

test('upgrade to a release from before the setup caller renders the callers that release declares, not this CLI\'s', async () => {
  // The bridge and state-2 releases are the intermediate steps a protocol upgrade must pass through; they have no setup template.
  const three = { manifestVersion: 1, version: '1.0.0-bridge', minimumNode: '22.18.0', configVersions: [1], callerInterface: 1, stateReadVersions: [1], stateWriteVersion: 1, outputVersions: [1], capabilities: ['fresh-control'], callers: ['factory-router.yml', 'factory-stage.yml', 'factory-control.yml'] };
  for (const [what, manifest] of [['a manifest listing three callers', three], ['no manifest at all', null]] as const) {
    const f = installed((r) => r.branches.get('main')?.delete('.github/workflows/factory-setup.yml'));
    f.factory.commits = factoryWith({ [PIN]: [1, 1], [NEXT]: [1, 1] }, { [NEXT]: manifest }).commits;
    f.factory.commits.get(NEXT)?.delete('templates/factory-setup.yml');
    const r = await upgrade(f.host, NEXT);
    assert.equal(r.pr, 100, `${what}: ${r.message}`);
    const files = f.repo.branches.get(`factory/upgrade-${NEXT.slice(0, 7)}`);
    assert.deepEqual(CALLER_PATHS.slice(0, 3).map((p) => parsePin(files?.get(p) ?? '')?.sha), [NEXT, NEXT, NEXT], what);
    assert.equal(files?.has('.github/workflows/factory-setup.yml'), false, `${what}: the release has no setup caller to write`);
  }
});

test('upgrade to a release with a newer state version needs the pinned release to carry the guards, and says what to do', async () => {
  const bridge = (m: Record<string, unknown> | string | null) => {
    const f = installed();
    f.factory.commits = factoryWith({ [PIN]: [1, 1], [NEXT]: [1, 2] }, { [PIN]: m }).commits;
    return f;
  };
  // A pin from before the guards: no release.json. It would meet the new state version as an unknown one and could not
  // tell what a stop means, so it is not upgraded straight to a release that writes it.
  const none = bridge(null);
  await assert.rejects(upgrade(none.host, NEXT), /fresh-control.*bridge|bridge.*fresh-control/s);
  assert.deepEqual(none.writes, []);
  const noCap = bridge({ manifestVersion: 1, version: '0.9.0', minimumNode: '22.18.0', configVersions: [1], callerInterface: 1, stateReadVersions: [1], stateWriteVersion: 1, outputVersions: [1], capabilities: [], callers: [...CALLER_PATHS.map((p) => p.split('/').pop() ?? '')] });
  await assert.rejects(upgrade(noCap.host, NEXT), /fresh-control/);
  assert.deepEqual(noCap.writes, []);
  const broken = bridge('{ not json');
  await assert.rejects(upgrade(broken.host, NEXT), /release manifest/);
  assert.deepEqual(broken.writes, []);
  // The bridge itself goes through, and so does a release that needs no new state version from any pin.
  assert.equal((await upgrade(bridge(undefined as never).host, NEXT)).pr, 100);
  const same = installed();
  same.factory.commits = factoryWith({ [PIN]: [1, 1], [NEXT]: [1, 1] }, { [PIN]: null }).commits;
  assert.equal((await upgrade(same.host, NEXT)).pr, 100);
});
