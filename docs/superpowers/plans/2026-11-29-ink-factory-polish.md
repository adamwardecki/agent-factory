# Ink factory page: stage 1 polish — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the hand-inked landing page (`site/ink.html`) read clearly to a visitor, as specified in
`docs/superpowers/specs/2026-11-29-ink-factory-polish-design.md`, without moving the machines.

**Architecture:** The page is plain ES modules in `site/ink/` with no build step. `sim.js` moves state,
`layout.js` places things, `scene.js` draws the static layers once and the live layer every frame, and
`components/*.js` each draw one machine through `pencil.js`. Logic that can be checked without a browser (status
words, routes, positions, the crane's pose, which belt is active) gets `node:test` tests in `tests/ink.test.ts`.
Everything visual is checked with headless-browser screenshots from a script kept in `.context/review/`, which is
not committed.

**Tech stack:** Canvas 2D, ES modules, Vite dev server (`npm run site`), `node --test` with TypeScript type
stripping, Biome lint, Playwright (only in `.context/review/`, for screenshots).

---

## Conventions for every task

- Run commands from the repo root: `/Users/adamwardecki/conductor/workspaces/agent-factory/havana`.
- After every code change: `npm test && npm run typecheck && npm run lint`. All three must pass before a commit.
- Commit messages follow the repo's style: one plain sentence saying what changed, then a blank line and
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Visual checks use `.context/review/check.mjs` (Task 1). Keep a dev server running with `npm run site` and set
  `INK_URL` to the printed URL plus `/ink.html`, for example `export INK_URL=http://localhost:5173/ink.html`.
  Look at every screenshot the step names before committing. Screenshots go under `.context/review/<task>/`.
- The page's simulation speed: one `sim.update()` is one frame at 60 fps.

## File map

| File | Change |
| --- | --- |
| `tsconfig.json` | `allowJs` so tests can import the page's JS modules |
| `tests/ink.test.ts` | New. Simulation and layout tests |
| `site/ink.html` | Header, hidden control buttons, legend icons, pinned tooltip, no debug button |
| `site/ink/main.js` | Hooks, canvas sizing, sheet frame, live floor, in-scene controls |
| `site/ink/sim.js` | Status words, `reset()`, fix route, folding, tray drop, active belt, particles, smoke |
| `site/ink/layout.js` | Work spots, fix path, `beltAt`, tray, crane swing path, zone titles |
| `site/ink/scene.js` | Gate removed, tray, live belt, live fix path, armed light |
| `site/ink/components/ghost.js` | 75% scale, props |
| `site/ink/components/items.js` | Issue sheet, blueprint, folding; `cartridge` removed |
| `site/ink/components/tray.js` | New. Replaces `dock.js` |
| `site/ink/components/belt.js` | `beltSurface`, `beltClip`; ink idle chevrons and pad |
| `site/ink/components/crane.js` | `armPose`; holds a sheet |
| `site/ink/components/bin.js`, `furnace.js`, `terminal.js`, `room.js`, `scanner.js`, `effects.js` | Orange removed from static parts; sheet frame; armed light; hand-over states |
| `site/ink/study.js`, `site/rack.html` | Hazard gate entry removed |

---

### Task 1: Baseline commit, test setup and screenshot script

**Files:**
- Commit: `site/ink.html`, `site/ink/`, `site/rack.html`, `README.md` (currently untracked or modified)
- Modify: `tsconfig.json`
- Create: `.context/review/check.mjs` (not committed)

- [ ] **Step 1: Confirm with the user, then commit the current ink page as the baseline**

The ink page is untracked today. Ask the user before committing it. Once they agree:

```bash
git add site/ink.html site/ink site/rack.html README.md
git commit -m "Add the hand-inked version of the landing page

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

- [ ] **Step 2: Check the gate passes before any change**

Run: `npm test && npm run typecheck && npm run lint`
Expected: all pass. (`.superpowers/` is in `.gitignore`, so Biome skips the brainstorming files.)

- [ ] **Step 3: Let tests import the page's JS modules**

In `tsconfig.json`, add `"allowJs": true` to `compilerOptions` (after `"skipLibCheck": true`). `checkJs` stays off,
so the page's JS is not type-checked; imports from it get inferred types.

- [ ] **Step 4: Check the type check still passes**

Run: `npm run typecheck`
Expected: exit 0, no output.

- [ ] **Step 5: Write the screenshot script**

Create `.context/review/check.mjs` (Playwright is already installed in `.context/review/node_modules`):

```js
// Screenshots the ink page once per pipeline status until issue #105 starts, and reports the statuses seen and
// every left edge the header controls had. Usage:
//   node check.mjs <outDir> [width] [height] [--bug] [--hover=x,y]
// --bug arms a bug before the first review, so the fix loop runs. --hover screenshots a hover and stops.
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';

const [out, w = '1440', h = '900', ...flags] = process.argv.slice(2);
const url = process.env.INK_URL;
if (!out || !url) throw new Error('usage: INK_URL=<url>/ink.html node check.mjs <outDir> [w] [h] [--bug] [--hover=x,y]');
mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: Number(w), height: Number(h) }, deviceScaleFactor: 2 });
page.on('pageerror', (e) => console.log('PAGE ERROR', e.message));
await page.goto(url);
await page.waitForTimeout(800);
const hover = flags.find((f) => f.startsWith('--hover='));
if (hover) {
  const [x, y] = hover.slice(8).split(',').map(Number);
  await page.mouse.move(x, y);
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${out}/hover-${x}-${y}.png` });
  await browser.close();
  process.exit(0);
}
if (flags.includes('--bug')) await page.$eval('#btn-bug', (b) => b.click());
const seen = new Set();
const lefts = new Set();
const t0 = Date.now();
while (Date.now() - t0 < 120_000) {
  const s = (await page.textContent('#pipeline-status')).trim();
  lefts.add(Math.round(await page.$eval('.controls', (e) => e.getBoundingClientRect().left)));
  if (!seen.has(s)) {
    seen.add(s);
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${out}/${String(seen.size).padStart(2, '0')}-${s.replace(/[^A-Z0-9]+/gi, '-')}.png` });
  }
  if (/#105 /.test(s)) break;
  await page.waitForTimeout(100);
}
console.log('statuses:', [...seen].join(' | '));
console.log('header left edges:', [...lefts].join(', '));
await browser.close();
```

Until Task 3 adds `#btn-bug` as a hidden button, `--bug` clicks the existing INJECT BUG button, which has the same id.

- [ ] **Step 6: Take the baseline screenshots**

Run: `cd .context/review && node check.mjs t1 1440 900 --bug`
Expected: a list of statuses ending in `#105 ...`, and several header left edges (the jump this plan fixes).

- [ ] **Step 7: Commit**

```bash
git add tsconfig.json
git commit -m "Let the tests import the landing page's JS modules

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 2: One set of names, and a resettable simulation

**Files:**
- Modify: `site/ink/sim.js` (whole file below)
- Modify: `site/ink/layout.js` (`ZONES` titles)
- Modify: `site/ink/main.js:157-177` (hooks), `site/ink/main.js:360` (stat line)
- Modify: `site/ink.html:252` (legend text)
- Create: `tests/ink.test.ts`

- [ ] **Step 1: Write the failing tests**

Create `tests/ink.test.ts`:

```ts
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
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --no-warnings --test tests/ink.test.ts`
Expected: FAIL. `sim.reset is not a function`, and the titles differ (`ZONE 01: THE QUEUE`, …).

- [ ] **Step 3: Rewrite `site/ink/sim.js`**

Replace the whole file with this. Compared with today: statuses use the stage names and a `go`/`ok`/`bad` kind,
the counters' `telemetry` hook and `fixLoops` are gone, and every piece of state has an initial-value function so
`reset()` can restore it.

```js
// The pipeline simulation: an issue is lifted from the bin, planned, built, checked and reviewed, and either
// loops back for fixes or ships. It only moves state; scene.js draws it.

import { CHIMNEY } from './components/furnace.js';
import { iso } from './iso.js';
import { BELT_DROP, BIN, BUILDER_SPOT, binSlot, CLAW_DROP, CRANE_HOVER_Z, CRANE_REST, FURNACE, GRID, INSPECTOR_SPOT, PLANNER_SPOT, QA, SWING_FRONT } from './layout.js';

const initialWorld = () => ({ tick: 0, nextIssue: 107, merged: 0, bugArmed: false });
export const world = initialWorld();

// The page passes these in: the status line, and resetting the bug control once a bug is used.
// A status's kind is 'go' (work moving), 'ok' (review passed) or 'bad' (changes requested).
const hooks = { status: () => {}, bugConsumed: () => {} };
export function setHooks(h) {
  Object.assign(hooks, h);
}
const status = (text, kind) => hooks.status(text, kind);

const initialBacklog = () => [{ id: 104 }, { id: 105 }, { id: 106 }];
export const backlog = initialBacklog();

export function addIssue() {
  if (backlog.length >= 4) return false;
  backlog.push({ id: world.nextIssue++ });
  return true;
}

const initialCrane = () => ({ ...CRANE_REST, carrying: null, stage: 'TO_BIN', leg: 0 });
export const crane = initialCrane();

function moveCrane(tx, ty, tz) {
  const dx = tx - crane.x;
  const dy = ty - crane.y;
  const dz = tz - crane.z;
  const dist = Math.hypot(dx, dy);
  if (dist <= 0.05) {
    crane.x = tx;
    crane.y = ty;
  } else {
    crane.x += (dx / dist) * 0.05;
    crane.y += (dy / dist) * 0.05;
  }
  crane.z += Math.max(-1, Math.min(1, dz));
  return Math.hypot(tx - crane.x, ty - crane.y) < 0.001 && Math.abs(tz - crane.z) < 0.001;
}

function swingCrane(toBin) {
  const path = toBin ? SWING_FRONT : [...SWING_FRONT].reverse();
  const stop = path[crane.leg];
  if (!moveCrane(stop.x, stop.y, CRANE_HOVER_Z)) return false;
  crane.leg++;
  if (crane.leg < path.length) return false;
  crane.leg = 0;
  return true;
}

// Short ink ticks thrown off by work, and furnace smoke. Both in unzoomed screen units.
export const particles = [];
export const smokePuffs = [];

export function spawnIsoParticles(gx, gy, gz, count, _colors, speedScale = 1, gravity = 0.08, life = 26) {
  const pt = iso(gx, gy, gz);
  for (let i = 0; i < count; i++) {
    const angle = Math.random() * Math.PI * 2;
    const spd = (0.8 + Math.random() * 2.6) * speedScale;
    particles.push({
      x: pt.x,
      y: pt.y,
      vx: Math.cos(angle) * spd,
      vy: Math.sin(angle) * spd - 1.2,
      orange: Math.random() < 0.55,
      len: 3 + Math.random() * 4,
      life: life + Math.floor(Math.random() * 10),
      maxLife: life + 10,
      gravity: gravity * 2
    });
  }
}

const initialPipeline = () => ({
  state: 'DISPATCH_PICK',
  timer: 0,
  currentIssue: null,
  hasBlueprint: false,
  buildProgress: 0,
  qaProgress: 0,
  isRevertCycle: false,
  qaResult: null,
  cratePos: { gx: 3.0, gy: 3.2, gz: 3 },
  crateVisible: false,
  featurePos: { gx: 8.6, gy: 8.4, gz: 4 },
  featureVisible: false
});
export const pipeline = initialPipeline();

