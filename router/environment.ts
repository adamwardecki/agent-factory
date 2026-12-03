// The repository environment, normalized: the one value every workflow command and runtime is derived from (spec section 5).
// Prepare computes it from the default branch's factory.json and hands it to the jobs as a job output; a job that runs a
// repository command re-validates it (parseEnvironment) and runs the step through a SandboxRunner. A step passes only
// when the process the trusted parent started exited 0: nothing a command writes can say otherwise.
//
// Version 1 of factory.json normalizes to today's behavior without a rewrite: the repository root, the toolchain's runtime
// versions and the commands as written (`legacy: true`). The shape already has the fields version 2 will fill in (a
// working directory, a package manager, setup commands), so a later release can add them without changing consumers.

import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, realpathSync, type Stats, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { ConfigError, FAILURE_STEPS } from './config.ts';
import type { Git } from './contract.ts';
import { type Commands, optString, command as parseCommand, parsePackageManager, parseSetupList, type RepoConfig, validSetupPath, validWorkingDirectory } from './repo-config.ts';
import { isRecord } from './util.ts';

export { validWorkingDirectory };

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
// Runs one command in `cwd`, a directory relative to the workspace, and says how the process exited. A setup script is not a
// command string: `script` names it by its path relative to the protected copy of the setup files (and `command` repeats the
// path for the log), and the runner starts it from that copy, never from the workspace.
export type SandboxRunner = (input: { step: string; command: string; cwd: string; script?: string }) => Promise<{ exitCode: number; durationMs: number }>;
// What a phase's runner needs to know that the environment alone does not say.
export type RunOptions = {
  // The protected copy of the setup scripts exists (materializeSetup put it there). Without it, setup cannot run, and an
  // install that has setup scripts fails rather than skipping them.
  setupAvailable?: boolean;
  // Called immediately before every command (and setup script) with its directory, so that a directory a command swapped for a
  // link since the last one is caught by the next. Throwing fails that step; nothing more of the phase runs.
  beforeCommand?: (cwd: string) => void;
};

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
  // Version 2: the environment as the repository wrote it. This is the one place a config becomes an environment, so that
  // setup verification's binding (setup-verification.ts deriveSetup), prepare and the CLI all see the same value.
  if (config.environment !== null) {
    const e = config.environment;
    return {
      workingDirectory: e.workingDirectory,
      runtimes: { ...e.runtimes },
      packageManager: e.packageManager === null ? null : { ...e.packageManager },
      setup: [...e.setup],
      commands: { ...e.commands },
      dependencyPolicy: e.dependencyPolicy,
      legacy: false,
    };
  }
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
  // Version 2 promises a frozen install, which the dependency policy (router/dependencies.ts) enforces before every build, fix and
  // verify run. A passing setup verification of one that is not frozen would claim a readiness every stage then rejects, so it says so.
  if (!env.legacy) return frozenInstallProblems(env).map((why) => `Configuration version 2 needs a frozen install, and every build, fix and verify run is rejected until the install is one: ${why}.`);
  // Every command that installs, each judged on its own: a hashed install does not vouch for another one. `pip`, `pip3`,
  // `pip3.11`, `python -m pip`, a path to one, or one inside `(...)` or a quoted `sh -c '...'` all match.
  const installs = [env.commands.install, ...env.setup].filter((c): c is string => c !== null);
  if (!installs.some((c) => /\bpip[0-9.]*\s+install\b/.test(c) && !/--require-hashes\b/.test(c))) return [];
  return ['The install runs pip without --require-hashes (configuration version 1), so dependency resolution is not reproducible: a passing install does not show that the same packages will be installed again.'];
}

