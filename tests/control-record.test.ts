import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ROUTER_LOGIN } from '../router/config.ts';
import { isPausedNow } from '../router/control.ts';
import { CONTROL_MARKER, CONTROL_MAX_PAGES, type ControlRecord, parseControlBody, readControl, recordHash, renderControlBody, renderControlRecord } from '../router/control-record.ts';
import { type Gh, GitHubError } from '../router/github.ts';
import { sign } from '../router/sign.ts';
import { type FakeComment, fake, fakeRepo } from './fake-github.ts';

const KEY = 'k'.repeat(64);
const OTHER_KEY = 'x'.repeat(64);
const ISSUE = 7;
const BOT = ROUTER_LOGIN;
const AT = '2026-12-02T10:00:00.000Z';

const rec = (rev: number, prev: string | null, paused: boolean, actor = 'alice'): ControlRecord => ({ version: 1, rev, prev, paused, actor, at: AT });
const signed = (r: ControlRecord, key = KEY, issue = ISSUE) => renderControlRecord(key, issue, r);
const bot = (body: string): FakeComment => ({ author: BOT, body });

// A chain of signed bot records: each names the hash of the one before it. paused[i] is the state of rev i + 1.
function chain(paused: boolean[], key = KEY): string[] {
  const bodies: string[] = [];
  for (const [i, p] of paused.entries()) bodies.push(signed(rec(i + 1, i === 0 ? null : recordHash(bodies[i - 1] ?? ''), p), key));
  return bodies;
}

function repoWith(thread: FakeComment[], extra: { author?: string; number?: number; deleted?: string[] } = {}) {
  return fake(fakeRepo({ issues: [{ number: extra.number ?? ISSUE, labels: [], author: extra.author ?? BOT, thread, ...(extra.deleted ? { deleted: extra.deleted } : {}) }] }));
}
const read = (thread: FakeComment[], variable: string | undefined = String(ISSUE), key = KEY) => readControl(repoWith(thread).host.gh, key, variable);

test('a login with an underscore (Enterprise Managed Users) is a valid actor; the timestamp has exactly three fractional digits', () => {
  const r = rec(1, null, false, 'octo_corp');
  assert.deepEqual(parseControlBody(renderControlBody(r)), r);
  assert.equal(parseControlBody(renderControlBody(rec(1, null, false, '_corp'))), null, 'a login does not start with an underscore');
  for (const at of ['2026-12-02T10:00:00Z', '2026-12-02T10:00:00.1Z', '2026-12-02T10:00:00.1234Z']) assert.equal(parseControlBody(renderControlBody({ ...r, at })), null, at);
});

test('a record renders as a marker, a human line and one JSON object, and parses back only exactly', () => {
  const r = rec(2, 'a'.repeat(64), true, 'alice');
  const body = renderControlBody(r);
  assert.ok(body.startsWith(`${CONTROL_MARKER}\n`));
  assert.match(body, /paused/);
  assert.deepEqual(parseControlBody(body), r);
  assert.deepEqual(parseControlBody(signed(r)), r, 'the signature line is not part of the record');
  assert.equal(parseControlBody(`${body}\n\ntrailing prose`), null, 'nothing after the object');
  assert.equal(parseControlBody(body.replace('"version":1', '"version":2')), null);
  assert.equal(parseControlBody(body.replace('"paused":true', '"paused":"yes"')), null);
  assert.equal(parseControlBody(body.replace('"rev":2', '"rev":2.5')), null);
  assert.equal(parseControlBody(body.replace('"rev":2', '"rev":0')), null);
  assert.equal(parseControlBody(body.replace('"actor":"alice"', '"actor":"alice","extra":1')), null, 'no unknown fields');
  assert.equal(parseControlBody(body.replace('a'.repeat(64), 'zz')), null, 'prev is a hash or null');
  assert.equal(parseControlBody(body.replace('"actor":"alice"', '"actor":"a b"')), null);
  assert.equal(parseControlBody(body.replace(`${CONTROL_MARKER}\n`, '')), null, 'marker required');
  assert.equal(parseControlBody(`${body}\n${body}`), null, 'one object only');
  assert.equal(parseControlBody('not a record'), null);
});

test('the hash of a record is the same however GitHub returns the body', () => {
  const body = signed(rec(1, null, false));
  assert.match(recordHash(body), /^[0-9a-f]{64}$/);
  assert.equal(recordHash(body), recordHash(`${body.replace(/\n/g, '\r\n')}\r\n`));
  assert.equal(recordHash(body), recordHash(renderControlBody(rec(1, null, false))), 'the signature is not hashed');
  assert.notEqual(recordHash(body), recordHash(signed(rec(1, null, true))));
});

