// The router's entry, end to end over the in-memory GitHub: paused, it reads and processes an authorized /stop and
// writes nothing else; unpaused, it works as before behind its guards.

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { ROUTER_LOGIN } from '../router/config.ts';
import { type ControlRecord, recordHash, renderControlRecord } from '../router/control-record.ts';
import type { Gh } from '../router/github.ts';
import { main } from '../router/main.ts';
import { type FactoryState, parseState } from '../router/markers.ts';
import { verify } from '../router/sign.ts';
import { ISSUE, KEY, SHA, state, type World, world } from './guard-fixtures.ts';

const REPO = 'o/app';
const CONTROL = 3;
const FACTORY_JSON = JSON.stringify({ version: 1, roles: { queue: ['alice'] }, commands: { test: 'true' } });
const COMMENTS = `POST /repos/${REPO}/issues/${ISSUE}/comments`;
// The state comment already exists, so a save edits it.
const STATE_EDIT = `PATCH /repos/${REPO}/issues/comments/1`;
const LABELS = `POST /repos/${REPO}/issues/${ISSUE}/labels`;
const CANCEL = `POST /repos/${REPO}/actions/runs/900/cancel`;
const DISPATCH = `POST /repos/${REPO}/actions/workflows/factory-stage.yml/dispatches`;
const unlabel = (label: string) => `DELETE /repos/${REPO}/issues/${ISSUE}/labels/${encodeURIComponent(label)}`;

const record = (rev: number, prev: string | null, paused: boolean): ControlRecord => ({ version: 1, rev, prev, paused, actor: 'alice', at: '2026-11-10T08:00:00.000Z' });

// A repository with the factory's config, the issues' labels the loader reads, and a control issue holding the records.
function repo(st: FactoryState | null = state('building'), labels = ['agent:building'], control: 'none' | 'resumed' | 'paused' = 'paused'): World & { gh: Gh } {
  const w = world(st);
  w.f.repo.branches.get('main')?.set('.github/factory.json', FACTORY_JSON);
  const issue = w.f.repo.issues.find((i) => i.number === ISSUE);
  issue?.labels.push(...labels);
  if (control !== 'none') {
    const first = renderControlRecord(KEY, CONTROL, record(1, null, false));
    const thread = [{ author: ROUTER_LOGIN, body: first }];
    if (control === 'paused') thread.push({ author: ROUTER_LOGIN, body: renderControlRecord(KEY, CONTROL, record(2, recordHash(first), true)) });
    w.f.repo.issues.push({ number: CONTROL, labels: [], author: ROUTER_LOGIN, thread });
  }
  // The reads the issue loader makes that the fake GitHub does not model.
  const inner = w.gh;
  const gh: Gh = {
    repo: inner.repo,
    call: async (method, path, body) => {
      if (method === 'GET' && path === `/repos/${REPO}/issues/${ISSUE}`) return { labels: (issue?.labels ?? []).map((name) => ({ name })) };
      if (method === 'GET' && path.startsWith(`/repos/${REPO}/pulls?state=all`)) return [];
      if (method === 'GET' && path.includes('/timeline')) return [];
      return inner.call(method, path, body);
    },
  };
  return { ...w, gh };
}

const saved = { ...process.env };
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  process.exitCode = undefined;
});

async function run(w: World & { gh: Gh }, event: { name: string; payload: unknown }, env: Record<string, string> = {}): Promise<void> {
  const file = join(mkdtempSync(join(tmpdir(), 'factory-event-')), 'event.json');
  writeFileSync(file, JSON.stringify(event.payload));
  Object.assign(process.env, { GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: 'x', FACTORY_SIGNING_KEY: KEY, FACTORY_SHA: SHA, FACTORY_DRY_RUN: '0', FACTORY_CONTROL_ISSUE: String(CONTROL), GITHUB_EVENT_NAME: event.name, GITHUB_EVENT_PATH: file }, env);
  delete process.env.FACTORY_PAUSED;
  if (env.FACTORY_PAUSED !== undefined) process.env.FACTORY_PAUSED = env.FACTORY_PAUSED;
  await main(w.gh);
}

const comment = (body: string, actor = 'alice') => ({ name: 'issue_comment', payload: { action: 'created', issue: { number: ISSUE }, comment: { body, user: { login: actor } } } });
const sweep = { name: 'schedule', payload: {} };

