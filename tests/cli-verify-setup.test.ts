import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { ControlRunError } from '../cli/control.ts';
import { doctor, hasErrors } from '../cli/doctor.ts';
import { main } from '../cli/factory.ts';
import type { Io } from '../cli/verify-setup.ts';
import { assessReadiness, currentSetup, readinessLines, verifySetup } from '../cli/verify-setup.ts';
import { FAILURE_STEPS as S } from '../router/config.ts';
import { SETUP_STEPS } from '../router/setup-verification.ts';
import { PIN } from './cli-fixtures.ts';
import { type Plan, type RunApi, type Seed, type SetupWorld, setupWorld } from './setup-world.ts';

const MIN = 60_000;
const CREDENTIAL = 'CLAUDE_CODE_OAUTH_TOKEN';
const CHANGED = '2026-12-01T08:00:00Z';

// A repository whose credential last changed two days ago, as the CLI's own credential would see it.
function world(plan: SetupWorld['plan'] = () => ({}), change?: (f: SetupWorld['f']) => void): SetupWorld {
  return setupWorld({
    plan,
    change: (f) => {
      f.repo.secretUpdated = new Map([[CREDENTIAL, CHANGED]]);
      change?.(f);
    },
  });
}
const ago = (w: SetupWorld, ms: number) => new Date(w.clock.t - ms).toISOString();
const seed = (w: SetupWorld, minutesAgo: number, over: Partial<Seed> = {}) => w.seed({ startedAt: ago(w, minutesAgo * MIN), ...over });
const dispatchOnly = (w: SetupWorld) => verifySetup(w.host, { allowModelUsage: true, wait: true }, w.env);
const assess = (w: SetupWorld, o: Parameters<typeof assessReadiness>[2] = {}) => assessReadiness(w.host, w.env, o);
const failing = (step: string) => [{ name: 'setup / environment', conclusion: 'failure', status: 'completed', steps: [{ name: step, conclusion: 'failure' }] }];

// ---- verifySetup: the run that was just dispatched ---------------------------------------------------------------------

test('verify-setup dispatches the setup workflow on the default branch with the nonce and the opt-in, and returns the verified report', async () => {
  const w = world();
  const r = await dispatchOnly(w);
  assert.equal(w.dispatches.length, 1);
  const d = w.dispatches[0];
  assert.match(d?.nonce ?? '', /^[0-9a-f]{32}$/);
  assert.equal(d?.allow, 'true');
  assert.equal(r.runUrl, `https://github.com/o/app/actions/runs/${d?.runId}`);
  assert.ok(r.report);
  assert.equal(r.report.nonce, d?.nonce);
  assert.equal(r.report.runId, d?.runId);
  assert.equal(r.report.models, 'passed');
  assert.deepEqual(r.report.failures, []);
  assert.equal(r.pending, false);
});

test('without the opt-in the dispatch says so and the report is environment-only', async () => {
  const w = world();
  const r = await verifySetup(w.host, { allowModelUsage: false, wait: true }, w.env);
  assert.equal(w.dispatches[0]?.allow, 'false');
  assert.equal(r.report?.models, 'skipped');
});

test('--no-wait finds the run, returns its link and does not read a result', async () => {
  const w = world(() => ({ polls: 50 }));
  const r = await verifySetup(w.host, { allowModelUsage: false, wait: false }, w.env);
  assert.match(r.runUrl, /actions\/runs\/\d+$/);
  assert.equal(r.report, null);
  assert.equal(r.pending, true);
  assert.equal(w.sleeps, 0, 'it did not wait for the run to finish');
});

test('a paused factory refuses before anything is dispatched, and says how to continue', async () => {
  const w = world(() => ({}), (f) => f.repo.variables.set('FACTORY_PAUSED', '1'));
  await assert.rejects(dispatchOnly(w), (err: unknown) => err instanceof ControlRunError && err.kind === 'refused' && /paused/.test(err.message));
  assert.equal(w.dispatches.length, 0);
});

test('a setup workflow that is not installed cannot be dispatched, and says to upgrade', async () => {
  const w = world(() => ({}), (f) => f.repo.branches.get('main')?.delete('.github/workflows/factory-setup.yml'));
  await assert.rejects(dispatchOnly(w), (err: unknown) => err instanceof ControlRunError && err.kind === 'dispatch' && /upgrade/.test(err.message));
});