test('without FACTORY_CONTROL_ISSUE the factory has no control record and is not paused by one', async () => {
  for (const variable of [undefined, '']) {
    const state = await readControl(repoWith([]).host.gh, KEY, variable);
    assert.equal(state.uninitialised, true);
    assert.equal(state.record, null);
    assert.equal(isPausedNow(state, undefined), false);
  }
});

test('the newest chain-valid signed bot record is the state, and its comment id and hash are reported', async () => {
  const [r1, r2] = chain([false, true]);
  const state = await read([bot(r1 ?? ''), bot(r2 ?? '')]);
  assert.equal(state.broken, undefined);
  assert.equal(state.record?.rev, 2);
  assert.equal(state.record?.paused, true);
  assert.equal(state.commentId, 2);
  assert.equal(state.hash, recordHash(r2 ?? ''));
  assert.equal(state.retired, false);
  assert.equal(state.issue, ISSUE);
  assert.equal(isPausedNow(state, undefined), true);
  assert.deepEqual(state.records?.map((x) => [x.rev, x.commentId, x.paused]), [[1, 1, false], [2, 2, true]]);
});

test('forged control comments never change state', async () => {
  const [r1, r2] = chain([false, true]);
  const forgedResume = rec(3, recordHash(r2 ?? ''), false);
  const forged: [string, FakeComment][] = [
    ['unsigned', bot(renderControlBody(forgedResume))],
    ['bad signature', bot(signed(forgedResume).replace('"rev":3', '"rev":4'))],
    ['wrong issue', bot(signed(forgedResume, KEY, ISSUE + 1))],
    ['wrong kind', bot(sign(KEY, ISSUE, 'state', renderControlBody(forgedResume)))],
    ['non-conforming', bot(`${signed(forgedResume)}`.replace('"paused":false', '"paused":0'))],
    ['not a record', bot('<!-- factory:control -->\nhello')],
    ['non-bot, validly signed', { author: 'mallory', body: signed(forgedResume) }],
    ['non-bot lookalike of the bot', { author: 'github-actions', body: signed(forgedResume) }],
  ];
  for (const [name, comment] of forged) {
    const state = await read([bot(r1 ?? ''), bot(r2 ?? ''), comment]);
    assert.equal(state.record?.rev, 2, name);
    assert.equal(state.record?.paused, true, name);
    assert.equal(isPausedNow(state, undefined), true, name);
  }
});

test('a replayed old body changes nothing and is listed once; a body whose prev does not chain breaks the control', async () => {
  const [r1, r2] = chain([false, true]);
  // r1 chains (it is rev 1), so the chain check does not reject it: it is the same record as comment 1, which stands.
  // It cannot reach the highest rev, so the paused rev 2 stays in force, and it is not listed a second time.
  const state = await read([bot(r1 ?? ''), bot(r2 ?? ''), bot(r1 ?? '')]);
  assert.equal(state.record?.rev, 2);
  assert.equal(state.record?.paused, true);
  assert.equal(state.hash, recordHash(r2 ?? ''));
  assert.equal(state.commentId, 2);
  assert.deepEqual(state.records?.map((x) => [x.rev, x.commentId]), [[1, 1], [2, 2]]);
  // A replayed pause cannot undo a later resume either.
  const [a, b, c] = chain([false, true, false]);
  const resumed = await read([bot(a ?? ''), bot(b ?? ''), bot(c ?? ''), bot(b ?? '')]);
  assert.equal(resumed.record?.rev, 3);
  assert.equal(isPausedNow(resumed, undefined), false);
  assert.deepEqual(resumed.records?.map((x) => x.commentId), [1, 2, 3]);
  // The chain check itself: a signed record whose prev names a record that is not in the thread (a gap, a forged jump,
  // or the tail of a divergent history) never counts, even with a higher rev and paused:false, and the cut chain breaks
  // the control (paused): the writer only names records that exist, so a missing one was deleted or altered.
  const jump = signed(rec(9, 'f'.repeat(64), false));
  const jumped = await read([bot(r1 ?? ''), bot(r2 ?? ''), bot(jump)]);
  assert.equal(jumped.record, null);
  assert.match(jumped.broken ?? '', /record 9 .*does not follow/);
  assert.equal(isPausedNow(jumped, undefined), true);
  const elsewhere = signed(rec(2, recordHash(signed(rec(1, null, false, 'zed'))), false));
  const divergent = await read([bot(r1 ?? ''), bot(r2 ?? ''), bot(signed(rec(3, recordHash(elsewhere), false)))]);
  assert.equal(isPausedNow(divergent, undefined), true);
  assert.match(divergent.broken ?? '', /does not follow/);
});

