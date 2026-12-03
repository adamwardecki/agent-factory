// The control report: what the remote control workflow tells the CLI. GitHub cannot hand an Actions secret to the CLI,
// so only a workflow can check a signature. The workflow's `status` mode (and every other mode, with fewer fields) writes
// this report as a run artifact; the CLI trusts it only after checking the run that produced it (cli/control.ts), never
// because of what the artifact says about itself. Nothing here ever carries a secret, a comment body or a log.
//
// inspectControl is the workflow side: it verifies each in-flight issue's signed state with the key and reports the
// signature status, the state only when the signature is ok, the PR head and the runs. parseControlReport is the CLI
// side: a strict reader of the artifact's bytes that refuses anything it does not recognise.

import { branchFor, parseRunTitle, ROUTER_LOGIN, RUNNER_FOR, STAGE_WORKFLOW_FILE, STAGES, STATE_VERSION, stageLabel } from './config.ts';
import type { ControlState } from './control-record.ts';
import { branchHead, type Gh, listComments, openIssuesWithLabel } from './github.ts';
import { dig, isStageRun, num, rows, str } from './json.ts';
import { type FactoryState, parseState, renderState, stateVersion } from './markers.ts';
import { check } from './sign.ts';
import { isRecord } from './util.ts';

export const REPORT_ARTIFACT = 'factory-control-report';
export const REPORT_FILE = 'control-report.json';
export const REPORT_MAX_BYTES = 512 * 1024;
// The CLI's nonce: 128 random bits in hex. It is in the run's title, so it is not a secret, only a name for one dispatch.
export const NONCE = /^[0-9a-f]{32}$/;

export const MODES = ['init', 'pause', 'resume', 'status'] as const;
export type Mode = (typeof MODES)[number];
export const RESULTS = ['written', 'unchanged', 'refused', 'failed'] as const;
export type Result = (typeof RESULTS)[number];

// The status of an issue's newest state comment by the factory's identity. none: it has none.
export type Signature = 'ok' | 'retired-key' | 'bad' | 'unsigned' | 'none';
const SIGNATURES: readonly Signature[] = ['ok', 'retired-key', 'bad', 'unsigned', 'none'];

export type ControlIssue = {
  number: number;
  signature: Signature;
  // Only when the signature is ok, and only a state this release can read.
  state?: FactoryState;
  // The state was written by a later release: this one cannot read it, and says so instead of guessing.
  newer?: true;
  // The version the newest state comment was written in, when its signature is ok (also for a state this release cannot read):
  // the one fact a compatibility check needs about a state it may not be able to parse. A control workflow from before this field
  // leaves it out, and the reader then falls back to the version the state itself would be written in (markers.ts versionFor).
  recordVersion?: number;
  pr: number | null;
  prHead: string | null;
  // The active stage run for the state's current attempt, when there is one.
  runId: number | null;
  links: { name: string; url: string }[];
};

// What the control request did, as the first line of its run summary says: the CLI's confirmation of a pause or a resume.
// retired is present (and true) only when the control record's newest comment was signed with a key that has since been replaced and no
// record of the current key follows it: the one fact `resume --reseal` needs the workflow to have verified. Absent means not retired, and
// what a control workflow from before the field says.
export type ControlFacts = { mode: Mode; result: Result; issue: number | null; rev: number | null; commentId: number | null; paused: boolean; retired?: true };

export type ControlReport = {
  version: 1;
  nonce: string;
  repo: string;
  // The commit of the reusable workflow that ran (job.workflow_sha) and of the default branch it read (github.sha).
  factorySha: string;
  sourceSha: string;
  runId: number;
  runAttempt: number;
  // What the signed record says. The FACTORY_PAUSED variable is not here: the CLI reads that itself.
  paused: boolean;
  control: ControlFacts;
  // Whether issues and activeRunIds were looked at: only a status run does, and an empty list from a run that did not
  // is not "nothing in flight".
  inspected: boolean;
  issues: ControlIssue[];
  activeRunIds: number[];
};

export type ReportContext = { factorySha: string; sourceSha: string; runId: number; runAttempt: number; facts: ControlFacts };

