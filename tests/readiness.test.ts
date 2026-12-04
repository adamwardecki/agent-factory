import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { adviceFor, EVIDENCE_MAX_AGE_MS, evaluateReadiness, type Readiness, type ReadinessInput } from '../cli/readiness.ts';
import { SETUP_REPORT_VERSION, type SetupBinding, type SetupFailure, type SetupReport } from '../router/setup-verification.ts';

const NOW = new Date('2026-12-03T12:00:00.000Z');
const iso = (msBefore: number) => new Date(NOW.getTime() - msBefore).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;

export const BINDING: SetupBinding = {
  repo: 'o/app',
  sourceSha: 'c'.repeat(40),
  factorySha: 'a'.repeat(40),
  configDigest: 'd'.repeat(64),
  environmentDigest: 'e'.repeat(64),
  models: ['claude-sonnet-4-5'],
  credentialUpdatedAt: '2026-12-01T08:00:00Z',
};

const failure = (code: string, step = 'Probe the model'): SetupFailure => ({
  version: 1,
  stage: 'setup',
  attempt: '1'.repeat(32),
  runId: 77,
  runAttempt: 1,
  sourceSha: BINDING.sourceSha,
  status: 'failed',
  category: 'environment',
  code,
  failedStep: step,
  retryable: false,
  summary: 'x',
  recoveryAction: 'fix-environment',
});

const report = (over: Partial<SetupReport> = {}, binding: Partial<SetupBinding> = {}): SetupReport => ({
  version: SETUP_REPORT_VERSION,
  nonce: '1'.repeat(32),
  runId: 77,
  runAttempt: 1,
  // The workflow's own report never carries the credential's timestamp (it cannot read it).
  binding: { ...BINDING, credentialUpdatedAt: null, ...binding },
  environment: 'passed',
  models: 'passed',
  artifact: 'passed',
  failures: [],
  warnings: [],
  ...over,
});

const input = (over: Partial<ReadinessInput> = {}): ReadinessInput => ({
  installationPending: false,
  configErrors: [],
  credentialPresent: true,
  paused: false,
  dryRun: true,
  binding: BINDING,
  report: report(),
  reportCompletedAt: iso(10 * MIN),
  // The run began a little before it finished, after the credential last changed.
  reportStartedAt: iso(20 * MIN),
  artifactAvailable: true,
  now: NOW,
  ...over,
});

const is = (over: Partial<ReadinessInput>, want: Readiness, why = '') => assert.equal(evaluateReadiness(input(over)), want, why);

test('every readiness state is reachable, from the first blocker to the last', () => {
  is({}, 'ready-dry-run');
  is({ dryRun: false }, 'ready-active');
  is({ installationPending: true }, 'installation-pending');
  is({ configErrors: ['factory.json: bad'] }, 'configuration-invalid');
  is({ credentialPresent: false }, 'credentials-missing');
  is({ report: null, reportCompletedAt: null }, 'verification-required');
  is({ report: report({ models: 'skipped' }) }, 'verification-partial');
  is({ report: report({ environment: 'failed', failures: [failure('tests-failed', 'Test')] }) }, 'verification-failed');
  is({ paused: true }, 'paused');
});

test('blockers are reported in order: the installation, then the configuration, then a pause, then the credential', () => {
  is({ installationPending: true, configErrors: ['x'], paused: true, credentialPresent: false }, 'installation-pending');
  is({ configErrors: ['x'], paused: true, credentialPresent: false }, 'configuration-invalid');
  is({ paused: true, credentialPresent: false }, 'paused');
  is({ credentialPresent: false }, 'credentials-missing');
});

test('a paused factory is paused even with perfect evidence, and never ready', () => {
  is({ paused: true, dryRun: false }, 'paused');
  is({ paused: true, report: null, reportCompletedAt: null }, 'paused');
});

test('an invalid configuration (an empty digest) is never ready, whatever else is true', () => {
  is({ binding: { ...BINDING, configDigest: '' } }, 'configuration-invalid');
  is({ binding: { ...BINDING, environmentDigest: '' } }, 'configuration-invalid');
});