test('a deleted record rolls nothing back: a deleted factory comment, or a cut in the middle of the chain, breaks the control', async () => {
  const [r1, r2, r3] = chain([false, true, false]);
  // The newest (rev 2, paused) record is deleted: the chain that is left still links, so only the deletion event shows it.
  const rolledBack = await readControl(repoWith([bot(r1 ?? '')], { deleted: [BOT] }).host.gh, KEY, String(ISSUE));
  assert.equal(rolledBack.record, null);
  assert.match(rolledBack.broken ?? '', /deleted from the control issue/);
  assert.equal(rolledBack.commentId, null, 'no comment of the cut chain is named as the effective one');
  assert.equal(isPausedNow(rolledBack, undefined), true);
  // A deleted comment whose author GitHub no longer names counts as the factory's; a person deleting their own does not.
  assert.equal(isPausedNow(await readControl(repoWith([bot(r1 ?? '')], { deleted: [''] }).host.gh, KEY, String(ISSUE)), undefined), true);
  const chatter = await readControl(repoWith([bot(r1 ?? '')], { deleted: ['alice'] }).host.gh, KEY, String(ISSUE));
  assert.equal(chatter.broken, undefined);
  assert.equal(chatter.record?.rev, 1);
  // More deletions than one page shows: the unseen ones count.
  const many = await readControl(repoWith([bot(r1 ?? '')], { deleted: Array.from({ length: 101 }, () => 'alice') }).host.gh, KEY, String(ISSUE));
  assert.match(many.broken ?? '', /1 comment/);
  // A record deleted from the middle: rev 3 no longer follows anything, whatever the timeline says.
  const cut = await read([bot(r1 ?? ''), bot(r3 ?? '')]);
  assert.equal(isPausedNow(cut, undefined), true);
  assert.match(cut.broken ?? '', /record 3/);
  // The whole chain intact: nothing is broken.
  assert.equal((await read([bot(r1 ?? ''), bot(r2 ?? ''), bot(r3 ?? '')])).broken, undefined);
});

test('a chain that does not reach rev 1 is no chain, and an issue with no valid record is paused', async () => {
  const [, r2, r3] = chain([false, true, false]);
  const headless = await read([bot(r2 ?? ''), bot(r3 ?? '')]);
  assert.match(headless.broken ?? '', /record 2 .*does not follow/, 'its first record was deleted');
  assert.equal(isPausedNow(headless, undefined), true);
  const empty = await read([]);
  assert.match(empty.broken ?? '', /no valid control record/);
  assert.equal(isPausedNow(empty, undefined), true);
});

test('two records with the same rev: paused wins, in either order, and the chain continues from the winner', async () => {
  const [r1] = chain([false]);
  const prev = recordHash(r1 ?? '');
  const pause = signed(rec(2, prev, true, 'alice'));
  const resume = signed(rec(2, prev, false, 'bob'));
  for (const order of [[pause, resume], [resume, pause]]) {
    const state = await read([bot(r1 ?? ''), ...order.map(bot)]);
    assert.equal(state.record?.rev, 2);
    assert.equal(state.record?.paused, true);
    assert.equal(state.hash, recordHash(pause));
    const next = signed(rec(3, state.hash ?? null, false));
    const after = await read([bot(r1 ?? ''), ...order.map(bot), bot(next)]);
    assert.equal(after.record?.rev, 3);
    assert.equal(after.record?.paused, false);
  }
});

test('a pause already in the captured variable is never lifted by a resume record', async () => {
  const state = await read(chain([false, true, false]).map(bot));
  assert.equal(state.record?.paused, false);
  assert.equal(isPausedNow(state, undefined), false);
  assert.equal(isPausedNow(state, '0'), false);
  assert.equal(isPausedNow(state, ''), false);
  assert.equal(isPausedNow(state, '1'), true);
  assert.equal(isPausedNow(state, 'typo'), true);
});

