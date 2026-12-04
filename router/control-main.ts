// The control workflow's entry, run by agent-factory's reusable control.yml in the target repo. It is the only writer of
// the signed control record (control-record.ts): init creates the control issue and the first record, pause and resume
// append the next one, status only reads. Factory code only: no target checkout, no model. Everything that decides who
// may write comes from GitHub's metadata for this run and from factory.json on the default branch, never from a
// dispatch input; the mode is the only input and it only picks among four fixed behaviours.
// A request that succeeds also writes a report (control-report.ts) for the workflow to upload as an artifact: what the CLI
// reads to learn the outcome, because a job summary has no REST endpoint. A status request additionally verifies every
// in-flight issue's signed state with the key. A request that fails writes no report.
// Env: GITHUB_REPOSITORY, GITHUB_TOKEN, FACTORY_SIGNING_KEY, FACTORY_CONTROL_MODE, FACTORY_CONTROL_ISSUE (the caller's
// vars.FACTORY_CONTROL_ISSUE), FACTORY_NONCE (the CLI's, from the dispatch), FACTORY_SHA (job.workflow_sha), GITHUB_SHA,
// GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, FACTORY_EVENT_NAME, FACTORY_REF, FACTORY_RUN_ATTEMPT, FACTORY_ACTOR,
// FACTORY_TRIGGERING_ACTOR, FACTORY_REPORT_DIR, optionally FACTORY_AUTH_MODE and GITHUB_STEP_SUMMARY.

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isEntryPoint } from '../cli/entry.ts';
import { type Authority, createAuthority, hasLevels, holdsAny, isBot, parseRoles, type Role, type Roles } from './authority.ts';
import { CONFIG_PATH, ConfigError, ROUTER_LOGIN } from './config.ts';
import { isPausedNow } from './control.ts';
import { CONTROL_ISSUE_VARIABLE, type ControlRecord, type ControlState, readControl, renderControlRecord } from './control-record.ts';
import { baseReport, type ControlReport, factsOf, headLine, inspectControl, parseHead, REPORT_FILE, type Result } from './control-report.ts';
import { client, collaboratorRole, createComment, defaultBranch, type Gh, readRepoFile } from './github.ts';
import { dig, num } from './json.ts';
import { type AuthMode, parseAuthMode } from './repo-config.ts';
import { errorText, isRecord } from './util.ts';

export const CONTROL_MODES = ['init', 'pause', 'resume', 'status'] as const;
export type ControlMode = (typeof CONTROL_MODES)[number];

// Everything about the run the decisions rest on, as GitHub reports it (contexts, not inputs).
export type ControlRun = {
  mode: string;
  controlIssue: string | undefined;
  eventName: string;
  ref: string;
  runAttempt: string;
  actor: string;
  triggeringActor: string;
  authMode: string;
};

export type ControlOutcome = { ok: boolean; lines: string[] };

// Only version and roles are read: a config the router would reject for an unrelated field must not stop a pause. A
// parse error is a string, never a throw, so the caller can fall back for pause.
export async function loadControlRoles(gh: Gh, ref: string, authMode: AuthMode | string): Promise<{ roles: Roles } | { error: string }> {
  const text = await readRepoFile(gh, CONFIG_PATH, ref);
  if (text === null) return { error: `${CONFIG_PATH} is missing on ${ref}` };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { error: `${CONFIG_PATH} is not valid JSON` };
  }
  if (!isRecord(raw)) return { error: `${CONFIG_PATH} must be a JSON object` };
  // Roles are the same in version 2 (router/repo-config.ts): pause, resume and status keep working for a repository that has moved.
  if (raw.version !== 1 && raw.version !== 2) return { error: `${CONFIG_PATH} version ${JSON.stringify(raw.version)} is not supported by this factory release (expected 1 or 2)` };
  try {
    const roles = parseRoles(raw.roles);
    // The router refuses the same config, so the control workflow does not trust it either.
    if (parseAuthMode(authMode) === 'oauth_token' && hasLevels(roles)) throw new ConfigError('roles: permission levels (@write, @maintain, @admin) need the oidc auth mode; with a subscription token, list logins');
    return { roles };
  } catch (err) {
    if (err instanceof ConfigError) return { error: err.message };
    throw err;
  }
}

const out = (ok: boolean, ...lines: string[]): ControlOutcome => ({ ok, lines });
const MODE_ROLES: Record<ControlMode, readonly Role[]> = { init: ['queue', 'approve'], pause: ['queue', 'approve'], status: ['queue', 'approve'], resume: ['approve'] };
const isMode = (m: string): m is ControlMode => (CONTROL_MODES as readonly string[]).includes(m);

