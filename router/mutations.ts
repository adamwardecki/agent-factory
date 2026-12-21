// Every write the factory makes goes through a guard that re-reads the control right before it. A pause, an authorized
// /stop nobody has reconciled yet, a state someone else saved, or a moved caller pin stops the next write; a request
// already sent can finish, and nothing is rolled back. Guards read through the raw client (a guarded one would guard its
// own reads), never retry, and fail closed: a guard that cannot read what it needs refuses.
//
// Two flavours. The work guard checks the pause, the installed caller pins and the issue. The stop guard is for the one
// thing that must go through a pause: persisting an authorized /stop (its signed state, its label, its cancellation, and
// the comment that announces it).
// It never reads the control, so a control that cannot be read cannot hold a stop back, and its client can make only the
// writes a stop needs: it cannot dispatch, publish or open a PR.
//
// Deliberate exceptions, so nobody has to rediscover them. Each only ever reduces or reports work; none starts it:
//   - A cancellation (`cancelRun` in applyOne) uses the raw client, not the work guard. Cancelling a verified factory run
//     of this repo can only stop work, so a pause must not hold it back (the stop context needs it, and pausing the
//     factory should wind running work down). It is still skipped after a block on the same issue (see applyActions).
//   - The stop guard skips the caller-pin check. A stop only invalidates; an upgrade that moved the pins while a run was
//     going must not prevent the stop from being written. It cannot publish or dispatch (stopOnlyGh).
//   - The two report steps that wake the router with `gh workflow run factory-router.yml` (actions/publish/action.yml and
//     the report job of .github/workflows/verify.yml) are not router writes and are not guarded: a report is a hint that
//     the router checks against the run itself (router/report.ts), it changes nothing on its own, and a paused or
//     blocked router that receives it writes nothing.
//   - The permission lookups behind a role (`createAuthority`) are cached per guard context for the run: a demotion
//     that happens mid-run is seen by the next run, not by guards already running.

import { type ConfigError, LABEL_PREFIX, stageLabel } from './config.ts';
import { ControlBlocked, type ControlDeps, checkAttempt, checkControl, checkPins, readFresh, stopPending } from './control.ts';
import type { Action } from './decide.ts';
import {
  branchHead,
  cancelRun,
  createComment,
  dispatchStage,
  findRun,
  type Gh,
  issueLabels,
  markReady,
  openIssuesWithLabel,
  removeLabel,
  requestReview,
  setStageLabel,
  updateComment,
} from './github.ts';
import { dig, num } from './json.ts';
import { type FactoryState, parseState, renderState, versionFor } from './markers.ts';
import { currentRelease, protocolOf, protocolProblem, sameRelease } from './protocol.ts';
import type { PublishInput } from './publish.ts';
import { sign } from './sign.ts';
import type { Loaded } from './snapshot.ts';
import { errorText } from './util.ts';

export type MutationGuard = () => Promise<void>;

// Whether a call changes anything. REST is decided by the method; GraphQL is always a POST, so it is decided by the
// operation. Only a document that is a query and holds no mutation is a read: a shorthand `{ ... }`, a subscription, a
// missing or non-string query and anything else count as writes, and are guarded.
export function classify(method: string, path: string, body: unknown): 'read' | 'write' {
  if (method === 'GET' || method === 'HEAD') return 'read';
  if (path !== '/graphql') return 'write';
  const query = dig(body, 'query');
  if (typeof query !== 'string') return 'write';
  // Strings and comments cannot hold an operation.
  const text = query.replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\])*"|#[^\n]*/g, ' ');
  if (/\b(?:mutation|subscription)\b/.test(text)) return 'write';
  return /^\s*query\b/.test(text) ? 'read' : 'write';
}

