import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CONTROL_WORKFLOW_PATH } from '../cli/control.ts';
import { type InitOptions, init } from '../cli/init.ts';
import { inspectRepository, type RepositoryInspection } from '../cli/inspect.ts';
import { CONTROL_PATH, describePlan, type FilesOperation, type InstallPlan, inputBlockers, type Operation, planDocument, planInstall } from '../cli/install-plan.ts';
import { FACTORY_LABELS } from '../cli/repo.ts';
import { factoryWith, installed, NEXT, PIN, resolvedRelease } from './cli-fixtures.ts';
import { type Fake, fake, fakeRepo } from './fake-github.ts';

const opts = (extra: Partial<InitOptions> = {}): InitOptions => ({
  factoryRef: PIN,
  sweep: '*/30 * * * *',
  queue: ['alice'],
  node: '24.x',
  python: null,
  install: 'npm ci',
  test: 'npm test',
  lint: null,
  typecheck: null,
  ...extra,
});

const planFor = async (f: Fake, o: InitOptions = opts(), sha = PIN): Promise<InstallPlan> => planInstall(await inspectRepository(f.host), o, resolvedRelease(sha));
const keys = (p: InstallPlan) => p.operations.map((op) => op.key);
const filesOp = (p: InstallPlan): FilesOperation | undefined => p.operations.find((op): op is FilesOperation => op.kind === 'files');
const blockers = (p: InstallPlan) => p.blockers.map((b) => b.message).join('\n');
const warnings = (p: InstallPlan) => p.warnings.map((w) => w.message).join('\n');
const main = (f: Fake) => f.repo.branches.get('main');

