// Manifests the runtime validator (router/release-manifest.ts) and the JSON Schema (schemas/release.schema.json) are both
// run against. A fixture the schema cannot express is marked `runtimeOnly` with the rule, and the schema's own description
// says the same: the schema is the shape, the validator is the whole contract.

export const VALID_MANIFEST = {
  manifestVersion: 1,
  version: '1.0.0-test.1',
  minimumNode: '22.18.0',
  configVersions: [1],
  callerInterface: 1,
  stateReadVersions: [1, 2],
  stateWriteVersion: 2,
  outputVersions: [1],
  capabilities: ['fresh-control', 'failure-classification'],
  callers: ['factory-router.yml', 'factory-stage.yml', 'factory-control.yml'],
};

type Manifest = Record<string, unknown>;
const with_ = (changes: Manifest): Manifest => ({ ...VALID_MANIFEST, ...changes });
const without = (key: string): Manifest => {
  const { [key]: _gone, ...rest } = VALID_MANIFEST as Manifest;
  return rest;
};

export const VALID: [string, unknown][] = [
  ['the bridge manifest', VALID_MANIFEST],
  ['no capabilities at all', with_({ capabilities: [] })],
  ['a release that reads only what it writes', with_({ stateReadVersions: [2], stateWriteVersion: 2 })],
  ['a longer version label', with_({ version: '2.1.0-rc.1+build_5' })],
  ['one caller', with_({ callers: ['factory-router.yml'] })],
];

export type InvalidFixture = { name: string; value: unknown; runtimeOnly?: string };
export const INVALID: InvalidFixture[] = [
  { name: 'an unknown field', value: with_({ extra: 1 }) },
  { name: 'a newer manifest version', value: with_({ manifestVersion: 2 }) },
  { name: 'manifestVersion as text', value: with_({ manifestVersion: '1' }) },
  ...Object.keys(VALID_MANIFEST).map((k) => ({ name: `${k} missing`, value: without(k) })),
  { name: 'an empty version', value: with_({ version: '' }) },
  { name: 'a version with a space', value: with_({ version: 'a b' }) },
  { name: 'a version over 64 characters', value: with_({ version: 'v'.repeat(65) }) },
  { name: 'a minimumNode without a patch', value: with_({ minimumNode: '22' }) },
  { name: 'a minimumNode range', value: with_({ minimumNode: '>=22.18.0' }) },
  { name: 'no config versions', value: with_({ configVersions: [] }) },
  { name: 'a repeated config version', value: with_({ configVersions: [1, 1] }) },
  { name: 'config version zero', value: with_({ configVersions: [0] }) },
  { name: 'a caller interface as text', value: with_({ callerInterface: '1' }) },
  { name: 'a fractional state version', value: with_({ stateReadVersions: [1.5] }) },
  { name: 'a state version beyond safe integers', value: with_({ stateReadVersions: [1, 2], stateWriteVersion: 2 ** 53 }) },
  { name: 'output versions as a word', value: with_({ outputVersions: 'all' }) },
  { name: 'a capability with capitals and a space', value: with_({ capabilities: ['Fresh Control'] }) },
  { name: 'a capability that is a number', value: with_({ capabilities: [1] }) },
  { name: 'a repeated capability', value: with_({ capabilities: ['fresh-control', 'fresh-control'] }) },
  { name: 'no callers', value: with_({ callers: [] }) },
  { name: 'a caller path that climbs out', value: with_({ callers: ['../factory-router.yml'] }) },
  { name: 'a caller that is not a factory workflow', value: with_({ callers: ['release.yml'] }) },
  { name: 'a repeated caller', value: with_({ callers: ['factory-router.yml', 'factory-router.yml'] }) },
  { name: 'a document that is not an object', value: ['manifestVersion'] },
  { name: 'a null document', value: null },
  { name: 'a write version the release does not read', value: with_({ stateReadVersions: [1], stateWriteVersion: 2 }), runtimeOnly: 'stateWriteVersion must be one of stateReadVersions' },
];