test('old head cannot certify new head', () => {
  const staleHead = input({ binding: { ...BINDING, sourceSha: 'f'.repeat(40) } });
  assert.equal(evaluateReadiness(staleHead), 'verification-required');
});

test('a report for another binding is stale, field by field', () => {
  for (const [field, value] of [
    ['repo', 'o/other'],
    ['sourceSha', 'f'.repeat(40)],
    ['factorySha', 'f'.repeat(40)],
    ['configDigest', 'f'.repeat(64)],
    ['environmentDigest', 'f'.repeat(64)],
    ['models', ['claude-opus-4-5']],
  ] as const) {
    is({ report: report({}, { [field]: value }) }, 'verification-required', field);
  }
});

test('a report that failed for another head is not a failure of this one: it is stale', () => {
  const old = report({ environment: 'failed', failures: [failure('tests-failed', 'Test')] }, { sourceSha: 'f'.repeat(40) });
  is({ report: old }, 'verification-required');
});

test('a changed model set invalidates the evidence, in either direction and in any order', () => {
  is({ binding: { ...BINDING, models: ['claude-sonnet-4-5', 'claude-opus-4-5'] } }, 'verification-required');
  is({ binding: { ...BINDING, models: [] } }, 'verification-required');
  // The same set is the same set, however it was ordered when it was written.
  is({ binding: { ...BINDING, models: ['b', 'a'] }, report: report({}, { models: ['a', 'b'] }) }, 'ready-dry-run');
});

test('missing or expired evidence means verification required', () => {
  is({ artifactAvailable: false }, 'verification-required', 'Actions no longer retains it');
  is({ reportCompletedAt: null }, 'verification-required');
  is({ reportCompletedAt: 'not a date' }, 'verification-required');
  is({ reportCompletedAt: iso(EVIDENCE_MAX_AGE_MS - MIN) }, 'ready-dry-run', 'just inside the day');
  is({ reportCompletedAt: iso(EVIDENCE_MAX_AGE_MS + MIN) }, 'verification-required', 'just past it');
  is({ reportCompletedAt: iso(-10 * MIN) }, 'verification-required', 'completed in the future');
});

test('the evidence age limit is a day', () => {
  assert.equal(EVIDENCE_MAX_AGE_MS, 24 * HOUR);
});

test('an unavailable credential timestamp is partial evidence, never an invented epoch', () => {
  // Nothing says when the credential last changed, on either side.
  is({ binding: { ...BINDING, credentialUpdatedAt: null } }, 'verification-partial');
  // The CLI knows it, but the run is not known to have started after it: the two are not compared as equal.
  is({ reportStartedAt: null }, 'verification-partial');
  is({ reportStartedAt: undefined }, 'verification-partial');
  is({ reportStartedAt: 'not a date' }, 'verification-partial');
  // The report has one and the CLI cannot read the credential's: it cannot compare either.
  is({ binding: { ...BINDING, credentialUpdatedAt: null }, report: report({}, { credentialUpdatedAt: BINDING.credentialUpdatedAt }) }, 'verification-partial');
});

test('a credential that last changed before the probe began is the credential the probe used', () => {
  is({ binding: { ...BINDING, credentialUpdatedAt: iso(3 * HOUR) }, reportStartedAt: iso(20 * MIN) }, 'ready-dry-run');
  // At the very start counts: the secret was written before the job read it.
  is({ binding: { ...BINDING, credentialUpdatedAt: iso(20 * MIN) }, reportStartedAt: iso(20 * MIN) }, 'ready-dry-run');
});

test('a credential changed after the probe began invalidates it', () => {
  is({ binding: { ...BINDING, credentialUpdatedAt: iso(5 * MIN) }, reportStartedAt: iso(20 * MIN) }, 'verification-required');
});

test('when the workflow did observe the timestamp, it must equal the CLI\'s', () => {
  const seen = report({}, { credentialUpdatedAt: '2026-12-01T08:00:00Z' });
  is({ report: seen }, 'ready-dry-run');
  is({ report: seen, binding: { ...BINDING, credentialUpdatedAt: '2026-12-02T08:00:00Z' } }, 'verification-required');
});

