// The per-repo config, .github/factory.json on the default branch. Everything repo-specific the router and the stage
// jobs need comes from the RepoConfig this returns; nothing reads the JSON directly.

import { hasLevels, parseRoles, type Roles } from './authority.ts';
import { ConfigError, STAGE_WORKFLOWS, type StageWorkflow } from './config.ts';
import { isRecord, oneOf } from './util.ts';

export const AUTH_MODES = ['oauth_token', 'oidc'] as const;
export type AuthMode = (typeof AUTH_MODES)[number];

export type Limits = { maxRounds: number; maxRebases: number; maxAttempts: number; maxActive: number };
export type Commands = { install: string | null; test: string; lint: string | null; typecheck: string | null; testFile: string | null };

// The `environment` section of a version-2 document (spec section 5), validated. Version 1 has no such section: its toolchain and
// commands are normalized to the same fields by router/environment.ts, with `legacy: true`.
export type PackageManager = { name: 'npm' | 'pip'; version: string };
// The kind of GitHub-hosted runner the jobs that run repository code use (router/environment.ts runnerLabel). Ubuntu is the default;
// macOS is an opt-in written by hand, never offered by init.
export const RUNNERS = ['ubuntu', 'macos'] as const;
export type Runner = (typeof RUNNERS)[number];
export type EnvironmentConfig = {
  runner: Runner;
  workingDirectory: string;
  runtimes: { node: string | null; python: string | null };
  packageManager: PackageManager | null;
  setup: string[];
  commands: Commands;
  dependencyPolicy: 'unchanged';
};

export type RepoConfig = {
  version: 1 | 2;
  roles: Roles;
  defaultBranch: string;
  // For version 2 these two are copies of the environment's runtimes and commands, so that what reads them (the agents'
  // tools, the risky paths) has one shape to read whichever version the repository wrote.
  toolchain: { node: string | null; python: string | null };
  commands: Commands;
  // Set exactly when version is 2. router/environment.ts's normalizeEnvironment is the only thing that turns a RepoConfig
  // into the environment jobs run.
  environment: EnvironmentConfig | null;
  riskyPaths: string[]; // the baseline, the toolchain's manifests, then the repo's own
  prSkill: string | null;
  models: Record<StageWorkflow, string>;
  maxTurns: Record<StageWorkflow, number>;
  limits: Limits;
};

// Files the agents load or run, and the factory's own files: a change to any of them waits for /approve before
// anything runs on the branch.
export const BASELINE_RISKY: readonly string[] = [
  '.github/**',
  '**/.claude/**',
  'AGENTS.md',
  '**/CLAUDE.md',
  '**/CLAUDE.local.md',
  '.mcp.json',
  '.claude.json',
  'docs/agents/**',
  'GLOSSARY*.md',
  'CONTEXT*.md',
  '**/docs/adr/**',
  '.factory/**',
  '.gitignore',
  '.gitmodules',
];

const TOOLCHAIN_RISKY = {
  node: ['**/package.json', '**/package-lock.json', '**/npm-shrinkwrap.json', '**/pnpm-lock.yaml', '**/yarn.lock', '**/.npmrc'],
  python: ['**/pyproject.toml', '**/requirements*.txt', '**/poetry.lock', '**/uv.lock', '**/setup.py', '**/setup.cfg'],
};

const DEFAULT_MODELS: Record<StageWorkflow, string> = { plan: 'claude-opus-5-5', build: 'claude-sonnet-5-5', review: 'claude-opus-5-5', fix: 'claude-sonnet-5-5' };
const DEFAULT_TURNS: Record<StageWorkflow, number> = { plan: 60, build: 150, review: 60, fix: 100 };
const DEFAULT_LIMITS: Limits = { maxRounds: 3, maxRebases: 2, maxAttempts: 2, maxActive: 1 };

// C0 and C1 controls, DEL, and the two Unicode line separators.
const isControl = (ch: string): boolean => {
  const code = ch.codePointAt(0) ?? 0;
  return code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
};

