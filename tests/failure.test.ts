import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CREDENTIAL_STEP, LIMIT_STEP, type RunWorkflow, FAILURE_STEPS as S, STOPPED_STEP } from '../router/config.ts';
import { ContractError } from '../router/contract.ts';
import { ControlBlocked } from '../router/control.ts';
import { classifyFailure, conclusionOf, diagnose, FAILURE_CATEGORIES, parseFailure, parseLatestResult, RECOVERY_ACTIONS, RECOVERY_TEXT, type RunIdentity, routeOf } from '../router/failure.ts';
import type { Job, Step } from '../router/github.ts';
import { assertCurrent, PrepareRefused, refuse } from '../router/prepare.ts';
import { contractOutput, stoppedOutput } from '../router/publish.ts';

const ID: RunIdentity = { attempt: 'a1', runId: 9, runAttempt: 1, sourceSha: 'b'.repeat(40) };
const step = (name: string, conclusion: string | null): Step => ({ name, conclusion });
const job = (name: string, conclusion: string | null, steps?: Step[], status = conclusion === null ? 'in_progress' : 'completed'): Job => ({ name: `stage / ${name}`, conclusion, status, ...(steps ? { steps } : {}) });
const ok = [step('Set up job', 'success'), step('Complete job', 'success')];
// A stage run: prepare, agent and publish. Each argument is that job's failing step, or true when the job passed.
type Part = Step[] | true | null | 'skipped';
function stage(prepare: Part, agent: Part, publish: Part): Job[] {
  const j = (name: string, steps: Part): Job => (steps === true ? job(name, 'success', ok) : steps === null ? job(name, null, ok) : steps === 'skipped' ? job(name, 'skipped', [], 'completed') : job(name, 'failure', steps));
  return [j('prepare', prepare), j('agent', agent), j('publish', publish)];
}
const verifyJobs = (prepare: Step[] | true, verify: Step[] | true | 'skipped'): Job[] => [
  { name: 'verify / prepare', conclusion: prepare === true ? 'success' : 'failure', status: 'completed', steps: prepare === true ? ok : prepare },
  { name: 'verify / verify', conclusion: verify === true ? 'success' : verify === 'skipped' ? 'skipped' : 'failure', status: 'completed', steps: verify === true || verify === 'skipped' ? [] : verify },
  { name: 'verify / report', conclusion: null, status: 'in_progress', steps: [] },
];
const classify = (w: RunWorkflow, jobs: Job[], reported?: 'success' | 'failure') => classifyFailure(w, jobs, ID, reported);

test('a run whose jobs all passed is not a failure, and a run with nothing to show for itself is never a success', () => {
  assert.equal(classify('build', stage(true, true, true)), null);
  assert.equal(classify('build', stage(true, true, null), 'success'), null, 'the publish job reports from inside itself');
  assert.equal(classify('verify', verifyJobs(true, true)), null);
  for (const [w, jobs] of [['build', []], ['build', stage(true, true, null)], ['verify', verifyJobs(true, 'skipped')]] as const) {
    const f = classify(w, [...jobs]);
    assert.equal(f?.code, 'no-result', w);
    assert.equal(f?.category, 'unknown');
  }
  assert.equal(classify('build', stage(true, true, null), 'failure')?.code, 'publish-failed', 'a failure reported from the publish job');
});

