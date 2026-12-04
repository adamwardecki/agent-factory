import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { applyInstall } from '../cli/apply-install.ts';
import { planInstall } from '../cli/install-plan.ts';
import { resolveRelease } from '../cli/release.ts';
import { CALLER_INTERFACE, STATE_VERSION } from '../router/config.ts';
import { acceptProtocol, newAttemptProtocol, OUTPUT_WRITE_VERSION } from '../router/protocol.ts';
import { MANIFEST_FIELDS, MANIFEST_PATTERNS, parseReleaseManifest, ReleaseManifestError, readReleaseManifest } from '../router/release-manifest.ts';
import { authorizeProbe, prepareSetup } from '../router/setup-verification.ts';
import { packageRelease } from '../scripts/package-release.ts';
import { CALLERS } from '../scripts/render-callers.ts';
import { check } from './json-schema-lite.ts';
import { INVALID, VALID } from './release-manifest-fixtures.ts';

const text = readFileSync(new URL('../release.json', import.meta.url), 'utf8');
const base = () => JSON.parse(text) as Record<string, unknown>;

test('release.json is a valid manifest and says what this release really speaks', () => {
  const m = readReleaseManifest(text);
  assert.equal(m.manifestVersion, 1);
  assert.equal(m.callerInterface, CALLER_INTERFACE);
  assert.equal(m.stateWriteVersion, STATE_VERSION);
  // A state is written with the lowest version that can hold it (markers.ts versionFor): the plain state of a healthy issue stays at 1
  // and a failure is 2, so a release that writes 3 must read all three, or an upgrade would strand the issues that hold the lower ones.
  assert.deepEqual(m.stateReadVersions, [1, 2, 3], 'every state version up to the one it writes');
  assert.deepEqual(m.stateReadVersions, Array.from({ length: STATE_VERSION }, (_, i) => i + 1));
  assert.ok(m.capabilities.includes('failure-classification'), 'this release classifies failures');
  assert.deepEqual(m.callers, [...CALLERS], 'the callers the installer writes');
  assert.deepEqual(m.outputVersions, [1, OUTPUT_WRITE_VERSION], 'it accepts the legacy contract and writes the newest');
  assert.deepEqual(m.configVersions, [1]);
  assert.ok(m.capabilities.includes('fresh-control'), 'the guards the bridge introduced are still declared');
  const engines = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { engines: { node: string } }).engines.node;
  assert.equal(`>=${m.minimumNode.replace(/\.0$/, '')}`, engines);
});

test('the validator fails closed: unknown, missing and malformed fields are errors', () => {
  assert.throws(() => parseReleaseManifest({ ...base(), extra: 1 }), ReleaseManifestError);
  assert.throws(() => parseReleaseManifest({ ...base(), manifestVersion: 2 }), /manifestVersion/);
  for (const k of Object.keys(base())) {
    const { [k]: _gone, ...rest } = base();
    assert.throws(() => parseReleaseManifest(rest), new RegExp(`${k} is missing`), k);
  }
  const bad: [string, unknown][] = [
    ['version', ''],
    ['version', 'a b'],
    ['minimumNode', '22'],
    ['configVersions', []],
    ['configVersions', [1, 1]],
    ['configVersions', [0]],
    ['callerInterface', '1'],
    ['stateReadVersions', [1.5]],
    ['stateWriteVersion', 4],
    ['outputVersions', 'all'],
    ['capabilities', ['Fresh Control']],
    ['capabilities', [1]],
    ['callers', []],
    ['callers', ['../factory-router.yml']],
    ['callers', ['factory-router.yml', 'factory-router.yml']],
  ];
  for (const [k, v] of bad) assert.throws(() => parseReleaseManifest({ ...base(), [k]: v }), ReleaseManifestError, `${k}: ${JSON.stringify(v)}`);
  for (const v of [null, [], 'x', 1]) assert.throws(() => parseReleaseManifest(v), /JSON object/);
  assert.throws(() => readReleaseManifest('{'), /not valid JSON/);
});

// ---- the schema and the validator are one contract ---------------------------------------------------------------------

const schema = JSON.parse(readFileSync(new URL('../schemas/release.schema.json', import.meta.url), 'utf8')) as Record<string, unknown> & { properties: Record<string, Record<string, unknown>>; required: string[] };
const accepted = (value: unknown) => {
  try {
    parseReleaseManifest(value);
    return true;
  } catch (err) {
    if (err instanceof ReleaseManifestError) return false;
    throw err;
  }
};

test('the schema lists the validator\'s fields and patterns, and nothing else', () => {
  assert.deepEqual([...schema.required].sort(), [...MANIFEST_FIELDS].sort());
  assert.deepEqual(Object.keys(schema.properties).sort(), [...MANIFEST_FIELDS].sort());
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.manifestVersion?.const, 1);
  const items = (field: string) => ((schema.properties[field]?.items ?? {}) as Record<string, unknown>).pattern;
  assert.equal(schema.properties.version?.pattern, MANIFEST_PATTERNS.version.source);
  assert.equal(schema.properties.minimumNode?.pattern, MANIFEST_PATTERNS.node.source);
  assert.equal(items('capabilities'), MANIFEST_PATTERNS.capability.source);
  assert.equal(items('callers'), MANIFEST_PATTERNS.callerFile.source);
  assert.match(String(schema.description), /stateWriteVersion/, 'the schema says which rule it cannot express');
});

