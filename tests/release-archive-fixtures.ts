// A source repository the release packager can be run on: a real git repository (so the packager reads real git objects)
// holding the files of this working tree that a release ships, committed, plus files a release must not ship. Built from
// the working tree rather than HEAD so a test exercises the code under change, not the last commit.

import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packageRelease } from '../scripts/package-release.ts';

export const root = fileURLToPath(new URL('..', import.meta.url));

// Everything a release ships (and so what the CLI needs to run), copied as it is in the working tree.
const SHIPPED = ['cli', 'router', 'schemas', 'templates', 'scripts/render-callers.ts', 'release.json', 'package.json', 'install.sh', 'factory.mjs', 'LICENSE'];
// What a release must not ship, each a thing that exists in the real repository or next to it.
export const NOT_SHIPPED: Record<string, string> = {
  '.context/notes.md': 'private working notes\n',
  'site/index.html': '<html></html>\n',
  'tests/anything.test.ts': 'export {};\n',
  'docs/design.md': '# design\n',
  'scripts/probe-control.ts': 'export {};\n',
  '.env': 'CLAUDE_CODE_OAUTH_TOKEN=not-a-real-token\n',
  'credentials.json': '{"token":"not-a-real-token"}\n',
  '.github/workflows/ci.yml': 'name: CI\n',
};

// A clean environment for git: no global configuration, a fixed author and date.
export const gitEnv = (): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH,
  HOME: tmpdir(),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'Release Test',
  GIT_AUTHOR_EMAIL: 'release@example.invalid',
  GIT_COMMITTER_NAME: 'Release Test',
  GIT_COMMITTER_EMAIL: 'release@example.invalid',
  GIT_AUTHOR_DATE: '2026-12-03T10:00:00Z',
  GIT_COMMITTER_DATE: '2026-12-03T10:00:00Z',
});
export const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-C', cwd, '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8', env: gitEnv() }).trim();

export type SourceRepo = { dir: string; sha: string; done: () => void };

// `change` runs on the working tree before the commit (add a symlink, a credential in an allowed directory...); `after`
// runs after it (an uncommitted edit, an untracked file).
export function sourceRepo(opts: { change?: (dir: string) => void; after?: (dir: string) => void; extra?: Record<string, string> } = {}): SourceRepo {
  const dir = mkdtempSync(join(tmpdir(), 'factory-source-repo-'));
  git(dir, 'init', '--quiet', '--initial-branch=main');
  for (const p of SHIPPED) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    cpSync(join(root, p), join(dir, p), { recursive: true, filter: (src) => !src.endsWith('.DS_Store') });
  }
  for (const [p, text] of Object.entries({ ...NOT_SHIPPED, ...opts.extra })) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  opts.change?.(dir);
  git(dir, 'add', '-A', '--force');
  git(dir, 'commit', '--quiet', '-m', 'release candidate');
  const sha = git(dir, 'rev-parse', 'HEAD');
  opts.after?.(dir);
  return { dir, sha, done: () => rmSync(dir, { recursive: true, force: true }) };
}

// A release archive of a fresh source repository, in its own directory: the real packager, run once. The caller removes `dir`.
export async function builtRelease(repository: string | null = 'o/agent-factory'): Promise<{ dir: string; archive: string; checksum: string; sha: string; source: SourceRepo; done: () => void }> {
  const source = sourceRepo();
  const dir = mkdtempSync(join(tmpdir(), 'factory-release-'));
  const out = await packageRelease(source.dir, source.sha, join(dir, 'out'), { repository });
  return { dir, ...out, sha: source.sha, source, done: () => { source.done(); rmSync(dir, { recursive: true, force: true }); } };
}

export const fileText = (path: string) => readFileSync(path, 'utf8');