test('a credential timestamp does not matter to a run that never used the credential', () => {
  is({ report: report({ models: 'skipped' }), binding: { ...BINDING, credentialUpdatedAt: iso(5 * MIN) } }, 'verification-partial');
});

test('a partial environment-only success is partial, not ready', () => {
  const only = report({ models: 'skipped', warnings: ['Model access was not verified: this run did not opt in to model usage (allow_model_usage).'] });
  is({ report: only }, 'verification-partial');
  is({ report: only, dryRun: false }, 'verification-partial');
});

test('a report whose only failure is an unauthorized probe is partial: the environment passed, the models were not asked', () => {
  const unauthorized = report({ models: 'skipped', failures: [failure('probe-unauthorized', 'Authorize the model probe')] });
  is({ report: unauthorized }, 'verification-partial');
});

test('any failed axis is a verification failure', () => {
  is({ report: report({ environment: 'failed', failures: [failure('tests-failed', 'Test')] }) }, 'verification-failed');
  is({ report: report({ models: 'failed', failures: [failure('model-unavailable')] }) }, 'verification-failed');
  is({ report: report({ artifact: 'failed', failures: [failure('artifact-invalid', 'Transfer the fixture')] }) }, 'verification-failed');
  is({ report: report({ environment: 'failed', models: 'skipped', failures: [failure('config-invalid', 'Prepare the setup run')] }) }, 'verification-failed');
});

test('a failure listed beside passing axes is never ready', () => {
  is({ report: report({ failures: [failure('step-failed')] }) }, 'verification-partial');
});

test('stale onboarding evidence is a diagnostic for the CLI only: nothing the workflows run reads the readiness code', () => {
  const sources = (dir: string): [string, string][] => readdirSync(new URL(`../${dir}/`, import.meta.url)).filter((f) => f.endsWith('.ts')).map((f) => [`${dir}/${f}`, readFileSync(new URL(`../${dir}/${f}`, import.meta.url), 'utf8')]);
  // cli/entry.ts is the one exception: a leaf that only says whether a script is the entry point, and has no CLI logic.
  for (const [name, src] of sources('router'))
    assert.doesNotMatch(src.replace("from '../cli/entry.ts'", ''), /from '\.\.\/cli\//, `${name} must not import the CLI`);
  for (const [name, src] of [...sources('router'), ...sources('scripts')]) assert.doesNotMatch(src, /readiness\.ts|verify-setup\.ts/, `${name} must not read readiness`);
});

test('advice says what to do next, and only a verified dry run offers activation', () => {
  const ctx = { repo: 'o/app', dryRun: true, command: 'factory' };
  const all: Readiness[] = ['installation-pending', 'configuration-invalid', 'credentials-missing', 'verification-required', 'verification-partial', 'verification-failed', 'ready-dry-run', 'ready-active', 'paused'];
  for (const r of all) {
    const text = adviceFor(r, ctx).join('\n');
    assert.ok(text.length > 0, r);
    assert.equal(/FACTORY_DRY_RUN --body 0/.test(text), r === 'ready-dry-run', `${r}: activation is offered only when verified and in dry run`);
  }
  assert.match(adviceFor('verification-required', ctx).join('\n'), /factory verify-setup --repo o\/app/);
  assert.match(adviceFor('verification-partial', ctx).join('\n'), /--allow-model-usage/);
});

test('upgrade ordering: a paused live factory is set to dry run first, resumed into it, verified, and only then activated', () => {
  const live = adviceFor('paused', { repo: 'o/app', dryRun: false, command: 'factory' }).join('\n');
  const order = [/FACTORY_DRY_RUN --body 1/, /resume/, /verify-setup/, /activat/];
  let at = -1;
  for (const step of order) {
    const found = live.search(step);
    assert.ok(found > at, `${step} comes after the step before it in:\n${live}`);
    at = found;
  }
  assert.match(live, /never restored automatically|not restored automatically/i);
  // Already in dry run: nothing to set, and resuming stays in it.
  const dry = adviceFor('paused', { repo: 'o/app', dryRun: true, command: 'factory' }).join('\n');
  assert.doesNotMatch(dry, /FACTORY_DRY_RUN --body 1/);
  assert.match(dry, /resume/);
});