const initialAgents = () => ({
  dispatcher: { gx: 4.3, gy: 3.8, homeGx: 4.3, homeGy: 3.8, facing: 1 },
  planner: { gx: PLANNER_SPOT.home.x, gy: PLANNER_SPOT.home.y, homeGx: PLANNER_SPOT.home.x, homeGy: PLANNER_SPOT.home.y, working: false, facing: 1 },
  builder: { gx: BUILDER_SPOT.home.x, gy: BUILDER_SPOT.home.y, homeGx: BUILDER_SPOT.home.x, homeGy: BUILDER_SPOT.home.y, tool: 'NONE', facing: 1 },
  inspector: {
    gx: INSPECTOR_SPOT.home.x,
    gy: INSPECTOR_SPOT.home.y,
    homeGx: INSPECTOR_SPOT.home.x,
    homeGy: INSPECTOR_SPOT.home.y,
    scanning: false,
    scanOffset: 0,
    statusIcon: null,
    facing: 1
  }
});
export const agents = initialAgents();

// Back to the first frame. The page never calls this; the tests do, so each starts from the same state.
export function reset() {
  Object.assign(world, initialWorld());
  backlog.splice(0, backlog.length, ...initialBacklog());
  Object.assign(crane, initialCrane());
  Object.assign(pipeline, initialPipeline());
  const fresh = initialAgents();
  for (const k of Object.keys(agents)) Object.assign(agents[k], fresh[k]);
  particles.length = 0;
  smokePuffs.length = 0;
}

function moveAgentIso(agent, tgx, tgy, speed) {
  const dx = tgx - agent.gx;
  const dy = tgy - agent.gy;
  const dist = Math.hypot(dx, dy);
  if (Math.abs(dx) > 0.01) agent.facing = dx > 0 ? 1 : -1;
  if (dist <= speed) {
    agent.gx = tgx;
    agent.gy = tgy;
    return true;
  }
  agent.gx += (dx / dist) * speed;
  agent.gy += (dy / dist) * speed;
  return false;
}

export function update() {
  world.tick++;

  // Furnace chimney: slow ink puffs
  if (world.tick % 22 === 0) {
    const fp = iso(FURNACE.x1 + (FURNACE.x2 - FURNACE.x1) / 2 + CHIMNEY.dx, FURNACE.y1 + (FURNACE.y2 - FURNACE.y1) / 2 + CHIMNEY.dy, CHIMNEY.top + 1);
    smokePuffs.push({ x: fp.x + (Math.random() * 6 - 3), y: fp.y, vx: 0.18 + Math.random() * 0.15, vy: -0.4 - Math.random() * 0.2, size: 5, alpha: 0.7 });
  }
  for (let i = smokePuffs.length - 1; i >= 0; i--) {
    const s = smokePuffs[i];
    s.x += s.vx;
    s.y += s.vy;
    s.size += 0.09;
    s.alpha -= 0.0065;
    if (s.alpha <= 0) smokePuffs.splice(i, 1);
  }

  for (let i = particles.length - 1; i >= 0; i--) {
    const pt = particles[i];
    pt.x += pt.vx;
    pt.y += pt.vy;
    pt.vy += pt.gravity;
    pt.life--;
    if (pt.life <= 0) particles.splice(i, 1);
  }

  // Keep the backlog replenished.
  if (backlog.length === 0 && !pipeline.currentIssue) backlog.push({ id: world.nextIssue++ });

  const p = pipeline;
  const disp = agents.dispatcher;
  const plan = agents.planner;
  const build = agents.builder;
  const insp = agents.inspector;

  switch (p.state) {
    case 'DISPATCH_PICK': {
      if (backlog.length === 0 && !crane.carrying) {
        moveCrane(CRANE_REST.x, CRANE_REST.y, CRANE_REST.z);
        return;
      }
      moveAgentIso(disp, 4.1, 3.5, 0.038);
      const top = binSlot(Math.min(backlog.length, BIN.cap) - 1);
      switch (crane.stage) {
        case 'TO_BIN':
          if (swingCrane(true)) crane.stage = 'GRAB_HOVER';
          break;
        case 'GRAB_HOVER':
          if (moveCrane(top.x, top.y, CRANE_HOVER_Z)) crane.stage = 'GRAB_LOWER';
          break;
        case 'GRAB_LOWER':
          if (moveCrane(top.x, top.y, top.z + 3 + CLAW_DROP)) {
            crane.carrying = backlog.shift();
            p.currentIssue = crane.carrying;
            crane.stage = 'GRAB_LIFT';
            status(`#${p.currentIssue.id} QUEUED`, 'go');
          }
          break;
        case 'GRAB_LIFT':
          if (moveCrane(crane.x, crane.y, CRANE_HOVER_Z)) crane.stage = 'TO_BELT';
          break;
        case 'TO_BELT':
          if (swingCrane(false)) crane.stage = 'DROP_HOVER';
          break;
        case 'DROP_HOVER':
          if (moveCrane(BELT_DROP.x, BELT_DROP.y, CRANE_HOVER_Z)) crane.stage = 'DROP_LOWER';
          break;
        case 'DROP_LOWER':
          if (moveCrane(BELT_DROP.x, BELT_DROP.y, 3 + 3 + CLAW_DROP)) {
            crane.carrying = null;
            crane.stage = 'TO_BIN';
            p.cratePos = { gx: BELT_DROP.x, gy: BELT_DROP.y, gz: 3 };
            p.crateVisible = true;
            p.hasBlueprint = false;
            p.state = 'BELT_TO_PLANNER';
            status(`#${p.currentIssue.id} ROUTER → PLANNER`, 'go');
            spawnIsoParticles(BELT_DROP.x, BELT_DROP.y, 8, ['#fde047', '#38bdf8'], 0.8, 0.02, 18);
          }
          break;
      }
      break;
    }

    case 'BELT_TO_PLANNER': {
      moveAgentIso(disp, disp.homeGx, disp.homeGy, 0.035);
      moveCrane(CRANE_REST.x, CRANE_REST.y, CRANE_REST.z);
      if (p.cratePos.gy < 8.4) {
        p.cratePos.gy = Math.min(8.4, p.cratePos.gy + 0.042);
      } else {
        plan.working = true;
        p.timer = 0;
        p.state = 'PLANNING';
        status(`#${p.currentIssue.id} PLANNING`, 'go');
      }
      break;
    }

    case 'PLANNING': {
      moveAgentIso(plan, PLANNER_SPOT.work.x, PLANNER_SPOT.work.y, 0.038);
      p.timer++;
      if (p.timer % 16 === 0) {
        spawnIsoParticles(3.0, 8.4, 10, ['#38bdf8', '#67e8f9', '#ffffff'], 0.6, -0.02, 20);
      }
      if (p.timer >= 115) {
        plan.working = false;
        p.hasBlueprint = true;
        p.state = 'BELT_TO_IMPLEMENTER';
        status(`#${p.currentIssue.id} PLANNER → BUILDER`, 'go');
      }
      break;
    }

    case 'BELT_TO_IMPLEMENTER': {
      moveAgentIso(plan, plan.homeGx, plan.homeGy, 0.035);
      if (p.cratePos.gx < 8.6) {
        p.cratePos.gx = Math.min(8.6, p.cratePos.gx + 0.045);
      } else {
        p.crateVisible = false;
        p.hasBlueprint = false;
        p.featureVisible = true;
        p.featurePos = { gx: 8.6, gy: 8.4, gz: 4 };
        p.buildProgress = 0;
        p.isRevertCycle = false;
        p.state = 'BUILDING';
        status(`#${p.currentIssue.id} BUILDING`, 'go');
      }
      break;
    }

    case 'BUILDING':
    case 'REBUILDING': {
      if (moveAgentIso(build, BUILDER_SPOT.work.x, BUILDER_SPOT.work.y, 0.038)) {
        p.buildProgress += p.state === 'REBUILDING' ? 0.68 : 0.48;
        if (p.buildProgress < 50) {
          build.tool = 'HAMMER';
          if (world.tick % 14 === 0) {
            spawnIsoParticles(8.6, 8.4, 12, ['#fde047', '#f97316', '#ffffff'], 1.0, 0.09, 16);
          }
        } else {
          build.tool = 'WELDER';
          if (world.tick % 5 === 0) {
            spawnIsoParticles(8.6, 8.4, 12, ['#ffffff', '#fef08a', '#38bdf8', '#fb923c'], 1.5, 0.12, 20);
          }
        }

        if (p.buildProgress >= 100) {
          p.buildProgress = 100;
          build.tool = 'NONE';
          p.state = 'MOVE_TO_QA';
          status(`#${p.currentIssue.id} BUILDER → CI + REVIEW`, 'go');
        }
      }
      break;
    }

    case 'MOVE_TO_QA': {
      moveAgentIso(build, build.homeGx, build.homeGy, 0.032);
      // Ride the belts from the pad (8.6, 8.4) -> (11.2, 8.4) -> (11.2, 7.4) -> (12.8, 7.4) -> under the scanner
      if (p.featurePos.gx < 11.2) {
        p.featurePos.gx = Math.min(11.2, p.featurePos.gx + 0.045);
      } else if (p.featurePos.gx < 12 && p.featurePos.gy > 7.4) {
        p.featurePos.gy = Math.max(7.4, p.featurePos.gy - 0.045);
      } else if (p.featurePos.gx < QA.x) {
        p.featurePos.gx = Math.min(QA.x, p.featurePos.gx + 0.045);
      } else if (p.featurePos.gy < QA.y) {
        p.featurePos.gy = Math.min(QA.y, p.featurePos.gy + 0.045);
      } else {
        p.featurePos.gx = QA.x;
        p.featurePos.gy = QA.y;
        p.qaProgress = 0;
        insp.scanning = true;
        insp.statusIcon = null;
        p.state = 'INSPECTING';
        status(`#${p.currentIssue.id} CI + REVIEW`, 'go');
      }
      break;
    }

    case 'INSPECTING': {
      moveAgentIso(insp, INSPECTOR_SPOT.work.x, INSPECTOR_SPOT.work.y, 0.038);
      p.qaProgress += 0.6;
      insp.scanOffset = Math.sin(world.tick * 0.12) * 5;
      if (world.tick % 16 === 0) {
        spawnIsoParticles(QA.x, QA.y, 14, ['#c084fc', '#38bdf8'], 0.5, -0.01, 16);
      }

      if (p.qaProgress >= 100) {
        insp.scanning = false;
        const shouldFail = !p.isRevertCycle && (world.bugArmed || Math.random() < 0.34);
        if (shouldFail) {
          world.bugArmed = false;
          hooks.bugConsumed();
          p.qaResult = 'FAIL';
          insp.statusIcon = 'FAIL';
          p.timer = 0;
          p.state = 'QA_FAIL_HOLD';
          status(`#${p.currentIssue.id} CHANGES REQUESTED`, 'bad');
          spawnIsoParticles(QA.x, QA.y, 16, ['#f43f5e', '#fb7185', '#fde047'], 1.4, 0.08, 26);
        } else {
          p.qaResult = 'PASS';
          insp.statusIcon = 'PASS';
          p.timer = 0;
          p.state = 'QA_PASS_HOLD';
          status(`#${p.currentIssue.id} READY`, 'ok');
          spawnIsoParticles(QA.x, QA.y, 16, ['#10b981', '#34d399', '#fef08a'], 1.3, 0.05, 26);
        }
      }
      break;
    }

    case 'QA_FAIL_HOLD': {
      p.timer++;
      if (p.timer >= 54) p.state = 'REVERTING_TO_BUILDER';
      break;
    }

    case 'REVERTING_TO_BUILDER': {
      // Red Revert Loop path: (12.8, 7.4) -> (12.8, 4.6) -> (8.6, 4.6) -> (8.6, 8.4)
      let tx = 8.6;
      let ty = 8.4;
      if (p.featurePos.gx > 12.6 && p.featurePos.gy > 4.7) {
        tx = 12.8;
        ty = 4.6;
      } else if (p.featurePos.gx > 8.7 && p.featurePos.gy <= 4.7) {
        tx = 8.6;
        ty = 4.6;
      }
      const dx = tx - p.featurePos.gx;
      const dy = ty - p.featurePos.gy;
      const dist = Math.hypot(dx, dy);
      if (dist <= 0.08) {
        p.featurePos.gx = tx;
        p.featurePos.gy = ty;
        if (tx === 8.6 && ty === 8.4) {
          insp.statusIcon = null;
          p.isRevertCycle = true;
          p.buildProgress = 45;
          p.state = 'REBUILDING';
          status(`#${p.currentIssue.id} FIXING`, 'go');
        }
      } else {
        p.featurePos.gx += (dx / dist) * 0.055;
        p.featurePos.gy += (dy / dist) * 0.055;
      }
      break;
    }

    case 'QA_PASS_HOLD': {
      p.timer++;
      if (p.timer >= 45) p.state = 'SHIPPING_OUT';
      break;
    }

    case 'SHIPPING_OUT': {
      p.featurePos.gy += 0.055;
      if (p.featurePos.gy >= GRID - 0.2) {
        world.merged++;
        spawnIsoParticles(12.8, GRID - 0.8, 16, ['#10b981', '#38bdf8', '#facc15'], 1.4, 0.04, 26);
        p.featureVisible = false;
        p.currentIssue = null;
        insp.statusIcon = null;
        p.state = 'DISPATCH_PICK';
      }
      break;
    }
  }
}
```

- [ ] **Step 4: Rename the zones**

In `site/ink/layout.js` `ZONES`, set the `title` fields, in order, to `'Router'`, `'Planner'`, `'The agent job'`,
`'Builder'`, `'CI + Review'`, `'Ready'`. Leave ids, bounds, badges and descriptions as they are.

- [ ] **Step 5: Update the page's hooks**

In `site/ink/main.js`, delete `function dotClass(kind) { … }` and replace the `sim.setHooks({ … });` call with:

```js
sim.setHooks({
  status: (text, kind) => {
    statusEl.textContent = text;
    statusDot.className = `status-dot dot-${kind}`;
  },
  bugConsumed: () => {
    btnBugLabel.textContent = 'INJECT BUG';
    btnBug.classList.remove('armed');
  }
});
```

Delete the line `$('stat-issues').textContent = sim.queued();` near the end of the file. (The counters stop
updating until Task 3 removes them.)

In `site/ink.html`, change the legend's `CI + Reviewer` to `CI + Review`.

- [ ] **Step 6: Run the tests**

Run: `npm test && npm run typecheck && npm run lint`
Expected: all pass, including the two new tests.

- [ ] **Step 7: Commit**

```bash
git add site/ink/sim.js site/ink/layout.js site/ink/main.js site/ink.html tests/ink.test.ts
git commit -m "Name the factory's stages the same way on the status line, legend and tooltips

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3: Header, hidden controls, canvas sizing, pinned tooltip, no debug button

