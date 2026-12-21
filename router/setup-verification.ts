// Setup verification (spec section 4): proof, before anyone is told to activate, that the default branch's environment
// installs and passes its checks and that the configured models answer. The workflow (.github/workflows/setup.yml) has four
// trust domains; this file is the factory code the two trusted ones run, and the reader the CLI uses.
//
//   prepare      resolves the default branch's commit ONCE and reads everything from it, refuses a request that is not a
//                first-hand dispatch on the default branch or that arrives while paused, decides whether this run may spend
//                model usage, and fixes the binding the evidence will carry.
//   environment  runs the configured checks in the secret-free sandbox. It produces no evidence: only whether its job passed.
//   probe        holds the Claude credential and no repository: one minimal request per distinct configured model.
//   report       holds nothing secret. It builds the report from the jobs' own conclusions (the jobs API, which commands
//                cannot write to), prepare's immutable outputs and one transferred fixture it can recompute.
//
// A command that writes a success file, in the environment job or anywhere else, changes nothing here: no file written by
// repository code is ever read. Nothing in a report is a secret, a log or a model's reply.

import { createHash } from 'node:crypto';
import { isBot, type Roles } from './authority.ts';
import { AI_SECRET, CONFIG_PATH, ConfigError, CREDENTIAL_STEP, LIMIT_STEP, FAILURE_STEPS as S } from './config.ts';
import { ControlBlocked, checkControl, checkPins } from './control.ts';
import { type ControlState, readControl } from './control-record.ts';
import { checkInstallPolicy } from './dependencies.ts';
import { canonicalJson, type Environment, environmentDigest, environmentWarnings, normalizeEnvironment, RUNNER_LABELS, runnerLabel } from './environment.ts';
import { clean, FAILURE_CATEGORIES, FAILURE_STATUSES, FAILURE_VERSION, RECOVERY_ACTIONS, type RecoveryAction, type StageFailure } from './failure.ts';
import { branchHead, defaultBranch, type Gh, type Job, readRepoFile } from './github.ts';
import { dig, str } from './json.ts';
import { type AuthMode, MODEL_NAME, parseAuthMode, parseRepoConfig, type RepoConfig } from './repo-config.ts';
import { isRecord, oneOf } from './util.ts';

export const SETUP_REPORT_VERSION = 1;
export const SETUP_REPORT_FILE = 'setup-report.json';
export const SETUP_FIXTURE_FILE = 'fixture.json';
// One artifact per run attempt: a rerun uploads next to the first attempt's, never over it.
export const setupReportArtifact = (runAttempt: number): string => `factory-setup-report-${runAttempt}`;
export const setupFixtureArtifact = (runAttempt: number): string => `factory-setup-fixture-${runAttempt}`;
export const SETUP_REPORT_MAX_BYTES = 64 * 1024;
// The probe job's fixed time limit; setup.yml's timeout-minutes is held to this by tests/workflows.test.ts.
export const PROBE_TIMEOUT_MINUTES = 5;

// The names of setup.yml's own steps, a contract with the report like FAILURE_STEPS: the jobs API lists a step's conclusion
// by name, and a step this file does not know is an unclassified failure.
export const SETUP_STEPS = {
  factoryRuntime: S.factoryRuntime,
  prepare: 'Prepare the setup run',
  // Each fails only for the one reason it names, after prepare has said so.
  refused: 'Setup verification refused to start',
  paused: 'The factory is paused',
  pinMismatch: 'Installed callers do not match this release',
  credentialMissing: 'Claude credential is not configured',
  probe: 'Probe the model',
  modelUnavailable: 'Model is unavailable',
  failed: 'Setup verification failed',
} as const;

export type SetupBinding = {
  repo: string;
  sourceSha: string;
  factorySha: string;
  configDigest: string;
  environmentDigest: string;
  models: string[];
  credentialUpdatedAt: string | null;
};

// Setup reuses a stage failure's category, code and step; the nonce is the attempt, and there is no stage but setup.
export type SetupFailure = Omit<StageFailure, 'stage' | 'attempt'> & { stage: 'setup'; attempt: string };

