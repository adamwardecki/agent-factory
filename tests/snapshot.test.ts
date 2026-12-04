import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAuthority, parseRoles } from '../router/authority.ts';
import { STATE_VERSION } from '../router/config.ts';
import type { Comment, Edit } from '../router/github.ts';
import { type FactoryState, renderState, withAttempt } from '../router/markers.ts';
import { type AttemptProtocol, currentRelease } from '../router/protocol.ts';
import { parseReleaseManifest } from '../router/release-manifest.ts';
import { sign } from '../router/sign.ts';
import { briefFrom, changesRequestedFrom, commandFrom, reviewFrom, stateFrom } from '../router/snapshot.ts';
import { readPlanResult, readReviewResult, renderPlan, renderReview, type Stamp } from '../router/stage-output.ts';

const KEY = 'k'.repeat(64);
const OLD_KEY = 'o'.repeat(64);
const BOT = 'github-actions[bot]';
const state = { stage: 'ci' as const, since: '2026-11-09T11:00:00.000Z', round: 0, attempts: 0, runs: [], attempt: 'mhs1abc' };
const c = (id: number, author: string, body: string, at = '2026-11-09T11:00:00Z'): Comment => ({ id, nodeId: `n${id}`, author, body, at });
const unedited: Edit = { editor: null, lastEditedAt: null };
const none = { found: null, retiredKey: false, newer: false };

test('state counts only from the router with a valid signature for this issue', () => {
  const good = c(1, BOT, sign(KEY, 7, 'state', renderState(state)));
  assert.deepEqual(stateFrom([good], 7, KEY), { found: { id: 1, state }, retiredKey: false, newer: false });
  assert.deepEqual(stateFrom([good], 8, KEY), none);
  assert.deepEqual(stateFrom([c(2, BOT, renderState(state))], 7, KEY), none, 'unsigned');
  assert.deepEqual(stateFrom([c(3, 'mallory', good.body)], 7, KEY), none, 'wrong author');
  assert.deepEqual(stateFrom([c(4, BOT, good.body.replace('"ci"', '"ready"'))], 7, KEY), none, 'edited');
});

test('a forged state comment after the real one does not hide it', () => {
  const good = c(1, BOT, sign(KEY, 7, 'state', renderState(state)));
  const forged = c(2, BOT, renderState({ ...state, stage: 'ready' }));
  assert.equal(stateFrom([good, forged], 7, KEY).found?.id, 1);
});

test('state signed with a replaced key is reported as that, not as missing', () => {
  const old = c(1, BOT, sign(OLD_KEY, 7, 'state', renderState(state)));
  assert.deepEqual(stateFrom([old], 7, KEY), { found: null, retiredKey: true, newer: false });
});

test('a signed state this release writes but cannot read is the newest word: it is left alone, never replaced by an older comment or by no state', () => {
  const SHA_ = 'f'.repeat(40);
  const protocol = { factorySha: SHA_, outputVersion: 2, stateVersion: 3 };
  const v3 = (over: Record<string, unknown>) => {
    const body = renderState({ ...state, protocol } as FactoryState);
    const json = JSON.parse(/<!-- factory:state (.*) -->/.exec(body)?.[1] ?? '{}') as Record<string, unknown>;
    return c(2, BOT, sign(KEY, 7, 'state', `<!-- factory:state ${JSON.stringify({ ...json, ...over })} -->\nFactory: **ci**`));
  };
  const older = c(1, BOT, sign(KEY, 7, 'state', renderState(state)));
  const left = { found: null, retiredKey: false, newer: true };
  // An attempt with no protocol, with a malformed one, and one that is not an object.
  const { protocol: _gone, ...without } = { v: 3, ...JSON.parse(/<!-- factory:state (.*) -->/.exec(renderState({ ...state, protocol } as FactoryState))?.[1] ?? '{}') } as Record<string, unknown>;
  const missing = c(2, BOT, sign(KEY, 7, 'state', `<!-- factory:state ${JSON.stringify({ ...without, v: 3 })} -->\nFactory: **ci**`));
  for (const [name, comment] of [['no protocol', missing], ['a short sha', v3({ protocol: { ...protocol, factorySha: 'abc' } })], ['a missing field', v3({ protocol: { factorySha: SHA_, outputVersion: 2 } })], ['a protocol that is a string', v3({ protocol: 'x' })]] as const) {
    assert.deepEqual(stateFrom([older, comment], 7, KEY), left, name);
    assert.deepEqual(stateFrom([comment], 7, KEY), left, `${name}, alone`);
  }
  // Additive keys beside valid fixed ones are tolerated, and the state reads.
  const additive = v3({ protocol: { ...protocol, note: 'later patch' } });
  assert.equal(stateFrom([older, additive], 7, KEY).found?.id, 2);
  assert.deepEqual(stateFrom([older, additive], 7, KEY).found?.state.protocol, protocol, 'and the extra key is not carried');
  // An unsigned or forged unreadable comment is still skipped, as any unsigned one is.
  assert.equal(stateFrom([older, c(3, BOT, missing.body.replace(/\n<!-- factory:sig.*$/s, ''))], 7, KEY).found?.id, 1);
});