test('paused by the signed record, an authorized /stop persists the blocked state, its label, the cancellation and its announcement, and nothing else', async () => {
  const w = repo();
  w.say('alice', '/stop');
  await run(w, comment('/stop'));
  assert.deepEqual(w.writes, [STATE_EDIT, LABELS, unlabel('agent:building'), CANCEL, COMMENTS]);
  assert.equal(process.exitCode, undefined, 'a pause is not a failure');
  const stopped = w.f.repo.issues.find((i) => i.number === ISSUE)?.thread?.find((c) => c.body.startsWith('<!-- factory:state'))?.body ?? '';
  assert.match(stopped, /factory:state/);
  assert.match(stopped, /"blockedFor":"stop"/);
});

test('paused, a stop whose event never arrived is reconciled by the sweep', async () => {
  const w = repo();
  w.say('alice', '/stop');
  await run(w, sweep);
  assert.deepEqual(w.writes, [STATE_EDIT, LABELS, unlabel('agent:building'), CANCEL, COMMENTS]);
});

test('paused, /approve, /retry, queueing, a stranger\'s /stop and the sweep write nothing, and nothing dispatches', async () => {
  const waiting = repo(state('awaiting-approval', { approvalFor: 'plan', brief: 1, attempt: undefined }), ['agent:awaiting-approval']);
  waiting.say('alice', '/approve', '2026-11-10T09:30:00Z');
  await run(waiting, comment('/approve'));
  await run(waiting, sweep);
  assert.deepEqual(waiting.writes, []);
  const blocked = repo(state('blocked', { blockedFrom: 'building', blockedFor: 'stop', attempt: undefined }), ['agent:blocked']);
  blocked.say('alice', '/retry');
  await run(blocked, comment('/retry'));
  assert.deepEqual(blocked.writes, []);
  const building = repo();
  building.say('mallory', '/stop');
  await run(building, comment('/stop', 'mallory'));
  await run(building, sweep);
  assert.deepEqual(building.writes, []);
  const queued = repo(null, ['agent:queued']);
  await run(queued, { name: 'issues', payload: { action: 'labeled', issue: { number: ISSUE }, label: { name: 'agent:queued' }, sender: { login: 'alice' } } });
  assert.deepEqual(queued.writes, []);
  assert.ok(![...waiting.writes, ...blocked.writes, ...building.writes, ...queued.writes].some((x) => x === DISPATCH));
});

test('the captured FACTORY_PAUSED value pauses the router even when the record says resumed, and a stop still goes through', async () => {
  const w = repo(state('building'), ['agent:building'], 'resumed');
  w.say('alice', '/stop');
  await run(w, comment('/stop'), { FACTORY_PAUSED: '1' });
  assert.deepEqual(w.writes, [STATE_EDIT, LABELS, unlabel('agent:building'), CANCEL, COMMENTS]);
});

test('with no readable control the router treats the factory as paused, still stops, and fails the run', async () => {
  const w = repo();
  w.say('alice', '/stop');
  const down: World & { gh: Gh } = { ...w, gh: { repo: w.gh.repo, call: async (m, p, b) => (p === '/graphql' && String((b as { query?: string }).query).includes('before: $before') ? Promise.reject(new Error('GitHub answered 502')) : w.gh.call(m, p, b)) } };
  await run(down, comment('/stop'));
  assert.deepEqual(w.writes, [STATE_EDIT, LABELS, unlabel('agent:building'), CANCEL, COMMENTS]);
  assert.equal(process.exitCode, 1, 'the guard could not tell, which someone should see');
});

test('not paused, a stop no event delivered is still reconciled first, and it announces itself', async () => {
  const w = repo(state('planning'), ['agent:planning'], 'resumed');
  w.say('alice', '/stop');
  await run(w, sweep);
  // The blocked state and its label; the plan run is not in the runs list, so there is nothing to cancel; the notice.
  assert.deepEqual(w.writes, [STATE_EDIT, LABELS, unlabel('agent:planning'), COMMENTS]);
  assert.equal(w.writes.includes(DISPATCH), false);
});

test('not paused, the router queues and starts work as it always did, each write behind its guard', async () => {
  const w = repo(null, ['agent:queued'], 'resumed');
  await run(w, { name: 'issues', payload: { action: 'labeled', issue: { number: ISSUE }, label: { name: 'agent:queued' }, sender: { login: 'alice' } } });
  assert.equal(w.writes[0], COMMENTS, 'the queued state');
  assert.equal(w.writes.at(-1), DISPATCH, 'then the plan run, once its state is saved');
  assert.equal(process.exitCode, undefined);
});