**Files:**
- Modify: `site/ink.html`
- Modify: `site/ink/main.js`

- [ ] **Step 1: Cut the header down to the status line and GitHub**

In `site/ink.html`, inside `<div class="controls">`, delete the `.panel.stats` div and the `#btn-spawn`,
`#btn-bug` and `#btn-speed` buttons. Keep the `.panel.ticker` and the GitHub link.

In the `<style>` block:
- delete the three `.stats` rules;
- replace `#pipeline-status { max-width: 240px; … }` with
  `#pipeline-status { width: 27ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }`;
- delete the `#debug-toggle { … }` rule.

Delete `<button type="button" id="debug-toggle" …>debug</button>`.

- [ ] **Step 2: Add the hidden control buttons**

After `<textarea id="clipboard-helper" class="sr-only"></textarea>`, add:

```html
  <button type="button" id="btn-queue" class="sr-only btn">Queue an issue</button>
  <button type="button" id="btn-bug" class="sr-only btn" aria-pressed="false">Arm a bug for the next review</button>
```

Add to the style block, after the `.sr-only` rule:

```css
    .sr-only:focus { position: fixed; z-index: 40; left: 16px; bottom: 16px; width: auto; height: auto; overflow: visible; clip: auto; }
```

- [ ] **Step 3: Pin the tooltip**

In the style block, change the `#hover-tooltip` rule's first line to
`position: fixed; left: 24px; z-index: 30; pointer-events: none; max-width: 320px; padding: 10px 12px;`.

- [ ] **Step 4: Rewire `main.js`**

In `site/ink/main.js`:

1. Replace everything from `const btnBug = $('btn-bug');` down to and including `function step() { … }` (the bug
   label, the speed button, the hooks, the spawn handler, the bug handler and the speed handler) with:

```js
const btnQueue = $('btn-queue');
const btnBug = $('btn-bug');

function queueIssue() {
  if (sim.addIssue()) sim.spawnIsoParticles(8.4, 2.1, 20, [], 1.1, 0.05, 22);
}

function toggleBug() {
  sim.world.bugArmed = !sim.world.bugArmed;
  btnBug.setAttribute('aria-pressed', String(sim.world.bugArmed));
}

btnQueue.addEventListener('click', queueIssue);
btnBug.addEventListener('click', toggleBug);

sim.setHooks({
  status: (text, kind) => {
    statusEl.textContent = text;
    statusDot.className = `status-dot dot-${kind}`;
  },
  bugConsumed: () => btnBug.setAttribute('aria-pressed', 'false')
});

function step() {
  sim.update();
}
```

   Delete `let speed = 1;`.

2. Replace `function resize() { … }` with the version below, and move `const tooltip = $('hover-tooltip');` from
   further down to just above it (it is used inside `resize`, which runs immediately):

```js
const tooltip = $('hover-tooltip');
const header = document.querySelector('header');
const footer = document.querySelector('footer');
const wrapper = $('canvas-wrapper');

// The canvas fills the space between the header and the footer, so neither ever covers the floor.
function resize() {
  const top = header.offsetHeight;
  const bottom = footer.offsetHeight;
  wrapper.style.top = `${top}px`;
  wrapper.style.bottom = `${bottom}px`;
  const availH = Math.max(120, window.innerHeight - top - bottom);
  let w = window.innerWidth;
  let h = w / (W / H);
  if (h > availH) {
    h = availH;
    w = h * (W / H);
  }
  canvas.style.width = `${Math.floor(w)}px`;
  canvas.style.height = `${Math.floor(h)}px`;
  tooltip.style.top = `${document.querySelector('.brand').getBoundingClientRect().bottom + 12}px`;
}
```

3. In the `mousemove` handler, delete the two lines that set `tooltip.style.left` and `tooltip.style.top`.

4. Delete `$('debug-toggle').addEventListener('click', () => toggleBug());`. The D key and `?debug` still open the
   panel.

- [ ] **Step 5: Check it in the browser**

Run, from `.context/review`:

```bash
node check.mjs t3-1440 1440 900 --bug
node check.mjs t3-1366 1366 680
node check.mjs t3-1024 1024 768
node check.mjs t3-1920 1920 1080
node check.mjs t3-1440 1440 900 --hover=520,560
```

Expected:
- `header left edges:` prints exactly one number for every run (a second number from the very first sample only is
  the web font swapping in, not the bug);
- the statuses include `#104 CHANGES REQUESTED` and `#104 FIXING` in the `--bug` run (the hidden button works);
- in every screenshot, the bottom corner of the floor slab is above the legend, and nothing overlaps the floor;
- the hover screenshot shows the tooltip under the brand panel, not over the floor;
- there is no debug button.

- [ ] **Step 6: Run the checks and commit**

Run: `npm test && npm run typecheck && npm run lint` — all pass.

```bash
git add site/ink.html site/ink/main.js
git commit -m "Cut the ink page's header to the status line, and keep the page off the floor

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 4: Sheet frame

**Files:**
- Modify: `site/ink/components/room.js`
- Modify: `site/ink/main.js` (`renderStatic`)

- [ ] **Step 1: Add `sheetFrame` to `room.js`**

Add `dashed` and `ellipse` to the import from `../pencil.js`, then add after `paperSheet`:

```js
// The drawing sheet's border: a dashed line inset from the edge, with crop marks at the corners and at the middle
// of each edge. Drawn in screen space.
export function sheetFrame(W, H, inset = 16) {
  const flat = (u, v) => ({ x: u, y: v });
  const x1 = inset;
  const y1 = inset;
  const x2 = W - inset;
  const y2 = H - inset;
  dashed([flat(x1, y1), flat(x2, y1), flat(x2, y2), flat(x1, y2), flat(x1, y1)], tone(0.35), 0.8, [6, 5]);
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  for (const [x, y] of [
    [x1, y1],
    [mx, y1],
    [x2, y1],
    [x2, my],
    [x2, y2],
    [mx, y2],
    [x1, y2],
    [x1, my]
  ]) {
    curve(ellipse(flat, x, y, 6, 6, 20), 0.8, 0.7, true);
    line(flat(x - 11, y), flat(x + 11, y), 0.7, 0.7, { single: true });
    line(flat(x, y - 11), flat(x, y + 11), 0.7, 0.7, { single: true });
  }
}
```

- [ ] **Step 2: Draw it with the paper**

In `site/ink/main.js`, import `sheetFrame` alongside `paperSheet`, and in `renderStatic` replace
`paperSheet(W, H, pageColor);` with:

```js
  pen.lineScale = settings.weight; // the frame is in screen space, so it keeps its weight when zoomed
  paperSheet(W, H, pageColor);
  sheetFrame(W, H);
  pen.lineScale = lineScaleFor(settings.zoom);
```

- [ ] **Step 3: Check it**

Run: `cd .context/review && node check.mjs t4 1440 900`
Expected: a thin dashed border with eight crop marks around the drawing; the floor, walls and slab sit inside it
without touching it.

- [ ] **Step 4: Run the checks and commit**

Run: `npm test && npm run typecheck && npm run lint` — all pass.

```bash
git add site/ink/components/room.js site/ink/main.js
git commit -m "Frame the ink factory like a drawing sheet, with crop marks

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 5: Ink ticks that actually spawn, and only where they mean something

Today every call to `spawnIsoParticles` passes a colour array where the count goes, so no ticks ever appear. Fix
the signature, make ticks ink by default, and drop the calls that never drew anything (the props already show the
work). The fold burst is added in Task 9.