test('isPausedNow is paused for the record, a retired key, a structural failure or the captured value', () => {
  const resumed = rec(2, null, false);
  assert.equal(isPausedNow({ record: rec(2, null, true), retired: false }, undefined), true);
  assert.equal(isPausedNow({ record: resumed, retired: true }, undefined), true);
  assert.equal(isPausedNow({ record: null, retired: false, broken: 'missing' }, undefined), true);
  assert.equal(isPausedNow({ record: resumed, retired: false }, '1'), true);
  assert.equal(isPausedNow({ record: resumed, retired: false }, undefined), false);
  assert.equal(isPausedNow({ record: null, retired: false, uninitialised: true }, undefined), false);
  assert.equal(isPausedNow({ record: null, retired: false, uninitialised: true }, '1'), true);
});

test('a retired key: a bot record signed with another key id pauses unless a newer ok record supersedes it', async () => {
  const old = chain([false, false], OTHER_KEY);
  const onlyRetired = await read(old.map(bot));
  assert.equal(onlyRetired.retired, true);
  assert.equal(onlyRetired.record, null);
  assert.equal(onlyRetired.broken, undefined, 'a rotated key is not a structural failure');
  assert.equal(isPausedNow(onlyRetired, undefined), true);

  // Rotated back: current-key records, then a newer retired-key one.
  const [r1, r2] = chain([false, false]);
  const rotatedAfter = await read([bot(r1 ?? ''), bot(r2 ?? ''), bot(signed(rec(3, recordHash(r2 ?? ''), false), OTHER_KEY))]);
  assert.equal(rotatedAfter.retired, true);
  assert.equal(rotatedAfter.record?.rev, 2);
  assert.equal(isPausedNow(rotatedAfter, undefined), true);

  // The first record written with the new key restarts the chain at rev 1 and supersedes every retired one.
  const root = signed(rec(1, null, false, 'alice'));
  const recovered = await read([...old.map(bot), bot(root)]);
  assert.equal(recovered.retired, false);
  assert.equal(recovered.record?.rev, 1);
  assert.equal(isPausedNow(recovered, undefined), false);
});

test('a non-bot comment that looks like a retired-key record does nothing', async () => {
  const bodies = chain([false, false]);
  const lookalike = { author: 'mallory', body: signed(rec(3, recordHash(bodies[1] ?? ''), false), OTHER_KEY) };
  const state = await read([...bodies.map(bot), lookalike]);
  assert.equal(state.retired, false);
  assert.equal(isPausedNow(state, undefined), false);
  // An unsigned, malformed or tampered retired-looking bot comment is not well-formed evidence of a rotation either.
  const garbage = bot(`${CONTROL_MARKER}\nnope\n<!-- factory:sig ${'0'.repeat(8)}.${'0'.repeat(64)} -->`);
  assert.equal((await read([...bodies.map(bot), garbage])).retired, false);
});

test('structure fails closed: a set variable with a bad number, a missing issue or a foreign author is paused', async () => {
  const bodies = chain([false]).map(bot);
  for (const variable of ['abc', '0', '-1', '7x', ' 7', '07', '1.5', '99999999999']) {
    const state = await read(bodies, variable);
    assert.ok(state.broken, `variable ${JSON.stringify(variable)}`);
    assert.equal(isPausedNow(state, undefined), true);
  }
  const missing = await read(bodies, '999');
  assert.match(missing.broken ?? '', /not found|missing/i);
  const foreign = await readControl(repoWith(bodies, { author: 'mallory' }).host.gh, KEY, String(ISSUE));
  assert.match(foreign.broken ?? '', /not created by/);
  assert.equal(isPausedNow(foreign, undefined), true);
  const ghost = await readControl(repoWith(bodies, { author: '' }).host.gh, KEY, String(ISSUE));
  assert.ok(ghost.broken, 'a deleted author is not the bot');
});

test('a 252-comment thread is read in three newest-first pages and the old chain at its start is still found', async () => {
  const bodies = chain([false, true]).map(bot);
  const chatter = (n: number): FakeComment[] => Array.from({ length: n }, (_, i) => ({ author: 'someone', body: `comment ${i}` }));
  const f = repoWith([...bodies, ...chatter(250)]);
  const calls: { before: unknown; query: string }[] = [];
  const gh: Gh = {
    repo: f.host.gh.repo,
    call: async (method, path, body) => {
      if (path === '/graphql') calls.push({ before: (body as { variables: Record<string, unknown> }).variables.before, query: String((body as { query: string }).query) });
      return f.host.gh.call(method, path, body);
    },
  };
  const state = await readControl(gh, KEY, String(ISSUE));
  assert.equal(state.record?.rev, 2);
  assert.equal(calls.length, 3, '252 comments are three pages of at most 100');
  assert.equal(calls[0]?.before ?? null, null, 'the first request starts from the newest comment');
  assert.ok(calls[1]?.before && calls[2]?.before, 'older pages follow the cursor');
  assert.match(calls[0]?.query ?? '', /comments\(last: 100, before: \$before\)/);
  assert.match(calls[0]?.query ?? '', /hasPreviousPage/);
  assert.deepEqual(state.records?.map((r) => r.commentId), [1, 2], 'comment ids are the database ids');
});

