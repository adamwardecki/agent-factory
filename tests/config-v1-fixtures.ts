// Version-1 factory.json documents that the runtime parser (router/repo-config.ts) and the JSON Schema
// (schemas/factory-v1.schema.json) are both run against, as environment-v2-fixtures.ts does for version 2. A fixture the schema
// cannot express is marked `runtimeOnly` with the rule it cannot state: the schema is the shape, the parser is the whole contract.

export const VALID_V1 = {
  version: 1,
  roles: { queue: ['alice'] },
  commands: { test: 'npm test' },
};

type Doc = Record<string, unknown>;
const top = (changes: Doc): Doc => ({ ...VALID_V1, ...changes });
const without = (key: string): Doc => {
  const { [key]: _gone, ...rest } = VALID_V1 as Doc;
  return rest;
};

export const FULL_V1 = {
  $schema: 'https://example.invalid/factory-v1.schema.json',
  version: 1,
  roles: { queue: ['alice', 'bob'], approve: ['alice'] },
  defaultBranch: 'trunk',
  riskyPaths: ['src/db/**'],
  prSkill: '.claude/skills/create-pr',
  models: { review: 'claude-sonnet-5-5' },
  maxTurns: { fix: 80 },
  limits: { maxRounds: 4, maxRebases: 3, maxAttempts: 3 },
  concurrency: { maxActive: 1 },
  toolchain: { node: '24.x', python: null },
  commands: { install: 'npm ci', test: 'npm test', lint: 'npm run lint', typecheck: 'npm run typecheck', testFile: 'node --test' },
};

export const VALID: [string, unknown][] = [
  ['the minimal document', VALID_V1],
  ['every field set', FULL_V1],
  ['null optional commands and toolchain', top({ toolchain: { node: null, python: null }, commands: { test: 'make test', install: null, lint: null } })],
  ['a python toolchain', top({ toolchain: { python: '3.13' } })],
  ['an empty toolchain', top({ toolchain: {} })],
  ['approvers apart from queuers', top({ roles: { queue: ['alice'], approve: ['bob'] } })],
];

export type InvalidFixture = { name: string; value: unknown; runtimeOnly?: string };
export const INVALID: InvalidFixture[] = [
  { name: 'a document that is not an object', value: ['version'] },
  { name: 'a null document', value: null },
  { name: 'an unknown top-level field', value: top({ extra: 1 }) },
  { name: 'a misspelt risky paths field', value: top({ riskypaths: [] }) },
  { name: 'version missing', value: without('version') },
  { name: 'the newer version', value: top({ version: 2 }) },
  { name: 'an unknown version', value: top({ version: 3 }) },
  { name: 'version as text', value: top({ version: '1' }) },
  { name: 'roles missing', value: without('roles') },
  { name: 'roles without a queue', value: top({ roles: { approve: ['alice'] } }) },
  { name: 'an empty queue', value: top({ roles: { queue: [] } }) },
  { name: 'a queue entry that is not a login', value: top({ roles: { queue: ['not a login'] } }) },
  { name: 'a login that is too long', value: top({ roles: { queue: ['a'.repeat(40)] } }) },
  { name: 'a level that is not allowed', value: top({ roles: { queue: ['@read'] } }) },
  { name: 'an unknown role', value: top({ roles: { queue: ['alice'], merge: ['alice'] } }) },
  { name: 'a bot as a login', value: top({ roles: { queue: ['github-actions'] } }), runtimeOnly: 'a bot can never hold a role' },
  { name: 'a bot with the bot suffix', value: top({ roles: { queue: ['dependabot[bot]'] } }) },
  { name: 'a permission level without the oidc auth mode', value: top({ roles: { queue: ['@write'] } }), runtimeOnly: 'permission levels need the oidc auth mode' },
  { name: 'commands missing', value: without('commands') },
  { name: 'commands without test', value: top({ commands: { lint: 'npm run lint' } }) },
  { name: 'an unknown command', value: top({ commands: { test: 'npm test', deploy: 'x' } }) },
  { name: 'an unsupported extra command', value: top({ commands: { test: 'npm test', extra: 'x' } }) },
  { name: 'a command with a line break', value: top({ commands: { test: 'npm test\nrm -rf /' } }) },
  { name: 'a command with a quote', value: top({ commands: { test: 'echo "x"' } }) },
  { name: 'a command with a comma', value: top({ commands: { test: 'a, b' } }) },
  { name: 'a command with a parenthesis', value: top({ commands: { test: 'a (b)' } }) },
  { name: 'a command with surrounding spaces', value: top({ commands: { test: ' npm test' } }) },
  { name: 'a command over 200 characters', value: top({ commands: { test: 'x'.repeat(201) } }) },
  { name: 'an empty command', value: top({ commands: { test: '' } }) },
  { name: 'a command as a list', value: top({ commands: { test: ['npm', 'test'] } }) },
  { name: 'the version-2 environment mixed in', value: top({ environment: { commands: { test: 'npm test' } } }) },
  { name: 'a toolchain as text', value: top({ toolchain: 'node' }) },
  { name: 'a toolchain with an unsupported language', value: top({ toolchain: { go: '1.22' } }) },
  { name: 'a toolchain entry with a line break', value: top({ toolchain: { node: '24.x\nevil=1' } }) },
  { name: 'a blank toolchain entry', value: top({ toolchain: { node: ' ' } }) },
  { name: 'a setting a later release adds', value: top({ preset: 'node' }) },
  { name: 'trigger labels, which a later release adds', value: top({ triageLabels: {} }) },
  { name: 'the retired ci setting', value: top({ ci: 'ci.yml' }) },
  { name: 'concurrency above one', value: top({ concurrency: { maxActive: 2 } }) },
  { name: 'a limit out of range', value: top({ limits: { maxRounds: 0 } }) },
  { name: 'a limit that is not whole', value: top({ limits: { maxRounds: 1.5 } }) },
  { name: 'an unknown limit', value: top({ limits: { maxMinutes: 5 } }) },
  { name: 'turns out of range', value: top({ maxTurns: { plan: 501 } }) },
  { name: 'a model name with a space', value: top({ models: { plan: 'bad name' } }) },
  { name: 'an unknown stage in models', value: top({ models: { deploy: 'claude-opus-5-5' } }) },
  { name: 'risky paths that are not strings', value: top({ riskyPaths: [1] }) },
  { name: 'an empty risky path', value: top({ riskyPaths: [''] }) },
  { name: 'an empty default branch', value: top({ defaultBranch: '' }) },
  { name: 'a pr skill that is blank', value: top({ prSkill: ' ' }) },
];