// What a version-2 install command must be for the dependency policy (spec section 5): npm installs from the lockfile (`npm ci`)
// and pip installs hashed requirements files (`--require-hashes`, nothing named on the command line). The command is read as
// text and never run; one that cannot be read with confidence is a problem too, since a pass would claim a frozen install the
// factory has not seen. Version 1 keeps every command it had (an empty list), and so does an environment with no install command.
// Setup scripts are not read: only the files listed in `setup` are pinned, and what they run is theirs (see docs/validation).
const OTHER_MANAGERS = /(?:^|[\s;&|(`'"=/])(?:yarn|pnpm|bun|bunx|poetry|pipenv|pdm|conda|mamba|uv|pipx|pip-sync|pip-compile)(?=$|[\s;&|)`'"])/;
// The characters of a command that can be read with confidence: words, paths, assignments and the chaining operators.
const READABLE = /^[A-Za-z0-9_\s./@=:,+-]*$/;
const NPM_FROZEN = new Set(['ci', 'clean-install', 'ic', 'install-clean', 'isntall-clean', 'cit', 'install-ci-test']);
const NPM_HARMLESS = new Set(['rebuild', 'rb', 'run', 'run-script', 'rum', 'urn', 'test', 'tst', 't', 'start', 'stop', 'restart', 'exec', 'x', 'ls', 'list', 'll', 'la', 'view', 'version', 'pack']);
const NPM_VALUE_FLAGS = new Set(['--prefix', '-C', '--workspace', '-w', '--loglevel', '--omit', '--include', '--cache']);
const NPM_REFUSED_FLAGS = /^--(?:registry|userconfig|globalconfig|package-lock=false|no-package-lock|force|legacy-bundling|lockfile-version|save|save-dev|no-save)\b/;
const PIP_FLAGS = new Set(['--require-hashes', '--no-deps', '--no-cache-dir', '-q', '--quiet', '-v', '--verbose', '--disable-pip-version-check', '--prefer-binary', '--no-input']);
const PIP_VALUE_FLAGS = new Set(['-r', '--requirement', '-c', '--constraint', '--only-binary', '--no-binary', '--progress-bar']);
const PIP_READ_ONLY = new Set(['list', 'freeze', 'check', 'show']);

function npmProblem(args: readonly string[]): string | null {
  let sub: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (NPM_REFUSED_FLAGS.test(a)) return `the npm flag ${a} changes where packages come from or what is locked`;
    if (a.startsWith('-')) {
      if (NPM_VALUE_FLAGS.has(a)) i++;
    } else sub ??= a;
  }
  if (sub === null || NPM_FROZEN.has(sub) || NPM_HARMLESS.has(sub)) return null;
  return `npm ${sub} can change what is installed: use \`npm ci\``;
}

function pipProblem(args: readonly string[]): string | null {
  const at = args.findIndex((a) => !a.startsWith('-'));
  const sub = args[at];
  if (sub === undefined || PIP_READ_ONLY.has(sub)) return null;
  if (sub !== 'install') return `pip ${sub} is not a hashed install of requirements files`;
  let hashes = false;
  let files = 0;
  const rest = args.slice(at + 1);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] ?? '';
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    const flag = eq < 0 ? a : a.slice(0, eq);
    if (flag === '--require-hashes') hashes = true;
    else if (/^-[rc]./.test(a)) files += a.startsWith('-r') ? 1 : 0; // attached value: -rfile
    else if (PIP_VALUE_FLAGS.has(flag)) {
      if (flag === '-r' || flag === '--requirement') files++;
      if (eq < 0) i++;
    } else if (!PIP_FLAGS.has(flag)) {
      return a.startsWith('-') ? `the pip option ${a} is not supported with hashed requirements` : `pip installs ${JSON.stringify(a.slice(0, 40))} directly: only hashed requirements files are supported`;
    }
  }
  if (!hashes) return 'pip install without --require-hashes does not install what the requirements files pin';
  if (files === 0) return 'pip install --require-hashes names no requirements file (-r)';
  return null;
}