export type SetupReport = {
  version: typeof SETUP_REPORT_VERSION;
  nonce: string;
  runId: number;
  runAttempt: number;
  binding: SetupBinding;
  environment: 'passed' | 'failed';
  models: 'passed' | 'failed' | 'skipped';
  artifact: 'passed' | 'failed';
  failures: SetupFailure[];
  warnings: string[];
};

// ---- who may spend ----------------------------------------------------------------------------------------------------

// Whether this run may use model usage: the person who dispatched it (actor) and the person who started this attempt
// (triggering actor, who differs on a rerun by someone else) are one and the same configured queue user, and the dispatch
// opted in. Permission to dispatch a workflow is permission to run the environment, never to spend the subscription. The
// check is synchronous and by login: a permission level (@admin) is a lookup on GitHub, and never counts here.
export function authorizeProbe(actor: string, triggeringActor: string, roles: Roles, allowUsage: boolean): boolean {
  if (!allowUsage) return false;
  const who = actor.toLowerCase();
  if (isBot(who) || who !== triggeringActor.toLowerCase()) return false;
  return roles.queue.some((s) => 'login' in s && s.login.toLowerCase() === who);
}

// ---- prepare ----------------------------------------------------------------------------------------------------------

export type SetupRun = {
  nonce: string;
  eventName: string;
  ref: string;
  runAttempt: number;
  runId: number;
  actor: string;
  triggeringActor: string;
  authMode: string;
  allowUsage: boolean;
  // job.workflow_sha: the commit of the reusable workflow that is running.
  factorySha: string;
  // The caller's vars: a dispatch cannot set either.
  controlIssue: string | undefined;
  paused: string | undefined;
};

// install-not-frozen: the configuration is valid, but a version-2 environment's install is not the frozen one it promises (the
// dependency policy would reject every build, fix and verify run), so nothing is run. It is a reported failure with a real binding.
export type SetupOutcome = 'ready' | 'config-invalid' | 'install-not-frozen' | 'refused' | 'paused' | 'pin-mismatch';
// not-requested: the dispatch did not opt in, or there was no usable configuration to name models. unauthorized: it opted in,
// but the actor is not a configured queue user acting for themselves. authorized: the probe job may run.
export type Usage = 'not-requested' | 'authorized' | 'unauthorized';

export type SetupPrepared = {
  outcome: SetupOutcome;
  // Why a refusal refused, for the log. Never a report field.
  reason: string;
  defaultBranch: string;
  // null when the run was refused before there was anything to bind.
  binding: SetupBinding | null;
  environment: Environment | null;
  usage: Usage;
};

const SHA = /^[0-9a-f]{40}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const NONCE = /^[0-9a-f]{32}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

const refusal = (outcome: 'refused' | 'paused' | 'pin-mismatch', reason: string, branch = ''): SetupPrepared => ({ outcome, reason, defaultBranch: branch, binding: null, environment: null, usage: 'not-requested' });

// What GitHub says about this run, never an input: a first-hand workflow_dispatch by one person.
function whyRefused(run: SetupRun): string | null {
  if (run.eventName !== 'workflow_dispatch') return `a setup verification must be a workflow_dispatch run, not ${JSON.stringify(run.eventName)}`;
  const actor = run.actor.toLowerCase();
  if (actor === '') return 'the run has no actor';
  if (isBot(actor)) return 'a bot cannot run setup verification';
  // A rerun carries the original actor and the person who reran it. Someone else's rerun replays their request.
  if (actor !== run.triggeringActor.toLowerCase()) return 'the actor and the triggering actor differ; only the person who dispatched the run may rerun it';
  return null;
}

// The time the credential last changed, when GitHub says. A workflow token cannot read a secret's metadata (it answers
// 403), so this is null in practice and the CLI, which can, compares it itself; the attempt is made so that a token that
// can, wins. Never an invented value.
async function credentialUpdatedAt(gh: Gh): Promise<string | null> {
  try {
    const at = str(dig(await gh.call('GET', `/repos/${gh.repo}/actions/secrets/${AI_SECRET}`), 'updated_at'));
    return ISO.test(at) ? at : null;
  } catch {
    return null;
  }
}