test('every spec category has a failure that lands in it, with a code, the failed step and an allowlisted recovery action', () => {
  const cases: [string, RunWorkflow, Job[], string, string, string][] = [
    // [what, workflow, jobs, category, code, failedStep]
    ['credential', 'build', stage(true, [step(CREDENTIAL_STEP, 'failure')], true), 'authentication', 'credential-refused', CREDENTIAL_STEP],
    ['usage limit', 'plan', stage(true, [step(CREDENTIAL_STEP, 'skipped'), step(LIMIT_STEP, 'failure')], true), 'infrastructure', 'usage-limit', LIMIT_STEP],
    ['caller interface', 'build', stage([step(S.callerInterface, 'failure')], true, true), 'environment', 'caller-interface', S.callerInterface],
    ['runtime setup', 'build', stage(true, [step(S.setupNode, 'failure')], true), 'environment', 'runtime-setup', S.setupNode],
    ['factory runtime in the agent job', 'build', stage(true, [step(S.factoryRuntime, 'failure')], true), 'environment', 'runtime-setup', S.factoryRuntime],
    ['factory runtime lookup in the agent job', 'build', stage(true, [step(S.factoryRuntime, 'success'), step(S.locateRuntime, 'failure')], true), 'environment', 'runtime-setup', S.locateRuntime],
    ['agent setup', 'build', stage(true, [step(S.setupPython, 'success'), step(S.agentSetup, 'failure')], true), 'environment', 'agent-setup', S.agentSetup],
    ['pin mismatch', 'build', stage([step(S.prepare, 'success'), step(S.pinMismatch, 'failure')], 'skipped', 'skipped'), 'environment', 'pin-mismatch', S.pinMismatch],
    ['dependency change in a stage', 'fix', stage([step(S.prepare, 'success'), step(S.dependencyChange, 'failure')], 'skipped', 'skipped'), 'environment', 'dependency-policy', S.dependencyChange],
    ['dependency change in verify', 'verify', [{ name: 'verify / prepare', conclusion: 'failure', status: 'completed', steps: [step(S.prepare, 'success'), step(S.dependencyChange, 'failure')] }, { name: 'verify / verify', conclusion: 'skipped', status: 'completed', steps: [] }], 'environment', 'dependency-policy', S.dependencyChange],
    ['stale head in a stage', 'fix', stage([step(S.prepare, 'success'), step(S.dependencyStale, 'failure')], 'skipped', 'skipped'), 'environment', 'dependency-stale', S.dependencyStale],
    ['stale head in verify', 'verify', [{ name: 'verify / prepare', conclusion: 'failure', status: 'completed', steps: [step(S.prepare, 'success'), step(S.dependencyStale, 'failure')] }, { name: 'verify / verify', conclusion: 'skipped', status: 'completed', steps: [] }], 'environment', 'dependency-stale', S.dependencyStale],
    ['sandbox', 'verify', verifyJobs(true, [step(S.sandbox, 'failure')]), 'environment', 'sandbox-install', S.sandbox],
    ['factory runtime', 'verify', verifyJobs(true, [step(S.factoryRuntime, 'failure')]), 'environment', 'runtime-setup', S.factoryRuntime],
    ['factory runtime lookup', 'verify', verifyJobs(true, [step(S.factoryRuntime, 'success'), step(S.locateRuntime, 'failure')]), 'environment', 'runtime-setup', S.locateRuntime],
    ['install', 'verify', verifyJobs(true, [step(S.sandbox, 'success'), step(S.install, 'failure')]), 'environment', 'install', S.install],
    ['typecheck', 'verify', verifyJobs(true, [step(S.install, 'success'), step(S.typecheck, 'failure')]), 'tests', 'typecheck-failed', S.typecheck],
    ['lint', 'verify', verifyJobs(true, [step(S.lint, 'failure')]), 'tests', 'lint-failed', S.lint],
    ['test', 'verify', verifyJobs(true, [step(S.test, 'failure')]), 'tests', 'tests-failed', S.test],
    ['output contract', 'build', stage(true, true, [step(S.publish, 'success'), step(S.contract, 'failure')]), 'output-contract', 'output-contract', S.contract],
    ['runner setup', 'build', stage(true, [step('Set up job', 'failure')], true), 'infrastructure', 'runner-setup', 'Set up job'],
    ['moved head', 'review', stage(true, [step(S.headCheck, 'failure')], true), 'infrastructure', 'head-moved', S.headCheck],
    ['unknown step', 'build', stage(true, [step('Some other step', 'failure')], true), 'unknown', 'step-failed', 'Some other step'],
    ['agent step', 'build', stage(true, [step(S.agent, 'failure')], true), 'unknown', 'agent-failed', S.agent],
    ['publish step', 'build', stage(true, true, [step(S.publish, 'failure')]), 'unknown', 'publish-failed', S.publish],
  ];
  const seen = new Set<string>();
  for (const [what, workflow, jobs, category, code, failedStep] of cases) {
    const f = classify(workflow, jobs);
    assert.ok(f, what);
    assert.deepEqual([f.category, f.code, f.failedStep], [category, code, failedStep], what);
    assert.equal(f.version, 1);
    assert.equal(f.stage, workflow);
    assert.deepEqual([f.attempt, f.runId, f.runAttempt, f.sourceSha], [ID.attempt, ID.runId, ID.runAttempt, ID.sourceSha], 'identity comes from the caller, not from the jobs');
    assert.equal(f.status, 'failed');
    assert.ok(RECOVERY_ACTIONS.includes(f.recoveryAction), what);
    assert.ok(f.summary.length > 0 && f.summary.length <= 200, what);
    assert.deepEqual(parseFailure(JSON.parse(JSON.stringify(f))), f, `${what} survives the state comment`);
    seen.add(f.category);
  }
  for (const c of FAILURE_CATEGORIES) assert.ok(seen.has(c), `no case for ${c}`);
});

