// `pause`, `resume` and `status`: the CLI's side of the signed control record. The CLI never holds the signing key, so it
// cannot verify a record or a signed state itself. What it trusts is the control workflow's verified outcome, and only
// that: it dispatches the workflow, finds the exact run by a nonce in the run's title, checks the run's own metadata
// (the workflow file, the default branch, attempt 1, the person who dispatched it, the conclusion), then reads the one
// artifact that run uploaded and checks it against the run again. An artifact is never believed because of what it says
// about itself, and unsigned issue JSON is never read. Everything else it shows comes from its own credential.

import { randomBytes } from 'node:crypto';
import { isPaused, ROUTER_LOGIN } from '../router/config.ts';
import { PAUSE_VARIABLE } from '../router/control.ts';
import { CONTROL_ISSUE_VARIABLE, CONTROL_MARKER, fetchThread, parseControlBody } from '../router/control-record.ts';
import { activeStageRuns, type ControlIssue, type ControlReport, type Mode, parseControlReport, REPORT_ARTIFACT, REPORT_FILE } from '../router/control-report.ts';
import { cancelRun, defaultBranch, GitHubError, readRepoFile } from '../router/github.ts';
import { dig, num, rows, str } from '../router/json.ts';
import type { ReleaseManifest } from '../router/release-manifest.ts';
import { projectStatus, renderStatus, type StatusView } from '../router/status.ts';
import { errorText } from '../router/util.ts';
import { CONTROL_CALLER } from '../scripts/render-callers.ts';
import { installedProblems, releaseAt } from './compatibility.ts';
import { type Host, MAX_ARTIFACT_BYTES } from './host.ts';
import { createVariable, deleteVariable, getVariable, parsePin, readCallers, SIGNING_SECRET, secretNames, setVariable } from './repo.ts';
import { readZipFile } from './zip.ts';

export const CONTROL_WORKFLOW_PATH = `.github/workflows/${CONTROL_CALLER}`;

// Time and chance, injected so the tests never wait: the polling is bounded, and a report must be fresh.
export type ControlEnv = {
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  nonce: () => string;
  pollMs: number;
  // How long to wait for the dispatched run to appear, and then to finish (a request queues behind others).
  findMs: number;
  finishMs: number;
  // A report older than this (by the run's own completion time) is not used to decide to resume.
  maxReportAgeMs: number;
  // How long a setup verification run may take to finish: it installs, tests and probes models, so it is longer than a
  // control request. finishMs when unset.
  setupFinishMs?: number;
};

export const realControlEnv = (): ControlEnv => ({
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => new Date(),
  nonce: () => randomBytes(16).toString('hex'),
  pollMs: 3000,
  findMs: 2 * 60_000,
  finishMs: 15 * 60_000,
  maxReportAgeMs: 5 * 60_000,
  setupFinishMs: 45 * 60_000,
});

export type ControlFailure = 'dispatch' | 'not-found' | 'ambiguous' | 'timeout' | 'not-success' | 'invalid' | 'stale' | 'refused';

// The run could not be turned into a verified report. The CLI says why and where to look; it never guesses.
export class ControlRunError extends Error {
  readonly kind: ControlFailure;
  readonly runUrl: string | null;
  constructor(kind: ControlFailure, message: string, runUrl: string | null = null) {
    super(message);
    this.name = 'ControlRunError';
    this.kind = kind;
    this.runUrl = runUrl;
  }
}

export type ControlResult = { report: ControlReport; run: { id: number; url: string; completedAt: string } };

const workflowUrl = (h: Host, workflow: string = CONTROL_CALLER) => `https://github.com/${h.gh.repo}/actions/workflows/${workflow}`;
// A little slack for the difference between GitHub's clock and this machine's; the nonce is the real binding.
const CLOCK_SKEW_MS = 5 * 60_000;

// A report is usable when it is at most maxReportAgeMs old. An age below zero is a completion time in the future, which a
// real run cannot have; a minute of it is allowed for the difference between GitHub's clock and this machine's.
const FUTURE_SLACK_MS = 60_000;
const fresh = (completedAt: string, env: ControlEnv): boolean => {
  const age = env.now().getTime() - Date.parse(completedAt);
  return !Number.isNaN(age) && age >= -FUTURE_SLACK_MS && age <= env.maxReportAgeMs;
};

// What a run of a dispatched factory workflow has to be, from the run's own metadata (never from what an artifact says).
export type RunExpectation = {
  // The workflow file's path: the control caller's or the setup caller's.
  path: string;
  // The default branch the run must be on, and the repository it must belong to.
  base: string;
  // The exact title (a nonce this invocation chose), or a pattern for a run found in the history.
  title: string | RegExp;
  // The login that must have dispatched it and started this attempt; null accepts any one person (actor = triggering actor,
  // not a bot), which is what a run found in the history can be held to.
  login: string | null;
  // The run attempt it must be: 1 for a run just dispatched, null for any attempt of a run in the history.
  attempt: number | null;
  // It cannot have been created before this request; null for a run in the history.
  since: Date | null;
};

