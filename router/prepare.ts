// CLI for the prepare job of every stage: runs where the signing key is but the agent isn't.
//   1. Refuses unless the issue's signed state is at this stage and this attempt. A stale dispatch stops here.
//   2. Writes the stage's immutable inputs as job outputs (to $GITHUB_OUTPUT). The publish job takes them from
//      there, not from an artifact: the agent job could overwrite an artifact, but not another job's outputs.
//   3. For build, review and fix, writes <outDir>/context.md, and <outDir>/ci-run-id for a fix round after red checks.
// Usage: node --no-warnings router/prepare.ts <plan|build|verify|review|fix> <issue> <attempt> <outDir>
//   4. When the caller names the running factory commit (FACTORY_SHA), refuses while the factory is paused or its control
//      cannot be read, or an installed caller pins another commit: the agent never starts, instead of running for an hour
//      to be stopped by the publisher's guard. That check only saves the run; the publisher's guard decides.
//   5. Refuses an attempt whose protocol (router/protocol.ts) this run is not: another release started it, or this release does not read
//      its output contract. Whatever the protocol says is released as the `output-version` output (with `prepared-sha`, the commit that ran prepare), and written as
//      <outDir>/output-contract for every stage, the one place an agent is told which contract it writes.
//   6. For verify and fix, compares the gated PR head's dependency inputs with the baseline (router/dependencies.ts) in the clone at
// REPO_DIR, and releases nothing when they differ (the dependency-change output, or dependency-stale when only the default branch
// changed them after the head forked; a rebase fix is not held to that).
// Env: GITHUB_TOKEN, GITHUB_REPOSITORY, FACTORY_SIGNING_KEY, FACTORY_AUTH_MODE, GITHUB_OUTPUT, and optionally FACTORY_SHA,
// FACTORY_PAUSED, FACTORY_CONTROL_ISSUE and REPO_DIR (required by verify and fix).

import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isEntryPoint } from '../cli/entry.ts';
import { stale } from './attempt.ts';
import { createAuthority } from './authority.ts';
import { ATTEMPT, branchFor, CONFIG_PATH, RUN_WORKFLOWS, type RunWorkflow } from './config.ts';
import { buildContext, ciRunId, gatedHead, noteCandidates } from './context.ts';
import { type Git, gitIn } from './contract.ts';
import { ControlBlocked, checkControl, checkPins } from './control.ts';
import { readControl } from './control-record.ts';
import { checkDependencyPolicy, checkInstallPolicy, type DependencyVerdict } from './dependencies.ts';
import { canonicalJson, type Environment, environmentDigest, normalizeEnvironment, runnerLabel, runnerOf } from './environment.ts';
import { branchHead, client, collaboratorRole, commentEditors, defaultBranch, type Gh, listComments, listReviewComments, listReviews, readRepoFile } from './github.ts';
import { type FactoryState, versionFor } from './markers.ts';
import { type AttemptProtocol, currentRelease, type LegacyProtocol, protocolOf, protocolProblem } from './protocol.ts';
import type { ReleaseManifest } from './release-manifest.ts';
import { parseAuthMode, parseRepoConfig, type RepoConfig } from './repo-config.ts';
import { stateFrom } from './snapshot.ts';
import { allowedTools } from './tools.ts';
import { errorText, oneOf } from './util.ts';

// Prepare declined to start: this run no longer has the authority to (a pause, a moved pin, an attempt that is not the
// issue's current one). Not a failure: the job exits cleanly with `refused=true`, the workflow then fails a named step,
// and the router reads the run as stopped (failure.ts), spending no attempt.
export class PrepareRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PrepareRefused';
  }
}

// The state of the issue when this run is still its current attempt of this stage; otherwise PrepareRefused.
export function assertCurrent(state: FactoryState | null, workflow: RunWorkflow, attempt: string, issue: number): FactoryState {
  const why = stale(state, workflow, attempt);
  if (why || !state) throw new PrepareRefused(`Issue #${issue}: this run may not act: ${why}`);
  return state;
}

// Whether an error is a refusal, and if so tells the workflow. Only a decision that this run has no authority counts: a
// guard that could not tell (an unreadable control, state or pin) is a failed job, which blocks the issue with its run.
// A pin mismatch is told apart: it is a configuration error that no resume cures, so the workflow fails a different named
// step and the router blocks the issue as an environment failure instead of waiting for it.
export function refuse(err: unknown, outputFile: string | undefined): boolean {
  if (!outputFile) return false;
  // A release that is not the attempt's, like a caller pinned to one, is a configuration error that no resume cures.
  if (err instanceof ControlBlocked && (err.reason === 'pin-mismatch' || err.reason === 'protocol-mismatch')) {
    appendFileSync(outputFile, 'pin-mismatch=true\n');
    return true;
  }
  const refusal = err instanceof PrepareRefused || (err instanceof ControlBlocked && (err.reason === 'paused' || err.reason === 'stale-attempt'));
  if (!refusal) return false;
  appendFileSync(outputFile, 'refused=true\n');
  return true;
}

