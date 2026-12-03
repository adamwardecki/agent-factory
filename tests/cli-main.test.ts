import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LOCK_REF } from '../cli/apply-install.ts';
import { main } from '../cli/factory.ts';
import { factoryWith, installed, NEXT, PIN } from './cli-fixtures.ts';
import { controlWorld } from './control-world.ts';
import { fake, fakeRepo } from './fake-github.ts';
import { state, stateComment } from './guard-fixtures.ts';

test('the CLI prints its usage without a command or a repo', async () => {
  const out: string[] = [];
  assert.equal(await main([], () => fake().host, (l) => out.push(l)), 2);
  assert.match(out.join('\n'), /usage:/);
  assert.equal(await main(['doctor'], () => fake().host, (l) => out.push(l)), 2);
  assert.equal(await main(['frobnicate', '--repo', 'o/app', '--factory', 'o/agent-factory'], () => fake().host, (l) => out.push(l)), 2);
});

test('the CLI runs doctor, and exits 1 only on an error', async () => {
  const out: string[] = [];
  assert.equal(await main(['doctor', '--repo', 'o/app', '--factory', 'o/agent-factory'], () => fake().host, (l) => out.push(l)), 1);
  assert.match(out.join('\n'), /^error/m);
  assert.equal(await main(['doctor', '--repo', 'o/app', '--factory', 'o/agent-factory'], () => installed().host, () => {}), 0);
});

test('the CLI refuses a repo that is not owner/name', async () => {
  await assert.rejects(main(['doctor', '--repo', 'not a repo', '--factory', 'o/agent-factory'], () => fake().host, () => {}), /not an owner\/repo/);
});

