# Ink factory page: stage 2 re-layout — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Straighten the line from the pad to the tray, move the router out from in front of the crane, and remove
the two pipes that go nowhere, as specified in `docs/superpowers/specs/2026-11-30-ink-factory-relayout-design.md`.

**Architecture:** Positions live in `site/ink/layout.js`; `sim.js` moves things along them, `scene.js` draws the
line from a `LINE` list of seeded parts (also used for the cached per-belt overlays), and `components/*.js` draw one
machine each. Logic that can be checked without a browser gets `node:test` tests in `tests/ink.test.ts`; the look is
checked with headless screenshots from scripts in `.context/review/` (not committed).

**Tech stack:** Canvas 2D, ES modules, Vite dev server, `node --test` with TypeScript type stripping, Biome lint,
Playwright (only in `.context/review/`).

---

## Conventions for every task

- Run commands from the repo root: `/Users/adamwardecki/conductor/workspaces/agent-factory/havana`.
- After every code change: `npm test && npm run typecheck && npm run lint`. All three must pass before a commit.
- Commit messages follow the repo's style: one plain sentence saying what changed, then a blank line and the
  `Co-Authored-By` line for the model that made the change.
- A dev server for this worktree runs on port 5174: `export INK_URL=http://localhost:5174/ink.html`. If it isn't
  up, start it with `npx vite site --port 5174 --strictPort` in the background.
- `.context/review/check.mjs <outDir> [w] [h] [--bug] [--hover=x,y]` screenshots once per status and prints the
  statuses and the header's left edges. For close-ups, import the page's own simulation module in
  `page.evaluate`: `const u = performance.getEntriesByType('resource').map(e => e.name).find(n => n.includes('/ink/sim.js')); const s = await import(u);`
  (without the `?t=` query you get a separate, idle copy). `.context/review/rv9z.mjs` has a reusable
  `moment(name, [gx, gy, gz], zoom, steps)` helper. Look at every screenshot a step names before committing.
- Tests that run the simulation past a review mock randomness: `t.mock.method(Math, 'random', () => 0.5)`.

## File map

| File | Change |
| --- | --- |
| `site/ink/layout.js` | `ROUTER_SPOT`; the new `BELTS`, `CORNER_2`, `LAST_BELT`, `SCANNER`, `QA`, `INSPECTOR_SPOT`, `FIX_LOOP`; zone bounds |
| `site/ink/sim.js` | The router reads `ROUTER_SPOT`; the ride to the scanner follows the new belts; the last belt by name |
| `site/ink/scene.js` | Two pipes removed; `LINE` gets `CORNER_2` and loses the old belt pieces; `LAST_BELT` from `layout.js` |
| `site/ink/study.js` | The scanner study uses `LAST_BELT` and `QA` |
| `tests/ink.test.ts` | Router spot, line shape, ride to the scanner, belts, zones |

---

### Task 1: The router stands beside the first belt

**Files:**
- Modify: `site/ink/layout.js` (next to `PLANNER_SPOT`)
- Modify: `site/ink/sim.js` (`initialAgents`, `DISPATCH_PICK`)
- Test: `tests/ink.test.ts`

- [ ] **Step 1: Write the failing test**

In `tests/ink.test.ts`, add `ROUTER_SPOT` to the `layout.js` import (keep the import list sorted the way Biome
wants; run `npx biome check --write tests/ink.test.ts` if lint complains about the order), and append:

```ts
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
```

- [ ] **Step 2: Run it to see it fail**

Run: `npm test 2>&1 | grep -E "^# (pass|fail)|not ok|SyntaxError" | head`
Expected: FAIL — `ROUTER_SPOT` is not exported by `layout.js`.

- [ ] **Step 3: Add the spot**

In `site/ink/layout.js`, just above `export const PLANNER_SPOT`, add:

```js
// The router waits beside the first belt, out from in front of the crane so the crane and bin are seen when an
// issue is lifted. It steps a little toward the belt while the crane works.
export const ROUTER_SPOT = { home: { x: 4.0, y: 5.6 }, work: { x: 4.2, y: 5.2 } };
```

