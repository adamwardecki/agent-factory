// `verify-setup` and the readiness it feeds (spec section 4). The CLI starts the setup workflow, waits for it, and believes
// what comes back only as far as the run's own metadata vouches for it: the workflow file, the repository, the default
// branch, the person, the attempt, the title's nonce (cli/control.ts does the same for the control workflow, with the same
// code). The report an artifact holds is never believed because of what it says about itself.
//
// Readiness (cli/readiness.ts) is then derived from three things the CLI knows first-hand: the binding it computes itself
// from the repository as it is now, the newest setup run's validated report, and the repository's own facts (a pending
// installation, a pause, the credential, dry run). Nothing here writes to the repository except the one dispatch, and
// nothing enables live mode.

import { CONFIG_PATH, isDryRun, isPaused, STAGE_WORKFLOW_PATH } from '../router/config.ts';
import { PAUSE_VARIABLE } from '../router/control.ts';
import { NONCE } from '../router/control-report.ts';
import { branchHead, defaultBranch, GitHubError, readRepoFile, runJobs } from '../router/github.ts';
import { dig, num, rows, str } from '../router/json.ts';
import { parseAuthMode } from '../router/repo-config.ts';
import { deriveSetup, parseSetupReport, SETUP_REPORT_FILE, SETUP_REPORT_MAX_BYTES, SETUP_STEPS, type SetupReport, setupReportArtifact } from '../router/setup-verification.ts';
import { errorText } from '../router/util.ts';
import { SETUP_CALLER } from '../scripts/render-callers.ts';
import { awaitRun, type ControlEnv, ControlRunError, dispatchRun, installedPins, type RunExpectation, readRunArtifact, realControlEnv, wrongRun } from './control.ts';
import type { Host } from './host.ts';
import { type AdviceContext, adviceFor, evaluateReadiness, type Readiness, type ReadinessInput } from './readiness.ts';
import { aiSecretRead, getVariable, INSTALL_BRANCH, openPullFrom, secretInfo } from './repo.ts';

export const SETUP_WORKFLOW_PATH = `.github/workflows/${SETUP_CALLER}`;
const TITLE = /^factory-setup ([0-9a-f]{32})$/;
const DRY_RUN_VARIABLE = 'FACTORY_DRY_RUN';

// ---- one run's evidence -----------------------------------------------------------------------------------------------------

// What a finished setup run is, for deciding readiness: the validated report (null when there is none a person should
// believe), when the run began and finished, and why there is no report when there is none.
export type Evidence = {
  runUrl: string;
  report: SetupReport | null;
  conclusion: string | null;
  // The run's own times: the attempt's start (what a credential change is compared with) and its completion.
  startedAt: string | null;
  completedAt: string | null;
  // Whether Actions still retains the report's artifact. False when it is missing, expired or not believed.
  artifactAvailable: boolean;
  // Why there is no usable report, one line.
  note: string | null;
  // A run that refused to start has no report: the name of the step that failed, from the jobs API.
  refusedAt: string | null;
};

// Reading secrets and variables needs administration access; a configured queue user who can write but not administer is who
// the spec has run the model probe. What such a person cannot read is unknown, and said so, never guessed: the evidence is
// then at most partial. Any other failure is a failure.
async function readable<T>(read: () => Promise<T>, unknown: T, note: string, notes: string[]): Promise<T> {
  try {
    return await read();
  } catch (err) {
    if (!(err instanceof GitHubError && err.status === 403)) throw err;
    notes.push(note);
    return unknown;
  }
}

const REFUSED: Record<string, string> = {
  [SETUP_STEPS.paused]: 'the factory is paused; resume it (into dry run) before verifying',
  [SETUP_STEPS.refused]: 'the run was refused: it was not a first-hand dispatch on the default branch by one person',
  [SETUP_STEPS.pinMismatch]: 'the installed callers do not all pin the running factory commit; run `upgrade` to bring them to one release',
};

// The name of the step that failed in a run that produced no report, from the jobs API; null when it cannot be told.
async function failedStep(h: Host, id: number): Promise<string | null> {
  try {
    for (const job of await runJobs(h.gh, id)) for (const step of job.steps ?? []) if (step.conclusion === 'failure') return step.name;
  } catch (err) {
    if (!(err instanceof GitHubError)) throw err;
  }
  return null;
}

