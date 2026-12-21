// The repository environment, normalized: the one value every workflow command and runtime is derived from (spec section 5).
// Prepare computes it from the default branch's factory.json and hands it to the jobs as a job output; a job that runs a
// repository command re-validates it (parseEnvironment) and runs the step through a SandboxRunner. A step passes only
// when the process the trusted parent started exited 0: nothing a command writes can say otherwise.
//
// Version 1 of factory.json normalizes to today's behavior without a rewrite: the repository root, the toolchain's runtime
// versions and the commands as written (`legacy: true`). The shape already has the fields version 2 will fill in (a
// working directory, a package manager, setup commands), so a later release can add them without changing consumers.

import { createHash } from 'node:crypto';
import { chmodSync, type Dirent, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, type Stats, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { ConfigError, FAILURE_STEPS } from './config.ts';
import type { Git } from './contract.ts';
import { type Commands, optString, command as parseCommand, parsePackageManager, parseSetupList, type RepoConfig, type Runner, validSetupPath, validWorkingDirectory } from './repo-config.ts';
import { isRecord } from './util.ts';

export { validWorkingDirectory };

export type Environment = {
  // Present only for a macOS runner, so that every environment that runs on Ubuntu (version 1, and version 2 without `runner`) has
  // the shape and the digest it always had, and a setup verified before this field existed stays verified.
  runner?: 'macos';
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

// The runner label of the jobs that run repository code (the verify job and setup verification's environment job), set here and
// nowhere else: prepare hands it to the workflows as the `runner` output. The agent job is not one of them: on macOS the agent's
// environment scrub contains nothing (docs/design.md, "macOS runners"), so it stays on Ubuntu whatever the repository asks for.
export const RUNNER_LABELS: Readonly<Record<Runner, string>> = { ubuntu: 'ubuntu-latest', macos: 'macos-15' };
export const runnerOf = (env: Environment): Runner => env.runner ?? 'ubuntu';
export const runnerLabel = (env: Environment): string => RUNNER_LABELS[runnerOf(env)];

// Version 1 as an environment: every field is copied, so changing the result cannot change the config.
export function normalizeEnvironment(config: RepoConfig): Environment {
  // Version 2: the environment as the repository wrote it. This is the one place a config becomes an environment, so that
  // setup verification's binding (setup-verification.ts deriveSetup), prepare and the CLI all see the same value.
  if (config.environment !== null) {
    const e = config.environment;
    return {
      ...(e.runner === 'macos' ? { runner: 'macos' as const } : {}),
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
// text and never run, and every part of it must be understood: an allow-list, not a deny-list. Each segment (split at `&&`, `||`,
// `;`, `|`, `&` and line breaks) must be an assignment, `export NAME=value`, `npm ...`, `pip ... ` or `python -m pip ...` by bare
// name (a path, `cd`, `npx`, `corepack`, a shell or a script is not npm or pip), with only the flags listed here. Settings of npm
// and pip in the environment (`npm_config_*`, `pip_*`, however set) are the same flags in another spelling and are refused. One that
// cannot be read with confidence (quotes, substitutions, subshells) is a problem too, since a pass would claim a frozen install the
// factory has not seen. Version 1 keeps every command it had. The test, lint, typecheck and per-file commands are scanned for an
// unfrozen npm or pip install as well (they run after the install and may install again), but may otherwise be anything.
// Setup scripts are not read: only the files listed in `setup` are pinned, and what they run is theirs (see docs/validation).
// The characters of a command that can be read with confidence: words, paths, assignments and the chaining operators.
const READABLE = /^[A-Za-z0-9_\s./@=:,+-]*$/;
const NPM_FROZEN = new Set(['ci', 'clean-install', 'ic', 'install-clean', 'isntall-clean', 'cit', 'install-ci-test']);
// Run a script or list what is there: they install nothing (a script's own commands are the repository's, in the sandbox).
const NPM_RUN = new Set(['run', 'run-script', 'rum', 'urn', 'test', 'tst', 't', 'start', 'stop', 'restart', 'rebuild', 'rb', 'ls', 'list', 'll', 'la']);
const NPM_FLAGS = new Set(['--ignore-scripts', '--no-audit', '--no-fund', '--silent', '--no-progress', '--foreground-scripts', '--include-workspace-root', '--workspaces', '--verbose', '--quiet', '--prefer-offline', '--offline', '--if-present', '-s', '-q', '-d']);
const NPM_VALUE_FLAGS = new Set(['--prefix', '-C', '--workspace', '-w', '--loglevel', '--omit', '--include']);
const PIP_FLAGS = new Set(['--require-hashes', '--no-deps', '--no-cache-dir', '-q', '--quiet', '-v', '--verbose', '--disable-pip-version-check', '--prefer-binary', '--no-input']);
const PIP_VALUE_FLAGS = new Set(['-r', '--requirement', '-c', '--constraint', '--only-binary', '--no-binary', '--progress-bar']);
const PIP_READ_ONLY = new Set(['list', 'freeze', 'check', 'show']);
const MANAGER_SETTING = /^(?:npm_config_|pip_)/i;
const INSTALLS = /(?:^|[^A-Za-z0-9_-])(?:npm\s+(?:-\S+\s+)*(?:i|in|ins|inst|insta|instal|install|add|isntall|update|up|upgrade|dedupe|link|uninstall|remove|rm|exec|x)|npx|pip[0-9.]*\s+(?:-\S+\s+)*install)(?![A-Za-z0-9_-])/;

function npmProblem(args: readonly string[]): string | null {
  let sub: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--') break;
    if (!a.startsWith('-')) {
      sub ??= a;
      continue;
    }
    // After a script-running subcommand the flags are the script's and npm's own (`npm run build --workspace x`): they install nothing.
    if (sub !== null && NPM_RUN.has(sub)) continue;
    const name = a.startsWith('--') ? (a.split('=')[0] ?? a) : a;
    if (NPM_VALUE_FLAGS.has(name)) {
      if (!a.includes('=')) i++;
    } else if (!NPM_FLAGS.has(name)) return `the npm flag ${a} is not one of the flags allowed with a frozen install (it may change where packages come from or what is locked)`;
  }
  if (sub === null || NPM_FROZEN.has(sub) || NPM_RUN.has(sub)) return null;
  return `npm ${sub} can change what is installed: use \`npm ci\``;
}

function pipProblem(args: readonly string[]): string | null {
  let sub: string | null = null;
  let hashes = false;
  let files = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (!a.startsWith('-')) {
      if (sub === null) {
        sub = a;
        if (a !== 'install' && !PIP_READ_ONLY.has(a)) return `pip ${a} is not a hashed install of requirements files`;
      } else if (sub === 'install') return `pip installs ${JSON.stringify(a.slice(0, 40))} directly: only hashed requirements files are supported`;
      continue;
    }
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    const flag = eq < 0 ? a : a.slice(0, eq);
    if (flag === '--require-hashes') hashes = true;
    else if (/^-[rc]./.test(a)) files += a.startsWith('-r') ? 1 : 0; // attached value: -rfile
    else if (PIP_VALUE_FLAGS.has(flag)) {
      if (flag === '-r' || flag === '--requirement') files++;
      if (eq < 0) i++;
    } else if (!PIP_FLAGS.has(flag)) return `the pip option ${a} is not supported with hashed requirements`;
  }
  if (sub !== 'install') return null;
  if (!hashes) return 'pip install without --require-hashes does not install what the requirements files pin';
  if (files === 0) return 'pip install --require-hashes names no requirements file (-r)';
  return null;
}

// `label` is how the problem names the command (`the install command`); `exact` is the install command's rule, that every segment is
// npm or pip, and not the scan the other commands get.
function commandProblems(command: string | null, label: string, exact: boolean): string[] {
  if (command === null || command.trim() === '') return [];
  const readable = READABLE.test(command.replace(/&&|\|\||[;&|]/g, ' '));
  if (!readable) {
    if (exact) return [`${label} is too complex to verify as a frozen install (quotes, substitutions and subshells are not read): write plain \`npm ci\` or \`pip install --require-hashes -r <file>\` steps`];
    return INSTALLS.test(command) ? [`${label} runs an install that is not frozen (npm install, npx, pip without hashes)`] : [];
  }
  const problems: string[] = [];
  for (const segment of command.split(/&&|\|\||;|\||&|\n/)) {
    const tokens = segment.trim().split(/\s+/).filter((t) => t !== '');
    const setting = (name: string) => {
      // The settings of npm and pip are the same flags in another spelling (a registry, a lockfile switch, a hash requirement).
      if (MANAGER_SETTING.test(name)) problems.push(`${label} sets ${name}, a package-manager setting that is not a frozen install`);
    };
    while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0] ?? '')) setting((tokens.shift() ?? '').split('=')[0] ?? '');
    const [head = '', ...rest] = tokens;
    if (head === '') continue;
    let why: string | null = null;
    if (head === 'export') for (const t of rest) setting(t.split('=')[0] ?? '');
    else if (head === 'npm') why = npmProblem(rest);
    else if (/^pip[0-9.]*$/.test(head)) why = pipProblem(rest);
    else if (/^python[0-9.]*$/.test(head) && rest[0] === '-m' && rest[1] === 'pip') why = pipProblem(rest.slice(2));
    else if (exact) why = `${JSON.stringify(head.slice(0, 40))} is not npm or pip (a path, cd, npx, corepack, a shell or a script cannot be read as a frozen install)`;
    else if (INSTALLS.test(segment)) why = 'runs an install that is not frozen';
    if (why) problems.push(`${label}: ${why}`);
  }
  return problems;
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
  if (env.legacy) return [];
  const c = env.commands;
  return [
    ...commandProblems(c.install, 'the install command', true),
    ...commandProblems(c.test, 'the test command', false),
    ...commandProblems(c.lint, 'the lint command', false),
    ...commandProblems(c.typecheck, 'the typecheck command', false),
    ...commandProblems(c.testFile, 'the per-file test command', false),
  ];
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
// run in the secret-free sandbox (verify and setup jobs; the agent stages run them unsandboxed, as default-branch code) with the same
// view of the repository as any command, which includes the gated code: they are
// environment preparation, not privileged hooks.
export function materializeSetup(git: Git, baseSha: string, paths: readonly string[], outDir: string, workspace?: string): string[] {
  if (!COMMIT.test(baseSha)) throw new ConfigError(`the baseline must be a full commit id, not ${JSON.stringify(baseSha)}`);
  if (!isAbsolute(outDir)) throw new ConfigError('the setup directory must be an absolute path');
  // The copy is only as protected as it is far from the code that can write the workspace: refuse a directory in (or equal to) it,
  // however it is spelled (through a link, a `..`, another case on a case-insensitive disk is not resolved here, a link is).
  if (workspace !== undefined) {
    const inside = relative(realAncestor(workspace), realAncestor(outDir));
    if (inside === '' || (!inside.startsWith('..') && !isAbsolute(inside))) throw new ConfigError(`the setup directory ${outDir} is inside the workspace ${workspace}, where the branch's code can write: it must be outside it`);
  }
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
    // `<mode> <type> <oid>\t<name>`: cut at the first tab, so that a name that itself contains `\t<name>` cannot stand in for the file.
    const entry = listing.split('\0').find((e) => e.slice(e.indexOf('\t') + 1) === name && e.includes('\t'));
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
  // An empty directory left read-only by an earlier copy is still ours to fill.
  chmodSync(outDir, 0o700);

  const directories = new Set<string>([outDir]);
  const written: string[] = [];
  try {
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
  } catch (err) {
    // Nothing partial is left behind for a later run to trust.
    removeSetupCopy(outDir);
    throw err;
  }
  return written;
}

// Removes a copy made by materializeSetup, whose files and directories are read-only: each directory is made writable first
// (`rmSync` cannot remove what is in a 0555 directory). Its contents only, then the directory itself.
export function removeSetupCopy(outDir: string): void {
  const unlock = (dir: string): void => {
    let entries: Dirent[];
    try {
      chmodSync(dir, 0o700);
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) if (e.isDirectory() && !e.isSymbolicLink()) unlock(join(dir, e.name));
  };
  unlock(outDir);
  rmSync(outDir, { recursive: true, force: true });
}

// The real path of the deepest ancestor that exists, with what does not exist yet appended: where a path will be once it is made.
function realAncestor(path: string): string {
  const rest: string[] = [];
  let at = resolve(path);
  for (;;) {
    try {
      return join(realpathSync(at), ...rest);
    } catch {
      const up = dirname(at);
      if (up === at) return join(at, ...rest);
      rest.unshift(basename(at));
      at = up;
    }
  }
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
  // `runner` is the one optional key: absent means Ubuntu, and the only value it may hold is the one that is not the default.
  const { runner, ...fixed } = raw;
  exactKeys(fixed, ['workingDirectory', 'runtimes', 'packageManager', 'setup', 'commands', 'dependencyPolicy', 'legacy'], '');
  if (runner !== undefined && (runner !== 'macos' || raw.legacy !== false)) throw new ConfigError('runner may only be "macos", and only in a version 2 environment');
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
    ...(runner === 'macos' ? { runner: 'macos' as const } : {}),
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
