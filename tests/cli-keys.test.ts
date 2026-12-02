import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pause, resume, rotateKey } from '../cli/keys.ts';
import { isPaused } from '../router/config.ts';
import { installed } from './cli-fixtures.ts';
import { controlWorld } from './control-world.ts';

test('rotate-key refuses while issues are in flight, unless --now', async () => {
  const f = installed((r) => r.issues.push({ number: 7, labels: ['agent:building'] }));
  await assert.rejects(rotateKey(f.host, false), /issues in flight: #7.*rotate-key --now/s);
  assert.deepEqual(f.writes, []);
  assert.match(await rotateKey(f.host, true), /blocks #7 with key-rotated/);
  assert.match(f.secretValues.get('FACTORY_SIGNING_KEY') ?? '', /^[0-9a-f]{64}$/);
  const idle = installed();
  assert.equal(await rotateKey(idle.host, false), 'replaced FACTORY_SIGNING_KEY');
});

test('pause and resume are the control commands: a resume that is not confirmed leaves the variable set', async () => {
  // The sequence and its checks are tested in cli-control.test.ts; this pins the contract of the old unit test.
  const w = controlWorld({ plan: (d) => (d.mode === 'resume' ? { conclusion: 'failure' } : {}) });
  const p = await pause(w.host, {}, w.env);
  assert.ok(isPaused(w.f.repo.variables.get('FACTORY_PAUSED')));
  assert.equal(p.code, 0);
  // It no longer claims the router does nothing: running jobs stop at their next guard, and a /stop still works.
  assert.doesNotMatch(p.lines.join('\n'), /router does nothing|no further write/);
  const r = await resume(w.host, w.env);
  assert.equal(r.code, 1);
  assert.ok(isPaused(w.f.repo.variables.get('FACTORY_PAUSED')), 'a failed resume leaves the pause in force');
  assert.match(r.lines.join('\n'), /pause is still in force/);
});
