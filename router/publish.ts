// The publish job: the only place a stage's output reaches GitHub. Two steps.
//   collect  local only: reads and checks every output file and the bundle against the stage's contract, and returns
//            the writes to make. If anything is wrong, nothing has been written.
//   publish  makes the writes in order. Immediately before each REST or GraphQL mutation, after the reads that decided
//            on it, and before the git push, it asks guardPublication (mutations.ts) to re-read the control record, the
//            signed state, any /stop nobody has reconciled yet and the installed caller pins, and writes nothing if the
//            factory is paused, this run is no longer the current attempt of its stage, an authorized /stop is pending,
//            or a pin moved. A request already sent finishes; nothing is rolled back. Each write is idempotent for the
//            attempt, so running the job again after a partial failure is safe.
// Runs agent-factory code only; never the target repo's.
// Usage: node --no-warnings router/publish.ts
// Env: GITHUB_TOKEN, GITHUB_REPOSITORY, FACTORY_SIGNING_KEY, FACTORY_PAUSED and FACTORY_CONTROL_ISSUE (what the caller
// captured), FACTORY_SHA (the commit of the reusable workflow that is running), OUT_DIR (the agent's .factory/out),
// REPO_DIR (a full clone of the target repo), and the prepare job's outputs: STAGE, ISSUE, ATTEMPT, BASE_SHA,
// BRANCH_SHA, GATED_SHA, PR, FIX_REASON, DEFAULT_BRANCH, PREPARED_SHA (the commit that ran prepare). OUTPUT_VERSION (1 or 2; absent
// means 1) names the output contract the attempt was started under: it comes from prepare's outputs, which come from the signed state,
// and is never something read from the agent's files. GITHUB_RUN_ID and
// GITHUB_RUN_ATTEMPT are the job's own.

