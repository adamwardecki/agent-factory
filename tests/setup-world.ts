// A scripted GitHub for the CLI's setup verification: the factory-setup.yml dispatch, its runs, their jobs and their
// artifacts, on top of the fake repo, in the manner of tests/control-world.ts. Each dispatch becomes a run whose outcome
// (and report) the test decides; `seed` puts runs that already happened into the history, with times of the test's choosing,
// so ordering and expiry are tested against what GitHub would list. Reports are built by the factory's own buildSetupReport
// from the binding deriveSetup gives for the repository's configuration, so a fixture is what the workflow would have written
// and not a second statement of it. Time is a clock the CLI's sleep advances.

import type { ControlEnv } from '../cli/control.ts';
import type { Host } from '../cli/host.ts';
import type { Environment } from '../router/environment.ts';
import { GitHubError, type Job } from '../router/github.ts';
import { buildSetupReport, deriveSetup, type JobResult, type SetupBinding, type SetupReport, setupFixture, setupFixtureArtifact, setupReportArtifact, type Usage } from '../router/setup-verification.ts';
import { installed, PIN } from './cli-fixtures.ts';
import type { Fake } from './fake-github.ts';
import { zipOf } from './zip-fixture.ts';

export const SETUP_PATH = '.github/workflows/factory-setup.yml';
export const HEAD = 'c'.repeat(40);
export type RunApi = Record<string, unknown>;

// What a run's report is built from. Everything defaults to a healthy run that probed every model.
export type Outcome = {
  usage?: Usage;
  results?: { environment: JobResult; probe: JobResult };
  jobs?: readonly Job[];
  // Changes the report after it is built (a forged or damaged one).
  report?: (r: SetupReport) => SetupReport | Record<string, unknown>;
  // The report is not uploaded at all (a refused run).
  noReport?: boolean;
  // The jobs API's account of a run with no report: the step that failed.
  failedStep?: string;
  binding?: Partial<SetupBinding>;
};

export type Plan = Outcome & {
  conclusion?: string | null;
  // Polls before the run reads completed; 0 means it is completed the first time it is seen.
  polls?: number;
  run?: RunApi;
  artifacts?: (id: number, runId: number) => RunApi[] | 'none';
  zip?: (json: string) => Uint8Array;
  appearsNever?: boolean;
  duplicate?: boolean;
};

export type Dispatch = { nonce: string; allow: string; runId: number };

type Stored = { api: RunApi; plan: Plan; polls: number; startsAt: number; completedAt: number | null; artifacts: RunApi[]; jobs: unknown[] };

export type SetupWorld = {
  f: Fake;
  host: Host;
  env: ControlEnv;
  dispatches: Dispatch[];
  clock: { t: number };
  sleeps: number;
  head: string;
  plan: (d: { nonce: string; allow: string }) => Plan;
  // Requests whose `METHOD path` matches any of these answer 500.
  fail: RegExp[];
  // The binding the workflow's prepare would fix for the repository now (the credential's timestamp is null, as it is there).
  binding: (over?: Partial<SetupBinding>) => SetupBinding;
  environment: () => Environment;
  report: (o: { nonce: string; runId: number; attempt?: number } & Outcome) => SetupReport;
  // A run that already happened: its attempt, when it started and finished, and what it concluded.
  seed: (s: Seed) => number;
  // The default branch moves to a new commit with these files changed.
  moveHead: (sha: string, change?: (files: Map<string, string>) => void) => void;
  now: () => string;
};

export type Seed = Outcome & {
  id?: number;
  nonce?: string;
  attempt?: number;
  startedAt: string;
  completedAt?: string;
  conclusion?: string | null;
  status?: string;
  run?: RunApi;
  // The artifact the run uploaded: the default is the report for its own attempt.
  artifactName?: string;
  expired?: boolean;
  noArtifact?: boolean;
  zip?: (json: string) => Uint8Array;
};

const iso = (t: number) => new Date(t).toISOString();
export const NOW = '2026-12-03T12:00:00.000Z';

