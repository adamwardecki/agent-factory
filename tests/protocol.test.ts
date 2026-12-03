import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { STATE_VERSION } from '../router/config.ts';
import { ControlBlocked } from '../router/control.ts';
import type { FactoryState } from '../router/markers.ts';
import { assertProtocol, outputs, type Prepared, refuse, writeInputs } from '../router/prepare.ts';
import { type AttemptProtocol, acceptProtocol, currentRelease, legacyProtocol, newAttemptProtocol, OUTPUT_WRITE_VERSION, parseProtocol, protocolOf, protocolProblem, sameRelease } from '../router/protocol.ts';
import { parseReleaseManifest, type ReleaseManifest } from '../router/release-manifest.ts';
import { parseRepoConfig } from '../router/repo-config.ts';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

const manifest = (over: Partial<ReleaseManifest> = {}): ReleaseManifest =>
  parseReleaseManifest({ manifestVersion: 1, version: '1.0.0-test', minimumNode: '22.18.0', configVersions: [1], callerInterface: 1, stateReadVersions: [1, 2, 3], stateWriteVersion: 3, outputVersions: [1, 2], capabilities: [], callers: ['factory-router.yml'], ...over });

const explicit = (over: Partial<AttemptProtocol> = {}): AttemptProtocol => ({ factorySha: A, outputVersion: 2, stateVersion: 3, ...over });

test('a protocol is accepted when the release reads its contract and its state version', () => {
  assert.equal(acceptProtocol(manifest(), explicit()), true);
  assert.equal(acceptProtocol(manifest(), explicit({ outputVersion: 1 })), true);
  // A release that does not write contract 2 (or state 3) cannot run an attempt started under it.
  assert.equal(acceptProtocol(manifest({ outputVersions: [1] }), explicit()), false);
  assert.equal(acceptProtocol(manifest({ stateReadVersions: [1, 2], stateWriteVersion: 2 }), explicit()), false);
  // The producing release must be a release: not empty, not a short SHA.
  assert.equal(acceptProtocol(manifest(), explicit({ factorySha: '' })), false);
  assert.equal(acceptProtocol(manifest(), explicit({ factorySha: 'abc123' })), false);
  // An explicit protocol cannot claim a state that predates protocols.
  assert.equal(acceptProtocol(manifest({ stateReadVersions: [1, 2, 3] }), explicit({ stateVersion: 2 })), false);
});

test('a legacy record maps only to contract 1 and an unknown producing release', () => {
  const legacy = protocolOf({}, 2);
  assert.deepEqual(legacy, { factorySha: null, outputVersion: 1, stateVersion: 2 });
  assert.equal(acceptProtocol(manifest(), legacy), true);
  assert.equal(acceptProtocol(manifest(), legacyProtocol(1)), true, 'a plain healthy state is version 1');
  assert.equal(acceptProtocol(manifest({ stateReadVersions: [3], stateWriteVersion: 3 }), legacy), false, 'a release that cannot read state 2 cannot run a legacy attempt');
  assert.equal(acceptProtocol(manifest({ outputVersions: [2] }), legacy), false, 'a release that dropped contract 1 cannot run one');
  // Nothing makes a legacy record look like a newer one.
  assert.equal(acceptProtocol(manifest(), { factorySha: null, outputVersion: 1, stateVersion: 3 }), false);
  assert.deepEqual(protocolOf({ protocol: explicit() }, 3), explicit());
});

test('an unknown producing release is the same as no release', () => {
  assert.equal(sameRelease(A, A), true);
  assert.equal(sameRelease(A, B), false);
  assert.equal(sameRelease(null, null), false);
  assert.equal(sameRelease(null, A), false);
  assert.equal(sameRelease('', ''), false, 'two empty values are not the same release');
  assert.equal(sameRelease('abc', 'abc'), false, 'a short value is not a release');
});

