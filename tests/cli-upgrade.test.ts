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

test('upgrade to a newer state version waits until no issue still holds a state older than the pinned release\'s', async () => {
  const state = (v: number) => `<!-- factory:state {"v":${v},"stage":"ready","since":"2026-11-14T00:00:00.000Z","round":0,"attempts":0,"runs":[]} -->\nFactory: **ready**`;
  const old = installed((r) => r.issues.push({ number: 7, labels: ['agent:ready'], comments: ['hello', state(1)] }));
  old.factory.commits = factoryWith({ [PIN]: [1, 2], [NEXT]: [1, 3] }).commits;
  await assert.rejects(upgrade(old.host, NEXT), /#7 still holds state version 1/);
  assert.deepEqual(old.writes, []);
  const moved = installed((r) => r.issues.push({ number: 7, labels: ['agent:ready'], comments: [state(1), state(2)] }));
  moved.factory.commits = factoryWith({ [PIN]: [1, 2], [NEXT]: [1, 3] }).commits;
  assert.equal((await upgrade(moved.host, NEXT)).pr, 100);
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
  assert.deepEqual(CALLER_PATHS.map((p) => parsePin(files?.get(p) ?? '')?.sha), [NEXT, NEXT, NEXT]);
  // Callers that already pin the target, but lack the control caller, still get a PR.
  const half = installed((r) => r.branches.get('main')?.delete('.github/workflows/factory-control.yml'));
  half.factory.commits = factoryWith({ [PIN]: [1, 1], [NEXT]: [1, 1] }).commits;
  const same = await upgrade(half.host, PIN);
  assert.equal(same.pr, 100, same.message);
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
