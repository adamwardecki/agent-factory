import assert from 'node:assert/strict';
import { test } from 'node:test';
import { STATE_VERSION } from '../router/config.ts';
import type { LatestResult, StageFailure } from '../router/failure.ts';
import {
  attemptOf,
  BRIEF_MARKER,
  type FactoryState,
  parseBriefTouches,
  parseCommand,
  parseReview,
  parseState,
  renderState,
  stampReview,
  stateVersion,
  withAttempt,
} from '../router/markers.ts';

const STATE: FactoryState = {
  stage: 'fixing',
  since: '2026-11-09T11:00:00.000Z',
  round: 2,
  attempts: 1,
  pr: 51,
  brief: 900,
  headSha: 'abc',
  fixReason: 'review',
  runs: ['https://example.test/runs/1'],
};

const marker = (v: Record<string, unknown>) => `<!-- factory:state ${JSON.stringify({ stage: 'ci', since: '2026-11-09T11:00:00.000Z', round: 0, attempts: 0, runs: [], ...v })} -->`;

test('blocked states round-trip with their reason and rebase count', () => {
  const blocked: FactoryState = { ...STATE, stage: 'blocked', blockedFrom: 'ready', blockedFor: 'rebases', rebases: 2 };
  assert.deepEqual(parseState(renderState(blocked)), blocked);
  const odd = parseState(marker({ blockedFor: 'boredom', rebases: -1 }));
  assert.equal(odd?.blockedFor, undefined);
  assert.equal(odd?.rebases, undefined);
});

test('a state whose since is not a time is rejected; an unreadable failedAt is dropped', () => {
  // A since that does not parse would make every age check NaN, and the issue would never retry or count as stuck.
  assert.equal(parseState(marker({ since: 'yesterday' })), null);
  assert.equal(parseState(marker({ failedAt: 'soon' }))?.failedAt, undefined);
  assert.equal(parseState(marker({ failedAt: '2026-11-09T11:30:00Z' }))?.failedAt, '2026-11-09T11:30:00Z');
});

test('state comments round-trip', () => {
  const body = renderState(STATE);
  assert.match(body, /^\*\*Fixing\*\* · since 2026-11-09 11:00 UTC$/m);
  assert.match(body, /fix round 2/);
  // The machine state is the record; the words under it are only a projection of it.
  assert.match(body, /^<!-- factory:state \{.*\} -->\n\*\*Fixing\*\*/s);
  assert.deepEqual(parseState(body), STATE);
});

test('state parsing rejects missing, malformed and unknown-stage markers', () => {
  assert.equal(parseState('hello'), null);
  assert.equal(parseState('<!-- factory:state {not json} -->'), null);
  assert.equal(parseState('<!-- factory:state {"stage":"shipping","since":"x","round":0,"attempts":0,"runs":[]} -->'), null);
});

test('brief touches are read from the Factory block', () => {
  const body = [
    BRIEF_MARKER,
    '## Agent Brief',
    '**Summary:** add a thing',
    '### Factory',
    '**Seams:**',
    '- the record tool call',
    '',
    '**Touches:**',
    '',
    '- `plugin/servers/tracker/src/report.ts`',
    '* tests/tracker/report-activity.test.ts',
    '',
    '### Notes',
    'Trailing text',
  ].join('\n');
  assert.deepEqual(parseBriefTouches(body), ['plugin/servers/tracker/src/report.ts', 'tests/tracker/report-activity.test.ts']);
});

test('a brief without the marker or the Touches heading has no touches', () => {
  assert.equal(parseBriefTouches('**Touches:**\n- `a.ts`'), null);
  assert.equal(parseBriefTouches(`${BRIEF_MARKER}\n## Agent Brief`), null);
});

test('review markers carry the blocking count', () => {
  assert.deepEqual(parseReview('<!-- factory:review {"blocking":2,"nits":1} -->\n## Standards'), { blocking: 2, nits: 1, sha: null, attempt: null });
  assert.equal(parseReview('<!-- factory:review {"blocking":"2"} -->'), null);
  assert.equal(parseReview('LGTM'), null);
});

test('commands are a slash word at the start of the comment', () => {
  assert.equal(parseCommand('/approve'), 'approve');
  assert.equal(parseCommand('  /stop please\nthanks'), 'stop');
  assert.equal(parseCommand('/retry'), 'retry');
  assert.equal(parseCommand('/approved'), null);
  assert.equal(parseCommand('please /approve'), null);
  assert.equal(parseCommand('/approve-not-yet'), null);
  assert.equal(parseCommand('/approve.'), null);
  assert.equal(parseCommand('/stop-it'), null);
  assert.equal(parseCommand('/approve\nlooks good'), 'approve');
});

