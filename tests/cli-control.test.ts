// `pause`, `resume`, `status` and the control init, against a scripted GitHub (tests/control-world.ts). The CLI never
// holds the signing key: what these tests pin is which runs and artifacts it believes, and that a pause is never
// lifted on anything but a confirmed, verified record.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ControlRunError, controlInit, fetchControlReport, pauseFactory, resumeFactory, statusFactory } from '../cli/control.ts';
import { init } from '../cli/init.ts';
import { upgrade } from '../cli/upgrade.ts';
import { ROUTER_LOGIN } from '../router/config.ts';
import { renderState } from '../router/markers.ts';
import { sign } from '../router/sign.ts';
import { factoryWith, NEXT, PIN } from './cli-fixtures.ts';
import { ATTEMPT, type ControlWorld, controlWorld, HEAD, type Plan, stageRun, state, stateComment } from './control-world.ts';
import { zipOf } from './zip-fixture.ts';

type Edit = (f: ControlWorld['f']) => unknown;
const all =
  (...edits: Edit[]): Edit =>
  (f) => {
    for (const e of edits) e(f);
  };
const pausedVar: Edit = (f) => f.repo.variables.set('FACTORY_PAUSED', '1');
const noControlVar: Edit = (f) => f.repo.variables.delete('FACTORY_CONTROL_ISSUE');
const noCaller: Edit = (f) => f.repo.branches.get('main')?.delete('.github/workflows/factory-control.yml');
const paused = (w: ControlWorld) => w.f.repo.variables.get('FACTORY_PAUSED');
const rejection = async (p: Promise<unknown>): Promise<ControlRunError> => {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof ControlRunError, String(err));
    return err;
  }
  throw new assert.AssertionError({ message: 'expected a ControlRunError' });
};
const text = (o: { lines: string[] }) => o.lines.join('\n');

// ---- fetchControlReport: which runs and artifacts are believed --------------------------------------------------------

test('a healthy run yields its report, after the run and the report were checked against each other', async () => {
  const w = controlWorld({ plan: () => ({ polls: 2 }) });
  const { report, run } = await fetchControlReport(w.host, w.env.nonce(), 'pause', w.env);
  assert.equal(report.control.mode, 'pause');
  assert.equal(report.control.paused, true);
  assert.match(run.url, /\/actions\/runs\/5000$/);
  assert.ok(w.sleeps >= 1, 'it polled until the run finished');
});

test('a run that is not the one dispatched is refused, whatever its artifact says', async () => {
  const bad: [string, Plan, RegExp][] = [
    ['another workflow file', { run: { path: '.github/workflows/other.yml' } }, /not a run of \.github\/workflows\/factory-control\.yml/],
    ['not a dispatch', { run: { event: 'push' } }, /workflow_dispatch/],
    ['not the default branch', { run: { head_branch: 'feature' } }, /not the default branch main/],
    ['another repo\'s head', { run: { head_repository: { full_name: 'fork/app' } } }, /fork\/app/],
    ['a rerun', { run: { run_attempt: 2 } }, /not 1 \(a rerun\)/],
    ['another actor', { run: { actor: { login: 'mallory' } } }, /actor is "mallory", not alice/],
    ['another triggering actor', { run: { triggering_actor: { login: 'mallory' } } }, /triggering actor is "mallory"/],
    ['created long before the dispatch', { run: { created_at: '2026-12-02T10:00:00.000Z' } }, /created before this request/],
  ];
  for (const [name, plan, re] of bad) {
    const w = controlWorld({ plan: () => plan });
    const err = await rejection(fetchControlReport(w.host, w.env.nonce(), 'pause', w.env));
    assert.equal(err.kind, 'invalid', name);
    assert.match(err.message, re, name);
    assert.match(err.runUrl ?? '', /actions\/runs\/5000/, name);
  }
});

test('cancelled, failed and skipped runs are not confirmations', async () => {
  for (const conclusion of ['cancelled', 'failure', 'skipped', 'timed_out', null]) {
    const w = controlWorld({ plan: () => ({ conclusion }) });
    const err = await rejection(fetchControlReport(w.host, w.env.nonce(), 'pause', w.env));
    assert.equal(err.kind, 'not-success', String(conclusion));
  }
});