**Files:**
- Modify: `site/ink/sim.js`
- Modify: `site/ink/main.js`
- Test: `tests/ink.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `tests/ink.test.ts`:

```ts
test('ink ticks spawn the number asked for, and are ink unless orange is asked for', () => {
  sim.reset();
  sim.spawnIsoParticles(5, 5, 0, 30);
  assert.equal(sim.particles.length, 30);
  assert.ok(sim.particles.every((p) => !p.orange));
  sim.spawnIsoParticles(5, 5, 0, 10, { orange: 1 });
  assert.equal(sim.particles.filter((p) => p.orange).length, 10);
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `node --no-warnings --test tests/ink.test.ts`
Expected: FAIL. About half of the first 30 are orange.

- [ ] **Step 3: Change the signature**

In `site/ink/sim.js`, replace `spawnIsoParticles` with:

```js
// A burst of short strokes from a point on the floor. orange: the share of strokes in orange (0 to 1).
export function spawnIsoParticles(gx, gy, gz, count, { orange = 0, speed = 1, gravity = 0.08, life = 26 } = {}) {
  const pt = iso(gx, gy, gz);
  for (let i = 0; i < count; i++) {
    const angle = Math.random() * Math.PI * 2;
    const spd = (0.8 + Math.random() * 2.6) * speed;
    particles.push({
      x: pt.x,
      y: pt.y,
      vx: Math.cos(angle) * spd,
      vy: Math.sin(angle) * spd - 1.2,
      orange: Math.random() < orange,
      len: 3 + Math.random() * 4,
      life: life + Math.floor(Math.random() * 10),
      maxLife: life + 10,
      gravity: gravity * 2
    });
  }
}
```

Delete every other `spawnIsoParticles(…)` call in `sim.js` (in `DROP_LOWER`, `PLANNING`, both in
`BUILDING`/`REBUILDING`, `INSPECTING` (three) and `SHIPPING_OUT`). In `PLANNING` this leaves the `if (p.timer % 16 …)`
block empty; delete the block. In `BUILDING`/`REBUILDING` delete the two `if (world.tick % … )` blocks.

In `site/ink/main.js`:
- in `queueIssue`, change the call to `sim.spawnIsoParticles(8.4, 2.1, 20, 8, { speed: 1.1, gravity: 0.05, life: 22 });`
- in the copy handler, change the call to `sim.spawnIsoParticles(8.5, 8.5, 16, 16, { speed: 1.8, gravity: 0.06, life: 32 });`

- [ ] **Step 4: Run the tests and commit**

Run: `npm test && npm run typecheck && npm run lint` — all pass.

```bash
git add site/ink/sim.js site/ink/main.js tests/ink.test.ts
git commit -m "Make the ink page's ticks spawn, in ink, only for a queued issue and a copied command

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 6: Ghosts at 75%, standing at their machines, and a fix route that matches the path

**Files:**
- Modify: `site/ink/components/ghost.js`
- Modify: `site/ink/components/effects.js` (`chatter` head height)
- Modify: `site/ink/layout.js`
- Modify: `site/ink/sim.js` (`REVERTING_TO_BUILDER`, `initialPipeline`)
- Test: `tests/ink.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to the imports at the top of `tests/ink.test.ts`:

```ts
import { scannerArch } from '../site/ink/components/scanner.js';
import { ASSEMBLY_PAD, BUILDER_SPOT, beltAt, FIX_LOOP, INSPECTOR_SPOT, PAD, SCANNER } from '../site/ink/layout.js';
```

(Merge these with the existing `layout.js` import line.) Append:

```ts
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
  assert.equal(beltAt(12.8, 12), 5);
  assert.equal(beltAt(6, 6), -1);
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
  for (const w of [...fixPath, PAD]) {
    assert.ok(ridden.some((r) => Math.hypot(r.x - w.x, r.y - w.y) < 1e-9), `never reached ${w.x}, ${w.y}`);
  }
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --no-warnings --test tests/ink.test.ts`
Expected: FAIL. `beltAt` and `PAD` are not exported.

- [ ] **Step 3: Move the spots, the fix path, and add `beltAt` and `PAD`**

In `site/ink/layout.js`:

Replace `FIX_LOOP` with:

```js
// The route back to the pad when review requests changes. It ends at the pad's far-right corner, clear of the
// builder, who works at the pad's far-left corner.
export const FIX_LOOP = [
  [12.8, 7.4],
  [12.8, 4.6],
  [9.0, 4.6],
  [9.0, 7.7]
];
```

After `ASSEMBLY_PAD`, add:

```js
export const PAD = { x: (ASSEMBLY_PAD.x1 + ASSEMBLY_PAD.x2) / 2, y: (ASSEMBLY_PAD.y1 + ASSEMBLY_PAD.y2) / 2 };
```

Replace the comment above the spots and `BUILDER_SPOT` and `INSPECTOR_SPOT` with:

```js
// Where the builder and the inspector wait (home) and stand while working. The builder works at the far edge of
// the pad; the inspector stands to the right of the scanner arch, where the viewer sees it beside the arch rather
// than behind it. Both are clear of the belts and the fix path (tests/ink.test.ts checks this).
// The planner stands just behind the belt that leaves the corner, so the belt hides its feet.
export const PLANNER_SPOT = { home: { x: 4.4, y: 7.62 }, work: { x: 3.95, y: 7.62 } };
export const BUILDER_SPOT = { home: { x: 7.7, y: 7.0 }, work: { x: 8.25, y: 7.4 } };
export const INSPECTOR_SPOT = { home: { x: 14.7, y: 7.5 }, work: { x: 14.55, y: 8.1 } };
```

After `BELTS`, add:

```js
// The belt under a point, as an index into BELTS, or -1. Where two runs meet, the earlier one wins.
export function beltAt(gx, gy) {
  return BELTS.findIndex((b) => {
    const [along, across] = b.alongY ? [gy, gx] : [gx, gy];
    return Math.abs(across - b.center) <= 0.5 && along >= Math.min(b.start, b.end) - 0.05 && along <= Math.max(b.start, b.end) + 0.05;
  });
}
```

- [ ] **Step 4: Make the fix route follow `FIX_LOOP`**

In `site/ink/sim.js`, add `FIX_LOOP` and `PAD` to the import from `./layout.js`, add `fixLeg: 0,` to
`initialPipeline()`, and in `QA_FAIL_HOLD` change the transition to:

```js
      if (p.timer >= 54) {
        p.fixLeg = 0;
        p.state = 'REVERTING_TO_BUILDER';
      }
```

Replace the whole `case 'REVERTING_TO_BUILDER': { … }` with:

```js
    case 'REVERTING_TO_BUILDER': {
      // Ride the fix path drawn on the floor, then onto the pad.
      const route = [...FIX_LOOP, [PAD.x, PAD.y]];
      const [tx, ty] = route[p.fixLeg];
      const dx = tx - p.featurePos.gx;
      const dy = ty - p.featurePos.gy;
      const dist = Math.hypot(dx, dy);
      if (dist > 0.055) {
        p.featurePos.gx += (dx / dist) * 0.055;
        p.featurePos.gy += (dy / dist) * 0.055;
        break;
      }
      p.featurePos.gx = tx;
      p.featurePos.gy = ty;
      p.fixLeg++;
      if (p.fixLeg < route.length) break;
      insp.statusIcon = null;
      p.isRevertCycle = true;
      p.buildProgress = 45;
      p.state = 'REBUILDING';
      status(`#${p.currentIssue.id} FIXING`, 'go');
      break;
    }
```

- [ ] **Step 5: Draw the ghosts at 75%**

In `site/ink/components/ghost.js`, add after the imports:

```js
// The ghosts are drawn at three quarters of their original size; the props they hold are not scaled.
const S = 0.75;
// Height of a ghost's head above its feet, for things drawn over it (the hand-over line in effects.js).
export const GHOST_HEAD = (4 + 54) * S + 8;
```

Then scale every body measurement by `S`, leaving prop code untouched:

- in `silhouette`: `const R = 18 * S;` and the hem amplitude `(7 + (k % 2) * 2) * S`;
- in `busyTicks`: `const sx = cx + facing * 17 * S;` and `const sy = top + 4 * S;`;
- in `ghost`, the shadow ellipse: `x: p.x + 4 * S + Math.cos(t) * 21 * S, y: p.y + 1 + Math.sin(t) * 7.5 * S`;
- `const base = p.y - 4 * S;` and `const top = base - 54 * S + bob;`;
- the eyes: `for (const ex of [-7 * S, 7 * S])`, centre `{ x: p.x + ex + f * 3 * S, y: top + 21 * S }`, radii
  `Math.cos(t) * 4.6 * S` and `Math.sin(t) * 6 * S`, pupil `dot({ x: c.x + f * 1.4 * S, y: c.y + 0.6 * S }, 2.1 * S, …)`;
- the hand: `const hand = { x: p.x + f * 22 * S, y: base - 22 * S + bob };`.

In `site/ink/components/effects.js`, import `GHOST_HEAD` from `./ghost.js`, and in `chatter` change
`return { x: p.x, y: p.y - 66 };` to `return { x: p.x, y: p.y - GHOST_HEAD };`.

- [ ] **Step 6: Run the tests**

Run: `npm test && npm run typecheck && npm run lint`
Expected: all pass.

- [ ] **Step 7: Check it in the browser**

Run: `cd .context/review && node check.mjs t6 1440 900 --bug`
Expected, looking at the frames:
- ghosts are visibly smaller than the racks and the scanner arch, and props are the same size as before;
- in `BUILDING`, the builder stands behind the pad, touching its far edge, not a tile away;
- in `CI + REVIEW`, the inspector stands to the right of the arch's machine housing; its head does not overlap
  the arch;
- in `CHANGES REQUESTED`/`FIXING`, the PR follows the dashed path exactly and enters the pad from its right side;
- the hand-over line starts and ends just above the ghosts' heads.

- [ ] **Step 8: Commit**

```bash
git add site/ink tests/ink.test.ts
git commit -m "Draw the ghosts smaller and at their machines, and send fixes along the drawn path

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 7: A prop for each role, in the scene and in the legend

**Files:**
- Modify: `site/ink/components/ghost.js`
- Modify: `site/ink.html` (legend)

- [ ] **Step 1: Replace the tablet with the router's tag and the planner's blueprint**

In `site/ink/components/ghost.js`, add `lines` to the import from `../pencil.js`, delete `function tablet(…)`, and add
after `solid(…)`:

```js
// The router's label tag on a short string. Held up toward the crane while it lifts an issue.
function labelTag(hand, f, raised) {
  const at = part({ x: hand.x, y: hand.y - (raised ? 12 : 0) }, raised ? -0.6 : 0.35, f);
  line(at(-2, 0), at(5, 0), 0.9, 0.9, { single: true });
  const tag = [at(5, 0), at(9, -5), at(22, -5), at(22, 5), at(9, 5)];
  solid(tag, 0, 0.1);
  dot(at(9.5, 0), 1.3, PAPER, 0.8);
  line(at(12, -1.5), at(19, -1.5), 0.7, 0.75, { single: true });
  line(at(12, 1.5), at(16, 1.5), 0.7, 0.75, { single: true });
}

// The planner's blueprint: a roll under its arm, unrolled into a gridded sheet while it plans.
function blueprint(hand, f, open) {
  if (!open) {
    const at = part(hand, -0.35, f);
    solid(roundRect(at, -2, -3.2, 24, 3.2, 3.2, 3.2, 3), -0.35, 0.16);
    const end = Array.from({ length: 12 }, (_, n) => {
      const t = (n / 12) * Math.PI * 2;
      return at(24 + Math.cos(t) * 1.4, Math.sin(t) * 3.2);
    });
    curve(end, 0.8, 0.9, true);
    line(at(10, -3.2), at(10, 3.2), 0.7, 0.7, { single: true });
    return;
  }
  const at = part({ x: hand.x + f * 4, y: hand.y - 2 }, -0.1, f);
  const sheet = roundRect(at, -12, -9, 14, 9, 1, 1, 2);
  fill(sheet, PAPER);
  for (let u = -8; u <= 10; u += 4) line(at(u, -8), at(u, 8), 0.4, 0.45, { single: true });
  for (let v = -5; v <= 5; v += 4) line(at(-11, v), at(13, v), 0.4, 0.45, { single: true });
  lines([at(-7, 3), at(-2, -4), at(5, -4), at(9, 3)], 1, 0.9);
  curve(sheet, 1.3, 0.95, true);
  solid(roundRect(at, 12, -9.5, 16, 9.5, 2, 2, 3), Math.PI / 2, 0.18);
}
```

In `ghost(…)`, replace the two `tablet(…)` lines with:

```js
  if (kind === 'dispatcher') labelTag(hand, f, busy);
  if (kind === 'planner') blueprint(hand, f, a.working);
```

- [ ] **Step 2: The builder carries its hammer between jobs**

Change `hammer`'s signature to `function hammer(hand, f, tick, swinging = true)` and its first two lines to:

```js
  const k = swinging ? Math.sin(tick * 0.2) : 0;
  const angle = swinging ? -1.25 + (k > 0 ? k * 1.1 : k * 0.35) : 1.1; // carried pointing down when idle
```

Change `tool` to:

```js
function tool(a, hand, f, tick) {
  if (a.tool === 'WELDER') torch(hand, f, tick);
  else hammer(hand, f, tick, a.tool === 'HAMMER');
}
```

- [ ] **Step 3: Show the props in the legend**

In `site/ink.html`, replace the `.legend .ghost` CSS rule with:

```css
    .legend svg { width: 24px; height: 14px; vertical-align: -3px; margin-right: 4px; }
    .legend .g { fill: var(--ink); }
    .legend .p { fill: var(--paper-light); stroke: var(--ink); stroke-width: 1.2; stroke-linejoin: round; }
```

Replace the four `<span><i class="ghost"></i>…</span>` items in the legend with:

```html
      <span><svg viewBox="0 0 28 16" aria-hidden="true"><path class="g" d="M2 15V7a5 5 0 0110 0v8l-1.7-1.4L8.6 15 7 13.6 5.4 15 3.7 13.6z"/><path class="p" d="M14 9l3-3h9v6h-9z"/></svg>Router</span><span>→</span>
      <span><svg viewBox="0 0 28 16" aria-hidden="true"><path class="g" d="M2 15V7a5 5 0 0110 0v8l-1.7-1.4L8.6 15 7 13.6 5.4 15 3.7 13.6z"/><rect class="p" x="14" y="6.5" width="12" height="5" rx="2.5"/></svg>Planner</span><span>→</span>
      <span><svg viewBox="0 0 28 16" aria-hidden="true"><path class="g" d="M2 15V7a5 5 0 0110 0v8l-1.7-1.4L8.6 15 7 13.6 5.4 15 3.7 13.6z"/><path class="p" d="M16 14l6-7"/><rect class="p" x="19" y="2" width="8" height="4" rx="1" transform="rotate(40 23 4)"/></svg>Builder</span><span>→</span>
      <span><svg viewBox="0 0 28 16" aria-hidden="true"><path class="g" d="M2 15V7a5 5 0 0110 0v8l-1.7-1.4L8.6 15 7 13.6 5.4 15 3.7 13.6z"/><path class="p" d="M18 10l-3 4"/><circle class="p" cx="21" cy="7" r="4"/></svg>CI + Review</span>
```

- [ ] **Step 4: Check it in the browser**

Run: `cd .context/review && node check.mjs t7 1440 900 --bug`
Expected:
- in `#104 QUEUED` (the crane lifting), the router holds its tag raised toward the crane;
- the planner holds a roll, and in `PLANNING` it holds an open gridded sheet;
- the builder carries a hammer while idle, swings it then welds while `BUILDING`;
- the inspector holds the magnifier;
- the legend shows four different props, legible at the legend's size.

- [ ] **Step 5: Run the checks and commit**

Run: `npm test && npm run typecheck && npm run lint` — all pass.

```bash
git add site/ink/components/ghost.js site/ink.html
git commit -m "Give each ghost its own prop, and show the props in the legend

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 8: The tray at the end of the line; the hazard gate removed

**Files:**
- Create: `site/ink/components/tray.js`
- Delete: `site/ink/components/dock.js`
- Modify: `site/ink/layout.js`, `site/ink/sim.js`, `site/ink/scene.js`, `site/ink/components/items.js`
- Modify: `site/ink/study.js`, `site/rack.html`
- Test: `tests/ink.test.ts`

- [ ] **Step 1: Write the failing test**

Add `BELTS` and `TRAY` to the `layout.js` import in `tests/ink.test.ts`, and append:

```ts
test('a ready PR rides to the end of the last belt and drops into the tray, never off the floor', () => {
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
  const last = BELTS[5]!;
  assert.ok(last.end > TRAY.y1 - 0.3 && last.end < trayMiddle, 'the last belt ends at the tray');
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `node --no-warnings --test tests/ink.test.ts`
Expected: FAIL. `TRAY` is undefined.

- [ ] **Step 3: Layout**

In `site/ink/layout.js`:
- in `BELTS`, change the last run's `end: GRID` to `end: 13.9`;
- delete `DOCK` and `SHIP_BIN`, and add:

```js
// The tray at the end of the last belt that ready PRs drop into. Up to pileMax show as a pile, each `step` high.
export const TRAY = { x1: 12.15, y1: 14.0, x2: 13.45, y2: 15.3, pileMax: 5, step: 2.4 };
```

- [ ] **Step 4: The tray component**

Create `site/ink/components/tray.js`:

```js
// The tray at the end of the line that ready pull requests drop into. Drawn in three passes so the pile sits
// inside it: the base and far walls, then the pile, then the near walls.

import { block, contactShadow, iso, onFloor } from '../iso.js';
import { fill, line, PAPER, tone } from '../pencil.js';

const WALL = 0.12;
const WALL_H = 5;

export function trayBack(t) {
  contactShadow(t.x1, t.y1, t.x2, t.y2);
  block(t.x1, t.y1, t.x2, t.y2, 0, 1, { width: 1 });
  block(t.x1, t.y1, t.x2, t.y1 + WALL, 1, WALL_H, { width: 1, shade: 0.1 });
  block(t.x1, t.y1, t.x1 + WALL, t.y2, 1, WALL_H, { width: 1, shade: 0.1 });
  fill([iso(t.x1 + WALL, t.y1 + WALL, 1.1), iso(t.x2 - WALL, t.y1 + WALL, 1.1), iso(t.x2 - WALL, t.y2 - WALL, 1.1), iso(t.x1 + WALL, t.y2 - WALL, 1.1)], tone(0.1));
}

// Ready PRs, stacked a little untidily: paper boxes with a tick on the lid. They are done, so they are not orange.
export function trayPile(t, ready) {
  const cx = (t.x1 + t.x2) / 2;
  const cy = (t.y1 + t.y2) / 2;
  for (let n = 0; n < Math.min(ready, t.pileMax); n++) {
    const ox = (((n * 37) % 5) - 2) * 0.03;
    const oy = (((n * 53) % 5) - 2) * 0.03;
    const z = 1 + n * t.step;
    block(cx + ox - 0.38, cy + oy - 0.38, cx + ox + 0.38, cy + oy + 0.38, z, t.step, { fill: PAPER, width: 0.9, shade: 0.14 });
    const lid = onFloor(z + t.step);
    line(lid(cx + ox - 0.12, cy + oy), lid(cx + ox - 0.03, cy + oy + 0.1), 1.2, 0.85, { overB: false });
    line(lid(cx + ox - 0.03, cy + oy + 0.1), lid(cx + ox + 0.15, cy + oy - 0.12), 1.2, 0.85, { overA: false });
  }
}

export function trayFront(t) {
  block(t.x1, t.y2 - WALL, t.x2, t.y2, 1, WALL_H, { width: 1.1 });
  block(t.x2 - WALL, t.y1, t.x2, t.y2, 1, WALL_H, { width: 1.1 });
}
```

Delete `site/ink/components/dock.js` (`git rm site/ink/components/dock.js`).

- [ ] **Step 5: The PR rides to the belt's end and drops in**

In `site/ink/sim.js`, add `BELTS` and `TRAY` to the import from `./layout.js` and remove `GRID` from it. Add
`dropFrom: null,` to `initialPipeline()`. Replace `case 'SHIPPING_OUT': { … }` with:

```js
    case 'SHIPPING_OUT': {
      // Ride the last belt to its end, then tip into the tray.
      const end = BELTS[5].end - 0.1;
      p.featurePos.gy = Math.min(end, p.featurePos.gy + 0.055);
      if (p.featurePos.gy >= end) {
        p.timer = 0;
        p.dropFrom = { gy: end, gz: p.featurePos.gz };
        p.state = 'DROPPING';
      }
      break;
    }

    case 'DROPPING': {
      // A short hop over the tray's wall, landing on top of the pile.
      p.timer++;
      const t = Math.min(1, p.timer / 28);
      const land = 1 + Math.min(world.merged, TRAY.pileMax - 1) * TRAY.step;
      const middle = (TRAY.y1 + TRAY.y2) / 2;
      p.featurePos.gy = p.dropFrom.gy + (middle - p.dropFrom.gy) * t;
      p.featurePos.gz = p.dropFrom.gz + (land - p.dropFrom.gz) * t + Math.sin(Math.PI * t) * 4;
      if (t < 1) break;
      world.merged++;
      p.featureVisible = false;
      p.currentIssue = null;
      insp.statusIcon = null;
      p.state = 'DISPATCH_PICK';
      break;
    }
```

In `site/ink/components/items.js` `feature`, add `'DROPPING'` to the `passed` condition:
`(pipeline.state === 'QA_PASS_HOLD' || pipeline.state === 'SHIPPING_OUT' || pipeline.state === 'DROPPING')`.

- [ ] **Step 6: Draw the tray, and remove the gate from the scene**

In `site/ink/scene.js`:
- replace the `dock.js` import with `import { trayBack, trayFront, trayPile } from './components/tray.js';`;
- in the `layout.js` import, remove `DOCK` and `SHIP_BIN` and add `TRAY`;
- replace the arches block with:

```js
// The scanner arch over the last belt is drawn in two parts with the belt between them (far leg, belt, near leg
// and beam), and always from the same pencil seed, so a redraw over a moving PR matches the cached one.
const SCAN = scannerArch(SCANNER);
const drawScanner = () => withSeed(70001, () => scanner(SCANNER));
const LAST_BELT = BELTS[5];
```

- in `OVERLAYS`, delete `'gate-near'` and `'gate-full'`, and in `'scan-near'`/`'scan-full'` replace
  `ARCHES[0].draw` with `drawScanner`;
- in `drawObjects`, replace the two `for (const a of ARCHES) …` lines with
  `clipOutside(archNear(SCAN), drawScanner);` before `beltRun(LAST_BELT)` and
  `clipInside(archNear(SCAN), drawScanner);` after it, and replace `shipBinBack(SHIP_BIN);` with `trayBack(TRAY);`;
- in `drawLive`, replace `shipBinFront(SHIP_BIN, world.merged);` with `trayPile(TRAY, world.merged);`, and add
  `trayFront(TRAY);` right after `for (const e of entities) e.draw();`;
- in the arch-overlay loop in `drawLive`, change the list to just `[['scan', SCAN]]`.

- [ ] **Step 7: Remove the gate from the study page**

In `site/ink/study.js`: delete the `gate: { … },` entry, the `import { dockGate, gateArch } from './components/dock.js';`
line, and `DOCK` from the `layout.js` import. In `site/rack.html`, delete
`<option value="gate">Hazard gate</option>`.

Run: `grep -rn "dock\|DOCK\|SHIP_BIN\|shipBin\|gateArch" site/`
Expected: no output.

- [ ] **Step 8: Run the tests**

Run: `npm test && npm run typecheck && npm run lint`
Expected: all pass.

- [ ] **Step 9: Check it in the browser**

Run: `cd .context/review && node check.mjs t8 1440 900` and a second run after it so the tray holds two PRs.
Expected: no striped gate; the last belt stops at the tray; in `#104 READY` the PR rides to the end, hops over the
tray's back wall and lands inside it; the tray's front walls hide its lower half; after it lands, one paper box
with a tick sits in the tray. Also open `<server>/rack.html` and check the element list has no hazard gate and the
page has no errors in the console.

- [ ] **Step 10: Commit**

```bash
git add -A site/ink site/rack.html tests/ink.test.ts
git commit -m "End the ink factory's line at a tray that ready PRs drop into, and remove the hazard gate

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 9: The issue is a sheet of paper that folds into the PR box

**Files:**
- Modify: `site/ink/components/items.js`, `bin.js`, `crane.js`, `ghost.js`
- Modify: `site/ink/layout.js` (`binSlot`, `GRIP`)
- Modify: `site/ink/sim.js`
- Modify: `site/ink/scene.js`
- Test: `tests/ink.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `tests/ink.test.ts`:

```ts
test('the issue stays a sheet while it is built, then folds into the PR box', () => {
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
```

- [ ] **Step 2: Run it to see it fail**

Run: `node --no-warnings --test tests/ink.test.ts`
Expected: FAIL with "a sheet, not a box, while building".

- [ ] **Step 3: The sheet, the pinned blueprint and the fold**

In `site/ink/components/items.js`, change the imports to:

```js
import { block, iso, onFloor } from '../iso.js';
import { curve, dot, fill, line, orange, PAPER, roundRect, tone } from '../pencil.js';
```

Replace `cartridge` and `crate` with:

```js
// An issue: a sheet of paper with a couple of lines of text and an orange tag on one corner.
export function issueSheet(gx, gy, gz) {
  const hx = 0.34;
  const hy = 0.24;
  block(gx - hx, gy - hy, gx + hx, gy + hy, gz, 0.8, { fill: PAPER, width: 0.9, shade: 0.1 });
  const top = onFloor(gz + 0.8);
  line(top(gx - hx + 0.1, gy - 0.06), top(gx + hx - 0.16, gy - 0.06), 0.5, 0.6, { single: true });
  line(top(gx - hx + 0.1, gy + 0.06), top(gx + hx - 0.3, gy + 0.06), 0.5, 0.6, { single: true });
  fill([top(gx + hx - 0.16, gy - hy), top(gx + hx, gy - hy), top(gx + hx, gy - hy + 0.16)], orange());
}

// The issue on the line, with the planner's blueprint pinned across one corner once it has one.
export function crate(pipeline) {
  const { gx, gy, gz } = pipeline.cratePos;
  issueSheet(gx, gy, gz);
  if (!pipeline.hasBlueprint) return;
  const z = gz + 0.8;
  block(gx - 0.3, gy - 0.02, gx + 0.06, gy + 0.22, z, 0.3, { fill: PAPER, width: 0.6, shade: 0 });
  const top = onFloor(z + 0.3);
  for (const v of [0.05, 0.12, 0.19]) line(top(gx - 0.27, gy + v), top(gx + 0.03, gy + v), 0.4, 0.5, { single: true });
  for (const u of [-0.2, -0.1]) line(top(gx + u, gy + 0.01), top(gx + u, gy + 0.21), 0.4, 0.5, { single: true });
  dot(top(gx - 0.26, gy + 0.02), 1.3, tone(0.9), 0);
}

// The sheet folding up into the PR box at the end of building. pipeline.foldT runs from 0 to 1.
export function folding(pipeline) {
  const { gx, gy, gz } = pipeline.cratePos;
  const t = pipeline.foldT;
  const hx = 0.34 + (0.42 - 0.34) * t;
  const hy = 0.24 + (0.42 - 0.24) * t;
  const h = 0.8 + (5 - 0.8) * t;
  block(gx - hx, gy - hy, gx + hx, gy + hy, gz, h, { fill: t < 0.5 ? PAPER : orange(), width: 1, shade: 0.18 });
}
```

In `feature`, change `} else if (pipeline.state === 'BUILDING' || pipeline.state === 'REBUILDING') {` to
`} else if (pipeline.state === 'REBUILDING') {` (the box only exists while rebuilding now).

Remove any import that `npm run lint` now reports as unused.

- [ ] **Step 4: Sheets in the bin and in the claw**

In `site/ink/layout.js`, add after `CLAW_DROP`:

```js
export const GRIP = 1.4; // the claw holds a sheet with its base this far above the bottom of the fingers' drop
```

and change `binSlot`'s return to `return { x: 7.95 + col * 0.94, y: 1.66 + row * 0.44, z: 3.2 + layer * 0.9 };`.

In `site/ink/components/bin.js`, change the `cartridge` import to `import { issueSheet } from './items.js';` and in
`binContents` call `issueSheet(at.x, at.y, at.z);`.

In `site/ink/components/crane.js`, change the `cartridge` import to `issueSheet`, add `GRIP` to the `layout.js`
import, and in `gripper`:
- replace `const open = carrying ? 0 : 0.08;` and `const spread = 0.44 + open;` with
  `const spread = carrying ? 0.38 : 0.46; // finger centre from the wrist; a sheet is 0.68 long, so closed tips reach under it`;
- replace the `cartridge(…)` call with `if (carrying) issueSheet(wrist.x, wrist.y, z - CLAW_DROP - GRIP);`.

In `site/ink/sim.js`, add `GRIP` and `PAD` (if not already) to the `layout.js` import, and:
- in `GRAB_LOWER`, change the target height to `top.z + GRIP + CLAW_DROP`;
- in `DROP_LOWER`, change the target height to `3 + GRIP + CLAW_DROP`.

Run: `grep -rn cartridge site/`
Expected: no output.

- [ ] **Step 5: The sheet is built on the pad, then folds**

In `site/ink/sim.js`, add `foldT: 0,` to `initialPipeline()`. Replace the `else { … }` branch of
`BELT_TO_IMPLEMENTER` with:

```js
      } else {
        p.cratePos = { gx: PAD.x, gy: PAD.y, gz: 4 };
        p.buildProgress = 0;
        p.isRevertCycle = false;
        p.state = 'BUILDING';
        status(`#${p.currentIssue.id} BUILDING`, 'go');
      }
```

In `BUILDING`/`REBUILDING`, replace the `if (p.buildProgress >= 100) { … }` block with:

```js
        if (p.buildProgress >= 100) {
          p.buildProgress = 100;
          build.tool = 'NONE';
          if (p.state === 'REBUILDING') {
            p.state = 'MOVE_TO_QA';
            status(`#${p.currentIssue.id} BUILDER → CI + REVIEW`, 'go');
          } else {
            p.timer = 0;
            p.foldT = 0;
            p.state = 'FOLDING';
          }
        }
```

Add a new case after it:

```js
    case 'FOLDING': {
      // The sheet folds up into the PR box, with a burst of ink ticks when it closes.
      p.timer++;
      p.foldT = Math.min(1, p.timer / 24);
      if (p.foldT < 1) break;
      p.crateVisible = false;
      p.hasBlueprint = false;
      p.featureVisible = true;
      p.featurePos = { gx: PAD.x, gy: PAD.y, gz: 4 };
      spawnIsoParticles(PAD.x, PAD.y, 10, 18, { speed: 1.2, gravity: 0.06, life: 22 });
      p.state = 'MOVE_TO_QA';
      status(`#${p.currentIssue.id} BUILDER → CI + REVIEW`, 'go');
      break;
    }
```

- [ ] **Step 6: Draw the fold, and face the sheet while building**

In `site/ink/scene.js`, add `folding` to the `items.js` import, and in `drawLive` change the crate entity's draw to:

```js
draw: () => moving(iso(c.gx, c.gy), 20, () => (pipeline.state === 'FOLDING' ? folding(pipeline) : crate(pipeline)))
```

In `site/ink/components/ghost.js`, replace the two facing blocks (the one for builder/inspector and the one for
the planner) with:

```js
  // Ghosts at work turn to face the thing they're working on.
  const work = pipeline.featureVisible ? pipeline.featurePos : pipeline.crateVisible ? pipeline.cratePos : null;
  if (busy && work && kind !== 'dispatcher') {
    const w = iso(work.gx, work.gy, 0);
    f = w.x < p.x ? -1 : 1;
  }
```

- [ ] **Step 7: Run the tests**

Run: `npm test && npm run typecheck && npm run lint`
Expected: all pass. The status test from Task 2 still passes unchanged.

- [ ] **Step 8: Check it in the browser**

Run: `cd .context/review && node check.mjs t9 1440 900 --bug`, and also screenshot the fold itself:
`node check.mjs t9-fold 1440 900` then look at the frame just after `#104 BUILDING` and the first
`BUILDER → CI + REVIEW` frame.
Expected: sheets with orange corner tags in the bin; the claw holds a sheet with its finger tips under it; a sheet
rides to the planner; after planning a blueprint corner with a pin sits on it; the builder works on the sheet on
the pad; then an orange box stands on the pad with a burst of ink ticks; the fix loop carries the box, not a sheet.

- [ ] **Step 9: Commit**

```bash
git add site/ink tests/ink.test.ts
git commit -m "Show the issue as a sheet of paper that folds into the PR box when it's built

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 10: The belt carrying the work moves, and only its chevrons are orange

**Files:**
- Modify: `site/ink/components/belt.js`
- Modify: `site/ink/sim.js` (`BELT_SPEED`, `activeBelt`)
- Modify: `site/ink/scene.js`
- Test: `tests/ink.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `tests/ink.test.ts`:

```ts
test('only the belt carrying the work is active, and only while it moves', () => {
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
  only('MOVE_TO_QA', [2, 3, 4, 5]);
  only('SHIPPING_OUT', [5]);
  for (const still of ['PLANNING', 'BUILDING', 'FOLDING', 'INSPECTING', 'QA_PASS_HOLD', 'DROPPING']) {
    assert.deepEqual([...(byState.get(still) ?? [])], [-1], `${still} should run no belt`);
  }
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `node --no-warnings --test tests/ink.test.ts`
Expected: FAIL. `sim.activeBelt is not a function`.

- [ ] **Step 3: One belt speed, and `activeBelt`**

In `site/ink/sim.js`, add `beltAt` to the `layout.js` import, and add after `spawnIsoParticles`:

```js
// How far things ride a belt per frame. The live belt scrolls at the same speed, so its slats move with them.
export const BELT_SPEED = 0.045;
const RIDING = new Set(['BELT_TO_PLANNER', 'BELT_TO_IMPLEMENTER', 'MOVE_TO_QA', 'SHIPPING_OUT']);

// The belt carrying the issue or PR right now, as an index into BELTS, or -1.
export function activeBelt() {
  if (!RIDING.has(pipeline.state)) return -1;
  const at = pipeline.featureVisible ? pipeline.featurePos : pipeline.cratePos;
  return beltAt(at.gx, at.gy);
}
```

Replace the belt step sizes with `BELT_SPEED`: `0.042` in `BELT_TO_PLANNER`, the four `0.045`s in
`BELT_TO_IMPLEMENTER` and `MOVE_TO_QA`, and `0.055` in `SHIPPING_OUT`. (The fix route's `0.055` stays; it is not on a
belt.)

- [ ] **Step 4: Split the belt's surface out of `beltRun`**

In `site/ink/components/belt.js`, add `INK` to the `pencil.js` import, and replace `beltRun` with:

```js
// Slats stop short of the near rail: on screen the rail's inner face stands over that strip, and a live redraw of
// the surface (see beltClip) must not paint over the rail.
const SLAT_ACROSS = [-0.38, 0.2];
const CLIP_ACROSS = [-0.4, 0.23];

const project = (b) => (along, across, z) => (b.alongY ? iso(b.center + across, along, z) : iso(along, b.center + across, z));

// The part of the belt's top a live redraw may paint over.
export function beltClip(b) {
  const P = project(b);
  return [P(b.start, CLIP_ACROSS[0], BELT_TOP), P(b.end, CLIP_ACROSS[0], BELT_TOP), P(b.end, CLIP_ACROSS[1], BELT_TOP), P(b.start, CLIP_ACROSS[1], BELT_TOP)];
}

// Slats and direction chevrons. An idle belt is still and its chevrons are faint ink. An active one (carrying the
// work) is repainted every frame: its slats and chevrons scroll by `offset` grid units and the chevrons are orange.
export function beltSurface(b, o = {}) {
  const { start, end, dir, chevrons } = b;
  const P = project(b);
  const z = BELT_TOP;
  const offset = o.active ? (o.offset ?? 0) * dir : 0;
  if (o.active) {
    const clip = beltClip(b);
    fill(clip, PAPER);
    fill(clip, tone(0.04));
  }
  const gap = 0.28;
  const shift = ((offset % gap) + gap) % gap;
  for (let u = start + 0.15 + shift - gap; u < end - 0.05; u += gap) {
    if (u < start + 0.05) continue;
    line(P(u, SLAT_ACROSS[0], z), P(u, SLAT_ACROSS[1], z), 0.5, 0.4, { single: true });
  }
  const mid = (start + end) / 2;
  const span = Math.max(0.01, end - start - 0.6);
  for (let n = 0; n < chevrons; n++) {
    let u = mid + (n - (chevrons - 1) / 2) * 0.5;
    if (o.active) u = start + 0.3 + ((((u - start - 0.3 + offset) % span) + span) % span);
    const tip = u + dir * 0.17;
    const back = u - dir * 0.17;
    lines([P(back, -0.28, z + 0.2), P(tip, -0.08, z + 0.2), P(back, 0.12, z + 0.2)], o.active ? 2.4 : 1.6, o.active ? 0.95 : 0.5, false, {
      color: o.active ? ORANGE : INK,
      single: true
    });
  }
}

// One straight run. alongY: runs along y at x = center, otherwise along x at y = center. dir: +1 or -1.
export function beltRun(b) {
  const { alongY, start, end, center } = b;
  const half = 0.5;
  const P = project(b);
  const box = (u1, v1, u2, v2, z0, h, o) =>
    alongY ? block(center + v1, u1, center + v2, u2, z0, h, o) : block(u1, center + v1, u2, center + v2, z0, h, o);
  if (alongY) contactShadow(center - half, start, center + half, end, 0.55);
  else contactShadow(start, center - half, end, center + half, 0.55);

  // Legs in pairs, then the frame on top of them.
  for (let u = start + 0.35; u < end - 0.2; u += 1.6) {
    box(u, -half + 0.06, u + 0.14, -half + 0.2, 0, 3, { width: 0.8 });
    box(u, half - 0.2, u + 0.14, half - 0.06, 0, 3, { width: 0.8 });
  }
  box(start, -half, end, half, 3, BELT_TOP - 3 - 0.2, { width: 1, shade: 0.14 });

  // The belt surface, then the rails either side.
  const surface = [P(start, -half + 0.1, BELT_TOP), P(end, -half + 0.1, BELT_TOP), P(end, half - 0.1, BELT_TOP), P(start, half - 0.1, BELT_TOP)];
  fill(surface, tone(0.04));
  beltSurface(b);
  box(start, -half, end, -half + 0.1, BELT_TOP - 0.2, 1.4, { width: 0.8, shade: 0.1 });
  box(start, half - 0.1, end, half, BELT_TOP - 0.2, 1.4, { width: 0.8, shade: 0.1 });

  // Rivets along the frame face that looks at the viewer.
  for (let u = start + 0.25; u < end - 0.1; u += 0.32) dot(P(u, half, 4.1), 0.75, PAPER, 0.45);
}
```

- [ ] **Step 5: Repaint the active belt every frame**

In `site/ink/scene.js`, add `beltClip, beltSurface` to the `belt.js` import and `clipTo` to the `pencil.js` import.
At the start of `drawLive`, after `const tick = world.tick;`, add:

```js
  // The belt carrying the work scrolls, with orange chevrons. Anything that stands in front of it is put back
  // afterwards: the planner's corner belt overlay re-runs this, and the scanner's near leg is added below.
  const active = sim.activeBelt();
  const liveBelt = () => {
    if (active < 0) return;
    const b = BELTS[active];
    clipTo(beltClip(b), () => beltSurface(b, { active: true, offset: tick * sim.BELT_SPEED }));
  };
  liveBelt();
```

In the planner entity's draw, change
`if (kind === 'planner' && plannerBehindBelt(a)) opts.overlay('corner-belt');` to:

```js
      if (kind === 'planner' && plannerBehindBelt(a)) {
        opts.overlay('corner-belt');
        if (active === 1) liveBelt();
      }
```

Before `if (shown.has('scan-full')) shown.delete('scan-near');`, add
`if (active === BELTS.indexOf(LAST_BELT)) shown.add('scan-near');`.

- [ ] **Step 6: Run the tests**

Run: `npm test && npm run typecheck && npm run lint`
Expected: all pass.

- [ ] **Step 7: Check it in the browser**

Run: `cd .context/review && node check.mjs t10 1440 900`, then open the page in a browser and watch one issue
go through, since motion doesn't show in single frames.
Expected:
- idle belts show faint ink chevrons; only the belt under the issue or PR shows orange chevrons;
- the active belt's slats and chevrons move in the direction of travel at the item's speed;
- the near rail of the active belt is intact (no paper strip painted over it), and there is no visible seam
  between the repainted part and the rest of the belt;
- under the scanner, the arch's near leg and beam stay in front of the moving belt;
- while the planner walks home behind the corner belt, the belt still covers its feet and still scrolls.

- [ ] **Step 8: Commit**

```bash
git add site/ink tests/ink.test.ts
git commit -m "Move the belt that carries the work, with the only orange chevrons on the floor

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 11: Orange follows the work everywhere else

**Files:**
- Modify: `site/ink/components/belt.js` (pad, corner controller)
- Modify: `site/ink/components/bin.js`, `furnace.js`, `terminal.js`, `room.js`, `scanner.js`
- Modify: `site/ink/components/effects.js` (`TALKING`)
- Modify: `site/ink/scene.js` (`drawFloor`, new `drawLiveFloor`)
- Modify: `site/ink/main.js` (`frame`)
- Test: `tests/ink.test.ts`

- [ ] **Step 1: Write the failing test**

Add `import { TALKING } from '../site/ink/components/effects.js';` to `tests/ink.test.ts` and append:

```ts
test('the hand-over line shows only while work travels from one ghost to the next', () => {
  assert.deepEqual(Object.keys(TALKING).sort(), ['BELT_TO_IMPLEMENTER', 'BELT_TO_PLANNER', 'MOVE_TO_QA', 'REVERTING_TO_BUILDER']);
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `node --no-warnings --test tests/ink.test.ts`
Expected: FAIL. `TALKING` is not exported.

- [ ] **Step 3: Hand-over line only while work travels**

In `site/ink/components/effects.js`, replace `const TALKING = { … };` with:

```js
// Who hands the work to whom while it travels between them. The line is drawn only then.
export const TALKING = {
  BELT_TO_PLANNER: ['dispatcher', 'planner'],
  BELT_TO_IMPLEMENTER: ['planner', 'builder'],
  MOVE_TO_QA: ['builder', 'inspector'],
  REVERTING_TO_BUILDER: ['inspector', 'builder']
};
```

- [ ] **Step 4: Static parts in ink**

Make these exact edits:
- `belt.js` `cornerController`: `fill(cap, du < 0 && dv < 0 ? orange() : tone(0.1));` → `fill(cap, tone(du < 0 && dv < 0 ? 0.5 : 0.1));`
- `belt.js` `assemblyPad`: in the `dashed(…)` call, `orange(0.9)` → `tone(0.45)`
- `bin.js` `binFront`: `dot(front(1.45 - fu(1.5), 8.8), 1.3, orange(), 0.5);` → `dot(front(1.45 - fu(1.5), 8.8), 1.3, PAPER, 0.5);`
- `furnace.js`: `dot(front(gu - fu(2.4), 5.6), 1.3, orange(), 0.6);` → `… PAPER, 0.6);` and `fill(mouth, orange());` → `fill(mouth, tone(0.55));`
- `terminal.js`: `dot(trace[trace.length - 1], 1.4, orange(), 0);` → `dot(trace[trace.length - 1], 1.4, PAPER, 0);`
- `room.js` `planningBoard`: `k === 1 ? orange() : PAPER` → `PAPER`
- `scanner.js` `machinery`: `dot(…, 1.2, orange(), 0.5);` → `… PAPER, 0.5);`, and in `scanner` the side panel's
  `dot(side(depth / 2, 17.4), 1.2, orange(), 0.5);` → `… PAPER, 0.5);`
- `scanner.js` `scanBeam`: after `fill(lens, tone(0.6));` add `if (!inspecting) return; // the beam shows only while scanning`.
  Then simplify: `const strength = 0.6 + Math.sin(tick * 0.3) * 0.25;`, and delete the later `if (!inspecting) return;`.

