// The ink landing page's simulation and layout, checked without a browser: the words on the status line, where the
// ghosts stand, the routes things ride, and the crane's swing. How the page looks is checked with screenshots.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { armPose } from '../site/ink/components/crane.js';
import { TALKING } from '../site/ink/components/effects.js';
import { scannerArch } from '../site/ink/components/scanner.js';
import { boxHull } from '../site/ink/iso.js';
import { ASSEMBLY_PAD, BELTS, BIN, BUILDER_SPOT, beltAt, binSlot, CORNER_2, CORNER_CONTROLLER, CRANE_BASE, CRANE_HOVER_Z, CRANE_REST, CRANE_SHOULDER, FIX_LOOP, FURNACE, INSPECTOR_SPOT, LAST_BELT, PAD, PLANNER_SPOT, QA, ROUTER_SPOT, SCANNER, SWING_FRONT, TRAY, ZONES } from '../site/ink/layout.js';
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

type Pt = { x: number; y: number };
const toPt = (p: unknown): Pt => {
  const [x, y] = p as [number, number];
  return { x, y };
};
function distToSegment(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t));
}
const fixPath = FIX_LOOP.map(toPt);

test('beltAt finds the run under a point, or -1', () => {
  assert.equal(beltAt(3, 5), 0);
  assert.equal(beltAt(6, 8.4), 1);
  assert.equal(beltAt(10.5, 8.4), 2);
  assert.equal(beltAt(12.8, 12), 3);
  assert.equal(beltAt(6, 6), -1);
  assert.equal(beltAt(12.8, 8.4), -1); // the second corner box is not a belt
});

test('the builder and the inspector work beside their machines, clear of the belts and the fix path', () => {
  const b = BUILDER_SPOT.work;
  assert.ok(b.x >= ASSEMBLY_PAD.x1 && b.x <= ASSEMBLY_PAD.x2, 'builder level with the pad');
  assert.ok(b.y < ASSEMBLY_PAD.y1 && ASSEMBLY_PAD.y1 - b.y <= 0.5, 'builder at the far edge of the pad');
  const arch = scannerArch(SCANNER);
  const i = INSPECTOR_SPOT.work;
  assert.ok(i.x >= arch.x2 + 0.5, 'inspector to the side of the arch, not behind it');
  assert.ok(i.y >= arch.y1 - 0.5 && i.y <= arch.y2 + 0.5, 'inspector level with the arch');
  for (const s of [b, i, BUILDER_SPOT.home, INSPECTOR_SPOT.home]) {
    for (const [dx, dy] of [[0, 0], [0.4, 0], [-0.4, 0], [0, 0.4], [0, -0.4]] as const) {
      assert.equal(beltAt(s.x + dx, s.y + dy), -1, `a ghost at ${s.x}, ${s.y} stands on a belt`);
    }
    for (let k = 0; k + 1 < fixPath.length; k++) {
      assert.ok(distToSegment(s, fixPath[k]!, fixPath[k + 1]!) >= 0.6, `a ghost at ${s.x}, ${s.y} stands on the fix path`);
    }
  }
});

test('a PR sent back for changes rides the fix path drawn on the floor, then onto the pad', () => {
  sim.reset();
  sim.world.bugArmed = true;
  const ridden: Pt[] = [];
  for (let i = 0; i < 40_000 && sim.pipeline.state !== 'REBUILDING'; i++) {
    sim.update();
    // The tick that reaches the pad also switches to REBUILDING, so record that state too.
    if (sim.pipeline.state === 'REVERTING_TO_BUILDER' || sim.pipeline.state === 'REBUILDING') {
      ridden.push({ x: sim.pipeline.featurePos.gx, y: sim.pipeline.featurePos.gy });
    }
  }
  const polyline = [toPt([QA.x, QA.y]), ...fixPath, PAD];
  for (const r of ridden) {
    const d = Math.min(...polyline.slice(0, -1).map((a, k) => distToSegment(r, a, polyline[k + 1]!)));
    assert.ok(d < 1e-6, `left the fix path at ${r.x}, ${r.y}`);
  }
  for (const w of [...fixPath, PAD]) {
    assert.ok(ridden.some((r) => Math.hypot(r.x - w.x, r.y - w.y) < 1e-9), `never reached ${w.x}, ${w.y}`);
  }
});