// Whether a run is what is expected, from the run's own metadata. Returns what is wrong, or null.
export function wrongRun(run: unknown, h: Host, want: RunExpectation): string | null {
  const title = str(dig(run, 'display_title'));
  if (typeof want.title === 'string' ? title !== want.title : !want.title.test(title)) return 'its title is not this request\'s';
  if (dig(run, 'path') !== want.path) return `it is not a run of ${want.path}`;
  if (dig(run, 'event') !== 'workflow_dispatch') return 'it was not started by a workflow_dispatch';
  if (str(dig(run, 'head_branch')) !== want.base) return `it ran on ${JSON.stringify(str(dig(run, 'head_branch')))}, not the default branch ${want.base}`;
  if (str(dig(run, 'head_repository', 'full_name')) !== h.gh.repo) return `it ran in ${JSON.stringify(str(dig(run, 'head_repository', 'full_name')))}, not ${h.gh.repo}`;
  const attempt = num(dig(run, 'run_attempt'));
  if (want.attempt !== null && attempt !== want.attempt) return `its run attempt is ${JSON.stringify(dig(run, 'run_attempt'))}, not ${want.attempt} (a rerun)`;
  if (attempt === null || attempt < 1) return 'it has no run attempt';
  const actor = str(dig(run, 'actor', 'login')).toLowerCase();
  const triggering = str(dig(run, 'triggering_actor', 'login')).toLowerCase();
  if (want.login !== null) {
    for (const who of ['actor', 'triggering_actor']) {
      if (str(dig(run, who, 'login')).toLowerCase() !== want.login.toLowerCase()) return `its ${who.replace('_', ' ')} is ${JSON.stringify(str(dig(run, who, 'login')))}, not ${want.login}`;
    }
  } else if (actor === '' || actor !== triggering || actor.endsWith('[bot]')) {
    // Whoever it was, it was one person's own request: a rerun by someone else replays their request, and a bot has none.
    return `its actor ${JSON.stringify(actor)} and triggering actor ${JSON.stringify(triggering)} are not one person`;
  }
  if (want.since !== null) {
    const created = Date.parse(str(dig(run, 'created_at')));
    if (Number.isNaN(created) || created < want.since.getTime() - CLOCK_SKEW_MS) return 'it was created before this request';
  }
  return null;
}

export type DispatchSpec = { workflow: string; path: string; title: string; inputs: Record<string, string> };
export type Dispatched = { run: unknown; id: number; url: string; base: string; login: string; want: RunExpectation };

// Dispatches `spec.workflow` on the default branch and finds the one run with this request's title. Two runs with the
// title would mean someone copied the nonce: neither is trusted. The CLI's own login is who must have dispatched it.
export async function dispatchRun(h: Host, spec: DispatchSpec, env: ControlEnv): Promise<Dispatched> {
  const login = str(dig(await h.gh.call('GET', '/user'), 'login'));
  if (login === '') throw new Error('GitHub did not say who the CLI\'s credential belongs to');
  const base = await defaultBranch(h.gh);
  const since = env.now();
  try {
    await h.gh.call('POST', `/repos/${h.gh.repo}/actions/workflows/${spec.workflow}/dispatches`, { ref: base, inputs: spec.inputs });
  } catch (err) {
    if (err instanceof GitHubError && (err.status === 404 || err.status === 422)) throw new ControlRunError('dispatch', `${spec.path} cannot be dispatched on ${base} (${err.status}); a legacy install needs \`upgrade\` to install it`, workflowUrl(h, spec.workflow));
    throw err;
  }
  const want: RunExpectation = { path: spec.path, base, title: spec.title, login, attempt: 1, since };
  let run: unknown = null;
  for (let waited = 0; ; waited += env.pollMs) {
    const listed = rows(dig(await h.gh.call('GET', `/repos/${h.gh.repo}/actions/workflows/${spec.workflow}/runs?event=workflow_dispatch&per_page=30`), 'workflow_runs'));
    const hits = listed.filter((r) => str(dig(r, 'display_title')) === spec.title);
    if (hits.length > 1) throw new ControlRunError('ambiguous', `more than one run is titled ${JSON.stringify(spec.title)}; none is trusted`, workflowUrl(h, spec.workflow));
    if (hits[0] !== undefined) {
      run = hits[0];
      break;
    }
    if (waited >= env.findMs) throw new ControlRunError('not-found', `the dispatched run did not appear within ${Math.round(env.findMs / 1000)}s`, workflowUrl(h, spec.workflow));
    await env.sleep(env.pollMs);
  }
  const id = num(dig(run, 'id'));
  if (id === null) throw new ControlRunError('invalid', 'the run has no id', workflowUrl(h, spec.workflow));
  const url = `https://github.com/${h.gh.repo}/actions/runs/${id}`;
  const why = wrongRun(run, h, want);
  if (why) throw new ControlRunError('invalid', `the run is not the one dispatched: ${why}`, url);
  return { run, id, url, base, login, want };
}

// Waits for the dispatched run to finish, and checks on every look that it is still the same run and still the one expected.
// Returns the completed run whatever its conclusion: what a conclusion means is for the caller.
export async function awaitRun(h: Host, d: Dispatched, env: ControlEnv, finishMs: number = env.finishMs): Promise<unknown> {
  let run = d.run;
  for (let waited = 0; ; waited += env.pollMs) {
    const why = wrongRun(run, h, d.want);
    if (why) throw new ControlRunError('invalid', `the run is not the one dispatched: ${why}`, d.url);
    if (dig(run, 'status') === 'completed') return run;
    if (waited >= finishMs) throw new ControlRunError('timeout', `the run had not finished after ${Math.round(finishMs / 60_000)} minutes; it may still take effect`, d.url);
    await env.sleep(env.pollMs);
    run = await h.gh.call('GET', `/repos/${h.gh.repo}/actions/runs/${d.id}`);
    if (num(dig(run, 'id')) !== d.id) throw new ControlRunError('invalid', 'GitHub answered with another run', d.url);
  }
}

