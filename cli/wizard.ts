import { CONFIG_PATH, STAGE_WORKFLOW_PATH } from '../router/config.ts';
import { parseRepoConfig } from '../router/repo-config.ts';
import type { ControlEnv } from './control.ts';
import { hasErrors, report } from './doctor.ts';
import { checkRepo, type Host, realHost } from './host.ts';
import type { InitOptions } from './init.ts';
import { inspectRepository } from './inspect.ts';
import { describePlan, type InstallPlan, isInputBlocker, planInstall } from './install-plan.ts';
import { applyDeps, finish, runInstall } from './install-run.ts';
import { resolveRelease } from './release.ts';
import { aiSecretManual, aiSecretRead, secretNames } from './repo.ts';
import { readinessView } from './verify-setup.ts';
import { type ProjectDefaults, reconcileDefaults } from './wizard-project.ts';
import type { WizardUI } from './wizard-ui.ts';

export type WizardOptions = {
  repo: string; login: string; factoryRepo: string;
  factoryRef: string; // a full SHA, tag or branch of the factory repo; resolved once, and every replan uses that release
  defaults: ProjectDefaults | ((repo: string) => ProjectDefaults | Promise<ProjectDefaults>);
  // Offers to store the AI credential with GitHub CLI (`gh secret set`, which reads the value at its own hidden prompt). True when the
  // secret was set; false when the person declined or gh could not do it, and the wizard prints the manual steps.
  credentials: (repo: string, secret: string) => Promise<boolean>;
  // Lets init create the control record when the callers are already merged (the real CLI passes it; tests do not).
  control?: ControlEnv;
  // How long applying waits for another install's lock; the defaults suit a person at a terminal, tests shorten them.
  lock?: InitOptions['lock'];
};

const DEFAULT_LABELS: Record<keyof ProjectDefaults, string> = { node: 'Node version (optional)', python: 'Python version (optional)', install: 'Install command (optional)', test: 'Test command', lint: 'Lint command (optional)', typecheck: 'Typecheck command (optional)' };
const DOCTOR_COMMAND = (repo: string) => `curl -fsSL https://raw.githubusercontent.com/adamwardecki/agent-factory/main/install.sh | bash -s -- --doctor --repo ${repo}`;

// The plan for the screen. The AI credential is the wizard's own next stage, so it is not listed as a left-over step.
const shown = (plan: InstallPlan) => describePlan({ ...plan, nextSteps: plan.nextSteps.filter((n) => n.key !== 'claude-credential') });