test('only a configured check failing on the PR head is a code failure', () => {
  const tests = ['typecheck-failed', 'lint-failed', 'tests-failed'];
  for (const name of [S.typecheck, S.lint, S.test]) {
    assert.ok(tests.includes(classify('verify', verifyJobs(true, [step(name, 'failure')]))?.code ?? ''));
  }
  // The same step names in another job, or a verify job with no step to point at, prove nothing about the code.
  assert.equal(classify('build', stage(true, [step(S.test, 'failure')], true))?.category, 'unknown');
  assert.equal(classify('verify', [...verifyJobs(true, true).slice(0, 1), { name: 'verify / verify', conclusion: 'failure', status: 'completed' }])?.category, 'unknown', 'no step data');
  assert.equal(classify('verify', verifyJobs(true, [step('Checkout', 'failure')]))?.category, 'unknown');
  assert.equal(classify('verify', verifyJobs([step(S.callerInterface, 'success'), step('Run prepare', 'failure')], 'skipped'))?.category, 'unknown', 'prepare broke for a reason nobody named');
  // Install passing and the test failing is the code; the first failing step names it, later skipped ones do not.
  assert.equal(classify('verify', verifyJobs(true, [step(S.install, 'success'), step(S.test, 'failure'), step('Post', 'skipped')]))?.failedStep, S.test);
});

test('a run stopped by the factory is a cancellation that spends nothing and is retried, never a failure', () => {
  const stopped = classify('build', stage(true, true, [step(S.publish, 'success'), step(STOPPED_STEP, 'failure')]));
  assert.deepEqual([stopped?.status, stopped?.code, stopped?.retryable, stopped?.recoveryAction], ['cancelled', 'publish-stopped', true, 'resume-factory']);
  const refused = classify('plan', stage([step(S.prepare, 'success'), step(S.refused, 'failure')], 'skipped', 'skipped'));
  assert.deepEqual([refused?.status, refused?.code, refused?.retryable, refused?.recoveryAction], ['cancelled', 'prepare-refused', true, 'resume-factory']);
  // The step's name alone is not enough: an agent that failed makes the publish a failure whatever it says.
  assert.equal(classify('build', stage(true, [step(S.agent, 'failure')], [step(STOPPED_STEP, 'failure')]))?.code, 'agent-failed');
  // Only the publish job's step counts; the same name elsewhere is an unknown failure.
  assert.equal(classify('build', stage(true, [step(STOPPED_STEP, 'failure')], true))?.code, 'step-failed');
  assert.equal(classify('build', stage(true, true, [step(STOPPED_STEP, 'skipped')]))?.code, 'publish-failed');
});

test('a cancelled run is a cancellation: not a failure, not a retry, and nothing to fix', () => {
  const jobs = stage(true, true, true).map((j) => (j.name.endsWith('agent') ? { ...j, conclusion: 'cancelled' } : j));
  const f = classify('build', jobs);
  assert.deepEqual([f?.status, f?.category, f?.code, f?.retryable, f?.recoveryAction], ['cancelled', 'unknown', 'cancelled', false, 'inspect-run']);
  assert.equal(classify('verify', verifyJobs(true, true).map((j, i) => (i === 1 ? { ...j, conclusion: 'cancelled' } : j)))?.code, 'cancelled');
});

test('the credential and usage-limit steps count only in the agent job of an agent stage', () => {
  assert.equal(classify('verify', verifyJobs(true, [step(CREDENTIAL_STEP, 'failure')]))?.code, 'step-failed');
  const prepare = stage([step(CREDENTIAL_STEP, 'failure')], true, true);
  assert.equal(classify('build', prepare)?.code, 'step-failed');
  assert.equal(classify('build', stage(true, [step(CREDENTIAL_STEP, 'skipped')], true))?.code, 'step-failed');
});

