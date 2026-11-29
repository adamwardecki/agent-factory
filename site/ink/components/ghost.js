// The agents: ink ghosts with paper eyes that look where they walk, each holding the tool of its stage.

import { iso } from '../iso.js';
import { curve, dot, fill, INK, line, ORANGE, orange, PAPER, pen, rgba, roundRect, softShadow, streaks, tone } from '../pencil.js';

// The ghosts are drawn at three quarters of their original size; the props they hold are not scaled.
const S = 0.75;
// Height of a ghost's head above its feet, for things drawn over it (the hand-over line in effects.js).
export const GHOST_HEAD = (4 + 54) * S + 8;

const PHASE = { dispatcher: 0, planner: 1.7, builder: 3.1, inspector: 4.6 };

function silhouette(cx, base, top) {
  const R = 18 * S;
  const pts = [];
  pts.push({ x: cx - R, y: base });
  for (let i = 0; i <= 16; i++) {
    const a = Math.PI + (i / 16) * Math.PI;
    pts.push({ x: cx + Math.cos(a) * R, y: top + R + Math.sin(a) * R });
  }
  // A wavy hem: three scallops.
  const step = (R * 2) / 3;
  for (let k = 0; k < 3; k++) {
    const x0 = cx + R - k * step;
    for (let i = 1; i <= 6; i++) {
      const t = i / 6;
      pts.push({ x: x0 - step * t, y: base + Math.sin(Math.PI * t) * (7 + (k % 2) * 2) * S });
    }
  }
  return pts;
}

function tablet(x, y, tilt, lit) {
  const c = Math.cos(tilt);
  const s = Math.sin(tilt);
  const pt = (u, v) => ({ x: x + u * c - v * s, y: y + u * s + v * c });
  const pts = roundRect(pt, -12, -8.5, 12, 8.5, 1.5, 1.5, 3);
  fill(pts, PAPER);
  curve(pts, 1.4, 0.95, true);
  line(pt(-8, -3), pt(6, -3), 0.9, 0.75, { single: true });
  line(pt(-8, 1.5), pt(2, 1.5), 0.9, 0.75, { single: true });
  if (lit) dot(pt(7.5, 4), 2, orange(), 0);
}

// Little motion strokes beside the head while the ghost is busy.
function busyTicks(cx, top, facing) {
  const sx = cx + facing * 17 * S;
  const sy = top + 4 * S;
  for (const a of [-1.15, -0.65, -0.15]) {
    const dx = Math.cos(a) * facing;
    const dy = Math.sin(a);
    line({ x: sx + dx * 5, y: sy + dy * 5 }, { x: sx + dx * 11, y: sy + dy * 11 }, 1.6, 0.9, { single: true });
  }
}

// Where each ghost was last frame, to tell walking from standing at work.
const lastSeen = {};

