import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runWizard, type WizardOptions } from '../cli/wizard.ts';
import type { WizardUI } from '../cli/wizard-ui.ts';
import { factoryWith, installed, PIN, templates } from './cli-fixtures.ts';
import { fake, fakeRepo } from './fake-github.ts';

const options = (): WizardOptions => ({ repo: 'o/app', login: 'alice', factoryRepo: 'o/agent-factory', factoryRef: PIN, templates, defaults: { node: '24.x', python: '', install: 'npm ci', test: 'npm test', lint: '', typecheck: '' }, credentials: async () => false });
function ui(confirm = true, edits: Record<string, string> = {}) {
  const lines: string[] = [];
  const prompts: string[] = [];
  const api: WizardUI = {
    line: (s) => { lines.push(s); }, stage: (_n, s) => { lines.push(s); },
    ask: async (label, value = '') => { prompts.push(label); return edits[label] ?? value; },
    confirm: async () => confirm,
    work: async (_label, action) => action(),
  };
  return { api, lines, prompts };
}

test('wizard installs edited commands into the PR and leaves processing in dry run', async () => {
  const f = fake(fakeRepo(), factoryWith());
  const u = ui(true, { 'Test command': 'npm run test:ci' });
  await runWizard(options(), u.api, () => f.host);
  const raw = f.repo.branches.get('factory/install')?.get('.github/factory.json');
  assert.ok(raw);
  assert.equal(JSON.parse(raw).commands.test, 'npm run test:ci');
  assert.equal(f.repo.variables.get('FACTORY_DRY_RUN'), '1');
  assert.ok(!f.repo.secrets.has('CLAUDE_CODE_OAUTH_TOKEN'));
  assert.match(u.lines.join('\n'), /https:\/\/github.com\/o\/app\/pull\/100/);
  assert.match(u.lines.join('\n'), /gh secret set CLAUDE_CODE_OAUTH_TOKEN/);
});

test('declining the summary makes no GitHub writes and does not ask for credentials', async () => {
  const f = fake(fakeRepo(), factoryWith());
  const o = options();
  o.credentials = async () => { assert.fail('credentials must not run'); };
  await runWizard(o, ui(false).api, () => f.host);
  assert.equal(f.writes.length, 0);
});

test('reruns preserve installed config, live setting and credentials', async () => {
  const f = installed((r) => r.variables.set('FACTORY_DRY_RUN', '0'));
  const u = ui();
  const o = options();
  o.credentials = async () => { assert.fail('existing secret must be preserved'); };
  await runWizard(o, u.api, () => f.host);
  assert.equal(f.writes.length, 0);
  assert.ok(!u.prompts.includes('Test command'));
  assert.equal(f.repo.variables.get('FACTORY_DRY_RUN'), '0');
  assert.match(u.lines.join('\n'), /already live/);
});

test('reruns reuse the configuration in an open installation PR', async () => {
  const f = fake(fakeRepo(), factoryWith());
  await runWizard(options(), ui().api, () => f.host);
  const before = f.writes.length;
  const u = ui();
  await runWizard(options(), u.api, () => f.host);
  assert.equal(f.writes.length, before);
  assert.ok(!u.prompts.includes('Test command'));
  assert.equal(f.repo.pulls.length, 1);
});

test('preflight permission failure stops before writes and credential collection', async () => {
  const f = fake(fakeRepo({ admin: false }), factoryWith());
  await assert.rejects(runWizard(options(), ui().api, () => f.host), /admin/);
  assert.equal(f.writes.length, 0);
});

test('credential setup success omits the missing-secret instruction', async () => {
  const f = fake(fakeRepo(), factoryWith());
  const u = ui();
  const o = options();
  o.credentials = async () => { await f.host.setSecret('CLAUDE_CODE_OAUTH_TOKEN', 'test'); return true; };
  await runWizard(o, u.api, () => f.host);
  assert.ok(f.repo.secrets.has('CLAUDE_CODE_OAUTH_TOKEN'));
  assert.doesNotMatch(u.lines.join('\n'), /gh secret set CLAUDE_CODE_OAUTH_TOKEN/);
});

test('interrupted summary leaves no writes', async () => {
  const f = fake(fakeRepo(), factoryWith());
  const u = ui();
  u.api.confirm = async () => { throw new Error('interrupted'); };
  await assert.rejects(runWizard(options(), u.api, () => f.host), /interrupted/);
  assert.equal(f.writes.length, 0);
});

test('interruption after install explains partial setup instead of promising rollback', async () => {
  const f = fake(fakeRepo(), factoryWith());
  const u = ui();
  const o = options();
  o.credentials = async () => { throw new Error('interrupted'); };
  await assert.rejects(runWizard(o, u.api, () => f.host), /interrupted/);
  assert.ok(f.writes.length > 0);
  assert.match(u.lines.join('\n'), /may have already changed/);
});

test('new installs load project defaults only after confirming the target repository', async () => {
  const f = fake(fakeRepo(), factoryWith());
  const u = ui(true, { 'Repository (owner/name)': 'o/app', 'Test command': 'npm test' });
  const o = options();
  const defaults = o.defaults;
  let selected = '';
  o.defaults = (repo) => { selected = repo; return typeof defaults === 'function' ? defaults(repo) : defaults; };
  await runWizard(o, u.api, () => f.host);
  assert.equal(selected, 'o/app');
});

test('existing installations do not parse broken local project metadata', async () => {
  const f = installed();
  const o = options();
  o.defaults = () => { throw new Error('broken package.json'); };
  await runWizard(o, ui().api, () => f.host);
  assert.equal(f.writes.length, 0);
});