// The protocol the attempt runs under, once this run is shown to be the release that started it and one that reads its contract.
// `factorySha` is the commit the calling workflow is running from. A mismatch is not a refusal: it blocks, since waiting changes neither
// side. A state that carries no protocol is a legacy attempt, which runs under contract 1 and under whichever release reads it.
export function assertProtocol(state: FactoryState, factorySha: string, manifest: ReleaseManifest): AttemptProtocol | LegacyProtocol {
  const protocol = protocolOf(state, versionFor(state));
  const problem = protocolProblem(protocol, { factorySha, outputVersion: protocol.outputVersion }, manifest);
  if (problem) throw new ControlBlocked('protocol-mismatch', `${problem}, so this run does not start (finish or stop the attempt under the release that started it, then upgrade)`);
  return protocol;
}

export type Prepared = { workflow: RunWorkflow; factorySha?: string; attempt: string; defaultBranch: string; baseSha: string; branchSha: string | null; state: FactoryState };

// The job outputs. Every value is one line: commands were checked for that when factory.json was parsed, and the
// rest are SHAs, numbers and fixed words.
export function outputs(p: Prepared, config: RepoConfig): Record<string, string> {
  const gated = gatedHead(p.state, p.workflow);
  // Every runtime and command a job runs comes from this one value, not from the config's own fields.
  const env = normalizeEnvironment(config);
  const c = env.commands;
  const checked = (o: Record<string, string>): Record<string, string> => {
    // Each output is one `name=value` line of $GITHUB_OUTPUT; a newline in a value would write another output.
    for (const [k, v] of Object.entries(o)) if (/[\r\n]/.test(v)) throw new Error(`the ${k} output has a line break`);
    return o;
  };
  const protocol = protocolOf(p.state, versionFor(p.state));
  const common = {
    attempt: p.attempt,
    // What the attempt was started under, from its signed state: the publisher takes both from here, never from an artifact.
    'output-version': String(protocol.outputVersion),
    // The commit this prepare job ran from: the publisher must be the same one (router/mutations.ts checkProtocol).
    'prepared-sha': p.factorySha ?? '',
    'default-branch': p.defaultBranch,
    'base-sha': p.baseSha,
    'branch-sha': p.branchSha ?? '',
    'gated-sha': gated ?? '',
    pr: p.state.pr === undefined ? '' : String(p.state.pr),
    'fix-reason': p.workflow === 'fix' ? (p.state.fixReason ?? '') : '',
    node: env.runtimes.node ?? '',
    python: env.runtimes.python ?? '',
    // The whole value on one line (JSON escapes any line break) and its digest. A job that runs a repository command takes
    // its commands from here, through the environment and never through a shell.
    environment: canonicalJson(env),
    'environment-digest': environmentDigest(env),
    // The label the verify job runs on, from the default branch's factory.json (never the branch's): a branch that edits
    // factory.json cannot move its own run. The agent job does not read it, and stays on Ubuntu.
    runner: runnerLabel(env),
  };
  if (p.workflow === 'verify') return checked({ ...common, install: c.install ?? '', test: c.test, lint: c.lint ?? '', typecheck: c.typecheck ?? '' });
  const runsCode = p.workflow === 'build' || p.workflow === 'fix';
  return checked({
    ...common,
    model: config.models[p.workflow],
    'max-turns': String(config.maxTurns[p.workflow]),
    'allowed-tools': allowedTools(p.workflow, { ...config, commands: c }).join(','),
    // The planner runs no code and reads the issue with gh, which the scrub would break.
    scrub: p.workflow === 'plan' ? '' : '1',
    install: runsCode ? (c.install ?? '') : '',
  });
}

