import assert from 'node:assert/strict';
import { test } from 'node:test';
import { main } from '../cli/factory.ts';
import { installed } from './cli-fixtures.ts';
import { controlWorld } from './control-world.ts';
import { fake } from './fake-github.ts';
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
  assert.match((await run('--help')).out, /pause \[--cancel-active\]\|resume\|status/);
});