test('the schema and the validator agree on every shared fixture', () => {
  for (const [name, value] of VALID) {
    assert.equal(accepted(value), true, `validator: ${name}`);
    assert.deepEqual(check(schema, value), [], `schema: ${name}`);
  }
  for (const f of INVALID) {
    assert.equal(accepted(f.value), false, `validator: ${f.name}`);
    const problems = check(schema, f.value);
    if (f.runtimeOnly) assert.deepEqual(problems, [], `schema (it cannot express: ${f.runtimeOnly}): ${f.name}`);
    else assert.notDeepEqual(problems, [], `schema: ${f.name}`);
  }
  assert.deepEqual(check(schema, JSON.parse(text)), [], 'the shipped release.json conforms to the shipped schema');
});

test('the schema checker refuses keywords it does not implement', () => {
  assert.throws(() => check({ anyOf: [] }, 1), /does not implement the keyword "anyOf"/);
});

// ---- what this release says it can do ----------------------------------------------------------------------------------

test('every declared capability is something this release has, and none claims what it does not', () => {
  const m = readReleaseManifest(text);
  const proof: Record<string, () => unknown> = {
    'fresh-control': () => assert.ok(existsSync(new URL('../router/control.ts', import.meta.url)), 'the guards read the control record'),
    'failure-classification': () => assert.ok(existsSync(new URL('../router/failure.ts', import.meta.url))),
    'install-plan': () => assert.ok(typeof planInstall === 'function' && typeof applyInstall === 'function', 'inspect, plan and apply are separate layers'),
    'release-archive': () => assert.ok(typeof packageRelease === 'function' && typeof resolveRelease === 'function', 'the archive is packaged and the release resolved once'),
    'setup-verification': () => {
      assert.ok(typeof authorizeProbe === 'function' && typeof prepareSetup === 'function', 'setup verification decides who may spend and what it binds to');
      for (const f of ['.github/workflows/setup.yml', 'templates/factory-setup.yml']) assert.ok(existsSync(new URL(`../${f}`, import.meta.url)), f);
      assert.ok(m.callers.includes('factory-setup.yml'), 'its caller is in the inventory');
    },
    // The release advertises contract 2 and state 3 only because every piece that has to agree on them does, and each is read here from
    // the shipped file rather than from the test's own idea of it.
    'structured-outputs': () => {
      const file = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
      // It writes the newest contract and reads the older one, and what it starts is something it runs.
      assert.deepEqual(m.outputVersions, [1, OUTPUT_WRITE_VERSION]);
      assert.equal(m.stateWriteVersion, STATE_VERSION);
      assert.ok(acceptProtocol(m, newAttemptProtocol('a'.repeat(40))), 'an attempt this release starts is one it accepts');
      assert.ok(acceptProtocol(m, { factorySha: null, outputVersion: 1, stateVersion: 2 }), 'and a legacy attempt is still accepted');
      // Workflows: prepare releases the contract from the signed state, the publish job takes it from prepare, the agent is told it.
      assert.match(file('actions/prepare/action.yml'), /\n {2}output-version: \{ value: '\$\{\{ steps\.prep\.outputs\.output-version \}\}' \}/);
      assert.match(file('.github/workflows/stage.yml'), /output-version: \$\{\{ needs\.prepare\.outputs\.output-version \}\}/);
      assert.match(file('actions/publish/action.yml'), /OUTPUT_VERSION: \$\{\{ inputs\.output-version \}\}/);
      assert.match(file('actions/agent-setup/action.yml'), /> \.factory\/output-contract/);
      // Skills: each stage says what it writes under contract 2, and the publisher reads exactly those files.
      const written: Record<string, string[]> = { plan: ['plan.json', 'plan.md'], review: ['review.json', 'review.md'], build: ['completion.json'], fix: ['completion.json'] };
      for (const [stage, names] of Object.entries(written)) {
        const skill = file(`skills/factory-${stage}/SKILL.md`);
        assert.match(skill, /## Output contract 2/, stage);
        assert.match(skill, /\.factory\/output-contract/, stage);
        for (const n of names) assert.ok(skill.includes(n), `${stage} writes ${n}`);
      }
      // The state it writes is the one the CLI reads this manifest for.
      assert.match(file('router/config.ts'), new RegExp(`^export const STATE_VERSION = ${m.stateWriteVersion};`, 'm'));
    },
  };
  assert.deepEqual([...m.capabilities].sort(), Object.keys(proof).sort(), 'a capability needs proof here, and proof needs a capability');
  for (const c of m.capabilities) proof[c]?.();
  // Environment v2 arrives in a later slice; until then nothing may claim it, and the config stays at 1. The guard stays as it is on
  // purpose: `setup-verification` verifies the v1 environment and is not the normalized one's v2. The one name it is relaxed for is
  // `structured-outputs`, which this slice delivers and proves above; any other capability that sounds like a later slice still fails.
  for (const c of m.capabilities.filter((x) => x !== 'structured-outputs')) assert.doesNotMatch(c, /v2|sidecar|environment|structured|contract/, `${c} would claim a later slice`);
  assert.deepEqual(m.configVersions, [1]);
});