type ControlReader = (gh: Gh, key: string) => Promise<ControlState>;

// Decides whether this run starts, and what it is bound to. A refusal (a request that is not a dispatch on the default
// branch, a pause, callers that are not one release) is an outcome; a guard that could not tell (an unreadable control, an
// unreadable default branch) throws, which fails the job. The default branch's head is resolved here, once: the
// configuration and the callers are read at that commit, and every later job works on it.
export async function prepareSetup(gh: Gh, key: string, run: SetupRun, readControlFn: ControlReader = (g, k) => readControl(g, k, run.controlIssue)): Promise<SetupPrepared> {
  const bad = whyRefused(run);
  if (bad !== null) return refusal('refused', bad);
  const branch = await defaultBranch(gh);
  if (branch === '') throw new Error('GitHub did not name the default branch');
  if (run.ref !== `refs/heads/${branch}`) return refusal('refused', `the run is on ${JSON.stringify(run.ref)}, not the default branch`, branch);

  try {
    await checkControl({ gh, key, readControl: readControlFn, captured: run.paused });
  } catch (err) {
    if (err instanceof ControlBlocked && err.reason === 'paused') return refusal('paused', err.message, branch);
    throw err;
  }

  const sourceSha = await branchHead(gh, branch);
  if (sourceSha === null || !SHA.test(sourceSha)) throw new Error(`the default branch ${branch} has no commit this run can resolve`);
  try {
    await checkPins(gh, sourceSha, run.factorySha, { requireSetup: true });
  } catch (err) {
    if (err instanceof ControlBlocked && (err.reason === 'pin-mismatch' || err.reason === 'pin-unreadable')) return refusal('pin-mismatch', err.message, branch);
    throw err;
  }

  const derived = deriveSetup(await readRepoFile(gh, CONFIG_PATH, sourceSha), parseAuthMode(run.authMode), { repo: gh.repo, sourceSha, factorySha: run.factorySha, credentialUpdatedAt: await credentialUpdatedAt(gh) });
  if (derived.outcome === 'config-invalid') return { outcome: 'config-invalid', reason: derived.reason, defaultBranch: branch, binding: derived.binding, environment: null, usage: 'not-requested' };
  const { binding, environment, config } = derived;
  // Before anything is installed or any model probed: a version-2 install that is not frozen fails verification outright.
  const frozen = checkInstallPolicy(environment);
  if (!frozen.ok) return { outcome: 'install-not-frozen', reason: frozen.reason, defaultBranch: branch, binding, environment, usage: 'not-requested' };
  const usage: Usage = !run.allowUsage ? 'not-requested' : authorizeProbe(run.actor, run.triggeringActor, config.roles, true) ? 'authorized' : 'unauthorized';
  return { outcome: 'ready', reason: '', defaultBranch: branch, binding, environment, usage };
}

// What the default branch's factory.json means for setup, from the file's text at one commit: the binding the evidence
// carries, the environment, the parsed configuration. The one derivation: prepare uses it to fix the binding, and the CLI
// uses it to compute the binding it requires of a report, so the two can only differ by what they were given. A missing
// file has an empty config digest, an unparseable one the digest of its text, an invalid one the digest of its canonical
// JSON; an empty environment digest can never equal a real one.
export type DerivedSetup =
  | { outcome: 'config-invalid'; reason: string; binding: SetupBinding }
  | { outcome: 'ready'; binding: SetupBinding; environment: Environment; config: RepoConfig };

