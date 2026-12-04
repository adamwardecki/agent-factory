import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ROUTER_LOGIN } from '../router/config.ts';
import { recordHash, renderControlRecord } from '../router/control-record.ts';
import { type Gh, GitHubError } from '../router/github.ts';
import { describeRead, probe } from '../scripts/probe-control-record.ts';
import { fake, fakeRepo } from './fake-github.ts';

const KEY = 'k'.repeat(64);
const rec = (rev: number, prev: string | null, paused: boolean) => ({ version: 1 as const, rev, prev, paused, actor: 'alice', at: '2026-12-02T10:00:00.000Z' });

test('the probe sees a record written between two reads, which a captured value would not', async () => {
  const first = renderControlRecord(KEY, 3, rec(1, null, false));
  const f = fake(fakeRepo({ issues: [{ number: 3, labels: [], thread: [{ author: ROUTER_LOGIN, body: first }] }] }));
  const wait = async () => {
    f.repo.issues[0]?.thread?.push({ author: ROUTER_LOGIN, body: renderControlRecord(KEY, 3, rec(2, recordHash(first), true)) });
  };
  const out = await probe(f.host.gh, KEY, '3', { reads: 2, intervalMs: 1, captured: '0', wait });
  assert.deepEqual(out.reads.map((r) => [r.rev, r.pausedNow, r.requests]), [[1, false, 1], [2, true, 1]]);
  assert.equal(out.graphqlUsed, null, 'the fake has no rate limit endpoint');
  assert.match(describeRead(out.reads[1] as never), /read2: paused_now true, rev 2, comment 2, flags none, graphql_requests 1/);
  assert.doesNotMatch(JSON.stringify(out), /factory:control|factory:sig/, 'no body is logged');
});

test('the probe reports an unreadable control as an error, not as unpaused', async () => {
  const gh: Gh = { repo: 'o/r', call: async () => Promise.reject(new GitHubError('no', 403)) };
  const out = await probe(gh, KEY, '3', { reads: 1, intervalMs: 0, captured: undefined, wait: async () => {} });
  assert.equal(out.reads[0]?.pausedNow, null);
  assert.equal(out.reads[0]?.error, 'status 403');
});

test('the probe workflow fixture reads issues only, has no write permission, and logs no secret', () => {
  const yml = readFileSync(new URL('./fixtures/control-record-probe.yml', import.meta.url), 'utf8');
  assert.match(yml, /^on:\n {2}workflow_dispatch:/m);
  assert.doesNotMatch(yml, /^ {2}(push|pull_request\w*|schedule|issues|issue_comment):/m);
  assert.match(yml, /permissions: \{ contents: read, issues: read \}/);
  assert.doesNotMatch(yml, /: write\b/);
  assert.deepEqual([...yml.matchAll(/secrets\.(\w+)/g)].map((m) => m[1]), ['FACTORY_SIGNING_KEY']);
  assert.doesNotMatch(yml, /echo[^\n]*(token|TOKEN|KEY)/);
  assert.match(yml, /node --no-warnings scripts\/probe-control-record\.ts/);
  for (const m of yml.matchAll(/uses:\s*([^\s#]+)/g)) assert.match(m[1] ?? '', /@[0-9a-f]{40}$/);
});