test('parseProtocol reads exactly the three fields and fails closed', () => {
  assert.deepEqual(parseProtocol({ factorySha: A, outputVersion: 2, stateVersion: 3 }), explicit());
  assert.deepEqual(parseProtocol({ factorySha: A, outputVersion: 1, stateVersion: 4 }), explicit({ outputVersion: 1, stateVersion: 4 }));
  // Additive keys beside valid fixed ones are tolerated, and not carried; with a bad fixed field they change nothing.
  assert.deepEqual(parseProtocol({ factorySha: A, outputVersion: 2, stateVersion: 3, extra: 1, other: { a: 1 } }), explicit());
  assert.equal(parseProtocol({ factorySha: A, outputVersion: 3, stateVersion: 3, extra: 1 }), null);
  assert.equal(parseProtocol({ factorySha: A, outputVersion: 2, extra: 1 }), null);
  const bad: unknown[] = [
    null,
    [],
    'x',
    {},
    { factorySha: A, outputVersion: 2 },
    { factorySha: '', outputVersion: 2, stateVersion: 3 },
    { factorySha: 'A'.repeat(40), outputVersion: 2, stateVersion: 3 },
    { factorySha: A, outputVersion: 3, stateVersion: 3 },
    { factorySha: A, outputVersion: '2', stateVersion: 3 },
    { factorySha: A, outputVersion: 2, stateVersion: 2 },
    { factorySha: A, outputVersion: 2, stateVersion: 3.5 },
    { factorySha: A, outputVersion: 2, stateVersion: '3' },
  ];
  for (const raw of bad) assert.equal(parseProtocol(raw), null, JSON.stringify(raw));
});

test('a new attempt is bound to the running commit and the newest contract this release writes', () => {
  assert.deepEqual(newAttemptProtocol(A), { factorySha: A, outputVersion: OUTPUT_WRITE_VERSION, stateVersion: STATE_VERSION });
  assert.throws(() => newAttemptProtocol(''), /full commit SHA/);
  assert.throws(() => newAttemptProtocol('main'), /full commit SHA/);
  assert.equal(acceptProtocol(currentRelease(), newAttemptProtocol(A)), true, 'this release runs what it starts');
});

test('a run may act only for the contract and the release its attempt was started under', () => {
  const m = manifest();
  assert.equal(protocolProblem(explicit(), { factorySha: A, outputVersion: 2 }, m), null);
  assert.match(protocolProblem(explicit(), { factorySha: B, outputVersion: 2 }, m) ?? '', /started by release a+, but this run is "b+"/);
  assert.match(protocolProblem(explicit(), { factorySha: A, outputVersion: 1 }, m) ?? '', /contract 2, but this run was given 1/);
  assert.match(protocolProblem(explicit(), { factorySha: '', outputVersion: 2 }, m) ?? '', /started by release/, 'an unknown running release matches nothing');
  assert.match(protocolProblem(explicit(), { factorySha: A, outputVersion: 2 }, manifest({ outputVersions: [1] })) ?? '', /does not read/);
  // A legacy attempt runs under contract 1 whichever release is running it, and under no other.
  assert.equal(protocolProblem(legacyProtocol(1), { factorySha: B, outputVersion: 1 }, m), null);
  assert.match(protocolProblem(legacyProtocol(1), { factorySha: B, outputVersion: 2 }, m) ?? '', /contract 1, but this run was given 2/);
  assert.match(protocolProblem(legacyProtocol(2), { factorySha: B, outputVersion: 1 }, manifest({ stateReadVersions: [3], stateWriteVersion: 3 })) ?? '', /legacy record/);
});

test('the release this checkout ships runs the protocol it starts, and reads every state version it may meet', () => {
  const m = currentRelease();
  assert.deepEqual(m, parseReleaseManifest(JSON.parse(readFileSync(new URL('../release.json', import.meta.url), 'utf8'))));
  // Plain healthy states stay at version 1 and failures at 2, so a release that writes state 3 reads all of them.
  for (let v = 1; v <= STATE_VERSION; v++) assert.ok(m.stateReadVersions.includes(v), `reads state ${v}`);
  assert.ok(m.outputVersions.includes(OUTPUT_WRITE_VERSION));
});

// ---- prepare: the protocol reaches the stage jobs from the signed state and from nowhere else ------------------------------

const SETUP = { stage: 'planning' as const, since: '2026-11-09T11:00:00.000Z', round: 0, attempts: 0, runs: [], attempt: 'mhs1abc' };
const bound = (over: Partial<AttemptProtocol> = {}): FactoryState => ({ ...SETUP, protocol: explicit(over) });
const CONFIG = parseRepoConfig({ version: 1, roles: { queue: ['alice'] }, commands: { test: 'npm test' } });
const prepared = (workflow: 'plan' | 'build', state: FactoryState): Prepared => ({ workflow, attempt: 'mhs1abc', defaultBranch: 'main', baseSha: B, branchSha: null, state });

