import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CREDENTIAL_STEP, FAILURE_STEPS, LIMIT_STEP, STOPPED_STEP } from '../router/config.ts';
import { checkReport, conclude, runSnapshot } from '../router/report.ts';

const run = {
  path: '.github/workflows/factory-stage.yml',
  event: 'workflow_dispatch',
  head_repository: { full_name: 'o/r' },
  display_title: 'factory-build #49 mhs1abc',
  html_url: 'https://github.com/o/r/actions/runs/9',
  status: 'in_progress',
};
const jobs = [
  { name: 'stage / prepare', conclusion: 'success', status: 'completed' },
  { name: 'stage / agent', conclusion: 'success', status: 'completed' },
  { name: 'stage / publish', conclusion: null, status: 'in_progress' },
];
const r = { workflow: 'build' as const, issue: 49, attempt: 'mhs1abc', runId: 9, result: 'success' as const };
const NOW = new Date('2026-11-10T10:05:00Z');

test('a report about a real stage run becomes a finished run for that attempt', () => {
  assert.deepEqual(checkReport(r, run, jobs, 'o/r', NOW), {
    workflow: 'build',
    attempt: 'mhs1abc',
    conclusion: 'success',
    url: 'https://github.com/o/r/actions/runs/9',
    completedAt: NOW.toISOString(),
    identity: { attempt: 'mhs1abc', runId: 0, runAttempt: 1, sourceSha: '' },
  });
});

test('success needs prepare, agent and publish', () => {
  const failed = jobs.map((j) => (j.name.endsWith('agent') ? { ...j, conclusion: 'failure' } : j));
  assert.equal(checkReport(r, run, failed, 'o/r', NOW)?.conclusion, 'failure');
  assert.equal(checkReport({ ...r, result: 'failure' }, run, jobs, 'o/r', NOW)?.conclusion, 'failure');
  assert.equal(conclude('build', jobs), 'failure', 'without a report, a publish job still running is not a success');
  assert.equal(conclude('build', jobs.map((j) => ({ ...j, conclusion: 'success' }))), 'success');
});

test('reports about other runs, issues or attempts are refused', () => {
  assert.equal(checkReport(r, { ...run, path: '.github/workflows/other.yml' }, jobs, 'o/r', NOW), null);
  assert.equal(checkReport(r, { ...run, event: 'push' }, jobs, 'o/r', NOW), null);
  assert.equal(checkReport(r, { ...run, head_repository: { full_name: 'fork/r' } }, jobs, 'o/r', NOW), null);
  assert.equal(checkReport(r, { ...run, display_title: 'factory-build #50 mhs1abc' }, jobs, 'o/r', NOW), null);
  assert.equal(checkReport(r, { ...run, display_title: 'factory-build #49 older1' }, jobs, 'o/r', NOW), null);
  assert.equal(checkReport(r, { ...run, display_title: 'factory-build #49' }, jobs, 'o/r', NOW), null);
  assert.equal(checkReport({ ...r, workflow: 'plan' }, run, jobs, 'o/r', NOW), null);
});

test('a report sent while an earlier job is still running is ignored, not counted as a failure', () => {
  const early = jobs.map((j) => (j.name.endsWith('agent') ? { ...j, conclusion: null, status: 'in_progress' } : j));
  assert.equal(checkReport(r, run, early, 'o/r', NOW)?.completedAt, null, 'the agent job has not finished: nothing has happened yet');
  assert.equal(checkReport(r, run, early, 'o/r', NOW)?.conclusion, null);
  // The reporting job itself is the only one allowed to still be running.
  assert.equal(checkReport(r, run, jobs, 'o/r', NOW)?.conclusion, 'success');
  // And it has to be there: a report with no publish job in the run proves nothing.
  assert.equal(checkReport(r, run, jobs.slice(0, 2), 'o/r', NOW)?.completedAt, null);
  const verifyRun = { ...run, display_title: 'factory-verify #49 mhs1abc' };
  const vr = { ...r, workflow: 'verify' as const };
  const running = [
    { name: 'verify / prepare', conclusion: 'success', status: 'completed' },
    { name: 'verify / verify', conclusion: null, status: 'in_progress' },
    { name: 'verify / report', conclusion: null, status: 'in_progress' },
  ];
  assert.equal(checkReport(vr, verifyRun, running, 'o/r', NOW)?.completedAt, null, 'a forged report while the checks still run');
});