// Runs the guided installation and returns the exit code: 0 when it finished (complete, or incomplete because an install
// PR is waiting to be merged) or the person declined, 1 when it could not be done or the final check found errors, and
// 130 when Ctrl-C stopped it while it was applying.
// Cancelling (Ctrl-C, end of input) throws `Cancelled` before anything is applied, because nothing is applied before
// the plan has been shown and confirmed.
export async function runWizard(o: WizardOptions, ui: WizardUI, hostFor: (repo: string, factory: string) => Host = realHost): Promise<number> {
  ui.stage(1, 'CONNECT YOUR REPOSITORY');
  ui.line('Every factory needs a floor. Enter to keep a default; type to edit.');
  let repo = o.repo;
  for (;;) {
    repo = await ui.ask('Repository (owner/name)', repo);
    try { checkRepo(repo); break; } catch (err) { ui.line((err as Error).message); }
  }
  const h = hostFor(repo, o.factoryRepo);
  // What is true of the repository on GitHub now, read once: the defaults are checked against it and the plan is made from it.
  // The factory release is resolved here, once: a tag means one commit for the whole run, replans included.
  const { snapshot, release } = await ui.work('Checking repository access, Actions policy and the factory release', async () => {
    const s = await inspectRepository(h);
    if (hasErrors(s.access)) throw new Error(report(s.access));
    return { snapshot: s, release: await resolveRelease(h, o.factoryRef) };
  });
  const configFile = snapshot.files[CONFIG_PATH];
  const existing = configFile?.base ?? configFile?.pr ?? null;
  const opts: InitOptions = { factoryRef: release.sha, sweep: '*/30 * * * *', queue: [], node: null, python: null, install: null, test: null, lint: null, typecheck: null, ...(o.control ? { control: o.control } : {}), ...(o.lock ? { lock: o.lock } : {}) };
  ui.stage(2, 'CONFIGURE YOUR CHECKS');
  let plan: InstallPlan;
  if (existing !== null) {
    parseRepoConfig(JSON.parse(existing));
    ui.line(`Preserving ${CONFIG_PATH}${snapshot.installPr !== null && configFile?.base == null ? ' (an installation PR is open)' : ''}.`);
    plan = planInstall(snapshot, opts, release);
  } else {
    ui.line('Quality control. Even robots need it.');
    ui.line('Defaults come from your local project. Use - to clear an optional field.');
    const local = typeof o.defaults === 'function' ? await o.defaults(repo) : o.defaults;
    // What the project here suggests is checked against the default branch on GitHub, which is what the factory runs.
    let defaults = reconcileDefaults(local, snapshot.project, snapshot.defaultBranch);
    for (const key of Object.keys(DEFAULT_LABELS) as (keyof ProjectDefaults)[]) {
      if (local[key] && !defaults[key]) ui.line(`Not suggesting ${DEFAULT_LABELS[key].toLowerCase()} "${local[key]}": it does not fit ${snapshot.defaultBranch} on GitHub (a missing script or lockfile).`);
    }
    let queue = o.login;
    for (;;) {
      queue = await ui.ask('Queue owner (GitHub logins, comma-separated)', queue);
      opts.queue = queue.split(',').map((s) => s.trim()).filter(Boolean);
      const read = async (label: string, value: string) => (await ui.ask(label, value)) || null;
      opts.node = await read(DEFAULT_LABELS.node, defaults.node);
      opts.python = await read(DEFAULT_LABELS.python, defaults.python);
      opts.install = await read(DEFAULT_LABELS.install, defaults.install);
      opts.test = await read(DEFAULT_LABELS.test, defaults.test);
      opts.lint = await read(DEFAULT_LABELS.lint, defaults.lint);
      opts.typecheck = await read(DEFAULT_LABELS.typecheck, defaults.typecheck);
      plan = planInstall(snapshot, opts, release);
      // An answer the plan cannot accept is asked again, with what was typed as the default. Anything else that blocks
      // (access, a label in another case) is not fixed by another answer, and is shown with the plan.
      if (plan.blockers.length === 0 || !plan.blockers.every(isInputBlocker)) break;
      ui.line('Please correct the configuration:');
      for (const b of plan.blockers) ui.line(`  ${b.message}`);
      defaults = { node: opts.node ?? '', python: opts.python ?? '', install: opts.install ?? '', test: opts.test ?? '', lint: opts.lint ?? '', typecheck: opts.typecheck ?? '' };
    }
  }

  ui.stage(3, 'REVIEW AND INSTALL');
  ui.line("Here's what we're installing.");
  for (const line of shown(plan)) ui.line(line);
  ui.line(plan.nextSteps.some((n) => n.key === 'go-live') ? 'New installs start in dry-run mode; existing mode settings are preserved.' : 'This factory is already live; its mode will be preserved.');
  if (plan.blockers.length > 0) {
    ui.line('Fix what is listed above, then run the installer again. Nothing was changed.');
    return 1;
  }

  // Nothing is applied before the person has seen the plan and said yes; a changed plan is shown and confirmed again.
  let applying = false;
  const run = await runInstall(h, plan, {
    approve: async (p, why) => {
      if (why !== null) {
        ui.line(`The repository changed while installing (${why.split('\n')[0]}). Here is the updated plan.`);
        for (const line of shown(p)) ui.line(line);
      }
      const yes = await ui.confirm(why === null ? 'Install into this repository?' : 'Apply the updated plan?');
      applying ||= yes;
      return yes;
    },
    replan: async () => planInstall(await inspectRepository(h), opts, release),
    notify: (text) => ui.line(text),
    deps: applyDeps(opts, (text) => ui.line(text)),
  }).catch((err: unknown) => {
    // An error after the first apply (planning again, or a cancelled second confirmation) leaves what was done in place.
    if (applying) ui.line('Setup may have already changed repository settings or opened a PR. Rerun the wizard to finish.');
    throw err;
  });
  const summary = () => {
    for (const done of run.done) ui.line(`+ ${done}`);
    if (run.result && run.result.pending.length > 0) ui.line(`Not done: ${run.result.pending.join(', ')}`);
  };
  if (run.status === 'blocked') {
    ui.line('The repository changed and the plan can no longer be applied:');
    for (const b of run.plan.blockers) ui.line(`  ${b.message}`);
    summary();
    ui.line('Run the installer again once that is fixed; what was done is kept.');
    return 1;
  }
  if (run.status === 'declined') {
    if (run.done.length === 0) ui.line('Clocking out. No repository setup changes were made.');
    else { summary(); ui.line('Stopped before applying the updated plan. What is listed above was changed and is kept; run the installer again to finish.'); }
    return 0;
  }
  if (run.status === 'failed' || run.status === 'exhausted') {
    const result = run.result;
    ui.line(run.status === 'exhausted' ? 'The repository changed after each plan, so nothing further was applied. Run the installer again when nobody else is changing it.' : `${run.interrupted ? 'Interrupted. ' : ''}Installation stopped: ${result?.error ?? 'unknown error'}`);
    summary();
    for (const step of result?.nextSteps ?? []) if (step.key === 'install-lock') ui.line(`Next: ${step.text}`);
    ui.line('Nothing is rolled back. Run the installer again: it plans from what is there and keeps what was done.');
    return run.interrupted ? 130 : 1;
  }

  // The apply finished. From here an error is not a failed installation, but it may leave things for a person.
  try {
    summary();
    ui.stage(4, 'CONNECT THE AI');
    // The name the installed stage caller passes (an install pinned to a release from before the rename reads the old one). The
    // wizard never reads or stores the value: gh asks for it, or the person sets it by hand.
    const aiSecret = aiSecretRead(snapshot.files[STAGE_WORKFLOW_PATH]?.base ?? null);
    let hasCredential = (await secretNames(h.gh)).includes(aiSecret);
    if (hasCredential) ui.line(`The AI credential (${aiSecret}) is already set; keeping it.`);
    else {
      ui.line(`Meet the crew. The agents need an AI credential, stored as the GitHub Actions secret ${aiSecret}.`);
      hasCredential = await o.credentials(repo, aiSecret);
      if (!hasCredential) {
        ui.line(`Not set. Set ${aiSecret} yourself, now in another window or after the merge:`);
        for (const l of aiSecretManual(aiSecret, repo)) ui.line(l);
      }
    }
    const outcome = await ui.work('Checking the installation', () => finish(h, run));
    ui.stage(5, outcome.status === 'complete' ? 'FACTORY ASSEMBLED' : outcome.status === 'incomplete' ? 'INSTALLATION INCOMPLETE' : 'SETUP NEEDS ATTENTION');
    if (outcome.status === 'complete') ui.line("You're holding the keys.");
    else if (outcome.status === 'incomplete') ui.line('INCOMPLETE: the factory is not installed yet.');
    else ui.line('FAILED: the installation check found errors, so the factory is not ready.');
    for (const why of outcome.why) ui.line(`  ${why}`);
    if (outcome.pr !== null) ui.line(`Review and merge: https://github.com/${repo}/pull/${outcome.pr}`);
    if (!hasCredential) ui.line(`Manual step, unless you already did it: set the AI credential ${aiSecret} (the steps are above).`);
    for (const next of outcome.steps) {
      if (['claude-credential', 'merge-pr', 'go-live'].includes(next.key)) continue;
      ui.line(next.text);
    }
    if (outcome.findings) for (const line of report(outcome.findings).split('\n')) ui.line(line);
    if (outcome.status === 'complete') {
      // The installation is in place and checked; whether setup has been verified is a separate question, and only a verified
      // dry run is offered activation (readiness says how). The wizard never turns live mode on.
      const view = await readinessView(h, o.control ?? { now: () => new Date() }, false);
      for (const line of view.lines) ui.line(line);
      if (outcome.steps.some((n) => n.key === 'go-live')) {
        ui.line('Label an issue agent:queued using a configured queue login; inspect factory-router in Actions.');
        if (view.state === 'ready-dry-run') ui.line('Then remove and re-add agent:queued, or wait for the scheduled sweep.');
      } else ui.line('Processing is already live. Existing pause settings are unchanged.');
      return 0;
    }
    if (outcome.status === 'incomplete') {
      ui.line('After merging, run the installer again: it checks the installation, and only a clean check says what to do next.');
      ui.line(`Or check it directly: ${DOCTOR_COMMAND(repo)}`);
      return 0;
    }
    ui.line('Fix the errors above and run the installer again; it checks the installation again before saying what to do next.');
    return 1;
  } catch (err) {
    ui.line('Setup may have already changed repository settings or opened a PR. Rerun the wizard to finish.');
    throw err;
  }
}
