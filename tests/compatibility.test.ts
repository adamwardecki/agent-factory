// What may replace what: the caller reader, the compatibility decision, the installed-release check, the allowed-actions policy and the
// version-1 schema. The decision is pure, so it is exercised with real manifests (the ones the release ships and ones built from them)
// and with reports built the way the control workflow builds them.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { assessCompatibility, checkCompatibility, configProblem, evaluatePolicy, inferManifest, installedProblems, releaseAt } from '../cli/compatibility.ts';
import { resolveRelease } from '../cli/release.ts';
import { CallerSyntaxError, callerInterfaces, parsePin, readCallerPins } from '../cli/repo.ts';
import { ConfigError } from '../router/config.ts';
import { parsePins } from '../router/control.ts';
import { baseReport, type ControlIssue, type ControlReport, parseControlReport } from '../router/control-report.ts';
import { type FactoryState, renderState } from '../router/markers.ts';
import { currentRelease } from '../router/protocol.ts';
import { parseReleaseManifest, type ReleaseManifest } from '../router/release-manifest.ts';
import { parseRepoConfig } from '../router/repo-config.ts';
import { CALLERS, callerVars, render } from '../scripts/render-callers.ts';
import { factoryWith, NEXT, PIN, resolvedRelease, templates } from './cli-fixtures.ts';
import { INVALID, VALID } from './config-v1-fixtures.ts';
import { fake } from './fake-github.ts';
import { ATTEMPT, SINCE } from './guard-fixtures.ts';
import { check } from './json-schema-lite.ts';

// ---- reading a caller -------------------------------------------------------------------------------------------------------

const rendered = (name: string, sha = PIN) => render(templates[name] ?? '', callerVars('o/agent-factory', sha, '*/30 * * * *'));
const uses = (ref: string) => `jobs:\n  a:\n    uses: ${ref}\n`;
const at = (workflow: string, sha = PIN, repo = 'o/agent-factory') => `${repo}/.github/workflows/${workflow}@${sha}`;
const failure = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    return String(err);
  }
  return '';
};

test('every reference of every rendered caller is read, and the runtime guard reads the same ones', () => {
  const expected: Record<string, string[]> = { 'factory-router.yml': ['router.yml'], 'factory-stage.yml': ['stage.yml', 'verify.yml'], 'factory-control.yml': ['control.yml'], 'factory-setup.yml': ['setup.yml'] };
  assert.deepEqual(Object.keys(expected).sort(), [...CALLERS].sort(), 'a new caller needs a line here');
  for (const name of CALLERS) {
    const pins = readCallerPins(rendered(name));
    assert.deepEqual(pins.map((p) => p.workflow), expected[name], name);
    assert.ok(pins.every((p) => p.sha === PIN && p.repository === 'o/agent-factory'), name);
    // The router's guard and the doctor must not disagree about what a caller pins.
    assert.deepEqual(parsePins(rendered(name)), pins.map((p) => p.sha), name);
    assert.equal(parsePin(rendered(name))?.sha, PIN);
  }
  assert.equal(callerInterfaces(rendered('factory-stage.yml')).length, 2, 'both jobs say which interface they speak');
  assert.equal(parsePin(rendered('factory-router.yml'))?.cron, '*/30 * * * *');
});

test('a second reference at another pin leaves a caller with no single pin; every line is still listed', () => {
  const text = `${uses(at('stage.yml'))}  b:\n    uses: ${at('verify.yml', NEXT)}\n`;
  assert.deepEqual(readCallerPins(text).map((p) => [p.workflow, p.sha]), [['stage.yml', PIN], ['verify.yml', NEXT]]);
  assert.equal(parsePin(text), null);
  assert.equal(parsePin(`${uses(at('stage.yml', PIN, 'x/fork'))}  b:\n    uses: ${at('verify.yml')}\n`), null, 'another repository is another pin');
});