// The dependency policy (router/dependencies.ts) for the stage that is about to start, before any output that starts it is released. Verify
// and fix run the gated head's code (verify installs it, fix tests it), so that head is compared with the baseline in `git`, a clone
// of the repository that is only read; a build starts from the default branch and has no head, so only its install command is held to
// the rules; plan and review run no repository command. A verdict is `ok:false` only for something found: a clone that is missing or
// a commit it does not have throws, so that "could not check" never reads as a pass or as a change. An approval of the plan or of the
// diff is not consulted: it is a risky-path decision, and this is not one.
export function dependencyGate(workflow: RunWorkflow, state: FactoryState, baseSha: string, env: Environment, git: Git | null): DependencyVerdict {
  if (workflow === 'plan' || workflow === 'review') return { ok: true };
  const head = gatedHead(state, workflow);
  if (head === null) return checkInstallPolicy(env);
  if (git === null) throw new Error(`the ${workflow} stage needs a clone of the repository (REPO_DIR) to check the PR head's dependencies, and none was given`);
  // A rebase fix is what cures a stale head, so it is not held to the stale comparison (checkDependencyPolicy).
  return checkDependencyPolicy(git, baseSha, head, env, { allowStale: workflow === 'fix' && state.fixReason === 'rebase' });
}

// Releases the stage's outputs (what starts its jobs) or, when the dependency policy rejects it, only the rejection: no other output
// exists, so no later job has anything to start from. A rejection is not a refusal (nothing resumes it) and not a failed command: it
// sets its own flag, the workflow fails the step the router classifies it by (FAILURE_STEPS.dependencyChange), and no later job runs.
// Returns whether the outputs were released.
export function releaseOrReject(p: Prepared, config: RepoConfig, outputFile: string, repo: Git | null, log: (line: string) => void = console.log): boolean {
  const released = outputs(p, config);
  const verdict = dependencyGate(p.workflow, p.state, p.baseSha, normalizeEnvironment(config), repo);
  if (!verdict.ok) {
    log(`::error::${verdict.reason}`);
    // A head that is only stale (the default branch changed its dependencies after it forked) fails another named step, which
    // the router answers with the rebase fixer (FAILURE_STEPS.dependencyStale) instead of a block.
    appendFileSync(outputFile, verdict.stale ? 'dependency-stale=true\n' : 'dependency-change=true\n');
    return false;
  }
  appendFileSync(outputFile, Object.entries(released).map(([k, v]) => `${k}=${v}\n`).join(''));
  return true;
}