In `site/ink/sim.js`, add `ROUTER_SPOT` to the `layout.js` import, then replace

```js
  dispatcher: { gx: 4.3, gy: 3.8, homeGx: 4.3, homeGy: 3.8, facing: 1 },
```

with

```js
  dispatcher: { gx: ROUTER_SPOT.home.x, gy: ROUTER_SPOT.home.y, homeGx: ROUTER_SPOT.home.x, homeGy: ROUTER_SPOT.home.y, facing: 1 },
```

and in `case 'DISPATCH_PICK'` replace `moveAgentIso(disp, 4.1, 3.5, 0.038);` with
`moveAgentIso(disp, ROUTER_SPOT.work.x, ROUTER_SPOT.work.y, 0.038);`.

- [ ] **Step 4: Run the gate**

Run: `npm test && npm run typecheck && npm run lint`
Expected: all pass.

- [ ] **Step 5: Look at it**

Run: `cd .context/review && node check.mjs s2t1 1440 900`, then open `s2t1/01--104-QUEUED.png` and
`s2t1/02--104-ROUTER-PLANNER.png`.
Expected: the router stands on open floor to the right of the first belt, below the crane; the crane, its gripper
and the bin are not covered by any ghost; the router still holds its tag and the dashed hand-over line runs from it
to the planner in frame 02. Also take a zoomed crop (Playwright `clip`, deviceScaleFactor 2) of the crane at five
moments through one swing (`crane.stage` `TO_BIN`, `GRAB_HOVER`, `GRAB_LIFT`, `TO_BELT`, `DROP_LOWER`) and check
the router never covers the gripper or the sheet. If it does, move `ROUTER_SPOT` by up to one tile further from the
crane (for example `home: { x: 4.0, y: 6.1 }`, `work: { x: 4.2, y: 5.7 }`), rerun the gate and look again.

- [ ] **Step 6: Commit**

```bash
git add site/ink/layout.js site/ink/sim.js tests/ink.test.ts
git commit -m "Move the router out from in front of the crane, to the floor beside the first belt"
```

---

### Task 2: Remove the two pipes that go nowhere

**Files:**
- Modify: `site/ink/scene.js` (`wallFittings`, the `room.js` import)

- [ ] **Step 1: Remove them**

In `site/ink/scene.js`, in `wallFittings()`, delete both `pipe(...)` calls: the riser
(`[0.32, 0.32, 3]` to `[0.32, 0.32, WALL_H - 2]`) and the run along the left wall (`[0.3, 6.45, 13]` to
`[0.3, 10.35, 13]`). Leave the strip lights and the planning board. Then remove `pipe` from the `room.js` import if
nothing else in the file uses it (`grep -n "pipe(" site/ink/scene.js` prints nothing).

- [ ] **Step 2: Run the gate**

Run: `npm test && npm run typecheck && npm run lint`
Expected: all pass.

- [ ] **Step 3: Look at it**

Run: `cd .context/review && node check.mjs s2t2 1440 900` and open `s2t2/01--104-QUEUED.png`.
Expected: no vertical pipe in the back corner and no pipe along the left wall under the planning board; the
terminal's pipe along the right wall is still there.

- [ ] **Step 4: Commit**

```bash
git add site/ink/scene.js
git commit -m "Remove the two pipes that connect to nothing"
```

---

### Task 3: One straight belt and a square turn from the pad to the tray