test('state written by a newer release is reported as that, and one this release writes is read', () => {
  const newer = c(1, BOT, sign(KEY, 7, 'state', renderState(state).replace('"v":1', `"v":${STATE_VERSION + 1}`)));
  assert.deepEqual(stateFrom([newer], 7, KEY), { found: null, retiredKey: false, newer: true });
  // A version nobody can read is as unreadable as a newer one, and hides the older state it replaced.
  const odd = c(2, BOT, sign(KEY, 7, 'state', renderState(state).replace('"v":1', '"v":"2"')));
  assert.deepEqual(stateFrom([c(1, BOT, sign(KEY, 7, 'state', renderState(state))), odd], 7, KEY), { found: null, retiredKey: false, newer: true });
  const two = c(3, BOT, sign(KEY, 7, 'state', renderState(state).replace('"v":1', '"v":2')));
  assert.equal(stateFrom([two], 7, KEY).found?.id, 3);
});

test('a brief counts only when signed, and carries its attempt', () => {
  const body = '<!-- factory:brief v1 -->\n## Agent Brief\n\n**Touches:**\n- `docs/a.md`';
  const signed = c(9, BOT, sign(KEY, 7, 'brief', withAttempt(body, 'mhs1abc')));
  assert.deepEqual(briefFrom([signed], 7, KEY), { id: 9, touches: ['docs/a.md'], at: signed.at, attempt: 'mhs1abc' });
  assert.equal(briefFrom([c(9, BOT, body)], 7, KEY), null);
});

test('a review counts only when signed, and carries the commit and attempt it was stamped with', () => {
  const body = '<!-- factory:review {"blocking":0,"nits":1,"sha":"abc","attempt":"mhs1abc"} -->\nFine.';
  const r = (b: string, author = BOT) => ({ nodeId: 'r', author, body: b, at: '2026-11-09T11:20:00Z', state: 'COMMENTED' });
  assert.deepEqual(reviewFrom([r(sign(KEY, 7, 'review', body))], 7, KEY), { blocking: 0, at: '2026-11-09T11:20:00Z', sha: 'abc', attempt: 'mhs1abc' });
  assert.equal(reviewFrom([r(body)], 7, KEY), null, 'unsigned');
  assert.equal(reviewFrom([r(sign(KEY, 7, 'review', body), 'mallory')], 7, KEY), null, 'wrong author');
});

test('a command counts from someone with its role, unedited or edited by someone with that role', async () => {
  const a = createAuthority(parseRoles({ queue: ['alice', 'bob'], approve: ['alice'] }), async () => null);
  const edits = (ids: number[]) => new Map<string, Edit>(ids.map((i) => [`n${i}`, unedited]));
  const bobApproves = [c(1, 'alice', '/stop', '2026-11-09T10:00:00Z'), c(2, 'bob', '/approve', '2026-11-09T12:00:00Z'), c(3, 'mallory', '/retry', '2026-11-09T13:00:00Z')];
  assert.deepEqual(await commandFrom(bobApproves, edits([1, 2, 3]), a), { command: 'stop', at: '2026-11-09T10:00:00Z', actor: 'alice' }, 'bob may queue, not approve');
  const bobRetries = [c(1, 'alice', '/stop', '2026-11-09T10:00:00Z'), c(2, 'bob', '/retry', '2026-11-09T12:00:00Z')];
  assert.deepEqual(await commandFrom(bobRetries, edits([1, 2]), a), { command: 'retry', at: '2026-11-09T12:00:00Z', actor: 'bob' });
  const tampered = edits([1, 2]).set('n2', { editor: 'mallory', lastEditedAt: '2026-11-09T12:30:00Z' });
  assert.equal((await commandFrom(bobRetries, tampered, a))?.actor, 'alice');
  assert.equal(await commandFrom(bobRetries, new Map(), a), null, 'a comment whose edit history was not looked up counts as edited');
});

