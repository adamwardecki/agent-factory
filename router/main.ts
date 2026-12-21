// Router entry, run by agent-factory's reusable router workflow in the target repo. Level-triggered: every run loads
// the repo's factory.json from the default branch and every issue the factory holds, decides, and applies. The
// event that woke it only adds what a snapshot can't show (who labelled, which run reported). Any FACTORY_DRY_RUN
// other than exactly "0" logs the actions and writes nothing.
// Paused (the signed control record, a retired key, a broken control issue or the FACTORY_PAUSED value the caller
// captured), or with a control that cannot be read, the router still reads and still processes an authorized /stop,
// whether its event arrived or not: persisting the stop, its label, the cancellation and the comment announcing it are the
// only writes it makes.
// Every write, in either mode, goes behind a guard that re-reads the control right before it (mutations.ts).
// Env: GITHUB_REPOSITORY, GITHUB_TOKEN, FACTORY_SIGNING_KEY, FACTORY_SHA (the commit of the reusable workflow that is
// running), GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, and optionally FACTORY_DRY_RUN, FACTORY_PAUSED,
// FACTORY_CONTROL_ISSUE, FACTORY_AUTH_MODE.

import { readFileSync } from 'node:fs';
import { isEntryPoint } from '../cli/entry.ts';
import { COMMAND_ROLES, createAuthority, holdsAny } from './authority.ts';
import { ACTIVE_STAGES, CONFIG_PATH, ConfigError, isDryRun, issueForBranch, stageLabel } from './config.ts';
import { ControlBlocked, type ControlDeps, checkControl } from './control.ts';
import { readControl } from './control-record.ts';
import { type Action, type Ctx, decideEvent, type FactoryEvent, next, settle, stopOnly, sweep } from './decide.ts';
import { type Parsed, parseEvent, type Target } from './events.ts';
import { client, collaboratorRole, defaultBranch, type Gh, getRun, pullBranch, readRepoFile, runJobs } from './github.ts';
import { type Apply, applyActions, isStopSave, reportConfigError, stopAnnouncements } from './mutations.ts';
import { currentRelease, newAttemptProtocol } from './protocol.ts';
import { parseAuthMode, parseRepoConfig, type RepoConfig } from './repo-config.ts';
import { checkReport } from './report.ts';
import { loadAll, type Trust } from './snapshot.ts';
import { errorText } from './util.ts';

const SHA = /^[0-9a-f]{40}$/;

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

async function loadConfig(gh: Gh, ref: string): Promise<RepoConfig> {
  const text = await readRepoFile(gh, CONFIG_PATH, ref);
  if (text === null) throw new ConfigError(`${CONFIG_PATH} is missing on ${ref}`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ConfigError(`${CONFIG_PATH} is not valid JSON`);
  }
  return parseRepoConfig(raw, parseAuthMode(process.env.FACTORY_AUTH_MODE));
}

// Whether a run that was blocked failed: a block that says the guard could not tell (an unreadable control or state, a
// pin that does not match this release) is a failure for whoever watches the run; a pause or a stop is not.
const failed = (blocked: readonly ControlBlocked[]) => blocked.some((b) => b.unverified);

// The issue an event names: its own, or for a comment on a PR, the issue of the factory branch it comes from (null for any other).
async function targetIssue(gh: Gh, target: Target): Promise<number | null> {
  return 'issue' in target ? target.issue : issueForBranch((await pullBranch(gh, target.pr)) ?? '');
}

// The issue whose command, label or review woke this run, if any.
const wokenIssue = async (gh: Gh, parsed: Parsed): Promise<number | null> => (parsed !== null && parsed !== 'sweep' && 'target' in parsed ? targetIssue(gh, parsed.target) : null);