export type ArtifactWant = { name: string; file: string; maxBytes: number; zipMaxBytes: number; exclusive: boolean; optional?: boolean };

// The artifact a run uploaded, by name, read as text: unexpired, a member of this run, no larger than the limit. `exclusive`:
// it must be the run's only artifact (the control run uploads one); otherwise the run may upload others (setup's fixture),
// and the named one must be there exactly once. Whether it is believed is for the caller to decide against the run.
// With `optional`, a run that uploaded no artifact of that name answers null (a run that was refused has none); one that
// uploaded it twice, or something wrong with it, is still an error.
export async function readRunArtifact(h: Host, id: number, url: string, want: ArtifactWant & { optional: true }): Promise<string | null>;
export async function readRunArtifact(h: Host, id: number, url: string, want: ArtifactWant): Promise<string>;
export async function readRunArtifact(h: Host, id: number, url: string, want: ArtifactWant): Promise<string | null> {
  const artifacts = rows(dig(await h.gh.call('GET', `/repos/${h.gh.repo}/actions/runs/${id}/artifacts`), 'artifacts'));
  const named = artifacts.filter((a) => dig(a, 'name') === want.name);
  if (named.length === 0 && want.optional) return null;
  const artifact = named[0];
  const artifactId = num(dig(artifact, 'id'));
  if (named.length !== 1 || artifactId === null || (want.exclusive && artifacts.length !== 1)) throw new ControlRunError('invalid', `the run did not upload exactly one ${want.name} artifact`, url);
  if (dig(artifact, 'expired') !== false || num(dig(artifact, 'workflow_run', 'id')) !== id) throw new ControlRunError('invalid', 'the artifact is expired or belongs to another run', url);
  const size = num(dig(artifact, 'size_in_bytes'));
  if (size === null || size > want.zipMaxBytes) throw new ControlRunError('invalid', 'the artifact is missing its size or is too large', url);
  try {
    return readZipFile(await h.downloadArtifact(artifactId), want.file, want.maxBytes).toString('utf8');
  } catch (err) {
    throw new ControlRunError('invalid', errorText(err).split('\n')[0] ?? 'unreadable report', url);
  }
}

// Dispatches the control workflow in `mode`, waits for the run with this request's nonce, and returns the report only
// when the run and the report agree on everything. `nonce` names this one dispatch.
export async function fetchControlReport(h: Host, nonce: string, mode: Mode, env: ControlEnv = realControlEnv()): Promise<ControlResult> {
  const d = await dispatchRun(h, { workflow: CONTROL_CALLER, path: CONTROL_WORKFLOW_PATH, title: `factory-control ${mode} ${nonce}`, inputs: { mode, nonce } }, env);
  const { id, url } = d;
  const run = await awaitRun(h, d, env);
  const conclusion = str(dig(run, 'conclusion'));
  if (conclusion !== 'success') throw new ControlRunError('not-success', `the run concluded ${JSON.stringify(conclusion)}, which is not a confirmation`, url);
  const completedAt = str(dig(run, 'updated_at'));
  if (Number.isNaN(Date.parse(completedAt)) || !fresh(completedAt, env)) throw new ControlRunError('stale', 'the run finished more than five minutes ago, or at a time that has not come', url);

  // The one artifact it uploaded, bound to this run.
  let report: ControlReport;
  const text = await readRunArtifact(h, id, url, { name: REPORT_ARTIFACT, file: REPORT_FILE, maxBytes: MAX_ARTIFACT_BYTES, zipMaxBytes: MAX_ARTIFACT_BYTES, exclusive: true });
  try {
    report = parseControlReport(text);
  } catch (err) {
    throw new ControlRunError('invalid', errorText(err).split('\n')[0] ?? 'unreadable report', url);
  }

  // The report and the run must agree, and the workflow that wrote it must be the one the installed caller pins.
  const head = str(dig(run, 'head_sha'));
  const mismatches = [
    report.nonce !== nonce && 'its nonce is not this request\'s',
    report.repo !== h.gh.repo && 'it is for another repository',
    report.runId !== id && 'it names another run',
    report.runAttempt !== 1 && 'it names a run attempt other than 1',
    report.control.mode !== mode && `it is a ${report.control.mode} report, not ${mode}`,
    report.sourceSha !== head && 'its source commit is not the run\'s',
  ].filter((m): m is string => typeof m === 'string');
  const caller = await readRepoFile(h.gh, CONTROL_WORKFLOW_PATH, head);
  const pin = caller === null ? null : parsePin(caller);
  if (pin === null) mismatches.push(`${CONTROL_WORKFLOW_PATH} at ${head.slice(0, 7)} pins no factory commit`);
  else if (pin.sha !== report.factorySha) mismatches.push('the workflow that wrote it is not the commit the installed control caller pins');
  if (mismatches.length > 0) throw new ControlRunError('invalid', `the report does not match its run: ${mismatches.join('; ')}`, url);
  return { report, run: { id, url, completedAt } };
}

export type Outcome = { code: number; lines: string[] };

// What a request confirms. rev=none means no record was written or counts (a structural pause): not a confirmation.
const confirms = (r: ControlReport, paused: boolean): boolean => r.control.rev !== null && r.control.paused === paused && (r.control.result === 'written' || r.control.result === 'unchanged');