Remove each `orange` import that is no longer used (`npm run lint` lists them).

- [ ] **Step 5: The fix path only during a fix**

In `site/ink/scene.js`: delete `fixLoop(FIX_LOOP);` from `drawFloor`, and add after `drawFloor`:

```js
// Floor markings that come and go, drawn every frame between the floor and the objects standing on it: the fix
// path, only while a PR is being sent back.
export function drawLiveFloor(sim) {
  const s = sim.pipeline.state;
  if (s === 'QA_FAIL_HOLD' || s === 'REVERTING_TO_BUILDER') fixLoop(FIX_LOOP);
}
```

In `site/ink/main.js`, import `drawLiveFloor` from `./scene.js`, and in `frame()` replace
`if (hoveredZone) hoverZone(hoveredZone, sim.world.tick);` with:

```js
  drawLiveFloor(sim);
  if (hoveredZone) hoverZone(hoveredZone, sim.world.tick);
```

- [ ] **Step 6: Run the tests**

Run: `npm test && npm run typecheck && npm run lint`
Expected: all pass.

- [ ] **Step 7: Check it in the browser**

Run: `cd .context/review && node check.mjs t11 1440 900 --bug`
Expected, frame by frame, the only orange things are: the issue's tag, the bin's tags, the PR box, the active
belt's chevrons, the hand-over line while work travels, the torch flame and sparks while welding, the scan beam
while scanning, the cross over the inspector, and the fix path during `CHANGES REQUESTED`/`FIXING` (until the PR
reaches the pad). In `PLANNING`, `BUILDING` and `#104 READY` there is no hand-over line. The hover highlight stays
orange (it is the visitor's own action).

- [ ] **Step 8: Commit**

```bash
git add site/ink tests/ink.test.ts
git commit -m "Keep orange for the work in motion, and show the fix path only during a fix

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 12: The crane crosses the viewer's line of sight at full stretch

When the arm points straight at the viewer (45° between +x and +y) its plane is seen edge-on and the two links
fold onto one line, which reads as a broken column. The swing path now crosses that direction with the arm
stretched straight, where it reads as one bar.

**Files:**
- Modify: `site/ink/components/crane.js` (`armPose`)
- Modify: `site/ink/layout.js` (`SWING_FRONT`)
- Test: `tests/ink.test.ts`

- [ ] **Step 1: Write the failing test**

Add `import { armPose } from '../site/ink/components/crane.js';` and `binSlot, CRANE_HOVER_Z, CRANE_REST,
CRANE_SHOULDER, SWING_FRONT` (to the `layout.js` import) in `tests/ink.test.ts`, and append:

```ts
test('the crane arm never folds while it points straight at the viewer', () => {
  const S = CRANE_SHOULDER;
  const stops: Pt[] = [CRANE_REST, ...SWING_FRONT, binSlot(0)];
  for (let i = 0; i + 1 < stops.length; i++) {
    const a = stops[i]!;
    const b = stops[i + 1]!;
    for (let k = 0; k <= 50; k++) {
      const t = k / 50;
      const wrist = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: CRANE_HOVER_Z };
      const deg = (Math.atan2(wrist.y - S.y, wrist.x - S.x) * 180) / Math.PI;
      if (Math.abs(deg - 45) >= 12) continue;
      const { bend } = armPose(wrist, S);
      assert.ok(bend < 0.5, `folded (bend ${bend.toFixed(2)}) at ${deg.toFixed(0)}°, wrist ${wrist.x.toFixed(2)}, ${wrist.y.toFixed(2)}`);
    }
  }
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `node --no-warnings --test tests/ink.test.ts`
Expected: FAIL. `armPose` is not exported.

- [ ] **Step 3: Extract `armPose`**

In `site/ink/components/crane.js`, add before `craneArm`:

```js
// Where the arm's joints are for a wrist position: two equal links in the vertical plane through shoulder and
// wrist, the elbow bent upward. bend is how far the elbow rises off the straight line (0 when fully stretched).
export function armPose(wrist, shoulderAt) {
  const S = v3(shoulderAt.x, shoulderAt.y, shoulderAt.z / HZ);
  const Wr = v3(wrist.x, wrist.y, wrist.z / HZ);
  const flat = Math.hypot(Wr.x - S.x, Wr.y - S.y);
  const h = flat > 1e-6 ? v3((Wr.x - S.x) / flat, (Wr.y - S.y) / flat, 0) : v3(1, 0, 0);
  const rise = Wr.z - S.z;
  const reach = Math.hypot(flat, rise);
  const bend = reach >= 2 * LINK ? 0 : Math.sqrt(LINK * LINK - (reach / 2) ** 2);
  const along = reach > 0 ? flat / 2 - (rise / reach) * bend : 0;
  const up = S.z + rise / 2 + (reach > 0 ? (flat / reach) * bend : bend);
  const E = v3(S.x + h.x * along, S.y + h.y * along, up);
  const axis = v3(-h.y, h.x, 0); // the joints turn about this horizontal axis
  return { S, E, Wr, axis, bend };
}
```

In `craneArm`, replace everything from `const S = v3(…)` down to and including `const axis = v3(-h.y, h.x, 0); …`
with `const { S, E, Wr, axis } = armPose(crane, shoulderAt);`.

- [ ] **Step 4: Run it to see the path fail**

Run: `node --no-warnings --test tests/ink.test.ts`
Expected: FAIL with `folded (bend 2.…) at 45°` near the old stop `(7.2, 3.9)`.

- [ ] **Step 5: The new swing path**

In `site/ink/layout.js`, replace `SWING_FRONT` and its comment with:

```js
// The crane swings round the open floor in front of its base, never over its own shoulder. Pointing straight at
// the viewer (45° between +x and +y) the arm is seen edge-on, so it crosses that direction stretched out on an arc
// of radius ~4.95 (links are 2.5 each), where it reads as one straight bar. tests/ink.test.ts checks this.
export const SWING_FRONT = [
  { x: 3.7, y: 3.9 },
  { x: 5.45, y: 4.55 },
  { x: 7.9, y: 6.4 },
  { x: 8.92, y: 5.62 },
  { x: 9.71, y: 4.6 }
];
```

- [ ] **Step 6: Run the tests**

Run: `npm test && npm run typecheck && npm run lint`
Expected: all pass.

- [ ] **Step 7: Check it in the browser**

Watch one full crane cycle (open the page, or run `check.mjs` and look at the `#104 QUEUED` frame plus extra frames
taken during the swing by running `node check.mjs t12 1440 900` twice). Also open `<server>/rack.html`, choose the
robot arm, and step through its poses.
Expected: the arm never shows as an upright column of offset segments; crossing toward the viewer it is a straight
bar; the gripper never passes through the bin's walls or the router ghost's head. If the reach looks too dramatic,
reduce the arc radius in steps of 0.1 — the test fails below about 4.85, which marks the limit.

- [ ] **Step 8: Commit**

```bash
git add site/ink tests/ink.test.ts
git commit -m "Swing the crane past the viewer at full stretch, so the arm never folds into a column

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 13: Smoke drifts away from the corner belt

**Files:**
- Modify: `site/ink/sim.js` (smoke)
- Test: `tests/ink.test.ts`

- [ ] **Step 1: Write the failing test**

Add `import { boxHull } from '../site/ink/iso.js';` and `CORNER_CONTROLLER` (to the `layout.js` import) in
`tests/ink.test.ts`, and append:

```ts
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
```

- [ ] **Step 2: Run it to see it fail**

Run: `node --no-warnings --test tests/ink.test.ts`
Expected: FAIL with `smoke at …` over the corner controller.

- [ ] **Step 3: Change the drift**

In `site/ink/sim.js`, in the furnace block of `update()`, change the new puff's velocity to
`vx: -0.42 - Math.random() * 0.12, vy: -0.16 - Math.random() * 0.08` (toward the left wall, low), and in the puff
loop change `s.alpha -= 0.0065;` to `s.alpha -= 0.009;` (fades sooner). Update the comment above the block to
`// Furnace chimney: slow ink puffs that drift toward the left wall, clear of the corner belt.`

- [ ] **Step 4: Run the tests**

Run: `npm test && npm run typecheck && npm run lint`
Expected: all pass. If the test still fails at the bottom edge of the controller, make `vy` less steep in steps of
0.02 until it passes.

- [ ] **Step 5: Check it in the browser**

Run: `cd .context/review && node check.mjs t13 1440 900`
Expected: in the `#104 PLANNING` frame the smoke rings drift left, low over the floor, and none cross the corner
controller, the belts or the issue.

- [ ] **Step 6: Commit**

```bash
git add site/ink/sim.js tests/ink.test.ts
git commit -m "Send the furnace smoke toward the left wall, clear of the corner belt

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 14: Click the bin to queue an issue, the scanner to arm a bug

**Files:**
- Modify: `site/ink/main.js`
- Modify: `site/ink/layout.js` (`ZONES` intake bounds)
- Modify: `site/ink/components/scanner.js` (`armedLight`)
- Modify: `site/ink/scene.js`
- Modify: `site/ink.html` (tooltip action line)

- [ ] **Step 1: The armed light**

In `site/ink/components/scanner.js`, add:

```js
// The status light on the housing's side, orange while a bug is armed for the next review. Drawn every frame.
export function armedLight(s, on) {
  if (!on) return;
  const side = faceX(x2Of(s), s.y2);
  dot(side((s.y2 - s.y1) / 2, 17.4), 1.6, orange(), 0.6);
}
```

(Keep `orange` imported in `scanner.js` — `scanBeam` uses it.) In `site/ink/scene.js`, import `armedLight` and, in
`drawLive`, call `armedLight(SCANNER, world.bugArmed);` just before `// Agents and the things on the belts…`.

- [ ] **Step 2: The bin's hover zone covers the bin**

In `site/ink/layout.js` `ZONES`, change the `intake` zone to `gx1: 1, gy1: 1, gx2: 10, gy2: 5`.

- [ ] **Step 3: The tooltip's action line**

In `site/ink.html`, add `<p id="tt-action"></p>` after `<p id="tt-desc"></p>`, and to the style block:

```css
    #tt-action { margin: 6px 0 0; font-size: 12px; font-weight: 700; color: var(--orange-dark); }
    #tt-action:empty { display: none; }
```

- [ ] **Step 4: Hit-testing the controls**

In `site/ink/main.js`, add imports:

```js
import { scannerArch } from './components/scanner.js';
import { boxHull, screenToIso } from './iso.js';
import { BIN, SCANNER, ZONES } from './layout.js';
```

(merge with the existing `iso.js` and `layout.js` imports). After `toggleBug`, add:

```js
// The bin and the scanner are buttons: their screen outlines, the zone each explains, and what a click does.
const SCAN_ARCH = scannerArch(SCANNER);
const CONTROLS = [
  {
    hull: boxHull(BIN.x1, BIN.y1, BIN.x2, BIN.y2, 0, BIN.h),
    zone: 'intake',
    action: () => 'Click to queue an issue.',
    run: queueIssue
  },
  {
    hull: boxHull(SCAN_ARCH.x1, SCAN_ARCH.y1, SCAN_ARCH.x2, SCAN_ARCH.y2, 0, SCAN_ARCH.h),
    zone: 'qa',
    action: () =>
      sim.world.bugArmed
        ? 'Bug armed: the reviewer will request changes on the next PR. Click to disarm.'
        : 'Click to make the reviewer request changes on the next PR.',
    run: toggleBug
  }
];

function insidePoly(p, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i];
    const b = poly[j];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}
const controlAt = (w) => CONTROLS.find((c) => insidePoly(w, c.hull)) || null;
```

Replace the body of the `mousemove` handler after the `if (drag) { … }` block with:

```js
  const w = toWorld(p.x, p.y);
  const control = controlAt(w);
  const g = screenToIso(w.x, w.y);
  hoveredZone = control
    ? ZONES.find((z) => z.id === control.zone)
    : ZONES.find((z) => g.gx >= z.gx1 && g.gx <= z.gx2 && g.gy >= z.gy1 && g.gy <= z.gy2) || null;
  showTooltip(control);
  canvas.style.cursor = control ? 'pointer' : settings.zoom > 1 ? 'grab' : hoveredZone ? 'help' : 'default';
```

and add, above the handler:

```js
function showTooltip(control) {
  if (!hoveredZone) {
    tooltip.classList.add('hidden');
    return;
  }
  tooltip.classList.remove('hidden');
  $('tt-title').textContent = hoveredZone.title;
  $('tt-badge').textContent = hoveredZone.badge;
  $('tt-desc').textContent = hoveredZone.desc;
  $('tt-action').textContent = control ? control.action() : '';
}

canvas.addEventListener('click', (e) => {
  const p = canvasPoint(e);
  const control = controlAt(toWorld(p.x, p.y));
  if (!control) return;
  control.run();
  showTooltip(control);
});
```

If `screenToIso` is already imported, don't import it twice.

- [ ] **Step 5: Check it in the browser**

With the dev server running, open the page in a browser and:
- hover the bin: pointer cursor; tooltip "Router" with the line "Click to queue an issue."; click: a sheet is
  added to the bin and ink ticks burst from it; four waiting is the limit;
- hover the scanner: pointer cursor; tooltip "CI + Review" with the arm line; click: the light on the housing's
  side turns orange and the line changes to "Bug armed…"; the next review requests changes and the light goes out;
- press Tab: the two hidden buttons appear in turn at the bottom left and work with Enter.

Run: `cd .context/review && node check.mjs t14 1440 900 --bug` — the statuses still include `CHANGES REQUESTED`.

- [ ] **Step 6: Run the checks and commit**

Run: `npm test && npm run typecheck && npm run lint` — all pass.

```bash
git add site/ink.html site/ink
git commit -m "Let visitors queue an issue by clicking the bin and arm a bug by clicking the scanner

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 15: README and the final check

**Files:**
- Modify: `README.md`

- [ ] **Step 1: Update the README's description of the ink page**

In `README.md`, in the paragraph about `site/ink.html`, after `Press D on the ink page for drawing options.` add:
` Click the bin to queue an issue and the scanner to make the next review request changes.`
and change nothing else.

- [ ] **Step 2: Run everything**

Run: `npm test && npm run typecheck && npm run lint`
Expected: all pass.

- [ ] **Step 3: The spec's checks, at every desktop size**

From `.context/review`:

```bash
for s in "1024 768" "1366 680" "1440 900" "1920 1080"; do set -- $s; node check.mjs final-$1 $1 $2 --bug; done
for x in 300 520 720 960 1100; do node check.mjs final-hover 1440 900 --hover=$x,500; done
```

Expected, for every size:
- `header left edges:` prints one number;
- statuses: `#104 QUEUED | #104 ROUTER → PLANNER | #104 PLANNING | #104 PLANNER → BUILDER | #104 BUILDING |
  #104 BUILDER → CI + REVIEW | #104 CI + REVIEW | #104 CHANGES REQUESTED | #104 FIXING | #104 READY | #105 QUEUED`
  (the second `BUILDER → CI + REVIEW` and `CI + REVIEW` are deduplicated by the script);
- no frame shows the legend, install bar or tooltip over the floor;
- the orange list from Task 11 holds in every frame;
- no ghost overlaps a machine it isn't using; the inspector's head is clear of the arch;
- the sheet frame and crop marks are inside the canvas and clear of the drawing.

- [ ] **Step 4: Commit**

```bash
git add README.md
git commit -m "Say in the README that the bin and the scanner are clickable

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```