test('what the reader does not understand is an error, never an assumption', () => {
  const bad: [string, string][] = [
    ['a double-quoted reference', `jobs:\n  a:\n    uses: "${at('router.yml')}"\n`],
    ['a single-quoted reference', `jobs:\n  a:\n    uses: '${at('router.yml')}'\n`],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub expression, written into a caller
    ['an expression', 'jobs:\n  a:\n    uses: ${{ vars.REF }}\n'],
    ['a flow mapping', `jobs:\n  a: { uses: ${at('router.yml')} }\n`],
    ['a quoted key', `jobs:\n  a:\n    "uses": ${at('router.yml')}\n`],
    ['a value on the next line', `jobs:\n  a:\n    uses:\n      ${at('router.yml')}\n`],
    ['a block scalar', `jobs:\n  a:\n    uses: |\n      ${at('router.yml')}\n`],
    ['an anchor', `jobs:\n  a:\n    uses: &ref ${at('router.yml')}\n`],
    ['an alias', 'jobs:\n  a:\n    uses: *ref\n'],
    ['a tag', uses('o/agent-factory/.github/workflows/router.yml@v1')],
    ['a branch', uses('o/agent-factory/.github/workflows/router.yml@main')],
    ['a short SHA', uses(`o/agent-factory/.github/workflows/router.yml@${PIN.slice(0, 7)}`)],
    ['an uppercase SHA', uses(`o/agent-factory/.github/workflows/router.yml@${'A'.repeat(40)}`)],
    ['no ref', uses('o/agent-factory/.github/workflows/router.yml')],
    ['a local workflow', uses('./.github/workflows/router.yml')],
    ['a workflow path in another key', `jobs:\n  a:\n    name: .github/workflows/router.yml\n    uses: ${at('router.yml')}\n`],
    ['text after the reference', uses(`${at('router.yml')} extra`)],
  ];
  for (const [name, text] of bad) assert.throws(() => readCallerPins(text), CallerSyntaxError, name);
  assert.match(failure(() => readCallerPins(uses('o/agent-factory/.github/workflows/router.yml@v1'))), /references v1, which is not a full commit SHA/);
  for (const [name, text] of bad) assert.equal(parsePin(text), null, `${name}: the single-pin view refuses it too`);
  // What it does read: a trailing comment, a list item, comments that talk about uses:, and a file with no reference at all.
  assert.equal(readCallerPins(uses(`${at('router.yml')} # v1.2`)).length, 1);
  assert.equal(readCallerPins(`jobs:\n  a:\n    steps:\n      - uses: ${at('router.yml')}\n`).length, 1);
  assert.deepEqual(readCallerPins(`# uses: ${at('router.yml', 'v1')}\nname: x\n`), []);
  assert.deepEqual(readCallerPins('name: x\n'), []);
});

// ---- releases from before manifests -----------------------------------------------------------------------------------------

test('a release from before manifests is inferred from its constants and nothing else', () => {
  const m = inferManifest({ interface: 1, state: 2 }, ['factory-router.yml', 'factory-stage.yml']);
  assert.deepEqual(m.capabilities, [], 'no capability is assumed');
  assert.deepEqual(m.stateReadVersions, [1, 2]);
  assert.equal(m.stateWriteVersion, 2);
  assert.deepEqual(m.outputVersions, [1]);
  assert.deepEqual(m.configVersions, [1]);
  assert.deepEqual(m.callers, ['factory-router.yml', 'factory-stage.yml']);
  assert.deepEqual(inferManifest({ interface: 1, state: 1 }, ['factory-router.yml']).stateReadVersions, [1]);
});

test('resolveRelease refuses a release with no manifest unless the caller asks for the inference, and then says it inferred', async () => {
  const f = fake(undefined, factoryWith({ [PIN]: [1, 2] }, { [PIN]: null }));
  await assert.rejects(resolveRelease(f.host, PIN), /has no release\.json/);
  const r = await resolveRelease(f.host, PIN, { allowLegacy: true });
  assert.equal(r.inferred, true);
  assert.equal(r.manifest.version, 'pre-manifest');
  assert.deepEqual(r.manifest.stateReadVersions, [1, 2]);
  assert.deepEqual(Object.keys(r.templates).sort(), [...CALLERS].sort());
  assert.equal((await releaseAt(f.host.factory, PIN)).inferred, true);
  const declared = await resolveRelease(fake(undefined, factoryWith()).host, PIN, { allowLegacy: true });
  assert.equal(declared.inferred, undefined);
  assert.equal(resolvedRelease().inferred, undefined);
});

// ---- the decision -----------------------------------------------------------------------------------------------------------

const manifest = (over: Partial<ReleaseManifest> = {}): ReleaseManifest =>
  parseReleaseManifest({ manifestVersion: 1, version: '1.0.0-test', minimumNode: '22.18.0', configVersions: [1], callerInterface: 1, stateReadVersions: [1, 2, 3], stateWriteVersion: 3, outputVersions: [1, 2], capabilities: ['fresh-control'], callers: ['factory-router.yml'], ...over });
