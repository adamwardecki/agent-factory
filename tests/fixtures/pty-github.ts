// Loaded into the installer under test with `node --import`. It replaces `fetch` with the in-memory GitHub of
// tests/fake-github.ts, so the real CLI (the real host, the real API client, the real wizard) runs on a real terminal
// with no network: a request to any host but api.github.com is an error. Every write is appended to $PTY_WRITE_LOG as
// it happens, which is how a test can tell what had been written when a prompt appeared.

import { appendFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { GitHubError } from '../../router/github.ts';
import { factoryWith, installed, PIN } from '../cli-fixtures.ts';
import { fake, fakeRepo } from '../fake-github.ts';

const log = process.env.PTY_WRITE_LOG ?? '';
const secrets = join(process.env.PTY_GH_DIR ?? '', 'secrets');
const sha = process.env.PTY_FACTORY_SHA ?? PIN;

// fresh: a project with a package.json and a lockfile, nothing installed. broken: installed, but the Claude credential is
// missing, so the final check has an error.
function world() {
  switch (process.env.PTY_WORLD ?? 'fresh') {
    case 'broken': {
      const f = installed((r) => {
        r.secrets.delete('CLAUDE_CODE_OAUTH_TOKEN');
      });
      f.factory.commits.set(sha, f.factory.commits.get(PIN) ?? new Map());
      return f;
    }
    default: {
      const repo = fakeRepo();
      repo.branches.get('main')?.set('package.json', JSON.stringify({ scripts: { test: 'node --test' } }));
      repo.branches.get('main')?.set('package-lock.json', '{}');
      return fake(repo, factoryWith({ [sha]: [1, 1] }));
    }
  }
}

const w = world();
if (log) appendFileSync(`${log}.loaded`, 'loaded\n');

globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (url.origin !== 'https://api.github.com') throw new Error(`the terminal tests allow no network: ${url.origin}`);
  if (url.pathname === '/user') return new Response('{}', { headers: { 'x-oauth-scopes': 'repo, workflow' } });
  // Secrets that the fake `gh` was handed show up as secrets of the repository.
  if (existsSync(secrets)) for (const name of readdirSync(secrets)) w.repo.secrets.set(name, '***');
  const before = w.writes.length;
  try {
    const result = await w.host.gh.call(init?.method ?? 'GET', url.pathname + url.search, init?.body ? JSON.parse(String(init.body)) : undefined);
    return new Response(result === undefined ? '' : JSON.stringify(result));
  } catch (err) {
    if (err instanceof GitHubError) return new Response(err.message, { status: err.status });
    return new Response(err instanceof Error ? err.message : String(err), { status: 500 });
  } finally {
    if (log && w.writes.length > before) appendFileSync(log, `${w.writes.slice(before).join('\n')}\n`);
  }
};