import { appendFileSync, closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { isEntryPoint } from '../cli/entry.ts';
import { stale } from './attempt.ts';
import { ATTEMPT, branchFor, ROUTER_LOGIN, STAGE_WORKFLOWS, type StageWorkflow } from './config.ts';
import { type BundleOptions, ContractError, checkBundle, checkPlan, checkReview, checkText, type Git, gitIn, inert, MAX_BUNDLE_BYTES, MAX_TEXT, splitPr } from './contract.ts';
import { ControlBlocked, type ControlDeps, readFresh } from './control.ts';
import { loadControlRoles } from './control-main.ts';
import { readControl } from './control-record.ts';
import { type Environment, parseEnvironment } from './environment.ts';
import { addLabel, client, createComment, createPull, findOpenPull, listComments, listReviews, postReview, updatePull } from './github.ts';
import { attemptOf, FIX_REASONS, type FixReason, parseReview, stampReview, withAttempt } from './markers.ts';
import { checkProtocol, guardedGh, guardPublication, type MutationGuard } from './mutations.ts';
import { type SigKind, sign, verify } from './sign.ts';
import { readCompletionResult, readPlanResult, readReviewResult, readStageJson, renderPlan, renderReview, type Stamp } from './stage-output.ts';
import { errorText, oneOf } from './util.ts';

// What the prepare job fixed before the agent ran. They arrive as job outputs, which the agent job can't change.
export type PublishInput = {
  stage: StageWorkflow;
  issue: number;
  attempt: string;
  baseSha: string; // the default branch's head when the stage started
  branchSha: string | null; // the factory branch's head then; null when the branch did not exist
  gatedSha: string | null; // the PR head the diff gate checked (review, fix)
  pr: number | null;
  fixReason: FixReason | null;
  defaultBranch: string;
  // The commit of the reusable workflow that is running, from the job's own context (never from the agent's output): every
  // installed caller must pin it, or the guard refuses until they are reconciled.
  factorySha: string;
  // The commit that ran this attempt's prepare job, from its job outputs (never from the agent's output). It must be the commit that is
  // publishing: the contract an attempt runs under was fixed by one release, and a publisher of another may not write it.
  preparedSha: string;
  // The output contract the attempt was started under, from the workflow (never from a file the agent wrote): 1 is the Markdown
  // contract, 2 the JSON sidecars of router/stage-output.ts. A version 2 attempt that did not write its sidecars is an output that
  // broke its contract; it is never read as Markdown, and a version 1 attempt is never read as JSON.
  outputVersion: 1 | 2;
  // This run, from the job's own context: stamped into the records the publisher renders for contract 2.
  runId: string;
  runAttempt: number;
};

// The agent's output directory.
export type Files = { read(name: string): string; size(name: string): number; path(name: string): string };

// The agent's output directory on disk. Only plain files count: an uploaded artifact could hold a symlink to anything on the runner.
// A name is opened once, without following a link (O_NOFOLLOW) and without blocking on a pipe (O_NONBLOCK), and everything after that
// is judged on the descriptor (fstat), so a name that is swapped for a link between a check and a read cannot redirect the read.
// A file is checked for size before it is read into memory.
export function fsFiles(dir: string): Files {
  const notPlain = (name: string) => new ContractError(`.factory/out/${name} is not a regular file`);
  // The descriptor of a plain file, or null when there is no such name. A link, a directory, a pipe or anything else is refused.
  const open = (name: string): { fd: number; size: number } | null => {
    let fd: number;
    try {
      fd = openSync(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return null;
      // ELOOP: the name is a link (macOS and Linux both say so for O_NOFOLLOW); EACCES and the rest cannot be read, so are not plain files.
      throw notPlain(name);
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw notPlain(name);
      return { fd, size: st.size };
    } catch (err) {
      closeSync(fd);
      throw err;
    }
  };
  return {
    path: (name) => join(dir, name),
    size: (name) => {
      const f = open(name);
      if (!f) return 0;
      closeSync(f.fd);
      return f.size;
    },
    read: (name) => {
      const f = open(name);
      if (!f) throw new ContractError(`the agent did not write .factory/out/${name}`);
      try {
        // MAX_TEXT characters, at most four bytes each.
        if (f.size > MAX_TEXT * 4) throw new ContractError(`.factory/out/${name} is ${f.size} bytes, larger than the ${MAX_TEXT * 4} a text file may be`);
        const buf = Buffer.alloc(f.size);
        let got = 0;
        while (got < f.size) {
          const n = readSync(f.fd, buf, got, f.size - got, got);
          if (n === 0) break;
          got += n;
        }
        return buf.toString('utf8', 0, got);
      } finally {
        closeSync(f.fd);
      }
    },
  };
}

export type Write =
  | { kind: 'comment'; on: number; sig: SigKind; body: string }
  | { kind: 'label'; label: string }
  | { kind: 'push'; branch: string; tip: string; expect: string | null }
  | { kind: 'pull'; title: string; body: string; head: string; base: string }
  | { kind: 'review'; pr: number; body: string; sha: string };

const SHA = /^[0-9a-f]{40}$/;

function bundleTip(files: Files, git: Git, base: string, opts: BundleOptions): string {
  if (files.size('branch.bundle') > MAX_BUNDLE_BYTES) throw new ContractError(`branch.bundle is larger than ${MAX_BUNDLE_BYTES} bytes`);
  return checkBundle(git, files.path('branch.bundle'), base, opts).tip;
}

// The dependency policy for the commits of a bundle (build, fix): without the environment it cannot be applied, and a bundle that
// was not checked is not published.
function dependencyGate(i: PublishInput, environment: Environment | undefined): NonNullable<BundleOptions['dependencies']> {
  if (!environment) throw new Error(`the ${i.stage} stage has no environment recorded, so the commits' dependencies cannot be checked and nothing is published`);
  return { baseline: i.baseSha, environment };
}

// The sidecar every build or fix under contract 2 writes beside its bundle: its completion. A bundle without one is not a result.
function requireCompletion(i: PublishInput, files: Files): void {
  if (i.outputVersion === 2) readCompletionResult(readStageJson(files, 'completion.json'));
}

// What the publisher alone knows about a record: the release that is running, this run, the commit the stage worked from, the attempt.
const stamp = (i: PublishInput, sha: string): Stamp => ({ release: i.factorySha, run: i.runId, runAttempt: i.runAttempt, sha, attempt: i.attempt });

// A touch with no trailing slash must not be a directory at the commit the stage started from, and one with it must not be a file: the
// router's risky-path check reads a bare name that looks like a file as one, so a directory declared that way would slip past it. A
// path that does not exist yet (new work) is whatever its spelling says.
function checkTouchKinds(git: Git, base: string, touches: readonly string[]): void {
  // Without the commit the check cannot run, and "cannot tell" must never read as "no such path": that is a fault of the job's
  // clone, not of the agent's output, so it is a plain error (a failed publish), not a contract failure.
  try {
    git(['cat-file', '-e', `${base}^{commit}`]);
  } catch {
    throw new Error(`the commit ${base} the stage started from is not in the publish job's clone, so the plan's touches cannot be checked and nothing is published`);
  }
  const kind = (path: string): string | null => {
    try {
      return git(['cat-file', '-t', `${base}:${path}`]);
    } catch {
      return null;
    }
  };
  for (const t of touches) {
    if (t.endsWith('/')) {
      if (kind(t.slice(0, -1)) === 'blob') throw new ContractError(`plan.json touches ${JSON.stringify(t)}, with a trailing slash, but it is a file`);
    } else if (kind(t) === 'tree') {
      throw new ContractError(`plan.json touches ${JSON.stringify(t)}, which is a directory: write it with a trailing slash`);
    }
  }
}

// Everything the stage will write, or a ContractError. No network, no remote change.
// `environment` is the one prepare normalized from the default branch (a job output): build and fix need it, for the dependency policy.
export function collect(i: PublishInput, key: string, files: Files, git: Git, environment?: Environment): Write[] {
  if (i.outputVersion !== 1 && i.outputVersion !== 2) throw new Error(`the output contract ${JSON.stringify(i.outputVersion)} is not one this publisher reads, so nothing is published`);
  const branch = branchFor(i.issue);
  const signed = (kind: SigKind, text: string) => sign(key, i.issue, kind, withAttempt(text, i.attempt));
  switch (i.stage) {
    case 'plan': {
      if (i.outputVersion === 2) {
        const result = readPlanResult(readStageJson(files, 'plan.json'));
        const prose = files.read('plan.md');
        if (result.outcome === 'ready-for-agent') checkTouchKinds(git, i.baseSha, result.touches);
        const { kind, text } = renderPlan(result, prose, stamp(i, i.baseSha));
        return [
          { kind: 'comment', on: i.issue, sig: kind, body: signed(kind, text) },
          { kind: 'label', label: result.outcome },
        ];
      }
      const plan = checkPlan(files.read('outcome'), files.read('comment.md'));
      const kind = plan.outcome === 'ready-for-agent' ? 'brief' : 'note';
      return [
        { kind: 'comment', on: i.issue, sig: kind, body: signed(kind, plan.comment) },
        { kind: 'label', label: plan.outcome },
      ];
    }
    case 'build': {
      requireCompletion(i, files);
      const { title, body } = splitPr(files.read('pr.md'));
      const tip = bundleTip(files, git, i.baseSha, { dependencies: dependencyGate(i, environment) });
      return [
        // The lease is on the head prepare saw: a retry must not replace commits someone pushed while the builder ran.
        { kind: 'push', branch, tip, expect: i.branchSha },
        { kind: 'pull', title, body: signed('pr', `${body}\n\nCloses #${i.issue}`), head: branch, base: i.defaultBranch },
      ];
    }
    case 'review': {
      if (i.pr === null || i.gatedSha === null) throw new ContractError('the review stage has no PR or reviewed commit recorded');
      if (i.outputVersion === 2) {
        // Counts and verdict come from the findings, the commit and attempt from prepare: the reviewer's prose decides none of them.
        const result = readReviewResult(readStageJson(files, 'review.json'));
        return [{ kind: 'review', pr: i.pr, body: sign(key, i.issue, 'review', renderReview(result, files.read('review.md'), stamp(i, i.gatedSha))), sha: i.gatedSha }];
      }
      // The reviewer wrote the counts; the commit it read and the attempt come from prepare, never from its text.
      const body = stampReview(checkReview(files.read('review.md')), i.gatedSha, i.attempt);
      if (body === null) throw new ContractError('the review must start with the factory review marker and whole counts');
      return [{ kind: 'review', pr: i.pr, body: sign(key, i.issue, 'review', body), sha: i.gatedSha }];
    }
    case 'fix': {
      if (i.pr === null || i.gatedSha === null) throw new ContractError('the fix stage has no PR or branch head recorded');
      requireCompletion(i, files);
      const note = inert(checkText(files.read('fix.md'), 'fix.md'));
      // A fix builds on the head the router checked, unless it is a rebase onto the default branch.
      const rebase = i.fixReason === 'rebase';
      const tip = bundleTip(files, git, rebase ? i.baseSha : i.gatedSha, { carried: rebase ? i.gatedSha : null, dependencies: dependencyGate(i, environment) });
      return [
        { kind: 'push', branch, tip, expect: i.gatedSha },
        { kind: 'comment', on: i.pr, sig: 'fix', body: signed('fix', note) },
      ];
    }
  }
}

// control carries the raw client and the signing key; every write goes through a guarded client built from it.
export type Deps = { git: Git; control: ControlDeps; log: (line: string) => void };

async function execute(w: Write, i: PublishInput, d: Deps, guard: MutationGuard): Promise<void> {
  const gh = guardedGh(d.control.gh, guard);
  const mine = (body: string, kind: SigKind) => verify(d.control.key, i.issue, kind, body);
  switch (w.kind) {
    case 'comment': {
      const have = await listComments(gh, w.on);
      if (have.some((c) => c.author === ROUTER_LOGIN && attemptOf(c.body) === i.attempt && mine(c.body, w.sig))) return d.log(`comment on #${w.on} already posted`);
      await createComment(gh, w.on, w.body);
      return;
    }
    case 'label':
      await addLabel(gh, i.issue, w.label);
      return;
    case 'push': {
      const remote = d.git(['ls-remote', 'origin', `refs/heads/${w.branch}`]).split(/\s/)[0] ?? '';
      if (remote === w.tip) return d.log(`${w.branch} is already at ${w.tip}`);
      // After the remote read that decided on it, immediately before the push.
      await guard();
      // An empty expected value means the branch must not exist.
      d.git(['push', '-q', `--force-with-lease=refs/heads/${w.branch}:${w.expect ?? ''}`, 'origin', `${w.tip}:refs/heads/${w.branch}`]);
      return;
    }
    case 'pull': {
      const open = await findOpenPull(gh, i.issue);
      if (open === null) await createPull(gh, w);
      else await updatePull(gh, open, { title: w.title, body: w.body });
      return;
    }
    case 'review': {
      const have = await listReviews(gh, w.pr);
      if (have.some((r) => r.author === ROUTER_LOGIN && parseReview(r.body)?.attempt === i.attempt && mine(r.body, 'review'))) return d.log(`review on #${w.pr} already posted`);
      await postReview(gh, w.pr, w.body, w.sha);
      return;
    }
  }
}

// 'stopped' when the run lost its authority part-way (a pause, a /stop, a block, a newer attempt): what was written
// before stays, and is inert (it names an attempt the router no longer accepts). A guard that could not tell (the
// control or the state unreadable, a caller pin that does not match this release) throws instead, so the job fails and
// says so; either way the write it guarded was never sent.
export async function publish(i: PublishInput, writes: readonly Write[], d: Deps): Promise<'done' | 'stopped'> {
  const guard = () => guardPublication(i, d.control);
  for (const w of writes) {
    try {
      await execute(w, i, d, guard);
    } catch (err) {
      if (!(err instanceof ControlBlocked)) throw err;
      d.log(`Not writing (${w.kind}): ${err.message} (${err.reason}).`);
      if (err.unverified) throw err;
      return 'stopped';
    }
  }
  return 'done';
}

// A publish that stopped did not make its stage's writes. The job still succeeds (nothing failed), but says so in the
// action's `stopped` output; the stage workflow then runs a step named STOPPED_STEP that fails, which the router reads
// from the jobs API as the conclusion `stopped`: no attempt is spent, and the stage starts again after the usual delay.
// A guard that could not tell (unreadable control or state, a moved pin) throws instead, and that is a failed job.
export const stoppedOutput = (result: 'done' | 'stopped'): string => (result === 'stopped' ? 'stopped=true\n' : '');

// An agent output that broke the stage's contract changed nothing, and the job says so: the workflow then fails a named step,
// which the router reads as an output-contract failure (retry the producer within its attempts). Only a ContractError counts;
// an API error or a guard that could not tell is a failed publish, which blocks the issue with its run. The step fails the
// job (the process itself exits cleanly), so no report is sent for it either; the sweep picks the finished run up.
export const contractOutput = (err: unknown): string => (err instanceof ContractError ? 'contract-failed=true\n' : '');

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

export function inputFromEnv(env: NodeJS.ProcessEnv): PublishInput {
  const stage = env.STAGE;
  const issue = Number(env.ISSUE);
  const attempt = env.ATTEMPT ?? '';
  if (!oneOf(STAGE_WORKFLOWS, stage) || !Number.isInteger(issue) || issue <= 0 || !ATTEMPT.test(attempt)) throw new Error('STAGE, ISSUE and ATTEMPT must name an agent stage, an issue number and an attempt');
  const sha = (name: string, required: boolean): string | null => {
    const v = env[name] ?? '';
    if (v === '' && !required) return null;
    if (!SHA.test(v)) throw new Error(`${name} must be a commit SHA`);
    return v;
  };
  const pr = env.PR ? Number(env.PR) : null;
  if (pr !== null && (!Number.isInteger(pr) || pr <= 0)) throw new Error('PR must be a pull request number');
  const fixReason = env.FIX_REASON ?? '';
  if (!env.DEFAULT_BRANCH) throw new Error('DEFAULT_BRANCH is not set');
  // Absent means the attempt predates the contract: 1. Only the workflow can set it, and only to a version this publisher knows.
  const rawVersion = env.OUTPUT_VERSION ?? '';
  const outputVersion = rawVersion === '' || rawVersion === '1' ? 1 : rawVersion === '2' ? 2 : null;
  if (outputVersion === null) throw new Error(`OUTPUT_VERSION must be 1 or 2, got ${JSON.stringify(rawVersion.slice(0, 20))}`);
  // The run identity is stamped only into contract 2 records. A contract 1 attempt never reads it, so a job that has none behaves as it
  // always did (and the fields hold nothing).
  const runId = outputVersion === 2 ? (env.GITHUB_RUN_ID ?? '') : '';
  if (outputVersion === 2 && !/^[1-9]\d{0,19}$/.test(runId)) throw new Error('GITHUB_RUN_ID must be a run id');
  const runAttempt = outputVersion === 2 ? (env.GITHUB_RUN_ATTEMPT ?? '') : '0';
  if (outputVersion === 2 && !/^[1-9]\d{0,5}$/.test(runAttempt)) throw new Error('GITHUB_RUN_ATTEMPT must be a whole number above zero');
  return {
    stage,
    issue,
    attempt,
    baseSha: sha('BASE_SHA', true) ?? '',
    branchSha: sha('BRANCH_SHA', false),
    gatedSha: sha('GATED_SHA', false),
    pr,
    fixReason: oneOf(FIX_REASONS, fixReason) ? fixReason : null,
    defaultBranch: env.DEFAULT_BRANCH,
    factorySha: sha('FACTORY_SHA', true) ?? '',
    preparedSha: sha('PREPARED_SHA', true) ?? '',
    outputVersion,
    runId,
    runAttempt: Number(runAttempt),
  };
}

async function main(): Promise<void> {
  const input = inputFromEnv(process.env);
  const out = need('OUT_DIR');
  const key = need('FACTORY_SIGNING_KEY');
  const files = fsFiles(out);
  const git = gitIn(need('REPO_DIR'));
  const needsEnvironment = input.stage === 'build' || input.stage === 'fix';
  const gh = client(need('GITHUB_TOKEN'), need('GITHUB_REPOSITORY'));
  // Who may /stop comes from factory.json on the default branch; with no roles a stop cannot be recognised, so nothing is
  // published.
  const roles = await loadControlRoles(gh, input.defaultBranch, process.env.FACTORY_AUTH_MODE ?? '');
  if ('error' in roles) throw new Error(`the roles that authorise a /stop could not be loaded, so nothing is published: ${roles.error}`);
  const control: ControlDeps = { gh, key, roles: roles.roles, readControl: (g, k) => readControl(g, k, process.env.FACTORY_CONTROL_ISSUE), captured: process.env.FACTORY_PAUSED };
  // Before the output is read: a run that is not the attempt's protocol is a mismatch of releases, not an output that broke its
  // contract, which would be retried and spend attempts. The guard checks it again before every write.
  // A run that is no longer the current attempt is left to the guard, which stops it quietly.
  const fresh = await readFresh(control, input.issue, input.pr);
  if (stale(fresh.state, input.stage, input.attempt) === null) checkProtocol(fresh.state, input, control);
  const writes = collect(input, key, files, git, needsEnvironment ? parseEnvironment(need('ENVIRONMENT')) : undefined);
  const d: Deps = { git, control, log: (line) => console.log(line) };
  const result = await publish(input, writes, d);
  console.log(`${input.stage} #${input.issue} ${input.attempt}: ${result}`);
  if (result === 'stopped') console.log(`::warning::${input.stage} #${input.issue} ${input.attempt} stopped before it finished writing; no attempt is spent.`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, stoppedOutput(result));
}

if (isEntryPoint(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(err instanceof ContractError ? `Contract: ${err.message}` : err instanceof ControlBlocked ? `::error::${err.message} (${err.reason})` : errorText(err));
    // Like a stopped publish, an output that broke its contract exits cleanly with an output: the workflow fails a named
    // step next, a mechanism the router already reads from the jobs API. Anything else fails the step where it stands.
    const flag = process.env.GITHUB_OUTPUT ? contractOutput(err) : '';
    if (flag === '') process.exit(1);
    appendFileSync(process.env.GITHUB_OUTPUT ?? '', flag);
  });
}