const why = (err: unknown): string => (err instanceof ControlRunError ? err.message : errorText(err).split('\n')[0] ?? 'unknown error');
const where = (err: unknown): string[] => (err instanceof ControlRunError && err.runUrl ? [`run: ${err.runUrl}`] : []);

// The newest comment the factory's identity wrote on the control issue, read with the CLI's own credential. The CLI cannot
// check its signature, so what it reads is a hint that the record moved, never a state to trust or to show: its id, and the
// rev and paused flag its body claims.
async function newestControlComment(h: Host, issue: number): Promise<{ id: number | null; rev: number | null; paused: boolean | null } | null> {
  const thread = await fetchThread(h.gh, issue);
  const hit = thread?.comments.findLast((c) => c.author === ROUTER_LOGIN && c.body.trimStart().startsWith(CONTROL_MARKER));
  if (!hit) return null;
  const record = parseControlBody(hit.body);
  return { id: hit.id, rev: record?.rev ?? null, paused: record?.paused ?? null };
}

// The live variable, and what changed in the record since the report. Never throws: a read that fails here is a note, and
// must not hide that the command it follows already succeeded (or failed) for its own reasons.
async function drift(h: Host, r: ControlReport): Promise<{ variable: string | null; notes: string[] }> {
  const notes: string[] = [];
  let variable: string | null = null;
  try {
    variable = await getVariable(h.gh, PAUSE_VARIABLE);
  } catch (err) {
    notes.push(`could not read ${PAUSE_VARIABLE}: ${why(err)}`);
  }
  if (r.control.issue !== null) {
    try {
      const newest = await newestControlComment(h, r.control.issue);
      const was = `comment ${r.control.commentId ?? 'none'}, rev ${r.control.rev ?? 'none'}, ${r.control.paused ? 'paused' : 'not paused'}`;
      if (newest === null) notes.push(`changed since the report: the control record is gone; the report confirmed ${was}; run status again`);
      else if (newest.id !== r.control.commentId || newest.rev !== r.control.rev || newest.paused !== r.control.paused) {
        notes.push(`changed since the report: the newest control comment is ${newest.id ?? 'none'}, rev ${newest.rev ?? 'unreadable'}, ${newest.paused === null ? 'unreadable' : newest.paused ? 'paused' : 'not paused'} (unverified here); the report confirmed ${was}; run status again`);
      }
    } catch (err) {
      notes.push(`could not re-read the control issue: ${why(err)}`);
    }
  }
  return { variable, notes };
}

const variableText = (v: string | null) => (v === null ? `${PAUSE_VARIABLE} is not set` : `${PAUSE_VARIABLE} is ${JSON.stringify(v)}`);

// ---- pause ----------------------------------------------------------------------------------------------------------

// Stage runs of this repo that are queued or running, verified as the factory's own (the stage file, dispatched, titled
// like a stage run). Cancelling is the only thing done to them, and only a pause asks for it.
async function cancelActive(h: Host): Promise<string[]> {
  let runs: Awaited<ReturnType<typeof activeStageRuns>>;
  try {
    runs = await activeStageRuns(h.gh);
  } catch (err) {
    return [`cancel: could not list the active runs: ${why(err)}`];
  }
  const done: number[] = [];
  const failed: string[] = [];
  for (const r of runs) {
    try {
      await cancelRun(h.gh, r.id);
      done.push(r.id);
    } catch (err) {
      failed.push(`${r.id} (${r.workflow} #${r.issue}): ${why(err)}`);
    }
  }
  return [
    done.length === 0 ? 'cancel: no active factory runs' : `cancel: asked GitHub to cancel ${done.length} factory run${done.length === 1 ? '' : 's'}: ${done.join(', ')}`,
    ...failed.map((f) => `cancel failed: ${f}`),
  ];
}

export async function pauseFactory(h: Host, o: { cancelActive?: boolean } = {}, env: ControlEnv = realControlEnv()): Promise<Outcome> {
  // The variable first: it stops every job that starts from now on, whatever the workflow does.
  await setVariable(h.gh, PAUSE_VARIABLE, '1');
  const lines = [`${PAUSE_VARIABLE}=1 is set: a job that starts now stops at its first guard`];
  // Then the cancellation, before the wait: the control run can queue behind others for minutes, and what the person asked
  // to stop should stop now. Whatever happens to the confirmation below, this has run.
  let cancelFailed = false;
  if (o.cancelActive) {
    const cancelled = await cancelActive(h);
    lines.push(...cancelled);
    // Cancellation trouble is a fact about the runs, kept apart from whether the pause is confirmed.
    cancelFailed = cancelled.some((l) => l.startsWith('cancel failed') || l.includes('could not list'));
  }
  let confirmed = false;
  // Any failure of the wait (a 5xx from /user, the runs or the artifacts, a network error) leaves the variable set and says
  // so; it never turns into a crash that hides what was done.
  try {
    const control = await getVariable(h.gh, CONTROL_ISSUE_VARIABLE);
    if (control === null || control === '') {
      lines.push(`variable only: control is not initialised (${CONTROL_ISSUE_VARIABLE} is unset), so there is no signed record; running jobs may continue; run init once the callers are merged`);
    } else {
      const { report, run } = await fetchControlReport(h, env.nonce(), 'pause', env);
      confirmed = confirms(report, true);
      lines.push(
        confirmed
          ? `confirmed: control record rev ${report.control.rev} (comment ${report.control.commentId}) says paused, verified by the control workflow; running jobs stop at their next guard`
          : `variable only: the control workflow did not confirm a paused record (rev ${report.control.rev ?? 'none'}, ${report.control.result}); running jobs may continue until it is`,
        `run: ${run.url}`,
      );
    }
  } catch (err) {
    lines.push(`variable only: the record is not confirmed (${why(err)}); running jobs may continue until it is`, ...where(err));
  }
  return { code: confirmed && !cancelFailed ? 0 : 1, lines };
}

