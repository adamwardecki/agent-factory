import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { applyInstall } from '../cli/apply-install.ts';
import { planInstall } from '../cli/install-plan.ts';
import { resolveRelease } from '../cli/release.ts';
import { CALLER_INTERFACE, STATE_VERSION } from '../router/config.ts';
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
  assert.deepEqual(m.stateReadVersions, [STATE_VERSION - 1, STATE_VERSION], 'a release reads its own state version and the one before');
  assert.ok(m.capabilities.includes('failure-classification'), 'this release classifies failures');
  assert.deepEqual(m.callers, [...CALLERS], 'the callers the installer writes');
  assert.deepEqual(m.outputVersions, [1]);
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
    ['stateWriteVersion', 3],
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
  assert.throws(() => check({ oneOf: [] }, 1), /does not implement the keyword "oneOf"/);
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
  };
  assert.deepEqual([...m.capabilities].sort(), Object.keys(proof).sort(), 'a capability needs proof here, and proof needs a capability');
  for (const c of m.capabilities) proof[c]?.();
  // Environment v2 and sidecars arrive in later slices; until then nothing may claim them, and the config stays at 1. The
  // guard stays as it is on purpose: `setup-verification` verifies the v1 environment and is not the normalized one's v2.
  for (const c of m.capabilities) assert.doesNotMatch(c, /v2|sidecar|environment|structured|contract/, `${c} would claim a later slice`);
  assert.deepEqual(m.configVersions, [1]);
  assert.deepEqual(m.outputVersions, [1]);
});