export function deriveSetup(text: string | null, authMode: AuthMode, base: Pick<SetupBinding, 'repo' | 'sourceSha' | 'factorySha' | 'credentialUpdatedAt'>): DerivedSetup {
  const invalid = (configDigest: string, reason: string): DerivedSetup => ({ outcome: 'config-invalid', reason, binding: { ...base, configDigest, environmentDigest: '', models: [] } });
  if (text === null) return invalid('', `${CONFIG_PATH} is missing on the default branch`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return invalid(sha256(text), `${CONFIG_PATH} is not valid JSON`);
  }
  const configDigest = sha256(canonicalJson(raw));
  let config: RepoConfig;
  try {
    config = parseRepoConfig(raw, authMode);
  } catch (err) {
    if (err instanceof ConfigError) return invalid(configDigest, err.message);
    throw err;
  }
  const environment = normalizeEnvironment(config);
  const models = [...new Set(Object.values(config.models))].sort();
  return { outcome: 'ready', binding: { ...base, configDigest, environmentDigest: environmentDigest(environment), models }, environment, config };
}

// The job outputs of the prepare job. Every value is one line (a newline would write another output).
export function setupOutputs(p: SetupPrepared): Record<string, string> {
  const out: Record<string, string> = {
    outcome: p.outcome,
    ready: p.outcome === 'ready' ? 'true' : 'false',
    // A fixture goes out whenever there is a commit to bind it to, so even an invalid configuration is a verifiable report.
    fixture: p.binding ? 'true' : 'false',
    usage: p.usage,
    probe: p.outcome === 'ready' && p.usage === 'authorized' ? 'true' : 'false',
    'default-branch': p.defaultBranch,
    'source-sha': p.binding?.sourceSha ?? '',
    'config-digest': p.binding?.configDigest ?? '',
    'credential-updated-at': p.binding?.credentialUpdatedAt ?? '',
    models: JSON.stringify(p.binding?.models ?? []),
    node: p.environment?.runtimes.node ?? '',
    python: p.environment?.runtimes.python ?? '',
    environment: p.environment ? canonicalJson(p.environment) : '',
    'environment-digest': p.binding?.environmentDigest ?? '',
    // The environment job runs where verify will: the repository's own runner.
    runner: p.environment ? runnerLabel(p.environment) : RUNNER_LABELS.ubuntu,
  };
  for (const [k, v] of Object.entries(out)) if (/[\r\n]/.test(v)) throw new Error(`the ${k} output has a line break`);
  return out;
}

// The harmless file that crosses the artifact path (spec section 4): prepare uploads it, the report job downloads it and
// compares it with what it can compute itself. It proves the plumbing, which a report that could not be transferred would
// not have. It says nothing a sandbox could forge: no sandbox is involved in either end.
export function setupFixture(p: { nonce: string; runId: number; runAttempt: number; sourceSha: string }): string {
  return canonicalJson({ purpose: 'factory-setup-fixture', version: 1, nonce: p.nonce, runId: p.runId, runAttempt: p.runAttempt, sourceSha: p.sourceSha });
}

// ---- the report -------------------------------------------------------------------------------------------------------

type Spec = { category: StageFailure['category']; status: StageFailure['status']; recovery: RecoveryAction; summary: string };
const spec = (category: Spec['category'], recovery: RecoveryAction, summary: string): Spec => ({ category, status: 'failed', recovery, summary });