// What the run summary says about a state. The CLI reads the first line (mode, result, issue, rev, comment id) of a
// run that concluded success; every chain record follows, so a record deleted to roll the control back shows.
function describe(mode: ControlMode, result: Result, s: ControlState, note?: string): string[] {
  const history = (s.records ?? []).map((r) => `record: rev=${r.rev} comment=${r.commentId ?? 'none'} paused=${r.paused}`);
  return [headLine(factsOf(mode, result, s)), ...(note ? [note] : []), ...history];
}

// Who is asking, from the run's metadata: refuses with a message, or passes. Nothing here reads an input.
async function authorize(gh: Gh, run: ControlRun, mode: ControlMode): Promise<string | null> {
  if (run.eventName !== 'workflow_dispatch') return `a control request must be a workflow_dispatch run, not ${JSON.stringify(run.eventName)}`;
  // A rerun replays the original request later, when it may be stale (an old resume).
  if (run.runAttempt !== '1') return `run attempt ${JSON.stringify(run.runAttempt)} is not 1: a rerun cannot replay a control request`;
  const actor = run.actor.toLowerCase();
  if (actor === '') return 'the run has no actor';
  if (actor !== run.triggeringActor.toLowerCase()) return 'the actor and the triggering actor differ; only the person who dispatched the run may use it';
  if (isBot(actor)) return 'a bot cannot use the control workflow';
  const branch = await defaultBranch(gh);
  if (branch === '' || run.ref !== `refs/heads/${branch}`) return `the run is on ${JSON.stringify(run.ref)}, not the default branch`;

  // An unreadable config (the contents API failing, not a missing or invalid file) must not stop a pause either; any
  // other mode has no fallback, so its failure surfaces as a failed request.
  let loaded: Awaited<ReturnType<typeof loadControlRoles>>;
  try {
    loaded = await loadControlRoles(gh, branch, run.authMode);
  } catch (err) {
    if (mode !== 'pause') throw err;
    loaded = { error: `${CONFIG_PATH} could not be read: ${errorText(err).split('\n')[0]?.slice(0, 120)}` };
  }
  if ('roles' in loaded) {
    const authority: Authority = createAuthority(loaded.roles, (login) => collaboratorRole(gh, login));
    // Both names are checked, though they are equal on a first attempt: the role is the requirement, not the match.
    for (const login of [run.actor, run.triggeringActor]) {
      if (!(await holdsAny(authority, MODE_ROLES[mode], login))) return `${login} does not hold the ${MODE_ROLES[mode].join(' or ')} role for ${mode}`;
    }
    return null;
  }
  // A config that cannot be read must not leave nobody able to pause. Admin and maintain may, nobody else; every other
  // mode needs the configured roles.
  if (mode !== 'pause') return `the roles could not be loaded (${loaded.error}), so ${mode} is refused`;
  for (const login of [run.actor, run.triggeringActor]) {
    const role = await collaboratorRole(gh, login);
    if (role !== 'admin' && role !== 'maintain') return `the roles could not be loaded (${loaded.error}), and ${login} is not an admin or maintainer, so pause is refused`;
  }
  return null;
}

// Appends the record and reads it back: it counts only if it is now the effective one.
async function append(gh: Gh, key: string, issue: number, record: ControlRecord): Promise<{ id: number | null; confirmed: boolean; after: ControlState }> {
  const id = await createComment(gh, issue, renderControlRecord(key, issue, record));
  const after = await readControl(gh, key, String(issue));
  const confirmed = !after.broken && !after.retired && after.record?.rev === record.rev && after.record.paused === record.paused;
  return { id, confirmed, after };
}

// A record that follows the effective one, or the first of a new chain when none counts (a rotated key).
const next = (s: ControlState, paused: boolean, actor: string, now: Date): ControlRecord => ({ version: 1, rev: (s.record?.rev ?? 0) + 1, prev: s.record ? (s.hash ?? null) : null, paused, actor, at: now.toISOString() });

export const CONTROL_ISSUE_TITLE = 'Factory control record';
// Pages of open issues, newest first (an orphan is recent), an init looks through for one an earlier init created.
const INIT_SCAN_PAGES = 10;