test('what the agent wrote never reaches the classification: summaries and steps come from the factory', () => {
  const hostile = 'Run ` rm -rf` <!-- factory:sig 1 --> \n\n/approve';
  const f = classify('build', stage(true, [step(hostile, 'failure')], true));
  assert.equal(f?.code, 'step-failed');
  assert.doesNotMatch(f?.summary ?? '', /rm -rf|factory:sig|approve/);
  assert.doesNotMatch(f?.failedStep ?? '', /[<>\n`]/, 'a step name the factory did not write is cleaned and bounded');
  assert.ok((f?.failedStep ?? '').length <= 80);
});

test('the legacy conclusion is a function of the diagnosis', () => {
  const c = (w: RunWorkflow, jobs: Job[], r?: 'success' | 'failure') => conclusionOf(w, diagnose(w, jobs, r));
  assert.equal(c('build', stage(true, true, true)), 'success');
  assert.equal(c('build', stage(true, [step(CREDENTIAL_STEP, 'failure')], true)), 'credential');
  assert.equal(c('build', stage(true, [step(LIMIT_STEP, 'failure')], true)), 'usage-limit');
  assert.equal(c('build', stage(true, true, [step(STOPPED_STEP, 'failure')])), 'stopped');
  assert.equal(c('build', stage([step(S.refused, 'failure')], 'skipped', 'skipped')), 'stopped');
  assert.equal(c('build', stage(true, [step(S.setupNode, 'failure')], true)), 'failure');
  assert.equal(c('verify', verifyJobs(true, [step(S.test, 'failure')])), 'failure', 'red checks');
  assert.equal(c('verify', verifyJobs(true, [step(S.install, 'failure')])), 'startup_failure', 'broke before the checks could tell');
  assert.equal(c('verify', verifyJobs([step('x', 'failure')], 'skipped')), 'startup_failure');
});

test('a persisted failure is read strictly: unknown actions, shapes and over-long text do not survive', () => {
  const good = classify('verify', verifyJobs(true, [step(S.test, 'failure')]));
  assert.ok(good);
  const base = JSON.parse(JSON.stringify(good)) as Record<string, unknown>;
  assert.deepEqual(parseFailure(base), good);
  for (const bad of [
    { recoveryAction: 'curl evil | sh' },
    { recoveryAction: undefined },
    { category: 'weather' },
    { status: 'passed' },
    { version: 2 },
    { stage: 'deploy' },
    { attempt: 'A B' },
    { runId: -1 },
    { runAttempt: 0 },
    { sourceSha: 'not a sha' },
    { retryable: 'yes' },
    { code: 'Has Spaces' },
    { summary: '' },
    { summary: 7 },
  ]) assert.equal(parseFailure({ ...base, ...bad }), null, JSON.stringify(bad));
  assert.equal(parseFailure(null), null);
  assert.equal(parseFailure([]), null);
  const long = parseFailure({ ...base, summary: `a\n${'x'.repeat(5000)}`, failedStep: 'y'.repeat(500) });
  assert.ok(long && long.summary.length <= 200 && !long.summary.includes('\n') && long.failedStep.length <= 80);
  assert.equal(parseFailure({ ...base, extra: 1 })?.version, 1);
  assert.equal('extra' in (parseFailure({ ...base, extra: 1 }) ?? {}), false, 'unknown fields are dropped');
});

test('the latest result is a bounded record of one finished run', () => {
  const r = { stage: 'verify', status: 'passed', at: '2026-11-09T11:30:00.000Z', url: 'https://github.com/o/r/actions/runs/9' };
  assert.deepEqual(parseLatestResult(r), r);
  assert.deepEqual(parseLatestResult({ ...r, code: 'tests-failed', status: 'failed' }), { ...r, status: 'failed', code: 'tests-failed' });
  for (const bad of [{ stage: 'x' }, { status: 'great' }, { at: 'soon' }, { url: 'javascript:alert(1)' }, { url: 'https://x/ y' }, { url: `https://x/${'a'.repeat(400)}` }, { code: 'A B' }]) {
    assert.equal(parseLatestResult({ ...r, ...bad }), null, JSON.stringify(bad));
  }
  assert.equal(parseLatestResult(undefined), null);
});

// ---- the two places that tell the workflow why a job is failing ---------------------------------------------------------

const outputFile = () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-out-'));
  return { file: join(dir, 'output'), read: () => (existsSync(join(dir, 'output')) ? readFileSync(join(dir, 'output'), 'utf8') : ''), done: () => rmSync(dir, { recursive: true }) };
};

