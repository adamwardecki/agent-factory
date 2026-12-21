// Version-2 factory.json documents that the runtime parser (router/repo-config.ts) and the JSON Schema
// (schemas/factory-v2.schema.json) are both run against, as release-manifest-fixtures.ts does for release.json. A fixture the
// schema cannot express is marked `runtimeOnly` with the rule it cannot state: the schema is the shape, the parser is the whole
// contract.

export const VALID_V2 = {
  version: 2,
  roles: { queue: ['alice'] },
  environment: { commands: { test: 'npm test' } },
};

type Doc = Record<string, unknown>;
type Env = Record<string, unknown>;
const env = (changes: Env): Doc => ({ ...VALID_V2, environment: { ...VALID_V2.environment, ...changes } });
const top = (changes: Doc): Doc => ({ ...VALID_V2, ...changes });
const without = (key: string): Doc => {
  const { [key]: _gone, ...rest } = VALID_V2 as Doc;
  return rest;
};

export const FULL_V2 = {
  $schema: 'https://example.invalid/factory-v2.schema.json',
  version: 2,
  roles: { queue: ['alice', 'bob'], approve: ['alice'] },
  defaultBranch: 'trunk',
  riskyPaths: ['src/db/**'],
  prSkill: '.claude/skills/create-pr',
  models: { review: 'claude-sonnet-5-5' },
  maxTurns: { fix: 80 },
  limits: { maxRounds: 4 },
  concurrency: { maxActive: 1 },
  environment: {
    workingDirectory: 'packages/app',
    runtimes: { node: '24.x', python: null },
    packageManager: { name: 'npm', version: '10.9.2' },
    setup: ['scripts/setup-env.sh', '.github/setup/prepare.sh'],
    commands: { install: 'npm ci', test: 'npm test', lint: 'npm run lint', typecheck: 'npm run typecheck', testFile: 'node --test' },
    dependencyPolicy: 'unchanged',
  },
};

export const VALID: [string, unknown][] = [
  ['the minimal document', VALID_V2],
  ['every field set', FULL_V2],
  ['an explicit root directory', env({ workingDirectory: '.' })],
  ['null optional commands and runtimes', env({ runtimes: { node: null, python: null }, commands: { test: 'make test', install: null, lint: null } })],
  ['pip with an exact version and a python runtime', env({ runtimes: { python: '3.13' }, packageManager: { name: 'pip', version: '24.0' } })],
  ['one setup script', env({ setup: ['setup.sh'] })],
  ['the default policy spelled out', env({ dependencyPolicy: 'unchanged' })],
  ['a macOS runner', env({ runner: 'macos' })],
  ['the default runner spelled out', env({ runner: 'ubuntu' })],
];