export function ghost(kind, a, ctx2) {
  const { tick, pipeline, craneBusy } = ctx2;
  const p = iso(a.gx, a.gy, 0);
  const prev = lastSeen[kind];
  const walking = !!prev && Math.hypot(prev.gx - a.gx, prev.gy - a.gy) > 0.001;
  lastSeen[kind] = { gx: a.gx, gy: a.gy };
  const busy =
    (kind === 'planner' && a.working) ||
    (kind === 'builder' && a.tool !== 'NONE') ||
    (kind === 'inspector' && a.scanning) ||
    (kind === 'dispatcher' && pipeline.state === 'DISPATCH_PICK' && craneBusy);
  // The builder and the inspector turn to face the pull request they're working on.
  let f = a.facing || 1;
  if ((kind === 'builder' || kind === 'inspector') && busy && pipeline.featureVisible) {
    const w = iso(pipeline.featurePos.gx, pipeline.featurePos.gy, 0);
    f = w.x < p.x ? -1 : 1;
  }
  if (kind === 'planner' && busy && pipeline.crateVisible) {
    const w = iso(pipeline.cratePos.gx, pipeline.cratePos.gy, 0);
    f = w.x < p.x ? -1 : 1;
  }
  // A slow float all the time; a small step only while actually walking.
  const bob = Math.sin(tick * 0.06 + PHASE[kind]) * 1.4 + (walking ? Math.abs(Math.sin(tick * 0.16)) * -2 : 0);
  if (pen.shadows) {
    const sh = Array.from({ length: 20 }, (_, n) => {
      const t = (n / 20) * Math.PI * 2;
      return { x: p.x + 4 * S + Math.cos(t) * 21 * S, y: p.y + 1 + Math.sin(t) * 7.5 * S };
    });
    softShadow(sh, 0.12, 3);
  }
  const base = p.y - 4 * S;
  const top = base - 54 * S + bob;
  const body = silhouette(p.x, base, top);
  fill(body, rgba(INK, 0.96));
  curve(body, 1, 0.9, true);
  for (const ex of [-7 * S, 7 * S]) {
    const c = { x: p.x + ex + f * 3 * S, y: top + 21 * S };
    const eye = Array.from({ length: 16 }, (_, n) => {
      const t = (n / 16) * Math.PI * 2;
      return { x: c.x + Math.cos(t) * 4.6 * S, y: c.y + Math.sin(t) * 6 * S };
    });
    fill(eye, PAPER);
    dot({ x: c.x + f * 1.4 * S, y: c.y + 0.6 * S }, 2.1 * S, rgba(INK, 1), 0);
  }
  if (busy) busyTicks(p.x, top, f);

  const hand = { x: p.x + f * 22 * S, y: base - 22 * S + bob };
  if (kind === 'dispatcher') tablet(hand.x + f * 4, hand.y, f * 0.18, true);
  if (kind === 'planner') tablet(hand.x + f * 4, hand.y - 2, f * -0.12, a.working);
  if (kind === 'builder') tool(a, hand, f, tick);
  if (kind === 'inspector') magnifier(a, hand, f, p, top);
}

// A rigid part drawn in its own frame: origin at `at`, rotated by `angle`, mirrored when facing left.
function part(at, angle, f) {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return (u, v) => ({ x: at.x + f * (u * c - v * s), y: at.y + u * s + v * c });
}

// Paper with an ink outline and a few grain strokes, so it reads on the paper floor and on the ink ghost alike.
function solid(pts, shadeAngle = Math.PI / 2, shade = 0.18) {
  fill(pts, PAPER);
  streaks(pts, shadeAngle, 1.3, shade, 0.4);
  curve(pts, 1.2, 0.95, true);
}

function hammer(hand, f, tick) {
  // Held near the end of the handle; swings down toward the work and back, a stroke every second or so.
  const k = Math.sin(tick * 0.2);
  const angle = -1.25 + (k > 0 ? k * 1.1 : k * 0.35); // radians from horizontal, pointing up and forward
  const at = part(hand, angle, f);
  const handle = roundRect(at, -3, -2, 26, 2, 2, 2, 3);
  solid(handle, angle, 0.14);
  line(at(4, 0), at(22, 0), 0.4, 0.45, { single: true });
  // Head across the end of the handle: a striking face on the work side, a claw on the other.
  const head = roundRect(at, 22, -9, 31, 7, 1.2, 1.2, 3);
  solid(head, angle + Math.PI / 2, 0.2);
  const face = roundRect(at, 22.5, 4.5, 30.5, 9, 0.8, 0.8, 2);
  fill(face, tone(0.55));
  curve(face, 0.9, 0.95, true);
  line(at(24, -9), at(25, -13), 1.6, 0.95, { overA: false });
  line(at(29, -9), at(28.5, -13), 1.6, 0.95, { overA: false });
  // Motion strokes behind the head on the down swing.
  if (k > 0.3) {
    for (const d of [-4, 0, 4]) line(at(18 + d, 13), at(26 + d, 15), 1, 0.5 * k, { single: true });
  }
}