// The requirements and constraints files a pip install in the command names (-r, -c, their long forms and the attached form), read
// loosely: it finds them in a quoted `bash -c '...'` too. For version 1 it only widens what the dependency policy compares.
export function pipRequirementFiles(command: string): string[] {
  const files = new Set<string>();
  for (const install of command.matchAll(/\bpip[0-9.]*\s+(?:-\S+\s+)*install\b([^;&|\n'"`]*)/g)) {
    const tokens = (install[1] ?? '').trim().split(/\s+/);
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i] ?? '';
      const value = /^(?:--requirement|--constraint)=(.+)$/.exec(t)?.[1] ?? /^-[rc](.+)$/.exec(t)?.[1] ?? (/^(?:-r|-c|--requirement|--constraint)$/.test(t) ? tokens[++i] : undefined);
      if (value) files.add(value);
    }
  }
  return [...files];
}

export function frozenInstallProblems(env: Environment): string[] {
  const command = env.commands.install;
  if (env.legacy || command === null || command.trim() === '') return [];
  const problems: string[] = [];
  if (OTHER_MANAGERS.test(command)) problems.push('the install command uses a package manager other than npm and pip, which configuration version 2 does not support');
  const mentions = /\b(?:npm|pip[0-9.]*)\b/.test(command);
  if (mentions && !READABLE.test(command.replace(/&&|\|\||[;&|]/g, ' '))) {
    problems.push('the install command is too complex to verify as a frozen install (quotes, substitutions and subshells are not read): write plain `npm ci` or `pip install --require-hashes -r <file>` steps');
    return problems;
  }
  for (const segment of command.split(/&&|\|\||;|\||&|\n/)) {
    const tokens = segment.trim().split(/\s+/).filter((t) => t !== '');
    while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0] ?? '')) {
      // The settings of npm and pip are the same flags in another spelling (a registry, a lockfile switch, a hash requirement).
      if (/^(?:npm_config_|pip_)/i.test(tokens[0] ?? '')) problems.push(`the install command sets ${(tokens[0] ?? '').split('=')[0]}, a package-manager setting that is not a frozen install`);
      tokens.shift();
    }
    const [head = '', ...rest] = tokens;
    const name = head.split('/').pop() ?? '';
    let why: string | null | undefined;
    if (name === 'npm') why = npmProblem(rest);
    else if (/^pip[0-9.]*$/.test(name)) why = pipProblem(rest);
    else if (/^python[0-9.]*$/.test(name) && rest[0] === '-m' && rest[1] === 'pip') why = pipProblem(rest.slice(2));
    else if (/\b(?:npm|pip[0-9.]*)\b/.test(segment)) why = `${JSON.stringify(segment.trim().slice(0, 60))} runs npm or pip in a way that is not read as a frozen install`;
    if (why) problems.push(why);
  }
  return problems;
}

// Runs a phase's steps in order and stops at the first failure: install alone, or typecheck, lint and test. `only` narrows
// a phase to some of its steps, which is how a workflow keeps one named job step per check. An unset optional step is
// skipped without starting anything; a missing test command is a failed step, since it proves nothing. The steps after a
// failure are skipped and never run. A runner that cannot start its process fails the step like a non-zero exit does.
// A version-2 environment's setup scripts run first, in order, as part of the install step: a failing script is a failed
// install (the name the router classifies), and with no install command the scripts are the install.
export async function runEnvironment(env: Environment, phase: Phase, runner: SandboxRunner, only?: readonly StepName[], options: RunOptions = {}): Promise<StepResult[]> {
  const steps = (phase === 'install' ? [INSTALL] : CHECKS).filter((s) => only === undefined || only.includes(s.name));
  const results: StepResult[] = [];
  let stopped = false;
  for (const s of steps) {
    const cmd = env.commands[s.key];
    // Setup commands of a version-1 environment are not run by this release; only version 2's script files are.
    const scripts = s.key === 'install' && !env.legacy ? env.setup : [];
    if (stopped || (cmd === null && scripts.length === 0 && !s.required)) {
      results.push({ step: s.name, status: 'skipped', exitCode: null, durationMs: 0 });
      continue;
    }
    if ((cmd === null || cmd === '') && scripts.length === 0) {
      results.push({ step: s.name, status: 'failed', exitCode: null, durationMs: 0 });
      stopped = true;
      continue;
    }
    if (scripts.length > 0 && !options.setupAvailable) {
      results.push({ step: s.name, status: 'failed', exitCode: null, durationMs: 0 });
      stopped = true;
      continue;
    }
    const invocations: { command: string; script?: string }[] = scripts.map((path) => ({ command: path, script: path }));
    if (cmd !== null && cmd !== '') invocations.push({ command: cmd });
    const started = Date.now();
    let durationMs = 0;
    let exitCode = 0;
    try {
      for (const inv of invocations) {
        options.beforeCommand?.(env.workingDirectory);
        const r = await runner({ step: s.name, command: inv.command, cwd: env.workingDirectory, ...(inv.script === undefined ? {} : { script: inv.script }) });
        durationMs += r.durationMs;
        exitCode = r.exitCode;
        if (exitCode !== 0) break;
      }
      results.push({ step: s.name, status: exitCode === 0 ? 'passed' : 'failed', exitCode, durationMs });
      if (exitCode !== 0) stopped = true;
    } catch {
      results.push({ step: s.name, status: 'failed', exitCode: null, durationMs: Date.now() - started });
      stopped = true;
    }
  }
  return results;
}

