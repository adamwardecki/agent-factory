// The agent factory's installer. Run from a clone of agent-factory at the commit to pin:
//   node --no-warnings cli/factory.ts <command> --repo <owner/name> [flags]
// Commands: init [--plan [--json] | --yes], doctor [--status], upgrade <sha|tag> [--plan], set-dry-run, rotate-key [--now], pause [--cancel-active], resume [--reseal],
// status [--issue N] [--json], verify-setup [--allow-model-usage] [--no-wait].
// Needs Node 22.18+ and a logged-in gh with the repo and workflow scopes. Run from a release archive (install.sh), init pins
// the commit the archive was built from and the factory repo is the one that published it; run from a clone of
// agent-factory, they are the clone's HEAD and origin. --ref and --factory say otherwise. The pin never comes from the
// repository being installed into.

import { execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { type ControlEnv, fetchControlReport, realControlEnv, resumeFactory, statusFactory } from './control.ts';
import { type DoctorOptions, doctor, hasErrors, report } from './doctor.ts';
import { isEntryPoint } from './entry.ts';
import { checkRepo, type Host, realHost } from './host.ts';
import { type InitOptions, planInit } from './init.ts';
import { describePlan, type InstallPlan, inputBlockers, planDocument } from './install-plan.ts';
import { applyDeps, finish, runInstall } from './install-run.ts';
import { pause, rotateKey, setDryRun } from './keys.ts';
import { factorySource, resolveRelease } from './release.ts';
import { describeUpgrade, planUpgrade, UpgradeRefused, upgrade } from './upgrade.ts';
import { type Io, readinessView, verifySetupCommand } from './verify-setup.ts';

const USAGE = `usage: node --no-warnings cli/factory.ts <init|doctor [--status]|upgrade <sha|tag> [--plan]|set-dry-run|rotate-key [--now]|pause [--cancel-active]|resume [--reseal]|status [--issue <n>] [--json]|verify-setup [--allow-model-usage] [--no-wait]> --repo <owner/name>
  init flags, for a first .github/factory.json when the repo has none:
    --queue <login,...> --test <command> [--install <command>] [--lint <command>] [--typecheck <command>]
    [--node <version>] [--python <version>]
  init: --sweep '<cron>' (default '*/30 * * * *')
  init --plan [--json]: show what would change, and write nothing (--json prints one JSON document and nothing else)
  init --yes: apply the plan those flags give, without a prompt; exit 2 when a flag it needs is missing or ambiguous.
    Without --plan or --yes, init shows the plan and applies nothing. For a guided install, use install.sh.
  doctor: reads only. --status also asks the control workflow for a verified status report (it dispatches a read-only run: no model, no write) and
    checks signatures, active runs and the in-flight state against the installed release and any open upgrade pull request.
  upgrade <sha|tag>: resolves the release once to a full SHA, shows the plan (compatibility, caller and configuration changes, what verification
    needs, and the order of the drain procedure) and opens one pull request; --plan shows the plan and opens nothing. It never merges, never resumes,
    never changes FACTORY_DRY_RUN and never rewrites the configuration. A step that changes the protocol is refused while anything is active or the
    factory is not paused.
  set-dry-run: the reviewed step of a protocol-changing upgrade: after the merge and \`doctor --status\` while paused, sets FACTORY_DRY_RUN=1 (never 0,
    never the pause); then \`resume\`, then \`verify-setup\`. Activation is a separate step of yours.
  resume --reseal: the way out of \`rotate-key --now\` with issues in flight (the retired control record keeps the factory paused). Writes the first
    record of the new control chain (paused) under the new key when the record is retired, then resumes as usual, and accepts only the one thing plain
    resume refuses because of the rotation: states signed with the replaced key, which the router then blocks \`key-rotated\`. Every other check stands.
  pause: --cancel-active also cancels the factory's queued and running stage runs (verified as its own)
  status: --issue <n> shows one issue, --json prints the verified report
  verify-setup: runs the setup workflow on the default branch (its environment, and a minimal request to each configured model) and says
    the readiness. The model probe uses Claude subscription usage and only a configured queue user can run it: --allow-model-usage
    includes it without a prompt (a script that omits it verifies the environment only); at a terminal it is asked. --no-wait prints
    the run's link and returns. It writes nothing to the repository and never turns live mode on.
  init --ref <sha|tag|branch>: the factory release to pin (default: the release this CLI came in, or this clone's HEAD); resolved once to a full SHA
  all: --factory <owner/repo> (default: the repository this release was published for, or this clone's origin remote)`;

class UsageError extends Error {}

// fileURLToPath, not .pathname: a clone in a directory with a space would otherwise be `%20`.
const here = fileURLToPath(new URL('..', import.meta.url));
const runGit = (args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();


type InitFlags = { sweep: string; queue?: string; node?: string; python?: string; install?: string; test?: string; lint?: string; typecheck?: string; plan: boolean; yes: boolean; json: boolean };

// The exit code for a plan that cannot be applied: 2 when a flag (or answer) the person gives would fix it, 1 otherwise.
const blockedCode = (plan: InstallPlan) => (inputBlockers(plan).length > 0 && inputBlockers(plan).length === plan.blockers.length ? 2 : 1);

// `init` is the wizard's installation without its questions: it plans with the same functions and applies with the same
// ones. --plan reads and writes nothing. Applying needs --yes, and then only the plan the flags fully specify: a flag it
// needs and does not have is exit 2, whatever a default could have been. A pull request still to merge is reported as
// incomplete (exit 0: it is where an install legitimately waits); an error in the final check is exit 1, with no
// instruction to go live.
async function initCommand(h: Host, values: InitFlags & { ref?: string; factory?: string }, out: (line: string) => void, control: ControlEnv): Promise<number> {
  const json = values.plan && values.json;
  try {
    if (values.json && !values.plan) throw new UsageError('--json is for --plan: init --plan --json');
    if (values.plan && values.yes) throw new UsageError('--plan only shows the plan; use --yes without it to apply');
    // The release is resolved once, here: the plan, any replan and the pin all use this commit, whatever a tag means later.
    const source = factorySource(here, values, runGit);
    const release = await resolveRelease(h, source.ref).catch((err: unknown) => {
      if (source.from === 'clone' && err instanceof Error) throw new Error(`${err.message}; this clone's HEAD has to be on ${source.repo}: push it, or pass --ref with a published release`);
      throw err;
    });
    const o: InitOptions = {
      factoryRef: release.sha,
      sweep: values.sweep,
      queue: (values.queue ?? '').split(',').map((s) => s.trim()).filter(Boolean),
      node: values.node ?? null,
      python: values.python ?? null,
      install: values.install ?? null,
      test: values.test ?? null,
      lint: values.lint ?? null,
      typecheck: values.typecheck ?? null,
      control,
    };
    const { plan } = await planInit(h, o, release);
    if (values.plan) {
      if (json) out(JSON.stringify(planDocument(plan)));
      else for (const line of describePlan(plan)) out(line);
      return plan.blockers.length > 0 ? blockedCode(plan) : 0;
    }
    if (!values.yes) {
      for (const line of describePlan(plan)) out(line);
      out('applied nothing: rerun with --yes to apply this plan (or use install.sh for a guided install)');
      return 2;
    }
    if (plan.blockers.length > 0) {
      for (const b of plan.blockers) out(`blocked: ${b.message}`);
      return blockedCode(plan);
    }
    const run = await runInstall(h, plan, {
      // --yes is the approval of the plan these flags give; a plan changed by someone else's edit is the same flags
      // against a newer repository, applied only if it can still be (blockers are not).
      approve: async (p, why) => {
        if (why !== null) out(`replanning: ${why.split('\n')[0]}`);
        return p.blockers.length === 0;
      },
      replan: async () => (await planInit(h, o, release)).plan,
      notify: (text) => out(text),
      deps: applyDeps(o, (text) => out(`waiting: ${text}`)),
    });
    for (const line of run.done) out(`done: ${line}`);
    if (run.status === 'blocked') {
      for (const b of run.plan.blockers) out(`blocked: ${b.message}`);
      return 1;
    }
    if (run.status === 'failed' || run.status === 'exhausted') {
      const result = run.result;
      out(`${run.interrupted ? 'interrupted' : 'failed'}: ${run.status === 'exhausted' ? 'the repository changed after every plan; nothing further was applied' : (result?.error ?? 'unknown error')}`);
      if (run.completed.length > 0) out(`completed: ${run.completed.join(', ')}`);
      if (result && result.pending.length > 0) out(`not done: ${result.pending.join(', ')}`);
      for (const step of result?.nextSteps ?? []) if (step.key === 'install-lock') out(`next: ${step.text}`);
      out('nothing is rolled back; run init --yes again: it plans from what is there and keeps what was done');
      return run.interrupted ? 130 : 1;
    }
    if (run.done.length === 0) out('done: nothing; everything was already in place');
    const outcome = await finish(h, run);
    // How to go live is the readiness's to say, and only after setup is verified: a finished installation is not a verified one.
    for (const step of outcome.steps) if (step.key !== 'go-live') out(`next: ${step.text}`);
    if (outcome.findings) out(report(outcome.findings));
    if (outcome.status === 'incomplete') {
      for (const why of outcome.why) out(`incomplete: ${why}`);
      out('incomplete: the installation is not finished or checked; once the PR is merged, run doctor, then init --yes again');
      return 0;
    }
    if (outcome.status === 'failed') {
      for (const why of outcome.why) out(`failed: ${why}`);
      out('failed: the installation check found errors; it is not ready to use');
      return 1;
    }
    out('complete: the installation is in place and checked');
    for (const line of (await readinessView(h, control, false)).lines) out(line);
    return 0;
  } catch (err) {
    // A usage error is not a failure of the installation; with --json, the error is still one JSON document.
    const code = err instanceof UsageError ? 2 : 1;
    const message = err instanceof Error ? err.message : String(err);
    if (json) out(JSON.stringify({ version: 1, status: 'error', error: message }));
    else if (code === 2) out(message);
    else throw err;
    return code;
  }
}

const parse = (args: string[]) =>
  parseArgs({
    args,
    allowPositionals: true,
    options: {
    repo: { type: 'string' },
    factory: { type: 'string' },
    ref: { type: 'string' },
    queue: { type: 'string' },
    test: { type: 'string' },
    install: { type: 'string' },
    lint: { type: 'string' },
    typecheck: { type: 'string' },
    node: { type: 'string' },
    python: { type: 'string' },
    sweep: { type: 'string', default: '*/30 * * * *' },
    now: { type: 'boolean', default: false },
    'allow-model-usage': { type: 'boolean', default: false },
    'no-wait': { type: 'boolean', default: false },
    'cancel-active': { type: 'boolean', default: false },
    reseal: { type: 'boolean', default: false },
    status: { type: 'boolean', default: false },
    issue: { type: 'string' },
    json: { type: 'boolean', default: false },
    plan: { type: 'boolean', default: false },
    yes: { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
    },
  });

// A person at a terminal can be asked; a script, a pipe or a test cannot, and gets the safe answer.
export const realIo = (): Io => ({
  interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
  confirm: async (question) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
    } finally {
      rl.close();
    }
  },
});
const noIo: Io = { interactive: false, confirm: async () => false };

export async function main(argv: string[], hostFor: (repo: string, factory: string) => Host = realHost, out: (line: string) => void = console.log, control: ControlEnv = realControlEnv(), io: Io = noIo): Promise<number> {
  // `--plan --json` promises one JSON document whatever happens, so a flag that does not parse is one too.
  const jsonPlan = argv.includes('--plan') && argv.includes('--json');
  const jsonError = (error: string) => out(JSON.stringify({ version: 1, status: 'error', error }));
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
  } catch (err) {
    if (!jsonPlan) throw err;
    jsonError(err instanceof Error ? err.message : String(err));
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, arg] = positionals;
  if (jsonPlan && !values.help && !values.repo) {
    jsonError('--repo <owner/name> is required');
    return 2;
  }
  if (values.help || !command || !values.repo) {
    out(USAGE);
    return values.help ? 0 : 2;
  }
  // `init --plan --json` prints one JSON document whatever happens, so its setup is inside the same net as the rest of it.
  let h: Host;
  try {
    const repo = checkRepo(values.repo);
    const factory = values.factory ? checkRepo(values.factory) : factorySource(here, values, runGit).repo;
    h = hostFor(repo, factory);
  } catch (err) {
    if (command !== 'init' || !values.plan || !values.json) throw err;
    out(JSON.stringify({ version: 1, status: 'error', error: err instanceof Error ? err.message : String(err) }));
    return 1;
  }

  switch (command) {
    case 'doctor': {
      let o: DoctorOptions = {};
      if (values.status) {
        try {
          o = { control: { report: (await fetchControlReport(h, control.nonce(), 'status', control)).report } };
        } catch (err) {
          o = { control: { error: err instanceof Error ? err.message.split('\n')[0] ?? 'unknown error' : String(err) } };
        }
      }
      const findings = await doctor(h, o);
      out(report(findings));
      return hasErrors(findings) ? 1 : 0;
    }
    case 'init':
      return initCommand(h, values, out, control);
    case 'upgrade': {
      if (!arg) throw new Error('upgrade needs the release to move to: a full commit SHA or a release tag');
      if (values.plan) {
        const plan = await planUpgrade(h, arg, { env: control });
        for (const line of describeUpgrade(plan)) out(line);
        return plan.blockers.length > 0 ? 1 : 0;
      }
      try {
        const r = await upgrade(h, arg, { env: control });
        for (const line of describeUpgrade(r.plan)) out(line);
        out(r.message);
        return 0;
      } catch (err) {
        if (!(err instanceof UpgradeRefused)) throw err;
        for (const line of describeUpgrade(err.plan)) out(line);
        out('not upgraded: nothing was changed');
        return 1;
      }
    }
    case 'set-dry-run': {
      const o = await setDryRun(h, { env: control });
      for (const line of o.lines) out(line);
      return o.code;
    }
    case 'rotate-key':
      out(await rotateKey(h, values.now));
      return 0;
    case 'pause': {
      const o = await pause(h, { cancelActive: values['cancel-active'] }, control);
      for (const line of o.lines) out(line);
      return o.code;
    }
    case 'resume': {
      const o = await resumeFactory(h, control, { reseal: values.reseal });
      for (const line of o.lines) out(line);
      return o.code;
    }
    case 'status': {
      const issue = values.issue === undefined ? undefined : Number(values.issue);
      if (issue !== undefined && (!Number.isInteger(issue) || issue <= 0)) throw new Error(`--issue needs an issue number, not ${JSON.stringify(values.issue)}`);
      const o = await statusFactory(h, { issue, json: values.json, readiness: (paused) => readinessView(h, control, paused) }, control);
      for (const line of o.lines) out(line);
      return o.code;
    }
    case 'verify-setup':
      return verifySetupCommand(h, { allowModelUsage: values['allow-model-usage'], wait: !values['no-wait'] }, out, control, io);
    default:
      out(USAGE);
      return 2;
  }
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2), realHost, console.log, realControlEnv(), realIo()).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    },
  );
}
