// The repository environment, normalized: the one value every workflow command and runtime is derived from (spec section 5).
// Prepare computes it from the default branch's factory.json and hands it to the jobs as a job output; a job that runs a
// repository command re-validates it (parseEnvironment) and runs the step through a SandboxRunner. A step passes only
// when the process the trusted parent started exited 0: nothing a command writes can say otherwise.
//
// Version 1 of factory.json normalizes to today's behavior without a rewrite: the repository root, the toolchain's runtime
// versions and the commands as written (`legacy: true`). The shape already has the fields version 2 will fill in (a
// working directory, a package manager, setup commands), so a later release can add them without changing consumers.

import { createHash } from 'node:crypto';
import { ConfigError, FAILURE_STEPS } from './config.ts';
import { type Commands, optString, command as parseCommand, type RepoConfig } from './repo-config.ts';
import { isRecord } from './util.ts';

export type Environment = {
  workingDirectory: string;
  runtimes: { node: string | null; python: string | null };
  packageManager: { name: 'npm' | 'pip'; version: string } | null;
  setup: string[];
  commands: Commands;
  dependencyPolicy: 'unchanged';
  legacy: boolean;
};

export type Phase = 'install' | 'checks';
// The names are the workflow steps' own, which router/failure.ts classifies a failed run by.
export type StepName = typeof FAILURE_STEPS.install | typeof FAILURE_STEPS.typecheck | typeof FAILURE_STEPS.lint | typeof FAILURE_STEPS.test;
export type StepResult = { step: string; status: 'passed' | 'failed' | 'skipped'; exitCode: number | null; durationMs: number };
// Runs one command in `cwd`, a directory relative to the workspace, and says how the process exited.
export type SandboxRunner = (input: { step: string; command: string; cwd: string }) => Promise<{ exitCode: number; durationMs: number }>;

type StepSpec = { name: StepName; key: 'install' | 'typecheck' | 'lint' | 'test'; required: boolean };
const INSTALL: StepSpec = { name: FAILURE_STEPS.install, key: 'install', required: false };
const CHECKS: StepSpec[] = [
  { name: FAILURE_STEPS.typecheck, key: 'typecheck', required: false },
  { name: FAILURE_STEPS.lint, key: 'lint', required: false },
  { name: FAILURE_STEPS.test, key: 'test', required: true },
];
export const STEP_NAMES: readonly StepName[] = [INSTALL, ...CHECKS].map((s) => s.name);

// Version 1 as an environment: every field is copied, so changing the result cannot change the config.
export function normalizeEnvironment(config: RepoConfig): Environment {
  return {
    workingDirectory: '.',
    runtimes: { node: config.toolchain.node, python: config.toolchain.python },
    packageManager: null,
    setup: [],
    commands: { ...config.commands },
    dependencyPolicy: 'unchanged',
    legacy: true,
  };
}

// JSON with every object's keys sorted and arrays in their own order, so two equal values are one string.
export function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (isRecord(v)) return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])]));
    return v;
  };
  return JSON.stringify(sort(value));
}

export function environmentDigest(env: Environment): string {
  return createHash('sha256').update(canonicalJson(env)).digest('hex');
}

// What a passing run does not show. A version-1 pip install without hashes resolves whatever is newest, so passing it
// today says nothing about the packages the next run installs. It is a warning on the report, never a failure.
export function environmentWarnings(env: Environment): string[] {
  if (!env.legacy) return [];
  // Every command that installs, each judged on its own: a hashed install does not vouch for another one. `pip`, `pip3`,
  // `pip3.11`, `python -m pip`, a path to one, or one inside `(...)` or a quoted `sh -c '...'` all match.
  const installs = [env.commands.install, ...env.setup].filter((c): c is string => c !== null);
  if (!installs.some((c) => /\bpip[0-9.]*\s+install\b/.test(c) && !/--require-hashes\b/.test(c))) return [];
  return ['The install runs pip without --require-hashes (configuration version 1), so dependency resolution is not reproducible: a passing install does not show that the same packages will be installed again.'];
}