const cleanReport = (r: SetupReport): boolean => r.failures.length === 0 && r.environment === 'passed' && r.artifact === 'passed' && r.models !== 'failed';

// The evidence a completed run holds. The run's metadata decides whether the report is this run's; throws ControlRunError
// when the artifact is there and cannot be believed. A run with no report (refused, cancelled) is evidence of that, not an error.
async function runEvidence(h: Host, run: unknown): Promise<Evidence> {
  const id = num(dig(run, 'id'));
  const attempt = num(dig(run, 'run_attempt'));
  const url = `https://github.com/${h.gh.repo}/actions/runs/${id}`;
  if (id === null || attempt === null) throw new ControlRunError('invalid', 'the run has no id or attempt', url);
  const nonce = TITLE.exec(str(dig(run, 'display_title')))?.[1] ?? '';
  const conclusion = str(dig(run, 'conclusion')) || null;
  const completedAt = str(dig(run, 'updated_at')) || null;
  const startedAt = str(dig(run, 'run_started_at')) || str(dig(run, 'created_at')) || null;
  const base = { runUrl: url, conclusion, startedAt, completedAt, refusedAt: null as string | null };
  if (conclusion !== 'success' && conclusion !== 'failure') return { ...base, report: null, artifactAvailable: false, note: `the run concluded ${JSON.stringify(conclusion)}, so it left no report to believe` };

  const text = await readRunArtifact(h, id, url, { name: setupReportArtifact(attempt), file: SETUP_REPORT_FILE, maxBytes: SETUP_REPORT_MAX_BYTES, zipMaxBytes: SETUP_REPORT_MAX_BYTES, exclusive: false, optional: true });
  if (text === null) {
    if (conclusion === 'success') throw new ControlRunError('invalid', `the run succeeded but uploaded no ${setupReportArtifact(attempt)} artifact`, url);
    const step = await failedStep(h, id);
    const why = step === null ? 'the failed step could not be read' : (REFUSED[step] ?? `it failed at the step ${JSON.stringify(step)}`);
    return { ...base, refusedAt: step, report: null, artifactAvailable: false, note: `the run left no report (${why})` };
  }
  let report: SetupReport;
  try {
    report = parseSetupReport(text);
  } catch (err) {
    throw new ControlRunError('invalid', errorText(err).split('\n')[0] ?? 'unreadable report', url);
  }
  // The run and the report must agree on which run this is. Nothing the report says about itself counts for more.
  const wrong = [
    report.nonce !== nonce && 'its nonce is not the run\'s title\'s',
    report.runId !== id && 'it names another run',
    report.runAttempt !== attempt && `it names run attempt ${report.runAttempt}, not this run's ${attempt}`,
    report.binding.repo !== h.gh.repo && 'it is for another repository',
    report.failures.some((f) => f.runId !== id || f.runAttempt !== attempt || f.attempt !== nonce) && 'a failure it lists names another run',
    // A report that lists a failure leaves the run red, and a run with none is green: anything else is not what the workflow wrote.
    cleanReport(report) !== (conclusion === 'success') && `its findings (${cleanReport(report) ? 'none' : 'a failure'}) disagree with the run's conclusion ${JSON.stringify(conclusion)}`,
  ].filter((m): m is string => typeof m === 'string');
  if (wrong.length > 0) throw new ControlRunError('invalid', `the report does not match its run: ${wrong.join('; ')}`, url);
  return { ...base, report, artifactAvailable: true, note: null };
}

// ---- dispatching ------------------------------------------------------------------------------------------------------------

export type VerifyOptions = { allowModelUsage: boolean; wait: boolean };
export type VerifyResult = {
  runUrl: string;
  // The verified report; null when the run left none (it was refused or cancelled), and when it was not waited for.
  report: SetupReport | null;
  // What the run is, once it finished: its conclusion, times and the reason there is no report.
  evidence: Evidence | null;
  // The run was dispatched and not waited for (--no-wait).
  pending: boolean;
};

