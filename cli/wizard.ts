import { CONFIG_PATH } from '../router/config.ts';
import { defaultBranch, readRepoFile } from '../router/github.ts';
import { parseRepoConfig } from '../router/repo-config.ts';
import type { ControlEnv } from './control.ts';
import { doctor, hasErrors, INSTALL_BRANCH, preflight, report } from './doctor.ts';
import { checkRepo, type Host, realHost } from './host.ts';
import { firstConfig, type InitOptions, init } from './init.ts';
import { CLAUDE_SECRET, commitExists, getVariable, openPullFrom, secretNames } from './repo.ts';
import type { ProjectDefaults } from './wizard-project.ts';
import type { WizardUI } from './wizard-ui.ts';

export type WizardOptions = {
  repo: string; login: string; factoryRepo: string; factoryRef: string; templates: Record<string, string>;
  defaults: ProjectDefaults | ((repo: string) => ProjectDefaults | Promise<ProjectDefaults>);
  credentials: (repo: string) => Promise<boolean>;
  // Lets init create the control record when the callers are already merged (the real CLI passes it; tests do not).
  control?: ControlEnv;
};

export async function runWizard(o: WizardOptions, ui: WizardUI, hostFor: (repo: string, factory: string) => Host = realHost): Promise<void> {
  ui.stage(1, 'CONNECT YOUR REPOSITORY');
  ui.line('Every factory needs a floor. Enter to keep a default; type to edit.');
  let repo = o.repo;
  for (;;) {
    repo = await ui.ask('Repository (owner/name)', repo);
    try { checkRepo(repo); break; } catch (err) { ui.line((err as Error).message); }
  }
  const h = hostFor(repo, o.factoryRepo);
  await ui.work('Checking repository access and Actions policy', async () => {
    const findings = await preflight(h);
    if (hasErrors(findings)) throw new Error(report(findings));
    if (!(await commitExists(h.factory, o.factoryRef))) throw new Error(`Factory commit ${o.factoryRef.slice(0, 7)} is not on GitHub, and installed workflows are pinned to it. Push it, or rerun with --ref origin/main (any published commit).`);
  });
  const base = await defaultBranch(h.gh);
  const pending = await openPullFrom(h.gh, INSTALL_BRANCH);
  const existing = await readRepoFile(h.gh, CONFIG_PATH, base) ?? (pending !== null ? await readRepoFile(h.gh, CONFIG_PATH, INSTALL_BRANCH) : null);
  const opts: InitOptions = { factoryRef: o.factoryRef, templates: o.templates, sweep: '*/30 * * * *', queue: [], node: null, python: null, install: null, test: null, lint: null, typecheck: null, ...(o.control ? { control: o.control } : {}) };
  ui.stage(2, 'CONFIGURE YOUR CHECKS');
  let config: string;
  if (existing !== null) {
    parseRepoConfig(JSON.parse(existing));
    config = existing;
    ui.line(`Preserving ${CONFIG_PATH}${pending !== null ? ' (an installation PR is open)' : ''}.`);
  } else {
    ui.line('Quality control. Even robots need it.');
    ui.line('Defaults come from your local project. Use - to clear an optional field.');
    let defaults = typeof o.defaults === 'function' ? await o.defaults(repo) : o.defaults;
    let queue = o.login;
    for (;;) {
      queue = await ui.ask('Queue owner (GitHub logins, comma-separated)', queue);
      opts.queue = queue.split(',').map((s) => s.trim()).filter(Boolean);
      const read = async (label: string, value: string) => (await ui.ask(label, value)) || null;
      opts.node = await read('Node version (optional)', defaults.node);
      opts.python = await read('Python version (optional)', defaults.python);
      opts.install = await read('Install command (optional)', defaults.install);
      opts.test = await read('Test command', defaults.test);
      opts.lint = await read('Lint command (optional)', defaults.lint);
      opts.typecheck = await read('Typecheck command (optional)', defaults.typecheck);
      try { config = firstConfig(opts); break; }
      catch (err) {
        ui.line(`Please correct the configuration: ${(err as Error).message}`);
        defaults = { node: opts.node ?? '', python: opts.python ?? '', install: opts.install ?? '', test: opts.test ?? '', lint: opts.lint ?? '', typecheck: opts.typecheck ?? '' };
      }
    }
  }
  ui.stage(3, 'REVIEW AND INSTALL');
  ui.line("Here's what we're installing.");
  ui.line(`Repository: ${repo}`);
  ui.line(`Factory: ${o.factoryRepo}@${o.factoryRef}`);
  for (const line of config.split('\n')) ui.line(line);
  ui.line('Create missing labels and signing key; enable Actions pull request creation.');
  ui.line('Open or reuse a PR for the workflows, configuration and .factory/ ignore entry.');
  const dry = await getVariable(h.gh, 'FACTORY_DRY_RUN');
  ui.line(dry === '0' ? 'This factory is already live; its mode will be preserved.' : 'New installs start in dry-run mode; existing mode settings are preserved.');
  if (!(await ui.confirm('Install into this repository?'))) { ui.line('Clocking out. No repository setup changes were made.'); return; }

  // init can write some settings before a later API call fails. Do not promise rollback on cancellation or error.
  try {
    const result = await ui.work('Assembling your factory', () => init(h, opts));
    for (const done of result.done) ui.line(`+ ${done}`);
    ui.stage(4, 'CONNECT CLAUDE');
    let hasCredential = (await secretNames(h.gh)).includes(CLAUDE_SECRET);
    if (hasCredential) ui.line('Claude credential already configured; keeping it.');
    else {
      ui.line('Meet the crew. Claude needs a subscription token stored as a GitHub Actions secret.');
      hasCredential = await o.credentials(repo);
    }
    ui.stage(5, 'FACTORY ASSEMBLED');
    ui.line("You're holding the keys.");
    if (result.pr !== null) {
      ui.line(`Review and merge: https://github.com/${repo}/pull/${result.pr}`);
      ui.line('Installation PR open; merge required before the new workflows can run.');
    } else ui.line('Installation files are already on the default branch.');
    if (!hasCredential) {
      ui.line('Finish Claude setup: claude setup-token');
      ui.line(`Then paste the token at: gh secret set ${CLAUDE_SECRET} --repo ${repo}`);
    }
    for (const next of result.next) {
      if (!next.includes('Claude credential') && !next.includes('review and merge') && !next.includes('go live:')) ui.line(next);
    }
    if (result.pr === null) {
      const findings = await ui.work('Checking the installation', () => doctor(h));
      for (const line of report(findings).split('\n')) ui.line(line);
    }
    ui.line('After merging, check the installation with:');
    ui.line(`curl -fsSL https://raw.githubusercontent.com/adamwardecki/agent-factory/main/install.sh | bash -s -- --doctor --repo ${repo}`);
    if (dry !== '0') {
      ui.line('Label an issue agent:queued using a configured queue login; inspect factory-router in Actions.');
      ui.line(`When the dry run looks right: gh variable set FACTORY_DRY_RUN --body 0 --repo ${repo}`);
      ui.line('Then remove and re-add agent:queued, or wait for the scheduled sweep.');
    } else ui.line('Processing is already live. Existing pause settings are unchanged.');
  } catch (err) {
    ui.line('Setup may have already changed repository settings or opened a PR. Rerun the wizard to finish.');
    throw err;
  }
}
