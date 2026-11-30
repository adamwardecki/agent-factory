import assert from 'node:assert/strict';
import { test } from 'node:test';
import { factoryBanner } from '../cli/wizard-ui.ts';

test('wide color terminal renders factory and colored issue-to-PR conveyor', () => {
  const result = factoryBanner({ columns: 80, color: true, unicode: true });
  assert.ok(result.includes('\x1b['));
  assert.match(result, /issue/);
  assert.match(result, /PR/);
  assert.match(result, /backlog/);
});

test('plain narrow terminal uses compact ASCII without escapes or overflowing lines', () => {
  const result = factoryBanner({ columns: 40, color: false, unicode: false });
  assert.ok(!result.includes('\x1b['));
  assert.match(result, /AGENT FACTORY/);
  assert.ok(result.split('\n').every((line) => line.length <= 40));
  assert.ok([...result].every((c) => c.charCodeAt(0) < 128));
});