test('a run that is not the one dispatched is rejected by its own metadata', async () => {
  const bad: [string, RunApi, RegExp][] = [
    ['another workflow', { path: '.github/workflows/factory-control.yml' }, /not a run of \.github\/workflows\/factory-setup\.yml/],
    ['another event', { event: 'push' }, /workflow_dispatch/],
    ['another branch', { head_branch: 'feature' }, /not the default branch main/],
    ['another repository', { head_repository: { full_name: 'x/y' } }, /not o\/app/],
    ['another dispatcher', { actor: { login: 'mallory' } }, /actor is "mallory", not alice/],
    ['another person reran it', { triggering_actor: { login: 'mallory' } }, /triggering actor is "mallory", not alice/],
    ['a rerun', { run_attempt: 2 }, /run attempt is 2, not 1/],
    ['an old run', { created_at: '2026-12-03T10:00:00Z' }, /created before this request/],
  ];
  for (const [what, run, why] of bad) {
    const w = world(() => ({ run }));
    await assert.rejects(dispatchOnly(w), (err: unknown) => err instanceof ControlRunError && err.kind === 'invalid' && why.test(err.message), what);
  }
});

test('two runs with the nonce, or none, or one that never finishes, are not trusted', async () => {
  await assert.rejects(dispatchOnly(world(() => ({ duplicate: true }))), (e: unknown) => e instanceof ControlRunError && e.kind === 'ambiguous');
  await assert.rejects(dispatchOnly(world(() => ({ appearsNever: true }))), (e: unknown) => e instanceof ControlRunError && e.kind === 'not-found');
  await assert.rejects(dispatchOnly(world(() => ({ polls: 1000 }))), (e: unknown) => e instanceof ControlRunError && e.kind === 'timeout');
});

test('a setup run may take longer than a control request: it is waited for up to the setup limit', async () => {
  // 15 polls at a second each: past finishMs (10s), inside setupFinishMs (20s).
  const w = world(() => ({ polls: 15 }));
  const r = await dispatchOnly(w);
  assert.ok(r.report);
});

test('a report the run does not vouch for is rejected: its nonce, run, attempt and repository must be the run\'s', async () => {
  const forged: [string, (r: Record<string, unknown>) => Record<string, unknown>, RegExp][] = [
    ['nonce', (r) => ({ ...r, nonce: 'ee'.repeat(16) }), /nonce/],
    ['run', (r) => ({ ...r, runId: 1 }), /another run/],
    ['attempt', (r) => ({ ...r, runAttempt: 2 }), /attempt/],
    ['repository', (r) => ({ ...r, binding: { ...(r.binding as object), repo: 'x/y' } }), /another repository/],
  ];
  for (const [what, edit, why] of forged) {
    const w = world(() => ({ report: (r) => edit(r as unknown as Record<string, unknown>) }));
    await assert.rejects(dispatchOnly(w), (err: unknown) => err instanceof ControlRunError && err.kind === 'invalid' && why.test(err.message), what);
  }
});

test('a damaged, oversized, expired or misnamed artifact is not evidence', async () => {
  const cases: [string, Plan][] = [
    ['not JSON', { zip: () => new Uint8Array(0) }],
    ['an unknown field', { report: (r) => ({ ...r, trusted: true }) }],
    ['a version this reader does not know', { report: (r) => ({ ...r, version: 2 }) }],
    ['expired', { artifacts: (id, run) => [{ id, name: 'factory-setup-report-1', expired: true, size_in_bytes: 100, workflow_run: { id: run } }] }],
    ['another run\'s', { artifacts: (id) => [{ id, name: 'factory-setup-report-1', expired: false, size_in_bytes: 100, workflow_run: { id: 1 } }] }],
    ['another attempt\'s name', { artifacts: (id, run) => [{ id, name: 'factory-setup-report-2', expired: false, size_in_bytes: 100, workflow_run: { id: run } }] }],
    ['too large', { artifacts: (id, run) => [{ id, name: 'factory-setup-report-1', expired: false, size_in_bytes: 70_000, workflow_run: { id: run } }] }],
    ['twice', { artifacts: (id, run) => [1, 2].map((n) => ({ id: id + n - 1, name: 'factory-setup-report-1', expired: false, size_in_bytes: 100, workflow_run: { id: run } })) }],
  ];
  for (const [what, plan] of cases) {
    // The CLI hears about the damage; it does not trust or crash on it.
    const w = world(() => plan);
    await assert.rejects(dispatchOnly(w), (err: unknown) => err instanceof ControlRunError && err.kind === 'invalid', what);
  }
});

