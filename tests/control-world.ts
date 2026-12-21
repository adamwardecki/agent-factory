// A scripted GitHub for the CLI's control commands: the endpoints the control workflow's dispatch, run, artifact and
// cancellation flow touches, on top of the fake repo. Each dispatch becomes a run whose outcome (and the report its
// artifact holds) the test decides, so the CLI is tested against what GitHub would show it, including a forged or
// rerun artifact. Time is a clock the CLI's sleep advances, so no test waits.

import type { ControlEnv } from '../cli/control.ts';
import type { Host } from '../cli/host.ts';
import { ROUTER_LOGIN, STAGE_WORKFLOW_PATH } from '../router/config.ts';
import { renderControlBody } from '../router/control-record.ts';
import { baseReport, type ControlFacts, type ControlReport, inspectControl, type Mode } from '../router/control-report.ts';
import { GitHubError } from '../router/github.ts';
import { installed, PIN } from './cli-fixtures.ts';
import type { Fake } from './fake-github.ts';
import { ATTEMPT, KEY, state, stateComment } from './guard-fixtures.ts';
import { zipOf } from './zip-fixture.ts';

// A control comment as the factory's workflow writes it, without a signature (the CLI never checks one).
export const controlBody = (rev: number, paused: boolean): string => renderControlBody({ version: 1, rev, prev: null, paused, actor: 'alice', at: '2026-12-02T10:00:00.000Z' });

export const HEAD = 'c'.repeat(40);
export const CONTROL_ISSUE = 3;
export const CONTROL_PATH = '.github/workflows/factory-control.yml';

export type RunApi = Record<string, unknown>;
// What the run and its artifact look like for one dispatch. Everything defaults to a healthy run.
export type Plan = {
  conclusion?: string | null;
  // Polls before the run reads completed; 0 means it is completed the first time it is seen.
  polls?: number;
  run?: RunApi;
  facts?: Partial<ControlFacts>;
  report?: (r: ControlReport) => ControlReport | Record<string, unknown>;
  artifacts?: (id: number, runId: number) => RunApi[] | 'none';
  zip?: (json: string) => Uint8Array;
  appearsNever?: boolean;
  duplicate?: boolean;
  // The run is created by someone else with the same title.
  noReport?: boolean;
};

export type Dispatch = { mode: Mode; nonce: string; runId: number };

export type ControlWorld = {
  f: Fake;
  host: Host;
  env: ControlEnv;
  dispatches: Dispatch[];
  events: string[];
  cancelled: number[];
  clock: { t: number };
  stageRuns: RunApi[];
  plan: (d: { mode: Mode; nonce: string }) => Plan;
  failCancel: Set<number>;
  // Requests whose `METHOD path` matches any of these answer 500.
  fail: RegExp[];
  // Issues closed through PATCH /issues/{n}.
  closed: number[];
  sleeps: number;
};

const iso = (t: number) => new Date(t).toISOString();