const STATE2 = manifest({ version: '1.0.0-state2', stateReadVersions: [1, 2], stateWriteVersion: 2, outputVersions: [1] });
const STATE3 = manifest({ version: '1.0.0-state3' });

const issueOf = (number: number, state: FactoryState | null, over: Partial<ControlIssue> = {}): ControlIssue => ({
  number,
  signature: state ? 'ok' : 'none',
  ...(state ? { state, recordVersion: Number(/"v":(\d+)/.exec(renderState(state))?.[1] ?? 1) } : {}),
  pr: null,
  prHead: null,
  runId: null,
  links: [],
  ...over,
});
const report = (over: Partial<ControlReport> = {}, ...issues: ControlIssue[]): ControlReport => ({
  ...baseReport('', 'o/app', { factorySha: PIN, sourceSha: NEXT, runId: 1, runAttempt: 1, facts: { mode: 'status', result: 'unchanged', issue: 3, rev: 1, commentId: 1, paused: over.paused ?? true } }),
  inspected: true,
  issues,
  ...over,
});
const base: FactoryState = { stage: 'ready', since: SINCE, round: 0, attempts: 0, runs: [] };
const attemptOf = (stage: FactoryState['stage'], protocol?: FactoryState['protocol']): FactoryState => ({ ...base, stage, attempt: ATTEMPT, ...(protocol ? { protocol } : {}) });
const bound = (sha: string) => ({ factorySha: sha, outputVersion: 2 as const, stateVersion: 3 });

test('a step that changes nothing about the protocol is allowed with nothing in flight, paused or not', () => {
  for (const paused of [true, false]) {
    const r = checkCompatibility(STATE3, manifest({ version: '1.0.0-state3.1' }), report({ paused }));
    assert.deepEqual(r, { allowed: true, reasons: [], requiresDryRun: false });
  }
});

test('a protocol change needs a pause, a verified look and the bridge, and says it needs the dry-run transition', () => {
  const ok = checkCompatibility(STATE2, STATE3, report());
  assert.deepEqual(ok, { allowed: true, reasons: [], requiresDryRun: true });
  assert.match(checkCompatibility(STATE2, STATE3, report({ paused: false })).reasons.join('\n'), /not paused/);
  assert.match(checkCompatibility(STATE2, STATE3, report({ inspected: false, paused: true })).reasons.join('\n'), /have not been verified/);
  // The caller interface and the output contract each count as a protocol change, as the state version does.
  assert.equal(assessCompatibility(STATE3, manifest({ callerInterface: 2 }), report()).protocolChange, true);
  assert.equal(assessCompatibility(manifest({ outputVersions: [1] }), manifest({ outputVersions: [1, 2] }), report()).protocolChange, true);
  assert.equal(assessCompatibility(STATE3, manifest({ capabilities: [] }), report()).protocolChange, false, 'a capability alone does not');
  // Without the guards in the outgoing release, a release that writes something new is only reachable through the bridge.
  const none = checkCompatibility(manifest({ ...STATE2, capabilities: [] }), STATE3, report());
  assert.equal(none.allowed, false);
  assert.match(none.reasons.join('\n'), /does not declare the guards.*fresh-control.*bridge release/s);
});

test('adjacent versions only: one step of interface and of state, and never a move back to an interface already left', () => {
  assert.match(checkCompatibility(manifest({ stateReadVersions: [1], stateWriteVersion: 1, outputVersions: [1] }), STATE3, report()).reasons.join('\n'), /state version 3, more than one step from 1/);
  assert.match(checkCompatibility(STATE3, manifest({ callerInterface: 3 }), report()).reasons.join('\n'), /caller interface 3, more than one step from 1; upgrade to a release with caller interface 2 first/);
  assert.match(checkCompatibility(manifest({ callerInterface: 2 }), STATE3, report()).reasons.join('\n'), /speaks caller interface 1, older than/);
});

