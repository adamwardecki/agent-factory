import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOCK_REF } from '../cli/apply-install.ts';
import { runWizard, type WizardOptions } from '../cli/wizard.ts';
import type { WizardUI } from '../cli/wizard-ui.ts';
import { GitHubError } from '../router/github.ts';
import { factoryWith, installed, PIN } from './cli-fixtures.ts';
import { fake, fakeRepo } from './fake-github.ts';
import { setupWorld } from './setup-world.ts';

const options = (): WizardOptions => ({ repo: 'o/app', login: 'alice', factoryRepo: 'o/agent-factory', factoryRef: PIN, defaults: { node: '24.x', python: '', install: 'npm ci', test: 'npm test', lint: '', typecheck: '' }, credentials: async () => false });
function ui(confirm = true, edits: Record<string, string> = {}) {
  const lines: string[] = [];
  const prompts: string[] = [];
  const defaults: Record<string, string> = {};
  const seen: string[][] = []; // the lines shown at the time of each confirmation
  const api: WizardUI = {
    line: (s) => { lines.push(s); }, stage: (_n, s) => { lines.push(s); },
    ask: async (label, value = '') => { prompts.push(label); defaults[label] = value; return edits[label] ?? value; },
    confirm: async () => { seen.push([...lines]); return confirm; },
    work: async (_label, action) => action(),
  };
  return { api, lines, prompts, defaults, seen };
}
const text = (lines: string[]) => lines.join('\n');
// A wizard whose lock waits cost nothing.
const quick = (o: WizardOptions): WizardOptions => ({ ...o, lock: { lockWaitMs: 0, lockPollMs: 1, sleep: async () => {} } });
// Runs `hook` before every call to the target repo.
function before(f: { host: { gh: { call: (m: string, p: string, b?: unknown) => Promise<unknown> } } }, hook: (method: string, path: string, body: unknown) => void | Promise<void>) {
  const call = f.host.gh.call;
  f.host.gh.call = async (m, p, b) => { await hook(m, p, b); return call(m, p, b); };
}
const lockBody = (b: unknown) => (b as { ref?: string } | undefined)?.ref === LOCK_REF;