// ---- resume ---------------------------------------------------------------------------------------------------------

// What stops a resume, from a fresh status report, the installed callers and the installed release. A signature that is not ok, a
// state this release cannot read, a run that no in-flight issue's current attempt owns, callers that are not one release (every
// reference of every caller counts, not the first), and any active attempt the installed release cannot run or that another release
// started: after an upgrade merged while an attempt lived, resuming would only make every prepare and publish for it refuse.
//
// `acceptRetired` (resume --reseal only) stops a state signed with a replaced key from being a blocker: after `rotate-key` such a state can
// never be trusted or advanced, the router blocks the issue `key-rotated` once the factory runs again, and refusing to resume because of
// it is the trap `--reseal` exists to get out of. Every other signature problem still blocks.
export function resumeBlockers(r: ControlReport, pins: { path: string; sha: string | null; problem?: string }[], installed?: { release: ReleaseManifest; sha: string } | null, acceptRetired = false): string[] {
  const blockers: string[] = [];
  if (!r.inspected) blockers.push('the report did not inspect the issues');
  for (const i of r.issues) {
    if (i.signature === 'retired-key' && acceptRetired) continue;
    if (i.signature !== 'ok' && i.signature !== 'none') blockers.push(`#${i.number}: its state is signed ${JSON.stringify(i.signature)}, so it is not trusted; resolve it before resuming`);
    if (i.newer) blockers.push(`#${i.number}: its state was written by a newer factory release`);
  }
  const owned = new Set(r.issues.map((i: ControlIssue) => i.runId).filter((x): x is number => x !== null));
  for (const id of r.activeRunIds) if (!owned.has(id)) blockers.push(`run ${id} is active but is not the current attempt of any issue in flight; cancel it or wait for it, then resume`);
  for (const p of pins) {
    if (p.problem) blockers.push(`${p.path} cannot be read: ${p.problem}`);
    else if (p.sha === null) blockers.push(`${p.path} is missing or pins no factory commit`);
    else if (p.sha !== r.factorySha) blockers.push(`${p.path} pins ${p.sha.slice(0, 7)}, not ${r.factorySha.slice(0, 7)}: the installed callers are not one release`);
  }
  if (installed) {
    // One reason per issue: those already named above (a signature, a newer state) are not said twice. installedProblems begins each
    // reason with its issue number and says nothing else that the checks above do.
    const named = new Set(r.issues.filter((i) => (i.signature !== 'ok' && i.signature !== 'none') || i.newer).map((i) => i.number));
    for (const p of installedProblems(installed.release, installed.sha, r)) {
      if (acceptRetired && r.issues.some((i) => i.signature === 'retired-key' && p.startsWith(`#${i.number}:`))) continue;
      const reason = `${p}; it belongs to an incompatible protocol`;
      if (!named.has(Number(/^#(\d+)/.exec(p)?.[1])) && !blockers.includes(reason)) blockers.push(reason);
    }
  }
  return blockers;
}

// Every reference of every installed caller as [path, sha] (a caller with two references appears twice); a missing file, or one this
// cannot read, as an entry with no sha.
export async function installedPins(h: Host, base: string): Promise<{ path: string; sha: string | null; problem?: string }[]> {
  const out: { path: string; sha: string | null; problem?: string }[] = [];
  for (const c of await readCallers(h.gh, base)) {
    if (c.problem) out.push({ path: c.path, sha: null, problem: c.problem });
    else if (c.pins.length === 0) out.push({ path: c.path, sha: null });
    else for (const pin of c.pins) out.push({ path: c.path, sha: pin.sha });
  }
  return out;
}

// Why a report can no longer be used to remove the pause, or null: checked right before the variable is deleted.
function tooOld(env: ControlEnv, ...results: ControlResult[]): string | null {
  for (const r of results) if (!fresh(r.run.completedAt, env)) return `the ${r.report.control.mode} report is older than ${Math.round(env.maxReportAgeMs / 60_000)} minutes`;
  return null;
}

async function resumeCore(h: Host, env: ControlEnv, acceptRetired: boolean): Promise<Outcome> {
  const control = await getVariable(h.gh, CONTROL_ISSUE_VARIABLE);
  const initialised = control !== null && control !== '';
  const hasCaller = (await readRepoFile(h.gh, CONTROL_WORKFLOW_PATH, await defaultBranch(h.gh))) !== null;
  if (!initialised && !hasCaller) {
    // No control caller, so no way to take a verified look and no record to write. A release that guards writes blocks
    // every write on such an install (pin-unreadable), so removing the variable enables nothing until `upgrade`.
    await deleteVariable(h.gh, PAUSE_VARIABLE);
    return { code: 0, lines: [`${PAUSE_VARIABLE} removed; the control caller is not installed and ${CONTROL_ISSUE_VARIABLE} is unset, so there was no signed record to resume (run \`upgrade\` to install it)`] };
  }
  const base = await defaultBranch(h.gh);
  // 1. A fresh, verified look at everything in flight, from this invocation.
  let inspected: ControlResult;
  try {
    inspected = await fetchControlReport(h, env.nonce(), 'status', env);
  } catch (err) {
    if (!(err instanceof ControlRunError)) throw err;
    return { code: 1, lines: [`not resumed: no verified status report (${err.message}); ${PAUSE_VARIABLE} stays set and the pause is still in force`, ...where(err)] };
  }
  // The release the callers pin is what has to run what is in flight: its manifest (or what its constants say) against the signed state.
  let installed: { release: ReleaseManifest; sha: string } | null = null;
  try {
    installed = { release: (await releaseAt(h.factory, inspected.report.factorySha)).manifest, sha: inspected.report.factorySha };
  } catch (err) {
    if (err instanceof GitHubError) throw err;
    return { code: 1, lines: [`not resumed: the installed release ${inspected.report.factorySha.slice(0, 7)} cannot be read (${why(err)}); ${PAUSE_VARIABLE} stays set and the pause is still in force`] };
  }
  const blockers = resumeBlockers(inspected.report, await installedPins(h, base), installed, acceptRetired);
  if (blockers.length > 0) return { code: 1, lines: ['not resumed: the pause is still in force', ...blockers.map((b) => `  ${b}`), `status run: ${inspected.run.url}`] };

  // Nothing was ever recorded: after the same checks the variable is the only pause there is.
  if (!initialised) {
    const old = tooOld(env, inspected);
    if (old) return { code: 1, lines: [`not resumed: ${old}; ${PAUSE_VARIABLE} stays set`] };
    await deleteVariable(h.gh, PAUSE_VARIABLE);
    return { code: 0, lines: [`${PAUSE_VARIABLE} removed after a verified status; control is not initialised (${CONTROL_ISSUE_VARIABLE} is unset), so there was no signed record to resume`, `status run: ${inspected.run.url}`] };
  }

  // 2. The signed record, written by the workflow. The variable stays until that is confirmed.
  let resumed: ControlResult;
  try {
    resumed = await fetchControlReport(h, env.nonce(), 'resume', env);
  } catch (err) {
    if (!(err instanceof ControlRunError)) throw err;
    return { code: 1, lines: [`not resumed: the record was not confirmed (${err.message}); ${PAUSE_VARIABLE} stays set and the pause is still in force`, ...where(err)] };
  }
  if (!confirms(resumed.report, false)) {
    return { code: 1, lines: [`not resumed: the control workflow did not confirm an unpaused record (rev ${resumed.report.control.rev ?? 'none'}, ${resumed.report.control.result}); ${PAUSE_VARIABLE} stays set`, `run: ${resumed.run.url}`] };
  }

  // 3. Only now the variable goes, and only on reports that are still fresh: a wait in a queue must not turn a five-minute
  // rule into an hour-old look at the issues.
  const old = tooOld(env, inspected, resumed);
  if (old) return { code: 1, lines: [`not resumed: ${old}; ${PAUSE_VARIABLE} stays set (the record is unpaused, so run resume again)`] };
  await deleteVariable(h.gh, PAUSE_VARIABLE);
  return {
    code: 0,
    lines: [
      `resumed: control record rev ${resumed.report.control.rev} (comment ${resumed.report.control.commentId}) says not paused, verified by the control workflow; ${PAUSE_VARIABLE} removed`,
      `run: ${resumed.run.url}`,
      'a /stop that arrived while paused was already persisted; the next router run picks up where things stood',
      ...(await drift(h, resumed.report)).notes,
    ],
  };
}

// `resume --reseal` is the way out of `rotate-key --now` with issues in flight. Rotating the key retires the control record (its newest
// record no longer verifies, so the factory reads as paused), and every in-flight state is signed with the replaced key, which a plain
// `resume` refuses. Reseal does, in order, what each guard in the way allows and nothing that weakens one:
//   1. a fresh verified status; refuses on anything but retired-key states (a bad or unsigned one, a newer one, a run no issue owns,
//      callers that are not one release, an attempt of an incompatible protocol), exactly as `resume` does;
//   2. when the control record is retired, the control workflow's `pause` writes the first record of the new chain (rev 1, prev null,
//      paused) under the new key, and the CLI requires it confirmed: the factory is paused by a record that can be verified again. The
//      control workflow, not the CLI, decides who may write it (a pause: the queue or approve role);
//   3. the ordinary resume: a fresh status, the control workflow's `resume` (which only the approve role may write), its confirmation,
//      and only then the variable's removal. A person without the approve role is refused here, and the factory stays paused.
// Issues whose state is signed with the replaced key are not trusted and not repaired: the router blocks each `key-rotated` once the
// factory runs again, and re-adding `agent:queued` starts it over. Safe to run again after any refusal: if the record is no longer
// retired, step 2 is skipped.
export async function resumeFactory(h: Host, env: ControlEnv = realControlEnv(), o: { reseal?: boolean } = {}): Promise<Outcome> {
  if (!o.reseal) return resumeCore(h, env, false);
  const refuse = (...lines: string[]): Outcome => ({ code: 1, lines: ['not resumed: nothing was resealed or resumed; the pause is still in force', ...lines.map((l) => `  ${l}`)] });
  const control = await getVariable(h.gh, CONTROL_ISSUE_VARIABLE);
  if (control === null || control === '') return refuse(`${CONTROL_ISSUE_VARIABLE} is unset, so there is no control record to reseal; use plain \`resume\``);
  let first: ControlResult;
  try {
    first = await fetchControlReport(h, env.nonce(), 'status', env);
  } catch (err) {
    if (!(err instanceof ControlRunError)) throw err;
    return refuse(`no verified status report (${err.message})`, ...where(err));
  }
  const report = first.report;
  let installed: { release: ReleaseManifest; sha: string };
  try {
    installed = { release: (await releaseAt(h.factory, report.factorySha)).manifest, sha: report.factorySha };
  } catch (err) {
    if (err instanceof GitHubError) throw err;
    return refuse(`the installed release ${report.factorySha.slice(0, 7)} cannot be read (${why(err)})`);
  }
  const base = await defaultBranch(h.gh);
  const blockers = resumeBlockers(report, await installedPins(h, base), installed, true);
  if (blockers.length > 0) return refuse(...blockers, `status run: ${first.run.url}`);
  const lines: string[] = [];
  if (report.control.retired === true) {
    const sealed = await pauseFactory(h, {}, env);
    if (sealed.code !== 0) return { code: 1, lines: ['not resumed: the new control chain was not confirmed; the pause is still in force', ...sealed.lines.map((l) => `  ${l}`)] };
    lines.push(`resealed: the control record was retired (signed with a replaced key); the first record of the new chain is written under the current key and confirmed paused (${sealed.lines.find((l) => l.startsWith('confirmed:')) ?? 'confirmed'})`);
  } else lines.push('the control record is not retired (an earlier reseal already wrote the new chain, or the key was not rotated): no new chain was written');
  const done = await resumeCore(h, env, true);
  const stranded = report.issues.filter((i) => i.signature === 'retired-key').map((i) => `#${i.number}`);
  return {
    code: done.code,
    lines: [
      ...lines,
      ...done.lines,
      ...(done.code === 0 && stranded.length > 0 ? [`${stranded.join(', ')} ${stranded.length === 1 ? 'has' : 'have'} state signed with the replaced key: the router blocks ${stranded.length === 1 ? 'it' : 'each'} \`key-rotated\` on its next run, and adding \`agent:queued\` again starts ${stranded.length === 1 ? 'it' : 'each'} over`] : []),
      ...(done.code !== 0 ? ['the new control chain stays in place, paused: run `resume --reseal` again once what is named above is fixed (it writes no second chain)'] : []),
    ],
  };
}

// ---- status ---------------------------------------------------------------------------------------------------------

// What the issue's own comment says, from the same projection (router/status.ts), judged against the PR head the report read
// live: a pass is claimed only for that commit. A link that is a fragment of the issue is made whole with the issue's URL. The
// state is the signed one the control workflow verified, never an unsigned copy.
export function statusOf(i: ControlIssue): StatusView | null {
  if (i.signature !== 'ok' || !i.state) return null;
  const view = projectStatus(i.state, i.prHead);
  const issueUrl = i.links.find((l) => l.name === 'issue')?.url;
  const prUrl = i.links.find((l) => l.name === 'pull request')?.url;
  const links = view.links.map((l) => (l.url.startsWith('#') && issueUrl ? { ...l, url: `${issueUrl}${l.url}` } : l)).filter((l) => !l.url.startsWith('#'));
  if (prUrl && !links.some((l) => l.url === prUrl)) links.unshift({ name: 'pull request', url: prUrl });
  return { ...view, links };
}

function renderIssue(i: ControlIssue): string {
  if (i.signature !== 'ok' || !i.state) return `#${i.number}  state not trusted (${i.newer ? 'written by a newer release' : `signature ${i.signature}`})`;
  const s = i.state;
  const header = `#${i.number}  ${s.stage}${s.attempt ? ` (attempt ${s.attempt})` : ''}  fix round ${s.round}, ${s.attempts} failed run${s.attempts === 1 ? '' : 's'}${s.blockedFor ? `, blocked: ${s.blockedFor}` : ''}${i.pr !== null ? `  PR #${i.pr}${i.prHead ? ` at ${i.prHead.slice(0, 7)}` : ''}` : ''}${i.runId !== null ? `  running: ${i.links.find((l) => l.name === 'active run')?.url ?? i.runId}` : ''}`;
  const view = statusOf(i);
  return view ? `${header}\n${renderStatus(view, 'text').replace(/^/gm, '    ')}` : header;
}

export type ReadinessView = { state: string | null; lines: string[] };

// `readiness`, when given, says the setup readiness for the pause the verified record shows (cli/verify-setup.ts).
export async function statusFactory(h: Host, o: { issue?: number; json?: boolean; readiness?: (paused: boolean) => Promise<ReadinessView> } = {}, env: ControlEnv = realControlEnv()): Promise<Outcome> {
  let result: ControlResult;
  try {
    result = await fetchControlReport(h, env.nonce(), 'status', env);
  } catch (err) {
    if (!(err instanceof ControlRunError)) throw err;
    const live = await getVariable(h.gh, PAUSE_VARIABLE);
    return { code: 1, lines: [`status unavailable: ${err.message}; nothing from an unverified source is shown`, ...where(err), `${PAUSE_VARIABLE} is ${live === null ? 'not set' : JSON.stringify(live)}`] };
  }
  const { report, run } = result;
  const issues = o.issue === undefined ? report.issues : report.issues.filter((i) => i.number === o.issue);
  const live = await drift(h, report);
  const paused = report.control.paused || isPaused(live.variable ?? undefined);
  const readiness = o.readiness ? await o.readiness(paused) : null;
  if (o.json) {
    // `status` is the projection of each verified state, by issue number; an issue whose state is not trusted has none.
    const status = Object.fromEntries(issues.flatMap((i) => {
      const view = statusOf(i);
      return view ? [[String(i.number), view]] : [];
    }));
    return { code: 0, lines: [JSON.stringify({ report: { ...report, issues, activeRunIds: o.issue === undefined ? report.activeRunIds : issues.flatMap((i) => (i.runId === null ? [] : [i.runId])) }, status, run, variable: { [PAUSE_VARIABLE]: live.variable }, notes: live.notes, ...(readiness ? { readiness } : {}) }, null, 2)] };
  }
  const c = report.control;
  const lines = [
    `control: ${c.issue === null ? 'not initialised' : `record rev ${c.rev ?? 'none'} on #${c.issue}, ${c.paused ? 'paused' : 'not paused'}`} (verified by the control workflow: ${run.url})`,
    `now: ${paused ? 'PAUSED' : 'running'} (${variableText(live.variable)})`,
    ...live.notes,
    `installed release: ${report.factorySha.slice(0, 7)}; default branch at ${report.sourceSha.slice(0, 7)}`,
    ...(readiness?.lines ?? []),
  ];
  if (o.issue !== undefined && issues.length === 0) lines.push(`#${o.issue} is not in flight`);
  else if (issues.length === 0) lines.push('no issues in flight');
  else lines.push(...issues.map(renderIssue));
  const stray = report.activeRunIds.filter((id) => !report.issues.some((i) => i.runId === id));
  if (o.issue === undefined && stray.length > 0) lines.push(`active runs no issue owns: ${stray.join(', ')}`);
  return { code: 0, lines };
}

// ---- init -----------------------------------------------------------------------------------------------------------

// Creates the control issue and its first record through the control workflow, then names the issue in the variable. Only
// once the control caller is on the default branch and the signing key exists; refuses to run twice.
export async function controlInit(h: Host, env: ControlEnv = realControlEnv()): Promise<string[]> {
  const base = await defaultBranch(h.gh);
  if ((await readRepoFile(h.gh, CONTROL_WORKFLOW_PATH, base)) === null) throw new Error(`${CONTROL_WORKFLOW_PATH} is not on ${base} yet; merge the install or upgrade PR first`);
  const existing = await getVariable(h.gh, CONTROL_ISSUE_VARIABLE);
  if (existing !== null && existing !== '') throw new Error(`${CONTROL_ISSUE_VARIABLE} is already ${JSON.stringify(existing)}; the control record exists`);
  if (!(await secretNames(h.gh)).includes(SIGNING_SECRET)) throw new Error(`the ${SIGNING_SECRET} secret is missing, and the record is signed with it`);
  const { report, run } = await fetchControlReport(h, env.nonce(), 'init', env);
  const c = report.control;
  // 'unchanged': an earlier init created the issue and its first record, and this one found it (router/control-main.ts earlierInit).
  if (c.issue === null || c.rev !== 1 || c.paused || (c.result !== 'written' && c.result !== 'unchanged')) throw new Error(`the control workflow did not report a new, unpaused first record (${c.result}, rev ${c.rev ?? 'none'}); ${CONTROL_ISSUE_VARIABLE} was not set (${run.url})`);
  // The workflow cannot set variables. Before this one is set, check with the CLI's own credential that the issue is what
  // the report says: the factory's own.
  const issue = await h.gh.call('GET', `/repos/${h.gh.repo}/issues/${c.issue}`);
  if (str(dig(issue, 'user', 'login')) !== ROUTER_LOGIN || dig(issue, 'pull_request') !== undefined) throw new Error(`issue #${c.issue} is not an issue created by ${ROUTER_LOGIN}; ${CONTROL_ISSUE_VARIABLE} was not set (${run.url})`);
  // From here the issue is verified as the one this run created: if the variable cannot be made to name it, it is an
  // orphan, and it is closed (a closed control issue reads the same: the reader takes every state).
  try {
    // POST only, never PATCH: an existing variable (another init got there first) answers 409 and is left alone.
    if (!(await createVariable(h.gh, CONTROL_ISSUE_VARIABLE, String(c.issue)))) {
      throw new Error(`${CONTROL_ISSUE_VARIABLE} was set by another init while this one ran; the control issue #${c.issue} it created is not used (${run.url})`);
    }
  } catch (err) {
    throw new Error(`${errorText(err).split('\n')[0]}${await closeOrphan(h, c.issue)}`);
  }
  return [`${c.result === 'written' ? 'created' : 'found the earlier init\'s'} control issue #${c.issue} (record rev 1, verified by the control workflow: ${run.url}) and set ${CONTROL_ISSUE_VARIABLE}=${c.issue}`];
}

// Closes the control issue an init created and could not use. A failure that might have set the variable (a 5xx) is
// followed by a re-read first: the issue the variable names is never closed. Returns what happened, for the message.
async function closeOrphan(h: Host, issue: number): Promise<string> {
  try {
    const named = await getVariable(h.gh, CONTROL_ISSUE_VARIABLE);
    if (named === String(issue)) return `; ${CONTROL_ISSUE_VARIABLE} does name #${issue}, so it was left open`;
    await h.gh.call('PATCH', `/repos/${h.gh.repo}/issues/${issue}`, { state: 'closed', state_reason: 'not_planned' });
    return `; closed the unused control issue #${issue}`;
  } catch (err) {
    return `; could not close the unused control issue #${issue} (${why(err)}), close it by hand`;
  }
}