test('state is one page when the thread is short', async () => {
  const f = repoWith(chain([false]).map(bot));
  let n = 0;
  const gh: Gh = {
    repo: f.host.gh.repo,
    call: (m, p, b) => {
      if (p === '/graphql') n++;
      return f.host.gh.call(m, p, b);
    },
  };
  await readControl(gh, KEY, String(ISSUE));
  assert.equal(n, 1);
});

test('reading fails closed by throwing: forbidden, GraphQL errors, malformed pages, a broken cursor and too many pages', async () => {
  const bodies = chain([false]).map(bot);
  const graphql = (answer: unknown): Gh => ({ repo: 'o/app', call: async () => answer });
  const page = (over: Record<string, unknown> = {}, issue: Record<string, unknown> = {}) => ({
    data: { repository: { issue: { number: ISSUE, author: { login: 'github-actions', __typename: 'Bot' }, comments: { pageInfo: { hasPreviousPage: false, startCursor: 'c0' }, nodes: [], ...over }, deletions: { totalCount: 0, nodes: [] }, ...issue } } },
  });
  await assert.rejects(readControl({ repo: 'o/app', call: async () => Promise.reject(new GitHubError('forbidden', 403)) }, KEY, '7'), /forbidden/);
  await assert.rejects(readControl({ repo: 'o/app', call: async () => Promise.reject(new TypeError('fetch failed')) }, KEY, '7'), /fetch failed/);
  await assert.rejects(readControl(graphql({ errors: [{ type: 'RATE_LIMITED', message: 'slow down' }] }), KEY, '7'), /RATE_LIMITED|slow down/);
  await assert.rejects(readControl(graphql({ data: null, errors: [{ type: 'FORBIDDEN', path: ['repository'] }] }), KEY, '7'));
  await assert.rejects(readControl(graphql({}), KEY, '7'), /malformed/);
  await assert.rejects(readControl(graphql(page({ pageInfo: undefined })), KEY, '7'), /malformed/);
  await assert.rejects(readControl(graphql(page({ nodes: 'nope' })), KEY, '7'), /malformed/);
  await assert.rejects(readControl(graphql(page({}, { deletions: undefined })), KEY, '7'), /malformed: no deletion events/, 'deletions that cannot be read are not "none"');
  await assert.rejects(readControl(graphql(page({}, { deletions: { nodes: [] } })), KEY, '7'), /malformed/);
  await assert.rejects(readControl(graphql(page({ pageInfo: { hasPreviousPage: true } })), KEY, '7'), /cursor/);
  await assert.rejects(readControl(graphql(page({ pageInfo: { hasPreviousPage: true, startCursor: 'c1' } })), KEY, '7'), /pages|cursor/, 'a cursor that never advances is cut off');
  // More comments than the bound allows: fail closed, not "paused", so a caller cannot mistake it for a state.
  const flood: FakeComment[] = [...bodies, ...Array.from({ length: CONTROL_MAX_PAGES * 100 }, (_, i) => ({ author: 'someone', body: `c${i}` }))];
  await assert.rejects(readControl(repoWith(flood).host.gh, KEY, String(ISSUE)), /more than \d+ pages/);
  // Right at the bound is still readable.
  const atBound: FakeComment[] = [...bodies, ...Array.from({ length: CONTROL_MAX_PAGES * 100 - bodies.length }, (_, i) => ({ author: 'someone', body: `c${i}` }))];
  assert.equal((await readControl(repoWith(atBound).host.gh, KEY, String(ISSUE))).record?.rev, 1);
});

test('a bot author is recognised from GraphQL, where its login has no [bot] suffix', async () => {
  const state = await read(chain([true]).map(bot));
  assert.equal(state.record?.paused, true, 'the Bot actor "github-actions" is the router login');
});
