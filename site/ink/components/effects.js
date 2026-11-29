// Things drawn over the scene: furnace smoke, work ticks, the chatter line between agents, the hover highlight.

import { iso } from '../iso.js';
import { dashed, fill, INK, line, ORANGE, orange, pen, rgba } from '../pencil.js';
import { GHOST_HEAD } from './ghost.js';

export function smoke(puffs) {
  const ctx = pen.ctx;
  for (const s of puffs) {
    ctx.beginPath();
    ctx.arc(s.x, s.y, s.size, 0, Math.PI * 2);
    ctx.fillStyle = `rgba(244, 233, 214, ${Math.max(0, s.alpha * 0.7)})`;
    ctx.fill();
    ctx.strokeStyle = rgba(INK, s.alpha * 0.8);
    ctx.lineWidth = 0.9 * pen.lineScale;
    ctx.stroke();
  }
}

export function sparks(particles) {
  for (const pt of particles) {
    const k = Math.max(0, pt.life / pt.maxLife);
    const sp = Math.hypot(pt.vx, pt.vy) || 1;
    line({ x: pt.x, y: pt.y }, { x: pt.x + (pt.vx / sp) * pt.len, y: pt.y + (pt.vy / sp) * pt.len }, 1.5, k, {
      color: pt.orange ? ORANGE : INK,
      single: true
    });
  }
}

const TALKING = {
  DISPATCH_PICK: ['dispatcher', 'planner'],
  BELT_TO_PLANNER: ['dispatcher', 'planner'],
  PLANNING: ['planner', 'builder'],
  BELT_TO_IMPLEMENTER: ['planner', 'builder'],
  BUILDING: ['builder', 'inspector'],
  REBUILDING: ['builder', 'inspector'],
  MOVE_TO_QA: ['builder', 'inspector'],
  INSPECTING: ['inspector', 'builder'],
  QA_FAIL_HOLD: ['inspector', 'builder'],
  REVERTING_TO_BUILDER: ['inspector', 'builder']
};

// A dashed orange arc between the two agents passing work between them right now.
export function chatter(state, agents, tick) {
  const pair = TALKING[state];
  if (!pair) return;
  const [a, b] = pair.map((k) => {
    const p = iso(agents[k].gx, agents[k].gy, 0);
    return { x: p.x, y: p.y - GHOST_HEAD };
  });
  const mid = { x: (a.x + b.x) / 2, y: Math.min(a.y, b.y) - 38 };
  const pts = [];
  for (let i = 0; i <= 24; i++) {
    const t = i / 24;
    pts.push({
      x: (1 - t) * (1 - t) * a.x + 2 * (1 - t) * t * mid.x + t * t * b.x,
      y: (1 - t) * (1 - t) * a.y + 2 * (1 - t) * t * mid.y + t * t * b.y
    });
  }
  dashed(pts, orange(0.95), 2, [9, 7], -tick * 0.7);
}

export function hoverZone(z, tick) {
  const pts = [iso(z.gx1, z.gy1, 0.5), iso(z.gx2, z.gy1, 0.5), iso(z.gx2, z.gy2, 0.5), iso(z.gx1, z.gy2, 0.5)];
  fill(pts, orange(0.08));
  dashed([...pts, pts[0]], orange(0.95), 2.2, [10, 7], -tick * 0.4);
}