// Starts a setup verification of the default branch and, unless told not to, waits for it. It dispatches the one workflow with
// the one nonce; it holds no authority over the result, which is whatever the run's own metadata and report vouch for.
export async function verifySetup(h: Host, o: VerifyOptions, env: ControlEnv = realControlEnv()): Promise<VerifyResult> {
  // The workflow refuses while paused. Say so first rather than spend a run on it.
  // A caller who cannot read variables is told by the workflow itself, which refuses while paused.
  const paused = await readable(() => getVariable(h.gh, PAUSE_VARIABLE), null, '', []);
  if (isPaused(paused ?? undefined)) throw new ControlRunError('refused', `${PAUSE_VARIABLE} is ${JSON.stringify(paused)}: a paused factory refuses setup verification; resume it first (into dry run if it was live)`);
  const nonce = env.nonce();
  if (!NONCE.test(nonce)) throw new Error('the nonce is not 128 bits of hex');
  const d = await dispatchRun(h, { workflow: SETUP_CALLER, path: SETUP_WORKFLOW_PATH, title: `factory-setup ${nonce}`, inputs: { nonce, allow_model_usage: o.allowModelUsage ? 'true' : 'false' } }, env);
  if (!o.wait) return { runUrl: d.url, report: null, evidence: null, pending: true };
  const run = await awaitRun(h, d, env, env.setupFinishMs ?? env.finishMs);
  const evidence = await runEvidence(h, run);
  return { runUrl: d.url, report: evidence.report, evidence, pending: false };
}

// ---- the evidence on record -------------------------------------------------------------------------------------------------

const startOf = (run: unknown): number => {
  const t = Date.parse(str(dig(run, 'run_started_at')) || str(dig(run, 'created_at')));
  return Number.isNaN(t) ? 0 : t;
};

// The newest finished setup run of the default branch that is plausibly the factory's own, and what it holds. Newest by
// when its attempt started (not by when it finished: a run queued behind others finishes late), then by attempt. Never an older
// run in its place: if the newest left nothing to believe, there is nothing to believe. null: no setup run is on record.
// A run that is not one person's own dispatch of the setup workflow on the default branch is not a candidate at all.
export async function latestEvidence(h: Host, base: string): Promise<Evidence | null> {
  const listed = rows(dig(await h.gh.call('GET', `/repos/${h.gh.repo}/actions/workflows/${SETUP_CALLER}/runs?event=workflow_dispatch&branch=${encodeURIComponent(base)}&status=completed&per_page=30`), 'workflow_runs'));
  const want: RunExpectation = { path: SETUP_WORKFLOW_PATH, base, title: TITLE, login: null, attempt: null, since: null };
  const candidates = listed.filter((r) => dig(r, 'status') === 'completed' && wrongRun(r, h, want) === null);
  candidates.sort((a, b) => startOf(b) - startOf(a) || (num(dig(b, 'run_attempt')) ?? 0) - (num(dig(a, 'run_attempt')) ?? 0) || (num(dig(b, 'id')) ?? 0) - (num(dig(a, 'id')) ?? 0));
  const newest = candidates[0];
  if (newest === undefined) return null;
  try {
    return await runEvidence(h, newest);
  } catch (err) {
    if (!(err instanceof ControlRunError)) throw err;
    return { runUrl: err.runUrl ?? '', report: null, conclusion: str(dig(newest, 'conclusion')) || null, startedAt: str(dig(newest, 'run_started_at')) || str(dig(newest, 'created_at')) || null, completedAt: str(dig(newest, 'updated_at')) || null, artifactAvailable: false, note: `the newest setup run's report is not believed: ${err.message}`, refusedAt: null };
  }
}

// ---- the binding and the repository's facts, first-hand -------------------------------------------------------------------

export type Current = {
  base: string;
  binding: ReadinessInput['binding'];
  installationPending: boolean;
  configErrors: string[];
  credentialPresent: boolean;
  // The secret the installed stage caller passes as the AI credential (a release from before the rename reads the old name).
  aiSecret: string;
  // Things a person should know that are not a state of their own (a caller that is missing, callers on different releases).
  notes: string[];
};

