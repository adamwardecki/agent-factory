import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { CALLER_INTERFACE, STATE_VERSION } from '../router/config.ts';
import { parseReleaseManifest, ReleaseManifestError, readReleaseManifest } from '../router/release-manifest.ts';
import { CALLERS } from '../scripts/render-callers.ts';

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