// The clone the calling job made has the default branch and its branches; the gated head may be a commit no branch has any more (a
// force-push, a branch deleted after the router recorded it). Commits the clone lacks are fetched by id before they are read, with the
// job token in the environment of that one process (never in the clone's configuration, which `persist-credentials: false` keeps clean).
// Still missing afterwards is an error: "could not check" is not a pass.
export function fetchMissing(repoDir: string, shas: readonly string[], token?: string, server = 'https://github.com'): void {
  const run = (args: string[], env: NodeJS.ProcessEnv = {}) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', ...env } });
  const missing = [...new Set(shas)].filter((sha) => {
    try {
      run(['cat-file', '-e', `${sha}^{commit}`]);
      return false;
    } catch {
      return true;
    }
  });
  if (missing.length === 0) return;
  const auth = token ? { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `http.${server}/.extraheader`, GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}` } : {};
  run(['-c', 'transfer.fsckObjects=true', 'fetch', '--no-tags', '--quiet', 'origin', ...missing], auth);
}

// The stage's inputs, written fresh into the directory that becomes the factory-in artifact. Whatever an earlier file there held is
// removed first, links and directories included, and `output-contract` is written for every stage (a plan has no context.md): its
// value is the trusted attempt's output version and nothing a repository or an earlier run left behind can change it.
export function writeInputs(outDir: string, p: Prepared, files: { context: string | null; ciRunId: string | null }): void {
  mkdirSync(outDir, { recursive: true });
  for (const f of ['context.md', 'ci-run-id', 'output-contract']) rmSync(join(outDir, f), { recursive: true, force: true });
  if (files.context !== null) writeFileSync(join(outDir, 'context.md'), files.context);
  if (files.ciRunId !== null) writeFileSync(join(outDir, 'ci-run-id'), `${files.ciRunId}\n`);
  writeFileSync(join(outDir, 'output-contract'), `${protocolOf(p.state, versionFor(p.state)).outputVersion}\n`);
}

async function context(gh: Gh, issue: number, key: string, p: Prepared, config: RepoConfig, comments: Awaited<ReturnType<typeof listComments>>): Promise<string | null> {
  if (p.workflow === 'plan' || p.workflow === 'verify') return null;
  const pr = p.state.pr;
  const [reviews, prComments, prConversation] = pr ? await Promise.all([listReviews(gh, pr), listReviewComments(gh, pr), listComments(gh, pr)]) : [[], [], []];
  const notes = noteCandidates({ reviews, prComments, prConversation });
  const edits = await commentEditors(gh, notes.map((n) => n.nodeId));
  // buildContext is synchronous; look every author and editor up first.
  const authority = createAuthority(config.roles, (login) => collaboratorRole(gh, login));
  for (const n of notes) await authority.check('queue', n.author);
  for (const e of edits.values()) if (e.editor) await authority.check('queue', e.editor);
  const gated = gatedHead(p.state, p.workflow);
  return buildContext({
    stage: p.workflow,
    issue,
    key,
    state: p.state,
    comments,
    reviews,
    prComments,
    prConversation,
    edits,
    mayNote: (l) => authority.known('queue', l),
    commands: normalizeEnvironment(config).commands,
    workingDirectory: normalizeEnvironment(config).workingDirectory,
    ...(runnerOf(normalizeEnvironment(config)) === 'macos' ? { checksPlatform: 'macOS' as const } : {}),
    commits: {
      defaultBranch: p.defaultBranch,
      base: p.baseSha,
      head: gated,
      // A build and a rebase build on the default branch; any other fix builds on the head the router checked.
      bundleOn: p.workflow === 'review' ? null : p.workflow === 'build' || p.state.fixReason === 'rebase' ? p.baseSha : gated,
    },
    prSkill: config.prSkill,
  });
}

async function main(): Promise<void> {
  const [workflow, issueArg, attempt, outDir] = process.argv.slice(2);
  if (!oneOf(RUN_WORKFLOWS, workflow) || !attempt || !ATTEMPT.test(attempt) || !outDir) throw new Error('usage: prepare.ts <plan|build|verify|review|fix> <issue> <attempt> <outDir>');
  const issue = Number(issueArg);
  if (!Number.isInteger(issue) || issue <= 0) throw new Error(`not an issue number: ${issueArg}`);
  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repo, FACTORY_SIGNING_KEY: key, GITHUB_OUTPUT: outputFile } = process.env;
  if (!token || !repo || !key || !outputFile) throw new Error('GITHUB_TOKEN, GITHUB_REPOSITORY, FACTORY_SIGNING_KEY and GITHUB_OUTPUT must be set');
  const gh = client(token, repo);

  const comments = await listComments(gh, issue);
  const state = assertCurrent(stateFrom(comments, issue, key).found?.state ?? null, workflow, attempt, issue);

  const ref = await defaultBranch(gh);
  const factorySha = process.env.FACTORY_SHA ?? '';
  if (factorySha !== '') {
    await checkControl({ gh, key, readControl: (g, k) => readControl(g, k, process.env.FACTORY_CONTROL_ISSUE), captured: process.env.FACTORY_PAUSED });
    await checkPins(gh, ref, factorySha);
  }
  // Whether a caller names the running commit or not, an attempt that was started under a release is run only by that release.
  assertProtocol(state, factorySha, currentRelease());
  const text = await readRepoFile(gh, CONFIG_PATH, ref);
  if (text === null) throw new Error(`${CONFIG_PATH} is missing on ${ref}`);
  const config = parseRepoConfig(JSON.parse(text), parseAuthMode(process.env.FACTORY_AUTH_MODE));
  const baseSha = await branchHead(gh, ref);
  if (!baseSha) throw new Error(`the default branch ${ref} has no head`);
  const p: Prepared = { workflow, factorySha, attempt, defaultBranch: ref, baseSha, branchSha: await branchHead(gh, branchFor(issue)), state };

  const repoDir = process.env.REPO_DIR;
  if (repoDir && (workflow === 'verify' || workflow === 'fix')) fetchMissing(repoDir, [baseSha, gatedHead(state, workflow) ?? baseSha], token, process.env.GITHUB_SERVER_URL);
  if (!releaseOrReject(p, config, outputFile, repoDir ? gitIn(repoDir) : null)) return;
  let ci: string | null = null;
  if (workflow === 'fix' && state.fixReason === 'ci') {
    const id = ciRunId(state, repo);
    ci = id === null ? null : String(id);
    if (ci === null) process.stderr.write(`Issue #${issue}: no verify run recorded for this fix round; ci-run-id not written\n`);
  }
  writeInputs(outDir, p, { context: await context(gh, issue, key, p, config, comments), ciRunId: ci });
}

if (isEntryPoint(import.meta.url)) {
  main().catch((err: unknown) => {
    if (refuse(err, process.env.GITHUB_OUTPUT)) {
      console.log(`::notice::prepare refused to start: ${errorText(err).split('\n')[0]}`);
      return;
    }
    console.error(err instanceof ControlBlocked ? `::error::${err.message} (${err.reason})` : errorText(err));
    process.exit(1);
  });
}