**Files:**
- Modify: `site/ink/layout.js` (`BELTS`, new `CORNER_2` and `LAST_BELT`, `SCANNER`, `QA`, `INSPECTOR_SPOT`, `FIX_LOOP`)
- Modify: `site/ink/sim.js` (`MOVE_TO_QA`, `SHIPPING_OUT`)
- Modify: `site/ink/scene.js` (`LINE`, `LAST_BELT`, imports)
- Modify: `site/ink/study.js` (scanner study)
- Modify: `site/ink/components/belt.js` (`fixLoop`'s arrowhead)
- Test: `tests/ink.test.ts`

- [ ] **Step 1: Write the failing tests**

In `tests/ink.test.ts`, add `CORNER_2` and `LAST_BELT` to the `layout.js` import. Replace the whole
`beltAt finds the run under a point, or -1` test with:

```ts
test('beltAt finds the run under a point, or -1', () => {
  assert.equal(beltAt(3, 5), 0);
  assert.equal(beltAt(6, 8.4), 1);
  assert.equal(beltAt(10.5, 8.4), 2);
  assert.equal(beltAt(12.8, 12), 3);
  assert.equal(beltAt(6, 6), -1);
  assert.equal(beltAt(12.8, 8.4), -1); // the second corner box is not a belt
});
```

In `a ready PR rides to the end of the last belt and drops into the tray, never off the floor`, replace
`const last = BELTS[5]!;` with `const last = LAST_BELT;`.

In `only the belt carrying the work is active, and only while it moves`, replace

```ts
  only('MOVE_TO_QA', [2, 3, 4, 5]);
  only('SHIPPING_OUT', [5]);
```

with

```ts
  only('MOVE_TO_QA', [2, 3]);
  only('SHIPPING_OUT', [3]);
```

Append:

```ts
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
  for (let i = 0; i < 40_000 && sim.pipeline.state !== 'INSPECTING'; i++) {
    sim.update();
    if (sim.pipeline.state !== 'MOVE_TO_QA') continue;
    const { gx, gy } = sim.pipeline.featurePos;
    assert.ok(beltAt(gx, gy) >= 0 || inside(CORNER_2, gx, gy) || inside(ASSEMBLY_PAD, gx, gy), `off the line at ${gx}, ${gy}`);
    rode++;
  }
  assert.ok(rode > 0, 'never rode to the scanner');
  assert.deepEqual([sim.pipeline.featurePos.gx, sim.pipeline.featurePos.gy], [QA.x, QA.y]);
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `npm test 2>&1 | grep -E "^# (pass|fail)|not ok|SyntaxError" | head`
Expected: FAIL — `CORNER_2` and `LAST_BELT` are not exported by `layout.js`.

- [ ] **Step 3: Change the layout**

In `site/ink/layout.js`, replace the four runs after the first two in `BELTS`:

```js
  { alongY: false, start: 9.2, end: 10.7, center: 8.4, dir: 1, chevrons: 1 },
  { alongY: true, start: 7.9, end: 8.9, center: 11.2, dir: -1, chevrons: 0 },
  { alongY: false, start: 10.7, end: 12.3, center: 7.4, dir: 1, chevrons: 0 },
  { alongY: true, start: 6.9, end: 13.9, center: 12.8, dir: 1, chevrons: 3 }
```

with

```js
  { alongY: false, start: 9.2, end: 12.3, center: 8.4, dir: 1, chevrons: 2 },
  { alongY: true, start: 8.9, end: 13.9, center: 12.8, dir: 1, chevrons: 3 }
```

After the closing `];` of `BELTS`, add:

```js
// The run that carries a PR through the scanner to the tray.
export const LAST_BELT = BELTS[BELTS.length - 1];
```

After `export const CORNER_CONTROLLER = ...`, add:

```js
// The second corner, where the belt from the pad turns toward the viewer.
export const CORNER_2 = { x1: 12.3, y1: 7.9, x2: 13.3, y2: 8.9 };
```

Replace the fix route (keep the comment above it, reworded):

```js
// The route back to the pad when review requests changes. The PR backs out of the arch along the last belt, then
// crosses open floor to the pad's near-right corner, clear of the builder, who works at the pad's far-left corner.
export const FIX_LOOP = [
  [12.8, 9.9],
  [9.0, 9.9],
  [9.0, 9.1]
];
```

In `site/ink/components/belt.js`, the fix path's arrowhead always points toward +y, which was the direction of the
old route's last leg. The new last leg runs toward −y, so point the arrow along the last leg. In `fixLoop`, replace

```js
  const [ex, ey] = points[points.length - 1];
  const e = iso(ex, ey + 0.1, z);
  const back = iso(ex - 0.25, ey - 0.15, z);
  const back2 = iso(ex + 0.25, ey - 0.15, z);