function deepFreeze<T>(v: T): T {
  if (typeof v === 'object' && v !== null) {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
}

test('plan is pure and preserves config', async () => {
  // Installed and configured, but its labels and its dry-run variable are gone: there is work, and none of it is files.
  const f = installed((r) => {
    r.labels.clear();
    r.variables.delete('FACTORY_DRY_RUN');
  });
  const own = main(f)?.get('.github/factory.json');
  const inspection = deepFreeze(await inspectRepository(f.host));
  const plan = planInstall(inspection, opts({ test: 'make test', queue: ['mallory'] }), resolvedRelease());
  const ghWrites = f.writes;
  assert.equal(ghWrites.length, 0);
  assert.equal(plan.operations.some((op) => op.kind === 'files' && op.files.some((file) => file.path === '.github/factory.json')), false);
  assert.equal(filesOp(plan), undefined, 'every file is already on the default branch');
  assert.deepEqual(keys(plan), [...FACTORY_LABELS.map((l) => `label:${l}`), 'setting:variable:FACTORY_DRY_RUN']);
  assert.equal(main(f)?.get('.github/factory.json'), own);
  // Pure: the same inputs give the same plan, and the frozen inspection was not written to.
  assert.deepEqual(planInstall(inspection, opts({ test: 'make test', queue: ['mallory'] }), resolvedRelease()), plan);
  assert.equal(plan.blockers.length, 0);
});

test('a missing install is every operation, in the order init applies them, each with the value it expects to find', async () => {
  const f = fake(fakeRepo({ workflow: { default_workflow_permissions: 'write', can_approve_pull_request_reviews: false } }), factoryWith());
  const inspection = await inspectRepository(f.host);
  const plan = planInstall(inspection, opts(), resolvedRelease());
  assert.deepEqual(keys(plan), ['setting:workflow-permissions', ...FACTORY_LABELS.map((l) => `label:${l}`), 'setting:variable:FACTORY_DRY_RUN', 'secret:FACTORY_SIGNING_KEY', 'files:factory/install', 'control:init']);
  const byKey = new Map<string, Operation>(plan.operations.map((op) => [op.key, op]));
  assert.deepEqual(byKey.get('setting:workflow-permissions'), {
    kind: 'setting',
    key: 'setting:workflow-permissions',
    setting: 'workflow-permissions',
    summary: 'allow GitHub Actions to create and approve pull requests',
    expected: { defaultWorkflowPermissions: 'write', canApprovePullRequestReviews: false },
    desired: { defaultWorkflowPermissions: 'write', canApprovePullRequestReviews: true },
  });
  assert.deepEqual(byKey.get('setting:variable:FACTORY_DRY_RUN'), { kind: 'setting', key: 'setting:variable:FACTORY_DRY_RUN', setting: 'variable', summary: 'set FACTORY_DRY_RUN=1 (dry run)', name: 'FACTORY_DRY_RUN', expected: null, desired: '1' });
  const files = filesOp(plan);
  assert.ok(files);
  assert.deepEqual(files.files.map((x) => x.path), ['.github/workflows/factory-router.yml', '.github/workflows/factory-stage.yml', '.github/workflows/factory-control.yml', '.github/workflows/factory-setup.yml', '.github/factory.json', '.gitignore']);
  assert.equal(files.pr, null);
  assert.equal(files.branch, 'factory/install');
  assert.equal(files.expected.baseBranch, 'main');
  assert.equal(files.expected.baseSha, inspection.defaultSha);
  assert.ok(Object.values(files.expected.files).every((v) => v === null), 'none of them exist yet');
  const control = byKey.get('control:init');
  assert.equal(control?.kind === 'control-init' && control.when, 'after-merge');
  assert.equal(plan.release.sha, PIN);
  assert.deepEqual(plan.nextSteps.map((n) => n.key), ['merge-pr', 'control-init', 'claude-credential', 'go-live']);
  assert.equal(plan.blockers.length, 0);
  assert.equal(f.writes.length, 0, 'inspecting and planning write nothing');
});

test('plans never contain secret values', async () => {
  const f = fake(fakeRepo({ secrets: new Map([['FACTORY_AI_TOKEN', 'sk-ant-oat01-DO-NOT-LEAK']]) }), factoryWith());
  const before = await inspectRepository(f.host);
  const plan = planInstall(before, opts(), resolvedRelease());
  const signing = plan.operations.find((op) => op.kind === 'secret-create');
  assert.deepEqual(signing && Object.keys(signing).sort(), ['expected', 'key', 'kind', 'name', 'summary'], 'a name and nothing else: the value is made when the secret is applied');
  await init(f.host, opts());
  const generated = f.secretValues.get('FACTORY_SIGNING_KEY');
  assert.match(generated ?? '', /^[0-9a-f]{64}$/);
  const after = await inspectRepository(f.host);
  for (const text of [JSON.stringify(plan), JSON.stringify(before), JSON.stringify(after), JSON.stringify(planInstall(after, opts(), resolvedRelease()))]) {
    assert.ok(!text.includes('sk-ant-oat01-DO-NOT-LEAK'));
    assert.ok(!text.includes(generated ?? 'unreachable'));
  }
});

test('plans survive a JSON round trip', async () => {
  const plan = await planFor(fake(fakeRepo(), factoryWith()));
  assert.deepEqual(JSON.parse(JSON.stringify(plan)), plan);
});

test('an open install PR is reused: no files, its number in the next steps, no first-config flags needed', async () => {
  const f = fake(fakeRepo(), factoryWith());
  await init(f.host, opts());
  const before = f.writes.length;
  const plan = await planFor(f, opts({ test: null, queue: [] }));
  assert.equal(f.writes.length, before);
  assert.equal(plan.blockers.length, 0, blockers(plan));
  const files = filesOp(plan);
  assert.equal(files?.pr, 100);
  assert.deepEqual(files?.files, []);
  assert.deepEqual(keys(plan), ['files:factory/install', 'control:init']);
  assert.ok(plan.nextSteps.some((n) => n.key === 'merge-pr' && /PR #100/.test(n.text)));
});

test('a reused PR records what its branch held when it was planned, so applying can tell it was edited', async () => {
  const f = fake(fakeRepo(), factoryWith());
  assert.equal(filesOp(await planFor(f))?.expected.prFiles, null, 'no PR, nothing to compare');
  await init(f.host, opts());
  const plan = await planFor(f, opts({ test: null, queue: [] }));
  const expected = filesOp(plan)?.expected;
  assert.deepEqual(expected?.files['.gitignore'], null, 'the default branch has none');
  assert.match(expected?.prFiles?.['.gitignore'] ?? '', /^sha256:[0-9a-f]{64}$/, 'the PR branch has one');
  assert.equal(expected?.prFiles?.['.github/factory.json']?.startsWith('sha256:'), true);
  assert.deepEqual(JSON.parse(JSON.stringify(plan)), plan);
});

test('an open install PR that lacks a file the plan would add is called out, not rewritten', async () => {
  const f = fake(fakeRepo(), factoryWith());
  await init(f.host, opts());
  f.repo.branches.get('factory/install')?.delete('.github/workflows/factory-control.yml');
  const plan = await planFor(f);
  assert.deepEqual(filesOp(plan)?.files, []);
  assert.match(warnings(plan), /install PR #100 does not contain \.github\/workflows\/factory-control\.yml/);
});

test('callers pinned at another commit are left to upgrade, and a missing one is not added at a pin the others lack', async () => {
  const legacy = () =>
    installed((r) => {
      r.branches.get('main')?.delete('.github/workflows/factory-control.yml');
      r.variables.delete('FACTORY_CONTROL_ISSUE');
    });
  const newer = await planFor(legacy(), opts(), NEXT);
  assert.equal(filesOp(newer), undefined, 'nothing added at NEXT while the others pin PIN');
  assert.match(newer.nextSteps.map((n) => n.text).join('\n'), new RegExp(`upgrade ${NEXT}`));
  const control = newer.operations.find((op) => op.kind === 'control-init');
  assert.equal(control?.kind === 'control-init' && control.when, 'after-upgrade');
  // At the pin they share, it is added.
  const same = await planFor(legacy());
  assert.deepEqual(filesOp(same)?.files.map((x) => x.path), ['.github/workflows/factory-control.yml']);
  assert.equal(same.nextSteps.filter((n) => n.key === 'upgrade').length, 0);
});

test('callers that pin different commits from one another, or another factory repo, are warned about', async () => {
  const mixed = installed((r) => {
    const router = r.branches.get('main')?.get('.github/workflows/factory-router.yml') ?? '';
    r.branches.get('main')?.set('.github/workflows/factory-router.yml', router.replaceAll(PIN, NEXT));
  });
  assert.match(warnings(await planFor(mixed)), /pin different commits/);
  const fork = installed((r) => {
    const stage = r.branches.get('main')?.get('.github/workflows/factory-stage.yml') ?? '';
    r.branches.get('main')?.set('.github/workflows/factory-stage.yml', stage.replaceAll('o/agent-factory', 'x/agent-factory'));
  });
  assert.match(warnings(await planFor(fork)), /x\/agent-factory/);
});

test('a factory label in another case blocks the plan and leaves it with no operations', async () => {
  const f = fake(fakeRepo({ labels: new Set(['Ready-For-Agent']) }), factoryWith());
  const plan = await planFor(f);
  assert.match(blockers(plan), /Ready-For-Agent/);
  assert.deepEqual(plan.operations, [], 'a plan with blockers cannot be applied by mistake');
});

test('an access problem stops inspection at the preflight and becomes a blocker', async () => {
  const f = fake(fakeRepo({ admin: false }), factoryWith());
  const inspection = await inspectRepository(f.host);
  assert.equal(inspection.settings, null, 'the admin-only endpoints were not read');
  const plan = planInstall(inspection, opts(), resolvedRelease());
  assert.match(blockers(plan), /admin/);
  assert.deepEqual(plan.operations, []);
  assert.deepEqual(f.writes, []);
});

test('a first factory.json needs a test command and a queue, and a bad flag is a blocker rather than a throw', async () => {
  const f = fake(fakeRepo(), factoryWith());
  assert.match(blockers(await planFor(f, opts({ test: null }))), /--test/);
  assert.match(blockers(await planFor(f, opts({ queue: [] }))), /--queue/);
  assert.match(blockers(await planFor(f, opts({ install: 'npm ci "--x"' }))), /commands\.install/);
  assert.match(blockers(await planFor(f, opts(), 'not-a-sha')), /40-character/);
});

test('a release without a template for one of its callers blocks the plan', async () => {
  const f = fake(fakeRepo(), factoryWith());
  const release = resolvedRelease();
  const { 'factory-stage.yml': _omitted, ...rest } = release.templates;
  assert.match(blockers(planInstall(await inspectRepository(f.host), opts(), { ...release, templates: rest })), /no template for factory-stage\.yml/);
});

test('the release decides which callers exist: a release without the control caller installs and plans none of it', async () => {
  const f = fake(fakeRepo(), factoryWith());
  const release = resolvedRelease();
  const plan = planInstall(await inspectRepository(f.host), opts(), { ...release, manifest: { ...release.manifest, callers: ['factory-router.yml', 'factory-stage.yml'] } });
  assert.deepEqual(filesOp(plan)?.files.map((x) => x.path), ['.github/workflows/factory-router.yml', '.github/workflows/factory-stage.yml', '.github/factory.json', '.gitignore']);
  assert.equal(plan.operations.some((op) => op.kind === 'control-init'), false);
  assert.match(warnings(plan), /control/);
});

test('a release naming a caller this CLI does not know blocks the plan: nothing is guessed', async () => {
  const f = fake(fakeRepo(), factoryWith());
  const release = resolvedRelease();
  const plan = planInstall(await inspectRepository(f.host), opts(), { ...release, manifest: { ...release.manifest, callers: [...release.manifest.callers, 'factory-extra.yml'] } });
  assert.match(blockers(plan), /factory-extra\.yml/);
});

test('control init is ready once the control caller is on the default branch, and absent once the record exists', async () => {
  const merged = installed((r) => r.variables.delete('FACTORY_CONTROL_ISSUE'));
  const ready = (await planFor(merged)).operations.find((op) => op.kind === 'control-init');
  assert.equal(ready?.kind === 'control-init' && ready.when, 'now');
  assert.deepEqual(ready?.kind === 'control-init' && ready.expected, null);
  assert.equal((await planFor(installed())).operations.some((op) => op.kind === 'control-init'), false);
});

test('an installed repo needs nothing and has no next steps beyond the dry-run switch', async () => {
  const plan = await planFor(installed());
  assert.deepEqual(plan.operations, []);
  assert.deepEqual(plan.nextSteps.map((n) => n.key), ['go-live']);
  const live = await planFor(installed((r) => r.variables.set('FACTORY_DRY_RUN', '0')));
  assert.deepEqual(live.nextSteps, []);
});

// ---- the project on the default branch ---------------------------------------------------------------------------------

const withProject = (files: Record<string, string>) => {
  const f = fake(fakeRepo(), factoryWith());
  for (const [name, text] of Object.entries(files)) main(f)?.set(name, text);
  return f;
};

test('inspection reads every file at the commit it took as the head, not at the branch name', async () => {
  const f = fake(fakeRepo(), factoryWith());
  const call = f.host.gh.call;
  let moved = false;
  // The default branch is edited after the head was read and before the first file is.
  f.host.gh.call = async (m, p, b) => {
    if (!moved && m === 'GET' && p.includes('/contents/')) {
      moved = true;
      main(f)?.set('.gitignore', 'edited\nafter the head was read\n');
      main(f)?.set('package-lock.json', '{}');
    }
    return call(m, p, b);
  };
  const inspection = await inspectRepository(f.host);
  assert.equal(moved, true);
  assert.equal(inspection.defaultSha, 'head-of-main');
  assert.equal(inspection.files['.gitignore']?.base, null, 'the commit the head names had no .gitignore');
  assert.deepEqual(inspection.project.lockfiles, []);
});

test('inspection reports the lockfiles and package.json scripts of the default branch', async () => {
  const f = withProject({ 'package.json': '{"packageManager":"pnpm@10.0.0","scripts":{"test":"vitest","lint":"biome check ."}}', 'pnpm-lock.yaml': 'lock' });
  const inspection: RepositoryInspection = await inspectRepository(f.host);
  assert.deepEqual(inspection.project.lockfiles, ['pnpm-lock.yaml']);
  assert.deepEqual(inspection.project.packageJson, { valid: true, scripts: ['test', 'lint'], packageManager: 'pnpm@10.0.0' });
  const broken = await inspectRepository(withProject({ 'package.json': '{bad' }).host);
  assert.equal(broken.project.packageJson?.valid, false);
});

test('several lockfiles and no explicit install command is a blocker; an explicit choice is not', async () => {
  const f = withProject({ 'package.json': '{"scripts":{"test":"x"}}', 'package-lock.json': '{}', 'pnpm-lock.yaml': '' });
  const ambiguous = await planFor(f, opts({ install: null }));
  assert.match(blockers(ambiguous), /package-lock\.json.*pnpm-lock\.yaml|pnpm-lock\.yaml.*package-lock\.json/);
  assert.match(blockers(ambiguous), /--install/);
  assert.deepEqual(ambiguous.operations, []);
  assert.equal((await planFor(f, opts({ install: 'pnpm install --frozen-lockfile' }))).blockers.length, 0);
});

test('a lockfile does not make an existing factory.json ambiguous: the repo\'s own choice stands', async () => {
  const f = installed((r) => {
    r.branches.get('main')?.set('package-lock.json', '{}');
    r.branches.get('main')?.set('yarn.lock', '');
  });
  assert.equal((await planFor(f, opts({ install: null }))).blockers.length, 0);
});

test('a local suggestion the default branch contradicts is reported: another package manager, a script that is not there', async () => {
  // Local checkout said `npm ci` and `npm test`; the default branch is a pnpm project with no test script.
  const f = withProject({ 'package.json': '{"packageManager":"pnpm@10.0.0","scripts":{"lint":"x"}}', 'pnpm-lock.yaml': '' });
  const plan = await planFor(f, opts({ install: 'npm ci', test: 'npm test', lint: 'npm run lint', typecheck: 'npm run typecheck' }));
  assert.match(blockers(plan), /npm test.*no "test" script|no "test" script.*npm test/, 'tests that cannot run are a blocker');
  assert.match(warnings(plan), /npm ci.*pnpm-lock\.yaml/);
  assert.match(warnings(plan), /typecheck/);
  assert.doesNotMatch(warnings(plan), /"lint"/, 'lint exists on the default branch');
  // The same commands against a matching default branch are clean.
  const match = withProject({ 'package.json': '{"scripts":{"test":"x","lint":"x"}}', 'package-lock.json': '{}' });
  const clean = await planFor(match, opts({ lint: 'npm run lint' }));
  assert.equal(clean.blockers.length, 0, blockers(clean));
  assert.equal(clean.warnings.length, 0, warnings(clean));
});

test('npm commands with no package.json on the default branch only warn: the project may not be at the root', async () => {
  const plan = await planFor(fake(fakeRepo(), factoryWith()));
  assert.equal(plan.blockers.length, 0);
  assert.match(warnings(plan), /package\.json/);
});

test('the planner and the control command name the same control caller file', () => {
  assert.equal(CONTROL_PATH, CONTROL_WORKFLOW_PATH);
});

test('npm commands that carry npm\'s own flags are not checked against the root scripts: a workspace may own them', async () => {
  const f = withProject({ 'package.json': '{"workspaces":["a"],"scripts":{"lint":"x"}}', 'package-lock.json': '{}' });
  for (const test of ['npm run -s test', 'npm run --silent test', 'npm test --workspaces', 'npm test -w a']) {
    const plan = await planFor(f, opts({ test }));
    assert.equal(plan.blockers.length, 0, `${test}: ${blockers(plan)}`);
  }
  assert.match(blockers(await planFor(f, opts({ test: 'npm test -- --watch=false' }))), /no "test" script/, 'arguments after -- still run the script');
  assert.match(blockers(await planFor(f, opts({ test: 'npm run test:ci' }))), /"test:ci"/);
});

test('a reused install PR that lacks the control caller does not promise it will arrive on merge', async () => {
  const f = fake(fakeRepo(), factoryWith());
  await init(f.host, opts());
  f.repo.branches.get('factory/install')?.delete('.github/workflows/factory-control.yml');
  const control = (await planFor(f)).operations.find((op) => op.kind === 'control-init');
  assert.equal(control?.kind === 'control-init' && control.when, 'after-upgrade');
});

test('a plan is described for confirmation and survives JSON, with no secret and no way to go live', async () => {
  const f = fake(fakeRepo(), factoryWith());
  const plan = await planFor(f);
  const text = describePlan(plan).join('\n');
  assert.match(text, /^Repository: o\/app/m);
  assert.match(text, /This will:/);
  for (const op of plan.operations) assert.ok(text.includes(op.summary), op.summary);
  assert.match(text, /\.github\/factory\.json/);
  assert.match(text, /"test": "npm test"/);
  assert.doesNotMatch(text, /go live:|--body 0/);
  const doc = planDocument(plan);
  assert.equal(doc.status, 'ready');
  assert.deepEqual(JSON.parse(JSON.stringify(doc)), JSON.parse(JSON.stringify({ version: 1, status: 'ready', plan })));
  assert.doesNotMatch(JSON.stringify(doc), /[0-9a-f]{64}/);
  assert.equal(f.writes.length, 0);
});

test('a blocked plan is described by its blockers alone, and says which ones a different answer would clear', async () => {
  const noTest = await planFor(fake(fakeRepo(), factoryWith()), opts({ test: null }));
  const text = describePlan(noTest).join('\n');
  assert.match(text, /Cannot install yet; nothing has been changed:/);
  assert.match(text, /--test/);
  assert.doesNotMatch(text, /This will:/);
  assert.equal(planDocument(noTest).status, 'blocked');
  assert.equal(inputBlockers(noTest).length, noTest.blockers.length);
  const noAccess = await planFor(fake(fakeRepo({ admin: false }), factoryWith()));
  assert.equal(inputBlockers(noAccess).length, 0, 'no flag gives admin access');
});

test('the credential step names the secret the stage caller will pass: the new one on a fresh install, the old one on an install pinned before the rename', async () => {
  const step = (p: InstallPlan) => p.nextSteps.find((n) => n.key === 'claude-credential')?.text ?? '';
  const fresh = await planFor(fake(fakeRepo(), factoryWith()));
  assert.match(step(fresh), /gh secret set FACTORY_AI_TOKEN --repo o\/app/);
  assert.match(step(fresh), /yourself/);
  const legacy = installed((r) => {
    const m = r.branches.get('main');
    for (const p of ['.github/workflows/factory-stage.yml', '.github/workflows/factory-setup.yml']) m?.set(p, (m.get(p) ?? '').replaceAll('FACTORY_AI_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'));
    r.secrets.delete('FACTORY_AI_TOKEN');
  });
  assert.match(step(await planFor(legacy)), /gh secret set CLAUDE_CODE_OAUTH_TOKEN --repo o\/app/);
});