test('verify tells red checks from a run that broke before them', () => {
  const v = (prepare: string | null, verify: string | null) => [
    { name: 'verify / prepare', conclusion: prepare, status: 'completed' },
    { name: 'verify / verify', conclusion: verify, status: 'completed' },
    { name: 'verify / report', conclusion: null, status: 'in_progress' },
  ];
  assert.equal(conclude('verify', v('success', 'success')), 'success');
  const red = (jobs: ReturnType<typeof v>) => jobs.map((j) => (j.name.endsWith('verify') && j.conclusion === 'failure' ? { ...j, steps: [{ name: FAILURE_STEPS.test, conclusion: 'failure' }] } : j));
  assert.equal(conclude('verify', red(v('success', 'failure'))), 'failure');
  assert.equal(conclude('verify', v('success', 'failure')), 'startup_failure', 'a failed verify job with no failed check to point at is not red checks');
  assert.equal(conclude('verify', v('failure', 'skipped')), 'startup_failure');
  assert.equal(conclude('verify', v('success', 'cancelled')), 'cancelled');
});

test('the sweep reads a run that is still going as unfinished', () => {
  const s = runSnapshot(run, jobs, 'o/r', NOW);
  assert.equal(s?.completedAt, null);
  assert.equal(s?.conclusion, null);
  const done = runSnapshot({ ...run, status: 'completed', updated_at: '2026-11-10T10:04:00Z' }, jobs.map((j) => ({ ...j, conclusion: 'success' })), 'o/r', NOW);
  assert.equal(done?.completedAt, '2026-11-10T10:04:00Z');
  assert.equal(done?.conclusion, 'success');
});

test('a run whose jobs have all finished counts as finished before the run itself reads completed', () => {
  const allDone = [
    { name: 'verify / prepare', conclusion: 'success', status: 'completed' },
    { name: 'verify / verify', conclusion: 'failure', status: 'completed', steps: [{ name: FAILURE_STEPS.test, conclusion: 'failure' }] },
    { name: 'verify / report', conclusion: 'success', status: 'completed' },
  ];
  const s = runSnapshot({ ...run, display_title: 'factory-verify #49 mhs1abc', status: 'in_progress' }, allDone, 'o/r', NOW);
  assert.equal(s?.conclusion, 'failure');
  assert.ok(s?.completedAt);
  // Without the reporting job there is nothing to go on, and a job still running means the run is not over.
  assert.equal(runSnapshot({ ...run, display_title: 'factory-verify #49 mhs1abc', status: 'in_progress' }, allDone.slice(0, 2), 'o/r', NOW)?.completedAt, null);
  assert.equal(runSnapshot({ ...run, display_title: 'factory-verify #49 mhs1abc', status: 'in_progress' }, [...allDone.slice(0, 2), { name: 'verify / report', conclusion: null, status: 'in_progress' }], 'o/r', NOW)?.completedAt, null);
});

test('an agent job whose credential step failed reads as a refused credential, and only that step counts', () => {
  const agent = (steps: { name: string; conclusion: string | null }[]) => [
    { name: 'stage / prepare', conclusion: 'success', status: 'completed' },
    { name: 'stage / agent', conclusion: 'failure', status: 'completed', steps },
    { name: 'stage / publish', conclusion: 'success', status: 'completed' },
  ];
  assert.equal(conclude('build', agent([{ name: CREDENTIAL_STEP, conclusion: 'failure' }])), 'credential');
  assert.equal(conclude('build', agent([{ name: CREDENTIAL_STEP, conclusion: 'success' }])), 'failure', 'checked and passed: another failure');
  assert.equal(conclude('build', agent([{ name: CREDENTIAL_STEP, conclusion: 'skipped' }])), 'failure');
  assert.equal(conclude('build', agent([{ name: 'Run tests', conclusion: 'failure' }])), 'failure');
  assert.equal(conclude('build', agent([])), 'failure');
});

test('an agent job whose usage-limit step failed reads as a usage limit, not as a failed attempt', () => {
  const agent = (steps: { name: string; conclusion: string | null }[]) => [
    { name: 'stage / prepare', conclusion: 'success', status: 'completed' },
    { name: 'stage / agent', conclusion: 'failure', status: 'completed', steps },
    { name: 'stage / publish', conclusion: 'success', status: 'completed' },
  ];
  assert.equal(conclude('plan', agent([{ name: LIMIT_STEP, conclusion: 'failure' }])), 'usage-limit');
  assert.equal(conclude('plan', agent([{ name: LIMIT_STEP, conclusion: 'success' }])), 'failure');
  assert.equal(conclude('plan', agent([{ name: CREDENTIAL_STEP, conclusion: 'failure' }, { name: LIMIT_STEP, conclusion: 'skipped' }])), 'credential');
});

test('a publish job whose stopped step failed reads as stopped, and only when prepare and agent succeeded', () => {
  const run = (publish: { name: string; conclusion: string | null }[], agent = 'success') => [
    { name: 'stage / prepare', conclusion: 'success', status: 'completed' },
    { name: 'stage / agent', conclusion: agent, status: 'completed' },
    { name: 'stage / publish', conclusion: 'failure', status: 'completed', steps: publish },
  ];
  assert.equal(conclude('build', run([{ name: STOPPED_STEP, conclusion: 'failure' }])), 'stopped');
  assert.equal(conclude('build', run([{ name: STOPPED_STEP, conclusion: 'skipped' }])), 'failure');
  assert.equal(conclude('build', run([{ name: 'Other step', conclusion: 'failure' }])), 'failure');
  assert.equal(conclude('build', run([{ name: STOPPED_STEP, conclusion: 'failure' }], 'failure')), 'failure', 'an agent that failed is a failure');
  // A forged early report cannot make a run stopped: the conclusion comes from the jobs.
  assert.equal(conclude('build', run([]), 'success'), 'failure');
});