export type InvalidFixture = { name: string; value: unknown; runtimeOnly?: string };
export const INVALID: InvalidFixture[] = [
  { name: 'a document that is not an object', value: ['version'] },
  { name: 'a null document', value: null },
  { name: 'an unknown top-level field', value: top({ extra: 1 }) },
  { name: 'version missing', value: without('version') },
  { name: 'the old version', value: top({ version: 1 }) },
  { name: 'a newer version', value: top({ version: 3 }) },
  { name: 'version as text', value: top({ version: '2' }) },
  { name: 'roles missing', value: without('roles') },
  { name: 'the environment missing', value: without('environment') },
  { name: 'the environment as text', value: top({ environment: 'npm test' }) },
  { name: 'a version-1 toolchain mixed in', value: top({ toolchain: { node: '24.x' } }) },
  { name: 'version-1 commands mixed in', value: top({ commands: { test: 'npm test' } }) },
  { name: 'an unknown environment field', value: env({ extra: 1 }) },
  { name: 'an environment without commands', value: { ...VALID_V2, environment: {} } },
  { name: 'commands without test', value: env({ commands: { lint: 'npm run lint' } }) },
  { name: 'an unknown command', value: env({ commands: { test: 'npm test', deploy: 'x' } }) },
  { name: 'an unsupported extra command', value: env({ commands: { test: 'npm test', extra: 'x' } }) },
  { name: 'a command with a line break', value: env({ commands: { test: 'npm test\nrm -rf /' } }) },
  { name: 'a command with a quote', value: env({ commands: { test: 'echo "x"' } }) },
  { name: 'a command with a comma', value: env({ commands: { test: 'a, b' } }) },
  { name: 'a command with surrounding spaces', value: env({ commands: { test: ' npm test' } }) },
  { name: 'a command over 200 characters', value: env({ commands: { test: 'x'.repeat(201) } }) },
  { name: 'an empty command', value: env({ commands: { test: '' } }) },
  { name: 'an absolute working directory', value: env({ workingDirectory: '/etc' }) },
  { name: 'a working directory that climbs', value: env({ workingDirectory: '../x' }) },
  { name: 'a working directory that climbs in the middle', value: env({ workingDirectory: 'a/../b' }) },
  { name: 'a working directory with a dot component', value: env({ workingDirectory: 'a/./b' }) },
  { name: 'a working directory with a trailing slash', value: env({ workingDirectory: 'app/' }) },
  { name: 'a working directory that looks like an option', value: env({ workingDirectory: '-rf' }) },
  { name: 'a working directory with a line break', value: env({ workingDirectory: 'a\nb' }) },
  { name: 'a working directory with a backslash', value: env({ workingDirectory: 'a\\b' }) },
  { name: 'a working directory inside .git', value: env({ workingDirectory: '.git/hooks' }), runtimeOnly: 'no path component may be .git (any case)' },
  { name: 'an empty working directory', value: env({ workingDirectory: '' }) },
  { name: 'a runtime with a line break', value: env({ runtimes: { node: '24.x\nevil=1' } }) },
  { name: 'an unsupported runtime', value: env({ runtimes: { go: '1.22' } }) },
  { name: 'an unsupported package manager', value: env({ runtimes: { node: '24.x' }, packageManager: { name: 'yarn', version: '1.22.22' } }) },
  { name: 'a package manager version range', value: env({ runtimes: { node: '24.x' }, packageManager: { name: 'npm', version: '^10.9.2' } }) },
  { name: 'a package manager wildcard version', value: env({ runtimes: { node: '24.x' }, packageManager: { name: 'npm', version: '10.x' } }) },
  { name: 'a package manager tag instead of a version', value: env({ runtimes: { node: '24.x' }, packageManager: { name: 'npm', version: 'latest' } }) },
  { name: 'a package manager without a version', value: env({ runtimes: { node: '24.x' }, packageManager: { name: 'npm' } }) },
  { name: 'a package manager as text', value: env({ packageManager: 'npm@10.9.2' }) },
  { name: 'an unknown package manager field', value: env({ runtimes: { node: '24.x' }, packageManager: { name: 'npm', version: '10.9.2', registry: 'x' } }) },
  { name: 'npm without a node runtime', value: env({ packageManager: { name: 'npm', version: '10.9.2' } }), runtimeOnly: 'npm needs runtimes.node, pip needs runtimes.python' },
  { name: 'pip without a python runtime', value: env({ runtimes: { node: '24.x' }, packageManager: { name: 'pip', version: '24.0' } }), runtimeOnly: 'npm needs runtimes.node, pip needs runtimes.python' },
  { name: 'setup as a shell fragment', value: env({ setup: 'npm ci && make' }) },
  { name: 'a setup entry with a shell fragment', value: env({ setup: ['npm ci && make'] }) },
  { name: 'an absolute setup path', value: env({ setup: ['/usr/bin/setup.sh'] }) },
  { name: 'a setup path that climbs', value: env({ setup: ['../setup.sh'] }) },
  { name: 'a setup path with a line break', value: env({ setup: ['a\nb.sh'] }) },
  { name: 'a setup path that looks like an option', value: env({ setup: ['-x.sh'] }) },
  { name: 'a setup path in the factory directory', value: env({ setup: ['.factory/setup.sh'] }), runtimeOnly: 'setup may not name .git, .factory or .factory-src' },
  { name: 'a setup path in the git directory', value: env({ setup: ['.git/hooks/pre-commit'] }), runtimeOnly: 'setup may not name .git, .factory or .factory-src' },
  { name: 'a repeated setup script', value: env({ setup: ['setup.sh', 'setup.sh'] }) },
  { name: 'too many setup scripts', value: env({ setup: Array.from({ length: 11 }, (_, i) => `s${i}.sh`) }) },
  { name: 'an empty setup entry', value: env({ setup: [''] }) },
  { name: 'the dot as a setup path', value: env({ setup: ['.'] }) },
  { name: 'a runner the factory does not support', value: env({ runner: 'windows' }) },
  { name: 'a runner label instead of a runner', value: env({ runner: 'macos-15' }) },
  { name: 'a self-hosted runner', value: env({ runner: 'self-hosted' }) },
  { name: 'a runner as a list of labels', value: env({ runner: ['macos'] }) },
  { name: 'a null runner', value: env({ runner: null }) },
  { name: 'a dependency policy that updates', value: env({ dependencyPolicy: 'update' }) },
  { name: 'a dependency policy as a boolean', value: env({ dependencyPolicy: true }) },
  { name: 'concurrency above one', value: top({ concurrency: { maxActive: 2 } }) },
  { name: 'a limit out of range', value: top({ limits: { maxRounds: 0 } }) },
  { name: 'a model name with a space', value: top({ models: { plan: 'bad name' } }) },
  { name: 'an unknown stage in models', value: top({ models: { deploy: 'claude-opus-5-5' } }) },
  { name: 'a setting a later release adds', value: top({ preset: 'node' }) },
];