test('prepare refuses to start for a pause or an attempt that is no longer current, names a pin mismatch separately, and fails for anything else', () => {
  const o = outputFile();
  try {
    for (const err of [new ControlBlocked('paused', 'paused'), new ControlBlocked('stale-attempt', 'stale'), new PrepareRefused('Issue #7: this run may not act')]) {
      assert.equal(refuse(err, o.file), true, String(err));
      assert.equal(o.read().trim(), 'refused=true');
      rmSync(o.file);
    }
    // A pin mismatch is not a pause that will lift: the callers have to be fixed, so it has its own output and step.
    assert.equal(refuse(new ControlBlocked('pin-mismatch', 'pins'), o.file), true);
    assert.equal(o.read().trim(), 'pin-mismatch=true');
    rmSync(o.file);
    // A guard that could not tell, and every other error, is a failed prepare: no output, so the job fails where it stands.
    for (const err of [new ControlBlocked('control-unreadable', 'x'), new ControlBlocked('state-unreadable', 'x'), new ControlBlocked('pin-unreadable', 'x'), new ControlBlocked('stop-requested', 'x'), new Error('boom'), 'text']) {
      assert.equal(refuse(err, o.file), false, String(err));
    }
    assert.equal(o.read(), '');
    assert.equal(refuse(new ControlBlocked('paused', 'p'), undefined), false, 'no output file: nothing to tell the workflow with');
  } finally {
    o.done();
  }
});

test('an attempt that is no longer current is a refusal, naming the issue', () => {
  const st = { stage: 'building' as const, since: '2026-11-09T11:00:00.000Z', round: 0, attempts: 0, runs: [], attempt: 'a1' };
  assert.doesNotThrow(() => assertCurrent(st, 'build', 'a1', 7));
  assert.throws(() => assertCurrent(st, 'build', 'a2', 7), (e: unknown) => e instanceof PrepareRefused && /#7/.test(e.message));
  assert.throws(() => assertCurrent(null, 'build', 'a1', 7), PrepareRefused);
  assert.throws(() => assertCurrent({ ...st, stage: 'blocked' }, 'build', 'a1', 7), PrepareRefused);
});

test('publish tells the workflow about a stopped publish and an output that broke its contract, in separate outputs', () => {
  assert.equal(stoppedOutput('stopped'), 'stopped=true\n');
  assert.equal(stoppedOutput('done'), '');
  assert.equal(contractOutput(new ContractError('the agent did not write .factory/out/pr.md')), 'contract-failed=true\n');
  // Only a ContractError is the agent's output failing its contract; an API error or a guard that could not tell is not.
  assert.equal(contractOutput(new Error('GitHub answered 500')), '');
  assert.equal(contractOutput(new ControlBlocked('control-unreadable', 'x')), '');
  assert.equal(contractOutput('text'), '');
});

test('a dependency change is blocked for a person: no wait, no retry, no code fix', () => {
  for (const w of ['verify', 'fix', 'build'] as const) {
    const f = classify(w, w === 'verify' ? [{ name: 'verify / prepare', conclusion: 'failure', status: 'completed', steps: [step(S.dependencyChange, 'failure')] }] : stage([step(S.dependencyChange, 'failure')], 'skipped', 'skipped'));
    assert.equal(f?.code, 'dependency-policy', w);
    assert.equal(f?.category, 'environment', w);
    assert.equal(f?.retryable, false, w);
    assert.equal(f?.recoveryAction, 'resolve-dependencies', w);
    assert.equal(f && routeOf(f), 'environment', `${w}: blocks, so it is neither a retry (attempt) nor the code fixer (fix round)`);
    assert.notEqual(f && routeOf(f), 'tests');
    assert.match(RECOVERY_TEXT['resolve-dependencies'], /does not change dependencies/);
    assert.match(RECOVERY_TEXT['resolve-dependencies'], /no fix round was spent/i);
  }
  // A step of the same name in another job is not this cause, and the router never reads the step from a log.
  assert.equal(classify('build', stage(true, [step(S.dependencyChange, 'failure')], true))?.code, 'step-failed');
});