test('a full state round-trips', () => {
  const full: FactoryState = {
    stage: 'blocked',
    since: '2026-11-09T11:00:00.000Z',
    round: 3,
    attempts: 2,
    failedAt: '2026-11-09T11:30:00.000Z',
    pr: 51,
    brief: 900,
    approvalFor: 'diff',
    blockedFrom: 'ci',
    headSha: 'abc',
    fixReason: 'ci',
    queuedBy: 'alice',
    attempt: 'mhs1abc',
    verifiedSha: 'def',
    resume: 'review',
    runs: ['https://example.test/runs/1', 'https://example.test/runs/2'],
  };
  assert.deepEqual(parseState(renderState(full)), full);
});

test('state JSON cannot close its own comment', () => {
  const s = { ...STATE, headSha: 'x} -->' };
  const body = renderState(s);
  assert.equal(body.indexOf('-->'), body.lastIndexOf('-->'));
  assert.deepEqual(parseState(body), s);
});

test('state counters must be integers in range', () => {
  const base = { stage: 'ci', since: '2026-11-09T11:00:00Z', round: 0, attempts: 0, runs: [] };
  const body = (v: object) => `<!-- factory:state ${JSON.stringify({ ...base, ...v })} -->`;
  assert.notEqual(parseState(body({})), null);
  for (const bad of [{ round: -1 }, { round: 1.5 }, { attempts: -1 }, { attempts: 1.5 }]) assert.equal(parseState(body(bad)), null, JSON.stringify(bad));
  for (const bad of [{ pr: 0 }, { pr: -1 }, { pr: 1.5 }, { brief: 0 }, { brief: 2.5 }]) {
    const s = parseState(body(bad));
    assert.ok(s, JSON.stringify(bad));
    assert.equal(s.pr, undefined);
    assert.equal(s.brief, undefined);
  }
});

test('markers count only at the start of the body', () => {
  const state = renderState(STATE);
  assert.equal(parseState(`hello\n${state}`), null);
  assert.deepEqual(parseState(`\n  ${state}`), STATE);
  assert.equal(parseReview('LGTM\n<!-- factory:review {"blocking":0} -->'), null);
  assert.equal(parseBriefTouches(`Quoting:\n${BRIEF_MARKER}\n**Touches:**\n- \`a.ts\``), null);
  assert.deepEqual(parseBriefTouches(`\n${BRIEF_MARKER}\n**Touches:**\n- \`a.ts\``), ['a.ts']);
});

test('a review quoting a marker later in its text uses the one at the top', () => {
  const body = '<!-- factory:review {"blocking":1,"nits":0} -->\nThe diff adds `<!-- factory:review {"blocking":0} -->` to a doc.';
  assert.deepEqual(parseReview(body), { blocking: 1, nits: 0, sha: null, attempt: null });
});

test('review counts must be non-negative integers', () => {
  assert.equal(parseReview('<!-- factory:review {"blocking":-1} -->'), null);
  assert.equal(parseReview('<!-- factory:review {"blocking":1.5} -->'), null);
  assert.deepEqual(parseReview('<!-- factory:review {"blocking":0,"nits":-1} -->'), { blocking: 0, nits: 0, sha: null, attempt: null });
  assert.deepEqual(parseReview('<!-- factory:review {"blocking":0,"nits":1.5} -->'), { blocking: 0, nits: 0, sha: null, attempt: null });
});

const brief = (...touches: string[]) => [BRIEF_MARKER, '## Agent Brief', '**Touches:**', ...touches].join('\n');

test('a loose Touches list with blank lines between bullets keeps every entry', () => {
  assert.deepEqual(parseBriefTouches(brief('- `a.ts`', '', '- `plugin/hooks/gates.ts`', '', '* b.ts', '')), ['a.ts', 'plugin/hooks/gates.ts', 'b.ts']);
});

test('annotated Touches bullets yield their paths', () => {
  assert.deepEqual(parseBriefTouches(brief('- `a.ts` (new file)', '- b.ts: add a test', '- `c.ts`, the entry', '**Seams:**', '- not a path')), ['a.ts', 'b.ts', 'c.ts']);
});

test('a Touches bullet naming several backticked paths keeps all of them', () => {
  assert.deepEqual(parseBriefTouches(brief('- `docs/x.md` and `plugin/hooks/gates.ts`')), ['docs/x.md', 'plugin/hooks/gates.ts']);
});