// Every code a report can carry. The summary is the factory's, by code; nothing from a run is copied in. Nothing here is
// retried by the factory: a person runs setup verification again.
const CODES = {
  'config-invalid': spec('environment', 'fix-environment', "The default branch's .github/factory.json is missing or invalid, so nothing was run."),
  'install-not-frozen': spec('environment', 'fix-environment', "Configuration version 2 needs a frozen install, and the default branch's install command is not one, so nothing was run."),
  'runner-setup': spec('infrastructure', 'inspect-run', 'The runner failed to set a job up; run setup verification again.'),
  'runtime-setup': spec('environment', 'fix-environment', 'Setting up the language runtime failed.'),
  'sandbox-install': spec('environment', 'fix-environment', 'Installing the sandbox failed before any check ran.'),
  install: spec('environment', 'fix-environment', 'Dependency installation failed on the default branch before any check ran.'),
  'typecheck-failed': spec('tests', 'fix-environment', 'The configured typecheck fails on the default branch itself.'),
  'lint-failed': spec('tests', 'fix-environment', 'The configured lint fails on the default branch itself.'),
  'tests-failed': spec('tests', 'fix-environment', 'The configured tests fail on the default branch itself.'),
  'environment-timeout': spec('environment', 'fix-environment', 'The environment job ran out of time before its checks finished.'),
  'probe-unauthorized': spec('authentication', 'inspect-run', 'Model usage was requested by someone who is not a configured queue user; ask one to run the model probe.'),
  'credential-missing': spec('authentication', 'renew-credential', 'The Claude credential is not configured for this repository.'),
  'credential-refused': spec('authentication', 'renew-credential', 'Claude refused the credential before its first model call.'),
  'usage-limit': spec('infrastructure', 'inspect-run', "The Claude subscription's usage limit was reached; run the model probe again later."),
  'model-unavailable': spec('environment', 'fix-environment', 'A model named in factory.json is not available to this credential.'),
  'probe-timeout': spec('infrastructure', 'inspect-run', 'A model probe ran out of its five minutes without an answer.'),
  'probe-failed': spec('unknown', 'inspect-run', 'A model probe failed for a reason the factory cannot classify.'),
  'artifact-invalid': spec('output-contract', 'inspect-run', 'The fixture that crossed the artifact path was missing or not the one prepare wrote.'),
  'step-failed': spec('unknown', 'inspect-run', 'A step failed that the factory does not classify.'),
  'no-result': spec('unknown', 'inspect-run', 'A job ended without a result the factory can verify.'),
} as const satisfies Record<string, Spec>;
export type SetupCode = keyof typeof CODES;
const isCode = (v: unknown): v is SetupCode => typeof v === 'string' && Object.hasOwn(CODES, v);

type Identity = { nonce: string; runId: number; runAttempt: number; sourceSha: string };
function failure(code: SetupCode, id: Identity, failedStep = ''): SetupFailure {
  const s: Spec = CODES[code];
  return { version: FAILURE_VERSION, stage: 'setup', attempt: id.nonce, runId: id.runId, runAttempt: id.runAttempt, sourceSha: id.sourceSha, status: s.status, category: s.category, code, failedStep: clean(failedStep, 80), retryable: false, summary: s.summary, recoveryAction: s.recovery };
}

export type JobResult = 'success' | 'failure' | 'cancelled' | 'skipped';
export const JOB_RESULTS: readonly JobResult[] = ['success', 'failure', 'cancelled', 'skipped'];

export type ReportInput = {
  nonce: string;
  runId: number;
  runAttempt: number;
  // prepare's immutable outputs. outcome is ready, config-invalid or install-not-frozen: a refused run has no report.
  prepare: { outcome: 'ready' | 'config-invalid' | 'install-not-frozen'; binding: SetupBinding; environment: Environment | null; usage: Usage };
  // needs.<job>.result: the workflow's own account of the jobs.
  results: { environment: JobResult; probe: JobResult };
  // The run's jobs and steps from the jobs API.
  jobs: readonly Job[];
  fixture: { expected: string; actual: string | null };
};

const lastSegment = (name: string): string => name.split(' / ').pop() ?? name;
const failedSteps = (j: Job): string[] => (j.steps ?? []).filter((s) => s.conclusion === 'failure').map((s) => s.name);

const ENVIRONMENT_RULES: Readonly<Record<string, SetupCode>> = {
  'Set up job': 'runner-setup',
  [S.factoryRuntime]: 'runtime-setup',
  [S.locateRuntime]: 'runtime-setup',
  [S.setupNode]: 'runtime-setup',
  [S.setupPython]: 'runtime-setup',
  [S.sandbox]: 'sandbox-install',
  [S.install]: 'install',
  [S.typecheck]: 'typecheck-failed',
  [S.lint]: 'lint-failed',
  [S.test]: 'tests-failed',
};
// The steps that fail only for the one reason they name come first: the probe step itself fails too in those cases.
const PROBE_SPECIFIC: readonly [string, SetupCode][] = [
  [SETUP_STEPS.credentialMissing, 'credential-missing'],
  [CREDENTIAL_STEP, 'credential-refused'],
  [LIMIT_STEP, 'usage-limit'],
  [SETUP_STEPS.modelUnavailable, 'model-unavailable'],
];
const PROBE_RULES: Readonly<Record<string, SetupCode>> = { 'Set up job': 'runner-setup', [SETUP_STEPS.probe]: 'probe-failed' };