test('an attempt the router starts is bound to the running release and its newest output contract, in a signed state 3', async () => {
  const w = repo(state('queued', { attempt: undefined }), ['agent:queued'], 'resumed');
  await run(w, sweep);
  assert.equal(w.writes.at(-1), DISPATCH, 'the plan run starts');
  const bodies = w.f.repo.issues.find((i) => i.number === ISSUE)?.thread?.filter((c) => c.body.startsWith('<!-- factory:state')) ?? [];
  const planning = parseState(bodies.at(-1)?.body ?? '');
  assert.equal(planning?.stage, 'planning');
  assert.deepEqual(planning?.protocol, { factorySha: SHA, outputVersion: 2, stateVersion: 3 });
  assert.match(bodies.at(-1)?.body ?? '', /^<!-- factory:state \{"v":3,/);
  assert.equal(verify(KEY, ISSUE, 'state', bodies.at(-1)?.body ?? ''), true, 'the protocol is inside the signature');
});

test('a running commit that is not a full SHA starts nothing, fails the run, and still lets an authorized /stop through', async () => {
  const w = repo(state('building', { protocol: { factorySha: SHA, outputVersion: 2, stateVersion: 3 } }), ['agent:building'], 'resumed');
  w.say('alice', '/stop');
  await run(w, comment('/stop'), { FACTORY_SHA: 'main' });
  assert.deepEqual(w.writes, [STATE_EDIT, LABELS, unlabel('agent:building'), CANCEL, COMMENTS], 'the stop is persisted and its run cancelled');
  assert.equal(process.exitCode, 1, 'a router that cannot name its release is a failure to see');
  const idle = repo(null, ['agent:queued'], 'resumed');
  await run(idle, { name: 'issues', payload: { action: 'labeled', issue: { number: ISSUE }, label: { name: 'agent:queued' }, sender: { login: 'alice' } } }, { FACTORY_SHA: 'main' });
  assert.deepEqual(idle.writes, [], 'nothing is queued, and no attempt starts');
});

test('an established live install keeps dispatching whatever its onboarding evidence says: the router never asks for it', async () => {
  const w = repo(null, ['agent:queued'], 'resumed');
  const asked: string[] = [];
  const inner = w.gh;
  // Setup evidence is stale, failed, missing or unreadable: any request that could read it (the setup workflow's runs, an artifact) answers with an error, and is noted. The router does read the setup caller's pin, as a file.
  const gh: Gh = { repo: inner.repo, call: async (m, p, b) => { if (/factory-setup\.yml\/(runs|dispatches)|\/artifacts/.test(p)) { asked.push(`${m} ${p}`); throw new Error('onboarding evidence is not available'); } return inner.call(m, p, b); } };
  await run({ ...w, gh }, { name: 'issues', payload: { action: 'labeled', issue: { number: ISSUE }, label: { name: 'agent:queued' }, sender: { login: 'alice' } } });
  assert.equal(w.writes.at(-1), DISPATCH, 'the plan run starts');
  assert.equal(process.exitCode, undefined);
  assert.deepEqual(asked, [], 'the router read no setup evidence');
});

test('a moved caller pin stops the router writing at all, and fails the run', async () => {
  const w = repo(state('queued', { attempt: undefined }), ['agent:queued'], 'resumed');
  w.setFile('factory-stage.yml', `jobs:\n  stage:\n    uses: o/agent-factory/.github/workflows/stage.yml@${'9'.repeat(40)}\n`);
  await run(w, sweep);
  assert.deepEqual(w.writes, []);
  assert.equal(process.exitCode, 1);
});

test('a factory.json the parser rejects fails the run, and tells the factory issue whose /retry woke it', async () => {
  // Seen live (run 47438196701): the router run succeeded and only its log said `Config error`, so a /retry did nothing visible.
  const broken = (w: World) => w.f.repo.branches.get('main')?.set('.github/factory.json', '{ "version": 1, "commands": { "test": "true" } }');
  const w = repo(state('building'), ['agent:building'], 'resumed');
  broken(w);
  await run(w, comment('/retry'));
  assert.deepEqual(w.writes, [COMMENTS]);
  assert.match(w.f.repo.issues.find((i) => i.number === ISSUE)?.thread?.at(-1)?.body ?? '', /The factory can't run: roles/);
  assert.equal(process.exitCode, 1, 'a broken config is a failed run');
  // With no roles to read, an issue the factory never held gets no comment; the run still fails.
  process.exitCode = undefined;
  const stranger = repo(null, ['bug'], 'resumed');
  broken(stranger);
  await run(stranger, comment('/retry', 'mallory'));
  assert.deepEqual(stranger.writes, []);
  assert.equal(process.exitCode, 1);
  // Paused: nothing is written, and the run still fails.
  process.exitCode = undefined;
  const paused = repo(state('building'), ['agent:building'], 'paused');
  broken(paused);
  await run(paused, comment('/retry'));
  assert.deepEqual(paused.writes, []);
  assert.equal(process.exitCode, 1);
});
