// Running an installation: the part the guided wizard and `init --yes` have in common, so that there is one
// installation and not two. Given the plan that was shown (and, interactively, confirmed), it applies exactly that plan
// with `applyInstall`; when the repository changed after the plan was made it plans again, up to MAX_REPLANS times, and
// asks for approval of the changed plan before applying it. Then it says what the outcome is: complete, incomplete (an
// install PR still to merge, or something that waits on one) or failed (the apply stopped, or the final check found
// errors), and which next steps may be shown. How any of it is shown is the caller's. The check is the installation's: setup
// readiness is not part of it (the caller says it, once).

import { type ApplyDeps, type ApplyResult, applyInstall, DEFAULT_LOCK_WAIT_MS } from './apply-install.ts';
import { doctor, type Finding, hasErrors } from './doctor.ts';
import type { Host } from './host.ts';
import type { InitOptions } from './init.ts';
import type { InstallPlan, NextStep } from './install-plan.ts';

// Automatic replans after the first plan. A repository that keeps changing under the run is not going to settle.
export const MAX_REPLANS = 2;
const REPORT_EVERY_MS = 10_000;

// Applies the plan, and turns a Ctrl-C or SIGTERM into a stop at the next boundary instead of a kill: the write in
// progress finishes, a lock this run owns is released, and what was done is reported. A second signal exits at once.
export async function applyInterruptibly(h: Host, plan: InstallPlan, deps: ApplyDeps = {}, notify: (text: string) => void = () => {}): Promise<{ result: ApplyResult; interrupted: boolean }> {
  const stop = new AbortController();
  const onSignal = () => {
    if (stop.signal.aborted) process.exit(130);
    stop.abort();
    // Creating the control record can take minutes and cannot be cut short; say so, or the first Ctrl-C looks ignored.
    notify('Stopping after the current step (a lock held here is released). Press Ctrl-C again to quit at once.');
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    const result = await applyInstall(h, plan, { ...deps, signal: stop.signal });
    return { result, interrupted: stop.signal.aborted };
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

// The apply options for an install a person is watching: the init options' lock timing and control record, and a message
// when another install holds the lock (the wait is up to half a minute, and silence reads as a hang).
export function applyDeps(o: Pick<InitOptions, 'lock' | 'control'>, say: (text: string) => void): ApplyDeps {
  const base = o.lock?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const limit = o.lock?.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS;
  let waited = 0;
  let reportAt = 0;
  return {
    ...o.lock,
    control: o.control,
    sleep: async (ms) => {
      if (waited >= reportAt) {
        say(waited === 0 ? `Another install holds the install lock; waiting up to ${Math.ceil(limit / 1000)}s for it to finish.` : `Still waiting for the other install (${Math.round(waited / 1000)}s of ${Math.ceil(limit / 1000)}s).`);
        reportAt += REPORT_EVERY_MS;
      }
      waited += ms;
      await base(ms);
    },
  };
}

export type InstallRun = {
  // blocked: the plan has blockers, nothing was applied. declined: nobody approved the plan. done / failed: the last
  // apply's status. exhausted: the repository changed after every plan, MAX_REPLANS times over.
  status: 'blocked' | 'declined' | 'done' | 'failed' | 'exhausted';
  plan: InstallPlan; // the last one
  result: ApplyResult | null; // the last apply; null when nothing was applied
  done: string[]; // what was changed, across every attempt
  completed: string[];
  interrupted: boolean;
  replans: number;
};

export type RunHooks = {
  // Whether to apply this plan. `why` is null for the first plan, and for a replan says what changed since the last one.
  approve: (plan: InstallPlan, why: string | null) => Promise<boolean>;
  // Plans again from the repository as it is now (against the release the first plan used).
  replan: () => Promise<InstallPlan>;
  deps: ApplyDeps;
  notify?: (text: string) => void; // a signal arrived while applying
  maxReplans?: number;
};

export async function runInstall(h: Host, first: InstallPlan, hooks: RunHooks): Promise<InstallRun> {
  const max = hooks.maxReplans ?? MAX_REPLANS;
  const run: InstallRun = { status: 'declined', plan: first, result: null, done: [], completed: [], interrupted: false, replans: 0 };
  let why: string | null = null;
  for (;;) {
    if (run.plan.blockers.length > 0) return { ...run, status: 'blocked' };
    if (!(await hooks.approve(run.plan, why))) return { ...run, status: 'declined' };
    const { result, interrupted } = await applyInterruptibly(h, run.plan, hooks.deps, hooks.notify);
    run.result = result;
    run.done.push(...result.done);
    for (const key of result.completed) if (!run.completed.includes(key)) run.completed.push(key);
    run.interrupted = interrupted;
    if (result.status !== 'replan' || interrupted) return { ...run, status: result.status === 'replan' ? 'failed' : result.status };
    if (run.replans >= max) return { ...run, status: 'exhausted' };
    run.replans++;
    why = result.error ?? 'the repository changed';
    run.plan = await hooks.replan();
  }
}

export type Finish = {
  status: 'complete' | 'incomplete' | 'failed';
  why: string[]; // what is left (incomplete) or wrong (failed)
  pr: number | null;
  findings: Finding[] | null; // the final check, when it ran
  steps: NextStep[]; // the next steps that may be shown now: how to go live only when the installation is complete
};

// The outcome of an apply that finished. A PR that is still open, or an operation that waits on one, is incomplete: the
// installation is not in place, and nothing has been verified. Only when everything is on the default branch is the
// installation checked, and an error in that check is a failure that says nothing about going live.
export async function finish(h: Host, run: InstallRun, check: (h: Host) => Promise<Finding[]> = (x) => doctor(x, { readiness: false })): Promise<Finish> {
  const result = run.result;
  if (run.status !== 'done' || result === null) throw new Error(`cannot conclude an install that did not finish (${run.status})`);
  const steps = result.nextSteps.filter((n) => n.key !== 'go-live');
  const live = result.nextSteps.filter((n) => n.key === 'go-live');
  if (result.pr !== null) return { status: 'incomplete', why: [`install PR #${result.pr} is open; nothing it adds runs until it is merged`], pr: result.pr, findings: null, steps };
  // A refused event policy does not hold the installation back: the factory works without it (merged issues finish at the
  // sweep), and its manual steps are among the next steps.
  const pending = result.pending.filter((key) => !key.startsWith('policy:'));
  if (pending.length > 0) {
    // The only operation that can be left is the control record, and its step says what it waits for.
    const waiting = pending.map((key) => (key === 'control:init' ? result.nextSteps.find((n) => n.key === 'control-init')?.text : undefined) ?? `not done: ${key}`);
    return { status: 'incomplete', why: [...new Set(waiting)], pr: null, findings: null, steps };
  }
  const findings = await check(h);
  if (hasErrors(findings)) return { status: 'failed', why: findings.filter((f) => f.level === 'error').map((f) => `${f.check}: ${f.message}`), pr: null, findings, steps };
  return { status: 'complete', why: [], pr: null, findings, steps: [...steps, ...live] };
}
