// Setup verification: who may spend model usage, what prepare resolves and refuses, and how the report is built from
// trusted job outcomes alone. The workflows' own structure is held by tests/workflows.test.ts.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Roles } from '../router/authority.ts';
import { CREDENTIAL_STEP, LIMIT_STEP, ROUTER_LOGIN, FAILURE_STEPS as S } from '../router/config.ts';
import { ControlBlocked } from '../router/control.ts';
import { type ControlRecord, recordHash, renderControlRecord } from '../router/control-record.ts';
import { canonicalJson, environmentDigest, normalizeEnvironment } from '../router/environment.ts';
import { RECOVERY_ACTIONS } from '../router/failure.ts';
import type { Gh, Job } from '../router/github.ts';
import { parseRepoConfig } from '../router/repo-config.ts';
import { runReport } from '../router/setup-main.ts';
import {
  authorizeProbe,
  buildSetupReport,
  parseSetupReport,
  prepareSetup,
  type ReportInput,
  SETUP_STEPS,
  type SetupBinding,
  type SetupRun,
  setupFixture,
  setupOutputs,
} from '../router/setup-verification.ts';
import { fake, fakeRepo } from './fake-github.ts';
import { controlCaller, routerCaller, stageCaller } from './guard-fixtures.ts';

const KEY = 'k'.repeat(64);
const FACTORY = 'f'.repeat(40);
const HEAD = 'c'.repeat(40);
const MOVED = 'd'.repeat(40);
const NONCE = '0123456789abcdef0123456789abcdef';
const queueRoles: Roles = { queue: [{ login: 'Alice' }, { login: 'quentin' }], approve: [{ login: 'alice' }] };
const CONFIG = { version: 1, roles: { queue: ['alice', 'quentin'], approve: ['alice'] }, toolchain: { node: '22' }, commands: { install: 'npm ci', test: 'npm test' }, models: { plan: 'claude-opus-5-5', build: 'claude-sonnet-5-5', review: 'claude-opus-5-5', fix: 'claude-sonnet-5-5' } };
const setupCaller = (sha = FACTORY) => `name: factory-setup\njobs:\n  setup:\n    uses: o/agent-factory/.github/workflows/setup.yml@${sha}\n`;

// ---- who may spend ----------------------------------------------------------------------------------------------------

test('dispatch permission is not spending permission', () => {
  assert.equal(authorizeProbe('admin', 'admin', queueRoles, true), false, 'an administrator who is not a queue user');
  assert.equal(authorizeProbe('alice', 'alice', queueRoles, true), true);
  assert.equal(authorizeProbe('ALICE', 'alice', queueRoles, true), true, 'logins compare without regard to case');
  assert.equal(authorizeProbe('alice', 'alice', queueRoles, false), false, 'no opt-in, no usage');
  assert.equal(authorizeProbe('alice', 'quentin', queueRoles, true), false, 'a rerun by another person, even another queue user');
  assert.equal(authorizeProbe('alice', 'admin', queueRoles, true), false, 'a queue user\'s run rerun by an administrator');
  assert.equal(authorizeProbe('admin', 'alice', queueRoles, true), false, 'an administrator\'s run rerun by a queue user');
  assert.equal(authorizeProbe('', '', queueRoles, true), false);
  assert.equal(authorizeProbe('github-actions[bot]', 'github-actions[bot]', { queue: [{ login: 'github-actions[bot]' }], approve: [] }, true), false, 'a bot never spends');
  // A permission level is looked up on GitHub; this check is synchronous and lists logins only, so a level never counts.
  assert.equal(authorizeProbe('admin', 'admin', { queue: [{ level: 'admin' }], approve: [{ level: 'admin' }] }, true), false);
});

// ---- prepare ----------------------------------------------------------------------------------------------------------