function torch(hand, f, tick) {
  // A welding torch pointed down at the work: body, grip rings, nozzle, a short hose, a flame and sparks.
  const angle = 0.75;
  const at = part(hand, angle, f);
  const hose = [at(-4, 0), at(-10, 6), at(-14, 14), at(-12, 22)];
  for (let i = 0; i < hose.length - 1; i++) line(hose[i], hose[i + 1], 2.6, 0.9, { overA: i === 0, overB: false, single: true });
  const body = roundRect(at, -4, -4, 20, 4, 3.5, 3.5, 3);
  solid(body, angle, 0.14);
  for (const u of [2, 5, 8]) line(at(u, -3.8), at(u, 3.8), 0.7, 0.85, { single: true });
  const nozzle = [at(20, -2.6), at(29, -1.4), at(29, 1.4), at(20, 2.6)];
  solid(nozzle, angle, 0.25);
  const tip = at(30, 0);
  // Flame: an orange teardrop that flickers in length, with an ink outline.
  const len = 11 + Math.sin(tick * 0.5) * 2;
  const flame = [at(29.5, -2.4), at(30 + len * 0.55, -4), at(30 + len, 0), at(30 + len * 0.55, 4), at(29.5, 2.4)];
  const core = [at(30, -1.2), at(30 + len * 0.45, -1.8), at(30 + len * 0.7, 0), at(30 + len * 0.45, 1.8), at(30, 1.2)];
  fill(flame, orange(0.95));
  fill(core, PAPER);
  curve(flame, 0.9, 0.95, true);
  // Sparks: short strokes thrown off the tip, ink and orange, turning slowly.
  for (let n = 0; n < 7; n++) {
    const ang = angle + (n - 3) * 0.42 + Math.sin(tick * 0.13 + n) * 0.15;
    const r0 = len + 2 + ((tick * 0.6 + n * 3) % 6);
    const dx = Math.cos(ang) * f;
    const dy = Math.sin(ang);
    line({ x: tip.x + dx * r0, y: tip.y + dy * r0 }, { x: tip.x + dx * (r0 + 4), y: tip.y + dy * (r0 + 4) }, 1.3, 0.9, {
      color: n % 2 ? ORANGE : INK,
      single: true
    });
  }
}

function tool(a, hand, f, tick) {
  if (a.tool === 'HAMMER') hammer(hand, f, tick);
  else if (a.tool === 'WELDER') torch(hand, f, tick);
}

function magnifier(a, hand, f, p, top) {
  const m = { x: hand.x + f * 6 + (a.scanning ? a.scanOffset * 1.6 : 0), y: hand.y - 8 };
  const handle = roundRect(part({ x: m.x, y: m.y }, 2.2, f), 10, -2.2, 26, 2.2, 2, 2, 3);
  solid(handle, 2.2, 0.14);
  const lens = Array.from({ length: 22 }, (_, n) => {
    const t = (n / 22) * Math.PI * 2;
    return { x: m.x + Math.cos(t) * 10, y: m.y + Math.sin(t) * 10 };
  });
  fill(lens, 'rgba(250, 243, 230, 0.85)');
  curve(lens, 2.2, 0.95, true);
  line({ x: m.x - 5, y: m.y - 3 }, { x: m.x - 1, y: m.y - 6 }, 1, 0.6, { single: true });
  if (a.statusIcon === 'PASS') {
    line({ x: p.x - 8, y: top - 10 }, { x: p.x - 2, y: top - 4 }, 3, 0.95, { overB: false });
    line({ x: p.x - 2, y: top - 4 }, { x: p.x + 10, y: top - 18 }, 3, 0.95, { overA: false });
  } else if (a.statusIcon === 'FAIL') {
    line({ x: p.x - 8, y: top - 18 }, { x: p.x + 8, y: top - 3 }, 3.2, 1, { color: ORANGE });
    line({ x: p.x + 8, y: top - 18 }, { x: p.x - 8, y: top - 3 }, 3.2, 1, { color: ORANGE });
  }
}