test('prepare releases the attempt\'s output version from its signed protocol, and 1 for a legacy attempt', () => {
  assert.equal(outputs(prepared('plan', bound()), CONFIG)['output-version'], '2');
  assert.equal(outputs(prepared('plan', bound({ outputVersion: 1 })), CONFIG)['output-version'], '1');
  assert.equal(outputs(prepared('plan', SETUP), CONFIG)['output-version'], '1', 'a legacy attempt has contract 1');
  // The commit that ran prepare, for the publisher to compare with its own.
  assert.equal(outputs({ ...prepared('plan', bound()), factorySha: A }, CONFIG)['prepared-sha'], A);
  assert.equal(outputs(prepared('plan', SETUP), CONFIG)['prepared-sha'], '', 'a caller that names no running commit releases none');
});

test('prepare writes output-contract for every stage, whatever the checkout or the artifact already holds', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-in-'));
  try {
    // A plan has no context.md: the contract file is still there.
    writeInputs(dir, prepared('plan', bound()), { context: null, ciRunId: null });
    assert.equal(readFileSync(join(dir, 'output-contract'), 'utf8'), '2\n');
    assert.equal(existsSync(join(dir, 'context.md')), false);
    // A planted or stale file, a link, even a directory, is replaced with the value of the trusted attempt.
    writeFileSync(join(dir, 'output-contract'), '1\n');
    writeInputs(dir, prepared('build', bound()), { context: '# ctx', ciRunId: null });
    assert.equal(readFileSync(join(dir, 'output-contract'), 'utf8'), '2\n');
    const outside = join(dir, 'outside');
    writeFileSync(outside, 'keep');
    rmSync(join(dir, 'output-contract'));
    symlinkSync(outside, join(dir, 'output-contract'));
    writeInputs(dir, prepared('plan', bound()), { context: null, ciRunId: null });
    assert.equal(readFileSync(outside, 'utf8'), 'keep', 'the link was replaced, not written through');
    assert.equal(readFileSync(join(dir, 'output-contract'), 'utf8'), '2\n');
    rmSync(join(dir, 'output-contract'));
    mkdirSync(join(dir, 'output-contract', 'x'), { recursive: true });
    writeInputs(dir, prepared('plan', SETUP), { context: null, ciRunId: null });
    assert.equal(readFileSync(join(dir, 'output-contract'), 'utf8'), '1\n', 'a legacy attempt is always told 1');
    // The stage's other inputs are rewritten, and a stale one is gone.
    writeFileSync(join(dir, 'ci-run-id'), '9\n');
    writeInputs(dir, prepared('build', bound()), { context: '# ctx', ciRunId: null });
    assert.equal(existsSync(join(dir, 'ci-run-id')), false);
    assert.equal(readFileSync(join(dir, 'context.md'), 'utf8'), '# ctx');
    writeInputs(dir, prepared('build', bound()), { context: '# ctx', ciRunId: '1234' });
    assert.equal(readFileSync(join(dir, 'ci-run-id'), 'utf8'), '1234\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prepare refuses an attempt of another release or contract as a configuration error, which blocks and is never waited out', () => {
  const m = manifest();
  assert.doesNotThrow(() => assertProtocol(bound(), A, m));
  assert.doesNotThrow(() => assertProtocol(SETUP, B, m), 'a legacy attempt runs under any release that reads it');
  const other = (): unknown => assertProtocol(bound(), B, m);
  assert.throws(other, (e: unknown) => e instanceof ControlBlocked && e.reason === 'protocol-mismatch' && e.unverified && /started by release a+/.test(e.message));
  assert.throws(() => assertProtocol(bound(), '', m), ControlBlocked, 'a run that does not know its release cannot show it is the one');
  assert.throws(() => assertProtocol(bound(), A, manifest({ outputVersions: [1] })), /does not read/);
  // The workflow reads it as a mismatch of release and caller, not as a refusal that a resume would cure.
  const file = join(mkdtempSync(join(tmpdir(), 'factory-out-')), 'out');
  writeFileSync(file, '');
  assert.equal(refuse(new ControlBlocked('protocol-mismatch', 'x'), file), true);
  assert.equal(readFileSync(file, 'utf8'), 'pin-mismatch=true\n');
});