// What the CLI knows of the repository now, from the default branch's head, computed the way the workflow's prepare does it
// (deriveSetup is the one derivation). The pinned release is the commit every installed caller pins; callers that disagree,
// or that cannot be read, leave it empty, which no report's binding equals.
export async function currentSetup(h: Host): Promise<Current> {
  const base = await defaultBranch(h.gh);
  const sourceSha = (await branchHead(h.gh, base)) ?? '';
  const notes: string[] = [];
  const pins = await installedPins(h, sourceSha || base);
  const missing = pins.filter((p) => p.sha === null);
  for (const m of missing) notes.push(`${m.path} is missing on ${base} or pins no factory commit`);
  const shas = new Set(pins.flatMap((p) => (p.sha === null ? [] : [p.sha])));
  let factorySha = '';
  if (missing.length === 0 && shas.size === 1) factorySha = [...shas][0] ?? '';
  else if (shas.size > 1) notes.push(`the installed callers pin different factory commits (${[...shas].map((s) => s.slice(0, 7)).join(', ')}); run \`upgrade\` to bring them to one release`);

  // Unreadable secrets: present is assumed so that the evidence can still be read (the probe itself shows whether the
  // credential works), and the unknown timestamp caps what the evidence can be at partial.
  const aiSecret = aiSecretRead(await readRepoFile(h.gh, STAGE_WORKFLOW_PATH, sourceSha || base));
  const credential = await readable(() => secretInfo(h.gh, aiSecret), { present: true, updatedAt: null }, 'the repository\'s secrets cannot be read (that needs administration access), so whether the credential is configured and when it last changed are unknown: the evidence can be no more than partial', notes);
  const text = sourceSha === '' ? null : await readRepoFile(h.gh, CONFIG_PATH, sourceSha);
  const derived = deriveSetup(text, parseAuthMode(''), { repo: h.gh.repo, sourceSha, factorySha, credentialUpdatedAt: credential.updatedAt });
  const prOpen = (await openPullFrom(h.gh, INSTALL_BRANCH)) !== null;
  // A configuration or caller that is not on the default branch is an installation that has not landed; one that is there
  // and wrong is a configuration problem.
  const installationPending = prOpen || text === null || missing.length > 0;
  const configErrors = text !== null && derived.outcome === 'config-invalid' ? [derived.reason] : [];
  if (prOpen) notes.push(`the install pull request from ${INSTALL_BRANCH} is open and not merged`);
  return { base, binding: derived.binding, installationPending, configErrors, credentialPresent: credential.present, aiSecret, notes };
}

export type Assessment = {
  readiness: Readiness;
  input: ReadinessInput;
  evidence: Evidence | null;
  notes: string[];
  advice: AdviceContext;
};

// The readiness of the repository now. `evidence` supplies the evidence of a run the caller has just verified; otherwise
// the newest setup run on record is read. `paused` adds a pause the caller knows from the signed record (status does); the
// FACTORY_PAUSED variable is always read. A history that cannot be read is no evidence, said so in the notes, never an error.
export async function assessReadiness(h: Host, env: Pick<ControlEnv, 'now'>, o: { paused?: boolean; evidence?: Evidence | null } = {}): Promise<Assessment> {
  const current = await currentSetup(h);
  const notes = [...current.notes];
  const pause = await readable(() => getVariable(h.gh, PAUSE_VARIABLE), null, 'the repository\'s variables cannot be read (that needs administration access): a pause is taken from the signed record where it is known, and dry run is assumed on', notes);
  const dry = await readable(() => getVariable(h.gh, DRY_RUN_VARIABLE), null, '', []);
  let evidence: Evidence | null = o.evidence ?? null;
  if (o.evidence === undefined) {
    try {
      evidence = await latestEvidence(h, current.base);
    } catch (err) {
      if (!(err instanceof GitHubError)) throw err;
      notes.push(`could not read the setup runs: ${err.message}`);
    }
  }
  const paused = o.paused === true || isPaused(pause ?? undefined);
  const dryRun = isDryRun(dry ?? undefined);
  const input: ReadinessInput = {
    installationPending: current.installationPending,
    configErrors: current.configErrors,
    credentialPresent: current.credentialPresent,
    paused,
    dryRun,
    binding: current.binding,
    report: evidence?.report ?? null,
    reportCompletedAt: evidence?.completedAt ?? null,
    reportStartedAt: evidence?.startedAt ?? null,
    artifactAvailable: evidence?.artifactAvailable ?? false,
    now: env.now(),
  };
  if (evidence?.note) notes.push(evidence.note);
  return { readiness: evaluateReadiness(input), input, evidence, notes, advice: { repo: h.gh.repo, dryRun, secret: current.aiSecret } };
}