// gh is the client every read and write goes through; the entry point builds the real one, a test passes its own.
export async function main(gh: Gh = client(env('GITHUB_TOKEN'), env('GITHUB_REPOSITORY'))): Promise<void> {
  const repo = env('GITHUB_REPOSITORY');
  const key = env('FACTORY_SIGNING_KEY');
  const factorySha = env('FACTORY_SHA');
  const dry = isDryRun(process.env.FACTORY_DRY_RUN);
  const ref = await defaultBranch(gh);
  // The control record is bound to the FACTORY_CONTROL_ISSUE the caller captured (a workflow cannot read variables through
  // the API; the variable is static after init). FACTORY_PAUSED, as captured, only ever adds a pause.
  const controlWith = (roles: ControlDeps['roles']): ControlDeps => ({ gh, key, roles, readControl: (g, k) => readControl(g, k, process.env.FACTORY_CONTROL_ISSUE), captured: process.env.FACTORY_PAUSED });
  const parsed = parseEvent(env('GITHUB_EVENT_NAME'), JSON.parse(readFileSync(env('GITHUB_EVENT_PATH'), 'utf8')), repo);
  let config: RepoConfig;
  try {
    config = await loadConfig(gh, ref);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    // A broken config is a failed run on every event, not a success whose log alone says why nothing happened. No roles to read
    // from it: only the pause and the pins can guard the comments.
    process.exitCode = 1;
    await reportConfigError({ ref, dry, factorySha, control: controlWith({ queue: [], approve: [] }) }, err, await wokenIssue(gh, parsed));
    return;
  }
  const control = controlWith(config.roles);
  const ap: Apply = { ref, dry, control, factorySha };
  const authority = createAuthority(config.roles, (login) => collaboratorRole(gh, login));
  const trust: Trust = { key, authority, release: currentRelease() };
  const now = new Date();
  // An attempt is bound to the running commit. Without a full SHA there is none to bind it to, and nothing is started: the router
  // is held to what a stop needs (below), as the pin guard would hold every other write, and a stop must still go through.
  const protocol = SHA.test(factorySha) ? newAttemptProtocol(factorySha) : null;
  const base: Ctx = { now, risky: config.riskyPaths, limits: config.limits, can: (role, login) => authority.known(role, login), fallbackReviewer: authority.reviewer, defaultBranch: ref, reserved: 0, protocol };

  // Paused, or unable to tell: the router still reads, and an authorized /stop still takes effect, but it starts nothing.
  let held: ControlBlocked | null = null;
  try {
    await checkControl(control);
  } catch (err) {
    if (!(err instanceof ControlBlocked)) throw err;
    held = err;
    console.log(`The factory is not running work (${err.reason}: ${err.message}). Only an authorized /stop is processed.`);
  }

  if (!held && !protocol) {
    held = new ControlBlocked('pin-mismatch', `the running factory commit ${JSON.stringify(factorySha.slice(0, 50))} is not a full commit SHA, so the installed callers cannot be compared with it`);
    console.log(`The factory is not running work (${held.reason}: ${held.message}). Only an authorized /stop is processed.`);
  }

  if (parsed === null) {
    console.log('Event ignored.');
    return;
  }
  // Work out the event before loading, so its issue is loaded even if it carries no stage label yet.
  let event: FactoryEvent | null = null;
  if (parsed !== 'sweep') {
    if ('report' in parsed) {
      const r = parsed.report;
      const run = checkReport(r, await getRun(gh, r.runId), await runJobs(gh, r.runId), repo, now);
      if (!run) {
        console.log(`Report for run ${r.runId} does not match a ${r.workflow} run of issue #${r.issue}, attempt ${r.attempt}; ignored.`);
        return;
      }
      event = { kind: 'run-finished', issue: r.issue, run };
    } else {
      // A comment on a PR resolves to an issue only when the PR's head is in this repo.
      const issue = await targetIssue(gh, parsed.target);
      if (issue === null) {
        console.log('Not a factory PR.');
        return;
      }
      event = parsed.build(issue);
    }
    // decide.ts reads authority.known(); look the event's actor up before deciding.
    if (event.kind === 'command') await holdsAny(authority, COMMAND_ROLES[event.command], event.actor);
    else if ('actor' in event) await authority.check('queue', event.actor);
  }

  // Every issue is loaded before anything is decided, so the event is admitted against the real number of active
  // issues.
  const all = await loadAll(gh, trust, now, event ? [event.issue] : []);
  // An issue a newer release wrote is left alone, but if it is running it still holds a slot: during a rollout the
  // two releases share one cap.
  let reserved = 0;
  for (const [n, l] of all) {
    if (!l.newerState) continue;
    console.log(`::warning::Issue #${n}: its state was written by a newer agent-factory release than this pin, its attempt runs under a protocol this release does not read, or its newest state comment is signed but cannot be read (a malformed attempt protocol, for one); left alone, and nothing is written to it. Pin the newer release, let the attempt finish under the release that started it, or look at the newest state comment.`);
    if (l.snap.labels.some((x) => ACTIVE_STAGES.map(stageLabel).includes(x))) reserved++;
    all.delete(n);
  }
  const ctx: Ctx = { ...base, reserved };
  const snaps = [...all.values()].map((l) => l.snap);

  let actions: Action[];
  if (held) {
    // The stop itself, its cancellation and its announcement. Nothing else: no later run would post the announcement, since the
    // issue is already blocked once the stop is saved.
    const decided = stopOnly(snaps, ctx, event ?? undefined);
    const announced = stopAnnouncements(decided);
    actions = decided.filter((x) => isStopSave(x) || x.kind === 'cancel' || announced.has(x));
  } else if (event === null) {
    actions = sweep(snaps, ctx);
  } else {
    const target = all.get(event.issue);
    if (!target) return;
    const settled = settle(snaps, decideEvent(event, target.snap, ctx), ctx);
    actions = [...settled, ...next(snaps, ctx, settled)];
  }
  const blocked = await applyActions(ap, all, actions);
  if (held?.unverified || failed(blocked)) process.exitCode = 1;
}

if (isEntryPoint(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(errorText(err));
    process.exit(1);
  });
}
