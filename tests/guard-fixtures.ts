// Shared fixtures for the mutation-guard tests: one repository on the in-memory GitHub with an issue (signed state, a
// thread of people's comments), its PR thread, the installed caller files, and the controls a guard asks.

import type { Roles } from '../router/authority.ts';
import { ROUTER_LOGIN, STAGE_WORKFLOW_PATH } from '../router/config.ts';
import type { ControlDeps } from '../router/control.ts';
import type { ControlState } from '../router/control-record.ts';
import type { LatestResult, StageFailure } from '../router/failure.ts';
import type { Gh } from '../router/github.ts';
import { type FactoryState, renderState } from '../router/markers.ts';
import { sign } from '../router/sign.ts';
import { type Fake, type FakeComment, fake, fakeRepo } from './fake-github.ts';

export const KEY = 'k'.repeat(64);
export const SHA = 'a'.repeat(40);
export const OTHER_SHA = 'b'.repeat(40);
export const ISSUE = 7;
export const PR = 51;
export const ATTEMPT = 'mhs1abc';
export const SINCE = '2026-11-10T09:00:00.000Z';
// A comment after the stage began, and one before it.
export const AFTER = '2026-11-10T09:30:00Z';
export const BEFORE = '2026-11-10T08:00:00Z';
export const ROLES: Roles = { queue: [{ login: 'alice' }], approve: [{ login: 'alice' }] };

export const NOT_PAUSED: ControlState = { record: { version: 1, rev: 2, prev: null, paused: false, actor: 'alice', at: '2026-11-10T08:00:00.000Z' }, retired: false };
export const PAUSED: ControlState = { record: { version: 1, rev: 3, prev: null, paused: true, actor: 'alice', at: '2026-11-10T08:30:00.000Z' }, retired: false };

// A failure and a latest result as the router writes them into a state of version 2.
export const FAILURE: StageFailure = {
  version: 1,
  stage: 'build',
  attempt: ATTEMPT,
  runId: 9,
  runAttempt: 1,
  sourceSha: 'c'.repeat(40),
  status: 'failed',
  category: 'environment',
  code: 'agent-setup',
  failedStep: 'Set up the agent environment',
  retryable: false,
  summary: 'Installing dependencies or setting up the agent failed before the agent started.',
  recoveryAction: 'fix-environment',
};
export const RESULT: LatestResult = { stage: 'build', status: 'failed', at: '2026-11-10T09:30:00.000Z', url: 'https://github.com/o/app/actions/runs/9', code: 'agent-setup' };

export const state = (stage: FactoryState['stage'], extra: Partial<FactoryState> = {}): FactoryState => ({ stage, since: SINCE, round: 0, attempts: 0, runs: [], attempt: ATTEMPT, ...extra });
export const stateComment = (s: FactoryState, issue = ISSUE): FakeComment => ({ author: ROUTER_LOGIN, body: sign(KEY, issue, 'state', renderState(s)), at: s.since });
export const person = (author: string, body: string, at = AFTER, editedBy?: string): FakeComment => ({ author, body, at, ...(editedBy ? { editedBy } : {}) });

// The lines a rendered caller carries: one `uses:` per job.
const uses = (file: string, sha: string) => `    uses: o/agent-factory/.github/workflows/${file}@${sha}\n`;
export const routerCaller = (sha = SHA) => `name: factory-router\njobs:\n  route:\n${uses('router.yml', sha)}`;
export const stageCaller = (sha = SHA, verifySha = sha) => `name: factory-stage\njobs:\n  stage:\n${uses('stage.yml', sha)}  verify:\n${uses('verify.yml', verifySha)}`;
export const controlCaller = (sha = SHA) => `name: factory-control\njobs:\n  control:\n${uses('control.yml', sha)}`;

export type World = {
  f: Fake;
  gh: Gh;
  writes: string[];
  say: (author: string, body: string, at?: string, editedBy?: string) => void;
  setState: (s: FactoryState) => void;
  setFile: (name: string, text: string | null) => void;
};

// The installed callers pin SHA; issue 7 is in `st` (null: no state) and its PR is 51.
export function world(st: FactoryState | null = state('building'), opts: { pins?: Record<string, string | null> } = {}): World {
  const thread: FakeComment[] = st ? [stateComment(st)] : [];
  const repo = fakeRepo({
    issues: [
      { number: ISSUE, labels: [], author: 'alice', thread },
      { number: PR, labels: [], author: ROUTER_LOGIN, thread: [] },
    ],
  });
  const files = repo.branches.get('main');
  const wf = (n: string) => `.github/workflows/${n}`;
  files?.set(wf('factory-router.yml'), routerCaller());
  files?.set(wf('factory-stage.yml'), stageCaller());
  files?.set(wf('factory-control.yml'), controlCaller());
  for (const [n, t] of Object.entries(opts.pins ?? {})) t === null ? files?.delete(wf(n)) : files?.set(wf(n), t);
  const f = fake(repo);
  const lenient = leniently(f);
  return {
    f,
    gh: lenient,
    writes: f.writes,
    say: (author, body, at = AFTER, editedBy) => {
      const issue = repo.issues.find((i) => i.number === ISSUE);
      issue?.thread?.push(person(author, body, at, editedBy));
    },
    setState: (s) => {
      repo.issues.find((i) => i.number === ISSUE)?.thread?.push(stateComment(s));
    },
    setFile: (name, text) => {
      if (text === null) files?.delete(wf(name));
      else files?.set(wf(name), text);
    },
  };
}

// The fake GitHub throws for an endpoint it does not model. A write to one is still recorded in `writes` (the fake
// does that first), so it answers {}; the stage runs list a cancel looks in is modelled here.
function leniently(f: Fake): Gh {
  const run = { id: 900, display_title: `factory-build #${ISSUE} ${ATTEMPT}`, event: 'workflow_dispatch', path: STAGE_WORKFLOW_PATH, head_repository: { full_name: f.host.gh.repo } };
  return {
    repo: f.host.gh.repo,
    call: async (method, path, body) => {
      if (method === 'GET' && path.includes('/actions/workflows/') && path.includes('/runs')) return { workflow_runs: [run] };
      try {
        return await f.host.gh.call(method, path, body);
      } catch (err) {
        if (method !== 'GET' && err instanceof Error && err.message.startsWith('the fake GitHub has no')) return {};
        throw err;
      }
    },
  };
}

export type Controls = { deps: ControlDeps; reads: () => number };

// The guard's control inputs. `control` is what readControl answers (a function sees the writes made so far); a
// throwing function is an unreadable control.
export function controls(w: World, control: ControlState | ((writes: number) => ControlState) = NOT_PAUSED, extra: Partial<ControlDeps> = {}): Controls {
  let reads = 0;
  const deps: ControlDeps = {
    gh: w.gh,
    key: KEY,
    roles: ROLES,
    readControl: async () => {
      reads++;
      return typeof control === 'function' ? control(w.writes.length) : control;
    },
    captured: undefined,
    ...extra,
  };
  return { deps, reads: () => reads };
}