```

with

```js
  // The arrowhead points along the last leg.
  const [ax, ay] = points[points.length - 2];
  const [ex, ey] = points[points.length - 1];
  const len = Math.hypot(ex - ax, ey - ay);
  const ux = (ex - ax) / len;
  const uy = (ey - ay) / len;
  const e = iso(ex + ux * 0.1, ey + uy * 0.1, z);
  const back = iso(ex - ux * 0.15 - uy * 0.25, ey - uy * 0.15 + ux * 0.25, z);
  const back2 = iso(ex - ux * 0.15 + uy * 0.25, ey - uy * 0.15 - ux * 0.25, z);
```

(For a last leg toward +y this gives exactly the old three points.)

Replace the scanner and its stop (and reword the comment above them):

```js
// The scanner arch stands on the last belt, clear of the corner where the line turns toward the viewer; a PR stops
// at QA, under its scan head.
export const SCANNER = { x: 12.8, y1: 10.6, y2: 11.29 };
export const QA = { x: 12.8, y: 10.95 };
```

Replace `INSPECTOR_SPOT` with:

```js
export const INSPECTOR_SPOT = { home: { x: 14.7, y: 10.2 }, work: { x: 14.55, y: 10.75 } };
```

- [ ] **Step 4: Change the ride to the scanner and the last belt**

In `site/ink/sim.js`, add `LAST_BELT` to the `layout.js` import. In `case 'MOVE_TO_QA'`, replace the comment and the
first four branches:

```js
      // Ride the belts from the pad -> (11.2, 8.4) -> (11.2, 7.4) -> (12.8, 7.4) -> under the scanner
      if (p.featurePos.gx < 11.2) {
        p.featurePos.gx = Math.min(11.2, p.featurePos.gx + BELT_SPEED);
      } else if (p.featurePos.gx < 12 && p.featurePos.gy > 7.4) {
        p.featurePos.gy = Math.max(7.4, p.featurePos.gy - BELT_SPEED);
      } else if (p.featurePos.gx < QA.x) {
        p.featurePos.gx = Math.min(QA.x, p.featurePos.gx + BELT_SPEED);
      } else if (p.featurePos.gy < QA.y) {
        p.featurePos.gy = Math.min(QA.y, p.featurePos.gy + BELT_SPEED);
      } else {
```

with

```js
      // Ride the belt from the pad to the second corner, then the last belt down to the scanner.
      if (p.featurePos.gx < LAST_BELT.center) {
        p.featurePos.gx = Math.min(LAST_BELT.center, p.featurePos.gx + BELT_SPEED);
      } else if (p.featurePos.gy < QA.y) {
        p.featurePos.gy = Math.min(QA.y, p.featurePos.gy + BELT_SPEED);
      } else {
```

(the `else` body that sets `INSPECTING` stays as it is). In `case 'SHIPPING_OUT'`, replace
`const end = BELTS[5].end - 0.1;` with `const end = LAST_BELT.end - 0.1;`. If `BELTS` is then unused in `sim.js`,
remove it from the import (lint will say).

- [ ] **Step 5: Draw the new line**

In `site/ink/scene.js`:
- add `CORNER_2` and `LAST_BELT` to the `layout.js` import;
- delete `const LAST_BELT = BELTS[5];`;
- in `LINE`, replace

```js
  ...beltParts(2),
  ...beltParts(3),
  ...beltParts(4),
```

with

```js
  ...beltParts(2),
  part(70070, () => cornerController(CORNER_2), around(CORNER_2, 8)),
```

and replace `...beltParts(5),` with `...beltParts(3),`.

The per-belt overlays (`BELTS.forEach(...)` building `belt-<i>`) and `drawLive`'s `liveBelt` read `BELTS`, so they
follow on their own.

- [ ] **Step 6: Point the scanner study at the new scanner**

In `site/ink/study.js`, add `LAST_BELT` to the `layout.js` import. In the `scanner` element:
- change `focus: () => [12.9, 8.3, 14],` to `focus: () => [QA.x, QA.y, 14],`;
- delete the line `beltRun(BELTS[4]);`;
- change `beltRun({ ...BELTS[5], end: 10.2 });` to `beltRun({ ...LAST_BELT, start: QA.y - 2.2, end: QA.y + 1.9 });`.

- [ ] **Step 7: Run the gate**

Run: `npm test && npm run typecheck && npm run lint`
Expected: all pass, including the existing fix-route and ghost-spot tests against the new `FIX_LOOP`,
`INSPECTOR_SPOT` and `SCANNER`.

- [ ] **Step 8: Look at it**

Run: `cd .context/review && node check.mjs s2t3 1440 900 --bug`.
Expected: statuses `#104 QUEUED | #104 ROUTER → PLANNER | #104 PLANNING | #104 PLANNER → BUILDER | #104 BUILDING |
#104 BUILDER → CI + REVIEW | #104 CI + REVIEW | #104 CHANGES REQUESTED | #104 FIXING | #104 BUILDER → CI + REVIEW |
#104 CI + REVIEW | #104 READY | #105 QUEUED`, one header left edge, no `PAGE ERROR`. In the frames:
- one straight belt from the pad to a second corner box, then one belt toward the viewer through the scanner to the
  tray; no short pieces between the pad and the scanner;
- the PR box rides that belt (frame `06`), sits under the scan head while reviewed (`07`), and drops into the tray
  after `READY`;
- in `CHANGES REQUESTED` the orange fix path backs up the last belt from the arch, crosses the floor and reaches the
  pad's near-right corner, with its arrowhead pointing at the pad; the inspector stands to the right of the arch.

Also open `http://localhost:5174/rack.html?element=scanner` in Playwright and screenshot it: the arch stands over a
belt with the PR under the scan head.

- [ ] **Step 9: Commit**

```bash
git add site/ink tests/ink.test.ts
git commit -m "Run one straight belt from the pad to a second corner, and stand the scanner on the last belt"
```

---

### Task 4: Hover zones follow the new layout

**Files:**
- Modify: `site/ink/layout.js` (`ZONES` bounds only)
- Test: `tests/ink.test.ts`

- [ ] **Step 1: Write the failing test**

In `tests/ink.test.ts`, add `BIN`, `CRANE_BASE`, `FURNACE` and `PLANNER_SPOT` to the `layout.js` import if they
aren't there, and append:

```ts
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
```

- [ ] **Step 2: Run it to see it fail**

Run: `npm test 2>&1 | grep -E "^# (pass|fail)|not ok" | head`
Expected: FAIL with `4, 5.6 should be in intake`: the router's new spot is in no zone with today's bounds.

- [ ] **Step 3: Set the bounds**

In `site/ink/layout.js`, change only the `gx1`, `gy1`, `gx2`, `gy2` of each zone (titles, badges and text stay):

| id | gx1 | gy1 | gx2 | gy2 |
| --- | --- | --- | --- | --- |
| `intake` | 1 | 1 | 10 | 6.2 |
| `planner` | 1 | 6.2 | 5 | 11 |
| `furnace` | 6 | 11 | 10 | 15 |
| `builder` | 6 | 6.2 | 12 | 11 |
| `qa` | 11 | 7 | 15 | 12.5 |
| `shipping` | 11 | 12.5 | 15 | 16 |

- [ ] **Step 4: Run the gate**

Run: `npm test && npm run typecheck && npm run lint`
Expected: all pass.

- [ ] **Step 5: Look at it**

From `.context/review`, hover each machine and screenshot (`node check.mjs s2t4 1440 900 --hover=x,y`, with x,y the
on-screen position of each). To find the positions, open the page in Playwright and use `iso` from the page's own
`/ink/iso.js` module and the canvas's bounding box, or read them off `s2t3/01--104-QUEUED.png` (the screenshot is at
deviceScaleFactor 2, so halve its pixel positions).
Expected: the bin and the router show Router, the pad and the builder show Builder, the second corner and the
scanner show CI + Review (with the click hint on the scanner), the tray shows Ready, the furnace shows The agent
job, and the highlight outline sits around the machine hovered.

- [ ] **Step 6: Commit**

```bash
git add site/ink/layout.js tests/ink.test.ts
git commit -m "Move the hover zones with the scanner, the tray and the router"
```

---

### Task 5: Check what is drawn over what at the arch and the crane

**Files:**
- Modify (only if a check fails): `site/ink/scene.js` (`drawLive`, the arch overlay condition)

- [ ] **Step 1: The PR at the arch**

Write `.context/review/s2t5.mjs` (copy the `moment` helper from `rv9z.mjs`) and take zoomed crops (zoom 3,
deviceScaleFactor 2) centred on `[QA.x, QA.y, 6]` at these moments:
- `MOVE_TO_QA` with the PR at `gy` 9.2, 9.8, 10.2 (behind the arch) and 10.6 (entering);
- `INSPECTING` (under the scan head);
- `SHIPPING_OUT` with the PR at `gy` 11.6 and 12.4 (leaving, in front of the arch);
- `REVERTING_TO_BUILDER` with the PR at `gy` 10.4 and 10.0 (backing out).

Expected: while the PR is behind or under the arch, the arch's near leg, beam and housing are drawn over it; once
it has left the arch toward the viewer, the PR is drawn over the arch. The PR is never drawn over the arch's
left leg while it is behind it.

If a frame behind the arch shows the PR drawn over the arch, widen the overlay's reach in `site/ink/scene.js`
`drawLive`: in
`if (f && !(f.gx + 0.42 < SCAN.x1 || f.gx - 0.42 > SCAN.x2 || f.gy - 0.42 >= SCAN.y2 || f.gy + 0.42 < SCAN.y1 - 1))`
change `SCAN.y1 - 1` to `SCAN.y1 - 2.5`, run the gate and re-shoot.

- [ ] **Step 2: The crane and the router**

Take zoomed crops (zoom 2.5) centred on `[6, 3.5, 20]` every 8 frames through one full crane cycle (from
`crane.stage === 'TO_BIN'` back to `TO_BIN`).
Expected: no ghost is drawn over the gripper, the arm or the carried sheet in any frame.

If the router covers the gripper, move `ROUTER_SPOT` as described in Task 1 Step 5, run the gate and re-shoot.

- [ ] **Step 3: Commit (only if something changed)**

Use one plain sentence naming what was drawn wrongly and what now draws it right, for example:

```bash
git add site/ink
git commit -m "Put the scanner arch back over a PR waiting further up the last belt"
```

If nothing changed, record what the crops showed in the task report instead.

---

### Task 6: The final check

**Files:** none (unless a check fails)

- [ ] **Step 1: Run everything**

Run: `npm test && npm run typecheck && npm run lint`
Expected: all pass.

- [ ] **Step 2: Every desktop size**

From `.context/review`:

```bash
for wh in 1024x768 1366x680 1440x900 1920x1080; do w=${wh%x*}; h=${wh#*x}; node check.mjs s2final-$w $w $h --bug; done
```

Expected for every size: the statuses listed in Task 3 Step 8, one header left edge, and in the frames:
- the legend, install bar and tooltip never cover the floor;
- the line reads as bin → crane → first belt → corner → pad → one belt → second corner → scanner → tray;
- no ghost stands over a machine it isn't using;
- the sheet frame and crop marks sit inside the canvas, clear of the drawing.

- [ ] **Step 3: The controls**

Hover and click the bin (an issue is queued) and the scanner (the armed light shows on the scanner at its new
place, and the next review requests changes).

- [ ] **Step 4: Commit any fix**

If a check failed and was fixed, commit with a one-sentence message saying what changed. Otherwise there is
nothing to commit.