test('an active run stops any step; an unverifiable state stops a protocol change, and is a note otherwise', () => {
  const run = report({ activeRunIds: [9] });
  assert.match(checkCompatibility(STATE3, manifest({ version: 'next' }), run).reasons.join('\n'), /factory runs are active \(9\)/);
  const unsigned = report({}, issueOf(7, base, { signature: 'unsigned' }));
  assert.match(checkCompatibility(STATE2, STATE3, unsigned).reasons.join('\n'), /#7: its state is signed "unsigned"/);
  const plain = assessCompatibility(STATE3, manifest({ version: 'next' }), unsigned);
  assert.deepEqual(plain.blockers, []);
  assert.match(plain.notes.join('\n'), /#7: its state is signed "unsigned"/);
  assert.match(checkCompatibility(STATE2, STATE3, report({}, issueOf(7, base, { signature: 'ok', newer: true, recordVersion: 4 }))).reasons.join('\n'), /#7 still holds state version 4.*it reads 1, 2 and 3/s);
  // A report from a control workflow that does not say the version falls back to the version the state would be written in.
  const { recordVersion: _unsaid, ...bare } = issueOf(7, base);
  assert.deepEqual(checkCompatibility(STATE2, STATE3, report({}, bare)).reasons, []);
  assert.match(checkCompatibility(STATE2, STATE3, report({}, { ...bare, state: undefined, signature: 'ok', newer: true })).reasons.join('\n'), /newer release than this check can read/);
});

test('an attempt with a protocol is bound to the release that started it; a legacy one is bound to nothing', () => {
  const sameProtocol = manifest({ version: 'next' });
  const explicit = report({}, issueOf(7, attemptOf('building', bound(PIN))));
  // Any change of release strands it, even between releases that write the same state and contract.
  assert.match(checkCompatibility(STATE3, sameProtocol, explicit).reasons.join('\n'), /#7 has a running attempt \(mhs1abc\) bound to release aaaaaaa/);
  // A legacy attempt can be finished by a release that still accepts legacy attempts, where the protocol does not change.
  const legacy = report({}, issueOf(7, attemptOf('building')));
  assert.deepEqual(checkCompatibility(STATE3, sameProtocol, legacy), { allowed: true, reasons: [], requiresDryRun: false });
  // Where it does, the outgoing release's publisher would finish it into records nobody can advance.
  assert.match(checkCompatibility(STATE2, STATE3, legacy).reasons.join('\n'), /#7 has a running attempt \(mhs1abc\) that started before protocols/);
  // A state with no attempt, or a stage that holds none, strands nothing.
  assert.deepEqual(checkCompatibility(STATE3, sameProtocol, report({}, issueOf(7, base), issueOf(8, { ...base, stage: 'blocked' }))).reasons, []);
  // An attempt the target cannot run at all.
  const noContract2 = manifest({ version: 'old', outputVersions: [1] });
  assert.match(checkCompatibility(STATE3, noContract2, explicit).reasons.join('\n'), /output contract 2 and state 3, which old cannot run/);
});

test('an attempt bound to a release is stranded by a different commit, never by the commit it is bound to; an unknown commit is taken to strand it', () => {
  const next = manifest({ version: 'next' });
  const explicit = report({ activeRunIds: [9] }, issueOf(7, attemptOf('building', bound(PIN))));
  assert.deepEqual(assessCompatibility(STATE3, STATE3, explicit, { fromSha: PIN, toSha: PIN }).blockers, [], 'the same commit: nothing that runs is replaced');
  const moved = assessCompatibility(STATE3, next, explicit, { fromSha: PIN, toSha: NEXT });
  assert.equal(moved.blockers.length, 2);
  assert.equal(moved.drainable.length, 2, 'both are cured by the drain');
  assert.equal(assessCompatibility(STATE3, next, explicit).blockers.length, 2, 'with no commit given it fails closed');
  // A reason no drain cures is not in the drainable list.
  assert.deepEqual(assessCompatibility(STATE2, manifest({ ...STATE3, callerInterface: 3 }), report({}, issueOf(7, base))).drainable, []);
});

test('a downgrade is allowed only to a release that reads everything persisted, and waits until no attempt carries a protocol', () => {
  const clear = report();
  assert.deepEqual(checkCompatibility(STATE3, STATE2, clear), { allowed: true, reasons: [], requiresDryRun: true });
  const withAttempt = report({}, issueOf(7, attemptOf('building', bound(PIN))));
  const refused = checkCompatibility(STATE3, STATE2, withAttempt);
  assert.equal(refused.allowed, false);
  assert.match(refused.reasons.join('\n'), /#7 holds state version 3, which 1\.0\.0-state2 cannot read \(it reads 1 and 2\).*no attempt carries a protocol/s);
  // A blocked issue at version 2 is readable by a release that reads 2, not by one that reads only 1.
  const blocked = report({}, issueOf(8, { ...base, stage: 'blocked', blockedFrom: 'ci', blockedFor: 'environment' }));
  assert.equal(checkCompatibility(STATE3, STATE2, blocked).allowed, true);
  assert.equal(checkCompatibility(STATE2, manifest({ version: 'older', stateReadVersions: [1], stateWriteVersion: 1, outputVersions: [1] }), blocked).allowed, false);
  assert.match(checkCompatibility(STATE3, STATE2, report({ paused: false })).reasons.join('\n'), /not paused/);
  assert.match(checkCompatibility(STATE3, manifest({ ...STATE2, capabilities: [] }), clear).reasons.join('\n'), /does not declare the fresh-control guards/);
});

test('a configuration version the target does not read is a reason, and nothing here rewrites it', () => {
  assert.equal(configProblem(1, STATE3), null);
  assert.equal(configProblem(null, STATE3), null);
  assert.match(configProblem(2, STATE3) ?? '', /version 2, and 1\.0\.0-state3 reads 1; change the configuration first \(nothing here rewrites it\)/);
});

test("what is installed against what is in flight: another release's attempt, a state it cannot read, an untrusted signature", () => {
  const rows = report({}, issueOf(7, attemptOf('building', bound(NEXT))), issueOf(8, attemptOf('planning')), issueOf(9, attemptOf('building', bound(PIN))));
  const p = installedProblems(STATE3, PIN, rows);
  assert.equal(p.length, 1, p.join('\n'));
  assert.match(p[0] ?? '', /#7 has a running attempt \(mhs1abc\) started by release bbbbbbb, but the callers pin aaaaaaa/);
  assert.match(installedProblems(STATE2, PIN, report({}, issueOf(7, attemptOf('building', bound(PIN)))))[0] ?? '', /#7 holds state version 3, which the installed release 1\.0\.0-state2 does not read \(it reads 1 and 2\)/);
  assert.match(installedProblems(STATE3, PIN, report({}, issueOf(7, base, { signature: 'bad' })))[0] ?? '', /signed "bad"/);
  assert.deepEqual(installedProblems(STATE3, PIN, report()), []);
  // The release this one ships accepts what it starts.
  assert.deepEqual(installedProblems(currentRelease(), PIN, report({}, issueOf(7, attemptOf('building', bound(PIN))))), []);
});

// ---- the control report carries what the check needs ------------------------------------------------------------------------

test('a labelled issue with no state comment holds nothing: it is not "written by a newer release", and strands nothing', () => {
  const empty = report({}, issueOf(7, null));
  assert.equal(empty.issues[0]?.signature, 'none');
  assert.deepEqual(installedProblems(STATE3, PIN, empty), []);
  assert.deepEqual(checkCompatibility(STATE2, STATE3, empty), { allowed: true, reasons: [], requiresDryRun: true });
});

test('a report that inspected nothing cannot show that a step that moves a commit strands nothing, however few runs it lists', () => {
  const blind = report({ inspected: false, paused: true });
  const next = manifest({ version: 'next' });
  assert.match(checkCompatibility(STATE3, next, blind).reasons.join('\n'), /have not been verified.*moves the callers to another commit/);
  // The same commit moves nothing; and a caller that has itself checked the active stages (an install with no control caller) may go on,
  // for a step that changes no protocol only.
  assert.deepEqual(assessCompatibility(STATE3, STATE3, blind, { fromSha: PIN, toSha: PIN }).blockers, []);
  assert.deepEqual(assessCompatibility(STATE3, next, blind, { fromSha: PIN, toSha: NEXT, activeStagesChecked: true }).blockers, []);
  assert.match(assessCompatibility(STATE2, STATE3, blind, { fromSha: PIN, toSha: NEXT, activeStagesChecked: true }).blockers.join('\n'), /have not been verified/);
});

test('a state carrying a protocol, and the version it was written in, survive the report the CLI reads', () => {
  const state = attemptOf('building', bound(PIN));
  const r = report({}, issueOf(7, state));
  assert.equal(r.issues[0]?.recordVersion, 3);
  const back = parseControlReport(JSON.stringify(r));
  assert.deepEqual(back.issues[0]?.state?.protocol, bound(PIN));
  assert.equal(back.issues[0]?.recordVersion, 3);
  // It is only believed next to a verified signature, and only as a whole number.
  const edit = (change: (i: Record<string, unknown>) => void) => {
    const copy = JSON.parse(JSON.stringify(r)) as { issues: Record<string, unknown>[] };
    change(copy.issues[0] ?? {});
    return JSON.stringify(copy);
  };
  assert.throws(() => parseControlReport(edit((i) => { i.signature = 'bad'; i.state = undefined; })), /record version without a verified signature/);
  assert.throws(() => parseControlReport(edit((i) => { i.recordVersion = 0; })), /at least 1/);
  assert.throws(() => parseControlReport(edit((i) => { i.recordVersion = 'x'; })), /not a whole number/);
});

// ---- the allowed-actions policy ---------------------------------------------------------------------------------------------

test('policy patterns: wildcards are evaluated, anything else is unresolved and never guessed', () => {
  const need = [`o/agent-factory/.github/workflows/router.yml@${PIN}`, `anthropics/claude-code-action@${NEXT}`];
  assert.deepEqual(evaluatePolicy(['o/agent-factory/*', 'anthropics/*'], need), { missing: [], unknown: [] });
  assert.deepEqual(evaluatePolicy([`o/agent-factory/.github/workflows/router.yml@${PIN}`, `anthropics/claude-code-action@${NEXT}`], need).missing, []);
  assert.deepEqual(evaluatePolicy(['o/agent-factory/*'], need).missing, [need[1]]);
  assert.deepEqual(evaluatePolicy([`o/agent-factory/.github/workflows/router.yml@${NEXT}`, 'anthropics/*'], need).missing, [need[0]], 'a different commit is not the pin');
  for (const odd of ['!o/agent-factory/x', 'o/agent-?factory/*', 'o/[ab]/*', 'o/agent factory/*', 'o/{a,b}/*']) {
    assert.deepEqual(evaluatePolicy(['o/agent-factory/*', 'anthropics/*', odd], need), { missing: [], unknown: [odd] }, odd);
  }
});

// ---- the version-1 schema and the parser are one contract -------------------------------------------------------------------

const schema = JSON.parse(readFileSync(new URL('../schemas/factory-v1.schema.json', import.meta.url), 'utf8')) as Record<string, unknown> & { properties: Record<string, Record<string, unknown>>; required: string[] };
const accepted = (value: unknown) => {
  try {
    parseRepoConfig(value);
    return true;
  } catch (err) {
    if (err instanceof ConfigError) return false;
    throw err;
  }
};

test('the version-1 schema is closed, version 1 only, and says which rules only the parser can enforce', () => {
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.properties.version, { const: 1, description: schema.properties.version?.description });
  assert.deepEqual([...schema.required].sort(), ['commands', 'roles', 'version']);
  assert.equal('environment' in schema.properties, false, 'the version-2 section is not in it');
  assert.equal('preset' in schema.properties || 'triageLabels' in schema.properties, false, 'settings a later release adds are refused by omission');
  assert.match(String(schema.description), /router\/repo-config\.ts/);
  assert.match(String(schema.description), /oidc/);
  // The sections both versions share read the same, from the version-2 schema's own text.
  const v2 = JSON.parse(readFileSync(new URL('../schemas/factory-v2.schema.json', import.meta.url), 'utf8')) as typeof schema;
  for (const k of ['models', 'maxTurns', 'limits', 'concurrency', 'riskyPaths']) assert.deepEqual(schema.properties[k], v2.properties[k], `${k} reads the same in both versions`);
  const commands = schema.properties.commands as { required: string[]; properties: Record<string, unknown> };
  assert.deepEqual(commands.required, ['test']);
  assert.deepEqual(Object.keys(commands.properties).sort(), ['install', 'lint', 'test', 'testFile', 'typecheck']);
  assert.deepEqual(Object.keys((schema.properties.toolchain as { properties: object }).properties).sort(), ['node', 'python']);
});

test('the version-1 schema and the parser agree on every shared fixture', () => {
  for (const [name, value] of VALID) {
    assert.equal(accepted(value), true, `parser: ${name}`);
    assert.deepEqual(check(schema, value), [], `schema: ${name}`);
  }
  for (const f of INVALID) {
    assert.equal(accepted(f.value), false, `parser: ${f.name}`);
    const problems = check(schema, f.value);
    if (f.runtimeOnly) assert.deepEqual(problems, [], `schema (it cannot express: ${f.runtimeOnly}): ${f.name}`);
    else assert.notDeepEqual(problems, [], `schema: ${f.name}`);
  }
});
