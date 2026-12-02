// `init`: installs the contract on a repo. It holds no state: each step looks at what's there and does only what's
// missing, so running it twice changes nothing the second time. Files go through a pull request, never a push to the
// default branch: no bypass of branch rules is needed, and the maintainer reviews what will run.
//
// It is the three layers in a row: inspect the repository (cli/inspect.ts), plan against a release (cli/install-plan.ts),
// then apply (cli/apply-install.ts), which rechecks every operation's expected value, serialises runs and returns what
// it completed. The decisions are all in the plan; this file only joins the layers.

import { type ApplyDeps, applyInstall } from './apply-install.ts';
import type { ControlEnv } from './control.ts';
import type { Host } from './host.ts';
import { inspectRepository, type RepositoryInspection } from './inspect.ts';
import { type InstallPlan, planInstall } from './install-plan.ts';
import { type ResolvedRelease, releaseAtPin } from './release.ts';

export { firstConfig, withFactoryIgnored } from './install-plan.ts';

export type InitOptions = {
  factoryRef: string; // the commit of the factory repo the callers pin
  sweep: string; // the sweep's cron
  templates: Record<string, string>; // caller file name -> template text, from the factory clone
  // For a first factory.json, when the repo has none.
  queue: string[];
  node: string | null;
  python: string | null;
  install: string | null;
  test: string | null;
  lint: string | null;
  typecheck: string | null;
  // When given, init creates the control record (through the control workflow) once the callers are on the default
  // branch. Left out, init only says that it is still to do.
  control?: ControlEnv;
  // How applying waits for another install's lock; the defaults suit a person at a terminal.
  lock?: Pick<ApplyDeps, 'lockWaitMs' | 'lockPollMs' | 'sleep'>;
};

export type InitResult = { done: string[]; next: string[]; pr: number | null };

// Inspect and plan, and nothing else: no write. Every way in (the wizard, `init --plan`, `init --yes`) plans through here,
// so what is shown, what is confirmed and what is applied are the same plan.
// The release is resolved once: pass it back in to plan again (a replan) against the same release, not whatever the ref means now.
export async function planInit(h: Host, o: InitOptions, resolved?: ResolvedRelease): Promise<{ plan: InstallPlan; snapshot: RepositoryInspection; release: ResolvedRelease }> {
  const release = resolved ?? (await releaseAtPin(h, o.factoryRef, o.templates));
  const snapshot = await inspectRepository(h);
  return { plan: planInstall(snapshot, o, release), snapshot, release };
}

export async function init(h: Host, o: InitOptions): Promise<InitResult> {
  const { plan } = await planInit(h, o);
  // Nothing has been written: a blocker stops init before it changes anything.
  if (plan.blockers.length > 0) throw new Error(`init stopped before changing anything:\n${plan.blockers.map((b) => b.message).join('\n')}`);
  const r = await applyInstall(h, plan, { ...o.lock, control: o.control });
  if (r.status !== 'done') {
    // Nothing is rolled back; what was done stays, and the next run plans again from what is there.
    const progress = r.completed.length > 0 ? `\ncompleted: ${r.completed.join(', ')}` : '';
    const rest = r.pending.length > 0 ? `\nnot done: ${r.pending.join(', ')}` : '';
    const why = r.status === 'replan' ? 'the repository changed after it was inspected' : 'it could not finish';
    throw new Error(`init stopped (${why}): ${r.error ?? 'unknown'}${progress}${rest}\nRun init again: it plans from what is there and keeps what was done.`);
  }
  return { done: r.done, next: r.nextSteps.map((n) => n.text), pr: r.pr };
}