const MEANING: Record<Readiness, string> = {
  'installation-pending': 'the installation has not landed on the default branch',
  'configuration-invalid': 'the default branch\'s configuration is missing or invalid',
  'credentials-missing': 'the AI credential is not configured',
  'verification-required': 'setup has not been verified for the repository as it is now',
  'verification-partial': 'setup is only partly verified',
  'verification-failed': 'setup verification found a failure',
  'ready-dry-run': 'verified, and in dry run',
  'ready-active': 'verified, and live',
  paused: 'the factory is paused',
};

// The assessment as lines for a person: the state, what the last verification found, what to do next.
export function readinessLines(a: Assessment): string[] {
  const lines = [`readiness: ${a.readiness} (${MEANING[a.readiness]})`];
  const e = a.evidence;
  const r = e?.report;
  if (e && r) {
    lines.push(`  last verification: ${e.runUrl}${e.completedAt ? ` at ${e.completedAt}` : ''}: environment ${r.environment}, models ${r.models}, artifact ${r.artifact}`);
    for (const f of r.failures) lines.push(`  failed: ${f.failedStep || f.code} [${f.code}]: ${f.summary}`);
    for (const w of r.warnings) lines.push(`  note: ${w}`);
  } else if (e?.runUrl) lines.push(`  last verification: ${e.runUrl}`);
  for (const n of a.notes) lines.push(`  note: ${n}`);
  for (const line of adviceFor(a.readiness, a.advice)) lines.push(`  ${line}`);
  return lines;
}

// ---- the command ------------------------------------------------------------------------------------------------------------

// What the command needs from a terminal: whether a person is there to answer, and a way to ask. Tests hand in their own.
export type Io = { interactive: boolean; confirm: (question: string) => Promise<boolean> };

const disclosure = (models: readonly string[]): string =>
  `The model probe sends one minimal request per configured model (${models.length === 0 ? 'none configured' : models.join(', ')}) using your Claude subscription's usage: no tools, no repository context, one turn, nothing it answers is recorded. Only a configured queue user can run it; anyone else gets an environment-only result.`;

// `factory verify-setup`: discloses what the model probe costs before it is dispatched, runs the verification, and says the
// readiness that followed. The probe is requested by --allow-model-usage, or by a person's yes at a terminal; a script that
// does not pass the flag verifies the environment only, and is told that leaves setup partly verified. Exit 0 only when the
// repository is ready; --no-wait returns the run's link and exit 0 once it is dispatched. It writes nothing to the repository.
export async function verifySetupCommand(h: Host, o: VerifyOptions, out: (line: string) => void, env: ControlEnv, io: Io): Promise<number> {
  const models = (await currentSetup(h)).binding.models;
  let allow = o.allowModelUsage;
  if (allow) out(disclosure(models));
  else if (io.interactive) {
    out(disclosure(models));
    allow = await io.confirm('Run the model probe too?');
  } else out('the model probe is not requested (pass --allow-model-usage to include it): only the environment is verified, which leaves setup partly verified.');
  let result: VerifyResult;
  try {
    result = await verifySetup(h, { allowModelUsage: allow, wait: o.wait }, env);
  } catch (err) {
    if (!(err instanceof ControlRunError)) throw err;
    out(`not verified: ${err.message}`);
    if (err.runUrl) out(`run: ${err.runUrl}`);
    return 1;
  }
  out(`run: ${result.runUrl}`);
  if (result.pending) {
    out('dispatched, not waited for (--no-wait): `status` or `doctor` show the readiness once the run has finished.');
    return 0;
  }
  if (result.evidence?.note) out(`no report: ${result.evidence.note}`);
  const a = await assessReadiness(h, env, { evidence: result.evidence });
  for (const line of readinessLines(a)) out(line);
  return a.readiness === 'ready-dry-run' || a.readiness === 'ready-active' ? 0 : 1;
}

// The readiness the other commands show: the state and what to do next, or the reason it could not be told. Never throws:
// it is a diagnostic, and what a command already did is not hidden by a failed look at readiness.
export async function readinessView(h: Host, env: Pick<ControlEnv, 'now'>, paused: boolean): Promise<{ state: Readiness | null; lines: string[] }> {
  try {
    const a = await assessReadiness(h, env, { paused });
    return { state: a.readiness, lines: readinessLines(a) };
  } catch (err) {
    return { state: null, lines: [`readiness: could not be assessed (${errorText(err).split('\n')[0]})`] };
  }
}
