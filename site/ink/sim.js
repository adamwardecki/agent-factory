// The pipeline simulation: an issue is lifted from the bin, planned, built, checked and reviewed, and either
// loops back for fixes or ships. It only moves state; scene.js draws it.

import { CHIMNEY } from './components/furnace.js';
import { iso } from './iso.js';
import {
  BELT_DROP,
  BIN,
  BUILDER_SPOT,
  beltAt,
  binSlot,
  CLAW_DROP,
  CRANE_HOVER_Z,
  CRANE_REST,
  CRANE_SWING_RADIUS,
  CRANE_SWING_SPEED,
  craneAngle,
  craneRadius,
  FIX_LOOP,
  FURNACE,
  GRIP,
  INSPECTOR_SPOT,
  LAST_BELT,
  onSwing,
  PAD,
  PLANNER_SPOT,
  QA,
  ROUTER_SPOT,
  TRAY
} from './layout.js';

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

const initialCrane = () => ({ ...CRANE_REST, carrying: null, stage: 'TO_BIN' });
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

// Turns the crane about its column until the wrist points at `target`. It first draws the wrist in (or out) to
// CRANE_SWING_RADIUS, then turns keeping that reach (and so the arm's pose) and its height, clear of the router.
// The move out to the target is left to moveCrane. True once it points there.
function swingCrane(target) {
  const from = craneAngle(crane);
  const r = craneRadius(crane);
  if (Math.abs(r - CRANE_SWING_RADIUS) > 1e-9) {
    const p = onSwing(from, CRANE_SWING_RADIUS);
    moveCrane(p.x, p.y, CRANE_HOVER_Z);
    return false;
  }
  const to = craneAngle(target);
  const step = CRANE_SWING_SPEED / r;
  const a = Math.abs(to - from) <= step ? to : from + Math.sign(to - from) * step;
  Object.assign(crane, onSwing(a, r));
  crane.z += Math.max(-1, Math.min(1, CRANE_HOVER_Z - crane.z));
  return a === to && crane.z === CRANE_HOVER_Z;
}

// Short ink ticks thrown off by work, and furnace smoke. Both in unzoomed screen units.
export const particles = [];
export const smokePuffs = [];

// A burst of short strokes from a point in the scene (gx, gy, gz). orange: the share of strokes in orange (0 to 1).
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

// How far things ride a belt per frame. The live belt scrolls at the same speed, so its slats move with them.
export const BELT_SPEED = 0.045;
const RIDING = new Set(['BELT_TO_PLANNER', 'BELT_TO_IMPLEMENTER', 'MOVE_TO_QA', 'SHIPPING_OUT']);

// The belt carrying the issue or PR right now, as an index into BELTS, or -1.
export function activeBelt() {
  if (!RIDING.has(pipeline.state)) return -1;
  const at = pipeline.featureVisible ? pipeline.featurePos : pipeline.cratePos;
  return beltAt(at.gx, at.gy);
}

// The fix route: the corners of the fix path, then the pad.
const FIX_ROUTE = [...FIX_LOOP, [PAD.x, PAD.y]];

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
  featurePos: { gx: PAD.x, gy: PAD.y, gz: 4 },
  foldT: 0,
  featureVisible: false,
  fixLeg: 0,
  dropFrom: null
});
export const pipeline = initialPipeline();