test('wizard installs edited commands into the PR and leaves processing in dry run', async () => {
  const f = fake(fakeRepo(), factoryWith());
  const u = ui(true, { 'Test command': 'npm run test:ci' });
  await runWizard(options(), u.api, () => f.host);
  const raw = f.repo.branches.get('factory/install')?.get('.github/factory.json');
  assert.ok(raw);
  assert.equal(JSON.parse(raw).commands.test, 'npm run test:ci');
  assert.equal(f.repo.variables.get('FACTORY_DRY_RUN'), '1');
  assert.ok(!f.repo.secrets.has('FACTORY_AI_TOKEN'));
  assert.match(u.lines.join('\n'), /https:\/\/github.com\/o\/app\/pull\/100/);
  assert.match(u.lines.join('\n'), /gh secret set FACTORY_AI_TOKEN/);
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
  assert.match(u.lines.join('\n'), /FACTORY_AI_TOKEN\) is already set/);
  assert.doesNotMatch(u.lines.join('\n'), /gh secret set/);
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

test('a credential stored through gh omits the manual steps', async () => {
  const f = fake(fakeRepo(), factoryWith());
  const u = ui();
  const o = options();
  let asked = '';
  o.credentials = async (_repo, secret) => { asked = secret; await f.host.setSecret(secret, 'test'); return true; };
  await runWizard(o, u.api, () => f.host);
  assert.equal(asked, 'FACTORY_AI_TOKEN');
  assert.ok(f.repo.secrets.has('FACTORY_AI_TOKEN'));
  assert.doesNotMatch(u.lines.join('\n'), /settings\/secrets\/actions\/new|Manual step/);
});

test('when gh did not set it (declined, missing, failed), the manual steps are printed: the browser page, then GitHub CLI', async () => {
  const f = fake(fakeRepo(), factoryWith());
  const u = ui();
  await runWizard(options(), u.api, () => f.host);
  assert.ok(!f.repo.secrets.has('FACTORY_AI_TOKEN'));
  const text = u.lines.join('\n');
  assert.match(text, /claude setup-token/);
  assert.match(text, /https:\/\/github\.com\/o\/app\/settings\/secrets\/actions\/new, Name: FACTORY_AI_TOKEN/);
  assert.match(text, /gh secret set FACTORY_AI_TOKEN --repo o\/app/);
  assert.match(text, /Manual step/);
  assert.doesNotMatch(text, /CLAUDE_CODE_OAUTH_TOKEN/);
});

test('an install pinned before the rename is told the secret its callers still read', async () => {
  const f = installed((r) => {
    const path = '.github/workflows/factory-stage.yml';
    const main = r.branches.get('main');
    main?.set(path, (main.get(path) ?? '').replaceAll('FACTORY_AI_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'));
    r.secrets.delete('FACTORY_AI_TOKEN');
  });
  const u = ui();
  const o = options();
  let asked = '';
  o.credentials = async (_repo, secret) => { asked = secret; return false; };
  await runWizard(o, u.api, () => f.host);
  assert.equal(asked, 'CLAUDE_CODE_OAUTH_TOKEN');
  assert.match(u.lines.join('\n'), /gh secret set CLAUDE_CODE_OAUTH_TOKEN --repo o\/app/);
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

test('the concrete plan is shown before the confirmation, and nothing is written until it is confirmed', async () => {
  const f = fake(fakeRepo(), factoryWith());
  const u = ui();
  const writesAtConfirm: number[] = [];
  const confirm = u.api.confirm;
  u.api.confirm = async (l) => { writesAtConfirm.push(f.writes.length); return confirm(l); };
  assert.equal(await runWizard(options(), u.api, () => f.host), 0);
  assert.deepEqual(writesAtConfirm, [0]);
  const shown = text(u.seen[0] ?? []);
  assert.match(shown, /This will:/);
  assert.match(shown, /create the label agent:queued/);
  assert.match(shown, /open a pull request with .*\.github\/factory\.json/);
  assert.match(shown, /"test": "npm test"/, 'the configuration it will propose');
  assert.match(shown, /Factory: o\/agent-factory@a{40}/);
  assert.doesNotMatch(shown, /go live|--body 0/);
});

test('a blocked plan is shown with its blockers, asks no confirmation and changes nothing', async () => {
  const f = fake(fakeRepo({ labels: new Set(['bug', 'Ready-For-Agent']) }), factoryWith());
  const u = ui();
  assert.equal(await runWizard(options(), u.api, () => f.host), 1);
  assert.equal(u.seen.length, 0, 'no confirmation is asked of a plan that cannot be applied');
  assert.equal(f.writes.length, 0);
  assert.match(text(u.lines), /Cannot install yet; nothing has been changed/);
  assert.match(text(u.lines), /Ready-For-Agent/);
  assert.doesNotMatch(text(u.lines), /may have already changed/);
});

test('an answer the plan cannot accept is asked again before any confirmation', async () => {
  const repo = fakeRepo();
  repo.branches.get('main')?.set('package-lock.json', '{}');
  repo.branches.get('main')?.set('yarn.lock', '');
  const f = fake(repo, factoryWith());
  const u = ui();
  let installAnswers = 0;
  const ask = u.api.ask;
  u.api.ask = async (label, value) => {
    if (label !== 'Install command (optional)') return ask(label, value);
    await ask(label, value);
    return ++installAnswers === 1 ? '' : 'yarn install';
  };
  assert.equal(await runWizard(options(), u.api, () => f.host), 0);
  assert.equal(installAnswers, 2);
  assert.match(text(u.lines), /more than one package manager/);
  assert.equal(JSON.parse(f.repo.branches.get('factory/install')?.get('.github/factory.json') ?? '').commands.install, 'yarn install');
});

test('local suggestions the default branch contradicts are not offered', async () => {
  const repo = fakeRepo();
  repo.branches.get('main')?.set('package.json', JSON.stringify({ scripts: { test: 'x' } }));
  const f = fake(repo, factoryWith());
  const o = options();
  o.defaults = { node: '24.x', python: '', install: 'npm ci', test: 'npm test', lint: 'npm run lint', typecheck: '' };
  const u = ui();
  await runWizard(o, u.api, () => f.host);
  assert.equal(u.defaults['Lint command (optional)'], '', 'package.json on the default branch has no lint script');
  assert.equal(u.defaults['Test command'], 'npm test');
  assert.equal(u.defaults['Install command (optional)'], '', 'no lockfile on the default branch for npm ci');
  assert.match(text(u.lines), /Not suggesting lint command/);
});

test('an installation PR left to merge is an explicit incomplete result with no activation instructions', async () => {
  const f = fake(fakeRepo(), factoryWith());
  const u = ui();
  assert.equal(await runWizard(options(), u.api, () => f.host), 0);
  const shown = text(u.lines);
  assert.match(shown, /INSTALLATION INCOMPLETE/);
  assert.match(shown, /INCOMPLETE: the factory is not installed yet/);
  assert.match(shown, /install PR #100 is open/);
  assert.doesNotMatch(shown, /go live|--body 0|When the dry run looks right/);
  assert.match(shown, /run the installer again/);
});

test('a complete installation says how to go live only after the final check passes and setup is verified', async () => {
  // Installed and checked, but never verified: the wizard says to verify, and does not say how to go live.
  const f = installed();
  const u = ui();
  assert.equal(await runWizard(options(), u.api, () => f.host), 0);
  assert.match(text(u.lines), /FACTORY ASSEMBLED/);
  assert.match(text(u.lines), /readiness: verification-required/);
  assert.match(text(u.lines), /verify-setup --repo o\/app/);
  assert.doesNotMatch(text(u.lines), /--body 0|When the dry run looks right/);
  assert.equal(f.writes.length, 0, 'it wrote nothing, and set no variable');
  // The same repository with a verification of this exact state within the day is offered activation, as a command to run.
  const w = setupWorld();
  w.seed({ startedAt: new Date(w.clock.t - 30 * 60_000).toISOString() });
  const v = ui();
  assert.equal(await runWizard({ ...options(), control: w.env }, v.api, () => w.host), 0);
  assert.match(text(v.lines), /readiness: ready-dry-run/);
  assert.match(text(v.lines), /gh variable set FACTORY_DRY_RUN --body 0 --repo o\/app/);
  assert.equal(w.f.repo.variables.get('FACTORY_DRY_RUN'), '1', 'the wizard never turned live mode on');
  assert.deepEqual(w.f.writes, []);
});


test('doctor errors at the end exit 1 and print no activation instructions', async () => {
  const f = installed((r) => { r.secrets.delete('FACTORY_AI_TOKEN'); });
  const u = ui();
  assert.equal(await runWizard(options(), u.api, () => f.host), 1);
  const shown = text(u.lines);
  assert.match(shown, /SETUP NEEDS ATTENTION/);
  assert.match(shown, /FACTORY_AI_TOKEN secret is missing/);
  assert.doesNotMatch(shown, /go live|--body 0|When the dry run looks right|Label an issue/);
});

test('a repository that changes while installing is replanned, shown again and confirmed again', async () => {
  const f = fake(fakeRepo(), factoryWith());
  let moved = false;
  before(f, (m, p, b) => {
    if (m === 'POST' && p.endsWith('/git/refs') && lockBody(b) && !moved) { moved = true; f.repo.branches.get('main')?.set('other.txt', 'x'); }
  });
  const u = ui();
  assert.equal(await runWizard(options(), u.api, () => f.host), 0);
  assert.equal(u.seen.length, 2, 'the changed plan is confirmed again');
  assert.match(text(u.lines), /The repository changed while installing/);
  assert.equal(f.repo.pulls.length, 1);
  assert.equal(f.repo.refs.has(LOCK_REF), false);
});

test('replans are bounded, and the person may decline a changed plan', async () => {
  const always = fake(fakeRepo(), factoryWith());
  before(always, (m, p, b) => {
    if (m === 'POST' && p.endsWith('/git/refs') && lockBody(b)) always.repo.branches.get('main')?.set(`other-${always.writes.length}.txt`, 'x');
  });
  const u = ui();
  assert.equal(await runWizard(options(), u.api, () => always.host), 1);
  assert.equal(u.seen.length, 3, 'the first plan and two replans');
  assert.match(text(u.lines), /changed after each plan/);
  assert.equal(always.repo.pulls.length, 0);

  const once = fake(fakeRepo(), factoryWith());
  let moved = false;
  before(once, (m, p, b) => {
    if (m === 'POST' && p.endsWith('/git/refs') && lockBody(b) && !moved) { moved = true; once.repo.branches.get('main')?.set('other.txt', 'x'); }
  });
  const v = ui();
  let asked = 0;
  v.api.confirm = async () => ++asked === 1;
  assert.equal(await runWizard(options(), v.api, () => once.host), 0);
  assert.equal(once.repo.pulls.length, 0);
  assert.match(text(v.lines), /Stopped before applying the updated plan/);
  assert.match(text(v.lines), /is kept/);
});

test('a held install lock stops the wizard with the recovery step and no misleading promise', async () => {
  const f = fake(fakeRepo(), factoryWith());
  f.repo.madeCommits.set('c0ffee', JSON.stringify({ lock: 'agent-factory install', nonce: 'abc', at: '2026-12-01T00:00:00.000Z' }));
  f.repo.refs.set(LOCK_REF, 'c0ffee');
  const u = ui();
  assert.equal(await runWizard(quick(options()), u.api, () => f.host), 1);
  const shown = text(u.lines);
  assert.match(shown, /Installation stopped: another install is running, or was abandoned/);
  assert.match(shown, /gh api -X DELETE repos\/o\/app\/git\/refs\/factory\/install-lock/);
  assert.match(shown, /Nothing is rolled back/);
  assert.doesNotMatch(shown, /may have already changed/);
  assert.ok(f.repo.refs.has(LOCK_REF), 'a lock that is not ours is left alone');
  assert.equal(f.repo.pulls.length, 0);
});

test('waiting for another install shows progress and then proceeds', async () => {
  const f = fake(fakeRepo(), factoryWith());
  f.repo.madeCommits.set('c0ffee', '{}');
  f.repo.refs.set(LOCK_REF, 'c0ffee');
  let polls = 0;
  const o = { ...options(), lock: { lockWaitMs: 60_000, lockPollMs: 5_000, sleep: async () => { if (++polls === 3) f.repo.refs.delete(LOCK_REF); } } };
  const u = ui();
  assert.equal(await runWizard(o, u.api, () => f.host), 0);
  assert.match(text(u.lines), /Another install holds the install lock; waiting up to 60s/);
  assert.equal(f.repo.pulls.length, 1);
});

test('Ctrl-C while applying stops at the next operation, releases the lock it holds and says so', async () => {
  const f = fake(fakeRepo(), factoryWith());
  let signalled = false;
  before(f, (m, p) => {
    if (m === 'POST' && p.endsWith('/labels') && !signalled) { signalled = true; process.emit('SIGINT'); }
  });
  const u = ui();
  assert.equal(await runWizard(options(), u.api, () => f.host), 130, 'the exit code of an interrupt');
  assert.match(text(u.lines), /Stopping after the current step/);
  assert.match(text(u.lines), /Interrupted\. Installation stopped: interrupted/);
  assert.equal(f.repo.refs.has(LOCK_REF), false, 'the lock this run owned is released');
  assert.equal(f.repo.pulls.length, 0);
  assert.ok(f.repo.labels.size < 15, 'it did not go on to create every label');
  // Run again: it finishes from what is there.
  assert.equal(await runWizard(options(), ui().api, () => f.host), 0);
  assert.equal(f.repo.pulls.length, 1);
});

test('end of input at the confirmation applies nothing', async () => {
  const f = fake(fakeRepo(), factoryWith());
  const u = ui();
  u.api.confirm = async () => { throw new Error('end of input'); };
  await assert.rejects(runWizard(options(), u.api, () => f.host), /end of input/);
  assert.equal(f.writes.length, 0);
  assert.doesNotMatch(text(u.lines), /may have already changed/);
});

test('cancelling the second confirmation says that what was done is kept', async () => {
  const f = fake(fakeRepo(), factoryWith());
  let moved = false;
  before(f, (m, p, b) => {
    if (m === 'POST' && p.endsWith('/git/refs') && lockBody(b) && !moved) { moved = true; f.repo.branches.get('main')?.set('other.txt', 'x'); }
  });
  const u = ui();
  let asked = 0;
  u.api.confirm = async () => { if (++asked === 2) throw new Error('end of input'); return true; };
  await assert.rejects(runWizard(options(), u.api, () => f.host), /end of input/);
  assert.match(text(u.lines), /may have already changed/);
  assert.ok(f.writes.length > 0);
  assert.equal(f.repo.refs.has(LOCK_REF), false);
});

test('on a public repository the wizard creates the router\'s event policy, or prints how to when GitHub refuses', async () => {
  const made = fake(fakeRepo({ visibility: 'public' }), factoryWith());
  const u = ui();
  await runWizard(options(), u.api, () => made.host);
  assert.match(u.lines.join('\n'), /created the Actions event policy "factory-router events"/);
  const refused = fake(fakeRepo({ visibility: 'public' }), factoryWith());
  const call = refused.host.gh.call;
  refused.host.gh.call = async (m, p, b) => (m === 'POST' && p.endsWith('/actions/policies') ? Promise.reject(new GitHubError('POST policies: 403', 403)) : call(m, p, b));
  const v = ui();
  await runWizard(options(), v.api, () => refused.host);
  assert.match(v.lines.join('\n'), /GitHub refused the event policy.*settings\/actions/);
});
