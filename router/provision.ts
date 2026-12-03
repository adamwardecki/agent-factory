// Provisioning of the pinned package manager (configuration version 2, `environment.packageManager`): npm or pip at the exact
// version the repository configured, and the proof that the one a step will run is that version. Both are done by the trusted
// parent, never by a repository command, and for hosted Linux runners only (the sandbox is bubblewrap).
//
// Provisioning installs into the runtime's own prefix (the language runtime that the job's setup-node or setup-python put on the
// PATH), because that is the one place a command in the sandbox sees it: the runner temp directory is hidden from the sandbox and
// the home is rebound, and the workspace belongs to the repository. It runs from a scratch directory outside the workspace, so no
// repository file is read as configuration (npm reads a project `.npmrc` from where it runs), with the user and global
// configuration replaced by empty files (npm) or ignored (`pip --isolated`), a cache directory that is thrown away (npm) or none
// (`pip --no-cache-dir`), no lifecycle scripts, and an environment that holds nothing of the job's. Nothing it fetches is cached
// anywhere another run, another branch or another job could read it back.
//
// What it does not do: it does not verify the package by a hash (the configuration has only a version), so an exact version is
// only as trustworthy as the registry that serves it.

import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigError } from './config.ts';
import type { Environment } from './environment.ts';

export type PackageManager = NonNullable<Environment['packageManager']>;

// Runs a program to completion and returns what it printed; throws when it cannot start or does not exit 0.
export type Exec = (file: string, args: readonly string[], options: { cwd: string; env: Readonly<Record<string, string>> }) => string;

export const hostExec: Exec = (file, args, { cwd, env }) => execFileSync(file, [...args], { cwd, env: { ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5 * 60_000, maxBuffer: 4 * 1024 * 1024 });

// A program and its first arguments: how each manager reports its version and installs a version of itself.
const PROGRAM = { npm: { file: 'npm', prefix: [] as string[] }, pip: { file: 'python3', prefix: ['-m', 'pip'] } } as const;

const parts = (v: string): number[] => v.split('.').map(Number);
// Numeric parts with trailing zeros dropped, so that pip's "24.0" is the "24.0.0" a configuration may say.
const normalized = (v: string): string => {
  const p = parts(v);
  while (p.length > 1 && p[p.length - 1] === 0) p.pop();
  return p.join('.');
};

// What the manager on the PATH reports: npm prints its version, pip "pip <version> from <path> (python <version>)".
function reported(pm: PackageManager, output: string): string | null {
  const text = output.trim();
  if (pm.name === 'npm') return /^\d+\.\d+\.\d+$/.test(text) ? text : null;
  return /^pip (\d+(?:\.\d+)+)(?:\s|$)/.exec(text)?.[1] ?? null;
}

export type Where = {
  // An empty directory outside the workspace and outside anything a repository can write. The manager runs from here.
  scratch: string;
  path: string;
  // The parent's own environment, of which only PASSED_THROUGH is read.
  parent?: Readonly<Record<string, string | undefined>>;
};

// What a setup-python toolcache Python needs to start (it is not relocatable without them), and nothing else of the parent's
// environment: a value is passed only by this exact name, so no token, key or other variable can come along.
export const PASSED_THROUGH = ['pythonLocation', 'LD_LIBRARY_PATH'] as const;

const environmentOf = (where: Where): Record<string, string> => {
  const passed: Record<string, string> = {};
  for (const name of PASSED_THROUGH) {
    const value = where.parent?.[name];
    if (value !== undefined && value !== '') passed[name] = value;
  }
  return { ...passed, PATH: where.path, HOME: join(where.scratch, 'home'), LANG: 'C.UTF-8', CI: 'true', npm_config_update_notifier: 'false' };
};

// The version of the package manager a step would run, or null when it is not there or does not say.
export function installedVersion(pm: PackageManager, exec: Exec, where: Where): string | null {
  const { file, prefix } = PROGRAM[pm.name];
  try {
    mkdirSync(join(where.scratch, 'home'), { recursive: true });
    return reported(pm, exec(file, [...prefix, '--version'], { cwd: where.scratch, env: environmentOf(where) }));
  } catch {
    return null;
  }
}

export function isPinned(pm: PackageManager, version: string | null): boolean {
  return version !== null && normalized(version) === normalized(pm.version);
}

// Fails unless the package manager a step would run is the configured version. Run before every step, because provisioning can
// be skipped or undone, and a pass with another version would not show the configured one.
export function verifyPackageManager(pm: PackageManager, exec: Exec, where: Where): void {
  const found = installedVersion(pm, exec, where);
  if (!isPinned(pm, found)) throw new ConfigError(`the ${pm.name} on the PATH is ${found === null ? 'not available' : found}, not the configured ${pm.version}: the pinned package manager was not provisioned`);
}

// Puts the configured version of the package manager on the PATH's runtime. A version that is already there is left alone (no
// network). npm is installed only at an exact three-part version (`10.9`, which parses, would resolve to whatever 10.9.x is newest).
// Returns whether anything was installed. Throws, naming the manager and not the output, when it cannot be done.
export function provisionPackageManager(pm: PackageManager, exec: Exec, where: Where): boolean {
  if (pm.name === 'npm' && !/^\d+\.\d+\.\d+$/.test(pm.version)) throw new ConfigError(`npm can only be provisioned at an exact three-part version (x.y.z), not ${JSON.stringify(pm.version)}`);
  if (isPinned(pm, installedVersion(pm, exec, where))) return false;
  const run = (file: string, args: readonly string[]): string => exec(file, args, { cwd: where.scratch, env: environmentOf(where) });
  try {
    if (pm.name === 'npm') {
      // Two empty files, not one: npm 11 refuses to load the same file as both the user and the global configuration
      // ("double-loading config ... as global, previously loaded as user") and exits before installing anything.
      const userConfig = join(where.scratch, 'user.npmrc');
      const globalConfig = join(where.scratch, 'global.npmrc');
      const cache = join(where.scratch, 'npm-cache');
      writeFileSync(userConfig, '');
      writeFileSync(globalConfig, '');
      try {
        run('npm', ['install', '--global', `npm@${pm.version}`, '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier', '--loglevel=error', '--cache', cache, '--userconfig', userConfig, '--globalconfig', globalConfig]);
      } finally {
        rmSync(cache, { recursive: true, force: true });
      }
    } else {
      run('python3', ['-m', 'pip', 'install', '--isolated', '--no-cache-dir', '--disable-pip-version-check', '--no-input', '--no-deps', `pip==${pm.version}`]);
    }
  } catch {
    throw new ConfigError(`${pm.name} ${pm.version} could not be installed`);
  }
  verifyPackageManager(pm, exec, where);
  return true;
}