export function controlWorld(opts: { plan?: ControlWorld['plan']; change?: (f: Fake) => void; name?: string } = {}): ControlWorld {
  const f = installed((r) => {
    r.issues.push({ number: CONTROL_ISSUE, labels: [], author: ROUTER_LOGIN, thread: [{ author: ROUTER_LOGIN, body: controlBody(1, false) }] });
  }, opts.name);
  const repo = opts.name ?? 'o/app';
  f.repo.branches.set(HEAD, new Map(f.repo.branches.get('main') ?? []));
  opts.change?.(f);
  const clock = { t: Date.parse('2026-12-02T12:00:00.000Z') };
  const runs = new Map<number, { api: RunApi; plan: Plan; polls: number; dispatch: Dispatch; report: ControlReport | null; artifacts: RunApi[] }>();
  const w: ControlWorld = {
    f,
    host: f.host,
    env: {
      sleep: async (ms) => {
        w.sleeps++;
        clock.t += ms;
      },
      now: () => new Date(clock.t),
      nonce: () => `${(w.dispatches.length + 1).toString(16).padStart(2, '0')}`.repeat(16),
      pollMs: 1000,
      findMs: 5000,
      finishMs: 10000,
      maxReportAgeMs: 5 * 60_000,
    },
    dispatches: [],
    events: [],
    cancelled: [],
    clock,
    stageRuns: [],
    plan: opts.plan ?? (() => ({})),
    failCancel: new Set(),
    fail: [],
    closed: [],
    sleeps: 0,
  };
  const raw = f.host.gh;
  let nextRun = 5000;

  const apiRun = (r: { api: RunApi; plan: Plan; polls: number }): RunApi => {
    const done = r.polls >= (r.plan.polls ?? 0);
    return { ...r.api, status: done ? 'completed' : 'in_progress', conclusion: done ? (r.plan.conclusion === undefined ? 'success' : r.plan.conclusion) : null, updated_at: done ? (r.api.updated_at ?? iso(clock.t)) : iso(clock.t) };
  };

  async function onDispatch(body: Record<string, unknown>): Promise<void> {
    const inputs = body.inputs as { mode: Mode; nonce: string };
    const id = nextRun++;
    const plan = w.plan({ mode: inputs.mode, nonce: inputs.nonce });
    const d: Dispatch = { mode: inputs.mode, nonce: inputs.nonce, runId: id };
    w.dispatches.push(d);
    w.events.push(`dispatch ${inputs.mode}`);
    // What the workflow does to the control issue.
    const thread = f.repo.issues.find((i) => i.number === CONTROL_ISSUE)?.thread ?? [];
    const defaults: Record<Mode, ControlFacts> = {
      init: { mode: 'init', result: 'written', issue: 4, rev: 1, commentId: 1, paused: false },
      pause: { mode: 'pause', result: 'written', issue: CONTROL_ISSUE, rev: thread.length + 1, commentId: thread.length + 1, paused: true },
      resume: { mode: 'resume', result: 'written', issue: CONTROL_ISSUE, rev: thread.length + 1, commentId: thread.length + 1, paused: false },
      status: { mode: 'status', result: 'unchanged', issue: CONTROL_ISSUE, rev: thread.length, commentId: thread.length, paused: false },
    };
    const facts: ControlFacts = { ...defaults[inputs.mode], ...plan.facts };
    if ((inputs.mode === 'pause' || inputs.mode === 'resume') && facts.result === 'written' && plan.conclusion !== 'failure' && plan.conclusion !== 'cancelled') thread.push({ author: ROUTER_LOGIN, body: controlBody(thread.length + 1, inputs.mode === 'pause') });
    if (inputs.mode === 'init') f.repo.issues.push({ number: 4, labels: [], author: ROUTER_LOGIN, thread: [] });
    const ctx = { factorySha: PIN, sourceSha: HEAD, runId: id, runAttempt: 1, facts };
    let report: ControlReport | null = null;
    if (!plan.noReport) report = inputs.mode === 'status' ? await inspectControl({ repo, call: (m, p, b) => call(m, p, b) }, KEY, inputs.nonce, ctx) : baseReport(inputs.nonce, repo, ctx);
    const api: RunApi = {
      id,
      display_title: `factory-control ${inputs.mode} ${inputs.nonce}`,
      path: CONTROL_PATH,
      event: 'workflow_dispatch',
      head_branch: 'main',
      head_sha: HEAD,
      head_repository: { full_name: repo },
      run_attempt: 1,
      actor: { login: 'alice' },
      triggering_actor: { login: 'alice' },
      created_at: iso(clock.t),
      html_url: `https://github.com/${repo}/actions/runs/${id}`,
      ...plan.run,
    };
    const art = report ? plan.report?.(report) ?? report : null;
    const json = art ? JSON.stringify(art) : '';
    const artifacts: RunApi[] = plan.artifacts?.(9000 + id, id) === 'none' ? [] : (plan.artifacts?.(9000 + id, id) as RunApi[] | undefined) ?? [{ id: 9000 + id, name: 'factory-control-report', expired: false, size_in_bytes: json.length, workflow_run: { id } }];
    runs.set(id, { api, plan, polls: 0, dispatch: d, report: report ?? null, artifacts });
    zips.set(9000 + id, (plan.zip ?? ((j) => zipOf('control-report.json', j)))(json));
    if (plan.duplicate) {
      const twin = nextRun++;
      runs.set(twin, { api: { ...api, id: twin }, plan, polls: 0, dispatch: d, report: null, artifacts: [] });
    }
  }
  const zips = new Map<number, Uint8Array>();

  const call = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const [route = ''] = path.split('?');
    if (w.fail.some((re) => re.test(`${method} ${path}`))) throw new GitHubError(`GitHub ${method} ${path} failed with 500`, 500);
    if (route === '/user') return { login: 'alice' };
    if (method === 'POST' && route === `/repos/${repo}/actions/workflows/factory-control.yml/dispatches`) {
      if (!f.repo.branches.get('main')?.has(CONTROL_PATH)) throw new GitHubError('not found', 404);
      await onDispatch(body as Record<string, unknown>);
      return undefined;
    }
    if (method === 'GET' && route === `/repos/${repo}/actions/workflows/factory-control.yml/runs`) {
      for (const r of runs.values()) r.polls++;
      return { workflow_runs: [...runs.values()].filter((r) => !r.plan.appearsNever).map(apiRun) };
    }
    let m = new RegExp(`^/repos/${repo}/actions/runs/(\\d+)$`).exec(route);
    if (method === 'GET' && m) {
      const r = runs.get(Number(m[1]));
      if (!r) throw new GitHubError('not found', 404);
      r.polls++;
      return apiRun(r);
    }
    m = new RegExp(`^/repos/${repo}/actions/runs/(\\d+)/artifacts$`).exec(route);
    if (method === 'GET' && m) return { artifacts: runs.get(Number(m[1]))?.artifacts ?? [] };
    m = new RegExp(`^/repos/${repo}/actions/runs/(\\d+)/cancel$`).exec(route);
    if (method === 'POST' && m) {
      const id = Number(m[1]);
      if (w.failCancel.has(id)) throw new GitHubError('GitHub POST cancel failed with 403', 403);
      w.cancelled.push(id);
      w.events.push(`cancel ${id}`);
      return undefined;
    }
    if (method === 'GET' && /\/actions\/workflows\/factory-stage\.yml\/runs/.test(route)) {
      const status = /status=(\w+)/.exec(path)?.[1];
      return { workflow_runs: w.stageRuns.filter((r) => (status === 'in_progress') === (r.status === 'in_progress')) };
    }
    m = new RegExp(`^/repos/${repo}/issues/(\\d+)$`).exec(route);
    if (method === 'PATCH' && m) {
      w.closed.push(Number(m[1]));
      w.events.push(`close #${m[1]}`);
      return {};
    }
    if (method === 'GET' && m) {
      const issue = f.repo.issues.find((i) => i.number === Number(m?.[1]));
      if (!issue) throw new GitHubError('not found', 404);
      return { number: issue.number, user: { login: issue.author ?? ROUTER_LOGIN } };
    }
    if (method === 'DELETE' && /actions\/variables\/FACTORY_PAUSED$/.test(route)) w.events.push('delete FACTORY_PAUSED');
    if (method === 'PATCH' && /actions\/variables\/FACTORY_PAUSED$/.test(route) && f.repo.variables.has('FACTORY_PAUSED')) w.events.push('set FACTORY_PAUSED');
    if (method === 'POST' && /actions\/variables$/.test(route)) w.events.push(`${(body as { name?: string }).name === 'FACTORY_PAUSED' ? 'set' : 'create'} ${String((body as { name?: string }).name)}`);
    return raw.call(method, path, body);
  };
  w.host = {
    ...f.host,
    gh: { repo, call },
    downloadArtifact: async (id) => {
      const z = zips.get(id);
      if (!z) throw new GitHubError('not found', 404);
      return z;
    },
  };
  return w;
}

// A stage run as the active-run listing returns it.
export const stageRun = (id: number, title: string, over: RunApi = {}): RunApi => ({ id, display_title: title, event: 'workflow_dispatch', path: STAGE_WORKFLOW_PATH, head_repository: { full_name: 'o/app' }, status: 'in_progress', ...over });
export { ATTEMPT, state, stateComment };