test('a run\'s conclusion must agree with its report: green with a failure, or red with none, is not believed', async () => {
  const failed = (r: unknown) => ({ ...(r as object), failures: [{ ...(r as { failures: object[] }).failures[0] }] });
  void failed;
  const green = world(() => ({ conclusion: 'success', results: { environment: 'failure', probe: 'success' }, jobs: failing(S.test) }));
  await assert.rejects(dispatchOnly(green), (err: unknown) => err instanceof ControlRunError && err.kind === 'invalid' && /conclusion/.test(err.message));
  const red = world(() => ({ conclusion: 'failure' }));
  await assert.rejects(dispatchOnly(red), (err: unknown) => err instanceof ControlRunError && err.kind === 'invalid' && /conclusion/.test(err.message));
});

test('a red run whose report lists the failure is a result, not an error', async () => {
  const w = world(() => ({ results: { environment: 'failure', probe: 'success' }, jobs: failing(S.test) }));
  const r = await dispatchOnly(w);
  assert.equal(r.report?.environment, 'failed');
  assert.equal(r.report?.failures[0]?.code, 'tests-failed');
  assert.equal(r.evidence?.conclusion, 'failure');
});

test('a run that was refused has no report: the failed step\'s name says why', async () => {
  for (const step of [SETUP_STEPS.paused, SETUP_STEPS.refused, SETUP_STEPS.pinMismatch]) {
    const w = world(() => ({ noReport: true, failedStep: step }));
    const r = await dispatchOnly(w);
    assert.equal(r.report, null);
    assert.equal(r.evidence?.refusedAt, step);
    assert.match(r.evidence?.note ?? '', /no report/i);
  }
});

test('a cancelled run is not a report either', async () => {
  const w = world(() => ({ conclusion: 'cancelled', noReport: true, failedStep: 'x' }));
  const r = await dispatchOnly(w);
  assert.equal(r.report, null);
  assert.match(r.evidence?.note ?? '', /cancelled/);
});

// ---- the binding the CLI computes ---------------------------------------------------------------------------------------

test('the CLI computes the binding itself: the default branch head, the pinned release, the configuration\'s digest and the models', async () => {
  const w = world();
  const cur = await currentSetup(w.host);
  const canonical = '{"commands":{"test":"npm test"},"roles":{"queue":["alice"]},"version":1}';
  assert.equal(cur.binding.repo, 'o/app');
  assert.equal(cur.binding.sourceSha, w.head);
  assert.equal(cur.binding.factorySha, PIN);
  assert.equal(cur.binding.configDigest, createHash('sha256').update(canonical).digest('hex'));
  assert.match(cur.binding.environmentDigest, /^[0-9a-f]{64}$/);
  assert.deepEqual(cur.binding.models, ['claude-opus-5-5', 'claude-sonnet-5-5']);
  assert.equal(cur.binding.credentialUpdatedAt, CHANGED);
  assert.equal(cur.credentialPresent, true);
  assert.deepEqual(cur.configErrors, []);
  assert.equal(cur.installationPending, false);
  // What the workflow's prepare would bind is the same value, apart from the credential time it cannot read.
  assert.deepEqual({ ...cur.binding, credentialUpdatedAt: null }, w.binding());
});