test('a ready PR rides to the end of the last belt and drops into the tray, never off the floor', (t) => {
  t.mock.method(Math, 'random', () => 0.5);
  sim.reset();
  let furthest = 0;
  for (let i = 0; i < 40_000 && sim.world.merged === 0; i++) {
    sim.update();
    if (sim.pipeline.featureVisible) furthest = Math.max(furthest, sim.pipeline.featurePos.gy);
  }
  assert.equal(sim.world.merged, 1);
  const trayMiddle = (TRAY.y1 + TRAY.y2) / 2;
  assert.ok(furthest <= trayMiddle + 1e-9, `the PR went past the tray, to ${furthest}`);
  // The landing tick also hides the PR, so read where it landed after the loop.
  assert.ok(Math.abs(sim.pipeline.featurePos.gy - trayMiddle) < 1e-9, `landed at ${sim.pipeline.featurePos.gy}, not ${trayMiddle}`);
  const last = LAST_BELT;
  assert.ok(last.end > TRAY.y1 - 0.3 && last.end < trayMiddle, 'the last belt ends at the tray');
});

test('the issue stays a sheet while it is built, then folds into the PR box', (t) => {
  t.mock.method(Math, 'random', () => 0.5);
  sim.reset();
  const states = new Set<string>();
  for (let i = 0; i < 40_000 && sim.pipeline.state !== 'MOVE_TO_QA'; i++) {
    sim.update();
    const p = sim.pipeline;
    states.add(p.state);
    if (p.state === 'BUILDING') assert.ok(p.crateVisible && !p.featureVisible, 'a sheet, not a box, while building');
  }
  assert.ok(states.has('FOLDING'), 'never folded');
  assert.ok(sim.pipeline.featureVisible && !sim.pipeline.crateVisible, 'a box, not a sheet, after folding');
});

test('only the belt carrying the work is active, and only while it moves', (t) => {
  t.mock.method(Math, 'random', () => 0.5);
  sim.reset();
  const byState = new Map<string, Set<number>>();
  for (let i = 0; i < 40_000 && sim.world.merged === 0; i++) {
    sim.update();
    const s = sim.pipeline.state;
    if (!byState.has(s)) byState.set(s, new Set());
    byState.get(s)!.add(sim.activeBelt());
  }
  const only = (state: string, belts: number[]) => {
    const seen = byState.get(state) ?? new Set<number>();
    for (const b of belts) assert.ok(seen.has(b), `${state} never ran belt ${b}`);
    for (const b of seen) assert.ok(b === -1 || belts.includes(b), `${state} ran belt ${b}`);
  };
  only('BELT_TO_PLANNER', [0]);
  only('BELT_TO_IMPLEMENTER', [1]);
  only('MOVE_TO_QA', [2, 3]);
  only('SHIPPING_OUT', [3]);
  for (const still of ['PLANNING', 'BUILDING', 'FOLDING', 'INSPECTING', 'QA_PASS_HOLD', 'DROPPING']) {
    assert.deepEqual([...(byState.get(still) ?? [])], [-1], `${still} should run no belt`);
  }
});