function environmentFailure(result: JobResult, jobs: readonly Job[], id: Identity): SetupFailure | null {
  if (result === 'success') return null;
  if (result === 'cancelled') return failure('environment-timeout', id);
  if (result !== 'failure') return failure('no-result', id, 'environment');
  const job = jobs.find((j) => lastSegment(j.name) === 'environment');
  const step = job ? failedSteps(job)[0] : undefined;
  if (step === undefined) return failure('no-result', id, 'environment');
  return failure(ENVIRONMENT_RULES[step] ?? 'step-failed', id, step);
}

function probeFailures(result: JobResult, jobs: readonly Job[], id: Identity): SetupFailure[] {
  if (result === 'success') return [];
  if (result === 'skipped') return [failure('no-result', id, SETUP_STEPS.probe)];
  const out: SetupFailure[] = [];
  for (const j of jobs) {
    const m = /^probe(?: \((.+)\))?$/.exec(lastSegment(j.name));
    if (!m) continue;
    const at = (step: string) => (m[1] ? `${step} (${m[1]})` : step);
    if (j.conclusion === 'cancelled') out.push(failure('probe-timeout', id, at(SETUP_STEPS.probe)));
    else if (j.conclusion === 'failure') {
      const failed = failedSteps(j);
      const specific = PROBE_SPECIFIC.find(([step]) => failed.includes(step));
      if (specific) out.push(failure(specific[1], id, at(specific[0])));
      else {
        const step = failed[0];
        out.push(step === undefined ? failure('no-result', id, at(SETUP_STEPS.probe)) : failure(PROBE_RULES[step] ?? 'step-failed', id, at(step)));
      }
    }
  }
  if (out.length > 0) return out;
  // The workflow says the probe did not pass but no leg says why. A cancelled job in a run that still reached the report
  // is one that timed out (a cancelled run does not report); anything else is a result nobody can verify.
  return [failure(result === 'cancelled' ? 'probe-timeout' : 'no-result', id, SETUP_STEPS.probe)];
}

// The report, from nothing a command could have written: prepare's binding, the workflow's own job results and the jobs
// API's step conclusions, and one fixture compared with what the factory can compute itself.
export function buildSetupReport(input: ReportInput): SetupReport {
  const { binding } = input.prepare;
  const id: Identity = { nonce: input.nonce, runId: input.runId, runAttempt: input.runAttempt, sourceSha: binding.sourceSha };
  const failures: SetupFailure[] = [];
  const warnings: string[] = [];

  let environment: SetupReport['environment'] = 'passed';
  if (input.prepare.outcome === 'config-invalid') {
    environment = 'failed';
    failures.push(failure('config-invalid', id, SETUP_STEPS.prepare));
  } else if (input.prepare.outcome === 'install-not-frozen') {
    // The environment job never ran (prepare did not release it), so its skipped result says nothing.
    environment = 'failed';
    failures.push(failure('install-not-frozen', id, SETUP_STEPS.prepare));
    // What makes the install not frozen, so that the person who reads the report can fix it without reading a log.
    if (input.prepare.environment) warnings.push(...environmentWarnings(input.prepare.environment));
  } else {
    const failed = environmentFailure(input.results.environment, input.jobs, id);
    if (failed) {
      environment = 'failed';
      failures.push(failed);
    }
    if (input.prepare.environment) warnings.push(...environmentWarnings(input.prepare.environment));
  }

  let models: SetupReport['models'] = 'skipped';
  const { usage } = input.prepare;
  if (input.prepare.outcome === 'ready' && usage === 'authorized') {
    const failed = probeFailures(input.results.probe, input.jobs, id);
    models = failed.length === 0 ? 'passed' : 'failed';
    failures.push(...failed);
  } else if (usage === 'unauthorized') {
    failures.push(failure('probe-unauthorized', id, 'Authorize the model probe'));
    warnings.push('Model access was not verified: the person who ran this is not a configured queue user, who alone may spend model usage.');
  } else if (input.prepare.outcome === 'ready') {
    warnings.push('Model access was not verified: this run did not opt in to model usage (allow_model_usage).');
  }

  let artifact: SetupReport['artifact'] = 'passed';
  if (input.fixture.actual === null || input.fixture.actual !== input.fixture.expected) {
    artifact = 'failed';
    failures.push(failure('artifact-invalid', id, 'Transfer the fixture'));
  }

  const seen = new Set<string>();
  const unique = failures.filter((f) => !seen.has(`${f.code}|${f.failedStep}`) && seen.add(`${f.code}|${f.failedStep}`));
  return { version: SETUP_REPORT_VERSION, nonce: input.nonce, runId: input.runId, runAttempt: input.runAttempt, binding, environment, models, artifact, failures: unique.slice(0, 16), warnings: warnings.map((w) => clean(w, 300)).slice(0, 8) };
}