test('an unusable configuration has an empty digest, a missing one is a pending installation', async () => {
  const bad = world(() => ({}), (f) => f.repo.branches.get('main')?.set('.github/factory.json', '{ "version": 1, "bogus": true }'));
  const a = await currentSetup(bad.host);
  assert.equal(a.binding.environmentDigest, '');
  assert.equal(a.configErrors.length, 1);
  assert.equal(a.installationPending, false);
  const missing = world(() => ({}), (f) => f.repo.branches.get('main')?.delete('.github/factory.json'));
  assert.equal((await currentSetup(missing.host)).installationPending, true);
  const noSetupCaller = world(() => ({}), (f) => f.repo.branches.get('main')?.delete('.github/workflows/factory-setup.yml'));
  const c = await currentSetup(noSetupCaller.host);
  assert.equal(c.installationPending, true);
  assert.match(c.notes.join('\n'), /factory-setup\.yml/);
});

test('callers that pin different releases leave no factory commit to bind to', async () => {
  const w = world(() => ({}), (f) => {
    const files = f.repo.branches.get('main');
    const text = files?.get('.github/workflows/factory-setup.yml') ?? '';
    files?.set('.github/workflows/factory-setup.yml', text.replaceAll(PIN, 'b'.repeat(40)));
  });
  assert.equal((await currentSetup(w.host)).binding.factorySha, '');
});

// ---- readiness from the evidence on record -------------------------------------------------------------------------------

test('a verified run makes a dry-run factory ready, and a live one active', async () => {
  const w = world();
  const r = await dispatchOnly(w);
  assert.equal((await assess(w, { evidence: r.evidence })).readiness, 'ready-dry-run');
  assert.equal((await assess(w)).readiness, 'ready-dry-run', 'the same, read back from the history');
  w.f.repo.variables.set('FACTORY_DRY_RUN', '0');
  assert.equal((await assess(w)).readiness, 'ready-active');
});

test('no setup run at all means verification is required', async () => {
  const a = await assess(world());
  assert.equal(a.readiness, 'verification-required');
  assert.equal(a.evidence, null);
});

test('a head change after the run: the old head cannot certify the new head', async () => {
  const w = world();
  await dispatchOnly(w);
  w.moveHead('d'.repeat(40));
  assert.equal((await assess(w)).readiness, 'verification-required');
});

test('a changed configuration, model set, release pin or environment each make the evidence stale', async () => {
  const edit = (change: (files: Map<string, string>) => void) => {
    const w = world();
    return dispatchOnly(w).then(async () => {
      w.moveHead(w.head, change);
      // The head did not move: only what was verified changed. (A commit changes the head; here it is the content that is judged.)
      return (await assess(w)).readiness;
    });
  };
  assert.equal(await edit((f) => f.set('.github/factory.json', '{ "version": 1, "roles": { "queue": ["alice"] }, "commands": { "test": "npm run test:ci" } }')), 'verification-required', 'a command');
  assert.equal(await edit((f) => f.set('.github/factory.json', '{ "version": 1, "roles": { "queue": ["alice", "bob"] }, "commands": { "test": "npm test" } }')), 'verification-required', 'the queue');
  assert.equal(await edit((f) => f.set('.github/factory.json', '{ "version": 1, "roles": { "queue": ["alice"] }, "commands": { "test": "npm test" }, "models": { "plan": "claude-opus-4-5" } }')), 'verification-required', 'the model set');
  assert.equal(await edit((f) => { for (const [k, v] of f) if (k.startsWith('.github/workflows/factory-')) f.set(k, v.replaceAll(PIN, 'b'.repeat(40))); }), 'verification-required', 'the pinned release');
});

test('a late successful old run after a newer failure must not win: the newest run decides, not the last to finish', async () => {
  const w = world();
  // The older run finishes last (it was queued behind others); the newer one failed.
  seed(w, 90, { completedAt: ago(w, 2 * MIN) });
  seed(w, 30, { completedAt: ago(w, 25 * MIN), results: { environment: 'failure', probe: 'success' }, jobs: failing(S.test) });
  const a = await assess(w);
  assert.equal(a.readiness, 'verification-failed');
  assert.equal(a.evidence?.report?.failures[0]?.code, 'tests-failed');
});

test('a newer success supersedes an older failure for the same binding', async () => {
  const w = world();
  seed(w, 90, { results: { environment: 'failure', probe: 'success' }, jobs: failing(S.test) });
  seed(w, 30);
  assert.equal((await assess(w)).readiness, 'ready-dry-run');
});