test('the hand-over line shows only while work travels from one ghost to the next', (t) => {
  t.mock.method(Math, 'random', () => 0.5);
  sim.reset();
  sim.world.bugArmed = true;
  const moved = new Map<string, boolean>();
  const work = () => {
    const p = sim.pipeline;
    const at = p.featureVisible ? p.featurePos : p.cratePos;
    return `${at.gx.toFixed(3)},${at.gy.toFixed(3)}`;
  };
  for (let i = 0; i < 40_000 && sim.world.merged === 0; i++) {
    const before = work();
    sim.update();
    const s = sim.pipeline.state;
    moved.set(s, (moved.get(s) ?? false) || work() !== before);
  }
  assert.deepEqual(TALKING, {
    BELT_TO_PLANNER: ['dispatcher', 'planner'],
    BELT_TO_IMPLEMENTER: ['planner', 'builder'],
    MOVE_TO_QA: ['builder', 'inspector'],
    REVERTING_TO_BUILDER: ['inspector', 'builder']
  });
  for (const state of Object.keys(TALKING)) {
    assert.ok(moved.has(state), `the simulation never reaches ${state}`);
    assert.ok(moved.get(state), `the work doesn't move in ${state}`);
  }
  for (const still of ['DISPATCH_PICK', 'PLANNING', 'BUILDING', 'FOLDING', 'REBUILDING', 'INSPECTING', 'QA_FAIL_HOLD', 'QA_PASS_HOLD']) {
    assert.ok(moved.has(still), `the simulation never reaches ${still}`);
    assert.ok(!(still in TALKING), `${still} should show no hand-over line`);
  }
});

test('the crane arm never folds while it points straight at the viewer', () => {
  const S = CRANE_SHOULDER;
  const stops: Pt[] = [CRANE_REST, ...SWING_FRONT, binSlot(0)];
  let checked = 0;
  for (let i = 0; i + 1 < stops.length; i++) {
    const a = stops[i]!;
    const b = stops[i + 1]!;
    for (let k = 0; k <= 50; k++) {
      const t = k / 50;
      const wrist = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: CRANE_HOVER_Z };
      const deg = (Math.atan2(wrist.y - S.y, wrist.x - S.x) * 180) / Math.PI;
      if (Math.abs(deg - 45) >= 12) continue;
      checked++;
      const { bend } = armPose(wrist, S);
      assert.ok(bend < 0.5, `folded (bend ${bend.toFixed(2)}) at ${deg.toFixed(0)}°, wrist ${wrist.x.toFixed(2)}, ${wrist.y.toFixed(2)}`);
    }
  }
  assert.ok(checked > 0, 'the swing never points at the viewer');
});

