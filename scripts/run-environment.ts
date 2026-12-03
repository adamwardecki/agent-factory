// Runs ONE step of the normalized environment (install, typecheck, lint or test) through the sandbox, for a job that checks
// out the PR head. The factory's own code, running outside the sandbox, decides the step's result from the exit status of
// the process it started; the repository's command can write whatever it likes in the workspace, and none of it is read.
//   node --no-warnings run-environment.ts <install|typecheck|lint|test>
// Env: ENVIRONMENT (the normalized environment, JSON, from prepare's job output), ENVIRONMENT_DIGEST (required, and refused
//   unless it is the environment's digest), GITHUB_WORKSPACE, and optionally FACTORY_SANDBOX (the sandbox script; by default
//   the sandboxed.sh next to this file).
// The command is the environment's, never the command line's: argv names a step from a fixed list, so a workflow input can
// never become a command. The sandbox is started with an argument array, with no shell in between.
// Exit status: the command's own on a failed step; 0 for a passed or skipped one; 2 when the step or environment was refused
// before anything ran.

import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { constants } from 'node:os';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, FAILURE_STEPS } from '../router/config.ts';
import { environmentDigest, environmentWarnings, parseEnvironment, runEnvironment, type SandboxRunner, type StepName } from '../router/environment.ts';
import { errorText } from '../router/util.ts';

const STEPS: Readonly<Record<string, StepName>> = { install: FAILURE_STEPS.install, typecheck: FAILURE_STEPS.typecheck, lint: FAILURE_STEPS.lint, test: FAILURE_STEPS.test };

class Refused extends Error {}

// The directory the step runs in, as a real path inside the workspace: a link that leaves it is an escape.
function insideWorkspace(workspace: string, dir: string): void {
  let root: string;
  let real: string;
  try {
    root = realpathSync(workspace);
    real = realpathSync(join(workspace, dir));
  } catch {
    throw new Refused(`the working directory ${dir} does not exist in the workspace`);
  }
  if (real !== root && !real.startsWith(root.endsWith(sep) ? root : root + sep)) throw new Refused(`the working directory ${dir} leaves the workspace`);
}

// A runner that starts the sandbox script with the command and its directory as two arguments and waits for it to exit.
function sandboxRunner(sandbox: string, childEnv: NodeJS.ProcessEnv): SandboxRunner {
  return ({ command, cwd }) =>
    new Promise((resolve, reject) => {
      const started = Date.now();
      const child = spawn(sandbox, [command, cwd], { stdio: 'inherit', env: childEnv });
      child.on('error', reject);
      child.on('close', (code, signal) => {
        const signalled = signal ? 128 + (constants.signals[signal] ?? 1) : 1;
        resolve({ exitCode: code ?? signalled, durationMs: Date.now() - started });
      });
    });
}

async function main(): Promise<number> {
  const [stepArg, ...rest] = process.argv.slice(2);
  const step = stepArg !== undefined && Object.hasOwn(STEPS, stepArg) ? STEPS[stepArg] : undefined;
  if (step === undefined || rest.length > 0) throw new Refused('usage: run-environment.ts <install|typecheck|lint|test>');
  const { ENVIRONMENT: text, ENVIRONMENT_DIGEST: digest, GITHUB_WORKSPACE: workspace, FACTORY_SANDBOX: sandbox } = process.env;
  if (!text) throw new Refused('ENVIRONMENT is not set');
  if (!workspace || !isAbsolute(workspace)) throw new Refused('GITHUB_WORKSPACE must be an absolute path');
  const env = parseEnvironment(text);
  // Mandatory: prepare's digest is what ties these commands to the default branch's configuration. A workflow that forgot to pass
  // it (or passed an empty output) must fail closed, not run whatever environment it was handed.
  if (!digest) throw new Refused('ENVIRONMENT_DIGEST is not set');
  if (digest !== environmentDigest(env)) throw new Refused('the environment does not match its digest');
  insideWorkspace(workspace, env.workingDirectory);
  // What a pass does not show (an unpinned legacy pip install), said by the install step. Never a reason to fail.
  if (step === FAILURE_STEPS.install) for (const warning of environmentWarnings(env)) console.log(`::warning::${warning}`);

  // The sandbox clears its command's environment itself; what is not the command's business is not passed on either.
  const { ENVIRONMENT: _env, ENVIRONMENT_DIGEST: _digest, FACTORY_SANDBOX: _sandbox, ...childEnv } = process.env;
  const runner = sandboxRunner(sandbox || join(dirname(fileURLToPath(import.meta.url)), 'sandboxed.sh'), childEnv);
  const [result] = await runEnvironment(env, step === FAILURE_STEPS.install ? 'install' : 'checks', runner, [step]);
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