test('an artifact that is forged, missing, doubled, expired, foreign or from another request is refused', async () => {
  const cases: [string, Plan, RegExp][] = [
    ['no artifact', { artifacts: () => 'none' }, /exactly one/],
    ['two artifacts', { artifacts: (id, run) => [{ id, name: 'factory-control-report', expired: false, size_in_bytes: 10, workflow_run: { id: run } }, { id: id + 1, name: 'factory-control-report', expired: false, size_in_bytes: 10, workflow_run: { id: run } }] }, /exactly one/],
    ['another name', { artifacts: (id, run) => [{ id, name: 'factory-out', expired: false, size_in_bytes: 10, workflow_run: { id: run } }] }, /exactly one/],
    ['expired', { artifacts: (id, run) => [{ id, name: 'factory-control-report', expired: true, size_in_bytes: 10, workflow_run: { id: run } }] }, /expired or belongs/],
    ['another run\'s artifact', { artifacts: (id) => [{ id, name: 'factory-control-report', expired: false, size_in_bytes: 10, workflow_run: { id: 1 } }] }, /expired or belongs/],
    ['too large', { artifacts: (id, run) => [{ id, name: 'factory-control-report', expired: false, size_in_bytes: 99_999_999, workflow_run: { id: run } }] }, /too large/],
    ['a forged nonce', { report: (r) => ({ ...r, nonce: 'ee'.repeat(16) }) }, /nonce is not this request's/],
    ['a report of an earlier run', { report: (r) => ({ ...r, runId: 4999 }) }, /names another run/],
    ['a rerun\'s report', { report: (r) => ({ ...r, runAttempt: 2 }) }, /attempt other than 1/],
    ['another mode', { report: (r) => ({ ...r, control: { ...r.control, mode: 'status' } }) }, /status report, not pause/],
    ['another source commit', { report: (r) => ({ ...r, sourceSha: 'd'.repeat(40) }) }, /source commit is not the run's/],
    ['a workflow commit the caller does not pin', { report: (r) => ({ ...r, factorySha: 'e'.repeat(40) }) }, /not the commit the installed control caller pins/],
    ['another repository', { report: (r) => ({ ...r, repo: 'x/y' }) }, /another repository/],
    ['an unknown field', { report: (r) => ({ ...r, secret: 'x' }) }, /unknown field/],
    ['not a zip', { zip: () => new Uint8Array([1, 2, 3]) }, /not the expected zip/],
    ['the wrong file in the zip', { zip: (j) => zipOf('evil.json', j) }, /expected "control-report\.json"/],
    ['not JSON', { zip: () => zipOf('control-report.json', 'nope') }, /not JSON/],
  ];
  for (const [name, plan, re] of cases) {
    const w = controlWorld({ plan: () => plan });
    const err = await rejection(fetchControlReport(w.host, w.env.nonce(), 'pause', w.env));
    assert.equal(err.kind, 'invalid', name);
    assert.match(err.message, re, name);
  }
});

test('a report older than five minutes is stale, and two runs with the nonce\'s title are ambiguous', async () => {
  const old = controlWorld({ plan: () => ({ run: { updated_at: '2026-12-02T11:50:00.000Z' } }) });
  assert.equal((await rejection(fetchControlReport(old.host, old.env.nonce(), 'status', old.env))).kind, 'stale');
  const twin = controlWorld({ plan: () => ({ duplicate: true }) });
  const err = await rejection(fetchControlReport(twin.host, twin.env.nonce(), 'pause', twin.env));
  assert.equal(err.kind, 'ambiguous');
});

test('polling is bounded: a run that never appears or never finishes returns a link, not a hang', async () => {
  const never = controlWorld({ plan: () => ({ appearsNever: true }) });
  const missing = await rejection(fetchControlReport(never.host, never.env.nonce(), 'pause', never.env));
  assert.equal(missing.kind, 'not-found');
  assert.match(missing.runUrl ?? '', /actions\/workflows\/factory-control\.yml$/);
  assert.ok(never.sleeps <= 6);
  const slow = controlWorld({ plan: () => ({ polls: 1000 }) });
  const timeout = await rejection(fetchControlReport(slow.host, slow.env.nonce(), 'pause', slow.env));
  assert.equal(timeout.kind, 'timeout');
  assert.match(timeout.runUrl ?? '', /actions\/runs\/5000$/);
});

test('a repo without the control caller says so instead of dispatching', async () => {
  const w = controlWorld({ change: noCaller });
  const err = await rejection(fetchControlReport(w.host, w.env.nonce(), 'pause', w.env));
  assert.equal(err.kind, 'dispatch');
  assert.match(err.message, /`upgrade`/);
});

// ---- pause ----------------------------------------------------------------------------------------------------------

test('pause sets the variable first, then confirms the record through the workflow', async () => {
  const w = controlWorld();
  const out = await pauseFactory(w.host, {}, w.env);
  assert.equal(out.code, 0);
  assert.match(text(out), /confirmed: control record rev 2 \(comment 2\) says paused/);
  assert.equal(paused(w), '1');
  assert.deepEqual(w.events.slice(0, 2), ['set FACTORY_PAUSED', 'dispatch pause'], 'the variable first, so new jobs stop at once');
  assert.deepEqual(w.dispatches.map((d) => d.mode), ['pause']);
});

test('pause reports "variable only" when the record is not confirmed, and leaves the variable set', async () => {
  const unconfirmed: [string, Plan, RegExp][] = [
    ['a failed run', { conclusion: 'failure' }, /not confirmed.*"failure"/],
    ['a cancelled run', { conclusion: 'cancelled' }, /"cancelled"/],
    ['rev none (paused for a structural reason, nothing written)', { facts: { result: 'unchanged', rev: null, commentId: null, paused: true } }, /did not confirm a paused record \(rev none/],
    ['a record that says not paused', { facts: { paused: false } }, /did not confirm a paused record/],
    ['a rerun', { run: { run_attempt: 2 } }, /rerun/],
    ['a forged artifact', { report: (r) => ({ ...r, nonce: 'aa'.repeat(16) }) }, /nonce/],
  ];
  for (const [name, plan, re] of unconfirmed) {
    const w = controlWorld({ plan: () => plan });
    const out = await pauseFactory(w.host, {}, w.env);
    assert.equal(out.code, 1, name);
    assert.match(text(out), /^variable only/m, name);
    assert.match(text(out), re, name);
    assert.match(text(out), /running jobs may continue until it is/, name);
    assert.equal(paused(w), '1', name);
  }
});

test('pause with no control record says variable only and does not dispatch', async () => {
  const w = controlWorld({ change: noControlVar });
  const out = await pauseFactory(w.host, {}, w.env);
  assert.equal(out.code, 1);
  assert.match(text(out), /variable only: control is not initialised/);
  assert.equal(paused(w), '1');
  assert.deepEqual(w.dispatches, []);
});

test('pause --cancel-active cancels the factory\'s own runs only, before the wait, and reports failures apart from the pause', async () => {
  const w = controlWorld();
  w.stageRuns.push(
    stageRun(100, `factory-build #7 ${ATTEMPT}`),
    stageRun(102, `factory-verify #8 ${ATTEMPT}`),
    stageRun(104, `factory-build #9 ${ATTEMPT}`, { path: '.github/workflows/ci.yml' }),
    stageRun(106, `factory-build #9 ${ATTEMPT}`, { head_repository: { full_name: 'fork/app' } }),
    stageRun(108, 'deploy production'),
    stageRun(110, `factory-build #9 ${ATTEMPT}`, { event: 'push' }),
  );
  w.failCancel.add(102);
  const out = await pauseFactory(w.host, { cancelActive: true }, w.env);
  assert.deepEqual(w.cancelled, [100]);
  assert.match(text(out), /^confirmed: control record rev 2/m, 'the pause itself is confirmed');
  assert.match(text(out), /^cancel: asked GitHub to cancel 1 factory run: 100/m);
  assert.match(text(out), /^cancel failed: 102 \(verify #8\)/m);
  assert.equal(out.code, 1, 'a cancellation that failed is not a clean exit');
  assert.deepEqual(w.events, ['set FACTORY_PAUSED', 'cancel 100', 'dispatch pause'], 'the variable, then the cancellations, then the wait');
  // Without the flag nothing is cancelled.
  const plain = controlWorld();
  plain.stageRuns.push(stageRun(100, `factory-build #7 ${ATTEMPT}`));
  await pauseFactory(plain.host, {}, plain.env);
  assert.deepEqual(plain.cancelled, []);
});

test('pause survives any failure of the confirmation wait: variable only, the error named, and the cancellations still done', async () => {
  for (const failing of [/GET \/user/, /\/actions\/workflows\/factory-control\.yml\/runs/, /\/artifacts$/, /GET \/repos\/o\/app\/actions\/runs\/\d+$/, /dispatches/]) {
    const w = controlWorld({ plan: () => ({ polls: 3 }) });
    w.stageRuns.push(stageRun(100, `factory-build #7 ${ATTEMPT}`));
    w.fail.push(failing);
    const out = await pauseFactory(w.host, { cancelActive: true }, w.env);
    assert.equal(out.code, 1, String(failing));
    assert.match(text(out), /^variable only: the record is not confirmed \(.*failed with 500\)/m, String(failing));
    assert.match(text(out), /^cancel: asked GitHub to cancel 1 factory run: 100/m, String(failing));
    assert.deepEqual(w.cancelled, [100], String(failing));
    assert.equal(paused(w), '1', String(failing));
  }
  // Even the control variable read failing does not skip the cancellation, or crash.
  const w = controlWorld();
  w.stageRuns.push(stageRun(100, `factory-build #7 ${ATTEMPT}`));
  w.fail.push(/GET \/repos\/o\/app\/actions\/variables\/FACTORY_CONTROL_ISSUE/);
  const out = await pauseFactory(w.host, { cancelActive: true }, w.env);
  assert.match(text(out), /variable only/);
  assert.deepEqual(w.cancelled, [100]);
});

// ---- resume ---------------------------------------------------------------------------------------------------------

test('resume takes a fresh verified status, writes the record through the workflow, and only then deletes the variable', async () => {
  const w = controlWorld({ change: pausedVar });
  const out = await resumeFactory(w.host, w.env);
  assert.equal(out.code, 0, text(out));
  assert.match(text(out), /^resumed: control record rev 2 \(comment 2\) says not paused/m);
  assert.equal(paused(w), undefined);
  assert.deepEqual(w.dispatches.map((d) => d.mode), ['status', 'resume']);
  assert.deepEqual(w.events, ['dispatch status', 'dispatch resume', 'delete FACTORY_PAUSED'], 'the variable goes last');
  assert.notEqual(w.dispatches[0]?.nonce, w.dispatches[1]?.nonce, 'a fresh nonce for each request');
});

test('a resume that is not confirmed leaves the variable set: failed, cancelled, rerun, rev none, still paused, forged', async () => {
  const cases: [string, (mode: string) => Plan][] = [
    ['failed', (m) => (m === 'resume' ? { conclusion: 'failure' } : {})],
    ['cancelled', (m) => (m === 'resume' ? { conclusion: 'cancelled' } : {})],
    ['a rerun', (m) => (m === 'resume' ? { run: { run_attempt: 2 } } : {})],
    ['rev none', (m) => (m === 'resume' ? { facts: { result: 'unchanged', rev: null, commentId: null, paused: false } } : {})],
    ['a record that still says paused', (m) => (m === 'resume' ? { facts: { paused: true } } : {})],
    ['a forged artifact', (m) => (m === 'resume' ? { report: (r) => ({ ...r, nonce: 'aa'.repeat(16) }) } : {})],
    ['a status run that failed', (m) => (m === 'status' ? { conclusion: 'failure' } : {})],
  ];
  for (const [name, plan] of cases) {
    const w = controlWorld({ plan: (d) => plan(d.mode), change: pausedVar });
    const out = await resumeFactory(w.host, w.env);
    assert.equal(out.code, 1, name);
    assert.match(text(out), /not resumed/, name);
    assert.equal(paused(w), '1', `${name}: the variable stays`);
    assert.ok(!w.events.includes('delete FACTORY_PAUSED'), name);
  }
});

test('resume refuses an unknown signature, a newer state, a run no issue owns, and callers that are not one release', async () => {
  const run = (change: (w: ControlWorld) => void, change2?: (f: ControlWorld['f']) => void) => {
    const w = controlWorld({ change: all(pausedVar, (f) => change2?.(f)) });
    change(w);
    return w;
  };
  const labelled = (n: number, thread: ReturnType<typeof stateComment>[]) => (f: ControlWorld['f']) => f.repo.issues.push({ number: n, labels: ['agent:building'], author: 'alice', thread });
  const tampered = { ...stateComment(state('building'), 7), body: stateComment(state('building'), 7).body.replace('**Building**', '**Ready for review**') };
  const cases: [string, ControlWorld, RegExp][] = [
    ['a bad signature', run(() => {}, labelled(7, [tampered])), /#7: its state is signed "bad"/],
    ['an unsigned state', run(() => {}, labelled(7, [{ author: ROUTER_LOGIN, body: renderState(state('building')) }])), /signed "unsigned"/],
    ['a retired key', run(() => {}, labelled(7, [{ author: ROUTER_LOGIN, body: sign('r'.repeat(64), 7, 'state', renderState(state('building'))) }])), /signed "retired-key"/],
    ['a newer state', run(() => {}, labelled(7, [{ author: ROUTER_LOGIN, body: sign('k'.repeat(64), 7, 'state', renderState(state('building')).replace('"v":1', '"v":9')) }])), /newer factory release/],
    ['an active run no issue owns', run((w) => w.stageRuns.push(stageRun(100, 'factory-build #7 oldatt')), labelled(7, [stateComment(state('building'), 7)])), /run 100 is active but is not the current attempt/],
    ['mixed pins', run(() => {}, (f) => f.repo.branches.get('main')?.set('.github/workflows/factory-stage.yml', (f.repo.branches.get('main')?.get('.github/workflows/factory-stage.yml') ?? '').replaceAll(PIN, NEXT))), /pins bbbbbbb, not aaaaaaa/],
    ['a missing caller', run(() => {}, (f) => f.repo.branches.get('main')?.delete('.github/workflows/factory-router.yml')), /factory-router\.yml is missing or pins no factory commit/],
  ];
  for (const [name, w, re] of cases) {
    const out = await resumeFactory(w.host, w.env);
    assert.equal(out.code, 1, name);
    assert.match(text(out), re, name);
    assert.deepEqual(w.dispatches.map((d) => d.mode), ['status'], `${name}: no resume was dispatched`);
    assert.equal(paused(w), '1', name);
  }
});

// What resume rechecks after an upgrade merged while something was in flight: every reference of every caller, and whether the release
// the callers now pin can run the attempts that are still there.
const READS_3 = { manifestVersion: 1, version: '1.0.0-state3', minimumNode: '22.18.0', configVersions: [1], callerInterface: 1, stateReadVersions: [1, 2, 3], stateWriteVersion: 3, outputVersions: [1, 2], capabilities: ['fresh-control'], callers: ['factory-router.yml', 'factory-stage.yml', 'factory-control.yml', 'factory-setup.yml'] };

test('resume rechecks every reference of every caller, not the first', async () => {
  // The stage caller's second reference (the verify job) is the one that moved.
  const w = controlWorld({ change: all(pausedVar, (f) => f.repo.branches.get('main')?.set('.github/workflows/factory-stage.yml', (f.repo.branches.get('main')?.get('.github/workflows/factory-stage.yml') ?? '').replace(/(verify\.yml@)a{40}/, `$1${NEXT}`))) });
  const out = await resumeFactory(w.host, w.env);
  assert.equal(out.code, 1);
  assert.match(text(out), /factory-stage\.yml pins bbbbbbb, not aaaaaaa: the installed callers are not one release/);
  assert.equal(paused(w), '1');
  // And a caller whose syntax it cannot read blocks, rather than counting as nothing.
  const quoted = controlWorld({ change: all(pausedVar, (f) => f.repo.branches.get('main')?.set('.github/workflows/factory-router.yml', (f.repo.branches.get('main')?.get('.github/workflows/factory-router.yml') ?? '').replace(/uses: (\S+)/, 'uses: "$1"'))) });
  assert.match(text(await resumeFactory(quoted.host, quoted.env)), /factory-router\.yml cannot be read: line \d+ is not a reference this CLI reads/);
});

test('resume refuses an active attempt that belongs to an incompatible protocol, and lets one the installed release can run go on', async () => {
  const attempt = (sha: string | null) => (f: ControlWorld['f']) => {
    f.factory.commits = factoryWith({ [PIN]: [1, 3], [NEXT]: [1, 3] }, { [PIN]: READS_3, [NEXT]: READS_3 }).commits;
    f.repo.issues.push({ number: 7, labels: ['agent:building'], author: 'alice', thread: [stateComment(state('building', sha === null ? {} : { protocol: { factorySha: sha, outputVersion: 2, stateVersion: 3 } }), 7)] });
  };
  const run = (sha: string | null) => {
    const w = controlWorld({ change: all(pausedVar, attempt(sha)) });
    w.stageRuns.push(stageRun(100, `factory-build #7 ${ATTEMPT}`));
    return w;
  };
  // Started by the release that was replaced: its prepare and publish are refused by every other release.
  const other = run(NEXT);
  const refused = await resumeFactory(other.host, other.env);
  assert.equal(refused.code, 1);
  assert.match(text(refused), /#7 has a running attempt \(mhs1abc\) started by release bbbbbbb, but the callers pin aaaaaaa.*incompatible protocol/s);
  assert.equal(paused(other), '1');
  assert.deepEqual(other.dispatches.map((d) => d.mode), ['status'], 'no resume was dispatched');
  // Started by the installed release, or legacy and read by it: it goes on.
  assert.equal((await resumeFactory(run(PIN).host, run(PIN).env)).code, 0);
  const legacy = run(null);
  assert.equal((await resumeFactory(legacy.host, legacy.env)).code, 0);
  // An installed release that cannot read the contract the attempt was started under.
  const reads1 = controlWorld({ change: all(pausedVar, (f) => f.repo.issues.push({ number: 7, labels: ['agent:building'], author: 'alice', thread: [stateComment(state('building', { protocol: { factorySha: PIN, outputVersion: 2, stateVersion: 3 } }), 7)] })) });
  assert.match(text(await resumeFactory(reads1.host, reads1.env)), /#7 holds state version 3, which the installed release .* does not read.*incompatible protocol/s);
  // A release whose manifest cannot be read is not guessed at.
  const broken = controlWorld({ change: all(pausedVar, (f) => { f.factory.commits = factoryWith({ [PIN]: [1, 1] }, { [PIN]: '{ nope' }).commits; }) });
  const out = await resumeFactory(broken.host, broken.env);
  assert.equal(out.code, 1);
  assert.match(text(out), /the installed release aaaaaaa cannot be read/);
});

// ---- resume --reseal: the way out of `rotate-key --now` -------------------------------------------------------------------------------

const OLD_KEY = 'r'.repeat(64);
const rotated = (issues: number[] = [7]) => (f: ControlWorld['f']) => {
  f.repo.variables.set('FACTORY_PAUSED', '1');
  for (const n of issues) f.repo.issues.push({ number: n, labels: ['agent:building'], author: 'alice', thread: [{ author: ROUTER_LOGIN, body: sign(OLD_KEY, n, 'state', renderState(state('building'))) }] });
};
// The first status says the control record is retired; every later request answers as an ordinary world does.
const retiredFirst = (over: (mode: string) => Plan = () => ({})) => {
  let first = true;
  return ({ mode }: { mode: string }): Plan => {
    if (mode === 'status' && first) {
      first = false;
      return { facts: { retired: true, rev: null, commentId: null, paused: true } };
    }
    return over(mode);
  };
};
const modes = (w: ControlWorld) => w.dispatches.map((d) => d.mode);

test('plain resume refuses states signed with the retired key; resume --reseal writes the new chain, resumes, and says what the router will do', async () => {
  const plain = controlWorld({ change: rotated(), plan: retiredFirst() });
  assert.match(text(await resumeFactory(plain.host, plain.env)), /#7: its state is signed "retired-key"/);
  assert.deepEqual(modes(plain), ['status'], 'plain resume dispatched nothing else');
  assert.equal(paused(plain), '1');

  const w = controlWorld({ change: rotated([7, 9]), plan: retiredFirst() });
  const out = await resumeFactory(w.host, w.env, { reseal: true });
  assert.equal(out.code, 0, text(out));
  // Look, write the paused record of the new chain, look again, write the unpaused record; the variable goes last.
  assert.deepEqual(modes(w), ['status', 'pause', 'status', 'resume']);
  assert.ok(w.events.indexOf('dispatch pause') < w.events.indexOf('dispatch resume') && w.events.indexOf('dispatch resume') < w.events.indexOf('delete FACTORY_PAUSED'));
  assert.equal(paused(w), undefined, 'the variable is removed only at the end');
  assert.match(text(out), /resealed: the control record was retired .* paused/);
  assert.match(text(out), /resumed: control record rev .* not paused, verified by the control workflow/);
  assert.match(text(out), /#7, #9 have state signed with the replaced key: the router blocks each `key-rotated` on its next run/);
  assert.deepEqual(w.closed, [], 'nothing is closed or rewritten by the CLI');
});

test('--reseal changes nothing else: every other thing plain resume refuses still stops it, before anything is written', async () => {
  const tampered = { ...stateComment(state('building'), 8), body: stateComment(state('building'), 8).body.replace('**Building**', '**Ready for review**') };
  const cases: [string, (f: ControlWorld['f']) => void, RegExp, ((w: ControlWorld) => void)?][] = [
    ['a bad signature beside the retired one', (f) => { rotated()(f); f.repo.issues.push({ number: 8, labels: ['agent:building'], author: 'alice', thread: [tampered] }); }, /#8: its state is signed "bad"/],
    ['an unsigned state', (f) => { rotated()(f); f.repo.issues.push({ number: 8, labels: ['agent:building'], author: 'alice', thread: [{ author: ROUTER_LOGIN, body: renderState(state('building')) }] }); }, /#8: its state is signed "unsigned"/],
    ['a state from a newer release', (f) => { rotated()(f); f.repo.issues.push({ number: 8, labels: ['agent:building'], author: 'alice', thread: [{ author: ROUTER_LOGIN, body: sign('k'.repeat(64), 8, 'state', renderState(state('building')).replace('"v":1', '"v":9')) }] }); }, /newer factory release/],
    ['mixed pins', (f) => { rotated()(f); f.repo.branches.get('main')?.set('.github/workflows/factory-stage.yml', (f.repo.branches.get('main')?.get('.github/workflows/factory-stage.yml') ?? '').replaceAll(PIN, NEXT)); }, /pins bbbbbbb, not aaaaaaa/],
    ['a run that belongs to no issue (the retired issue\'s run is one)', rotated(), /run 100 is active but is not the current attempt/, (w) => w.stageRuns.push(stageRun(100, `factory-build #7 ${ATTEMPT}`))],
  ];
  for (const [name, change, re, more] of cases) {
    const w = controlWorld({ change, plan: retiredFirst() });
    more?.(w);
    const out = await resumeFactory(w.host, w.env, { reseal: true });
    assert.equal(out.code, 1, name);
    assert.match(text(out), re, name);
    assert.deepEqual(modes(w), ['status'], `${name}: no record was written`);
    assert.equal(paused(w), '1', name);
  }
  // No control record at all: nothing to reseal.
  const none = controlWorld({ change: all(rotated(), noControlVar) });
  assert.match(text(await resumeFactory(none.host, none.env, { reseal: true })), /there is no control record to reseal/);
  assert.deepEqual(modes(none), []);
});

test('--reseal fails closed: an unconfirmed new chain stops it, a refused resume leaves the factory paused, and a second run writes no second chain', async () => {
  // The paused record of the new chain is not confirmed: nothing more is dispatched.
  const unconfirmed = controlWorld({ change: rotated(), plan: retiredFirst((mode) => (mode === 'pause' ? { conclusion: 'failure' } : {})) });
  const a = await resumeFactory(unconfirmed.host, unconfirmed.env, { reseal: true });
  assert.equal(a.code, 1);
  assert.match(text(a), /the new control chain was not confirmed; the pause is still in force/);
  assert.deepEqual(modes(unconfirmed), ['status', 'pause']);
  assert.equal(paused(unconfirmed), '1');
  // Someone without the approve role: the workflow refuses the unpaused record. The new paused chain stays, and the variable stays.
  const refused = controlWorld({ change: rotated(), plan: retiredFirst((mode) => (mode === 'resume' ? { conclusion: 'failure' } : {})) });
  const b = await resumeFactory(refused.host, refused.env, { reseal: true });
  assert.equal(b.code, 1);
  assert.deepEqual(modes(refused), ['status', 'pause', 'status', 'resume']);
  assert.equal(paused(refused), '1');
  assert.match(text(b), /the new control chain stays in place, paused: run `resume --reseal` again/);
  // Run again: the record is not retired any more, so it writes no pause and goes straight on.
  const again = controlWorld({ change: rotated() });
  const c = await resumeFactory(again.host, again.env, { reseal: true });
  assert.equal(c.code, 0, text(c));
  assert.deepEqual(modes(again), ['status', 'status', 'resume']);
  assert.match(text(c), /the control record is not retired .* no new chain was written/);
  // And an unreadable report is a refusal, not a guess.
  const broken = controlWorld({ change: rotated(), plan: () => ({ conclusion: 'failure' }) });
  assert.match(text(await resumeFactory(broken.host, broken.env, { reseal: true })), /no verified status report/);
});

test('resume does not name an issue twice, and a labelled issue with no state comment does not stop it', async () => {
  const labelled = (n: number, thread: ReturnType<typeof stateComment>[]) => (f: ControlWorld['f']) => f.repo.issues.push({ number: n, labels: ['agent:building'], author: 'alice', thread });
  // Bad signature: one line for #7, not one from the signature check and another from the installed-release check.
  const bad = controlWorld({ change: all(pausedVar, labelled(7, [{ author: ROUTER_LOGIN, body: renderState(state('building')) }])) });
  const out = await resumeFactory(bad.host, bad.env);
  assert.equal(out.code, 1);
  assert.equal(out.lines.filter((l) => l.includes('#7')).length, 1, out.lines.join('\n'));
  // No state comment at all: nothing to read, nothing newer, nothing incompatible.
  const none = controlWorld({ change: all(pausedVar, labelled(7, [])) });
  const ok = await resumeFactory(none.host, none.env);
  assert.equal(ok.code, 0, text(ok));
});

test('an active run that is the current attempt of an issue in flight is compatible', async () => {
  const w = controlWorld({ change: all(pausedVar, (f) => f.repo.issues.push({ number: 7, labels: ['agent:building'], author: 'alice', thread: [stateComment(state('building'), 7)] })) });
  w.stageRuns.push(stageRun(100, `factory-build #7 ${ATTEMPT}`));
  assert.equal((await resumeFactory(w.host, w.env)).code, 0);
});

test('resume with no control record still takes a verified status first, and then only removes the variable', async () => {
  const uninitialised = { facts: { issue: null, rev: null, commentId: null, paused: false } };
  const w = controlWorld({ change: all(noControlVar, pausedVar), plan: () => uninitialised });
  const out = await resumeFactory(w.host, w.env);
  assert.equal(out.code, 0, text(out));
  assert.match(text(out), /removed after a verified status.*no signed record to resume/);
  assert.equal(paused(w), undefined);
  assert.deepEqual(w.dispatches.map((d) => d.mode), ['status'], 'no resume record exists to write');
  // The same checks apply: an issue whose state is not trusted keeps the pause.
  const tampered = { ...stateComment(state('building'), 7), body: stateComment(state('building'), 7).body.replace('**Building**', '**Ready for review**') };
  const blocked = controlWorld({ change: all(noControlVar, pausedVar, (f) => f.repo.issues.push({ number: 7, labels: ['agent:building'], author: 'alice', thread: [tampered] })), plan: () => uninitialised });
  const refused = await resumeFactory(blocked.host, blocked.env);
  assert.equal(refused.code, 1);
  assert.match(text(refused), /#7: its state is signed "bad"/);
  assert.equal(paused(blocked), '1');
  // Without the control caller there is nothing to run: the variable alone, and a release that guards writes blocks anyway.
  const legacy = controlWorld({ change: all(noControlVar, pausedVar, noCaller) });
  const bare = await resumeFactory(legacy.host, legacy.env);
  assert.equal(bare.code, 0);
  assert.match(text(bare), /control caller is not installed.*`upgrade`/);
  assert.equal(paused(legacy), undefined);
  assert.deepEqual(legacy.dispatches, []);
});

test('after a resume, a record that moved since the report is reported, not hidden: its id, its rev and its paused flag', async () => {
  const id = controlWorld({ change: pausedVar, plan: (d) => (d.mode === 'resume' ? { facts: { commentId: 1 } } : {}) });
  assert.match(text(await resumeFactory(id.host, id.env)), /changed since the report: the newest control comment is 2, rev 2, not paused \(unverified here\); the report confirmed comment 1, rev 2/);
  // The same comment id, but a different rev or paused flag than the workflow confirmed.
  const rev = controlWorld({ change: pausedVar, plan: (d) => (d.mode === 'resume' ? { facts: { rev: 9 } } : {}) });
  assert.match(text(await resumeFactory(rev.host, rev.env)), /changed since the report.*rev 2.*the report confirmed comment 2, rev 9/);
  const flag = controlWorld({ change: pausedVar });
  const first = await resumeFactory(flag.host, flag.env);
  assert.doesNotMatch(text(first), /changed since/, 'a record as confirmed is not drift');
  // A drift that cannot be read does not hide a resume that succeeded.
  const broken = controlWorld({ change: pausedVar });
  broken.fail.push(/POST \/graphql/, /GET \/repos\/o\/app\/actions\/variables\/FACTORY_PAUSED/);
  const out = await resumeFactory(broken.host, broken.env);
  assert.equal(out.code, 0, text(out));
  assert.match(text(out), /^resumed: /m);
  assert.match(text(out), /could not re-read the control issue/);
  assert.equal(paused(broken), undefined);
});

test('a report that has gone stale by the time the variable would be deleted keeps the pause', async () => {
  // The resume request queues for ten minutes: the status report it relied on is by now too old.
  const w = controlWorld({
    change: pausedVar,
    plan: (d) => {
      if (d.mode === 'resume') w.clock.t += 10 * 60_000;
      return {};
    },
  });
  const out = await resumeFactory(w.host, w.env);
  assert.equal(out.code, 1);
  assert.match(text(out), /the status report is older than 5 minutes; FACTORY_PAUSED stays set/);
  assert.equal(paused(w), '1');
  assert.ok(!w.events.includes('delete FACTORY_PAUSED'));
  // Also on the path without a record.
  const bare = controlWorld({
    change: all(noControlVar, pausedVar),
    plan: () => {
      bare.clock.t += 0;
      return { facts: { issue: null, rev: null, commentId: null, paused: false }, run: { updated_at: new Date(bare.clock.t + 50_000).toISOString() } };
    },
  });
  assert.equal((await resumeFactory(bare.host, bare.env)).code, 0, 'a completion time a few seconds ahead is clock slack, not staleness');
  const future = controlWorld({ plan: () => ({ run: { updated_at: '2026-12-02T12:30:00.000Z' } }) });
  assert.equal((await rejection(fetchControlReport(future.host, future.env.nonce(), 'status', future.env))).kind, 'stale', 'a completion time that has not come is refused');
});

// ---- status ---------------------------------------------------------------------------------------------------------

test('status shows what the verified report says, never an unsigned issue\'s state', async () => {
  const tampered = { ...stateComment(state('building', { pr: 51 }), 8), body: stateComment(state('building'), 8).body.replace('**Building**', '**Ready for review**') };
  const w = controlWorld({
    change: (f) =>
      f.repo.issues.push(
        { number: 7, labels: ['agent:building'], author: 'alice', thread: [stateComment(state('building', { pr: 51 }), 7)] },
        { number: 8, labels: ['agent:building'], author: 'alice', thread: [tampered] },
      ),
  });
  const out = await statusFactory(w.host, {}, w.env);
  assert.equal(out.code, 0);
  assert.match(text(out), /^#7 {2}building \(attempt mhs1abc\)/m);
  assert.match(text(out), /^#8 {2}state not trusted \(signature bad\)/m);
  assert.doesNotMatch(text(out), /#8.*ready/);
  assert.match(text(out), /control: record rev 1 on #3, not paused \(verified by the control workflow: https:\/\/github\.com\/o\/app\/actions\/runs\/5000\)/);
  assert.match(text(out), /now: running \(FACTORY_PAUSED is not set\)/);
});

test('status explains each issue with the same projection as the issue comment, judged against the live PR head', async () => {
  const head = 'head-of-factory/issue-7';
  const onBranch = (n: number) => (f: ControlWorld['f']) => f.repo.branches.set(`factory/issue-${n}`, new Map());
  const issue = (n: number, label: string, s: ReturnType<typeof state>) => (f: ControlWorld['f']) => f.repo.issues.push({ number: n, labels: [label], author: 'alice', thread: [stateComment(s, n)] });
  const w = controlWorld({
    change: all(
      onBranch(7),
      onBranch(8),
      onBranch(9),
      issue(7, 'agent:ready', state('ready', { pr: 51, verifiedSha: head })),
      issue(8, 'agent:ready', state('ready', { pr: 52, verifiedSha: 'an-older-commit' })),
      issue(9, 'agent:blocked', state('blocked', { blockedFrom: 'building', blockedFor: 'cancelled' })),
    ),
  });
  const out = text(await statusFactory(w.host, {}, w.env));
  const part = (n: number) => out.slice(out.indexOf(`#${n}  `), out.indexOf(`#${n + 1}  `) > 0 ? out.indexOf(`#${n + 1}  `) : undefined);
  assert.match(part(7), /Factory checks passed \(since/);
  assert.match(part(7), /merge requirements.*not assessed/);
  assert.match(part(7), /pull request https:\/\/github\.com\/o\/app\/pull\/51/);
  // Another head: the claim is gone, the old commit is named.
  assert.doesNotMatch(part(8), /checks passed/i);
  assert.match(part(8), /verification ran on commit `anolder`; the head is now `headoff`/i);
  // A cancelled issue needs its own /retry, even though the factory resumed.
  assert.match(part(9), /own `\/retry`/);
  assert.match(part(9), /`queue` role holders/);
  const json = JSON.parse(text(await statusFactory(w.host, { json: true }, w.env)));
  assert.equal(json.status['7'].title, 'Factory checks passed');
  assert.equal(json.status['8'].title, 'Ready for review');
  assert.equal(json.status['9'].actorRole, 'queue');
});

test('an untrusted state gets no projection, in the text or in the json', async () => {
  const tampered = { ...stateComment(state('ready', { pr: 51, verifiedSha: 'x' }), 8), body: stateComment(state('ready', { pr: 51, verifiedSha: 'x' }), 8).body.replace('**Factory checks passed**', '**Done**') };
  const w = controlWorld({ change: (f) => f.repo.issues.push({ number: 8, labels: ['agent:ready'], author: 'alice', thread: [tampered] }) });
  const out = text(await statusFactory(w.host, {}, w.env));
  assert.match(out, /#8 {2}state not trusted \(signature bad\)/);
  assert.doesNotMatch(out, /checks passed|Done/i);
  assert.deepEqual(JSON.parse(text(await statusFactory(w.host, { json: true }, w.env))).status, {});
});

test('status --issue filters, --json is the validated report plus the live variable, and a paused variable shows', async () => {
  const w = controlWorld({
    change: (f) => {
      f.repo.variables.set('FACTORY_PAUSED', '1');
      f.repo.issues.push({ number: 7, labels: ['agent:building'], author: 'alice', thread: [stateComment(state('building'), 7)] }, { number: 9, labels: ['agent:planning'], author: 'alice', thread: [stateComment(state('planning'), 9)] });
    },
  });
  const one = await statusFactory(w.host, { issue: 7 }, w.env);
  assert.match(text(one), /#7/);
  assert.doesNotMatch(text(one), /#9/);
  assert.match(text(one), /now: PAUSED \(FACTORY_PAUSED is "1"\)/);
  assert.match(text(await statusFactory(w.host, { issue: 11 }, w.env)), /#11 is not in flight/);
  const json = JSON.parse(text(await statusFactory(w.host, { json: true, issue: 9 }, w.env)));
  assert.deepEqual(json.report.issues.map((i: { number: number }) => i.number), [9]);
  assert.equal(json.variable.FACTORY_PAUSED, '1');
  assert.equal(json.report.version, 1);
  assert.equal(json.run.id >= 5000, true);
});

test('status refuses to show anything when the run cannot be verified, but still reads the variable', async () => {
  const w = controlWorld({ plan: () => ({ report: (r) => ({ ...r, nonce: 'aa'.repeat(16) }) }), change: pausedVar });
  const out = await statusFactory(w.host, {}, w.env);
  assert.equal(out.code, 1);
  assert.match(text(out), /status unavailable.*nonce.*nothing from an unverified source is shown/s);
  assert.match(text(out), /FACTORY_PAUSED is "1"/);
  assert.doesNotMatch(text(out), /#\d/);
});

// ---- control init, and its wiring into init and upgrade -----------------------------------------------------------

test('control init runs the workflow, checks the issue is the factory\'s own, and only then sets the variable', async () => {
  const w = controlWorld({ change: noControlVar });
  const lines = await controlInit(w.host, w.env);
  assert.match(lines.join('\n'), /created control issue #4.*set FACTORY_CONTROL_ISSUE=4/);
  assert.equal(w.f.repo.variables.get('FACTORY_CONTROL_ISSUE'), '4');
  assert.deepEqual(w.events, ['dispatch init', 'create FACTORY_CONTROL_ISSUE']);
});

test('control init takes the issue an earlier init created (reported unchanged, rev 1, unpaused) and sets the variable to it', async () => {
  const w = controlWorld({ change: noControlVar, plan: () => ({ facts: { result: 'unchanged', issue: 3 } }) });
  const lines = await controlInit(w.host, w.env);
  assert.match(lines.join('\n'), /found the earlier init's control issue #3.*set FACTORY_CONTROL_ISSUE=3/);
  assert.equal(w.f.repo.variables.get('FACTORY_CONTROL_ISSUE'), '3');
  // Anything but an unpaused first record is still refused, whatever the result says.
  const paused = controlWorld({ change: noControlVar, plan: () => ({ facts: { result: 'unchanged', issue: 3, paused: true } }) });
  await assert.rejects(controlInit(paused.host, paused.env), /did not report a new, unpaused first record/);
  assert.equal(paused.f.repo.variables.has('FACTORY_CONTROL_ISSUE'), false);
});

test('control init refuses when it is already initialised, not installed yet, unsigned, or the issue is not the factory\'s', async () => {
  const set = controlWorld();
  await assert.rejects(controlInit(set.host, set.env), /already "3"/);
  const uninstalled = controlWorld({ change: all(noControlVar, noCaller) });
  await assert.rejects(controlInit(uninstalled.host, uninstalled.env), /merge the install or upgrade PR first/);
  const noKey = controlWorld({ change: all(noControlVar, (f) => f.repo.secrets.delete('FACTORY_SIGNING_KEY')) });
  await assert.rejects(controlInit(noKey.host, noKey.env), /FACTORY_SIGNING_KEY secret is missing/);
  const foreign = controlWorld({ change: noControlVar, plan: () => ({ facts: { issue: 3 } }) });
  // Issue 3's author is changed to a person after the workflow reports it.
  const issue = foreign.f.repo.issues.find((i) => i.number === 3);
  if (issue) issue.author = 'mallory';
  await assert.rejects(controlInit(foreign.host, foreign.env), /not an issue created by github-actions\[bot\]/);
  assert.equal(foreign.f.repo.variables.has('FACTORY_CONTROL_ISSUE'), false);
  const badReport = controlWorld({ change: noControlVar, plan: () => ({ facts: { rev: 2 } }) });
  await assert.rejects(controlInit(badReport.host, badReport.env), /did not report a new, unpaused first record/);
});

test('control init creates the variable with POST only: losing the race to another init closes its own orphan issue', async () => {
  // The plan runs at dispatch time, after w is assigned.
  let w: ControlWorld;
  w = controlWorld({
    change: noControlVar,
    plan: () => {
      w.f.repo.variables.set('FACTORY_CONTROL_ISSUE', '9');
      return {};
    },
  });
  await assert.rejects(controlInit(w.host, w.env), /set by another init while this one ran; the control issue #4 it created is not used.*closed the unused control issue #4/);
  assert.equal(w.f.repo.variables.get('FACTORY_CONTROL_ISSUE'), '9', 'the other init\'s variable is untouched');
  assert.deepEqual(w.closed, [4]);
  assert.ok(!w.events.some((e) => e === 'set FACTORY_CONTROL_ISSUE'), 'never an overwrite');
});

test('control init closes its issue when the variable cannot be set after the run, but never the issue the variable names', async () => {
  const crash = controlWorld({ change: noControlVar });
  crash.fail.push(/POST \/repos\/o\/app\/actions\/variables$/);
  await assert.rejects(controlInit(crash.host, crash.env), /failed with 500; closed the unused control issue #4/);
  assert.deepEqual(crash.closed, [4]);
  assert.equal(crash.f.repo.variables.has('FACTORY_CONTROL_ISSUE'), false);
  // A 5xx that did set the variable (the answer was lost): the issue it names stays open.
  const lost = controlWorld({ change: noControlVar });
  lost.fail.push(/POST \/repos\/o\/app\/actions\/variables$/);
  const post = lost.host.gh.call;
  lost.host.gh.call = async (m, p, b) => {
    if (m === 'POST' && /actions\/variables$/.test(p)) lost.f.repo.variables.set('FACTORY_CONTROL_ISSUE', '4');
    return post(m, p, b);
  };
  await assert.rejects(controlInit(lost.host, lost.env), /does name #4, so it was left open/);
  assert.deepEqual(lost.closed, []);
  // An issue that is not the factory's is not ours to close.
  const foreign = controlWorld({ change: noControlVar });
  const issue = (n: number) => foreign.f.repo.issues.find((i) => i.number === n);
  const call = foreign.host.gh.call;
  foreign.host.gh.call = async (m, p, b) => {
    const r = await call(m, p, b);
    const created = issue(4);
    if (created) created.author = 'mallory';
    return r;
  };
  await assert.rejects(controlInit(foreign.host, foreign.env), /not an issue created by/);
  assert.deepEqual(foreign.closed, []);
});

test('init creates the control record once the callers are merged, and says what to do before', async () => {
  const merged = controlWorld({ change: noControlVar });
  const opts = { factoryRef: PIN, sweep: '*/30 * * * *', queue: ['alice'], node: null, python: null, install: null, test: 'npm test', lint: null, typecheck: null };
  const r = await init(merged.host, { ...opts, control: merged.env });
  assert.match(r.done.join('\n'), /created control issue #4/);
  assert.equal(merged.f.repo.variables.get('FACTORY_CONTROL_ISSUE'), '4');
  // Not merged yet: no dispatch, and a next step.
  const early = controlWorld({ change: all(noControlVar, noCaller) });
  const r2 = await init(early.host, { ...opts, control: early.env });
  assert.deepEqual(early.dispatches, []);
  assert.match(r2.next.join('\n'), /run init again to create the control record/);
  // A failing control init does not undo or fail the install: it becomes a next step.
  const failing = controlWorld({ change: noControlVar, plan: () => ({ conclusion: 'failure' }) });
  const r3 = await init(failing.host, { ...opts, control: failing.env });
  assert.match(r3.next.join('\n'), /control init did not finish.*run init again/s);
  assert.equal(failing.f.repo.variables.has('FACTORY_CONTROL_ISSUE'), false);
});

test('upgrade reminds an uninitialised repo to create the control record after the merge', async () => {
  const w = controlWorld({ change: noControlVar });
  const r = await upgrade(w.host, NEXT, { env: w.env });
  assert.match(r.message, /run init again to create the control record/);
  const set = controlWorld();
  assert.doesNotMatch((await upgrade(set.host, NEXT, { env: set.env })).message, /control record/);
});

void HEAD;