// ---- the CLI's reader -------------------------------------------------------------------------------------------------

// A function declaration, so that a call narrows what follows it.
function bad(what: string): never {
  throw new Error(`the setup report is malformed: ${what}`);
}
const exact = (o: Record<string, unknown>, allowed: readonly string[], where: string): void => {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) bad(`${where} has an unknown field ${JSON.stringify(k)}`);
  for (const k of allowed) if (!(k in o)) bad(`${where} is missing ${JSON.stringify(k)}`);
};
const whole = (v: unknown, what: string, min = 0): number => (typeof v === 'number' && Number.isSafeInteger(v) && v >= min ? v : bad(`${what} is not a whole number`));
const sha = (v: unknown, what: string): string => (typeof v === 'string' && SHA.test(v) ? v : bad(`${what} is not a commit SHA`));
const digest = (v: unknown, what: string): string => (typeof v === 'string' && (v === '' || DIGEST.test(v)) ? v : bad(`${what} is not a digest`));

function parseBinding(raw: unknown): SetupBinding {
  if (!isRecord(raw)) return bad('binding is not an object');
  exact(raw, ['repo', 'sourceSha', 'factorySha', 'configDigest', 'environmentDigest', 'models', 'credentialUpdatedAt'], 'binding');
  if (typeof raw.repo !== 'string' || !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(raw.repo)) bad('repo is not an owner/repo');
  if (!Array.isArray(raw.models) || raw.models.length > 8 || !raw.models.every((m) => typeof m === 'string' && MODEL_NAME.test(m))) bad('models is not a short list of model names');
  if (raw.credentialUpdatedAt !== null && !(typeof raw.credentialUpdatedAt === 'string' && ISO.test(raw.credentialUpdatedAt))) bad('credentialUpdatedAt is not a timestamp or null');
  return {
    repo: String(raw.repo),
    sourceSha: sha(raw.sourceSha, 'sourceSha'),
    factorySha: sha(raw.factorySha, 'factorySha'),
    configDigest: digest(raw.configDigest, 'configDigest'),
    environmentDigest: digest(raw.environmentDigest, 'environmentDigest'),
    models: (raw.models as string[]).slice(),
    credentialUpdatedAt: raw.credentialUpdatedAt as string | null,
  };
}