// Runs a phase's steps in order and stops at the first failure: install alone, or typecheck, lint and test. `only` narrows
// a phase to some of its steps, which is how a workflow keeps one named job step per check. An unset optional step is
// skipped without starting anything; a missing test command is a failed step, since it proves nothing. The steps after a
// failure are skipped and never run. A runner that cannot start its process fails the step like a non-zero exit does.
export async function runEnvironment(env: Environment, phase: Phase, runner: SandboxRunner, only?: readonly StepName[]): Promise<StepResult[]> {
  const steps = (phase === 'install' ? [INSTALL] : CHECKS).filter((s) => only === undefined || only.includes(s.name));
  const results: StepResult[] = [];
  let stopped = false;
  for (const s of steps) {
    const cmd = env.commands[s.key];
    if (stopped || (cmd === null && !s.required)) {
      results.push({ step: s.name, status: 'skipped', exitCode: null, durationMs: 0 });
      continue;
    }
    if (cmd === null || cmd === '') {
      results.push({ step: s.name, status: 'failed', exitCode: null, durationMs: 0 });
      stopped = true;
      continue;
    }
    const started = Date.now();
    try {
      const r = await runner({ step: s.name, command: cmd, cwd: env.workingDirectory });
      results.push({ step: s.name, status: r.exitCode === 0 ? 'passed' : 'failed', exitCode: r.exitCode, durationMs: r.durationMs });
      if (r.exitCode !== 0) stopped = true;
    } catch {
      results.push({ step: s.name, status: 'failed', exitCode: null, durationMs: Date.now() - started });
      stopped = true;
    }
  }
  return results;
}

// A repository-relative directory: no absolute path, no `..` or `.` component, nothing a shell or an option parser reads.
const DIR_COMPONENT = /^[A-Za-z0-9_@+.][A-Za-z0-9._@+-]*$/;
export function validWorkingDirectory(dir: string): boolean {
  if (dir === '.') return true;
  return dir.length <= 200 && dir.split('/').every((c) => c !== '.' && c !== '..' && DIR_COMPONENT.test(c));
}

function exactKeys(obj: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(obj)) if (!allowed.includes(key)) throw new ConfigError(`unknown field "${where}${key}"`);
  for (const key of allowed) if (!(key in obj)) throw new ConfigError(`${where}${key} is missing`);
}

// Reads an environment back from the job output it travelled in. The jobs that run repository commands do not trust the
// text: every field is checked as the config's own parse checks it, and an unknown or missing field is an error.
export function parseEnvironment(text: string): Environment {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ConfigError('the environment is not JSON');
  }
  if (!isRecord(raw)) throw new ConfigError('the environment must be a JSON object');
  exactKeys(raw, ['workingDirectory', 'runtimes', 'packageManager', 'setup', 'commands', 'dependencyPolicy', 'legacy'], '');
  if (typeof raw.workingDirectory !== 'string' || !validWorkingDirectory(raw.workingDirectory)) {
    throw new ConfigError('workingDirectory must be "." or a relative directory without ".." or "." components');
  }
  if (!isRecord(raw.runtimes)) throw new ConfigError('runtimes must be an object');
  exactKeys(raw.runtimes, ['node', 'python'], 'runtimes.');
  if (!isRecord(raw.commands)) throw new ConfigError('commands must be an object');
  exactKeys(raw.commands, ['install', 'test', 'lint', 'typecheck', 'testFile'], 'commands.');
  if (raw.dependencyPolicy !== 'unchanged') throw new ConfigError('dependencyPolicy must be "unchanged"');
  if (typeof raw.legacy !== 'boolean') throw new ConfigError('legacy must be true or false');
  if (!Array.isArray(raw.setup)) throw new ConfigError('setup must be a list of commands');
  let packageManager: Environment['packageManager'] = null;
  if (raw.packageManager !== null) {
    const pm = raw.packageManager;
    if (!isRecord(pm)) throw new ConfigError('packageManager must be null or an object');
    exactKeys(pm, ['name', 'version'], 'packageManager.');
    if ((pm.name !== 'npm' && pm.name !== 'pip') || optString(pm.version, 'packageManager.version') === null) throw new ConfigError('packageManager must be npm or pip with a version');
    packageManager = { name: pm.name, version: String(pm.version) };
  }
  const c = raw.commands;
  return {
    workingDirectory: raw.workingDirectory,
    runtimes: { node: optString(raw.runtimes.node, 'runtimes.node'), python: optString(raw.runtimes.python, 'runtimes.python') },
    packageManager,
    setup: raw.setup.map((s, i) => parseCommand(s, `setup[${i}]`, true) ?? ''),
    commands: {
      install: parseCommand(c.install, 'commands.install', false),
      test: parseCommand(c.test, 'commands.test', true) ?? '',
      lint: parseCommand(c.lint, 'commands.lint', false),
      typecheck: parseCommand(c.typecheck, 'commands.typecheck', false),
      testFile: parseCommand(c.testFile, 'commands.testFile', false),
    },
    dependencyPolicy: 'unchanged',
    legacy: raw.legacy,
  };
}