function insidePoly(p: Pt, poly: Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!;
    const b = poly[j]!;
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

test('furnace smoke never drifts over the corner controller or the belt leaving it', () => {
  const c = CORNER_CONTROLLER;
  const b = BELTS[1]!;
  const hulls: Pt[][] = [boxHull(c.x1, c.y1, c.x2, c.y2, 0, 7), boxHull(b.start, b.center - 0.5, b.end, b.center + 0.5, 0, 7.2)];
  const random = Math.random;
  try {
    for (const r of [0, 0.5, 0.999]) {
      Math.random = () => r;
      sim.reset();
      for (let i = 0; i < 600; i++) {
        sim.update();
        for (const s of sim.smokePuffs) {
          for (const [dx, dy] of [[0, 0], [s.size, 0], [-s.size, 0], [0, s.size], [0, -s.size]] as const) {
            const p = { x: s.x + dx, y: s.y + dy };
            assert.ok(!hulls.some((h) => insidePoly(p, h)), `smoke at ${p.x.toFixed(0)}, ${p.y.toFixed(0)} (random ${r})`);
          }
        }
      }
    }
  } finally {
    Math.random = random;
  }
});

test('the router stands beside the first belt, clear of it and of the crane swing', () => {
  const swing: Pt[] = [CRANE_REST, ...SWING_FRONT, binSlot(0)];
  for (const s of [ROUTER_SPOT.home, ROUTER_SPOT.work]) {
    for (const [dx, dy] of [[0, 0], [0.4, 0], [-0.4, 0], [0, 0.4], [0, -0.4]] as const) {
      assert.equal(beltAt(s.x + dx, s.y + dy), -1, `the router at ${s.x}, ${s.y} stands on a belt`);
    }
    const d = Math.min(...swing.slice(0, -1).map((a, k) => distToSegment(s, a, swing[k + 1]!)));
    assert.ok(d >= 0.9, `the router at ${s.x}, ${s.y} stands under the crane's swing (${d.toFixed(2)} away)`);
  }
  sim.reset();
  assert.deepEqual([sim.agents.dispatcher.gx, sim.agents.dispatcher.gy], [ROUTER_SPOT.home.x, ROUTER_SPOT.home.y]);
});

test('from the pad the line is one straight belt to a second corner, then the last belt runs through the scanner to the tray', () => {
  assert.equal(BELTS.length, 4);
  assert.equal(LAST_BELT, BELTS[3]);
  const toCorner = BELTS[2]!;
  assert.ok(!toCorner.alongY && toCorner.center === PAD.y && toCorner.start === ASSEMBLY_PAD.x2, 'leaves the pad along x');
  assert.equal(toCorner.end, CORNER_2.x1, 'meets the second corner');
  assert.ok(LAST_BELT.alongY && LAST_BELT.center === (CORNER_2.x1 + CORNER_2.x2) / 2, 'turns toward the viewer at the corner');
  assert.equal(LAST_BELT.start, CORNER_2.y2, 'leaves the corner');
  assert.equal(QA.x, LAST_BELT.center);
  assert.ok(SCANNER.y1 - CORNER_2.y2 >= 1.5, 'the scanner stands clear of the turn');
  assert.ok(QA.y > SCANNER.y1 && QA.y < SCANNER.y2, 'a PR stops under the scan head');
});

test('a PR rides from the pad to the scanner on the belts and over the second corner', (t) => {
  t.mock.method(Math, 'random', () => 0.5);
  sim.reset();
  const inside = (r: { x1: number; y1: number; x2: number; y2: number }, x: number, y: number) =>
    x >= r.x1 && x <= r.x2 && y >= r.y1 && y <= r.y2;
  let rode = 0;
  let crossedCorner = false;
  for (let i = 0; i < 40_000 && sim.pipeline.state !== 'INSPECTING'; i++) {
    sim.update();
    if (sim.pipeline.state !== 'MOVE_TO_QA') continue;
    const { gx, gy } = sim.pipeline.featurePos;
    assert.ok(beltAt(gx, gy) >= 0 || inside(CORNER_2, gx, gy) || inside(ASSEMBLY_PAD, gx, gy), `off the line at ${gx}, ${gy}`);
    if (beltAt(gx, gy) < 0 && inside(CORNER_2, gx, gy)) crossedCorner = true;
    rode++;
  }
  assert.ok(rode > 0, 'never rode to the scanner');
  assert.ok(crossedCorner, 'never crossed the second corner');
  assert.deepEqual([sim.pipeline.featurePos.gx, sim.pipeline.featurePos.gy], [QA.x, QA.y]);
});

test('every machine and ghost is inside its own hover zone', () => {
  // As the page does: the first zone in the list that holds the point.
  const zoneAt = (x: number, y: number) => ZONES.find((z) => x >= z.gx1 && x <= z.gx2 && y >= z.gy1 && y <= z.gy2)?.id ?? null;
  const mid = (r: { x1: number; y1: number; x2: number; y2: number }): [number, number] => [(r.x1 + r.x2) / 2, (r.y1 + r.y2) / 2];
  const expected: [string, [number, number]][] = [
    ['intake', mid(BIN)],
    ['intake', mid(CRANE_BASE)],
    ['intake', [ROUTER_SPOT.home.x, ROUTER_SPOT.home.y]],
    ['planner', [PLANNER_SPOT.home.x, PLANNER_SPOT.home.y]],
    ['furnace', mid(FURNACE)],
    ['builder', [PAD.x, PAD.y]],
    ['builder', [BUILDER_SPOT.work.x, BUILDER_SPOT.work.y]],
    ['qa', mid(CORNER_2)],
    ['qa', [QA.x, QA.y]],
    ['qa', [INSPECTOR_SPOT.work.x, INSPECTOR_SPOT.work.y]],
    ['shipping', mid(TRAY)]
  ];
  for (const [id, [x, y]] of expected) assert.equal(zoneAt(x, y), id, `${x}, ${y} should be in ${id}`);
});
