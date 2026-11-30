import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord } from '../router/util.ts';

export type ProjectDefaults = { node: string; python: string; install: string; test: string; lint: string; typecheck: string };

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
    const otherManager = (typeof raw.packageManager === 'string' && !raw.packageManager.startsWith('npm@')) || ['pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'].some((f) => existsSync(join(dir, f)));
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
