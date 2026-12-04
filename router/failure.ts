// What went wrong in a stage run, read from the run's jobs and nothing else. The evidence is the jobs API: which job
// concluded how, and which of the factory's own named steps failed (config.ts FAILURE_STEPS and its siblings). The
// agent's files, its logs and a dispatched report's text are never read: a report may say "failure" (and only that),
// and a step the factory does not know is an unknown failure, which blocks. A failing command proves that step failed,
// not why, so only a factory-owned step that can fail for one reason names a reason.
//
// classifyFailure produces the persisted StageFailure (spec: Failure contract); conclusionOf folds the same diagnosis
// into the single conclusion string a RunSnapshot has always carried. decide.ts routes on the failure.

import { AI_SECRET, ATTEMPT, CREDENTIAL_STEP, LIMIT_STEP, RUN_WORKFLOWS, type RunWorkflow, FAILURE_STEPS as S, STOPPED_STEP } from './config.ts';
import type { Job } from './github.ts';
import { isRecord, oneOf } from './util.ts';

export const FAILURE_VERSION = 1;
export const FAILURE_STATUSES = ['failed', 'cancelled'] as const;
export type FailureStatus = (typeof FAILURE_STATUSES)[number];
export const FAILURE_CATEGORIES = ['authentication', 'environment', 'tests', 'output-contract', 'infrastructure', 'unknown'] as const;
export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];
// What a person is told to do, as an identifier the factory renders into its own words. Never a command from an agent.
export const RECOVERY_ACTIONS = ['renew-credential', 'fix-environment', 'upgrade-callers', 'reconcile-callers', 'resolve-dependencies', 'await-rebase', 'await-fixer', 'retry-stage', 'wait-and-retry', 'resume-factory', 'inspect-run'] as const;
export type RecoveryAction = (typeof RECOVERY_ACTIONS)[number];

export type RunIdentity = { attempt: string; runId: number; runAttempt: number; sourceSha: string };

// A passed run has no failure: it is null here and 'passed' in LatestResult.
export type StageFailure = {
  version: typeof FAILURE_VERSION;
  stage: RunWorkflow;
  attempt: string;
  runId: number;
  runAttempt: number;
  sourceSha: string;
  status: FailureStatus;
  category: FailureCategory;
  code: string;
  failedStep: string;
  retryable: boolean; // the factory will run the stage again by itself, within its limits
  summary: string;
  recoveryAction: RecoveryAction;
};

type Spec = { category: FailureCategory; status: FailureStatus; retryable: boolean; recovery: RecoveryAction; summary: string };
const fail = (category: FailureCategory, retryable: boolean, recovery: RecoveryAction, summary: string): Spec => ({ category, status: 'failed', retryable, recovery, summary });
const stop = (retryable: boolean, recovery: RecoveryAction, summary: string): Spec => ({ category: 'unknown', status: 'cancelled', retryable, recovery, summary });

// Every code the classifier can produce. The summary is written here, by the factory; nothing from a run is copied in.
const CODES = {
  cancelled: stop(false, 'inspect-run', 'The run was cancelled before it finished (a person, a pause, or a job that ran out of time).'),
  'publish-stopped': stop(true, 'resume-factory', 'The publish stopped because the factory was paused, stopped or superseded; no attempt was spent.'),
  'prepare-refused': stop(true, 'resume-factory', 'The run refused to start because the factory was paused, stopped or superseded; no attempt was spent.'),
  'credential-refused': fail('authentication', false, 'renew-credential', 'Claude refused the credential before its first model call.'),
  'usage-limit': fail('infrastructure', true, 'wait-and-retry', "The Claude subscription's usage limit was reached; the stage runs again later without spending an attempt."),
  'runner-setup': fail('infrastructure', true, 'retry-stage', 'The runner failed to set the job up.'),
  'head-moved': fail('infrastructure', true, 'retry-stage', 'The PR head moved after the router checked it; the stage runs again on the new head.'),
  'pin-mismatch': fail('environment', false, 'reconcile-callers', 'An installed caller workflow pins a different factory commit than the release that is running.'),
  'caller-interface': fail('environment', false, 'upgrade-callers', 'The installed caller workflows speak a different interface than this release.'),
  'dependency-stale': fail('environment', true, 'await-rebase', "The default branch changed a dependency input after the branch forked, so the head was not run; the factory rebases the branch next."),
  'dependency-policy': fail('environment', false, 'resolve-dependencies', 'The branch changes dependency inputs (or the install is not frozen), which the factory rejects before running any of its code.'),
  'runtime-setup': fail('environment', false, 'fix-environment', 'Setting up the language runtime failed.'),
  'agent-setup': fail('environment', false, 'fix-environment', 'Installing dependencies or setting up the agent failed before the agent started.'),
  'sandbox-install': fail('environment', false, 'fix-environment', 'Installing the sandbox failed before any check ran.'),
  install: fail('environment', false, 'fix-environment', 'Dependency installation failed before any check ran.'),
  'typecheck-failed': fail('tests', false, 'await-fixer', 'The configured typecheck failed on the PR head.'),
  'lint-failed': fail('tests', false, 'await-fixer', 'The configured lint failed on the PR head.'),
  'tests-failed': fail('tests', false, 'await-fixer', 'The configured tests failed on the PR head.'),
  'output-contract': fail('output-contract', true, 'retry-stage', "The agent's output did not meet the stage's contract, so nothing was published."),
  // A factory step that failed for a reason it cannot name (a transient API error under a guard, a lost push lease, a checkout
  // that failed, an agent that ran out of turns) is run again within limits.maxAttempts; the last attempt blocks with the run.
  'agent-failed': fail('unknown', true, 'retry-stage', 'The agent step failed for a reason the factory cannot classify.'),
  'publish-failed': fail('unknown', true, 'retry-stage', 'The publish step failed before it finished.'),
  'step-failed': fail('unknown', true, 'retry-stage', 'A step failed that the factory does not classify.'),
  'no-result': fail('unknown', false, 'inspect-run', 'The run ended without a result the factory can verify.'),
} as const satisfies Record<string, Spec>;
export type FailureCode = keyof typeof CODES;