// An open control issue an earlier init created whose variable was never set (the CLI failed after the workflow ran, or init was
// dispatched twice): the factory's own issue, under the title init gives it, holding exactly the first record, unpaused. It is
// found by author and title only to be offered back to the same init; once the variable names it, nothing looks for it this way.
// Anything else under that title (paused, more records, a broken chain) is not reused: init then refuses and a person decides.
async function earlierInit(gh: Gh, key: string): Promise<{ issue: number; state: ControlState } | { refused: string } | null> {
  for (let page = 1; page <= INIT_SCAN_PAGES; page++) {
    const rows = await gh.call('GET', `/repos/${gh.repo}/issues?state=open&sort=created&direction=desc&per_page=100&page=${page}`);
    if (!Array.isArray(rows)) throw new Error('the open issues came back malformed');
    for (const r of rows) {
      const n = num(dig(r, 'number'));
      if (n === null || dig(r, 'pull_request') !== undefined || dig(r, 'user', 'login') !== ROUTER_LOGIN || dig(r, 'title') !== CONTROL_ISSUE_TITLE) continue;
      const state = await readControl(gh, key, String(n));
      const records = state.records ?? [];
      if (state.broken === undefined && !state.retired && state.record?.rev === 1 && !state.record.paused && records.length === 1) return { issue: n, state };
      return { refused: `the open issue #${n} looks like an earlier control issue but does not hold exactly one unpaused first record; close it, or set ${CONTROL_ISSUE_VARIABLE} to it if it is the one in use, then run init again` };
    }
    if (rows.length < 100) return null;
  }
  return null;
}

async function init(gh: Gh, key: string, run: ControlRun, now: Date): Promise<ControlOutcome> {
  if (run.controlIssue !== undefined && run.controlIssue !== '') {
    // Already initialised: never a second issue. Whatever is wrong with the first needs a person, not another init.
    const state = await readControl(gh, key, run.controlIssue);
    if (state.broken !== undefined || state.record === null) return out(false, ...describe('init', 'refused', state, `${CONTROL_ISSUE_VARIABLE} is set but the control record is unusable (${state.broken ?? 'no record counts with this key'}); fix or unset it, then run init again`));
    return out(true, ...describe('init', 'unchanged', state, 'the control record is already initialised'));
  }
  // An earlier init that created the issue but whose variable was never set: offer that issue again, never a second one.
  const earlier = await earlierInit(gh, key);
  if (earlier !== null && 'refused' in earlier) return out(false, `init: refused: ${earlier.refused}`);
  if (earlier !== null) return out(true, ...describe('init', 'unchanged', earlier.state, `an earlier init created control issue #${earlier.issue} and its variable was never set; next: set the repository variable ${CONTROL_ISSUE_VARIABLE} to ${earlier.issue} (the workflow cannot set variables)`));
  const res = await gh.call('POST', `/repos/${gh.repo}/issues`, {
    title: CONTROL_ISSUE_TITLE,
    body: 'Pause and resume records for the agent factory. Only the factory control workflow writes here: do not edit or delete its comments, and do not rely on this issue\'s labels or title. The repository variable `FACTORY_CONTROL_ISSUE` names this issue.',
  });
  const issue = num(dig(res, 'number'));
  if (issue === null) return out(false, 'init: GitHub did not return the new issue number');
  const written = await append(gh, key, issue, { version: 1, rev: 1, prev: null, paused: false, actor: run.actor, at: now.toISOString() });
  if (!written.confirmed) return out(false, ...describe('init', 'failed', written.after, `the first control record on issue #${issue} was not confirmed; do not set ${CONTROL_ISSUE_VARIABLE}`));
  return out(true, ...describe('init', 'written', { ...written.after, commentId: written.id ?? written.after.commentId }, `next: set the repository variable ${CONTROL_ISSUE_VARIABLE} to ${issue} (the workflow cannot set variables)`));
}

async function change(gh: Gh, key: string, run: ControlRun, mode: 'pause' | 'resume', now: Date): Promise<ControlOutcome> {
  const paused = mode === 'pause';
  const state = await readControl(gh, key, run.controlIssue);
  if (state.uninitialised) return out(false, `${mode}: control is not initialised (${CONTROL_ISSUE_VARIABLE} is unset); run init and set the variable first`);
  if (state.broken !== undefined) {
    // Already paused for a structural reason: nothing a pause could add. Resume must not paper over it.
    if (paused) return out(true, ...describe(mode, 'unchanged', state, `already paused: ${state.broken}; no record was written`));
    return out(false, ...describe(mode, 'refused', state, `resume refused: ${state.broken}`));
  }
  if (state.record && !state.retired && state.record.paused === paused) return out(true, ...describe(mode, 'unchanged', state, `already ${paused ? 'paused' : 'resumed'}; no record was written`));
  const issue = state.issue;
  if (issue === undefined) return out(false, `${mode}: no control issue`);
  const written = await append(gh, key, issue, next(state, paused, run.actor, now));
  const lines = describe(mode, written.confirmed ? 'written' : 'failed', { ...written.after, commentId: written.confirmed ? (written.id ?? written.after.commentId) : written.after.commentId });
  if (!written.confirmed) return out(false, ...lines, `${mode}: the new record is not confirmed as the effective one; the control is unchanged or was overtaken`);
  return out(true, ...lines);
}