test('the CLI runs status, pause and resume, with their flags and exit codes', async () => {
  const w = controlWorld({ change: (f) => f.repo.issues.push({ number: 7, labels: ['agent:building'], author: 'alice', thread: [stateComment(state('building'), 7)] }) });
  const run = async (...args: string[]) => {
    const out: string[] = [];
    const code = await main([...args, '--repo', 'o/app', '--factory', 'o/agent-factory'], () => w.host, (l) => out.push(l), w.env);
    return { code, out: out.join('\n') };
  };
  const status = await run('status', '--issue', '7');
  assert.equal(status.code, 0);
  assert.match(status.out, /^#7 {2}building/m);
  assert.equal(JSON.parse((await run('status', '--json')).out).report.issues[0].number, 7);
  await assert.rejects(run('status', '--issue', 'x'), /--issue needs an issue number/);
  const paused = await run('pause', '--cancel-active');
  assert.equal(paused.code, 0);
  assert.match(paused.out, /^confirmed: /m);
  assert.match(paused.out, /cancel: no active factory runs/);
  assert.equal(w.f.repo.variables.get('FACTORY_PAUSED'), '1');
  const resumed = await run('resume');
  assert.equal(resumed.code, 0, resumed.out);
  assert.equal(w.f.repo.variables.has('FACTORY_PAUSED'), false);
  assert.match((await run('--help')).out, /pause \[--cancel-active\]\|resume \[--reseal\]\|status/);
});

test('the CLI runs upgrade --plan (writes nothing), upgrade, set-dry-run and doctor --status, with their exit codes', async () => {
  const w = controlWorld({ change: (f) => { f.repo.variables.set('FACTORY_PAUSED', '1'); f.repo.variables.set('FACTORY_DRY_RUN', '0'); } });
  const run = async (...args: string[]) => {
    const out: string[] = [];
    const code = await main([...args, '--repo', 'o/app', '--factory', 'o/agent-factory'], () => w.host, (l) => out.push(l), w.env);
    return { code, out: out.join('\n') };
  };
  const plan = await run('upgrade', NEXT, '--plan');
  assert.equal(plan.code, 0, plan.out);
  assert.match(plan.out, /^Compatibility: allowed/m);
  assert.match(plan.out, /factory-router\.yml: aaaaaaa -> bbbbbbb/);
  assert.deepEqual(w.f.writes, [], '--plan writes nothing');
  const opened = await run('upgrade', NEXT);
  assert.equal(opened.code, 0, opened.out);
  assert.match(opened.out, /opened upgrade PR #100/);
  // An upgrade stops there: the pause stays, nothing is resumed, and FACTORY_DRY_RUN is the person's.
  assert.equal(w.f.repo.variables.get('FACTORY_PAUSED'), '1');
  assert.equal(w.f.repo.variables.get('FACTORY_DRY_RUN'), '0');
  assert.ok(w.dispatches.every((d) => d.mode === 'status'), 'it only ever asked for a status');
  // The upgrade is not merged: the dry-run step refuses, and says why.
  const early = await run('set-dry-run');
  assert.equal(early.code, 1);
  assert.match(early.out, /not set: FACTORY_DRY_RUN is unchanged/);
  assert.equal(w.f.repo.variables.get('FACTORY_DRY_RUN'), '0');
  const doc = await run('doctor', '--status');
  assert.equal(doc.code, 0, doc.out);
  assert.match(doc.out, /paused \(FACTORY_PAUSED is "1"\)/, 'the post-merge doctor reads a paused factory and does not mind');
  assert.ok(w.dispatches.filter((d) => d.mode === 'status').length >= 3, 'doctor --status asked the control workflow');
  const refused = await run('upgrade', 'v404', '--plan').catch((e: unknown) => String(e));
  assert.match(String(refused), /not a commit, tag or branch/);
  assert.match((await run('--help')).out, /upgrade <sha\|tag> \[--plan\]\|set-dry-run/);
});

// ---- init: --plan, --json and --yes ------------------------------------------------------------------------------

// The clone's HEAD is what `init` pins, so the fake factory has to have it.
const HEAD = execFileSync('git', ['-C', fileURLToPath(new URL('..', import.meta.url)), 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const world = (repo = fakeRepo(), extra: Record<string, [number, number]> = {}) => fake(repo, factoryWith({ [HEAD]: [1, 1], ...extra }));
const FLAGS = ['--repo', 'o/app', '--factory', 'o/agent-factory'];
async function init(f: ReturnType<typeof world>, ...args: string[]) {
  const out: string[] = [];
  const code = await main(['init', ...args, ...FLAGS], () => f.host, (l) => out.push(l));
  return { code, out, text: out.join('\n') };
}
const FULL = ['--queue', 'alice', '--test', 'npm test', '--install', 'npm ci'];

test('init --plan --json prints one JSON document, and writes nothing', async () => {
  const f = world();
  const r = await init(f, '--plan', '--json', ...FULL);
  assert.equal(r.code, 0);
  assert.equal(r.out.length, 1, 'one value on stdout: no progress text');
  const doc = JSON.parse(r.text);
  assert.equal(doc.status, 'ready');
  assert.equal(doc.plan.repo, 'o/app');
  assert.ok(doc.plan.operations.length > 0);
  assert.equal(f.writes.length, 0);
  assert.doesNotMatch(r.text, /[0-9a-f]{64}/, 'no secret value');
  assert.equal(f.repo.branches.has('factory/install'), false);
});

test('init --plan --json still prints one document when the plan is blocked, with the exit code of what is missing', async () => {
  const f = world();
  const r = await init(f, '--plan', '--json', '--queue', 'alice');
  assert.equal(r.code, 2);
  assert.equal(r.out.length, 1);
  const doc = JSON.parse(r.text);
  assert.equal(doc.status, 'blocked');
  assert.match(doc.plan.blockers[0].message, /--test/);
  assert.equal(f.writes.length, 0);
  const noAccess = world(fakeRepo({ admin: false }));
  const denied = await init(noAccess, '--plan', '--json', ...FULL);
  assert.equal(denied.code, 1, 'a blocker no flag fixes is not a usage error');
  assert.equal(JSON.parse(denied.text).status, 'blocked');
});

test('init --plan --json reports an error as one JSON document too', async () => {
  const f = world(fakeRepo(), {});
  f.factory.commits.delete(HEAD);
  const r = await init(f, '--plan', '--json', ...FULL);
  assert.equal(r.code, 1);
  assert.equal(r.out.length, 1);
  assert.equal(JSON.parse(r.text).status, 'error');
  assert.equal((await init(world(), '--json', ...FULL)).code, 2, '--json is for --plan');
});

test('init --plan without --json describes the plan and writes nothing', async () => {
  const f = world();
  const r = await init(f, '--plan', ...FULL);
  assert.equal(r.code, 0);
  assert.match(r.text, /This will:/);
  assert.match(r.text, /open a pull request with/);
  assert.equal(f.writes.length, 0);
});

test('init without --yes shows the plan and applies nothing', async () => {
  const f = world();
  const r = await init(f, ...FULL);
  assert.equal(r.code, 2);
  assert.match(r.text, /--yes/);
  assert.equal(f.writes.length, 0);
});

test('init --yes applies the plan its flags specify, and an open install PR is an explicit incomplete result', async () => {
  const f = world();
  const r = await init(f, '--yes', ...FULL);
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /^done: opened install PR #100/m);
  assert.match(r.text, /^incomplete: install PR #100 is open/m);
  assert.doesNotMatch(r.text, /^complete:/m);
  assert.doesNotMatch(r.text, /go live:|--body 0/, 'nothing says how to go live before the installation is checked');
  assert.ok(f.writes.length > 0);
  assert.equal(f.repo.pulls.length, 1);
  // Again: nothing more is written, and it is still incomplete.
  const before = f.writes.length;
  const again = await init(f, '--yes', ...FULL);
  assert.equal(f.writes.length, before);
  assert.match(again.text, /^incomplete: install PR #100 is open/m);
});

test('init --yes with a flag missing exits 2 naming it, even where a default could be guessed', async () => {
  for (const [flags, flag] of [[['--test', 'npm test'], '--queue'], [['--queue', 'alice'], '--test']] as const) {
    const f = world();
    const r = await init(f, '--yes', ...flags);
    assert.equal(r.code, 2, r.text);
    assert.match(r.text, new RegExp(flag));
    assert.equal(f.writes.length, 0);
  }
  // Two package managers' lockfiles: --install is not guessed from the first.
  const two = world(fakeRepo());
  two.repo.branches.get('main')?.set('package-lock.json', '{}');
  two.repo.branches.get('main')?.set('yarn.lock', '');
  const r = await init(two, '--yes', '--queue', 'alice', '--test', 'npm test');
  assert.equal(r.code, 2);
  assert.match(r.text, /--install/);
  assert.equal(two.writes.length, 0);
  // Another blocker (no admin access) is not a usage error.
  assert.equal((await init(world(fakeRepo({ admin: false })), '--yes', ...FULL)).code, 1);
});

test('doctor errors suppress activation', async () => {
  // Everything is in place, but the Claude credential is missing: the final check has an error.
  const f = installed((r) => {
    r.secrets.delete('CLAUDE_CODE_OAUTH_TOKEN');
  });
  f.factory.commits.set(HEAD, f.factory.commits.get(PIN) ?? new Map());
  const out: string[] = [];
  const exitCode = await main(['init', '--yes', ...FULL, ...FLAGS], () => f.host, (l) => out.push(l));
  const output = out.join('\n');
  assert.equal(exitCode, 1, output);
  assert.match(output, /CLAUDE_CODE_OAUTH_TOKEN secret is missing/);
  assert.doesNotMatch(output, /go live:|--body 0/);
  assert.match(output, /^failed: /m);
  // The same repository with the credential set is complete. It has not been verified, so it says how to verify, not how to go live.
  const ok = installed();
  ok.factory.commits.set(HEAD, ok.factory.commits.get(PIN) ?? new Map());
  const done: string[] = [];
  assert.equal(await main(['init', '--yes', ...FULL, ...FLAGS], () => ok.host, (l) => done.push(l)), 0);
  assert.match(done.join('\n'), /^complete: /m);
  assert.match(done.join('\n'), /readiness: verification-required/);
  assert.equal((done.join('\n').match(/readiness: /g) ?? []).length, 1, 'the readiness is said once, after the installation is reported complete');
  assert.ok(done.findIndex((l) => /^complete: /.test(l)) < done.findIndex((l) => /readiness: /.test(l)));
  assert.match(done.join('\n'), /verify-setup --repo o\/app/);
  assert.doesNotMatch(done.join('\n'), /go live:|--body 0/, 'unverified setup is not offered activation');
});

test('init --yes replans automatically a bounded number of times, then stops', async () => {
  const f = world();
  // Every attempt takes the install lock, and someone else commits to the default branch just after.
  const call = f.host.gh.call;
  let moved = 0;
  f.host.gh.call = async (m, p, b) => {
    if (m === 'POST' && p.endsWith('/git/refs') && (b as { ref?: string }).ref === LOCK_REF) {
      f.repo.branches.get('main')?.set(`moved-${moved++}.txt`, 'x');
    }
    return call(m, p, b);
  };
  const r = await init(f, '--yes', ...FULL);
  assert.equal(r.code, 1, r.text);
  assert.match(r.text, /replanning/);
  assert.equal(r.out.filter((l) => l.startsWith('replanning')).length, 2, 'two replans, no more');
  assert.match(r.text, /changed after every plan/);
  assert.equal(f.repo.pulls.length, 0);
});

test('init --plan --json prints one JSON document even when the host cannot be made', async () => {
  const out: string[] = [];
  const code = await main(['init', '--plan', '--json', ...FLAGS], () => { throw new Error('gh is not logged in: run `gh auth login`'); }, (l) => out.push(l));
  assert.equal(code, 1);
  assert.equal(out.length, 1);
  assert.deepEqual(JSON.parse(out[0] ?? ''), { version: 1, status: 'error', error: 'gh is not logged in: run `gh auth login`' });
  await assert.rejects(main(['init', '--yes', ...FLAGS], () => { throw new Error('not logged in'); }, () => {}), /not logged in/, 'without --json the error is thrown as before');
});

test('init --plan --json prints one JSON error document, and exits nonzero, for a missing --repo or an unknown flag', async () => {
  for (const argv of [['init', '--plan', '--json', '--factory', 'o/agent-factory'], ['init', '--plan', '--json', '--repo', 'o/app', '--bogus'], ['--plan', '--json', '--repo', 'o/app', '--queue']]) {
    const out: string[] = [];
    const code = await main(argv, () => fake().host, (l) => out.push(l));
    assert.notEqual(code, 0, argv.join(' '));
    assert.equal(out.length, 1, `${argv.join(' ')}: ${out.join('|')}`);
    const doc = JSON.parse(out[0] ?? '');
    assert.equal(doc.status, 'error');
    assert.equal(doc.version, 1);
    assert.doesNotMatch(out[0] ?? '', /usage:/);
  }
  // Without --plan --json, the same mistakes keep their old behaviour.
  const out: string[] = [];
  assert.equal(await main(['init', '--plan', '--factory', 'o/agent-factory'], () => fake().host, (l) => out.push(l)), 2);
  assert.match(out.join('\n'), /usage:/);
});
