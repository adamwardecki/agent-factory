// The pipeline simulation: an issue is lifted from the bin, planned, built, checked and reviewed, and either
// loops back for fixes or ships. It only moves state; scene.js draws it.

import { CHIMNEY } from './components/furnace.js';
import { iso } from './iso.js';
import { BELT_DROP, BIN, BUILDER_SPOT, binSlot, CLAW_DROP, CRANE_HOVER_Z, CRANE_REST, FURNACE, GRID, INSPECTOR_SPOT, PLANNER_SPOT, QA, SWING_FRONT } from './layout.js';

export const world = { tick: 0, nextIssue: 107, merged: 0, fixLoops: 0, bugArmed: false };

// The page passes these in: the status line, the counters, and resetting the bug button once a bug is used.
const hooks = { status: () => {}, telemetry: () => {}, bugConsumed: () => {} };
export function setHooks(h) {
  Object.assign(hooks, h);
}
function status(text, kind) {
  hooks.status(text, kind);
  hooks.telemetry();
}

export const backlog = [{ id: 104 }, { id: 105 }, { id: 106 }];

export function addIssue() {
  if (backlog.length >= 4) return false;
  backlog.push({ id: world.nextIssue++ });
  hooks.telemetry();
  return true;
}

export const crane = { ...CRANE_REST, carrying: null, stage: 'TO_BIN', leg: 0 };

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

export const pipeline = {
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
};

export const agents = {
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
};