// The head line of the control run summary. One format, written by control-main.ts and read here.
export const headLine = (f: ControlFacts): string => `factory-control: mode=${f.mode} result=${f.result} issue=${f.issue ?? 'none'} rev=${f.rev ?? 'none'} comment=${f.commentId ?? 'none'} paused=${f.paused}${f.retired ? ' retired=true' : ''}`;

export function parseHead(line: string): ControlFacts | null {
  const m = /^factory-control: mode=([a-z]+) result=([a-z]+) issue=(\d+|none) rev=(\d+|none) comment=(\d+|none) paused=(true|false)( retired=true)?$/.exec(line);
  const mode = MODES.find((x) => x === m?.[1]);
  const result = RESULTS.find((x) => x === m?.[2]);
  if (!m || !mode || !result) return null;
  const n = (v: string | undefined) => (v === undefined || v === 'none' ? null : Number(v));
  return { mode, result, issue: n(m[3]), rev: n(m[4]), commentId: n(m[5]), paused: m[6] === 'true', ...(m[7] ? { retired: true as const } : {}) };
}

// Facts from a control state, for a request that only read it.
export function factsOf(mode: Mode, result: Result, s: ControlState): ControlFacts {
  const paused = s.record?.paused === true || s.retired || s.broken !== undefined;
  return { mode, result, issue: s.issue ?? null, rev: s.record?.rev ?? null, commentId: s.commentId ?? null, paused, ...(s.retired ? { retired: true as const } : {}) };
}

// The newest state comment by the factory's identity, with its signature status. A comment by anyone else is not a state
// whatever it says, and an unsigned or altered one is reported, not skipped, so a report never shows an older state that
// the router would skip over while the newest one is damaged.
function newestState(comments: readonly { author: string; body: string }[], issue: number, key: string): Pick<ControlIssue, 'signature' | 'state' | 'newer' | 'recordVersion'> {
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i];
    if (!c || c.author !== ROUTER_LOGIN) continue;
    const version = stateVersion(c.body);
    if (version === null) continue;
    const signature = check(key, issue, 'state', c.body);
    if (signature !== 'ok') return { signature };
    // A version that is not a whole number above zero reads as MAX_SAFE_INTEGER (markers.ts stateVersion): it names nothing.
    const recordVersion = version < Number.MAX_SAFE_INTEGER ? version : undefined;
    if (version > STATE_VERSION) return { signature, newer: true, ...(recordVersion === undefined ? {} : { recordVersion }) };
    const state = parseState(c.body);
    return state ? { signature, state, recordVersion: version } : { signature: 'bad' };
  }
  return { signature: 'none' };
}

const RUNS_PAGES = 5;

// Active (queued or running) stage runs of this repo: the stage file, dispatched, titled like a stage run.
export async function activeStageRuns(gh: Gh): Promise<{ id: number; workflow: string; issue: number; attempt: string }[]> {
  const out: { id: number; workflow: string; issue: number; attempt: string }[] = [];
  for (const status of ['queued', 'in_progress']) {
    for (let page = 1; ; page++) {
      if (page > RUNS_PAGES) throw new Error(`more than ${RUNS_PAGES * 100} ${status} stage runs; the active runs cannot be listed`);
      const batch = rows(dig(await gh.call('GET', `/repos/${gh.repo}/actions/workflows/${STAGE_WORKFLOW_FILE}/runs?event=workflow_dispatch&status=${status}&per_page=100&page=${page}`), 'workflow_runs'));
      for (const r of batch) {
        const title = isStageRun(r, gh.repo) ? parseRunTitle(str(dig(r, 'display_title'))) : null;
        const id = num(dig(r, 'id'));
        if (title && id !== null) out.push({ id, ...title });
      }
      if (batch.length < 100) break;
    }
  }
  return out;
}

// The open issues carrying a stage label, sorted: the issues the factory has in flight.
async function inFlight(gh: Gh): Promise<number[]> {
  const found = new Set<number>();
  for (const s of STAGES) if (s !== 'done') for (const n of await openIssuesWithLabel(gh, stageLabel(s))) found.add(n);
  return [...found].sort((a, b) => a - b);
}