// What this release cannot yet do for the agent stages (build and fix), which install on the default branch before the switch
// to the gated head, outside the shared runner: they run the install command at the repository root, run no setup scripts and
// provision no package manager. Rather than start the agent on a half-applied environment, prepare refuses. Verification and
// setup verification run the whole environment through the shared runner, which refuses by itself what it cannot do. Empty for
// a version-1 environment, whose behavior is unchanged. Task 4.3 wires the rest and removes this.
export function agentBlockers(env: Environment): string[] {
  if (env.legacy) return [];
  const what = [
    ...(env.workingDirectory === '.' ? [] : ['a working directory other than the repository root']),
    ...(env.setup.length > 0 ? ['setup scripts'] : []),
    ...(env.packageManager === null ? [] : ['a pinned package manager']),
  ];
  if (what.length === 0) return [];
  return [`the agent stages of this factory release cannot yet prepare configuration version 2 with ${what.join(' and ')} (environment): remove them or wait for a release that supports them`];
}

// The name of the protected copy of the setup scripts, a directory of the runner's temp directory. The sandbox script mounts
// it read-only at this same path, and nothing else of the temp directory is visible inside the sandbox.
export const SETUP_DIRECTORY = 'factory-setup';

// The directory a command will run in, as a real path below `root`, or an error. Every component below the root must exist, be
// a directory and not be a symbolic link: a link that stays inside the workspace is refused as well as one that leaves it, since
// whatever a command does to a link between two commands (install and test are separate calls) is not something to resolve.
// The root itself may be reached through a link (a temp directory on macOS is). Called immediately before each command, and
// again by sandboxed.sh itself, because the checked-out code between two commands is not the code that was there at the first.
export function validateWorkingDirectory(root: string, relative: string): string {
  if (!validWorkingDirectory(relative)) throw new ConfigError(`the working directory ${JSON.stringify(relative)} must be "." or a relative directory of plain components, without "..", "." or a link`);
  let at: string;
  try {
    at = realpathSync(root);
  } catch {
    throw new ConfigError(`the workspace ${root} does not exist`);
  }
  if (relative === '.') return at;
  for (const part of relative.split('/')) {
    at = join(at, part);
    let stat: Stats;
    try {
      stat = lstatSync(at);
    } catch {
      throw new ConfigError(`the working directory ${relative} does not exist in the workspace`);
    }
    if (stat.isSymbolicLink()) throw new ConfigError(`the working directory ${relative} passes through a symbolic link (${part})`);
    if (!stat.isDirectory()) throw new ConfigError(`the working directory ${relative} is not a directory (${part})`);
  }
  return at;
}

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// The bytes of one baseline script, exactly. `git` is the repository's reader, which trims its output (the Git type is for
// ids and names), so the content comes back without its edge whitespace; what was trimmed is put back and the result is proved
// against the blob's own id, so a copy is either identical or refused.
function exactBlob(git: Git, oid: string, path: string): Buffer {
  const size = Number(git(['cat-file', '-s', oid]));
  const text = Buffer.from(git(['cat-file', 'blob', oid]), 'utf8');
  const missing = size - text.length;
  const suffixes = missing === 0 ? [''] : [...(missing > 0 && missing <= 64 ? ['\n'.repeat(missing)] : []), ...(missing > 0 && missing <= 64 && missing % 2 === 0 ? ['\r\n'.repeat(missing / 2)] : [])];
  for (const suffix of suffixes) {
    const candidate = Buffer.concat([text, Buffer.from(suffix)]);
    if (createHash(oid.length === 64 ? 'sha256' : 'sha1').update(`blob ${size}\0`).update(candidate).digest('hex') === oid) return candidate;
  }
  throw new ConfigError(`${path} could not be copied exactly from the baseline (a script that starts with whitespace, ends with whitespace other than line ends, or is not UTF-8 text, is not supported)`);
}