const RUN = { ...run, id: 9, run_attempt: 2, head_sha: 'c'.repeat(40) };
const failedAt = (agent: { name: string; conclusion: string | null }[]) => [
  { name: 'stage / prepare', conclusion: 'success', status: 'completed' },
  { name: 'stage / agent', conclusion: 'failure', status: 'completed', steps: agent },
  { name: 'stage / publish', conclusion: 'skipped', status: 'completed' },
];

test('a finished run that failed carries what went wrong and which run said so, from GitHub and not from the report', () => {
  const s = runSnapshot({ ...RUN, status: 'completed', updated_at: '2026-11-10T10:04:00Z' }, failedAt([{ name: FAILURE_STEPS.agentSetup, conclusion: 'failure' }]), 'o/r', NOW);
  assert.deepEqual(s?.identity, { attempt: 'mhs1abc', runId: 9, runAttempt: 2, sourceSha: 'c'.repeat(40) });
  assert.deepEqual([s?.conclusion, s?.failure?.category, s?.failure?.code, s?.failure?.failedStep], ['failure', 'environment', 'agent-setup', FAILURE_STEPS.agentSetup]);
  assert.deepEqual([s?.failure?.runId, s?.failure?.runAttempt, s?.failure?.sourceSha, s?.failure?.attempt], [9, 2, 'c'.repeat(40), 'mhs1abc']);
  // A run that passed has an identity but no failure.
  const ok = runSnapshot({ ...RUN, status: 'completed' }, jobs.map((j) => ({ ...j, conclusion: 'success' })), 'o/r', NOW);
  assert.equal(ok?.conclusion, 'success');
  assert.equal(ok?.failure, undefined);
  assert.equal(ok?.identity?.runId, 9);
  // Metadata the run does not have is not invented: the failure still reads, with the identity it could not verify blank.
  const bare = runSnapshot({ ...run, status: 'completed' }, failedAt([]), 'o/r', NOW);
  assert.deepEqual(bare?.identity, { attempt: 'mhs1abc', runId: 0, runAttempt: 1, sourceSha: '' });
  assert.equal(bare?.failure?.code, 'step-failed');
  // A run that is still going has neither.
  const going = runSnapshot(RUN, failedAt([]).slice(0, 1), 'o/r', NOW);
  assert.equal(going?.completedAt, null);
  assert.equal(going?.failure, undefined);
});

test('a dispatched report can only add the word "failure": it never turns a failed run into a success', () => {
  // The jobs say the agent failed; a forged "success" cannot change that, and the result still names a step.
  const forged = checkReport({ ...r, result: 'success' }, { ...RUN, status: 'in_progress' }, [...failedAt([{ name: FAILURE_STEPS.agent, conclusion: 'failure' }]).slice(0, 2), { name: 'stage / publish', conclusion: null, status: 'in_progress' }], 'o/r', NOW);
  assert.equal(forged?.conclusion, 'failure');
  assert.equal(forged?.failure?.code, 'agent-failed');
  // Reported success with the publish job still running is the one way a run may pass before its last job ends.
  assert.equal(checkReport(r, RUN, jobs, 'o/r', NOW)?.failure, undefined);
  // A report of failure from the publish job is a failure the factory cannot explain, so it blocks rather than fixes.
  const reported = checkReport({ ...r, result: 'failure' }, RUN, jobs, 'o/r', NOW);
  assert.deepEqual([reported?.conclusion, reported?.failure?.code, reported?.failure?.category], ['failure', 'publish-failed', 'unknown']);
  // No report and no publish result at all: a finished run with nothing to show is a failure with no result, never a success.
  const silent = runSnapshot({ ...RUN, status: 'completed' }, jobs, 'o/r', NOW);
  assert.deepEqual([silent?.conclusion, silent?.failure?.code], ['failure', 'no-result']);
});

test('the same run read twice is the same result, so a replayed report cannot change anything', () => {
  const done = { ...RUN, status: 'completed', updated_at: '2026-11-10T10:04:00Z' };
  const a = runSnapshot(done, failedAt([{ name: FAILURE_STEPS.install, conclusion: 'failure' }]), 'o/r', NOW);
  const b = runSnapshot(done, failedAt([{ name: FAILURE_STEPS.install, conclusion: 'failure' }]), 'o/r', new Date(NOW.getTime() + 1000));
  assert.deepEqual(a?.failure, b?.failure);
  assert.equal(a?.url, b?.url, 'the url decide.ts uses to count a run once');
});
