// Apply: carries out an installation plan against the repository as it is now. The plan said what was true when it was
// made (every operation has the value it expects to find); applying never trusts that. Before anything is written,
// every precondition is read again, and a value that is neither what the plan expected nor what it wants stops the
// run as `replan`: the repository changed after the plan, so the plan is stale and nothing of the change is overwritten.
//
// Then, one operation at a time under an install lock, each operation is checked again, and written only if it still
// needs writing. What is already as wanted (another run did it, or this one did before it was interrupted) is kept:
// a secret that exists is never set again, a variable already at its value is never set again, an open pull request
// that holds the planned files is used rather than opened twice. Nothing is rolled back: a run that stops says what it
// completed and what is pending, and running init again plans from what is there.
//
// The install lock. GitHub cannot create a secret only if it is absent, so two runs that both saw it missing would
// both set it, and the later value would replace the first (which has already signed state). Runs are therefore
// serialised by a Git ref that only one of them can create: `refs/factory/install-lock`, pointing at a commit whose
// message names the owner (a random nonce) and the time. Creating a ref that exists fails, which is the atomic step.
// Only the owner releases it (the ref must still point at its own commit). A lock that is not released, because a run
// died, is never taken over: it may belong to a live run, and nothing here can tell. The diagnostic says who holds it
// and the one command that clears it. The lock is taken only when something is to be written, and not held while the
// control record is created (that waits minutes for a workflow, and has its own guards).
//
// The signing secret's value is made here, at the moment it is set, passed to `gh` on stdin by the host and dropped.
// It is not in the plan, the result or any message: an error that carries it is scrubbed first.

import { randomBytes } from 'node:crypto';
import { CONTROL_ISSUE_VARIABLE } from '../router/control-record.ts';
import { branchHead, GitHubError, readRepoFile } from '../router/github.ts';
import { dig, num, str } from '../router/json.ts';
import { errorText } from '../router/util.ts';
import { type ControlEnv, controlInit } from './control.ts';
import { createEventPolicy, manualPolicySteps, readEventPolicy } from './event-policy.ts';
import type { Host } from './host.ts';
import { digest, type FilesOperation, type InstallPlan, type NextStep, type Operation } from './install-plan.ts';
import type { FileChange } from './repo.ts';
import { createLabel, createVariable, getVariable, labelNames, openPullFrom, pullRequestFacts, readFileWithSha, refTarget, secretNames, setVariable } from './repo.ts';

export const LOCK_REF = 'refs/factory/install-lock';

export type ApplyDeps = {
  // What creates the control record once its caller is on the default branch. Without it that operation stays pending.
  control?: ControlEnv;
  // How long a run waits for another's lock, and how often it looks. Bounded: then it stops with the diagnostic.
  lockWaitMs?: number;
  lockPollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  // Aborting stops the run at the next boundary (before the next operation, or during a wait for the lock): it finishes
  // the write it is in, releases a lock it owns and returns `failed` with what was completed. Nothing is rolled back.
  signal?: AbortSignal;
};

export type ApplyResult = {
  // Operation keys carried out, or found already as wanted. Everything else in the plan is in `pending`.
  completed: string[];
  // Operation keys not carried out. With status `done` these are only the operations that wait on a merge or an upgrade
  // (the control record), or that could not run (their next step says why).
  pending: string[];
  pr: number | null; // the install pull request, opened, reused or adopted
  // done: the plan is applied as far as it can be now. replan: the repository changed after the plan was made; inspect and
  // plan again. failed: something stopped the run (the error says what, and whether a person has to act).
  status: 'done' | 'replan' | 'failed';
  error?: string;
  // What this run changed, in words, for the person watching.
  done: string[];
  // The plan's next steps, with the merge step naming the pull request, and what the run itself added.
  nextSteps: NextStep[];
};

// A stop that is not an unexpected error: the repository is not as the plan said (replan), or a person has to act (failed).
class Stop extends Error {
  readonly status: 'replan' | 'failed';
  constructor(status: 'replan' | 'failed', message: string) {
    super(message);
    this.name = 'Stop';
    this.status = status;
  }
}

type Verdict = { kind: 'satisfied'; line?: string; pr?: number } | { kind: 'apply' } | { kind: 'conflict'; why: string };