function parseSetupFailure(raw: unknown): SetupFailure {
  if (!isRecord(raw)) return bad('a failure is not an object');
  exact(raw, ['version', 'stage', 'attempt', 'runId', 'runAttempt', 'sourceSha', 'status', 'category', 'code', 'failedStep', 'retryable', 'summary', 'recoveryAction'], 'a failure');
  if (raw.version !== FAILURE_VERSION || raw.stage !== 'setup') bad('a failure is not a setup failure of this version');
  if (typeof raw.attempt !== 'string' || !(raw.attempt === '' || NONCE.test(raw.attempt))) bad('a failure attempt is not a nonce');
  if (!oneOf(FAILURE_STATUSES, raw.status) || !oneOf(FAILURE_CATEGORIES, raw.category) || !oneOf(RECOVERY_ACTIONS, raw.recoveryAction)) bad('a failure has an unknown status, category or recovery action');
  if (!isCode(raw.code)) bad(`a failure has an unknown code ${JSON.stringify(raw.code)}`);
  if (typeof raw.failedStep !== 'string' || raw.failedStep.length > 80 || typeof raw.summary !== 'string' || raw.summary.length === 0 || raw.summary.length > 200 || typeof raw.retryable !== 'boolean') bad('a failure has a malformed step, summary or retry flag');
  return {
    version: FAILURE_VERSION,
    stage: 'setup',
    attempt: String(raw.attempt),
    runId: whole(raw.runId, 'a failure runId'),
    runAttempt: whole(raw.runAttempt, 'a failure runAttempt', 1),
    sourceSha: sha(raw.sourceSha, 'a failure sourceSha'),
    status: raw.status as SetupFailure['status'],
    category: raw.category as SetupFailure['category'],
    code: String(raw.code),
    failedStep: String(raw.failedStep),
    retryable: raw.retryable,
    summary: String(raw.summary),
    recoveryAction: raw.recoveryAction as RecoveryAction,
  };
}

// The CLI's strict reader of the artifact's bytes: it refuses anything it does not recognise. Whether the report is the
// evidence of THIS run is decided by the caller from the run's own metadata, never by what the report says about itself.
export function parseSetupReport(bytes: string): SetupReport {
  if (bytes.length > SETUP_REPORT_MAX_BYTES) bad('it is larger than the limit');
  let raw: unknown;
  try {
    raw = JSON.parse(bytes);
  } catch {
    return bad('it is not JSON');
  }
  if (!isRecord(raw)) return bad('it is not an object');
  exact(raw, ['version', 'nonce', 'runId', 'runAttempt', 'binding', 'environment', 'models', 'artifact', 'failures', 'warnings'], 'the report');
  if (raw.version !== SETUP_REPORT_VERSION) bad(`version ${JSON.stringify(raw.version)} is not ${SETUP_REPORT_VERSION}`);
  if (typeof raw.nonce !== 'string' || !(raw.nonce === '' || NONCE.test(raw.nonce))) bad('nonce is malformed');
  if (!oneOf(['passed', 'failed'] as const, raw.environment) || !oneOf(['passed', 'failed', 'skipped'] as const, raw.models) || !oneOf(['passed', 'failed'] as const, raw.artifact)) bad('an axis has an unknown status');
  if (!Array.isArray(raw.failures) || raw.failures.length > 16 || !Array.isArray(raw.warnings) || raw.warnings.length > 8) bad('failures or warnings is not a short list');
  const warnings = raw.warnings.map((w) => (typeof w === 'string' && w.length <= 300 ? w : bad('a warning is not a short string')));
  const failures = raw.failures.map(parseSetupFailure);
  const report: SetupReport = {
    version: SETUP_REPORT_VERSION,
    nonce: String(raw.nonce),
    runId: whole(raw.runId, 'runId'),
    runAttempt: whole(raw.runAttempt, 'runAttempt', 1),
    binding: parseBinding(raw.binding),
    environment: raw.environment as SetupReport['environment'],
    models: raw.models as SetupReport['models'],
    artifact: raw.artifact as SetupReport['artifact'],
    failures,
    warnings,
  };
  // A report cannot claim a failed axis without a failure that says so, nor a full pass beside one.
  const failedAxis = report.environment === 'failed' || report.models === 'failed' || report.artifact === 'failed';
  if (failedAxis && failures.length === 0) bad('an axis failed but no failure says why');
  if (!failedAxis && failures.length > 0 && report.environment === 'passed' && report.models === 'passed' && report.artifact === 'passed') bad('every axis passed but failures are listed');
  return report;
}
