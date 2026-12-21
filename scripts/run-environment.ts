// Runs ONE step of the normalized environment (install, typecheck, lint or test) through the sandbox, for a job that checks
// out the PR head. The factory's own code, running outside the sandbox, decides the step's result from the exit status of
// the process it started; the repository's command can write whatever it likes in the workspace, and none of it is read.
//   node --no-warnings run-environment.ts <install|typecheck|lint|test|agent-install>
// Env: ENVIRONMENT (the normalized environment, JSON, from prepare's job output), ENVIRONMENT_DIGEST (required, and refused
//   unless it is the environment's digest), GITHUB_WORKSPACE, RUNNER_TEMP, BASELINE_SHA (the default branch's commit that prepare
//   resolved; required when a version-2 environment has setup scripts) and optionally FACTORY_SANDBOX (the sandbox script; by
//   default the sandboxed.sh next to this file).
// The command is the environment's, never the command line's: argv names a step from a fixed list, so a workflow input can
// never become a command. The sandbox is started with an argument array, with no shell in between.
// The install step is where a version-2 environment is put in place, before the first command of the job: it copies the setup
// scripts out of BASELINE_SHA into the protected $RUNNER_TEMP/factory-setup (materializeSetup, read from git before any repository
// code has run, so the branch cannot have changed what is read), provisions the pinned package manager, and then runs the setup
// scripts from that copy and the install command in the configured directory. The sandbox mounts the copy read-only, so nothing
// the branch writes can replace a script. Every other step only verifies that the package manager is the pinned one.
// agent-install is the install step for the agent stages (build and fix), which install on the default branch's own checkout
// before the switch to the PR head, outside the sandbox, as they always have; it differs in nothing else.
// Exit status: the command's own on a failed step; 0 for a passed or skipped one; 2 when the step or environment was refused
// before anything ran.

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { constants } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, FAILURE_STEPS } from '../router/config.ts';
import { gitIn } from '../router/contract.ts';
import { type Environment, environmentDigest, environmentWarnings, materializeSetup, parseEnvironment, runEnvironment, type SandboxRunner, SETUP_DIRECTORY, type StepName, validateWorkingDirectory } from '../router/environment.ts';
import { hostExec, provisionPackageManager, verifyPackageManager } from '../router/provision.ts';
import { errorText } from '../router/util.ts';

const STEPS: Readonly<Record<string, StepName>> = { install: FAILURE_STEPS.install, typecheck: FAILURE_STEPS.typecheck, lint: FAILURE_STEPS.lint, test: FAILURE_STEPS.test };

class Refused extends Error {}

// The directory the step runs in, as a real path inside the workspace with no link in any component. Checked before the step
// starts and, through runEnvironment's hook, again immediately before every command in it: an install that replaces the
// directory with a link has not changed where the test runs.
function checkDirectory(workspace: string, dir: string): void {
  try {
    validateWorkingDirectory(workspace, dir);
  } catch (err) {
    throw new Refused(err instanceof ConfigError ? err.message : `the working directory ${dir} cannot be used`);
  }
}

// Puts a version-2 environment in place for the install step, before its first command, and returns whether the protected copy of
// the setup scripts exists. The scripts are copied out of the baseline commit here, by the trusted parent, from the checkout's git
// objects: this is the first thing the job does with the repository, so no repository process has had the chance to change them.
// A copy that cannot be made (no baseline given, a script the baseline lacks or has changed into a link, a directory that already
// holds files) refuses the step, and a script is never run from anywhere else.
function materialize(env: Environment, workspace: string, temp: string | undefined, baseline: string | undefined): boolean {
  if (env.legacy || env.setup.length === 0) return false;
  if (!temp || !isAbsolute(temp)) throw new Refused('RUNNER_TEMP must be an absolute path to run setup scripts');
  if (!baseline) throw new Refused('BASELINE_SHA is not set: the setup scripts are copied from the default branch commit, and never run from anywhere else');
  const reader = gitIn(workspace);
  // Replacement refs are a repository's own, and a copy must be the commit's blobs.
  materializeSetup((args) => reader(['--no-replace-objects', ...args]), baseline, env.setup, join(temp, SETUP_DIRECTORY), workspace);
  return true;
}