export function setupWorld(opts: { plan?: SetupWorld['plan']; change?: (f: Fake) => void } = {}): SetupWorld {
  const f = installed();
  // The credential last changed two days ago, as the CLI's own credential sees it (the workflow's token cannot).
  f.repo.secretUpdated = new Map([['CLAUDE_CODE_OAUTH_TOKEN', '2026-12-01T08:00:00Z']]);
  f.repo.branches.set(HEAD, new Map(f.repo.branches.get('main') ?? []));
  opts.change?.(f);
  f.repo.branches.set(HEAD, new Map(f.repo.branches.get('main') ?? []));
  const clock = { t: Date.parse(NOW) };
  const runs = new Map<number, Stored>();
  const zips = new Map<number, Uint8Array>();
  let nextRun = 7000;
  const w: SetupWorld = {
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
      setupFinishMs: 20000,
      maxReportAgeMs: 5 * 60_000,
    },
    dispatches: [],
    clock,
    sleeps: 0,
    head: HEAD,
    plan: opts.plan ?? (() => ({})),
    fail: [],
    now: () => iso(clock.t),
    binding: (over = {}) => {
      const text = f.repo.branches.get(w.head)?.get('.github/factory.json') ?? null;
      const d = deriveSetup(text, 'oauth_token', { repo: 'o/app', sourceSha: w.head, factorySha: PIN, credentialUpdatedAt: null });
      return { ...d.binding, ...over };
    },
    environment: () => {
      const text = f.repo.branches.get(w.head)?.get('.github/factory.json') ?? null;
      const d = deriveSetup(text, 'oauth_token', { repo: 'o/app', sourceSha: w.head, factorySha: PIN, credentialUpdatedAt: null });
      if (d.outcome !== 'ready') throw new Error('the fixture configuration is invalid');
      return d.environment;
    },
    report: (o) => {
      const binding = w.binding(o.binding);
      const usage: Usage = o.usage ?? 'authorized';
      const attempt = o.attempt ?? 1;
      const sourceSha = binding.sourceSha;
      return buildSetupReport({
        nonce: o.nonce,
        runId: o.runId,
        runAttempt: attempt,
        prepare: { outcome: binding.environmentDigest === '' ? 'config-invalid' : 'ready', binding, environment: binding.environmentDigest === '' ? null : w.environment(), usage },
        results: o.results ?? { environment: 'success', probe: usage === 'authorized' ? 'success' : 'skipped' },
        jobs: o.jobs ?? [],
        fixture: { expected: setupFixture({ nonce: o.nonce, runId: o.runId, runAttempt: attempt, sourceSha }), actual: setupFixture({ nonce: o.nonce, runId: o.runId, runAttempt: attempt, sourceSha }) },
      });
    },
    seed: (s) => add(s),
    moveHead: (sha, change) => {
      const files = new Map(f.repo.branches.get('main') ?? []);
      change?.(files);
      f.repo.branches.set('main', files);
      f.repo.branches.set(sha, new Map(files));
      w.head = sha;
    },
  };

  function jobsFor(failedStep: string | undefined): unknown[] {
    if (failedStep === undefined) return [];
    return [{ name: 'setup / prepare', conclusion: 'failure', status: 'completed', steps: [{ name: 'Set up job', conclusion: 'success' }, { name: failedStep, conclusion: 'failure' }] }];
  }

  function add(s: Seed): number {
    const id = s.id ?? nextRun++;
    const nonce = s.nonce ?? id.toString(16).padStart(32, '0').slice(-32);
    const attempt = s.attempt ?? 1;
    const started = Date.parse(s.startedAt);
    const completed = s.completedAt === undefined ? started + 5 * 60_000 : Date.parse(s.completedAt);
    const status = s.status ?? 'completed';
    const conclusion = s.conclusion === undefined ? 'success' : s.conclusion;
    const report = s.noReport ? null : w.report({ ...s, nonce, runId: id, attempt });
    // The run's conclusion follows its report, as the workflow's last step makes it: red when a failure is listed.
    const concluded = s.conclusion === undefined && report !== null && report.failures.length > 0 ? 'failure' : s.conclusion === undefined && s.noReport ? 'failure' : conclusion;
    const api: RunApi = {
      id,
      display_title: `factory-setup ${nonce}`,
      path: SETUP_PATH,
      event: 'workflow_dispatch',
      head_branch: 'main',
      head_sha: w.head,
      head_repository: { full_name: 'o/app' },
      run_attempt: attempt,
      actor: { login: 'alice' },
      triggering_actor: { login: 'alice' },
      created_at: iso(started - 1000),
      run_started_at: iso(started),
      updated_at: iso(completed),
      status,
      conclusion: status === 'completed' ? concluded : null,
      html_url: `https://github.com/o/app/actions/runs/${id}`,
      ...s.run,
    };
    const art = report ? (s.report?.(report) ?? report) : null;
    const json = art ? JSON.stringify(art) : '';
    const aid = 9000 + id * 10 + attempt;
    const artifacts: RunApi[] = s.noArtifact || report === null ? [] : [{ id: aid, name: s.artifactName ?? setupReportArtifact(attempt), expired: s.expired ?? false, size_in_bytes: json.length, workflow_run: { id } }, { id: aid + 5, name: setupFixtureArtifact(attempt), expired: false, size_in_bytes: 100, workflow_run: { id } }];
    runs.set(id, { api, plan: {}, polls: 0, startsAt: started, completedAt: completed, artifacts, jobs: jobsFor(s.failedStep ?? (s.noReport ? 'Setup verification refused to start' : undefined)) });
    zips.set(aid, (s.zip ?? ((j) => zipOf('setup-report.json', j)))(json));
    return id;
  }

  async function onDispatch(body: Record<string, unknown>): Promise<void> {
    const inputs = body.inputs as { nonce: string; allow_model_usage: string };
    const id = nextRun++;
    const plan = w.plan({ nonce: inputs.nonce, allow: inputs.allow_model_usage });
    w.dispatches.push({ nonce: inputs.nonce, allow: inputs.allow_model_usage, runId: id });
    const usage: Usage = plan.usage ?? (inputs.allow_model_usage === 'true' ? 'authorized' : 'not-requested');
    // The run is created now and completes after `polls` looks: it is added as a finished run and shown unfinished until then.
    const startedAt = iso(clock.t);
    add({ id, nonce: inputs.nonce, startedAt, completedAt: startedAt, ...plan, usage, conclusion: plan.conclusion, run: { ...plan.run } });
    const stored = runs.get(id);
    if (stored) {
      stored.plan = plan;
      stored.completedAt = null;
      if (plan.artifacts) stored.artifacts = plan.artifacts(9000 + id * 10 + 1, id) === 'none' ? [] : (plan.artifacts(9000 + id * 10 + 1, id) as RunApi[]);
    }
    if (plan.duplicate) {
      const twin = nextRun++;
      runs.set(twin, { api: { ...(stored?.api ?? {}), id: twin }, plan, polls: 0, startsAt: clock.t, completedAt: null, artifacts: [], jobs: [] });
    }
  }

  // A run as GitHub lists it: unfinished until it has been looked at `polls` times.
  const apiRun = (r: Stored): RunApi => {
    if (r.plan.polls === undefined && r.completedAt !== null) return r.api;
    const done = r.polls >= (r.plan.polls ?? 0);
    if (done && r.completedAt === null) r.completedAt = clock.t;
    return done ? { ...r.api, status: 'completed', conclusion: r.plan.conclusion === undefined ? r.api.conclusion : r.plan.conclusion, updated_at: iso(r.completedAt ?? clock.t) } : { ...r.api, status: 'in_progress', conclusion: null, updated_at: iso(clock.t) };
  };

  const raw = f.host.gh;
  const call = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const [route = '', query = ''] = path.split('?');
    if (w.fail.some((re) => re.test(`${method} ${path}`))) throw new GitHubError(`GitHub ${method} ${path} failed with 500`, 500);
    if (route === '/user') return { login: 'alice' };
    // The default branch's head is a full commit id here, which the real API gives and the plain fake does not.
    if (method === 'GET' && route === '/repos/o/app/git/ref/heads/main') return { ref: 'refs/heads/main', object: { type: 'commit', sha: w.head } };
    if (method === 'POST' && route === '/repos/o/app/actions/workflows/factory-setup.yml/dispatches') {
      if (!f.repo.branches.get('main')?.has(SETUP_PATH)) throw new GitHubError('not found', 404);
      await onDispatch(body as Record<string, unknown>);
      return undefined;
    }
    if (method === 'GET' && route === '/repos/o/app/actions/workflows/factory-setup.yml/runs') {
      const status = new URLSearchParams(query).get('status');
      for (const r of runs.values()) r.polls++;
      const all = [...runs.values()].filter((r) => !r.plan.appearsNever).map(apiRun);
      return { workflow_runs: status === 'completed' ? all.filter((r) => r.status === 'completed') : all };
    }
    let m = /^\/repos\/o\/app\/actions\/runs\/(\d+)$/.exec(route);
    if (method === 'GET' && m) {
      const r = runs.get(Number(m[1]));
      if (!r) throw new GitHubError('not found', 404);
      r.polls++;
      return apiRun(r);
    }
    m = /^\/repos\/o\/app\/actions\/runs\/(\d+)\/artifacts$/.exec(route);
    if (method === 'GET' && m) return { artifacts: runs.get(Number(m[1]))?.artifacts ?? [] };
    m = /^\/repos\/o\/app\/actions\/runs\/(\d+)\/jobs$/.exec(route);
    if (method === 'GET' && m) return { jobs: runs.get(Number(m[1]))?.jobs ?? [] };
    return raw.call(method, path, body);
  };
  w.host = {
    ...f.host,
    gh: { repo: 'o/app', call },
    downloadArtifact: async (id) => {
      const z = zips.get(id);
      if (!z) throw new GitHubError('not found', 404);
      return z;
    },
  };
  return w;
}
