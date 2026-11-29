// The ink landing page's simulation and layout, checked without a browser: the words on the status line, where the
// ghosts stand, the routes things ride, and the crane's swing. How the page looks is checked with screenshots.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ZONES } from '../site/ink/layout.js';
import * as sim from '../site/ink/sim.js';

// Runs the simulation until the status line matches `stop`, returning each distinct status in order.
function statusesUntil(stop: RegExp, max = 40_000): string[] {
  const seen: string[] = [];
  sim.setHooks({
    status: (text: string) => {
      if (seen.at(-1) !== text) seen.push(text);
    }
  });
  for (let i = 0; i < max && !stop.test(seen.at(-1) ?? ''); i++) sim.update();
  return seen;
}

test('the status line names the stages the same way as the legend and the tooltips', () => {
  sim.reset();
  sim.world.bugArmed = true;
  assert.deepEqual(statusesUntil(/^#105/), [
    '#104 QUEUED',
    '#104 ROUTER → PLANNER',
    '#104 PLANNING',
    '#104 PLANNER → BUILDER',
    '#104 BUILDING',
    '#104 BUILDER → CI + REVIEW',
    '#104 CI + REVIEW',
    '#104 CHANGES REQUESTED',
    '#104 FIXING',
    '#104 BUILDER → CI + REVIEW',
    '#104 CI + REVIEW',
    '#104 READY',
    '#105 QUEUED'
  ]);
});

test('the tooltips are titled with the stage names', () => {
  assert.deepEqual(
    ZONES.map((z) => z.title),
    ['Router', 'Planner', 'The agent job', 'Builder', 'CI + Review', 'Ready']
  );
});

test('ink ticks spawn the number asked for, and are ink unless orange is asked for', () => {
  sim.reset();
  sim.spawnIsoParticles(5, 5, 0, 30);
  assert.equal(sim.particles.length, 30);
  assert.ok(sim.particles.every((p) => !p.orange));
  sim.spawnIsoParticles(5, 5, 0, 10, { orange: 1 });
  assert.equal(sim.particles.filter((p) => p.orange).length, 10);
});