test('changes requested count from the queue role only', async () => {
  const a = createAuthority(parseRoles({ queue: ['alice'] }), async () => null);
  const r = (author: string, at: string) => ({ nodeId: author, author, body: '', at, state: 'CHANGES_REQUESTED' });
  assert.deepEqual(await changesRequestedFrom([r('alice', '2026-11-09T10:00:00Z'), r('mallory', '2026-11-09T11:00:00Z')], a), { at: '2026-11-09T10:00:00Z', actor: 'alice' });
});

// ---- signed results (output contract 2) --------------------------------------------------------------------------------------

const SHA = (ch: string) => ch.repeat(40);
const PROTOCOL: AttemptProtocol = { factorySha: SHA('f'), outputVersion: 2, stateVersion: 3 };
const ATTEMPT = 'mhs1abc';
const STAMP: Stamp = { release: SHA('f'), run: '9001', runAttempt: 1, sha: SHA('b'), attempt: ATTEMPT };
const v2State = (extra: Partial<FactoryState> = {}): FactoryState => ({ ...state, stage: 'planning', attempt: ATTEMPT, protocol: PROTOCOL, ...extra });
const v1State = (extra: Partial<FactoryState> = {}): FactoryState => ({ ...state, stage: 'planning', attempt: ATTEMPT, ...extra });
const planJson = (over: Record<string, unknown> = {}) => readPlanResult({ version: 2, outcome: 'ready-for-agent', touches: ['src/'], ...over });
// What the publisher posts for a plan under contract 2, signed as it signs it.
const v2Brief = (over: Record<string, unknown> = {}, prose = 'Do the thing.\n\n### Factory\n\n**Seams:**\n- the CLI') => sign(KEY, 7, 'brief', withAttempt(renderPlan(planJson(over), prose, STAMP).text, ATTEMPT));
const rv = (body: string) => ({ nodeId: 'r', author: BOT, body, at: '2026-11-09T11:20:00Z', state: 'COMMENTED' });
const v2Review = (findings: { severity: 'blocking' | 'nit'; text: string }[] = [{ severity: 'blocking', text: 'Missing test.' }, { severity: 'nit', text: 'Name.' }]) =>
  sign(KEY, 7, 'review', renderReview(readReviewResult({ version: 2, findings }), '## Standards\nFine.', STAMP));

test('signed result survives deleted artifact: the brief\'s touches are read from the signed record alone', () => {
  // No artifact, no plan.json: only the comment the publisher signed. Its prose says nothing a reader could parse as touches.
  const comment = c(9, BOT, v2Brief());
  assert.deepEqual(briefFrom([comment], 7, KEY, v2State())?.touches, ['src/']);
  assert.deepEqual(briefFrom([comment], 7, KEY, v2State()), { id: 9, touches: ['src/'], at: comment.at, attempt: ATTEMPT });
  // Later stages read the same record, whatever attempt they run under.
  assert.deepEqual(briefFrom([comment], 7, KEY, { ...v2State(), stage: 'building', attempt: 'mhs9zzz' })?.touches, ['src/']);
  assert.deepEqual(briefFrom([comment], 7, KEY, null)?.touches, ['src/']);
});

test('a review\'s counts are read from the signed record, and agree with what the publisher derived from the findings', () => {
  const body = v2Review();
  assert.deepEqual(reviewFrom([rv(body)], 7, KEY, v2State({ stage: 'in-review' })), { blocking: 1, at: '2026-11-09T11:20:00Z', sha: SHA('b'), attempt: ATTEMPT });
  assert.equal(reviewFrom([rv(v2Review([]))], 7, KEY, v2State({ stage: 'in-review' }))?.blocking, 0);
});

test('tampered prose or JSON in a combined record fails the signature', () => {
  const brief = v2Brief();
  const edits = [brief.replace('"src/"', '"docs/"'), brief.replace('Do the thing.', 'Do another thing.'), brief.replace('- `src/`', '- `docs/`')];
  for (const body of edits) assert.equal(briefFrom([c(9, BOT, body)], 7, KEY, v2State()), null);
  const review = v2Review();
  for (const body of [review.replace('"blocking":1', '"blocking":0'), review.replace('- [blocking] Missing test.', '- [nit] Missing test.'), review.replace('Missing test.', 'Fine.')]) assert.equal(reviewFrom([rv(body)], 7, KEY, v2State()), null);
  // Re-signing the edit with the right key is the factory's act, not an attacker's: the structure still has to agree with itself.
  const forged = sign(KEY, 7, 'brief', withAttempt(renderPlan(planJson(), 'x', STAMP).text.replace('"src/"', '"docs/"'), ATTEMPT));
  assert.equal(briefFrom([c(9, BOT, forged)], 7, KEY, v2State()), null, 'JSON and the rendered Touches disagree');
});