// Verifies every in-flight issue's signed state and lists the active stage runs. Reads only.
export async function inspectIssues(gh: Gh, key: string): Promise<{ issues: ControlIssue[]; activeRunIds: number[] }> {
  const runs = await activeStageRuns(gh);
  const issues: ControlIssue[] = [];
  for (const number of await inFlight(gh)) {
    const found = newestState(await listComments(gh, number), number, key);
    const issue: ControlIssue = { number, ...found, pr: found.state?.pr ?? null, prHead: null, runId: null, links: [{ name: 'issue', url: `https://github.com/${gh.repo}/issues/${number}` }] };
    if (found.state) {
      const want = RUNNER_FOR[found.state.stage];
      const run = want && found.state.attempt ? runs.find((r) => r.issue === number && r.workflow === want && r.attempt === found.state?.attempt) : undefined;
      issue.runId = run?.id ?? null;
      if (issue.pr !== null) {
        issue.prHead = await branchHead(gh, branchFor(number));
        issue.links.push({ name: 'pull request', url: `https://github.com/${gh.repo}/pull/${issue.pr}` });
      }
      for (const url of found.state.runs) if (url.startsWith(`https://github.com/${gh.repo}/actions/runs/`) && issue.links.length < 12) issue.links.push({ name: 'run', url });
      if (run) issue.links.push({ name: 'active run', url: `https://github.com/${gh.repo}/actions/runs/${run.id}` });
    }
    issues.push(issue);
  }
  return { issues, activeRunIds: runs.map((r) => r.id).sort((a, b) => a - b) };
}

export function baseReport(nonce: string, repo: string, ctx: ReportContext): ControlReport {
  return { version: 1, nonce: NONCE.test(nonce) ? nonce : '', repo, factorySha: ctx.factorySha, sourceSha: ctx.sourceSha, runId: ctx.runId, runAttempt: ctx.runAttempt, paused: ctx.facts.paused, control: ctx.facts, inspected: false, issues: [], activeRunIds: [] };
}

// The full report of a status request: the facts of the control record plus every in-flight issue verified remotely.
export async function inspectControl(gh: Gh, key: string, nonce: string, ctx: ReportContext): Promise<ControlReport> {
  return { ...baseReport(nonce, gh.repo, ctx), inspected: true, ...(await inspectIssues(gh, key)) };
}

// ---- the CLI's side: a strict reader ---------------------------------------------------------------------------------

const bad = (what: string): never => {
  throw new Error(`the control report is malformed: ${what}`);
};
const keys = (o: Record<string, unknown>, allowed: readonly string[], where: string) => {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) bad(`${where} has an unknown field ${JSON.stringify(k)}`);
};
const whole = (v: unknown, what: string): number => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : bad(`${what} is not a whole number`));
const nullableWhole = (v: unknown, what: string): number | null => (v === null ? null : whole(v, what));
const text = (v: unknown, what: string, max = 300): string => (typeof v === 'string' && v.length <= max ? v : bad(`${what} is not a short string`));

