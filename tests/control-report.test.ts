// The control report: the workflow side verifies signatures and lists active runs; the strict reader the CLI uses
// accepts nothing it does not recognise. Nothing here talks to GitHub: the fake serves the endpoints the report reads.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ROUTER_LOGIN, STAGE_WORKFLOW_PATH } from '../router/config.ts';
import { buildReport, type ControlOutcome, runControl } from '../router/control-main.ts';
import { type ControlRecord, renderControlRecord } from '../router/control-record.ts';
import { type ControlFacts, factsOf, headLine, inspectControl, parseControlReport, parseHead, REPORT_MAX_BYTES } from '../router/control-report.ts';
import type { Gh } from '../router/github.ts';
import { renderState } from '../router/markers.ts';
import { sign } from '../router/sign.ts';
import { type Fake, type FakeComment, fake, fakeRepo } from './fake-github.ts';
import { ATTEMPT, KEY, person, state, stateComment } from './guard-fixtures.ts';

const NONCE = 'ab'.repeat(16);
const FACTORY_SHA = 'f'.repeat(40);
const SOURCE_SHA = 'c'.repeat(40);
const facts: ControlFacts = { mode: 'status', result: 'unchanged', issue: 3, rev: 2, commentId: 2, paused: false };
const ctx = { factorySha: FACTORY_SHA, sourceSha: SOURCE_SHA, runId: 77, runAttempt: 1, facts };
const rec = (rev: number, prev: string | null, paused: boolean): ControlRecord => ({ version: 1, rev, prev, paused, actor: 'alice', at: '2026-12-02T10:00:00.000Z' });

type Issue = { number: number; labels?: string[]; thread: FakeComment[] };
type Run = { id: number; title: string; path?: string; event?: string; repo?: string };

// The fake's client with the stage runs the active-run listing returns (even ids are running, odd ones queued).
function withRuns(f: Fake, runs: Run[]): Gh {
  return {
    repo: f.host.gh.repo,
    call: async (method, path, body) => {
      const m = /\/actions\/workflows\/factory-stage\.yml\/runs\?.*status=(\w+)/.exec(path);
      if (method === 'GET' && m) {
        return { workflow_runs: runs.filter((r) => (m[1] === 'in_progress') === (r.id % 2 === 0)).map((r) => ({ id: r.id, display_title: r.title, event: r.event ?? 'workflow_dispatch', path: r.path ?? STAGE_WORKFLOW_PATH, head_repository: { full_name: r.repo ?? 'o/app' } })) };
      }
      return f.host.gh.call(method, path, body);
    },
  };
}

// A repo with issues, branches for factory PRs, and the stage runs.
function world(issues: Issue[], runs: Run[] = []): { f: Fake; gh: Gh } {
  const repo = fakeRepo({ issues: issues.map((i) => ({ number: i.number, labels: i.labels ?? ['agent:building'], author: 'alice', thread: i.thread })) });
  for (const i of issues) repo.branches.set(`factory/issue-${i.number}`, new Map());
  const f = fake(repo);
  return { f, gh: withRuns(f, runs) };
}

test('the head line of a run summary round-trips, and nothing else parses as one', () => {
  for (const mode of ['init', 'pause', 'resume', 'status'] as const) {
    const f: ControlFacts = { mode, result: 'written', issue: 12, rev: 4, commentId: 99, paused: true };
    assert.deepEqual(parseHead(headLine(f)), f);
    assert.deepEqual(parseHead(headLine({ ...f, retired: true })), { ...f, retired: true });
  }
  assert.deepEqual(parseHead(headLine({ mode: 'pause', result: 'unchanged', issue: null, rev: null, commentId: null, paused: true })), { mode: 'pause', result: 'unchanged', issue: null, rev: null, commentId: null, paused: true });
  for (const junk of ['', 'factory-control: mode=pause result=written issue=3 rev=2 comment=2 paused=maybe', 'factory-control: mode=delete result=written issue=3 rev=2 comment=2 paused=true', 'record: rev=1 comment=1 paused=false', ' factory-control: mode=pause result=written issue=3 rev=2 comment=2 paused=true']) {
    assert.equal(parseHead(junk), null, junk);
  }
});