test('the history is read newest first whatever order GitHub lists it in, and never past the newest run', async () => {
  const w = world();
  // Listed oldest first, newest last; the newest has no usable report at all.
  seed(w, 90);
  seed(w, 30, { noReport: true, failedStep: SETUP_STEPS.pinMismatch });
  const a = await assess(w);
  assert.equal(a.readiness, 'verification-required', 'an older success does not stand in for a newer run that produced nothing');
  assert.equal(a.evidence?.refusedAt, SETUP_STEPS.pinMismatch);
});

test('a rerun of the newest run is judged by its own attempt: the report and artifact of that attempt', async () => {
  const w = world();
  seed(w, 30, { attempt: 2, id: 8001 });
  assert.equal((await assess(w)).readiness, 'ready-dry-run');
  // The run is at attempt 2 but only attempt 1's artifact exists: nothing says anything about attempt 2.
  const stale = world();
  seed(stale, 30, { attempt: 2, id: 8002, artifactName: 'factory-setup-report-1' });
  assert.equal((await assess(stale)).readiness, 'verification-required');
  // The artifact is named for attempt 2 but its report says attempt 1: it is another attempt's.
  const swapped = world();
  seed(swapped, 30, { attempt: 2, id: 8003, report: (r) => ({ ...r, runAttempt: 1 }) });
  const a = await assess(swapped);
  assert.equal(a.readiness, 'verification-required');
  assert.match(a.evidence?.note ?? '', /attempt/);
});

test('runs that are not the factory\'s own setup runs are not evidence of anything', async () => {
  const others: RunApi[] = [
    { path: '.github/workflows/factory-control.yml' },
    { event: 'schedule' },
    { head_branch: 'feature' },
    { head_repository: { full_name: 'x/y' } },
    { actor: { login: 'alice' }, triggering_actor: { login: 'mallory' } },
    { actor: { login: 'github-actions[bot]' }, triggering_actor: { login: 'github-actions[bot]' } },
    { display_title: 'something else' },
  ];
  for (const run of others) {
    const w = world();
    seed(w, 30, { run });
    const a = await assess(w);
    assert.equal(a.readiness, 'verification-required', JSON.stringify(run));
    assert.equal(a.evidence, null, 'it is not even a candidate');
  }
});

test('a run that is still going is not evidence, and does not take away what an earlier finished run showed', async () => {
  const w = world();
  seed(w, 60);
  seed(w, 1, { status: 'in_progress', conclusion: null, noReport: true });
  assert.equal((await assess(w)).readiness, 'ready-dry-run');
});

test('evidence from a day ago, a missing artifact or an expired one is no longer evidence', async () => {
  const old = world();
  seed(old, 25 * 60);
  assert.equal((await assess(old)).readiness, 'verification-required');
  const recent = world();
  seed(recent, 23 * 60);
  assert.equal((await assess(recent)).readiness, 'ready-dry-run');
  for (const over of [{ noArtifact: true }, { expired: true }] as Partial<Seed>[]) {
    const w = world();
    seed(w, 30, over);
    const a = await assess(w);
    assert.equal(a.readiness, 'verification-required', JSON.stringify(over));
    assert.ok(a.notes.concat(a.evidence?.note ?? '').join('\n').length > 0, 'it says why');
  }
});

test('a report the run does not vouch for in the history is rejected, with a note', async () => {
  const forged: Partial<Seed>[] = [
    { report: (r) => ({ ...r, nonce: 'ee'.repeat(16) }) },
    { report: (r) => ({ ...r, runId: 4 }) },
    { report: (r) => ({ ...r, binding: { ...r.binding, repo: 'x/y' } }) },
    { report: (r) => ({ ...r, extra: 1 }) },
    { conclusion: 'failure' },
  ];
  for (const over of forged) {
    const w = world();
    seed(w, 30, over);
    const a = await assess(w);
    assert.equal(a.readiness, 'verification-required', JSON.stringify(over));
    assert.equal(a.evidence?.report, null);
    assert.ok(a.evidence?.note);
  }
});