const initialAgents = () => ({
  dispatcher: { gx: ROUTER_SPOT.home.x, gy: ROUTER_SPOT.home.y, homeGx: ROUTER_SPOT.home.x, homeGy: ROUTER_SPOT.home.y, facing: 1 },
  planner: { gx: PLANNER_SPOT.home.x, gy: PLANNER_SPOT.home.y, homeGx: PLANNER_SPOT.home.x, homeGy: PLANNER_SPOT.home.y, working: false, facing: 1 },
  builder: { gx: BUILDER_SPOT.home.x, gy: BUILDER_SPOT.home.y, homeGx: BUILDER_SPOT.home.x, homeGy: BUILDER_SPOT.home.y, tool: 'NONE', facing: 1 },
  inspector: {
    gx: INSPECTOR_SPOT.home.x,
    gy: INSPECTOR_SPOT.home.y,
    homeGx: INSPECTOR_SPOT.home.x,
    homeGy: INSPECTOR_SPOT.home.y,
    scanning: false,
    lens: 0, // 0: the magnifier held at the side; 1: held up to the eye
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

// The inspector's blinks at its verdict, as [from, to) frames of the hold: one slow blink when the PR is ready,
// three quick ones when it requests changes.
export const BLINKS = {
  QA_PASS_HOLD: [[10, 20]],
  QA_FAIL_HOLD: [
    [6, 12],
    [18, 24],
    [30, 36]
  ]
};
export const eyesClosed = (state, timer) => (BLINKS[state] ?? []).some(([from, to]) => timer >= from && timer < to);

export function update() {
  world.tick++;

  // Furnace chimney: slow ink puffs that drift toward the left wall, clear of the corner belt.
  if (world.tick % 22 === 0) {
    const fp = iso(FURNACE.x1 + (FURNACE.x2 - FURNACE.x1) / 2 + CHIMNEY.dx, FURNACE.y1 + (FURNACE.y2 - FURNACE.y1) / 2 + CHIMNEY.dy, CHIMNEY.top + 1);
    smokePuffs.push({ x: fp.x + (Math.random() * 6 - 3), y: fp.y, vx: -0.42 - Math.random() * 0.12, vy: -0.16 - Math.random() * 0.08, size: 5, alpha: 0.7 });
  }
  for (let i = smokePuffs.length - 1; i >= 0; i--) {
    const s = smokePuffs[i];
    s.x += s.vx;
    s.y += s.vy;
    s.size += 0.09;
    s.alpha -= 0.009;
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
  // The inspector holds the magnifier up to its eye while it reviews, and through the verdict's blinks.
  const peering = p.state === 'INSPECTING' || p.state in BLINKS;
  insp.lens = Math.max(0, Math.min(1, insp.lens + (peering ? 0.07 : -0.07)));

  switch (p.state) {
    case 'DISPATCH_PICK': {
      if (backlog.length === 0 && !crane.carrying) {
        moveCrane(CRANE_REST.x, CRANE_REST.y, CRANE_REST.z);
        return;
      }
      moveAgentIso(disp, ROUTER_SPOT.work.x, ROUTER_SPOT.work.y, 0.038);
      const top = binSlot(Math.min(backlog.length, BIN.cap) - 1);
      switch (crane.stage) {
        case 'TO_BIN':
          if (swingCrane(top)) crane.stage = 'GRAB_HOVER';
          break;
        case 'GRAB_HOVER':
          if (moveCrane(top.x, top.y, CRANE_HOVER_Z)) crane.stage = 'GRAB_LOWER';
          break;
        case 'GRAB_LOWER':
          if (moveCrane(top.x, top.y, top.z + GRIP + CLAW_DROP)) {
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
          if (swingCrane(BELT_DROP)) crane.stage = 'DROP_HOVER';
          break;
        case 'DROP_HOVER':
          if (moveCrane(BELT_DROP.x, BELT_DROP.y, CRANE_HOVER_Z)) crane.stage = 'DROP_LOWER';
          break;
        case 'DROP_LOWER':
          if (moveCrane(BELT_DROP.x, BELT_DROP.y, 3 + GRIP + CLAW_DROP)) {
            crane.carrying = null;
            crane.stage = 'TO_BIN';
            p.cratePos = { gx: BELT_DROP.x, gy: BELT_DROP.y, gz: 3 };
            p.crateVisible = true;
            p.hasBlueprint = false;
            p.state = 'BELT_TO_PLANNER';
            status(`#${p.currentIssue.id} ROUTER → PLANNER`, 'go');
          }
          break;
      }
      break;
    }

    case 'BELT_TO_PLANNER': {
      moveAgentIso(disp, disp.homeGx, disp.homeGy, 0.035);
      moveCrane(CRANE_REST.x, CRANE_REST.y, CRANE_REST.z);
      if (p.cratePos.gy < 8.4) {
        p.cratePos.gy = Math.min(8.4, p.cratePos.gy + BELT_SPEED);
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
      if (p.cratePos.gx < PAD.x) {
        p.cratePos.gx = Math.min(PAD.x, p.cratePos.gx + BELT_SPEED);
      } else {
        p.cratePos = { gx: PAD.x, gy: PAD.y, gz: 4 };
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
        } else {
          build.tool = 'WELDER';
        }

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
      }
      break;
    }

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

    case 'MOVE_TO_QA': {
      moveAgentIso(build, build.homeGx, build.homeGy, 0.032);
      // Ride the belt from the pad to the second corner, then the last belt down to the scanner.
      if (p.featurePos.gx < LAST_BELT.center) {
        p.featurePos.gx = Math.min(LAST_BELT.center, p.featurePos.gx + BELT_SPEED);
      } else if (p.featurePos.gy < QA.y) {
        p.featurePos.gy = Math.min(QA.y, p.featurePos.gy + BELT_SPEED);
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
        } else {
          p.qaResult = 'PASS';
          insp.statusIcon = 'PASS';
          p.timer = 0;
          p.state = 'QA_PASS_HOLD';
          status(`#${p.currentIssue.id} READY`, 'ok');
        }
      }
      break;
    }

    case 'QA_FAIL_HOLD': {
      p.timer++;
      if (p.timer >= 54) {
        p.fixLeg = 0;
        p.state = 'REVERTING_TO_BUILDER';
      }
      break;
    }

    case 'REVERTING_TO_BUILDER': {
      // Ride the fix path drawn on the floor, then onto the pad.
      const [tx, ty] = FIX_ROUTE[p.fixLeg];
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
      if (p.fixLeg < FIX_ROUTE.length) break;
      insp.statusIcon = null;
      p.isRevertCycle = true;
      p.buildProgress = 45;
      p.state = 'REBUILDING';
      status(`#${p.currentIssue.id} FIXING`, 'go');
      break;
    }

    case 'QA_PASS_HOLD': {
      p.timer++;
      if (p.timer >= 45) p.state = 'SHIPPING_OUT';
      break;
    }

    case 'SHIPPING_OUT': {
      // Ride the last belt to its end, then tip into the tray.
      const end = LAST_BELT.end - 0.1;
      p.featurePos.gy = Math.min(end, p.featurePos.gy + BELT_SPEED);
      if (p.featurePos.gy >= end) {
        p.timer = 0;
        p.dropFrom = { gy: end, gz: p.featurePos.gz };
        p.state = 'DROPPING';
      }
      break;
    }

    case 'DROPPING': {
      // A short hop over the tray's wall, landing on top of the pile, or in the top box's place once the pile is full.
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
  }
}