test('a stray paragraph inside the Touches section voids the list', () => {
  assert.equal(parseBriefTouches(brief('- `a.ts`', '', 'Also the hooks.', '- `b.ts`')), null);
  assert.equal(parseBriefTouches(brief('- `a.ts`', '-')), null);
});

test('two Touches headings void the list', () => {
  assert.equal(parseBriefTouches(brief('- `a.ts`', '### More', '**TOUCHES:**', '- `plugin/hooks/gates.ts`')), null);
});

test('approval fields round-trip; malformed ones are dropped', () => {
  const s: FactoryState = {
    ...STATE,
    stage: 'awaiting-approval',
    approvalFor: 'diff',
    approvedTouches: ['plugin/hooks', 'docs/x.md'],
    approvalSha: 'sha-2',
    approvedSha: 'sha-1',
    afterApproval: 'fix',
    ciRun: 'https://github.com/o/r/actions/runs/12',
  };
  assert.deepEqual(parseState(renderState(s)), s);
  const odd = parseState(marker({ approvedTouches: 'plugin/hooks', approvedSha: '', approvalSha: 7, afterApproval: 'merge', ciRun: 3 }));
  assert.ok(odd);
  for (const k of ['approvedTouches', 'approvedSha', 'approvalSha', 'afterApproval', 'ciRun'] as const) assert.equal(odd[k], undefined, k);
  assert.deepEqual(parseState(marker({ approvedTouches: ['a.ts', 3, null] }))?.approvedTouches, ['a.ts']);
});

test('the gated head and the no-PR block reason round-trip; an empty gated head is dropped', () => {
  const s: FactoryState = { ...STATE, stage: 'blocked', blockedFrom: 'in-review', blockedFor: 'no-pr', gatedSha: 'sha-3' };
  assert.deepEqual(parseState(renderState(s)), s);
  assert.equal(parseState(marker({ gatedSha: '' }))?.gatedSha, undefined);
  assert.equal(parseState(marker({ gatedSha: 7 }))?.gatedSha, undefined);
  // An empty fixer head would never equal a PR head and so would pass for "the fixer pushed nothing" the wrong way.
  assert.equal(parseState(marker({ headSha: '' }))?.headSha, undefined);
});