test('a credential timestamp the CLI cannot read leaves the evidence partial, and one that changed after the run began invalidates it', async () => {
  const unreadable = world(() => ({}), (f) => { f.repo.secretUpdated = new Map(); });
  seed(unreadable, 30);
  assert.equal((await assess(unreadable)).readiness, 'verification-partial');
  const changed = world(() => ({}), (f) => { f.repo.secretUpdated = new Map([[CREDENTIAL, '2026-12-03T11:50:00Z']]); });
  seed(changed, 30);
  assert.equal((await assess(changed)).readiness, 'verification-required');
  const before = world(() => ({}), (f) => { f.repo.secretUpdated = new Map([[CREDENTIAL, '2026-12-03T11:00:00Z']]); });
  seed(before, 30);
  assert.equal((await assess(before)).readiness, 'ready-dry-run');
});

test('an environment-only success and an unauthorized probe are partial', async () => {
  const only = world();
  seed(only, 30, { usage: 'not-requested' });
  const a = await assess(only);
  assert.equal(a.readiness, 'verification-partial');
  assert.match(readinessLines(a).join('\n'), /Model access was not verified/);
  const unauthorized = world();
  seed(unauthorized, 30, { usage: 'unauthorized' });
  assert.equal((await assess(unauthorized)).readiness, 'verification-partial');
});

test('failed axes are failures, and the lines name the failed step and what to do', async () => {
  const w = world();
  seed(w, 30, { results: { environment: 'failure', probe: 'success' }, jobs: failing(S.test) });
  const a = await assess(w);
  assert.equal(a.readiness, 'verification-failed');
  const text = readinessLines(a).join('\n');
  assert.match(text, /verification-failed/);
  assert.match(text, /Test/);
  assert.match(text, /tests-failed/);
});

test('a pause, a pending installation, a bad configuration or a missing credential come before any evidence', async () => {
  const paused = world(() => ({}), (f) => f.repo.variables.set('FACTORY_PAUSED', '1'));
  seed(paused, 30);
  assert.equal((await assess(paused)).readiness, 'paused');
  const signed = world();
  seed(signed, 30);
  assert.equal((await assess(signed, { paused: true })).readiness, 'paused');
  const credential = world(() => ({}), (f) => f.repo.secrets.delete(CREDENTIAL));
  seed(credential, 30);
  assert.equal((await assess(credential)).readiness, 'credentials-missing');
  const bad = world(() => ({}), (f) => f.repo.branches.get('main')?.set('.github/factory.json', 'not json'));
  assert.equal((await assess(bad)).readiness, 'configuration-invalid');
  const pending = world(() => ({}), (f) => f.repo.branches.get('main')?.delete('.github/factory.json'));
  assert.equal((await assess(pending)).readiness, 'installation-pending');
});

test('an unreadable history is no evidence, said plainly, and not a crash', async () => {
  const w = world();
  await dispatchOnly(w);
  w.fail.push(/GET .*factory-setup\.yml\/runs/);
  const a = await assess(w);
  assert.equal(a.readiness, 'verification-required');
  assert.match(a.notes.join('\n'), /could not read/);
});

test('upgrade ordering: a paused live factory is told to be put in dry run before it resumes', async () => {
  const w = world(() => ({}), (f) => {
    f.repo.variables.set('FACTORY_PAUSED', '1');
    f.repo.variables.set('FACTORY_DRY_RUN', '0');
  });
  const text = readinessLines(await assess(w)).join('\n');
  assert.match(text, /paused/);
  assert.match(text, /FACTORY_DRY_RUN --body 1/);
  assert.ok(text.indexOf('FACTORY_DRY_RUN --body 1') < text.indexOf('resume'));
  assert.doesNotMatch(text, /FACTORY_DRY_RUN --body 0/);
});

// ---- nothing is enabled, nothing is written -----------------------------------------------------------------------------