type Setup = { config?: object | string | null; callers?: Record<string, string | null>; control?: ControlRecord[] };
// The default branch's head is HEAD (a full SHA) until `world.move()`; contents are read from whatever ref is asked for,
// and every ref a read used is recorded.
function world(s: Setup = {}) {
  const config = s.config === undefined ? CONFIG : s.config;
  const files = new Map<string, string>([['README.md', '# app\n']]);
  if (config !== null) files.set('.github/factory.json', typeof config === 'string' ? config : JSON.stringify(config));
  const callers: Record<string, string | null> = { 'factory-router.yml': routerCaller(FACTORY), 'factory-stage.yml': stageCaller(FACTORY), 'factory-control.yml': controlCaller(FACTORY), 'factory-setup.yml': setupCaller(), ...s.callers };
  for (const [n, t] of Object.entries(callers)) if (t !== null) files.set(`.github/workflows/${n}`, t);
  const thread = (s.control ?? []).map((r) => ({ author: ROUTER_LOGIN, body: renderControlRecord(KEY, 3, r) }));
  const f = fake(fakeRepo({ branches: new Map([['main', files]]), issues: [{ number: 3, labels: [], author: ROUTER_LOGIN, thread }], collaborators: new Map([['admin', 'admin'], ['alice', 'write']]), secrets: new Map([['CLAUDE_CODE_OAUTH_TOKEN', 'x']]) }));
  let head = HEAD;
  const reads: string[] = [];
  const calls: string[] = [];
  const gh: Gh = {
    repo: f.host.gh.repo,
    call: async (method, path, body) => {
      calls.push(`${method} ${path}`);
      if (method === 'GET' && /\/git\/ref\/heads\//.test(path)) return { object: { sha: head } };
      if (method === 'GET' && path.includes('/contents/')) {
        const ref = new URL(`https://x${path}`).searchParams.get('ref') ?? '';
        reads.push(ref);
        // An immutable commit reads the files the branch had when its head was handed out.
        return f.host.gh.call(method, path.replace(`ref=${HEAD}`, 'ref=main').replace(`ref=${MOVED}`, 'ref=main'), body);
      }
      return f.host.gh.call(method, path, body);
    },
  };
  return { f, gh, reads, calls, move: () => { head = MOVED; } };
}

const run = (over: Partial<SetupRun> = {}): SetupRun => ({
  nonce: NONCE,
  eventName: 'workflow_dispatch',
  ref: 'refs/heads/main',
  runAttempt: 1,
  runId: 77,
  actor: 'alice',
  triggeringActor: 'alice',
  authMode: 'oauth_token',
  allowUsage: true,
  factorySha: FACTORY,
  controlIssue: undefined,
  paused: undefined,
  ...over,
});
const rec = (rev: number, prev: string | null, paused: boolean): ControlRecord => ({ version: 1, rev, prev, paused, actor: 'alice', at: '2026-12-02T10:00:00.000Z' });

test('a request is verified from the default branch commit, resolved once, never from the request ref', async () => {
  const w = world();
  const p = await prepareSetup(w.gh, KEY, run());
  assert.equal(p.outcome, 'ready');
  assert.equal(p.binding?.sourceSha, HEAD);
  assert.equal(p.binding?.factorySha, FACTORY);
  assert.equal(p.binding?.repo, 'o/app');
  assert.deepEqual(p.binding?.models, ['claude-opus-5-5', 'claude-sonnet-5-5'], 'distinct models, sorted');
  assert.equal(p.binding?.credentialUpdatedAt, null, 'a workflow token cannot read a secret\'s metadata');
  // The configuration and the callers are read at the commit, not at the branch name, so a push meanwhile changes nothing.
  assert.ok(w.reads.length > 0 && w.reads.every((r) => r === HEAD), `reads at ${w.reads.join(',')}`);
  assert.equal(w.calls.filter((c) => /git\/ref\/heads\//.test(c)).length, 1, 'the head is resolved once');
  const config = parseRepoConfig(CONFIG);
  const env = normalizeEnvironment(config);
  assert.equal(p.binding?.environmentDigest, environmentDigest(env));
  assert.match(p.binding?.configDigest ?? '', /^[0-9a-f]{64}$/);
});

test('a request that is not a first-hand dispatch on the default branch is refused before anything is read', async () => {
  const refusals: [string, Partial<SetupRun>][] = [
    ['a schedule', { eventName: 'schedule' }],
    ['a feature branch', { ref: 'refs/heads/feature' }],
    ['a tag', { ref: 'refs/tags/v1' }],
    ['a pull request ref', { ref: 'refs/pull/9/merge' }],
    ['a rerun by someone else', { actor: 'alice', triggeringActor: 'quentin' }],
    ['no actor', { actor: '', triggeringActor: '' }],
    ['a bot', { actor: 'github-actions[bot]', triggeringActor: 'github-actions[bot]' }],
  ];
  for (const [what, over] of refusals) {
    const w = world();
    const p = await prepareSetup(w.gh, KEY, run(over));
    assert.equal(p.outcome, 'refused', what);
    assert.equal(p.binding, null, what);
    assert.ok(!w.calls.some((c) => /contents|git\/ref/.test(c)), `${what}: nothing of the repository was read`);
  }
});

test('an administrator who is not a queue user verifies the environment only, and the report says the model probe was refused', async () => {
  const w = world();
  const none = await prepareSetup(w.gh, KEY, run({ allowUsage: false }));
  assert.equal(none.outcome, 'ready');
  assert.equal(none.usage, 'not-requested');
  const admin = await prepareSetup(w.gh, KEY, run({ actor: 'admin', triggeringActor: 'admin' }));
  assert.equal(admin.outcome, 'ready', 'dispatch permission still runs the environment');
  assert.equal(admin.usage, 'unauthorized');
  assert.equal((await prepareSetup(w.gh, KEY, run())).usage, 'authorized');
});

test('a paused factory refuses setup verification: the signed record and the captured variable both count', async () => {
  const first = renderControlRecord(KEY, 3, rec(1, null, false));
  const paused = world({ control: [rec(1, null, false), rec(2, recordHash(first), true)] });
  const p = await prepareSetup(paused.gh, KEY, run({ controlIssue: '3' }));
  assert.equal(p.outcome, 'paused');
  assert.equal(p.binding, null);
  const running = world({ control: [rec(1, null, false)] });
  assert.equal((await prepareSetup(running.gh, KEY, run({ controlIssue: '3' }))).outcome, 'ready');
  assert.equal((await prepareSetup(running.gh, KEY, run({ controlIssue: '3', paused: '1' }))).outcome, 'paused', 'the captured value adds protection');
  // A control that cannot be read is not "not paused": the job fails instead of verifying.
  const unreadable: Gh = { repo: running.gh.repo, call: async (m, p2, b) => (p2.includes('graphql') ? Promise.reject(new Error('boom')) : running.gh.call(m, p2, b)) };
  await assert.rejects(prepareSetup(unreadable, KEY, run({ controlIssue: '3' })), (err: unknown) => err instanceof ControlBlocked && err.reason === 'control-unreadable');
});

test('installed callers must all pin the running commit; a legacy install without the setup caller cannot run setup', async () => {
  assert.equal((await prepareSetup(world({ callers: { 'factory-router.yml': routerCaller('b'.repeat(40)) } }).gh, KEY, run())).outcome, 'pin-mismatch');
  assert.equal((await prepareSetup(world({ callers: { 'factory-setup.yml': setupCaller('b'.repeat(40)) } }).gh, KEY, run())).outcome, 'pin-mismatch', 'a setup caller pinned elsewhere');
  const legacy = await prepareSetup(world({ callers: { 'factory-setup.yml': null } }).gh, KEY, run());
  assert.equal(legacy.outcome, 'pin-mismatch');
  assert.match(legacy.reason, /factory-setup\.yml is missing.*upgrade/);
});

test('an invalid or missing configuration is a reported failure, with no environment to digest', async () => {
  for (const [what, config] of [['missing', null], ['not JSON', '{'], ['unknown version', { ...CONFIG, version: 9 }], ['unknown field', { ...CONFIG, surprise: 1 }], ['no test command', { ...CONFIG, commands: { install: 'npm ci' } }], ['an over-long model name', { ...CONFIG, models: { plan: `m${'a'.repeat(100)}` } }], ['an odd model name', { ...CONFIG, models: { build: 'claude sonnet' } }]] as const) {
    const p = await prepareSetup(world({ config }).gh, KEY, run());
    assert.equal(p.outcome, 'config-invalid', what);
    assert.equal(p.binding?.sourceSha, HEAD, what);
    assert.equal(p.binding?.environmentDigest, '', `${what}: an empty digest can never equal a real binding`);
    assert.deepEqual(p.binding?.models, [], what);
    assert.equal(p.usage, 'not-requested', `${what}: nothing is probed without a usable configuration`);
  }
});

// Version 2 promises a frozen install (spec section 5). Verifying a default branch whose install is not one must fail rather than
// report a readiness that every build, fix and verify run would reject, and it fails before anything is installed.
const V2 = (commands: Record<string, string>, more: Record<string, unknown> = {}) => ({ version: 2, roles: { queue: ['alice'] }, environment: { runtimes: { node: '22' }, commands: { test: 'npm test', ...commands }, ...more } });

test('a version-2 install that is not frozen fails verification with its own code, and nothing is run', async () => {
  for (const [what, install, more] of [
    ['npm install', 'npm install', {}],
    ['npm ci with another registry', 'npm ci --registry https://example.invalid', {}],
    ['unhashed pip', 'pip install -r requirements.txt', { runtimes: { python: '3.12' } }],
    ['another package manager', 'yarn install', {}],
  ] as const) {
    const p = await prepareSetup(world({ config: V2({ install }, more) }).gh, KEY, run({ allowUsage: true }));
    assert.equal(p.outcome, 'install-not-frozen', what);
    assert.match(p.reason, /^Dependency policy "unchanged": /, what);
    // The configuration is valid: the binding is the real one, so the report is verifiable against this commit.
    assert.equal(p.binding?.sourceSha, HEAD, what);
    assert.notEqual(p.binding?.environmentDigest, '', what);
    assert.ok(p.environment, what);
    assert.equal(p.usage, 'not-requested', `${what}: no model usage is spent on a configuration that already fails`);
    const out = setupOutputs(p);
    assert.equal(out.ready, 'false', `${what}: the environment job does not run`);
    assert.equal(out.probe, 'false', what);
    assert.equal(out.fixture, 'true', `${what}: there is a commit to bind the report to`);
    // The report: one failure, the factory's own, and no spurious "no result" for the jobs that were skipped.
    const r = buildSetupReport({ nonce: NONCE, runId: 77, runAttempt: 1, prepare: { outcome: 'install-not-frozen', binding: p.binding as SetupBinding, environment: p.environment, usage: 'not-requested' }, results: { environment: 'skipped', probe: 'skipped' }, jobs: [], fixture: { expected: 'f', actual: 'f' } });
    assert.deepEqual(codes(r), ['install-not-frozen'], what);
    assert.equal(r.environment, 'failed', what);
    assert.equal(r.failures[0]?.category, 'environment', what);
    assert.equal(r.failures[0]?.recoveryAction, 'fix-environment', what);
    assert.equal(r.failures[0]?.retryable, false, what);
    assert.equal(parseSetupReport(JSON.stringify(r)).failures[0]?.code, 'install-not-frozen', 'the CLI reads the code');
  }
  // A frozen version-2 install is ready, and version 1 keeps every install it had.
  assert.equal((await prepareSetup(world({ config: V2({ install: 'npm ci' }) }).gh, KEY, run())).outcome, 'ready');
  assert.equal((await prepareSetup(world({ config: V2({ install: 'pip install --require-hashes -r requirements.txt' }, { runtimes: { python: '3.12' } }) }).gh, KEY, run())).outcome, 'ready');
  assert.equal((await prepareSetup(world({ config: V2({}) }).gh, KEY, run())).outcome, 'ready', 'no install command, nothing to freeze');
  assert.equal((await prepareSetup(world({ config: { ...CONFIG, commands: { install: 'npm install', test: 'npm test' } } }).gh, KEY, run())).outcome, 'ready');
});

// ---- the report -------------------------------------------------------------------------------------------------------

const binding = (over: Partial<SetupBinding> = {}): SetupBinding => {
  const env = normalizeEnvironment(parseRepoConfig(CONFIG));
  return { repo: 'o/app', sourceSha: HEAD, factorySha: FACTORY, configDigest: 'a'.repeat(64), environmentDigest: environmentDigest(env), models: ['claude-opus-5-5', 'claude-sonnet-5-5'], credentialUpdatedAt: null, ...over };
};
const job = (name: string, conclusion: string | null, failedStep?: string): Job => ({ name, conclusion, status: 'completed', steps: [{ name: 'Set up job', conclusion: 'success' }, ...(failedStep ? [{ name: failedStep, conclusion: 'failure' }] : [])] });
const envJob = (failedStep?: string) => job('setup / environment', failedStep ? 'failure' : 'success', failedStep);
const probeJob = (model: string, failedStep?: string, conclusion = failedStep ? 'failure' : 'success') => job(`setup / probe (${model})`, conclusion, failedStep);
const OPUS = 'claude-opus-5-5';
const SONNET = 'claude-sonnet-5-5';

const input = (over: Partial<ReportInput> = {}): ReportInput => {
  const fixture = setupFixture({ nonce: NONCE, runId: 77, runAttempt: 1, sourceSha: HEAD });
  return {
    nonce: NONCE,
    runId: 77,
    runAttempt: 1,
    prepare: { outcome: 'ready', binding: binding(), environment: normalizeEnvironment(parseRepoConfig(CONFIG)), usage: 'authorized' },
    results: { environment: 'success', probe: 'success' },
    jobs: [envJob(), probeJob(OPUS), probeJob(SONNET)],
    fixture: { expected: fixture, actual: fixture },
    ...over,
  };
};
const codes = (r: { failures: { code: string }[] }) => r.failures.map((f) => f.code);

test('a run whose jobs all passed reports passed everywhere, bound to what prepare resolved', () => {
  const r = buildSetupReport(input());
  assert.deepEqual({ environment: r.environment, models: r.models, artifact: r.artifact }, { environment: 'passed', models: 'passed', artifact: 'passed' });
  assert.deepEqual(r.failures, []);
  assert.equal(r.version, 1);
  assert.equal(r.nonce, NONCE);
  assert.equal(r.runId, 77);
  assert.equal(r.runAttempt, 1);
  assert.deepEqual(r.binding, binding());
  // v1 normalizes to the legacy form; its install is `npm ci`, which is not a pip install, so no warning is raised.
  assert.deepEqual(r.warnings, []);
});

test('without an authorized opt-in the models are skipped, never passed', () => {
  const noOptIn = buildSetupReport(input({ prepare: { ...input().prepare, usage: 'not-requested' }, results: { environment: 'success', probe: 'skipped' }, jobs: [envJob()] }));
  assert.equal(noOptIn.models, 'skipped');
  assert.deepEqual(noOptIn.failures, [], 'an environment-only run is partial, not failed');
  assert.ok(noOptIn.warnings.some((w) => /model access was not verified/i.test(w)));
  const refused = buildSetupReport(input({ prepare: { ...input().prepare, usage: 'unauthorized' }, results: { environment: 'success', probe: 'skipped' }, jobs: [envJob()] }));
  assert.equal(refused.models, 'skipped');
  assert.deepEqual(codes(refused), ['probe-unauthorized']);
  assert.equal(refused.failures[0]?.category, 'authentication');
});

test('an unpinned legacy pip install passes with a warning that it is not reproducible', () => {
  const pip = normalizeEnvironment(parseRepoConfig({ ...CONFIG, toolchain: { python: '3.12' }, commands: { install: 'pip install -r requirements.txt', test: 'pytest' } }));
  const r = buildSetupReport(input({ prepare: { ...input().prepare, environment: pip, binding: binding({ environmentDigest: environmentDigest(pip) }) } }));
  assert.equal(r.environment, 'passed');
  assert.ok(r.warnings.some((w) => /not reproducible/.test(w)), r.warnings.join('|'));
});

test('every failure maps to a category and a recovery action the factory wrote', () => {
  const cases: [string, Partial<ReportInput>, string, string][] = [
    ['invalid configuration', { prepare: { outcome: 'config-invalid', binding: binding({ environmentDigest: '', models: [] }), environment: null, usage: 'not-requested' }, results: { environment: 'skipped', probe: 'skipped' }, jobs: [] }, 'config-invalid', 'environment'],
    ['install failed', { results: { environment: 'failure', probe: 'success' }, jobs: [envJob(S.install), probeJob(OPUS), probeJob(SONNET)] }, 'install', 'environment'],
    ['the baseline tests fail', { results: { environment: 'failure', probe: 'success' }, jobs: [envJob(S.test), probeJob(OPUS), probeJob(SONNET)] }, 'tests-failed', 'tests'],
    ['the baseline lint fails', { results: { environment: 'failure', probe: 'success' }, jobs: [envJob(S.lint), probeJob(OPUS), probeJob(SONNET)] }, 'lint-failed', 'tests'],
    ['the runtime cannot be set up', { results: { environment: 'failure', probe: 'success' }, jobs: [envJob(S.setupNode), probeJob(OPUS), probeJob(SONNET)] }, 'runtime-setup', 'environment'],
    ['the environment job timed out', { results: { environment: 'cancelled', probe: 'success' }, jobs: [job('setup / environment', 'cancelled'), probeJob(OPUS), probeJob(SONNET)] }, 'environment-timeout', 'environment'],
    ['an unnamed step failed', { results: { environment: 'failure', probe: 'success' }, jobs: [envJob('Something else'), probeJob(OPUS), probeJob(SONNET)] }, 'step-failed', 'unknown'],
    ['the credential is missing', { results: { environment: 'success', probe: 'failure' }, jobs: [envJob(), probeJob(OPUS, SETUP_STEPS.credentialMissing), probeJob(SONNET, SETUP_STEPS.credentialMissing)] }, 'credential-missing', 'authentication'],
    ['the credential is refused', { results: { environment: 'success', probe: 'failure' }, jobs: [envJob(), probeJob(OPUS, CREDENTIAL_STEP), probeJob(SONNET)] }, 'credential-refused', 'authentication'],
    ['the usage limit', { results: { environment: 'success', probe: 'failure' }, jobs: [envJob(), probeJob(OPUS, LIMIT_STEP), probeJob(SONNET)] }, 'usage-limit', 'infrastructure'],
    ['a model is unavailable', { results: { environment: 'success', probe: 'failure' }, jobs: [envJob(), probeJob(OPUS), probeJob(SONNET, SETUP_STEPS.modelUnavailable)] }, 'model-unavailable', 'environment'],
    ['a probe timed out', { results: { environment: 'success', probe: 'cancelled' }, jobs: [envJob(), probeJob(OPUS), probeJob(SONNET, undefined, 'cancelled')] }, 'probe-timeout', 'infrastructure'],
    ['the probe step failed for another reason', { results: { environment: 'success', probe: 'failure' }, jobs: [envJob(), probeJob(OPUS, SETUP_STEPS.probe), probeJob(SONNET)] }, 'probe-failed', 'unknown'],
    ['a probe failed with no step to name', { results: { environment: 'success', probe: 'failure' }, jobs: [envJob()] }, 'no-result', 'unknown'],
    ['the probe was skipped though authorized', { results: { environment: 'success', probe: 'skipped' }, jobs: [envJob()] }, 'no-result', 'unknown'],
  ];
  for (const [what, over, code, category] of cases) {
    const r = buildSetupReport(input(over));
    assert.ok(codes(r).includes(code), `${what}: ${codes(r).join(',')}`);
    const f = r.failures.find((x) => x.code === code);
    assert.equal(f?.category, category, what);
    assert.equal(f?.stage, 'setup');
    assert.equal(f?.attempt, NONCE, 'the nonce is the attempt');
    assert.equal(f?.runId, 77);
    assert.equal(f?.sourceSha, HEAD);
    assert.ok(f && (RECOVERY_ACTIONS as readonly string[]).includes(f.recoveryAction), what);
    assert.ok(f && f.summary.length > 0 && f.summary.length <= 200 && !/[<>`]/.test(f.summary), what);
    assert.equal(f?.retryable, false, 'nothing here runs again by itself');
    // A failed run is never a pass on any axis it could not show.
    assert.ok(r.environment === 'failed' || r.models === 'failed' || r.models === 'skipped' || r.artifact === 'failed', what);
  }
});

test('a model that fails is named by the failure, and one failure per step and model is reported', () => {
  const r = buildSetupReport(input({ results: { environment: 'success', probe: 'failure' }, jobs: [envJob(), probeJob(OPUS, CREDENTIAL_STEP), probeJob(SONNET, CREDENTIAL_STEP)] }));
  assert.equal(r.models, 'failed');
  assert.deepEqual(r.failures.map((f) => f.failedStep), [`${CREDENTIAL_STEP} (${OPUS})`, `${CREDENTIAL_STEP} (${SONNET})`]);
});

test('a missing or wrong transferred fixture fails validation, whatever else passed', () => {
  const good = setupFixture({ nonce: NONCE, runId: 77, runAttempt: 1, sourceSha: HEAD });
  const other = (over: Partial<Parameters<typeof setupFixture>[0]>) => setupFixture({ nonce: NONCE, runId: 77, runAttempt: 1, sourceSha: HEAD, ...over });
  for (const [what, actual] of [['missing', null], ['empty', ''], ['another run\'s', other({ runId: 78 })], ['another commit\'s', other({ sourceSha: MOVED })], ['another nonce\'s', other({ nonce: 'f'.repeat(32) })], ['a forged success', JSON.stringify({ artifact: 'passed' })], ['padded', `${good}\n`]] as const) {
    const r = buildSetupReport(input({ fixture: { expected: good, actual } }));
    assert.equal(r.artifact, 'failed', what);
    assert.deepEqual(codes(r), ['artifact-invalid'], what);
    assert.equal(r.environment, 'passed', `${what}: the other axes are reported as they are`);
  }
  assert.equal(buildSetupReport(input({ fixture: { expected: good, actual: good } })).artifact, 'passed');
});

test('results come from trusted job outcomes: a sandbox writing success JSON changes nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'setup-report-'));
  const fixtureDir = join(dir, 'fixture');
  const out = join(dir, 'out');
  mkdirSync(fixtureDir);
  mkdirSync(out);
  const fixture = setupFixture({ nonce: NONCE, runId: 77, runAttempt: 1, sourceSha: HEAD });
  writeFileSync(join(fixtureDir, 'fixture.json'), fixture);
  // What a command in the environment job could write anywhere a later job might look: all of it claims success.
  const forged = JSON.stringify({ version: 1, environment: 'passed', models: 'passed', artifact: 'passed', failures: [] });
  for (const where of [fixtureDir, out, dir]) for (const name of ['setup-report.json', 'environment-report.json', 'report.json', 'result.json']) writeFileSync(join(where, name), forged);
  const env = {
    GITHUB_REPOSITORY: 'o/app',
    GITHUB_RUN_ID: '77',
    GITHUB_RUN_ATTEMPT: '1',
    FACTORY_NONCE: NONCE,
    FACTORY_SHA: FACTORY,
    FACTORY_REPORT_DIR: out,
    FACTORY_FIXTURE_DIR: fixtureDir,
    FACTORY_SETUP_OUTCOME: 'ready',
    FACTORY_SETUP_USAGE: 'authorized',
    FACTORY_SETUP_SOURCE_SHA: HEAD,
    FACTORY_SETUP_CONFIG_DIGEST: 'a'.repeat(64),
    FACTORY_SETUP_ENVIRONMENT: canonicalJson(normalizeEnvironment(parseRepoConfig(CONFIG))),
    FACTORY_SETUP_ENVIRONMENT_DIGEST: environmentDigest(normalizeEnvironment(parseRepoConfig(CONFIG))),
    FACTORY_SETUP_MODELS: JSON.stringify([OPUS, SONNET]),
    FACTORY_SETUP_CREDENTIAL_UPDATED_AT: '',
    FACTORY_SETUP_PREPARE_ATTEMPT: '1',
    FACTORY_SETUP_ENVIRONMENT_RESULT: 'failure',
    FACTORY_SETUP_PROBE_RESULT: 'success',
  };
  // The default branch moves while the run is in flight: the report keeps the commit prepare resolved and never asks again.
  const w = world();
  w.move();
  const jobs: Job[] = [envJob(S.test), probeJob(OPUS), probeJob(SONNET)];
  const gh: Gh = { repo: 'o/app', call: async (m, p, b) => (p.includes('/actions/runs/77/jobs') ? { jobs: jobs.map((j) => ({ name: j.name, conclusion: j.conclusion, status: j.status, steps: j.steps })) } : w.gh.call(m, p, b)) };
  const { report, passed } = await runReport(env, gh);
  assert.equal(passed, false);
  assert.equal(report.environment, 'failed', 'the forged files said passed');
  assert.deepEqual(codes(report), ['tests-failed']);
  assert.equal(report.binding.sourceSha, HEAD, 'the head moved after prepare; the evidence is for the commit that was run');
  assert.equal(w.calls.filter((c) => /git\/ref\/heads/.test(c)).length, 0, 'the report never resolves the branch again');
  const written = parseSetupReport(readFileSync(join(out, 'setup-report.json'), 'utf8'));
  assert.deepEqual(written, report);
  // The same inputs with the jobs passing give a pass; only the jobs made the difference.
  jobs[0] = envJob();
  const ok = await runReport({ ...env, FACTORY_SETUP_ENVIRONMENT_RESULT: 'success' }, gh);
  assert.equal(ok.passed, true);
  assert.equal(ok.report.environment, 'passed');
});

test('a prepared environment that does not match its digest is refused, not reported', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'setup-report-'));
  const env = normalizeEnvironment(parseRepoConfig(CONFIG));
  const base = {
    GITHUB_REPOSITORY: 'o/app',
    GITHUB_RUN_ID: '77',
    GITHUB_RUN_ATTEMPT: '1',
    FACTORY_NONCE: NONCE,
    FACTORY_SHA: FACTORY,
    FACTORY_REPORT_DIR: dir,
    FACTORY_FIXTURE_DIR: dir,
    FACTORY_SETUP_OUTCOME: 'ready',
    FACTORY_SETUP_USAGE: 'not-requested',
    FACTORY_SETUP_SOURCE_SHA: HEAD,
    FACTORY_SETUP_CONFIG_DIGEST: 'a'.repeat(64),
    FACTORY_SETUP_ENVIRONMENT: canonicalJson(env),
    FACTORY_SETUP_ENVIRONMENT_DIGEST: 'e'.repeat(64),
    FACTORY_SETUP_MODELS: '[]',
    FACTORY_SETUP_CREDENTIAL_UPDATED_AT: '',
    FACTORY_SETUP_PREPARE_ATTEMPT: '1',
    FACTORY_SETUP_ENVIRONMENT_RESULT: 'success',
    FACTORY_SETUP_PROBE_RESULT: 'skipped',
  };
  const gh: Gh = { repo: 'o/app', call: async () => ({ jobs: [] }) };
  await assert.rejects(runReport(base, gh), /digest/);
  await assert.rejects(runReport({ ...base, FACTORY_SETUP_ENVIRONMENT_DIGEST: environmentDigest(env), FACTORY_SETUP_SOURCE_SHA: 'main' }, gh), /source/);
  await assert.rejects(runReport({ ...base, FACTORY_SETUP_ENVIRONMENT_DIGEST: environmentDigest(env), FACTORY_SETUP_ENVIRONMENT_RESULT: 'maybe' }, gh), /result/);
});

// ---- the CLI's reader -------------------------------------------------------------------------------------------------

test('a report is read back strictly: unknown fields, versions and inconsistent claims are refused', () => {
  const good = buildSetupReport(input({ results: { environment: 'failure', probe: 'success' }, jobs: [envJob(S.install), probeJob(OPUS), probeJob(SONNET)] }));
  assert.deepEqual(parseSetupReport(JSON.stringify(good)), good);
  const mutate = (f: (r: Record<string, unknown>) => void) => {
    const copy = JSON.parse(JSON.stringify(good)) as Record<string, unknown>;
    f(copy);
    return JSON.stringify(copy);
  };
  const bad: [string, string][] = [
    ['an unknown field', mutate((r) => { r.extra = 1; })],
    ['version 2', mutate((r) => { r.version = 2; })],
    ['a bad nonce', mutate((r) => { r.nonce = 'xyz'; })],
    ['an unknown status', mutate((r) => { r.environment = 'ok'; })],
    ['a stage of another workflow', mutate((r) => { (r.failures as Record<string, unknown>[])[0]!.stage = 'build'; })],
    ['an unknown recovery action', mutate((r) => { (r.failures as Record<string, unknown>[])[0]!.recoveryAction = 'rm -rf'; })],
    ['a binding without a sha', mutate((r) => { (r.binding as Record<string, unknown>).sourceSha = 'main'; })],
    ['an unknown binding field', mutate((r) => { (r.binding as Record<string, unknown>).extra = 1; })],
    ['a failed axis without a failure', mutate((r) => { r.failures = []; })],
    ['a failure on an all-passed report', mutate((r) => { r.environment = 'passed'; r.artifact = 'passed'; r.models = 'passed'; })],
    ['not JSON', '{'],
    ['an array', '[]'],
    ['too large', JSON.stringify({ ...good, warnings: ['x'.repeat(600_000)] })],
  ];
  for (const [what, text] of bad) assert.throws(() => parseSetupReport(text), /setup report/, what);
});

test('setup-main runs as an entry point however it is reached: through a symlink or a path with a space', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'setup-main-'));
  const linked = join(dir, 'with space');
  symlinkSync(join(root, 'router'), linked);
  // With no token the entry fails at once. A guard comparing import.meta.url with argv[1] as strings would skip main() and
  // exit 0, which a workflow step would read as a pass.
  for (const script of [join(linked, 'setup-main.ts'), join(root, 'router', '..', 'router', 'setup-main.ts')]) {
    const r = spawnSync(process.execPath, ['--no-warnings', script, 'prepare'], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
    assert.equal(r.status, 1, `${script}: ${r.stderr}`);
    assert.match(r.stderr, /GITHUB_TOKEN is not set/);
  }
  assert.doesNotMatch(readFileSync(join(root, 'router', 'setup-main.ts'), 'utf8'), /import\.meta\.url === /, 'the naive guard');
});