// Runs one control request. Never throws for a refusal or an unreadable control: those are failed outcomes, and a
// failed run is how the CLI knows the request did not take effect.
export async function runControl(gh: Gh, key: string, run: ControlRun, now: Date): Promise<ControlOutcome> {
  if (!isMode(run.mode)) return out(false, `unknown control mode ${JSON.stringify(run.mode)}; the modes are ${CONTROL_MODES.join(', ')}`);
  const mode = run.mode;
  try {
    const refusal = await authorize(gh, run, mode);
    if (refusal !== null) return out(false, `${mode}: refused: ${refusal}`);
    if (mode === 'init') return await init(gh, key, run, now);
    if (mode === 'status') {
      const state = await readControl(gh, key, run.controlIssue);
      if (state.uninitialised) return out(true, ...describe('status', 'unchanged', state, 'control is not initialised'));
      return out(true, ...describe('status', 'unchanged', state, `effective now: ${isPausedNow(state, undefined) ? 'paused' : 'not paused'} by the record${state.broken ? ` (broken: ${state.broken})` : ''}`));
    }
    return await change(gh, key, run, mode, now);
  } catch (err) {
    return out(false, `${mode}: could not read or write the control record: ${errorText(err).split('\n')[0]?.slice(0, 300)}`);
  }
}

export type ReportRun = { nonce: string; factorySha: string; sourceSha: string; runId: number; runAttempt: number };

// The report of a request that succeeded: what it did (the summary's head line) and, for status, every in-flight issue
// verified with the key. null when the outcome's first line is not a head line, which is a bug here, not a result.
export async function buildReport(gh: Gh, key: string, outcome: ControlOutcome, run: ReportRun): Promise<ControlReport | null> {
  const facts = parseHead(outcome.lines[0] ?? '');
  if (!outcome.ok || facts === null) return null;
  if (facts.mode === 'status') return inspectControl(gh, key, run.nonce, { ...run, facts });
  return baseReport(run.nonce, gh.repo, { ...run, facts });
}

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

async function main(): Promise<void> {
  const gh = client(env('GITHUB_TOKEN'), env('GITHUB_REPOSITORY'));
  const run: ControlRun = {
    mode: process.env.FACTORY_CONTROL_MODE ?? '',
    controlIssue: process.env.FACTORY_CONTROL_ISSUE,
    eventName: process.env.FACTORY_EVENT_NAME ?? '',
    ref: process.env.FACTORY_REF ?? '',
    runAttempt: process.env.FACTORY_RUN_ATTEMPT ?? '',
    actor: process.env.FACTORY_ACTOR ?? '',
    triggeringActor: process.env.FACTORY_TRIGGERING_ACTOR ?? '',
    authMode: process.env.FACTORY_AUTH_MODE ?? '',
  };
  const key = env('FACTORY_SIGNING_KEY');
  const outcome = await runControl(gh, key, run, new Date());
  for (const l of outcome.lines) console.log(l);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${outcome.lines.map((l) => `- ${l}`).join('\n')}\n`);
  if (!outcome.ok) process.exit(1);
  let report: ControlReport | null;
  try {
    report = await buildReport(gh, key, outcome, {
      nonce: process.env.FACTORY_NONCE ?? '',
      factorySha: env('FACTORY_SHA'),
      sourceSha: env('GITHUB_SHA'),
      runId: Number(env('GITHUB_RUN_ID')),
      runAttempt: Number(env('GITHUB_RUN_ATTEMPT')),
    });
  } catch (err) {
    // A request that cannot be reported as confirmed is not confirmed: the run fails, and the CLI says so.
    console.error(`the control report could not be built: ${errorText(err).split('\n')[0]}`);
    process.exit(1);
  }
  if (report === null) {
    console.error('the control request produced no report');
    process.exit(1);
  }
  const dir = env('FACTORY_REPORT_DIR');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, REPORT_FILE), `${JSON.stringify(report)}\n`);
}

if (isEntryPoint(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(errorText(err));
    process.exit(1);
  });
}