test('a successful verification writes no variable and goes nowhere near live mode', async () => {
  const w = world();
  const before = [...w.f.repo.variables];
  const r = await dispatchOnly(w);
  const a = await assess(w, { evidence: r.evidence });
  assert.equal(a.readiness, 'ready-dry-run');
  const text = readinessLines(a).join('\n');
  // The only mention of activation is a command for the person to run.
  assert.match(text, /gh variable set FACTORY_DRY_RUN --body 0 --repo o\/app/);
  const variableWrites = w.f.writes.filter((x) => /actions\/variables/.test(x));
  assert.deepEqual(variableWrites, []);
  assert.deepEqual([...w.f.repo.variables], before);
  assert.equal(w.f.repo.variables.get('FACTORY_DRY_RUN'), '1');
  assert.deepEqual(w.f.writes, [], 'nothing at all was written through the repository API: the dispatch is the only mutation');
});

test('established live work is unaffected by stale onboarding evidence: doctor finds no error, readiness only informs', async () => {
  const w = world(() => ({}), (f) => f.repo.variables.set('FACTORY_DRY_RUN', '0'));
  seed(w, 30 * 60, { results: { environment: 'failure', probe: 'success' }, jobs: failing(S.test) });
  const findings = await doctor(w.host, { now: w.env.now });
  assert.equal(hasErrors(findings), false);
  const line = findings.filter((x) => x.check === 'readiness').map((x) => `${x.level} ${x.message}`).join('\n');
  assert.match(line, /^info/);
  assert.match(line, /verification-required/);
});

// ---- the command ------------------------------------------------------------------------------------------------------------

const REPO = ['--repo', 'o/app', '--factory', 'o/agent-factory'];
type Run = { code: number; out: string[]; dispatchesWhenSaid: Map<string, number> };
async function cli(w: SetupWorld, args: string[], io?: Io): Promise<Run> {
  const out: string[] = [];
  const dispatchesWhenSaid = new Map<string, number>();
  const code = await main(['verify-setup', ...args, ...REPO], () => w.host, (l) => { out.push(l); dispatchesWhenSaid.set(l, w.dispatches.length); }, w.env, io);
  return { code, out, dispatchesWhenSaid };
}
const said = (r: Run) => r.out.join('\n');