export const queued = () => backlog.length + (pipeline.currentIssue ? 1 : 0);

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
    s.x += s.vx; s.y += s.vy; s.size += 0.09; s.alpha -= 0.0065;
    if (s.alpha <= 0) smokePuffs.splice(i, 1);
  }

  // Update particles
  for (let i = particles.length - 1; i >= 0; i--) {
    const pt = particles[i];
    pt.x += pt.vx;
    pt.y += pt.vy;
    pt.vy += pt.gravity;
    pt.life--;
    if (pt.life <= 0) particles.splice(i, 1);
  }

  // Keep backlog replenished automatically
  if (backlog.length === 0 && !pipeline.currentIssue) {
    backlog.push({ id: world.nextIssue++ });
    hooks.telemetry();
  }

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
            status(`#${p.currentIssue.id} CRANE LIFTING FROM BACKLOG`, 'bg-amber-400');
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
            status(`#${p.currentIssue.id} CONVEYING TO PLANNER`, 'bg-amber-400');
            spawnIsoParticles(BELT_DROP.x, BELT_DROP.y, 8, ['#fde047', '#38bdf8'], 0.8, 0.02, 18);
          }
          break;
      }
      break;
    }

    case 'BELT_TO_PLANNER': {
      moveAgentIso(disp, disp.homeGx, disp.homeGy, 0.035);
      moveCrane(CRANE_REST.x, CRANE_REST.y, CRANE_REST.z);
      // Crate rides straight down the intake belt along gx=3.0 from gy=3.6 to gy=8.4
      if (p.cratePos.gy < 8.4) {
        p.cratePos.gy = Math.min(8.4, p.cratePos.gy + 0.042);
      } else {
        plan.working = true;
        p.timer = 0;
        p.state = 'PLANNING';
        status(`#${p.currentIssue.id} PLANNING`, 'bg-cyan-400');
      }
      break;
    }

    case 'PLANNING': {
      // Planner steps right beside the belt at (gx=2.1, gy=8.4)
      moveAgentIso(plan, PLANNER_SPOT.work.x, PLANNER_SPOT.work.y, 0.038);
      p.timer++;
      if (p.timer % 16 === 0) {
        spawnIsoParticles(3.0, 8.4, 10, ['#38bdf8', '#67e8f9', '#ffffff'], 0.6, -0.02, 20);
      }
      if (p.timer >= 115) {
        plan.working = false;
        p.hasBlueprint = true;
        p.state = 'BELT_TO_IMPLEMENTER';
        status(`#${p.currentIssue.id} SPEC CONVEYING TO BUILDER`, 'bg-fuchsia-400');
      }
      break;
    }

    case 'BELT_TO_IMPLEMENTER': {
      moveAgentIso(plan, plan.homeGx, plan.homeGy, 0.035);
      // Crate + Blueprint rides horizontal belt along gy=8.4 from gx=3.0 into Assembly Bay (gx=8.6)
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
        status(`#${p.currentIssue.id} BUILDING`, 'bg-amber-400');
      }
      break;
    }

    case 'BUILDING':
    case 'REBUILDING': {
      // Builder hovers alongside the assembly belt at (gx=8.6, gy=7.2)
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
          status(`#${p.currentIssue.id} CONVEYING TO QA RIG`, 'bg-purple-400');
        }
      }
      break;
    }

    case 'MOVE_TO_QA': {
      moveAgentIso(build, build.homeGx, build.homeGy, 0.032);
      // Ride the belt from the assembly bay (8.6, 8.4) -> (11.2, 8.4) -> (11.2, 7.4) -> (12.8, 7.4) -> under the scanner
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
        status(`#${p.currentIssue.id} CI + REVIEW`, 'bg-purple-400');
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
          world.fixLoops++;
          p.state = 'QA_FAIL_HOLD';
          status(`#${p.currentIssue.id} CHANGES REQUESTED`, 'bg-rose-500');
          spawnIsoParticles(QA.x, QA.y, 16, ['#f43f5e', '#fb7185', '#fde047'], 1.4, 0.08, 26);
        } else {
          p.qaResult = 'PASS';
          insp.statusIcon = 'PASS';
          p.timer = 0;
          p.state = 'QA_PASS_HOLD';
          status(`#${p.currentIssue.id} REVIEW PASSED`, 'bg-emerald-400');
          spawnIsoParticles(QA.x, QA.y, 16, ['#10b981', '#34d399', '#fef08a'], 1.3, 0.05, 26);
        }
      }
      break;
    }

    case 'QA_FAIL_HOLD': {
      p.timer++;
      if (p.timer >= 54) {
        p.state = 'REVERTING_TO_BUILDER';
      }
      break;
    }

    case 'REVERTING_TO_BUILDER': {
      // Red Revert Loop path: (12.8, 7.4) -> (12.8, 4.6) -> (8.6, 4.6) -> (8.6, 8.4)
      let tx = 8.6, ty = 8.4;
      if (p.featurePos.gx > 12.6 && p.featurePos.gy > 4.7) {
        tx = 12.8; ty = 4.6;
      } else if (p.featurePos.gx > 8.7 && p.featurePos.gy <= 4.7) {
        tx = 8.6; ty = 4.6;
      } else {
        tx = 8.6; ty = 8.4;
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
          status(`#${p.currentIssue.id} FIXING`, 'bg-amber-400');
        }
      } else {
        p.featurePos.gx += (dx / dist) * 0.055;
        p.featurePos.gy += (dy / dist) * 0.055;
      }
      break;
    }

    case 'QA_PASS_HOLD': {
      p.timer++;
      if (p.timer >= 45) {
        p.state = 'SHIPPING_OUT';
      }
      break;
    }

    case 'SHIPPING_OUT': {
      // Ride green conveyor from QA Rig (12.8, 7.4) off the factory edge (12.8, 16)
      p.featurePos.gy += 0.055;
      if (p.featurePos.gy >= GRID - 0.2) {
        world.merged++;
        spawnIsoParticles(12.8, GRID - 0.8, 16, ['#10b981', '#38bdf8', '#facc15'], 1.4, 0.04, 26);
        p.featureVisible = false;
        p.currentIssue = null;
        insp.statusIcon = null;
        p.state = 'DISPATCH_PICK';
        status(`PR READY FOR YOU (${world.merged} SO FAR)`, 'bg-emerald-400');
      }
      break;
    }
  }
}