// The client with `guard` run immediately before every write, after whatever reads the caller made to decide on it.
export function guardedGh(gh: Gh, guard: MutationGuard): Gh {
  return {
    repo: gh.repo,
    call: async (method, path, body) => {
      if (classify(method, path, body) === 'write') await guard();
      return gh.call(method, path, body);
    },
  };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The writes that persisting a stop needs and nothing else: a state comment, a stage label, a cancellation.
export function stopOnlyGh(gh: Gh, guard: MutationGuard): Gh {
  const repo = escapeRe(gh.repo);
  const allowed: [string, RegExp][] = [
    ['POST', new RegExp(`^/repos/${repo}/issues/\\d+/comments$`)],
    ['PATCH', new RegExp(`^/repos/${repo}/issues/comments/\\d+$`)],
    ['POST', new RegExp(`^/repos/${repo}/issues/\\d+/labels$`)],
    ['DELETE', new RegExp(`^/repos/${repo}/issues/\\d+/labels/[^/]+$`)],
    ['POST', new RegExp(`^/repos/${repo}/actions/runs/\\d+/cancel$`)],
  ];
  return {
    repo: gh.repo,
    call: async (method, path, body) => {
      if (classify(method, path, body) === 'write') {
        if (!allowed.some(([m, re]) => m === method && re.test(path))) throw new ControlBlocked('stop-only', `a stop may only persist its state and cancel runs; ${method} ${path} is work`);
        await guard();
      }
      return gh.call(method, path, body);
    },
  };
}

// The publish job's guard: the pause, the attempt, a /stop nobody has reconciled, and the caller pins, all read now.
export async function guardPublication(i: PublishInput, d: ControlDeps): Promise<void> {
  await checkControl(d);
  const fresh = await readFresh(d, i.issue, i.pr);
  checkAttempt(fresh, i.stage, i.attempt);
  if (stopPending(fresh)) throw new ControlBlocked('stop-requested', `an authorized /stop from ${fresh.stop?.actor} came after this stage began and has not been reconciled yet; nothing is published`);
  await checkPins(d.gh, i.defaultBranch, i.factorySha);
  checkProtocol(fresh.state, i, d);
}

// The attempt's protocol, as its signed state says now, against what this run is: prepare and publish ran from one commit, that commit is
// the release that started the attempt, and the contract the publisher was given is the attempt's. Nothing here reads an agent's file.
export function checkProtocol(state: FactoryState | null, i: PublishInput, d: ControlDeps): void {
  if (!state) throw new ControlBlocked('state-unreadable', 'the issue has no signed state to read the attempt\'s protocol from');
  const problem = !sameRelease(i.preparedSha, i.factorySha)
    ? `the attempt was prepared by commit ${JSON.stringify(i.preparedSha.slice(0, 40))} and is being published by ${JSON.stringify(i.factorySha.slice(0, 40))}`
    : protocolProblem(protocolOf(state, versionFor(state)), { factorySha: i.factorySha, outputVersion: i.outputVersion }, d.release ?? currentRelease());
  if (problem) throw new ControlBlocked('protocol-mismatch', `${problem}; nothing is published`);
}

// The router's side. `ref` is the default branch, whose installed callers are compared with `factorySha`.
export type Apply = { ref: string; dry: boolean; control: ControlDeps; factorySha: string };

// What a router write of one issue expects to find: the signed state the router loaded, advanced by its own saves.
type Scope = { issue: number; pr: number | null; expected: () => FactoryState | null };

// The state GitHub hands back went through parseState, which builds its keys in a fixed order and drops what it does not
// know; the state a transition built keeps its own order. Both are put through the same parse before they are compared, so
// only a difference in what they say counts.
const canonical = (s: FactoryState | null): string | null => (s === null ? null : renderState(parseState(renderState(s)) ?? s));
const sameState = (a: FactoryState | null, b: FactoryState | null): boolean => canonical(a) === canonical(b);

// The default-branch commit whose installed callers were last found to pin the running release, per router run. The callers can
// only change with a commit to the default branch, so a guard reads that branch's head (one request) and reads the four caller
// files again only when it moved; it then reads them at that commit, never at the branch name, so what it compared is what it
// cached. Only a pass is remembered: a mismatch or a failed read is read again by the next guard.
const pinsCheckedAt = new WeakMap<Apply, string>();

async function checkPinsAtHead(a: Apply): Promise<void> {
  let head: string | null;
  try {
    head = await branchHead(a.control.gh, a.ref);
  } catch (err) {
    throw new ControlBlocked('pin-unreadable', `the default branch ${a.ref} could not be read, so the installed callers cannot be checked: ${errorText(err).split('\n')[0]}`);
  }
  if (head === null) throw new ControlBlocked('pin-unreadable', `the default branch ${a.ref} has no head, so the installed callers cannot be checked`);
  if (pinsCheckedAt.get(a) === head) return;
  await checkPins(a.control.gh, head, a.factorySha);
  pinsCheckedAt.set(a, head);
}

function workGuard(a: Apply, scope: Scope | null): MutationGuard {
  return async () => {
    await checkControl(a.control);
    await checkPinsAtHead(a);
    if (!scope) return;
    const fresh = await readFresh(a.control, scope.issue, scope.pr);
    if (!sameState(fresh.state, scope.expected())) throw new ControlBlocked('state-changed', `issue #${scope.issue}'s signed state is not the one this run loaded, so another run or a person changed it`);
    if (stopPending(fresh)) throw new ControlBlocked('stop-requested', `an authorized /stop on issue #${scope.issue} has not been reconciled yet; nothing else is written for it`);
  };
}

function stopGuard(a: Apply, scope: Scope): MutationGuard {
  return async () => {
    const fresh = await readFresh(a.control, scope.issue, scope.pr);
    if (!sameState(fresh.state, scope.expected())) throw new ControlBlocked('state-changed', `issue #${scope.issue}'s signed state is not the one this run loaded, so another run or a person changed it`);
    // Once the blocked state is saved the stop is reconciled; its labels still follow.
    const expected = scope.expected();
    const persisted = expected?.stage === 'blocked' && expected.blockedFor === 'stop';
    if (!persisted && !stopPending(fresh)) throw new ControlBlocked('stop-withdrawn', `no authorized /stop is pending on issue #${scope.issue} any more (it was edited, or the issue moved on)`);
  };
}

// The save that persists a /stop: with its announcement, the only router write that goes through a pause.
export const isStopSave = (x: Action): boolean => x.kind === 'save' && x.state.stage === 'blocked' && x.state.blockedFor === 'stop';

// The comment that announces a stop: a comment on an issue whose stop save comes earlier in the same batch. It is written in
// the stop's context (stopOnlyGh, behind stopGuard), so a pause does not swallow it: no later run would post it, because the
// issue is already blocked by then. `actions` is the batch in order.
export function stopAnnouncements(actions: readonly Action[]): Set<Action> {
  const stopped = new Set<number>();
  const out = new Set<Action>();
  for (const x of actions) {
    if (isStopSave(x)) stopped.add(x.issue);
    else if (x.kind === 'comment' && stopped.has(x.issue)) out.add(x);
  }
  return out;
}

// Applies the actions, each write behind its guard. Returns what was blocked. A block that holds for everything (a pause,
// an unreadable control, a moved pin) ends all work but still lets a stop and a cancellation through; a block on one
// issue skips what is left for that issue, its cancellation included: it was decided on a state that no longer holds.
export async function applyActions(a: Apply, loaded: Map<number, Loaded>, actions: readonly Action[]): Promise<ControlBlocked[]> {
  const blocked: ControlBlocked[] = [];
  const expected = new Map<number, FactoryState | null>([...loaded].map(([n, l]) => [n, l.snap.state]));
  const skipped = new Set<number>();
  const announcements = stopAnnouncements(actions);
  let halted = false;
  for (const x of actions) {
    console.log(`${a.dry ? '[dry run] ' : ''}${JSON.stringify(x)}`);
    if (a.dry) continue;
    const stop = isStopSave(x) || announcements.has(x);
    if (skipped.has(x.issue) || (halted && x.kind !== 'cancel' && !stop)) {
      console.log(`Skipped ${x.kind} on #${x.issue}: an earlier write was blocked.`);
      continue;
    }
    try {
      await applyOne(a, loaded, expected, x, stop);
    } catch (err) {
      if (!(err instanceof ControlBlocked)) throw err;
      console.log(`::warning::Not writing ${x.kind} on #${x.issue}: ${err.message} (${err.reason})`);
      blocked.push(err);
      skipped.add(x.issue);
      if (err.global) halted = true;
    }
  }
  return blocked;
}

async function applyOne(a: Apply, loaded: Map<number, Loaded>, expected: Map<number, FactoryState | null>, x: Action, stop: boolean): Promise<void> {
  const raw = a.control.gh;
  const l = loaded.get(x.issue);
  const scope: Scope = { issue: x.issue, pr: l?.snap.pr?.number ?? null, expected: () => expected.get(x.issue) ?? null };
  // An issue the router did not load has no state to compare; the pause and the pins still apply.
  const gh = stop ? stopOnlyGh(raw, stopGuard(a, scope)) : guardedGh(raw, workGuard(a, l ? scope : null));
  switch (x.kind) {
    case 'save': {
      const body = sign(a.control.key, x.issue, 'state', renderState(x.state));
      if (l?.stateCommentId) await updateComment(gh, l.stateCommentId, body);
      else {
        const id = await createComment(gh, x.issue, body);
        if (l) l.stateCommentId = id;
      }
      // The state is saved: what follows (its label, a dispatch of its attempt) is judged against it.
      expected.set(x.issue, x.state);
      const labels = await setStageLabel(gh, x.issue, l?.snap.labels ?? [], x.state.stage === 'done' ? null : stageLabel(x.state.stage));
      if (l) l.snap.labels = labels;
      break;
    }
    case 'unlabel': {
      const have = l?.snap.labels ?? [];
      for (const label of x.labels) if (have.includes(label)) await removeLabel(gh, x.issue, label);
      if (l) l.snap.labels = have.filter((y) => !x.labels.includes(y));
      break;
    }
    case 'comment':
      await createComment(gh, x.issue, x.body);
      break;
    case 'dispatch':
      // The state naming this attempt was saved just above: the run's prepare job checks for it.
      await dispatchStage(gh, x.workflow, x.issue, x.attempt, a.ref);
      break;
    case 'cancel': {
      // Control-plane: cancelling a verified factory run only ever reduces work, so it is not behind the pause.
      const id = num(dig(await findRun(raw, x.workflow, x.issue, x.attempt), 'id'));
      if (id !== null) await cancelRun(raw, id);
      break;
    }
    case 'pr-ready': {
      if (!l?.prNodeId) throw new Error(`PR #${x.pr} of issue #${x.issue} is not in the loaded snapshots`);
      // A PR back from a fix round on an already-ready PR is not a draft; GitHub refuses to mark it ready again.
      if (l.snap.pr?.draft) await markReady(gh, l.prNodeId);
      if (x.reviewer) await requestReview(gh, x.pr, x.reviewer);
      break;
    }
  }
}

// A broken config stops the factory; tell each queued issue, and the issue whose event woke this run (a /retry on a blocked
// issue, say), so whoever queued or commanded sees why nothing happens. With no roles to read, nobody's authority can be checked,
// so the woken issue is told only when it carries a factory label: an issue the factory never held gets nothing. Behind the same
// pause and pin guard as every other write, with no issue state to compare (the config that names the roles is the thing that is
// broken).
export async function reportConfigError(a: Apply, err: ConfigError, woke: number | null = null): Promise<ControlBlocked[]> {
  console.log(`::error::Config error: ${err.message}`);
  if (a.dry) return [];
  const gh = guardedGh(a.control.gh, workGuard(a, null));
  try {
    const told = new Set(await openIssuesWithLabel(a.control.gh, stageLabel('queued')));
    if (woke !== null && (await issueLabels(a.control.gh, woke)).some((l) => l.startsWith(LABEL_PREFIX))) told.add(woke);
    for (const n of told) await createComment(gh, n, `The factory can't run: ${err.message}`);
  } catch (e) {
    if (!(e instanceof ControlBlocked)) throw e;
    console.log(`::warning::Not reporting the config error: ${e.message} (${e.reason})`);
    return [e];
  }
  return [];
}