export const DEFAULT_LOCK_WAIT_MS = 30_000;
const DEFAULT_LOCK_POLL_MS = 1_000;
const short = (sha: string | null) => (sha === null ? 'nothing' : sha.slice(0, 7));
const LOCK_NAME = LOCK_REF.replace(/^refs\//, '');
const clearLock = (repo: string) => `gh api -X DELETE repos/${repo}/git/refs/${LOCK_NAME}`;
const quoted = (v: string | null) => (v === null ? 'unset' : JSON.stringify(v));

type Lock = { sha: string; nonce: string };

export async function applyInstall(h: Host, plan: InstallPlan, deps: ApplyDeps = {}): Promise<ApplyResult> {
  const keys = plan.operations.map((op) => op.key);
  const completed: string[] = [];
  const done: string[] = [];
  const nextSteps: NextStep[] = plan.nextSteps.map((n) => ({ ...n }));
  const generated: string[] = [];
  let pr: number | null = null;
  let lock: Lock | null = null;

  // Nothing generated here appears in anything this returns.
  const redact = (text: string) => generated.reduce((t, v) => t.split(v).join('[redacted]'), text);
  const result = (status: ApplyResult['status'], error?: string): ApplyResult => ({
    completed: [...completed],
    pending: keys.filter((k) => !completed.includes(k)),
    pr,
    status,
    ...(error === undefined ? {} : { error: redact(error) }),
    done: done.map(redact),
    nextSteps: nextSteps.map((n) => ({ ...n, text: redact(n.text) })),
  });
  const step = (key: string, text: string) => {
    const at = nextSteps.findIndex((n) => n.key === key);
    if (at >= 0) nextSteps[at] = { key, text };
    else nextSteps.push({ key, text });
  };
  const gotPr = (n: number) => {
    pr = n;
    const merge = nextSteps.find((s) => s.key === 'merge-pr');
    if (merge) merge.text = `review and merge PR #${n}`;
  };

  if (plan.blockers.length > 0) return result('failed', `the plan has blockers, so nothing was applied:\n${plan.blockers.map((b) => b.message).join('\n')}`);
  if (plan.repo !== h.gh.repo) return result('failed', `the plan is for ${plan.repo}, not ${h.gh.repo}; nothing was applied`);

  // ---- the lock ----

  // Checked between operations and while waiting, never in the middle of one: a write that has begun is finished.
  const interrupted = () => {
    if (deps.signal?.aborted) throw new Stop('failed', 'interrupted: stopped before the next operation. What was done is kept and a lock held here is released; run init again to finish');
  };

  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const waitMs = deps.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS;
  const pollMs = Math.max(1, deps.lockPollMs ?? DEFAULT_LOCK_POLL_MS);

  async function holder(sha: string): Promise<string> {
    try {
      const message = str(dig(await h.gh.call('GET', `/repos/${h.gh.repo}/git/commits/${sha}`), 'message'));
      const owner = JSON.parse(message) as { nonce?: unknown; at?: unknown };
      return `owner ${String(owner.nonce)}, since ${String(owner.at)}`;
    } catch {
      return 'by something that is not this CLI';
    }
  }

  type LockRead = { kind: 'absent' } | { kind: 'held'; sha: string } | { kind: 'unreadable'; why: string };
  async function readLockRef(): Promise<LockRead> {
    try {
      const sha = await refTarget(h.gh, LOCK_REF);
      return sha === null ? { kind: 'absent' } : { kind: 'held', sha };
    } catch (err) {
      return { kind: 'unreadable', why: (err instanceof Error ? err.message : String(err)).split('\n')[0] ?? 'unknown' };
    }
  }
  const unreadable = (why: string) => new Stop('failed', `the install lock ${LOCK_REF} exists or may exist but cannot be read (${why}), so its owner is unknown. Nothing was changed. If no init or upgrade is running, clear it with \`${clearLock(h.gh.repo)}\` and run init again; it is never removed automatically`);

  async function acquire(): Promise<Lock> {
    const nonce = randomBytes(16).toString('hex');
    let commit: string | null = null;
    for (let waited = 0; ; waited += pollMs) {
      interrupted();
      const first = await readLockRef();
      if (first.kind === 'unreadable') throw unreadable(first.why);
      if (first.kind === 'absent') {
        if (commit === null) {
          const tree = str(dig(await h.gh.call('GET', `/repos/${h.gh.repo}/git/commits/${plan.base.sha}`), 'tree', 'sha'));
          const message = JSON.stringify({ lock: 'agent-factory install', nonce, at: new Date().toISOString() });
          commit = str(dig(await h.gh.call('POST', `/repos/${h.gh.repo}/git/commits`, { message, tree, parents: [] }), 'sha')) || null;
          if (commit === null) throw new Error('GitHub did not return the lock commit');
        }
        let created = false;
        try {
          await h.gh.call('POST', `/repos/${h.gh.repo}/git/refs`, { ref: LOCK_REF, sha: commit });
          created = true;
        } catch (err) {
          if (!(err instanceof GitHubError && err.status === 422)) throw err;
          // Someone created it first, or GitHub refuses this ref outright, or the ref is there and cannot be read.
          const existing = await readLockRef();
          if (existing.kind === 'absent') throw new Stop('failed', `GitHub refused to create the install lock ${LOCK_REF} (${err.message}) and no such ref can be read. If one exists, nothing here can tell whether it is live: when no init or upgrade is running, clear it with \`${clearLock(h.gh.repo)}\` and run init again`);
          if (existing.kind === 'unreadable') throw unreadable(existing.why);
        }
        if (created) {
          // The ref has to read back as this commit before it counts as a lock: a lock that cannot be read cannot be
          // checked before each write, nor released by its owner.
          const back = await readLockRef();
          if (back.kind === 'held' && back.sha === commit) return { sha: commit, nonce };
          // Another owner's lock under this name is theirs: wait for it like for any held lock.
          if (back.kind !== 'held') {
            const why = back.kind === 'unreadable' ? back.why : 'GitHub answered 404 for it';
            let cleared = 'it was removed again';
            try {
              await h.gh.call('DELETE', `/repos/${h.gh.repo}/git/refs/${LOCK_NAME}`);
            } catch (err) {
              cleared = `it could not be removed (${err instanceof Error ? err.message.split('\n')[0] : String(err)}); clear it with \`${clearLock(h.gh.repo)}\``;
            }
            throw new Stop('failed', `the install lock ${LOCK_REF} was created but cannot be read back (${why}), so it cannot be relied on; ${cleared}. Nothing else was changed`);
          }
        }
      }
      if (waited >= waitMs) {
        const now = await refTarget(h.gh, LOCK_REF);
        throw new Stop('failed', `another install is running, or was abandoned: it holds the install lock ${LOCK_REF} (${now === null ? 'released just now' : await holder(now)}). Nothing was changed. If no init or upgrade is running, clear the lock with \`${clearLock(h.gh.repo)}\` and run init again; it is never removed automatically.`);
      }
      await sleep(pollMs);
    }
  }

  // The lock must still be ours before each write: if someone cleared it and took it, the run stops.
  async function stillOurs(): Promise<void> {
    if (lock === null) return;
    const now = await refTarget(h.gh, LOCK_REF);
    if (now !== lock.sha) throw new Stop('failed', `the install lock is no longer yours (${now === null ? 'it was removed' : await holder(now)}); nothing further was applied. Check that no other init is running, then run init again`);
  }

  // Releases the lock if it is still ours. A lock that could not be released says how to clear it.
  async function release(): Promise<string | null> {
    if (lock === null) return null;
    const mine = lock;
    lock = null;
    try {
      const now = await refTarget(h.gh, LOCK_REF);
      if (now === null) return null;
      if (now !== mine.sha) return `the install lock ${LOCK_REF} is held by another run now (${await holder(now)}); it was left alone`;
      await h.gh.call('DELETE', `/repos/${h.gh.repo}/git/refs/${LOCK_NAME}`);
      return null;
    } catch (err) {
      return `could not release the install lock ${LOCK_REF} (${redact(err instanceof Error ? err.message : String(err)).split('\n')[0]}); it blocks the next install until cleared: \`${clearLock(h.gh.repo)}\``;
    }
  }

  // ---- each operation: what it finds, and what it does ----

  async function inspect(op: Exclude<Operation, { kind: 'control-init' }>): Promise<Verdict> {
    switch (op.kind) {
      case 'setting': {
        if (op.setting === 'variable') {
          const now = await getVariable(h.gh, op.name);
          if (now === op.desired) return { kind: 'satisfied' };
          return now === op.expected ? { kind: 'apply' } : { kind: 'conflict', why: `${op.name} is now ${quoted(now)}, not ${quoted(op.expected)} as planned; it is not overwritten` };
        }
        const w = await h.gh.call('GET', `/repos/${h.gh.repo}/actions/permissions/workflow`);
        const now = { defaultWorkflowPermissions: str(dig(w, 'default_workflow_permissions')) || 'read', canApprovePullRequestReviews: dig(w, 'can_approve_pull_request_reviews') === true };
        const same = (a: typeof now, b: typeof now) => a.defaultWorkflowPermissions === b.defaultWorkflowPermissions && a.canApprovePullRequestReviews === b.canApprovePullRequestReviews;
        if (same(now, op.desired)) return { kind: 'satisfied' };
        return same(now, op.expected) ? { kind: 'apply' } : { kind: 'conflict', why: `the workflow permissions are now ${JSON.stringify(now)}, not ${JSON.stringify(op.expected)} as planned` };
      }
      case 'label': {
        const names = await labelNames(h.gh);
        if (names.includes(op.name)) return { kind: 'satisfied' };
        const other = names.find((n) => n.toLowerCase() === op.name.toLowerCase());
        return other === undefined ? { kind: 'apply' } : { kind: 'conflict', why: `the label "${other}" now exists and differs only in case from "${op.name}"; rename it, then plan again` };
      }
      case 'secret-create':
        return (await secretNames(h.gh)).includes(op.name) ? { kind: 'satisfied' } : { kind: 'apply' };
      case 'event-policy': {
        const p = await readEventPolicy(h.gh);
        return p.state === 'missing' ? { kind: 'apply' } : { kind: 'satisfied' };
      }
      case 'files':
        return inspectFiles(op);
    }
  }

  // The reasons an open pull request is not what this plan would have opened; null when it holds the planned files.
  async function differs(n: number, op: FilesOperation): Promise<string | null> {
    const facts = await pullRequestFacts(h.gh, n);
    if (!facts.open || facts.branch !== op.branch) return `is not an open PR from ${op.branch}`;
    const planned = new Set(op.files.map((f) => f.path));
    const extra = facts.files.filter((p) => !planned.has(p));
    if (extra.length > 0) return `changes files the plan does not (${extra.join(', ')})`;
    for (const f of op.files) if ((await readRepoFile(h.gh, f.path, op.branch)) !== f.content) return `holds a different ${f.path}`;
    return null;
  }

  async function inspectFiles(op: FilesOperation): Promise<Verdict> {
    const open = await openPullFrom(h.gh, op.branch);
    if (op.pr !== null) {
      // The plan reuses a PR as it is: it has to be that PR, open, and as it was when the plan was reviewed.
      if (open !== op.pr) return { kind: 'conflict', why: `install PR #${op.pr} is no longer open${open === null ? '' : ` (PR #${open} is)`}` };
      const changed: string[] = [];
      for (const [path, was] of Object.entries(op.expected.prFiles ?? {})) if (digest(await readRepoFile(h.gh, path, op.branch)) !== was) changed.push(path);
      if (changed.length > 0) return { kind: 'conflict', why: `install PR #${op.pr} changed after it was planned (${changed.join(', ')}); it is not reused` };
      return { kind: 'satisfied', pr: op.pr, line: `install PR #${op.pr} is already open` };
    }
    if (open !== null) {
      const why = await differs(open, op);
      return why === null ? { kind: 'satisfied', pr: open, line: `install PR #${open} is already open` } : { kind: 'conflict', why: `install PR #${open} was opened since the plan and ${why}` };
    }
    // The default branch is the precondition for the files: the PR is made from the commit the plan read.
    const head = await branchHead(h.gh, op.expected.baseBranch);
    if (head !== op.expected.baseSha) return { kind: 'conflict', why: `${op.expected.baseBranch} moved from ${short(op.expected.baseSha)} to ${short(head)} since the plan was made` };
    return { kind: 'apply' };
  }

  const labelsMade: string[] = [];
  const flushLabels = () => {
    if (labelsMade.length > 0) done.push(`created labels: ${labelsMade.splice(0).join(', ')}`);
  };

  async function run(op: Exclude<Operation, { kind: 'control-init' }>): Promise<void> {
    if (op.kind !== 'label') flushLabels();
    switch (op.kind) {
      case 'setting': {
        if (op.setting === 'variable') {
          if (op.expected === null) {
            // POST only: a variable that exists answers 409 and is left as it is.
            if (!(await createVariable(h.gh, op.name, op.desired)) && (await getVariable(h.gh, op.name)) !== op.desired) throw new Stop('replan', `${op.name} was set by someone else while this ran; it is not overwritten`);
          } else await setVariable(h.gh, op.name, op.desired);
          done.push(op.summary);
          return;
        }
        try {
          await h.gh.call('PUT', `/repos/${h.gh.repo}/actions/permissions/workflow`, { default_workflow_permissions: op.desired.defaultWorkflowPermissions, can_approve_pull_request_reviews: op.desired.canApprovePullRequestReviews });
        } catch (err) {
          if (err instanceof GitHubError && err.status === 409) throw new Stop('failed', "the organisation doesn't let this repo allow Actions to create pull requests; an organisation owner has to allow it");
          throw err;
        }
        done.push('turned on "Allow GitHub Actions to create and approve pull requests"');
        return;
      }
      case 'label':
        try {
          await createLabel(h.gh, op.name);
        } catch (err) {
          // 422: it exists, as another run made it (fine) or in another case (not).
          if (!(err instanceof GitHubError && err.status === 422)) throw err;
          if (!(await labelNames(h.gh)).includes(op.name)) throw new Stop('replan', `the label ${op.name} cannot be created: a label that differs only in case exists`);
          return;
        }
        labelsMade.push(op.name);
        return;
      case 'secret-create': {
        // Immediately before: GitHub cannot create a secret only if it is absent, and one that exists is never replaced.
        if ((await secretNames(h.gh)).includes(op.name)) return;
        // 64 hex characters, made now, handed to gh on stdin and dropped.
        const value = randomBytes(32).toString('hex');
        generated.push(value);
        try {
          await h.setSecret(op.name, value);
        } catch (err) {
          throw new Stop('failed', `setting the ${op.name} secret failed: ${redact(err instanceof Error ? err.message : String(err))}`);
        }
        done.push(`generated the ${op.name} secret`);
        return;
      }
      case 'event-policy':
        await createEventPolicy(h.gh);
        done.push(`created the Actions event policy "${op.name}"`);
        return;
      case 'files':
        await openInstallPr(op);
    }
  }

  async function openInstallPr(op: FilesOperation): Promise<void> {
    const branchPath = `/repos/${h.gh.repo}/git/refs`;
    let tip = await branchHead(h.gh, op.branch);
    let fresh = false;
    if (tip === null) {
      await stillOurs();
      try {
        // From the commit the plan read, not whatever the default branch is now.
        await h.gh.call('POST', branchPath, { ref: `refs/heads/${op.branch}`, sha: op.expected.baseSha });
        fresh = true;
      } catch (err) {
        if (!(err instanceof GitHubError && err.status === 422)) throw err;
        tip = await branchHead(h.gh, op.branch);
        if (tip === null) throw err;
      }
    }
    // A branch that is there already (an interrupted run, or one that raced this) is continued, never reset: a file is
    // written only if it is as it was on the default branch, and kept if it is already as wanted. All of them are read
    // first, so a branch that holds something else is refused before it is touched.
    const writes: { file: FileChange; sha: string | null }[] = [];
    for (const f of op.files) {
      const have = await readFileWithSha(h.gh, f.path, op.branch);
      if (have?.content === f.content) continue;
      if (digest(have?.content ?? null) !== (op.expected.files[f.path] ?? null)) {
        if (fresh) throw new Stop('replan', `${f.path} on ${op.branch} changed while it was being written`);
        throw new Stop('failed', `the branch ${op.branch} exists with no pull request and holds ${f.path} as neither the repository has it nor this plan would write it; it is not reset. If it is nobody's work, delete it with \`gh api -X DELETE repos/${h.gh.repo}/git/refs/heads/${op.branch}\` and run init again`);
      }
      writes.push({ file: f, sha: have?.sha ?? null });
    }
    for (const { file: f, sha } of writes) {
      await stillOurs();
      try {
        // The blob sha is the precondition: GitHub answers 409 if the file changed after it was read.
        await h.gh.call('PUT', `/repos/${h.gh.repo}/contents/${f.path}`, { message: `${sha ? 'Update' : 'Add'} ${f.path}`, content: Buffer.from(f.content, 'utf8').toString('base64'), branch: op.branch, ...(sha ? { sha } : {}) });
      } catch (err) {
        if (err instanceof GitHubError && (err.status === 409 || err.status === 422)) throw new Stop('replan', `${f.path} on ${op.branch} changed while it was being written`);
        throw err;
      }
    }
    await stillOurs();
    try {
      const made = num(dig(await h.gh.call('POST', `/repos/${h.gh.repo}/pulls`, { title: op.title, body: op.body, head: op.branch, base: op.expected.baseBranch }), 'number'));
      if (made === null) throw new Error('GitHub did not return the new pull request number');
      gotPr(made);
      done.push(`opened install PR #${made}`);
      // The PR was made from the commit the plan read. If the default branch has moved on since, say so: GitHub merges
      // against the current branch, but what was reviewed was the plan's.
      try {
        const now = await branchHead(h.gh, op.expected.baseBranch);
        if (now !== op.expected.baseSha) step('base-moved', `${op.expected.baseBranch} moved from ${short(op.expected.baseSha)} to ${short(now)} while the PR was opened; check that PR #${made} still merges cleanly and its files are current before merging it`);
      } catch {
        // A failed read after the PR exists is not a reason to fail the install.
      }
    } catch (err) {
      if (!(err instanceof GitHubError && err.status === 422)) throw err;
      // 422: a pull request from this branch is already open. If it holds what this plan would, it is the one.
      const open = await openPullFrom(h.gh, op.branch);
      if (open === null) throw err;
      const why = await differs(open, op);
      if (why !== null) throw new Stop('replan', `install PR #${open} was opened by another run and ${why}; it is not overwritten`);
      gotPr(open);
      done.push(`install PR #${open} was opened by another init; using it`);
    }
  }

  // ---- the run ----

  try {
    const ops = plan.operations.filter((op): op is Exclude<Operation, { kind: 'control-init' }> => op.kind !== 'control-init');
    // Every precondition is read before the first write: a plan that is stale writes nothing at all.
    for (const op of ops) {
      const v = await inspect(op);
      if (v.kind === 'conflict') throw new Stop('replan', v.why);
    }
    for (const op of ops) {
      interrupted();
      let v = await inspect(op);
      if (v.kind === 'apply') {
        if (lock === null) {
          lock = await acquire();
          v = await inspect(op); // under the lock, what it finds is what it acts on
        } else await stillOurs();
      }
      if (v.kind === 'conflict') throw new Stop('replan', v.why);
      if (v.kind === 'apply' && op.kind === 'event-policy') {
        // Best effort: an install without the policy still works (the sweep finishes merged issues), so a refusal is a step.
        try {
          await run(op);
        } catch (err) {
          if (!(err instanceof GitHubError)) throw err;
          step('event-policy', `GitHub refused the event policy (${err.message.split('\n')[0]}); set it up yourself: ${manualPolicySteps(h.gh.repo).join(' ')}`);
          continue;
        }
      } else if (v.kind === 'apply') await run(op);
      else {
        if (v.line) done.push(v.line);
        if (v.pr !== undefined) gotPr(v.pr);
      }
      completed.push(op.key);
    }
    flushLabels();

    // The control record is created through a workflow that can run for minutes and has its own guards, so it is not run
    // under the install lock.
    const released = await release();
    if (released) step('install-lock', released);
    for (const op of plan.operations) {
      if (op.kind !== 'control-init') continue;
      const existing = await getVariable(h.gh, CONTROL_ISSUE_VARIABLE);
      if (existing !== null && existing !== '') {
        completed.push(op.key);
        continue;
      }
      if (op.when !== 'now') continue; // the plan's next step says what it waits for
      if (!deps.control) {
        step('control-init', 'after the install PR is merged, run init again to create the control record (pause and resume need it)');
        continue;
      }
      try {
        done.push(...(await controlInit(h, deps.control)));
        completed.push(op.key);
      } catch (err) {
        step('control-init', `control init did not finish (${errorText(err).split('\n')[0]}); fix that, then run init again to create the control record`);
      }
    }
  } catch (err) {
    flushLabels();
    const error = err instanceof Error ? err.message : String(err);
    const released = await release();
    return result(err instanceof Stop ? err.status : 'failed', released ? `${error}\n${released}` : error);
  }
  const leftover = await release();
  if (leftover) step('install-lock', leftover);
  return result('done');
}