test('the CLI discloses that the model probe uses subscription usage before it dispatches anything', async () => {
  const w = world();
  const r = await cli(w, ['--allow-model-usage']);
  const disclosure = r.out.find((l) => /subscription's usage/.test(l));
  assert.ok(disclosure, said(r));
  assert.equal(r.dispatchesWhenSaid.get(disclosure), 0, 'said before the dispatch');
  assert.match(disclosure, /claude-opus-5-5, claude-sonnet-5-5/);
  assert.equal(w.dispatches[0]?.allow, 'true');
  assert.equal(r.code, 0, said(r));
  assert.match(said(r), /readiness: ready-dry-run/);
});

test('automation without --allow-model-usage verifies the environment only and says that is partial', async () => {
  const w = world();
  const r = await cli(w, [], { interactive: false, confirm: async () => assert.fail('nobody can be asked') });
  assert.equal(w.dispatches[0]?.allow, 'false');
  assert.match(said(r), /not requested.*--allow-model-usage/);
  assert.match(said(r), /readiness: verification-partial/);
  assert.equal(r.code, 1, 'a partly verified setup is not a success');
  // main() without a terminal at all is the same.
  const bare = world();
  await cli(bare, []);
  assert.equal(bare.dispatches[0]?.allow, 'false');
});

test('at a terminal the person is asked, and the answer decides whether usage is spent', async () => {
  for (const [answer, allow] of [[true, 'true'], [false, 'false']] as const) {
    const w = world();
    const asked: string[] = [];
    await cli(w, [], { interactive: true, confirm: async (q) => { asked.push(q); return answer; } });
    assert.equal(asked.length, 1);
    assert.equal(w.dispatches[0]?.allow, allow);
  }
});

test('--no-wait prints the run link and exits 0 without waiting for or reading a result', async () => {
  const w = world(() => ({ polls: 50 }));
  const r = await cli(w, ['--allow-model-usage', '--no-wait']);
  assert.equal(r.code, 0);
  assert.match(said(r), /run: https:\/\/github\.com\/o\/app\/actions\/runs\/\d+/);
  assert.match(said(r), /not waited for/);
  assert.doesNotMatch(said(r), /readiness:/);
  assert.equal(w.sleeps, 0);
});

test('a failed verification exits 1 and names the failed step; a refusal says why there is no report', async () => {
  const failed = world(() => ({ results: { environment: 'failure', probe: 'success' }, jobs: failing(S.test) }));
  const f = await cli(failed, ['--allow-model-usage']);
  assert.equal(f.code, 1);
  assert.match(said(f), /readiness: verification-failed/);
  assert.match(said(f), /failed: Test \[tests-failed\]/);
  const refused = world(() => ({ noReport: true, failedStep: SETUP_STEPS.pinMismatch }));
  const r = await cli(refused, ['--allow-model-usage']);
  assert.equal(r.code, 1);
  assert.match(said(r), /no report: .*upgrade/);
  const paused = world(() => ({}), (g) => g.repo.variables.set('FACTORY_PAUSED', '1'));
  const p = await cli(paused, ['--allow-model-usage']);
  assert.equal(p.code, 1);
  assert.match(said(p), /not verified: .*paused/);
  assert.equal(paused.dispatches.length, 0);
});

test('the command writes no variable and leaves live mode where it was, whatever the result', async () => {
  for (const live of ['1', '0']) {
    const w = world(() => ({}), (g) => g.repo.variables.set('FACTORY_DRY_RUN', live));
    await cli(w, ['--allow-model-usage']);
    assert.equal(w.f.repo.variables.get('FACTORY_DRY_RUN'), live);
    assert.deepEqual(w.f.writes.filter((x) => /variables/.test(x)), []);
  }
});

test('status shows the readiness the evidence supports, in text and in json', async () => {
  const { controlWorld } = await import('./control-world.ts');
  const c = controlWorld();
  const out: string[] = [];
  assert.equal(await main(['status', ...REPO], () => c.host, (l) => out.push(l), c.env), 0);
  assert.match(out.join('\n'), /readiness: verification-required/);
  const json: string[] = [];
  await main(['status', '--json', ...REPO], () => c.host, (l) => json.push(l), c.env);
  assert.equal(JSON.parse(json.join('\n')).readiness.state, 'verification-required');
});

test('a configured queue user who can write but not administer can still verify: what they cannot read is unknown, said so, and caps the evidence at partial', async () => {
  const w = world(() => ({}), (f) => {
    f.repo.admin = false;
  });
  const r = await cli(w, ['--allow-model-usage']);
  assert.equal(w.dispatches[0]?.allow, 'true', 'it dispatched');
  assert.match(said(r), /readiness: verification-partial/);
  assert.match(said(r), /secrets cannot be read.*administration access/);
  assert.match(said(r), /variables cannot be read/);
  assert.equal(r.code, 1);
  assert.doesNotMatch(said(r), /--body 0/);
});

test('readiness is said once by init and by the wizard, from one clock', async () => {
  const count = (text: string) => (text.match(/^\s*readiness: /gm) ?? []).length;
  // The doctor command shows it; the installation's own final check does not add a second copy.
  const w = world();
  w.seed({ startedAt: new Date(w.clock.t - 30 * 60_000).toISOString() });
  const { runWizard } = await import('../cli/wizard.ts');
  const lines: string[] = [];
  const ui = { line: (l: string) => { lines.push(l); }, stage: (_n: number, l: string) => { lines.push(l); }, ask: async (_l: string, v = '') => v, confirm: async () => true, work: async <T>(_l: string, a: () => Promise<T>) => a() };
  const code = await runWizard({ repo: 'o/app', login: 'alice', factoryRepo: 'o/agent-factory', factoryRef: PIN, defaults: { node: '', python: '', install: '', test: 'npm test', lint: '', typecheck: '' }, credentials: async () => false, control: w.env }, ui, () => w.host);
  assert.equal(code, 0, lines.join('\n'));
  assert.equal(count(lines.join('\n')), 1, lines.join('\n'));
  assert.match(lines.join('\n'), /readiness: ready-dry-run/);
  assert.doesNotMatch(lines.join('\n'), /verification-required/);
  const doctorOut: string[] = [];
  await main(['doctor', ...REPO], () => w.host, (l) => doctorOut.push(l), w.env);
  assert.equal((doctorOut.join('\n').match(/readiness: readiness: /g) ?? []).length, 1, 'doctor says it once as well');
});