// The text that is shown a person and stored: printable ASCII, no markup, one line, bounded.
export function clean(text: string, max: number): string {
  return text
    .replace(/[^\x20-\x7e]+/g, ' ')
    .replace(/[<>`]/g, '?')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

// A job of the reusable workflow shows up as "<caller job> / <job>".
export const findJob = (jobs: readonly Job[], name: string): Job | undefined => jobs.find((j) => j.name === name || j.name.endsWith(` / ${name}`));

export type Diagnosis = { code: FailureCode; failedStep: string };
const diagnosis = (code: FailureCode, failedStep = ''): Diagnosis => ({ code, failedStep });
const firstFailed = (j: Job | undefined): string | undefined => j?.steps?.find((s) => s.conclusion === 'failure')?.name;
const failed = (j: Job | undefined, name: string): boolean => j?.steps?.some((s) => s.name === name && s.conclusion === 'failure') === true;

// The code for a failing step of a job, by the step's name. What is not named is a failure nobody classified.
function fromStep(j: Job | undefined, rules: Readonly<Record<string, FailureCode>>, noStep: FailureCode): Diagnosis {
  const name = firstFailed(j);
  if (name === undefined) return diagnosis(noStep);
  return diagnosis(rules[name] ?? 'step-failed', name);
}

const RUNNER: Readonly<Record<string, FailureCode>> = { 'Set up job': 'runner-setup' };
const PREPARE_RULES = { ...RUNNER, [S.callerInterface]: 'caller-interface', [S.refused]: 'prepare-refused', [S.pinMismatch]: 'pin-mismatch', [S.dependencyChange]: 'dependency-policy', [S.dependencyStale]: 'dependency-stale' } as const;
const AGENT_RULES = { ...RUNNER, [S.factoryRuntime]: 'runtime-setup', [S.locateRuntime]: 'runtime-setup', [S.setupNode]: 'runtime-setup', [S.setupPython]: 'runtime-setup', [S.agentSetup]: 'agent-setup', [S.headCheck]: 'head-moved', [S.agent]: 'agent-failed' } as const;
const VERIFY_RULES = {
  ...RUNNER,
  [S.setupNode]: 'runtime-setup',
  [S.setupPython]: 'runtime-setup',
  [S.factoryRuntime]: 'runtime-setup',
  [S.locateRuntime]: 'runtime-setup',
  [S.sandbox]: 'sandbox-install',
  [S.install]: 'install',
  [S.typecheck]: 'typecheck-failed',
  [S.lint]: 'lint-failed',
  [S.test]: 'tests-failed',
} as const;
const PUBLISH_RULES = { ...RUNNER, [STOPPED_STEP]: 'publish-stopped', [S.contract]: 'output-contract', [S.publish]: 'publish-failed' } as const;

// What happened to a finished run, or null when it passed. The last job is still running when it reports, so for an
// agent stage its own word (`reported`) stands in for its conclusion: success only if nothing before it failed.
export function diagnose(workflow: RunWorkflow, jobs: readonly Job[], reported?: 'success' | 'failure'): Diagnosis | null {
  const cancelled = jobs.find((j) => j.conclusion === 'cancelled');
  if (cancelled) return diagnosis('cancelled', cancelled.name.split(' / ').pop() ?? '');
  const agent = findJob(jobs, 'agent');
  // The agent job's credential and limit steps fail only for those two causes, before Claude's first model call.
  if (workflow !== 'verify') {
    if (failed(agent, CREDENTIAL_STEP)) return diagnosis('credential-refused', CREDENTIAL_STEP);
    if (failed(agent, LIMIT_STEP)) return diagnosis('usage-limit', LIMIT_STEP);
  }
  const prepare = findJob(jobs, 'prepare');
  if (prepare?.conclusion !== 'success') return prepare?.conclusion === 'failure' ? fromStep(prepare, PREPARE_RULES, 'step-failed') : diagnosis('no-result');

  if (workflow === 'verify') {
    const verify = findJob(jobs, 'verify');
    if (verify?.conclusion === 'success') return null;
    return verify?.conclusion === 'failure' ? fromStep(verify, VERIFY_RULES, 'step-failed') : diagnosis('no-result');
  }
  if (agent?.conclusion !== 'success') return agent?.conclusion === 'failure' ? fromStep(agent, AGENT_RULES, 'step-failed') : diagnosis('no-result');

  const publish = findJob(jobs, 'publish');
  if (publish?.conclusion === 'success') return null;
  if (publish?.conclusion === 'failure') return fromStep(publish, PUBLISH_RULES, 'publish-failed');
  if (publish !== undefined && publish.conclusion === null) {
    if (reported === 'success') return null;
    return reported === 'failure' ? diagnosis('publish-failed', S.publish) : diagnosis('no-result');
  }
  return diagnosis('no-result');
}

export function classifyFailure(workflow: RunWorkflow, jobs: readonly Job[], identity: RunIdentity, reported?: 'success' | 'failure'): StageFailure | null {
  const d = diagnose(workflow, jobs, reported);
  return d ? failureOf(workflow, d, identity) : null;
}

// The record for a diagnosis: the category, retry policy, recovery and summary are the factory's, by code.
export function failureOf(workflow: RunWorkflow, d: Diagnosis, identity: RunIdentity): StageFailure {
  const spec: Spec = CODES[d.code];
  return {
    version: FAILURE_VERSION,
    stage: workflow,
    attempt: identity.attempt,
    runId: identity.runId,
    runAttempt: identity.runAttempt,
    sourceSha: identity.sourceSha,
    status: spec.status,
    category: spec.category,
    code: d.code,
    failedStep: clean(d.failedStep, 80),
    retryable: spec.retryable,
    summary: spec.summary,
    recoveryAction: spec.recovery,
  };
}

// What the router does about a failure. 'wait': the factory stopped itself or the subscription ran out; run the stage
// again after the usual delay, spending nothing. 'retry': run it again, spending one attempt (never a fix round).
// 'tests': the repo's own check failed on the PR head, the one route into the code fixer. 'rebase': the head is only behind a
// dependency change on the default branch, and goes to the rebase fixer. A failure the factory cannot name but
// marks retryable (a failed agent, publish or other step) is a 'retry' too. Everything else blocks for a person:
// 'authentication' with the renewal steps, 'environment', 'cancelled' and 'unclassified' (a run with no result) with the run link.
export type Route = 'authentication' | 'wait' | 'retry' | 'rebase' | 'tests' | 'environment' | 'cancelled' | 'unclassified';
export function routeOf(f: StageFailure): Route {
  if (f.category === 'authentication') return 'authentication';
  // A head that is only behind a dependency change on the default branch: the rebase fixer cures it.
  if (f.code === 'dependency-stale') return 'rebase';
  if (f.code === 'usage-limit' || f.code === 'publish-stopped' || f.code === 'prepare-refused') return 'wait';
  if (f.status === 'cancelled') return 'cancelled';
  if (f.category === 'tests') return 'tests';
  if (f.category === 'environment') return 'environment';
  if (f.category === 'output-contract' || f.category === 'infrastructure') return 'retry';
  if (f.category === 'unknown' && f.retryable) return 'retry';
  return 'unclassified';
}

// The sentence the factory says for each recovery action: written here, never taken from a run or an agent.
export const RECOVERY_TEXT: Readonly<Record<RecoveryAction, string>> = {
  'renew-credential': `Renew the Claude credential: run \`claude setup-token\`, then \`gh secret set ${AI_SECRET}\` for this repo.`,
  'fix-environment': "Correct the repository's setup (the install command and runtimes in `.github/factory.json`, or what they install). No code fix was attempted and no fix round was spent.",
  'reconcile-callers': 'Make every installed caller workflow pin the same factory commit (`upgrade` re-renders them together), then the stage can run.',
  'resolve-dependencies': "The factory does not change dependencies, and rejected this before running any of the branch's code. Remove the dependency change (manifest dependency fields, lockfiles, registry settings, requirements files) from the pull request or land it in a separate change on the default branch. For configuration version 2 keep the install frozen (`npm ci`, or `pip install --require-hashes -r <file>`). No code fix was attempted and no fix round was spent.",
  'upgrade-callers': 'Re-render the caller workflows for the release this repo pins (`upgrade`).',
  'await-rebase': 'The fixer rebases the branch onto the default branch next; no fix round is spent.',
  'await-fixer': 'The fixer runs next.',
  'retry-stage': 'The factory runs the stage again.',
  'wait-and-retry': 'The factory runs the stage again after the usual delay.',
  'resume-factory': 'Resume the factory; the stage runs again without spending an attempt.',
  'inspect-run': 'Read the linked run to see what happened.',
};

// The conclusion string a RunSnapshot carries: 'success', one of the cases that route on their own, or 'failure' for
// an agent stage's failed run. For verify, 'failure' is red checks and anything else broke before they could tell.
export function conclusionOf(workflow: RunWorkflow, d: Diagnosis | null): string {
  if (d === null) return 'success';
  switch (d.code) {
    case 'credential-refused':
      return 'credential';
    case 'usage-limit':
      return 'usage-limit';
    case 'publish-stopped':
    case 'prepare-refused':
      return 'stopped';
    case 'cancelled':
      return 'cancelled';
    default:
      return workflow === 'verify' && CODES[d.code].category !== 'tests' ? 'startup_failure' : 'failure';
  }
}

const WHOLE = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const CODE = /^[a-z][a-z0-9-]{0,39}$/;
const SHA = /^(?:[0-9a-f]{40})?$/;

// A failure read back from the state comment, rebuilt field by field in a fixed order: unknown fields are dropped, an
// action outside the allowlist or a malformed field makes the whole record null (the state keeps working without it).
export function parseFailure(v: unknown): StageFailure | null {
  if (!isRecord(v) || v.version !== FAILURE_VERSION) return null;
  if (!oneOf(RUN_WORKFLOWS, v.stage) || typeof v.attempt !== 'string' || !ATTEMPT.test(v.attempt)) return null;
  if (!WHOLE(v.runId) || !WHOLE(v.runAttempt) || v.runAttempt < 1) return null;
  if (typeof v.sourceSha !== 'string' || !SHA.test(v.sourceSha)) return null;
  if (!oneOf(FAILURE_STATUSES, v.status) || !oneOf(FAILURE_CATEGORIES, v.category) || !oneOf(RECOVERY_ACTIONS, v.recoveryAction)) return null;
  if (typeof v.code !== 'string' || !CODE.test(v.code) || typeof v.failedStep !== 'string' || typeof v.retryable !== 'boolean' || typeof v.summary !== 'string') return null;
  const summary = clean(v.summary, 200);
  if (summary === '') return null;
  return {
    version: FAILURE_VERSION,
    stage: v.stage,
    attempt: v.attempt,
    runId: v.runId,
    runAttempt: v.runAttempt,
    sourceSha: v.sourceSha,
    status: v.status,
    category: v.category,
    code: v.code,
    failedStep: clean(v.failedStep, 80),
    retryable: v.retryable,
    summary,
    recoveryAction: v.recoveryAction,
  };
}

export const RESULT_STATUSES = ['passed', 'failed', 'cancelled'] as const;
export type ResultStatus = (typeof RESULT_STATUSES)[number];
// The latest run that did not pass, and how. A run that passes clears it, so it is absent from a state where all is well
// (and that state is still version 1). It is not "the latest run": a present one means the last run failed or was stopped.
export type LatestResult = { stage: RunWorkflow; status: ResultStatus; at: string; url: string; code?: string };

const URL_RE = /^https:\/\/[^\s<>"`]{1,300}$/;

export function parseLatestResult(v: unknown): LatestResult | null {
  if (!isRecord(v) || !oneOf(RUN_WORKFLOWS, v.stage) || !oneOf(RESULT_STATUSES, v.status)) return null;
  if (typeof v.at !== 'string' || Number.isNaN(Date.parse(v.at)) || typeof v.url !== 'string' || !URL_RE.test(v.url)) return null;
  const out: LatestResult = { stage: v.stage, status: v.status, at: v.at, url: v.url };
  if (v.code !== undefined) {
    if (typeof v.code !== 'string' || !CODE.test(v.code)) return null;
    out.code = v.code;
  }
  return out;
}