test('a record of the current attempt is read as the attempt\'s contract says, never as the other one', () => {
  const legacy = c(9, BOT, sign(KEY, 7, 'brief', withAttempt('<!-- factory:brief v1 -->\n## Agent Brief\n\n**Touches:**\n- `docs/a.md`', ATTEMPT)));
  // Contract 2: a brief with no result record is no brief, not a Markdown one.
  assert.equal(briefFrom([legacy], 7, KEY, v2State()), null);
  assert.deepEqual(briefFrom([legacy], 7, KEY, v1State())?.touches, ['docs/a.md']);
  // A historical legacy brief is still readable to an attempt that runs under contract 2 (it is another attempt's record).
  assert.deepEqual(briefFrom([legacy], 7, KEY, { ...v2State(), stage: 'building', attempt: 'mhs9zzz' })?.touches, ['docs/a.md']);
  // Contract 1: a result marker is not read, so a planted one decides nothing.
  const planted = `<!-- factory:brief v1 -->\n<!-- factory:result ${JSON.stringify({ v: 2, stage: 'plan', release: SHA('f'), run: '1', runAttempt: 1, sha: SHA('b'), attempt: ATTEMPT, result: { version: 2, outcome: 'ready-for-agent', touches: ['docs/'] } })} -->\n## Agent Brief\n\n**Touches:**\n- \`.github/workflows/x.yml\``;
  const forged = c(10, BOT, sign(KEY, 7, 'brief', withAttempt(planted, ATTEMPT)));
  assert.deepEqual(briefFrom([forged], 7, KEY, v1State())?.touches, ['.github/workflows/x.yml']);
  // And a v2 review for a contract 1 attempt is read by its first-line marker alone.
  assert.equal(reviewFrom([rv(v2Review())], 7, KEY, v1State({ stage: 'in-review' }))?.blocking, 1);
  // A review of the current contract-2 attempt without the result record is no review.
  const plain = sign(KEY, 7, 'review', `<!-- factory:review {"blocking":0,"nits":0,"sha":"${SHA('b')}","attempt":"${ATTEMPT}"} -->\nFine.`);
  assert.equal(reviewFrom([rv(plain)], 7, KEY, v2State({ stage: 'in-review' })), null);
  assert.equal(reviewFrom([rv(plain)], 7, KEY, v1State({ stage: 'in-review' }))?.blocking, 0);
});

test('a result stamped with another attempt or release than the current one is not read', () => {
  const other = c(9, BOT, sign(KEY, 7, 'brief', withAttempt(renderPlan(planJson(), 'x', { ...STAMP, attempt: 'mhs9zzz' }).text, ATTEMPT)));
  assert.equal(briefFrom([other], 7, KEY, v2State()), null, 'the record says one attempt in its result and another on its attempt line');
  const foreign = c(9, BOT, sign(KEY, 7, 'brief', withAttempt(renderPlan(planJson(), 'x', { ...STAMP, release: SHA('e') }).text, ATTEMPT)));
  assert.equal(briefFrom([foreign], 7, KEY, v2State()), null, 'stamped by a release other than the one that started the attempt');
  assert.equal(reviewFrom([rv(sign(KEY, 7, 'review', renderReview(readReviewResult({ version: 2, findings: [] }), 'x', { ...STAMP, release: SHA('e') })))], 7, KEY, v2State({ stage: 'in-review' })), null);
});

test('state 2 legacy records stay readable, and a protocol this release does not read leaves the issue alone', () => {
  const legacy = c(1, BOT, sign(KEY, 7, 'state', renderState({ ...v1State(), failure: undefined, waits: 1 })));
  assert.equal(stateFrom([legacy], 7, KEY, currentRelease()).found?.state.protocol, undefined);
  const three = c(2, BOT, sign(KEY, 7, 'state', renderState(v2State())));
  assert.equal(stateFrom([three], 7, KEY, currentRelease()).found?.state.protocol?.outputVersion, 2);
  const old = parseReleaseManifest({ ...currentRelease(), stateReadVersions: [1, 2], stateWriteVersion: 2, outputVersions: [1] });
  assert.deepEqual(stateFrom([three], 7, KEY, old), { found: null, retiredKey: false, newer: true }, 'an attempt started under contract 2 is not ours to advance');
  assert.equal(stateFrom([legacy], 7, KEY, old).found?.id, 1);
  assert.equal(stateFrom([three], 7, KEY).found?.id, 2, 'readers that name no release (the control guards) still read the state');
});
