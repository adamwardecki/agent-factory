import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { applyInstall } from '../cli/apply-install.ts';
import { doctor } from '../cli/doctor.ts';
import { manualPolicySteps, POLICY_NAME, policyBody, ROUTER_EVENTS, ROUTER_PATH, readEventPolicy } from '../cli/event-policy.ts';
import { inspectRepository } from '../cli/inspect.ts';
import { planInstall } from '../cli/install-plan.ts';
import { factoryWith, installed, messages, PIN, resolvedRelease } from './cli-fixtures.ts';
import { type Fake, fake, fakeRepo } from './fake-github.ts';

const opts = { factoryRef: PIN, sweep: '*/30 * * * *', queue: ['alice'], node: '24.x', python: null, install: 'npm ci', test: 'npm test', lint: null, typecheck: null };
const publicRepo = (policies?: Record<string, unknown>[] | 'refused'): Fake =>
  fake(fakeRepo({ visibility: 'public', workflow: { default_workflow_permissions: 'read', can_approve_pull_request_reviews: true }, ...(policies === undefined ? {} : { policies }) }), factoryWith());
const policy = (id: number, events: string[], include = [ROUTER_PATH]) => ({ id, name: `p${id}`, enforcement: 'active', conditions: { workflow_path: { include, exclude: [] } }, rules: [{ type: 'restrict_action_events', parameters: { allowed_events: events } }] });

test('the policy allows exactly the router caller\'s triggers', () => {
  const on = /^on:\n([\s\S]*?)\n\S/m.exec(readFileSync(new URL('../templates/factory-router.yml', import.meta.url), 'utf8'))?.[1] ?? '';
  const triggers = [...on.matchAll(/^ {2}([a-z_]+):/gm)].map((m) => m[1]);
  assert.deepEqual([...triggers].sort(), [...ROUTER_EVENTS].sort());
  assert.deepEqual(policyBody().rules[0]?.parameters.allowed_events, [...ROUTER_EVENTS]);
  assert.deepEqual(policyBody().conditions.workflow_path.include, ['.github/workflows/factory-router.yml']);
});

test('readEventPolicy: private is not needed; public needs a policy listing every router event', async () => {
  assert.deepEqual(await readEventPolicy(fake(fakeRepo(), factoryWith()).host.gh), { state: 'not-needed' });
  assert.deepEqual(await readEventPolicy(publicRepo().host.gh), { state: 'missing', blocking: [] });
  assert.deepEqual(await readEventPolicy(publicRepo([policy(1, [...ROUTER_EVENTS])]).host.gh), { state: 'allowed', name: 'p1' });
  // An allowlist that leaves a router event out blocks it, wherever it comes from.
  assert.deepEqual(await readEventPolicy(publicRepo([policy(1, ['pull_request_target'])]).host.gh), { state: 'missing', blocking: ['p1'] });
  // A policy for other workflows does not reach the router.
  assert.deepEqual(await readEventPolicy(publicRepo([policy(1, ['push'], ['.github/workflows/ci.yml'])]).host.gh), { state: 'missing', blocking: [] });
  assert.equal((await readEventPolicy(publicRepo('refused').host.gh)).state, 'unreadable');
});

test('init creates the policy on a public repository, and only there', async () => {
  const f = publicRepo();
  const plan = planInstall(await inspectRepository(f.host), opts, resolvedRelease());
  assert.ok(plan.operations.some((o) => o.kind === 'event-policy'));
  const r = await applyInstall(f.host, plan);
  assert.equal(r.status, 'done', r.error);
  assert.ok(r.done.includes(`created the Actions event policy "${POLICY_NAME}"`));
  assert.equal((await readEventPolicy(f.host.gh)).state, 'allowed');
  const priv = fake(fakeRepo(), factoryWith());
  assert.ok(!planInstall(await inspectRepository(priv.host), opts, resolvedRelease()).operations.some((o) => o.kind === 'event-policy'));
});

test('a refused policy does not stop the install: the manual steps become a next step', async () => {
  const f = publicRepo([]);
  const plan = planInstall(await inspectRepository(f.host), opts, resolvedRelease());
  const gh = f.host.gh.call;
  f.host.gh.call = async (m, p, b) => (m === 'POST' && p.endsWith('/actions/policies') ? Promise.reject(new (await import('../router/github.ts')).GitHubError('POST policies: 403 Resource not accessible', 403)) : gh(m, p, b));
  const r = await applyInstall(f.host, plan);
  assert.equal(r.status, 'done', r.error);
  assert.ok(r.pr !== null, 'the install PR was still opened');
  const step = r.nextSteps.find((n) => n.key === 'event-policy')?.text ?? '';
  assert.match(step, /GitHub refused the event policy/);
  assert.match(step, /https:\/\/github\.com\/o\/app\/settings\/actions/);
  assert.match(step, /pull_request_target/);
});

test('policies that cannot be read: the plan warns and gives the manual steps', async () => {
  const plan = planInstall(await inspectRepository(publicRepo('refused').host), opts, resolvedRelease());
  assert.ok(!plan.operations.some((o) => o.kind === 'event-policy'));
  assert.match(plan.nextSteps.find((n) => n.key === 'event-policy')?.text ?? '', /settings\/actions/);
});

test('doctor warns on a public repository without the policy, with the manual steps', async () => {
  const missing = await doctor(installed((r) => { r.visibility = 'public'; }).host);
  assert.match(messages(missing, 'warning'), /GitHub blocks pull_request_target on public repositories.*init creates the policy; or by hand: In the browser/);
  const allowed = await doctor(installed((r) => { r.visibility = 'public'; r.policies = [policy(1, [...ROUTER_EVENTS])]; }).host);
  assert.doesNotMatch(messages(allowed), /event polic/);
});

test('the manual steps name the page, the workflow and every event', () => {
  const text = manualPolicySteps('o/app').join('\n');
  assert.match(text, /https:\/\/github\.com\/o\/app\/settings\/actions/);
  assert.match(text, /\.github\/workflows\/factory-router\.yml/);
  for (const e of ROUTER_EVENTS) assert.ok(text.includes(e), e);
});