test('status never trusts forged state: a bad signature yields no state, whatever the comment says', async () => {
  const good = stateComment(state('building', { pr: 51, runs: ['https://github.com/o/app/actions/runs/5'] }), 7);
  const forged: FakeComment = { author: ROUTER_LOGIN, body: good.body.replace('building', 'ready').replace('Factory: **building**', 'Factory: **ready**') };
  const tampered = world([{ number: 7, thread: [good, forged] }]);
  const report = await inspectControl(tampered.gh, KEY, NONCE, ctx);
  assert.equal(report.issues[0]?.signature, 'bad');
  assert.equal(report.issues[0]?.state, undefined);
  // The router would skip the damaged comment and read the older state; a report that did the same would hide the damage.
  assert.equal(report.issues[0]?.pr, null);
});

test('each signature status is reported, and only an ok one carries a state', async () => {
  const unsigned: FakeComment = { author: ROUTER_LOGIN, body: renderState(state('building')) };
  const retired: FakeComment = { author: ROUTER_LOGIN, body: sign('r'.repeat(64), 8, 'state', renderState(state('building'))) };
  const asPerson: FakeComment = person('mallory', renderState(state('ready')));
  const w = world([
    { number: 7, thread: [stateComment(state('building'), 7)] },
    { number: 8, thread: [retired] },
    { number: 9, thread: [unsigned] },
    { number: 10, thread: [asPerson] },
    { number: 11, thread: [] },
  ]);
  const by = Object.fromEntries((await inspectControl(w.gh, KEY, NONCE, ctx)).issues.map((i) => [i.number, i]));
  assert.deepEqual([7, 8, 9, 10, 11].map((n) => by[n]?.signature), ['ok', 'retired-key', 'unsigned', 'none', 'none']);
  assert.equal(by[7]?.state?.stage, 'building');
  for (const n of [8, 9, 10, 11]) assert.equal(by[n]?.state, undefined, `#${n}`);
});

test('a state from a later release is reported as such, not guessed at', async () => {
  const v9 = sign(KEY, 7, 'state', renderState(state('building')).replace('"v":1', '"v":9'));
  const w = world([{ number: 7, thread: [{ author: ROUTER_LOGIN, body: v9 }] }]);
  const issue = (await inspectControl(w.gh, KEY, NONCE, ctx)).issues[0];
  assert.deepEqual([issue?.signature, issue?.newer, issue?.state], ['ok', true, undefined]);
});

test('active runs are only the repo\'s own stage runs, and each issue names the run of its current attempt', async () => {
  const w = world(
    [{ number: 7, thread: [stateComment(state('building'), 7)] }],
    [
      { id: 100, title: `factory-build #7 ${ATTEMPT}` },
      { id: 102, title: 'factory-build #7 oldatt' },
      { id: 104, title: `factory-build #7 ${ATTEMPT}`, path: '.github/workflows/other.yml' },
      { id: 106, title: `factory-build #7 ${ATTEMPT}`, repo: 'fork/app' },
      { id: 108, title: `factory-build #7 ${ATTEMPT}`, event: 'push' },
      { id: 110, title: 'not a stage title' },
    ],
  );
  const report = await inspectControl(w.gh, KEY, NONCE, ctx);
  assert.deepEqual(report.activeRunIds, [100, 102]);
  assert.equal(report.issues[0]?.runId, 100);
  assert.ok(report.issues[0]?.links.some((l) => l.url === 'https://github.com/o/app/actions/runs/100'));
  assert.equal(report.issues[0]?.prHead, null, 'no PR yet');
});

test('a report from inspectControl passes the strict reader unchanged, and a request that did not inspect lists nothing', async () => {
  const w = world([{ number: 7, thread: [stateComment(state('in-review', { pr: 51, attempt: ATTEMPT }), 7)] }], [{ id: 100, title: `factory-review #7 ${ATTEMPT}` }]);
  const report = await inspectControl(w.gh, KEY, NONCE, ctx);
  assert.deepEqual(parseControlReport(JSON.stringify(report)), report);
  assert.equal(report.nonce, NONCE);
  assert.equal(report.inspected, true);
  const pause: ControlOutcome = { ok: true, lines: [headLine({ ...facts, mode: 'pause', result: 'written', paused: true })] };
  const quick = await buildReport(w.gh, KEY, pause, { nonce: NONCE, factorySha: FACTORY_SHA, sourceSha: SOURCE_SHA, runId: 5, runAttempt: 1 });
  assert.equal(quick?.inspected, false);
  assert.deepEqual([quick?.issues, quick?.activeRunIds, quick?.paused], [[], [], true]);
  assert.equal(await buildReport(w.gh, KEY, { ok: false, lines: [headLine(facts)] }, { nonce: NONCE, factorySha: FACTORY_SHA, sourceSha: SOURCE_SHA, runId: 5, runAttempt: 1 }), null, 'a failed request has no report');
  assert.equal((await buildReport(w.gh, KEY, { ok: true, lines: ['hello'] }, { nonce: NONCE, factorySha: FACTORY_SHA, sourceSha: SOURCE_SHA, runId: 5, runAttempt: 1 })), null);
});

