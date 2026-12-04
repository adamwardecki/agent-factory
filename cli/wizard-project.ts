import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord } from '../router/util.ts';
import { LOCKFILES, type ProjectFacts } from './inspect.ts';
import { installDisagreement, npmScript } from './install-plan.ts';

export type ProjectDefaults = { node: string; python: string; install: string; test: string; lint: string; typecheck: string };

// Another Node package manager's lockfile means the npm commands below are not the project's.
const OTHER_NODE_LOCKFILES = LOCKFILES.filter((l) => l.ecosystem === 'node' && l.manager !== 'npm').flatMap((l) => l.files);

// Read metadata only: never import package.json or run a project's scripts during setup.
export function detectProject(dir: string): ProjectDefaults {
  const result: ProjectDefaults = { node: '', python: '', install: '', test: '', lint: '', typecheck: '' };
  const read = (name: string) => existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8').trim() : '';
  const pkg = read('package.json');
  if (pkg) {
    let raw: unknown;
    try { raw = JSON.parse(pkg); } catch { throw new Error('Cannot read package.json: fix its JSON, then run setup again.'); }
    if (!isRecord(raw)) throw new Error('package.json must contain a JSON object.');
    result.node = read('.nvmrc') || read('.node-version') || '24.x';
    const otherManager = (typeof raw.packageManager === 'string' && !raw.packageManager.startsWith('npm@')) || OTHER_NODE_LOCKFILES.some((f) => existsSync(join(dir, f)));
    if (!otherManager) {
      result.install = existsSync(join(dir, 'package-lock.json')) || existsSync(join(dir, 'npm-shrinkwrap.json')) ? 'npm ci' : 'npm install';
      if (isRecord(raw.scripts)) {
        for (const name of ['test', 'lint', 'typecheck'] as const) {
          if (typeof raw.scripts[name] === 'string' && raw.scripts[name].trim()) result[name] = name === 'test' ? 'npm test' : `npm run ${name}`;
        }
      }
    }
  }
  result.python = read('.python-version');
  return result;
}

// Selecting another repository must not silently carry over this checkout's commands.
export async function defaultsForRepository(dir: string, localRepo: string, targetRepo: string, confirm: (question: string) => Promise<boolean>): Promise<ProjectDefaults> {
  if (localRepo && localRepo.toLowerCase() !== targetRepo.toLowerCase()) {
    if (!(await confirm(`Use local project settings from ${localRepo} for ${targetRepo}?`))) {
      return { node: '', python: '', install: '', test: '', lint: '', typecheck: '' };
    }
  }
  return detectProject(dir);
}

// Local suggestions are only suggestions: the factory runs the default branch's project, not this checkout. A suggestion
// the default branch contradicts (an npm script it does not have, a package manager whose lockfile it lacks) is blanked,
// so that it has to be chosen. Pure: the wizard reads the remote facts through `inspectRepository`.
export function reconcileDefaults(local: ProjectDefaults, remote: ProjectFacts, branch = 'the default branch'): ProjectDefaults {
  const out = { ...local };
  if (out.install && installDisagreement(out.install, branch, remote) !== null) out.install = '';
  const pkg = remote.packageJson;
  if (pkg?.valid) {
    for (const name of ['test', 'lint', 'typecheck'] as const) {
      const script = out[name] ? npmScript(out[name]) : null;
      if (script !== null && !pkg.scripts.includes(script)) out[name] = '';
    }
  }
  return out;
}