test('the state comment carries its version; a newer one is not parsed', () => {
  const body = renderState({ stage: 'queued', since: '2026-11-09T11:00:00.000Z', round: 0, attempts: 0, runs: [] });
  assert.match(body, /^<!-- factory:state \{"v":1,/);
  assert.equal(stateVersion(body), 1);
  assert.notEqual(parseState(body.replace('"v":1', '"v":2')), null, 'this release reads version 2');
  const newer = body.replace('"v":1', `"v":${STATE_VERSION + 1}`);
  assert.equal(stateVersion(newer), STATE_VERSION + 1);
  assert.equal(parseState(newer), null);
  assert.equal(stateVersion(body.replace('"v":1,', '')), 1, 'a state without a version is version 1');
  assert.equal(stateVersion('hello'), null);
});

test('a version that is not a whole number above zero is unknown, never read as version 1', () => {
  const body = renderState({ stage: 'queued', since: '2026-11-09T11:00:00.000Z', round: 0, attempts: 0, runs: [] });
  for (const v of ['"3"', '2.5', '0', '-1', 'null', 'true', '1e9']) {
    const bad = body.replace('"v":1', `"v":${v}`);
    assert.equal(parseState(bad), null, v);
    assert.ok(stateVersion(bad) !== null && (stateVersion(bad) ?? 0) > STATE_VERSION, `${v} reads as newer than anything this release knows`);
  }
});

const FAILURE: StageFailure = {
  version: 1,
  stage: 'verify',
  attempt: 'mhs1abc',
  runId: 9,
  runAttempt: 1,
  sourceSha: 'a'.repeat(40),
  status: 'failed',
  category: 'tests',
  code: 'tests-failed',
  failedStep: 'Test',
  retryable: false,
  summary: 'The configured tests failed on the PR head.',
  recoveryAction: 'await-fixer',
};
const RESULT: LatestResult = { stage: 'verify', status: 'failed', at: '2026-11-09T11:30:00.000Z', url: 'https://github.com/o/r/actions/runs/9', code: 'tests-failed' };

test('only a state that needs the new fields is written as version 2, so the bridge release can still read the rest', () => {
  assert.match(renderState(STATE), /"v":1,/);
  assert.match(renderState({ ...STATE, stage: 'blocked', blockedFrom: 'ci', blockedFor: 'stop' }), /"v":1,/, 'a block reason the bridge knows');
  for (const extra of [{ failure: FAILURE }, { latestResult: RESULT }, { stage: 'blocked' as const, blockedFrom: 'ci' as const, blockedFor: 'environment' as const }, { blockedFor: 'cancelled' as const }, { blockedFor: 'unclassified' as const }]) {
    const body = renderState({ ...STATE, ...extra });
    assert.match(body, /^<!-- factory:state \{"v":2,/, JSON.stringify(extra));
    assert.equal(stateVersion(body), 2);
  }
});

test('failure and latest result round-trip in a fixed order, so the router can compare what it wrote with what it reads', () => {
  const s: FactoryState = { ...STATE, stage: 'blocked', blockedFrom: 'ci', blockedFor: 'environment', failure: FAILURE, latestResult: RESULT };
  assert.deepEqual(parseState(renderState(s)), s);
  // What parseState hands back renders to the same bytes again, which is what the router compares (mutations.ts canonical).
  const once = parseState(renderState(s)) ?? STATE;
  assert.equal(renderState(parseState(renderState(once)) ?? STATE), renderState(once));
  // Failure keys written in another order, with an extra field, come back in the canonical one.
  const shuffled = { ...s, failure: Object.fromEntries(Object.entries({ ...FAILURE, extra: 1 }).reverse()) };
  assert.equal(renderState(parseState(renderState(shuffled as unknown as FactoryState)) ?? STATE), renderState(once));
});

test('the wait count is version 2, round-trips, and a malformed one is dropped', () => {
  const waiting: FactoryState = { ...STATE, waits: 3 };
  assert.match(renderState(waiting), /"v":2,/);
  assert.equal(parseState(renderState(waiting))?.waits, 3);
  assert.equal(parseState(marker({ v: 2, waits: -1 }))?.waits, undefined);
  assert.equal(parseState(marker({ v: 2, waits: 1.5 }))?.waits, undefined);
  assert.equal(parseState(marker({ v: 2, blockedFor: 'waits' }))?.blockedFor, 'waits');
  assert.match(renderState({ ...STATE, stage: 'blocked', blockedFrom: 'ci', blockedFor: 'waits' }), /"v":2,/);
});

test('a malformed failure or latest result is dropped, and the state still reads', () => {
  const bad = parseState(marker({ v: 2, failure: { ...FAILURE, recoveryAction: 'rm -rf /' }, latestResult: { ...RESULT, url: 'ftp://x' } }));
  assert.ok(bad);
  assert.equal(bad.failure, undefined);
  assert.equal(bad.latestResult, undefined);
  assert.equal(parseState(marker({ v: 2, failure: 'oops' }))?.failure, undefined);
  assert.equal(parseState(marker({ blockedFor: 'weather' }))?.blockedFor, undefined);
  assert.equal(parseState(marker({ v: 2, blockedFor: 'environment' }))?.blockedFor, 'environment');
});

test('malformed attempt, verified head and resume fields are dropped', () => {
  const body = (extra: string) => `<!-- factory:state {"stage":"waiting","since":"2026-11-09T11:00:00.000Z","round":0,"attempts":0,"runs":[],${extra}} -->`;
  assert.equal(parseState(body('"attempt":"A B"'))?.attempt, undefined);
  assert.equal(parseState(body('"verifiedSha":""'))?.verifiedSha, undefined);
  assert.equal(parseState(body('"resume":"deploy"'))?.resume, undefined);
  assert.equal(parseState(body('"resume":"verify"'))?.resume, 'verify');
});

test('the publish job stamps a review with the commit and attempt, replacing whatever was there', () => {
  const stamped = stampReview('<!-- factory:review {"blocking":1,"nits":2,"sha":"forged","attempt":"forged"} -->\n## Standards', 'abc', 'mhs1abc');
  assert.equal(stamped, '<!-- factory:review {"blocking":1,"nits":2,"sha":"abc","attempt":"mhs1abc"} -->\n## Standards');
  assert.deepEqual(parseReview(stamped ?? ''), { blocking: 1, nits: 2, sha: 'abc', attempt: 'mhs1abc' });
  assert.equal(stampReview('LGTM', 'abc', 'mhs1abc'), null);
});

test('the attempt line counts only at the end of the body, just above the signature', () => {
  const body = withAttempt('The brief.\n\n', 'mhs1abc');
  assert.equal(body, 'The brief.\n<!-- factory:attempt mhs1abc -->');
  assert.equal(attemptOf(body), 'mhs1abc');
  assert.equal(attemptOf(`${body}\n<!-- factory:sig 0123abcd.${'a'.repeat(64)} -->\r\n`), 'mhs1abc');
  assert.equal(attemptOf(`<!-- factory:attempt quoted1 -->\nmore text`), null, 'a quoted line earlier in the text is not the attempt');
  assert.equal(attemptOf('no attempt'), null);
});

// ---- state 3: the attempt's protocol --------------------------------------------------------------------------------------

const SHA_A = 'a'.repeat(40);
const PROTOCOL = { factorySha: SHA_A, outputVersion: 2, stateVersion: 3 } as const;
const ATTEMPT_ID = 'mhs1abc';

test('an attempt that carries a protocol is written as state 3, and only it is', () => {
  const planning: FactoryState = { ...STATE, stage: 'planning', attempt: ATTEMPT_ID, protocol: { ...PROTOCOL } };
  const body = renderState(planning);
  assert.match(body, /^<!-- factory:state \{"v":3,/);
  assert.equal(stateVersion(body), 3);
  assert.deepEqual(parseState(body), planning);
  // The version still follows what the state holds: no protocol, no state 3.
  assert.match(renderState({ ...STATE, stage: 'planning', attempt: ATTEMPT_ID }), /"v":1,/);
  // What is read back renders to the same bytes again, which is what the router compares (mutations.ts canonical).
  const once = renderState(parseState(body) ?? STATE);
  assert.equal(renderState(parseState(once) ?? STATE), once);
  assert.match(once, /"protocol":\{"factorySha":"a+","outputVersion":2,"stateVersion":3\}/);
  // A failure on a state that has a protocol stays version 3: the version says what the release must read.
  assert.match(renderState({ ...planning, failure: FAILURE }), /"v":3,/);
});

test('state 3 is read with its protocol, and states 1 and 2 stay readable as legacy', () => {
  assert.equal(parseState(marker({ v: 3, stage: 'planning', attempt: ATTEMPT_ID, protocol: PROTOCOL }))?.protocol?.outputVersion, 2);
  for (const v of [1, 2]) {
    const legacy = parseState(marker({ v, stage: 'planning', attempt: ATTEMPT_ID }));
    assert.ok(legacy, `state ${v} is readable`);
    assert.equal(legacy.protocol, undefined, 'a legacy record has no protocol; it is never given one');
  }
});

test('a state-3 attempt without a valid protocol fails closed, and a protocol cannot sit in an older state or on no attempt', () => {
  const planning = { v: 3, stage: 'planning', attempt: ATTEMPT_ID };
  assert.equal(parseState(marker(planning)), null, 'state 3 with an attempt and no protocol');
  for (const bad of [{ ...PROTOCOL, outputVersion: 3 }, { ...PROTOCOL, factorySha: 'abc' }, { ...PROTOCOL, outputVersion: 2, stateVersion: undefined }, { outputVersion: 2, stateVersion: 3 }, 'v2', 2, null]) {
    assert.equal(parseState(marker({ ...planning, protocol: bad })), null, JSON.stringify(bad));
  }
  // An unknown additive key beside the three fixed, valid ones is tolerated and not carried (router/protocol.ts parseProtocol).
  assert.deepEqual(parseState(marker({ ...planning, protocol: { ...PROTOCOL, extra: 1 } }))?.protocol, PROTOCOL);
  assert.equal(parseState(marker({ v: 2, stage: 'planning', attempt: ATTEMPT_ID, protocol: PROTOCOL })), null, 'a protocol in a state that predates protocols');
  assert.equal(parseState(marker({ v: 3, stage: 'ready', protocol: PROTOCOL })), null, 'a protocol with no attempt to belong to');
  // A state-3 record of a stage that holds no attempt is fine: only a running attempt needs a protocol.
  assert.ok(parseState(marker({ v: 3, stage: 'ready' })));
  assert.equal(parseState(marker({ v: 3, stage: 'planning', attempt: ATTEMPT_ID, protocol: { ...PROTOCOL, stateVersion: 4 } })), null, 'an attempt cannot come from a later state than the record');
});

test('a state with a protocol and no attempt is written without it', () => {
  // The stages that hold no attempt (a block, a wait) carry no protocol: it belongs to a running attempt.
  const body = renderState({ ...STATE, stage: 'waiting', protocol: { ...PROTOCOL } });
  assert.doesNotMatch(body, /protocol/);
  assert.equal(parseState(body)?.protocol, undefined);
});