// The pinned package manager: provisioned by the install step (an exact version, from a scratch directory of the runner's temp
// directory that is removed afterwards, with no cache), and verified by every step, so that a pass shows the pinned version and
// not whatever the runner image ships. Nothing to do without a pinned manager.
function packageManager(env: Environment, temp: string | undefined, provision: boolean): void {
  const pm = env.packageManager;
  if (pm === null) return;
  if (!temp || !isAbsolute(temp)) throw new Refused('RUNNER_TEMP must be an absolute path to provision a package manager');
  mkdirSync(temp, { recursive: true });
  const scratch = mkdtempSync(join(temp, 'factory-provision-'));
  try {
    const where = { scratch, path: process.env.PATH ?? '', parent: process.env };
    if (provision) console.log(`::notice::${pm.name} ${pm.version} ${provisionPackageManager(pm, hostExec, where) ? 'was provisioned' : 'is already provisioned'}`);
    else verifyPackageManager(pm, hostExec, where);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// A runner that starts the sandbox script with the command and its directory as two arguments and waits for it to exit.
function sandboxRunner(sandbox: string, childEnv: NodeJS.ProcessEnv): SandboxRunner {
  return ({ command, cwd, script }) =>
    new Promise((resolve, reject) => {
      const started = Date.now();
      // A setup script is named by its path in the protected copy, which the sandbox mounts itself; it is never a command.
      const child = spawn(sandbox, script === undefined ? [command, cwd] : ['--setup', script, cwd], { stdio: 'inherit', env: childEnv });
      child.on('error', reject);
      child.on('close', (code, signal) => {
        const signalled = signal ? 128 + (constants.signals[signal] ?? 1) : 1;
        resolve({ exitCode: code ?? signalled, durationMs: Date.now() - started });
      });
    });
}

// The agent stages' runner: bash on the default branch's checkout, as the agent job's install always was, with the job's own
// environment minus the step's variables. A setup script is started from the protected copy, never from the workspace.
function directRunner(workspace: string, temp: string, childEnv: NodeJS.ProcessEnv): SandboxRunner {
  return ({ command, cwd, script }) =>
    new Promise((resolve, reject) => {
      const started = Date.now();
      const argv = script === undefined ? ['-c', command] : ['--noprofile', '--norc', join(temp, SETUP_DIRECTORY, script)];
      const child = spawn('bash', argv, { cwd: validateWorkingDirectory(workspace, cwd), stdio: 'inherit', env: childEnv });
      child.on('error', reject);
      child.on('close', (code, signal) => resolve({ exitCode: code ?? (signal ? 128 + (constants.signals[signal] ?? 1) : 1), durationMs: Date.now() - started }));
    });
}

async function main(): Promise<number> {
  const [stepArg, ...rest] = process.argv.slice(2);
  const agent = stepArg === 'agent-install';
  const step = agent ? FAILURE_STEPS.install : stepArg !== undefined && Object.hasOwn(STEPS, stepArg) ? STEPS[stepArg] : undefined;
  if (step === undefined || rest.length > 0) throw new Refused('usage: run-environment.ts <install|typecheck|lint|test|agent-install>');
  const { ENVIRONMENT: text, ENVIRONMENT_DIGEST: digest, GITHUB_WORKSPACE: workspace, FACTORY_SANDBOX: sandbox, RUNNER_TEMP: temp, BASELINE_SHA: baseline } = process.env;
  if (!text) throw new Refused('ENVIRONMENT is not set');
  if (!workspace || !isAbsolute(workspace)) throw new Refused('GITHUB_WORKSPACE must be an absolute path');
  const env = parseEnvironment(text);
  // Mandatory: prepare's digest is what ties these commands to the default branch's configuration. A workflow that forgot to pass
  // it (or passed an empty output) must fail closed, not run whatever environment it was handed.
  if (!digest) throw new Refused('ENVIRONMENT_DIGEST is not set');
  if (digest !== environmentDigest(env)) throw new Refused('the environment does not match its digest');
  checkDirectory(workspace, env.workingDirectory);
  const installing = step === FAILURE_STEPS.install;
  // First, before any repository process: the copy of the setup scripts, then the package manager.
  const setupAvailable = installing && materialize(env, workspace, temp, baseline);
  packageManager(env, temp, installing);
  // What a pass does not show (an unpinned legacy pip install), said by the install step. Never a reason to fail.
  if (installing) for (const warning of environmentWarnings(env)) console.log(`::warning::${warning}`);

  // The sandbox clears its command's environment itself; what is not the command's business is not passed on either.
  const { ENVIRONMENT: _env, ENVIRONMENT_DIGEST: _digest, FACTORY_SANDBOX: _sandbox, BASELINE_SHA: _baseline, ...childEnv } = process.env;
  // The platform's own sandbox script, next to this file: bubblewrap on Linux, a user of its own and Seatbelt on macOS.
  const platformSandbox = join(dirname(fileURLToPath(import.meta.url)), process.platform === 'darwin' ? 'sandboxed-macos.sh' : 'sandboxed.sh');
  const runner = agent ? directRunner(workspace, temp ?? '', childEnv) : sandboxRunner(sandbox || platformSandbox, childEnv);
  const beforeCommand = (cwd: string): void => {
    try {
      checkDirectory(workspace, cwd);
    } catch (err) {
      console.error(`::error::${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  };
  const [result] = await runEnvironment(env, installing ? 'install' : 'checks', runner, [step], { setupAvailable, beforeCommand });
  if (result === undefined) throw new Error(`the ${step} step produced no result`);
  if (result.status === 'skipped') console.log(`::notice::${step}: no command is configured for it, so it was skipped`);
  if (result.status === 'failed') console.error(`::error::${step} failed${result.exitCode === null ? '' : ` with exit status ${result.exitCode}`}`);
  return result.status === 'failed' ? result.exitCode || 1 : 0;
}

// No entry-point guard: this file is only ever run, and a guard that compared paths could skip main() and exit 0, which
// would pass a step without running its command.
main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err instanceof Refused || err instanceof ConfigError ? `::error::${err.message}` : errorText(err));
    process.exit(2);
  },
);
