// `init`: installs the contract on a repo. It holds no state: each step looks at what's there and does only what's
// missing, so running it twice changes nothing the second time. Files go through a pull request, never a push to the
// default branch: no bypass of branch rules is needed, and the maintainer reviews what will run.
//
// It is the three layers in a row: inspect the repository (cli/inspect.ts), plan against a release (cli/install-plan.ts),
// then apply. Applying is the plan's operations carried out one after another; Task 2.2 replaces it with conditional,
// recoverable application that rechecks each operation's expected value. The decisions are all in the plan.

import { randomBytes } from 'node:crypto';
import { GitHubError } from '../router/github.ts';
import { errorText } from '../router/util.ts';
import { type ControlEnv, controlInit } from './control.ts';
import type { Host } from './host.ts';
import { inspectRepository } from './inspect.ts';
import { type InstallPlan, type Operation, planInstall } from './install-plan.ts';
import { releaseAtPin } from './release.ts';
import { createLabel, proposeFiles, setVariable } from './repo.ts';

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
};

export type InitResult = { done: string[]; next: string[]; pr: number | null };

const MERGE_STEP = 'merge-pr';

export async function init(h: Host, o: InitOptions): Promise<InitResult> {
  const release = await releaseAtPin(h, o.factoryRef, o.templates);
  const plan = planInstall(await inspectRepository(h), o, release);
  // Nothing has been written: a blocker stops init before it changes anything.
  if (plan.blockers.length > 0) throw new Error(`init stopped before changing anything:\n${plan.blockers.map((b) => b.message).join('\n')}`);
  return runPlan(h, plan, o);
}

// The plan's operations, in order. A failure part-way leaves what was done in place (no rollback): the next run plans
// again from what is there.
async function runPlan(h: Host, plan: InstallPlan, o: InitOptions): Promise<InitResult> {
  const done: string[] = [];
  const next = plan.nextSteps.map((n) => ({ ...n }));
  const created: string[] = [];
  const flushLabels = () => {
    if (created.length > 0) done.push(`created labels: ${created.splice(0).join(', ')}`);
  };
  let pr: number | null = null;
  for (const op of plan.operations) {
    if (op.kind !== 'label') flushLabels();
    pr = (await apply(h, op, o, { done, next, created })) ?? pr;
  }
  flushLabels();
  return { done, next: next.map((n) => n.text), pr };
}

type Sink = { done: string[]; next: { key: string; text: string }[]; created: string[] };

// Carries out one operation; returns the install PR's number when it is the files operation.
async function apply(h: Host, op: Operation, o: InitOptions, sink: Sink): Promise<number | null> {
  switch (op.kind) {
    case 'setting': {
      if (op.setting === 'variable') {
        await setVariable(h.gh, op.name, op.desired);
        sink.done.push(op.summary);
        return null;
      }
      try {
        await h.gh.call('PUT', `/repos/${h.gh.repo}/actions/permissions/workflow`, { default_workflow_permissions: op.desired.defaultWorkflowPermissions, can_approve_pull_request_reviews: op.desired.canApprovePullRequestReviews });
      } catch (err) {
        if (err instanceof GitHubError && err.status === 409) throw new Error('init stopped before changing anything: the organisation doesn\'t let this repo allow Actions to create pull requests; an organisation owner has to allow it');
        throw err;
      }
      sink.done.push('turned on "Allow GitHub Actions to create and approve pull requests"');
      return null;
    }
    case 'label':
      await createLabel(h.gh, op.name);
      sink.created.push(op.name);
      return null;
    case 'secret-create':
      // 64 hex characters. It goes straight to gh on stdin and is never printed.
      await h.setSecret(op.name, randomBytes(32).toString('hex'));
      sink.done.push(`generated the ${op.name} secret`);
      return null;
    case 'files': {
      const merge = sink.next.find((n) => n.key === MERGE_STEP);
      if (op.pr !== null) {
        sink.done.push(`install PR #${op.pr} is already open`);
        return op.pr;
      }
      const r = await proposeFiles(h.gh, op.branch, op.files, op.title, op.body);
      sink.done.push(`opened install PR #${r.pr}`);
      if (merge) merge.text = `review and merge PR #${r.pr}`;
      return r.pr;
    }
    case 'control-init': {
      // The control record needs the control workflow, so the callers have to be merged.
      if (op.when === 'now' && o.control) {
        try {
          sink.done.push(...(await controlInit(h, o.control)));
        } catch (err) {
          sink.next.push({ key: 'control-init', text: `control init did not finish (${errorText(err).split('\n')[0]}); fix that, then run init again to create the control record` });
        }
      } else if (op.when === 'now') {
        sink.next.push({ key: 'control-init', text: 'after the install PR is merged, run init again to create the control record (pause and resume need it)' });
      }
      return null;
    }
  }
}