// The one shape of a model name, for the config parser and every consumer of a parsed one (setup verification's binding and
// matrix), so that a name one of them refuses never reaches a probe that spends usage.
export const MODEL_MAX_LENGTH = 100;
export const MODEL_NAME = new RegExp(`^[A-Za-z0-9][A-Za-z0-9._:/-]{0,${MODEL_MAX_LENGTH - 1}}$`);

export function optString(v: unknown, field: string): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || v.trim() === '') throw new ConfigError(`${field} must be a non-empty string`);
  // These values become job outputs (`name=value` lines), prompts and workflow inputs. A newline would write another
  // output; any control character has no business in a name or a version.
  if ([...v].some(isControl)) throw new ConfigError(`${field} must not contain control characters or line breaks`);
  return v;
}

// Commands become Bash allow rules, the agents' Checks list and the verify job's steps; one line each, so a value
// can't smuggle a second command. There is no CI workflow setting: the factory runs these commands itself (verify),
// and the repo's own CI waits for a maintainer's approval on the PR.
export function command(v: unknown, field: string, required: boolean): string | null {
  const s = optString(v, field);
  if (s === null) {
    if (required) throw new ConfigError(`${field} is required`);
    return null;
  }
  // Control characters (a NUL, a tab, a line separator) and edge whitespace have no place in a command, and the
  // check is what keeps a value from smuggling a second one.
  if ([...s].some(isControl) || s !== s.trim() || s.length > 200) {
    throw new ConfigError(`${field} must be one line of at most 200 characters, with no control characters or surrounding spaces`);
  }
  // A command becomes `Bash(<command>)` in a comma-separated list inside one quoted CLI argument. These characters
  // would end the entry or the quote early and let a value add allow rules; put such a command in a script instead.
  if (/["\\,()]/.test(s)) throw new ConfigError(`${field} may not contain " \\ , ( or ): wrap it in a script and run that`);
  return s;
}

// ---- version 2: the environment section -------------------------------------------------------------------------------------

// A relative path made of plain components. Nothing a shell, an option parser or a glob reads (no `..`, no `.` inside the path,
// no leading `-`, no space, no wildcard, no control character) and nothing that is the factory's or git's own.
const PATH_COMPONENT = /^[A-Za-z0-9_@+.][A-Za-z0-9._@+-]*$/;
const RESERVED_COMPONENTS: readonly string[] = ['.git', '.factory', '.factory-src'];
export const PATH_MAX_LENGTH = 200;
const plainPath = (p: string): boolean =>
  p.length > 0 &&
  p.length <= PATH_MAX_LENGTH &&
  p.split('/').every((c) => c !== '.' && c !== '..' && PATH_COMPONENT.test(c) && !RESERVED_COMPONENTS.includes(c.toLowerCase()));

// "." (the repository root) or a plain relative directory.
export const validWorkingDirectory = (dir: string): boolean => dir === '.' || plainPath(dir);
// A path to the file of a setup script: at least one component, and not the root.
export const validSetupPath = (path: string): boolean => path !== '.' && plainPath(path);

export const SETUP_MAX = 10;
export const PACKAGE_MANAGERS = ['npm', 'pip'] as const;
// An exact version: two or three numeric parts. No range, tag, wildcard or pre-release; the version is what gets provisioned.
export const PACKAGE_MANAGER_VERSION = /^[0-9]{1,4}\.[0-9]{1,4}(?:\.[0-9]{1,4})?$/;
// npm is published as three-part versions (10.9.2); `10.9` names no release, so it would be provisioned as whatever the registry resolves.
const NPM_VERSION = /^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$/;

// The package manager of an environment, as the parser and the job-output reader both read it. `field` is the name the error
// gives it. npm runs on Node and pip on Python, so the runtime that runs it must be configured.
export function parsePackageManager(v: unknown, runtimes: { node: string | null; python: string | null }, field: string): PackageManager | null {
  if (v === undefined || v === null) return null;
  if (!isRecord(v)) throw new ConfigError(`${field} must be an object with a name (npm or pip) and an exact version`);
  onlyKnown(v, ['name', 'version'], `${field}.`);
  if (!oneOf(PACKAGE_MANAGERS, v.name)) throw new ConfigError(`${field}.name must be npm or pip: no other package manager is supported by this factory release`);
  if (typeof v.version !== 'string' || !PACKAGE_MANAGER_VERSION.test(v.version)) {
    throw new ConfigError(`${field}.version must be an exact version such as 10.9.2 (not a range, tag or wildcard)`);
  }
  if (v.name === 'npm' && !NPM_VERSION.test(v.version)) throw new ConfigError(`${field}.version must be an exact three-part npm version such as 10.9.2`);
  const needs = v.name === 'npm' ? 'node' : 'python';
  if (runtimes[needs] === null) throw new ConfigError(`${field}: ${v.name} needs ${field.replace(/packageManager$/, '')}runtimes.${needs} to be set`);
  return { name: v.name, version: v.version };
}

// The scripts of `setup`: relative file paths, never commands, each at most once.
export function parseSetupList(v: unknown, field: string): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new ConfigError(`${field} must be a list of relative paths to executable script files`);
  if (v.length > SETUP_MAX) throw new ConfigError(`${field} may list at most ${SETUP_MAX} scripts`);
  const out: string[] = [];
  for (const [i, entry] of v.entries()) {
    if (typeof entry !== 'string' || !validSetupPath(entry)) {
      throw new ConfigError(`${field}[${i}] must be a relative path to a script file (letters, digits and . _ @ + - in each component; not a shell command, not absolute, no "..", not under .git or .factory)`);
    }
    if (out.includes(entry)) throw new ConfigError(`${field} lists ${JSON.stringify(entry)} more than once`);
    out.push(entry);
  }
  return out;
}

function parseEnvironmentSection(raw: unknown): EnvironmentConfig {
  if (!isRecord(raw)) throw new ConfigError('environment must be an object with at least commands.test');
  onlyKnown(raw, ['runner', 'workingDirectory', 'runtimes', 'packageManager', 'setup', 'commands', 'dependencyPolicy'], 'environment.');
  const runner = raw.runner === undefined ? 'ubuntu' : raw.runner;
  if (!oneOf(RUNNERS, runner)) throw new ConfigError(`environment.runner must be "ubuntu" or "macos", not ${JSON.stringify(runner)}`);
  const dir = raw.workingDirectory ?? '.';
  if (typeof dir !== 'string' || !validWorkingDirectory(dir)) {
    throw new ConfigError('environment.workingDirectory must be "." or a relative directory of plain components (no "..", no ".", no absolute path, not under .git or .factory)');
  }
  const runtimes = section(raw, 'runtimes', 'environment.');
  onlyKnown(runtimes, ['node', 'python'], 'environment.runtimes.');
  const versions = { node: optString(runtimes.node, 'environment.runtimes.node'), python: optString(runtimes.python, 'environment.runtimes.python') };
  if (!isRecord(raw.commands)) throw new ConfigError('environment.commands must be an object with at least test');
  const c = raw.commands;
  onlyKnown(c, ['install', 'test', 'lint', 'typecheck', 'testFile', 'extra'], 'environment.commands.');
  if (c.extra !== undefined) throw new ConfigError('environment.commands.extra is not supported by this factory release yet; remove it');
  // The only policy: dependency-resolution inputs must match the default branch before anything runs on the branch.
  if (raw.dependencyPolicy !== undefined && raw.dependencyPolicy !== 'unchanged') throw new ConfigError('environment.dependencyPolicy must be "unchanged", the only policy this factory release has');
  return {
    runner,
    workingDirectory: dir,
    runtimes: versions,
    packageManager: parsePackageManager(raw.packageManager, versions, 'environment.packageManager'),
    setup: parseSetupList(raw.setup, 'environment.setup'),
    commands: {
      install: command(c.install, 'environment.commands.install', false),
      test: command(c.test, 'environment.commands.test', true) ?? '',
      lint: command(c.lint, 'environment.commands.lint', false),
      typecheck: command(c.typecheck, 'environment.commands.typecheck', false),
      testFile: command(c.testFile, 'environment.commands.testFile', false),
    },
    dependencyPolicy: 'unchanged',
  };
}

function fail(message: string): never {
  throw new ConfigError(message);
}

function int(v: unknown, field: string, min: number, max: number, fallback: number): number {
  if (v === undefined) return fallback;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new ConfigError(`${field} must be a whole number from ${min} to ${max}`);
  return v;
}

function perStage<T>(v: unknown, field: string, defaults: Record<StageWorkflow, T>, read: (x: unknown, f: string) => T): Record<StageWorkflow, T> {
  const out = { ...defaults };
  if (v === undefined) return out;
  if (!isRecord(v)) throw new ConfigError(`${field} must be an object`);
  for (const stage of STAGE_WORKFLOWS) if (v[stage] !== undefined) out[stage] = read(v[stage], `${field}.${stage}`);
  return out;
}

export function parseAuthMode(v: string | undefined): AuthMode {
  if (v === undefined || v === '') return 'oauth_token';
  if (!oneOf(AUTH_MODES, v)) throw new ConfigError(`the auth mode must be oauth_token or oidc, not ${JSON.stringify(v)}`);
  return v;
}

// The version-1 fields version 2 moved into `environment`.
const V1_ONLY = ['toolchain', 'commands'] as const;
const TOP_FIELDS = ['$schema', 'version', 'roles', 'concurrency', 'defaultBranch', ...V1_ONLY, 'environment', 'riskyPaths', 'prSkill', 'models', 'maxTurns', 'limits'];

// An optional section of the config. Missing is empty; anything but an object is an error, because ignoring
// `toolchain: "node"` would silently drop the node manifests from the risky paths.
function section(raw: Record<string, unknown>, name: string, where = ''): Record<string, unknown> {
  const v = raw[name];
  if (v === undefined) return {};
  if (!isRecord(v)) throw new ConfigError(`${where}${name} must be an object`);
  return v;
}

// An unknown field is an error, not something to ignore: riskypaths, spelled wrong, would silently remove a protection.
function onlyKnown(obj: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new ConfigError(`unknown field "${where}${key}"; the fields here are ${allowed.join(', ')}`);
  }
}

export function parseRepoConfig(raw: unknown, authMode: AuthMode = 'oauth_token'): RepoConfig {
  if (!isRecord(raw)) throw new ConfigError('factory.json must be a JSON object');
  // The old design had a CI workflow setting. The factory now runs its own verify stage, so say why it is gone.
  if (raw.ci !== undefined) throw new ConfigError('ci is not a setting: the factory runs its own verify stage with commands, and the repo\'s CI waits for a maintainer');
  onlyKnown(raw, [...TOP_FIELDS, 'preset', 'triageLabels'], '');
  if (raw.version === undefined) throw new ConfigError('factory.json version is missing (expected 1 or 2)');
  if (raw.version !== 1 && raw.version !== 2) throw new ConfigError(`factory.json version ${JSON.stringify(raw.version)} is not supported by this factory release (expected 1 or 2)`);
  const version = raw.version;
  // The two forms are never mixed: a field in the wrong place would be read by one version and ignored by the other. Moving a
  // repository from 1 to 2 is a pull request that rewrites the file; nothing here rewrites it.
  if (version === 2) {
    for (const field of V1_ONLY) {
      if (raw[field] !== undefined) throw new ConfigError(`${field} is a version 1 field: version 2 puts the toolchain and commands in "environment" (see schemas/factory-v2.schema.json)`);
    }
    if (raw.environment === undefined) throw new ConfigError('environment is required by version 2');
  } else if (raw.environment !== undefined) {
    throw new ConfigError('environment is a version 2 field and this file says version 1; version 1 uses toolchain and commands');
  }
  if (isRecord(raw.roles)) onlyKnown(raw.roles, ['queue', 'approve'], 'roles.');
  const roles = parseRoles(raw.roles);
  // A level lets everyone who can push spend the credential; with a personal subscription that is one person's plan.
  if (authMode === 'oauth_token' && hasLevels(roles)) {
    throw new ConfigError('roles: permission levels (@write, @maintain, @admin) need the oidc auth mode; with a subscription token, list logins');
  }
  // Settings a later release adds. Ignoring one silently would leave the repo believing it was in force.
  const later: (readonly [string, unknown])[] = [['preset', raw.preset], ['triageLabels', raw.triageLabels]];
  let environment: EnvironmentConfig | null = null;
  let toolchain: { node: string | null; python: string | null };
  let commands: Commands;
  if (version === 2) {
    environment = parseEnvironmentSection(raw.environment);
    toolchain = { ...environment.runtimes };
    commands = { ...environment.commands };
  } else {
    const legacy = section(raw, 'toolchain');
    if (!isRecord(raw.commands)) throw new ConfigError('commands must be an object with at least test');
    const c = raw.commands;
    onlyKnown(c, ['install', 'test', 'lint', 'typecheck', 'testFile', 'extra'], 'commands.');
    onlyKnown(legacy, ['node', 'python', 'go'], 'toolchain.');
    later.push(['commands.extra', c.extra], ['toolchain.go', legacy.go]);
    toolchain = { node: optString(legacy.node, 'toolchain.node'), python: optString(legacy.python, 'toolchain.python') };
    commands = {
      install: command(c.install, 'commands.install', false),
      test: command(c.test, 'commands.test', true) ?? '',
      lint: command(c.lint, 'commands.lint', false),
      typecheck: command(c.typecheck, 'commands.typecheck', false),
      testFile: command(c.testFile, 'commands.testFile', false),
    };
  }
  for (const [field, value] of later) {
    if (value !== undefined) throw new ConfigError(`${field} is not supported by this factory release yet; remove it`);
  }
  if (raw.riskyPaths !== undefined && (!Array.isArray(raw.riskyPaths) || !raw.riskyPaths.every((p) => typeof p === 'string' && p !== ''))) {
    throw new ConfigError('riskyPaths must be a list of path globs');
  }
  const own = Array.isArray(raw.riskyPaths) ? raw.riskyPaths.filter((p): p is string => typeof p === 'string') : [];
  const limits = section(raw, 'limits');
  const concurrency = section(raw, 'concurrency');
  onlyKnown(limits, ['maxRounds', 'maxRebases', 'maxAttempts'], 'limits.');
  onlyKnown(concurrency, ['maxActive'], 'concurrency.');
  for (const field of ['models', 'maxTurns']) onlyKnown(section(raw, field), STAGE_WORKFLOWS, `${field}.`);
  // The admission queue handles any cap; running more than one issue at once is switched on in phase 4, once one
  // at a time has merged a PR.
  if (concurrency.maxActive !== undefined && concurrency.maxActive !== 1) {
    throw new ConfigError('concurrency.maxActive above 1 is not supported by this factory release yet; leave it out or set 1');
  }
  return {
    version,
    roles,
    defaultBranch: optString(raw.defaultBranch, 'defaultBranch') ?? 'main',
    toolchain,
    commands,
    environment,
    // A setup script is never run from the branch, but a change to one is a change to what the factory prepares with.
    riskyPaths: [...BASELINE_RISKY, ...(toolchain.node ? TOOLCHAIN_RISKY.node : []), ...(toolchain.python ? TOOLCHAIN_RISKY.python : []), ...(environment?.setup ?? []), ...own],
    prSkill: optString(raw.prSkill, 'prSkill'),
    models: perStage(raw.models, 'models', DEFAULT_MODELS, (x, f) => {
      const m = optString(x, f) ?? fail(`${f} must be a non-empty string`);
      // The name goes into `--model <name>` unquoted, and into a matrix job name and a setup report.
      if (!MODEL_NAME.test(m)) throw new ConfigError(`${f} must be a model name of at most ${MODEL_MAX_LENGTH} characters: letters, digits and . _ : / -`);
      return m;
    }),
    maxTurns: perStage(raw.maxTurns, 'maxTurns', DEFAULT_TURNS, (x, f) => int(x, f, 1, 500, 1)),
    limits: {
      maxRounds: int(limits.maxRounds, 'limits.maxRounds', 1, 10, DEFAULT_LIMITS.maxRounds),
      maxRebases: int(limits.maxRebases, 'limits.maxRebases', 1, 10, DEFAULT_LIMITS.maxRebases),
      maxAttempts: int(limits.maxAttempts, 'limits.maxAttempts', 1, 5, DEFAULT_LIMITS.maxAttempts),
      maxActive: DEFAULT_LIMITS.maxActive,
    },
  };
}