// Copies the setup scripts out of the baseline commit, as they are there and not as the branch has them, into `outDir`: a new or
// empty directory, made read-only afterwards. Each must be a plain executable file (mode 100755) in the commit's tree: a symbolic
// link, a submodule, a directory, a file that is not executable or a path that is only reached through a link (the tree does not
// follow one, so it is simply absent) is refused. Nothing is written unless every script is acceptable, and the relative paths
// are kept so that two scripts of the same name cannot collide. Returns the paths written, in order.
//
// The copy is not protected by being read-only alone: outDir must be outside anything the branch's code can write, and the sandbox
// mounts it read-only (scripts/sandboxed.sh --setup), so that a script the head modifies never replaces this one. The scripts
// run in the secret-free sandbox with the same view of the repository as any command, which includes the gated code: they are
// environment preparation, not privileged hooks.
export function materializeSetup(git: Git, baseSha: string, paths: readonly string[], outDir: string): string[] {
  if (!COMMIT.test(baseSha)) throw new ConfigError(`the baseline must be a full commit id, not ${JSON.stringify(baseSha)}`);
  if (!isAbsolute(outDir)) throw new ConfigError('the setup directory must be an absolute path');
  try {
    git(['cat-file', '-e', `${baseSha}^{commit}`]);
  } catch {
    throw new ConfigError(`the baseline commit ${baseSha.slice(0, 12)} cannot be read`);
  }
  const blobs: { path: string; bytes: Buffer }[] = [];
  for (const path of paths) {
    if (!validSetupPath(path)) throw new ConfigError(`${JSON.stringify(path)} is not a relative path to a script file`);
    if (blobs.some((b) => b.path === path)) throw new ConfigError(`${path} is listed more than once`);
    // The parent directory's tree, named as a revision (`<commit>:<dir>`), not as a pathspec: a pathspec can be reinterpreted by
    // git's own settings (GIT_GLOB_PATHSPECS), a revision path cannot. A directory that is a link in the tree is not a tree, and
    // is simply missing.
    const slash = path.lastIndexOf('/');
    let listing = '';
    try {
      listing = git(['ls-tree', '-z', '--full-tree', slash < 0 ? baseSha : `${baseSha}:${path.slice(0, slash)}`]);
    } catch {
      listing = '';
    }
    const name = path.slice(slash + 1);
    const entry = listing.split('\0').find((e) => e.endsWith(`\t${name}`));
    const found = /^([0-7]{6}) (\w+) ([0-9a-f]{40,64})\t/.exec(entry ?? '');
    if (!found) throw new ConfigError(`${path} is not in the baseline commit ${baseSha.slice(0, 12)} (a path through a symbolic link is not either)`);
    const [, mode, type, oid] = found;
    if (mode === '120000') throw new ConfigError(`${path} is a symbolic link in the baseline, not a script file`);
    if (mode === '160000' || type === 'commit') throw new ConfigError(`${path} is a submodule in the baseline, not a script file`);
    if (type !== 'blob') throw new ConfigError(`${path} is not a file in the baseline`);
    if (mode !== '100755') throw new ConfigError(`${path} is not executable in the baseline (mode ${mode}): commit it with the executable bit (git update-index --chmod=+x)`);
    blobs.push({ path, bytes: exactBlob(git, oid ?? '', path) });
  }
  if (blobs.length === 0) return [];

  let existing: Stats | undefined;
  try {
    existing = lstatSync(outDir);
  } catch {
    existing = undefined;
  }
  if (existing?.isSymbolicLink()) throw new ConfigError(`the setup directory ${outDir} is a symbolic link`);
  if (existing !== undefined && !existing.isDirectory()) throw new ConfigError(`the setup directory ${outDir} is not a directory`);
  if (existing !== undefined && readdirSync(outDir).length > 0) throw new ConfigError(`the setup directory ${outDir} is not empty`);
  mkdirSync(outDir, { recursive: true, mode: 0o700 });

  const directories = new Set<string>([outDir]);
  const written: string[] = [];
  for (const { path, bytes } of blobs) {
    const dest = join(outDir, path);
    for (let d = dirname(dest); d !== outDir; d = dirname(d)) directories.add(d);
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    // 'wx': never through something already there.
    writeFileSync(dest, bytes, { flag: 'wx', mode: 0o755 });
    chmodSync(dest, 0o555);
    written.push(dest);
  }
  // Deepest first, so that a directory is locked after what is inside it.
  for (const d of [...directories].sort((x, y) => y.length - x.length)) chmodSync(d, 0o555);
  return written;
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
  if (!Array.isArray(raw.setup)) throw new ConfigError('setup must be a list');
  const runtimes = { node: optString(raw.runtimes.node, 'runtimes.node'), python: optString(raw.runtimes.python, 'runtimes.python') };
  // The same check the config's own parse applies, so that a value that could not have come from a valid config is refused.
  if (raw.packageManager !== null && isRecord(raw.packageManager)) exactKeys(raw.packageManager, ['name', 'version'], 'packageManager.');
  const packageManager = parsePackageManager(raw.packageManager, runtimes, 'packageManager');
  const c = raw.commands;
  return {
    workingDirectory: raw.workingDirectory,
    runtimes,
    packageManager,
    // Version 1's setup is commands (always empty as normalized today); version 2's is script file paths.
    setup: raw.legacy ? raw.setup.map((s, i) => parseCommand(s, `setup[${i}]`, true) ?? '') : parseSetupList(raw.setup, 'setup'),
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