test('a status request writes nothing, and a malformed nonce is dropped rather than echoed', async () => {
  const first = renderControlRecord(KEY, 3, rec(1, null, false));
  const repo = fakeRepo({
    branches: new Map([['main', new Map([['.github/factory.json', JSON.stringify({ version: 1, roles: { queue: ['alice'] }, commands: { test: 'make test' } })]])]]),
    issues: [{ number: 3, labels: [], author: ROUTER_LOGIN, thread: [{ author: ROUTER_LOGIN, body: first }] }],
  });
  const f = fake(repo);
  const run = { mode: 'status', controlIssue: '3', eventName: 'workflow_dispatch', ref: 'refs/heads/main', runAttempt: '1', actor: 'alice', triggeringActor: 'alice', authMode: 'oauth_token' };
  const out = await runControl(f.host.gh, KEY, run, new Date());
  assert.equal(out.ok, true);
  const report = await buildReport(withRuns(f, []), KEY, out, { nonce: 'not-a-nonce; rm -rf', factorySha: FACTORY_SHA, sourceSha: SOURCE_SHA, runId: 1, runAttempt: 1 });
  assert.equal(f.writes.length, 0, f.writes.join('\n'));
  assert.equal(report?.nonce, '');
  assert.deepEqual([report?.control.mode, report?.control.rev, report?.paused], ['status', 1, false]);
  assert.deepEqual(factsOf('status', 'unchanged', { record: null, retired: false, broken: 'x' }).paused, true);
});

// A report as parsed JSON, edited by the cases below.
// biome-ignore lint/suspicious/noExplicitAny: the cases poke at arbitrary fields of a parsed document
type Loose = any;

test('the strict reader refuses anything it does not recognise', async () => {
  const w = world([{ number: 7, thread: [stateComment(state('building'), 7)] }]);
  const ok = JSON.parse(JSON.stringify(await inspectControl(w.gh, KEY, NONCE, ctx))) as Loose;
  const read = (edit: (r: Loose) => void) => {
    const copy = JSON.parse(JSON.stringify(ok)) as Loose;
    edit(copy);
    return parseControlReport(JSON.stringify(copy));
  };
  assert.equal(read(() => {}).repo, 'o/app');
  const cases: [string, (r: Loose) => void, RegExp][] = [
    ['an extra top-level field', (r) => { r.extra = 1; }, /unknown field "extra"/],
    ['a different version', (r) => { r.version = 2; }, /version/],
    ['a short sha', (r) => { r.factorySha = 'abc'; }, /factorySha/],
    ['a nonce that is not a nonce', (r) => { r.nonce = 'abc'; }, /nonce/],
    ['paused disagreeing with the control facts', (r) => { r.paused = true; }, /disagrees/],
    ['an unknown mode', (r) => { r.control.mode = 'delete'; }, /unknown mode/],
    ['a state without a verified signature', (r) => { r.issues[0].signature = 'bad'; }, /without a verified signature/],
    ['an unknown signature', (r) => { r.issues[0].signature = 'trusted'; }, /unknown signature/],
    ['a state that is not a state', (r) => { r.issues[0].state = { stage: 'ready' }; }, /not a state this release reads/],
    ['a link out of the repo', (r) => { r.issues[0].links.push({ name: 'x', url: 'https://evil.example/x' }); }, /leaves o\/app/],
    ['an extra field on an issue', (r) => { r.issues[0].token = 'x'; }, /unknown field "token"/],
    ['issues from a run that did not inspect', (r) => { r.inspected = false; }, /did not inspect/],
    ['a negative run id', (r) => { r.activeRunIds = [-1]; }, /whole number/],
  ];
  for (const [name, edit, re] of cases) assert.throws(() => read(edit), re, name);
  assert.throws(() => parseControlReport('{'), /not JSON/);
  assert.throws(() => parseControlReport('[]'), /not an object/);
  assert.throws(() => parseControlReport(' '.repeat(REPORT_MAX_BYTES + 1)), /larger than the limit/);
});