function parseIssue(raw: unknown, repo: string): ControlIssue {
  if (!isRecord(raw)) return bad('an issue entry is not an object');
  keys(raw, ['number', 'signature', 'state', 'newer', 'recordVersion', 'pr', 'prHead', 'runId', 'links'], 'an issue entry');
  const number = whole(raw.number, 'issue number');
  const signature = SIGNATURES.find((s) => s === raw.signature);
  if (!signature) return bad(`issue #${number} has an unknown signature status`);
  const out: ControlIssue = { number, signature, pr: nullableWhole(raw.pr, 'pr'), prHead: raw.prHead === null ? null : text(raw.prHead, 'prHead', 64), runId: nullableWhole(raw.runId, 'runId'), links: [] };
  if (raw.state !== undefined) {
    // Only a verified signature carries a state. The state goes through the router's own reader, so a field it does not
    // know is dropped and a malformed one is refused.
    if (signature !== 'ok') bad(`issue #${number} has a state without a verified signature`);
    let parsed: FactoryState | null = null;
    try {
      parsed = parseState(renderState(raw.state as FactoryState));
    } catch {
      parsed = null;
    }
    if (!parsed) bad(`issue #${number}'s state is not a state this release reads`);
    out.state = parsed ?? undefined;
  }
  if (raw.newer !== undefined) {
    if (raw.newer !== true) bad('newer must be true when present');
    out.newer = true;
  }
  if (raw.recordVersion !== undefined) {
    if (signature !== 'ok') bad(`issue #${number} has a record version without a verified signature`);
    const v = whole(raw.recordVersion, 'recordVersion');
    if (v < 1) bad('recordVersion must be at least 1');
    out.recordVersion = v;
  }
  if (!Array.isArray(raw.links) || raw.links.length > 16) return bad(`issue #${number}'s links are not a short list`);
  for (const l of raw.links) {
    if (!isRecord(l)) return bad('a link is not an object');
    keys(l, ['name', 'url'], 'a link');
    const url = text(l.url, 'a link url', 200);
    // Only links into this repo, so a report cannot point the CLI's reader anywhere else.
    if (!url.startsWith(`https://github.com/${repo}/`)) bad(`a link leaves ${repo}`);
    out.links.push({ name: text(l.name, 'a link name', 40), url });
  }
  return out;
}

export function parseControlReport(bytes: string): ControlReport {
  if (bytes.length > REPORT_MAX_BYTES) bad('it is larger than the limit');
  let raw: unknown;
  try {
    raw = JSON.parse(bytes);
  } catch {
    return bad('it is not JSON');
  }
  if (!isRecord(raw)) return bad('it is not an object');
  keys(raw, ['version', 'nonce', 'repo', 'factorySha', 'sourceSha', 'runId', 'runAttempt', 'paused', 'control', 'inspected', 'issues', 'activeRunIds'], 'the report');
  if (raw.version !== 1) bad(`version ${JSON.stringify(raw.version)} is not 1`);
  const repo = text(raw.repo, 'repo', 140);
  const c = raw.control;
  if (!isRecord(c)) return bad('control is missing');
  keys(c, ['mode', 'result', 'issue', 'rev', 'commentId', 'paused', 'retired'], 'control');
  if (c.retired !== undefined && c.retired !== true) bad('control.retired must be true when present');
  const mode = MODES.find((m) => m === c.mode);
  const result = RESULTS.find((r) => r === c.result);
  if (!mode || !result || typeof c.paused !== 'boolean' || typeof raw.paused !== 'boolean') return bad('control has an unknown mode, result or paused flag');
  if (raw.paused !== c.paused) bad('paused disagrees with the control facts');
  if (typeof raw.inspected !== 'boolean' || !Array.isArray(raw.issues) || !Array.isArray(raw.activeRunIds)) return bad('issues or activeRunIds is not a list');
  if (!raw.inspected && (raw.issues.length > 0 || raw.activeRunIds.length > 0)) bad('a run that did not inspect lists issues');
  const sha = (v: unknown, what: string) => (typeof v === 'string' && /^[0-9a-f]{40}$/.test(v) ? v : bad(`${what} is not a commit SHA`));
  return {
    version: 1,
    nonce: typeof raw.nonce === 'string' && (raw.nonce === '' || NONCE.test(raw.nonce)) ? raw.nonce : bad('nonce is malformed'),
    repo,
    factorySha: sha(raw.factorySha, 'factorySha'),
    sourceSha: sha(raw.sourceSha, 'sourceSha'),
    runId: whole(raw.runId, 'runId'),
    runAttempt: whole(raw.runAttempt, 'runAttempt'),
    paused: raw.paused,
    control: { mode, result, issue: nullableWhole(c.issue, 'control.issue'), rev: nullableWhole(c.rev, 'control.rev'), commentId: nullableWhole(c.commentId, 'control.commentId'), paused: c.paused, ...(c.retired === true ? { retired: true as const } : {}) },
    inspected: raw.inspected,
    issues: raw.issues.map((i) => parseIssue(i, repo)),
    activeRunIds: raw.activeRunIds.map((n) => whole(n, 'an active run id')),
  };
}
