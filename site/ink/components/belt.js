// Conveyors: belt runs on legs, the controller at the first corner, the assembly pad, and the dashed fix loop.

import { block, contactShadow, iso, onFloor } from '../iso.js';
import { BELT_TOP } from '../layout.js';
import { curve, dashed, dot, fill, INK, line, lines, ORANGE, orange, PAPER, roundRect, tone } from '../pencil.js';

// Slats stop short of the near rail: on screen the rail's inner face stands over that strip.
const SLAT_ACROSS = [-0.38, 0.2];
const CLIP_ACROSS = [-0.4, 0.23];

const project = (b) => (along, across, z) => (b.alongY ? iso(b.center + across, along, z) : iso(along, b.center + across, z));

// The part of the belt's top a live redraw paints over. The scene puts back what stands in front of it afterwards.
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
  beltBase(b);
  beltRails(b);
}

const HALF = 0.5;
const boxOn = ({ alongY, center }) => (u1, v1, u2, v2, z0, h, o) =>
  alongY ? block(center + v1, u1, center + v2, u2, z0, h, o) : block(u1, center + v1, u2, center + v2, z0, h, o);

// A run's legs, frame and surface: everything under the rails.
export function beltBase(b) {
  const { alongY, start, end, center } = b;
  const half = HALF;
  const P = project(b);
  const box = boxOn(b);
  if (alongY) contactShadow(center - half, start, center + half, end, 0.55);
  else contactShadow(start, center - half, end, center + half, 0.55);

  // Legs in pairs, then the frame on top of them.
  for (let u = start + 0.35; u < end - 0.2; u += 1.6) {
    box(u, -half + 0.06, u + 0.14, -half + 0.2, 0, 3, { width: 0.8 });
    box(u, half - 0.2, u + 0.14, half - 0.06, 0, 3, { width: 0.8 });
  }
  box(start, -half, end, half, 3, BELT_TOP - 3 - 0.2, { width: 1, shade: 0.14 });

  // The belt surface. The rails go on top in beltRails.
  const surface = [P(start, -half + 0.1, BELT_TOP), P(end, -half + 0.1, BELT_TOP), P(end, half - 0.1, BELT_TOP), P(start, half - 0.1, BELT_TOP)];
  fill(surface, tone(0.04));
  beltSurface(b);
}

// The rails either side of a run's surface, and the rivets along its frame.
export function beltRails(b) {
  const { start, end } = b;
  const half = HALF;
  const P = project(b);
  const box = boxOn(b);
  box(start, -half, end, -half + 0.1, BELT_TOP - 0.2, 1.4, { width: 0.8, shade: 0.1 });
  box(start, half - 0.1, end, half, BELT_TOP - 0.2, 1.4, { width: 0.8, shade: 0.1 });

  // Rivets along the frame face that looks at the viewer.
  for (let u = start + 0.25; u < end - 0.1; u += 0.32) dot(P(u, half, 4.1), 0.75, PAPER, 0.45);
}

// The controller where the first belt turns: a box with four round buttons on top.
export function cornerController(c) {
  contactShadow(c.x1, c.y1, c.x2, c.y2, 0.8);
  block(c.x1, c.y1, c.x2, c.y2, 0, 3, { width: 0.9 });
  block(c.x1 + 0.03, c.y1 + 0.03, c.x2 - 0.03, c.y2 - 0.03, 3, 3.6, { width: 1.1 });
  const top = onFloor(6.6);
  const panel = roundRect(top, c.x1 + 0.17, c.y1 + 0.17, c.x2 - 0.17, c.y2 - 0.17, 0.05, 0.05);
  curve(panel, 0.7, 0.7, true);
  const cx = (c.x1 + c.x2) / 2;
  const cy = (c.y1 + c.y2) / 2;
  for (const [du, dv] of [
    [-0.2, -0.18],
    [0.2, -0.18],
    [-0.2, 0.18],
    [0.2, 0.18]
  ]) {
    const ring = roundRect(top, cx + du - 0.11, cy + dv - 0.11, cx + du + 0.11, cy + dv + 0.11, 0.11, 0.11, 5);
    fill(ring, PAPER);
    curve(ring, 0.8, 0.9, true);
    const cap = roundRect(top, cx + du - 0.06, cy + dv - 0.06, cx + du + 0.06, cy + dv + 0.06, 0.06, 0.06, 4);
    fill(cap, tone(du < 0 && dv < 0 ? 0.5 : 0.1));
  }
}

// The builder's work cell: a low plinth with a dashed work area.
export function assemblyPad(a) {
  contactShadow(a.x1, a.y1, a.x2, a.y2, 0.8);
  block(a.x1, a.y1, a.x2, a.y2, 0, 4.4, { width: 1 });
  const pad = onFloor(4.4);
  const inner = roundRect(pad, a.x1 + 0.15, a.y1 + 0.15, a.x2 - 0.15, a.y2 - 0.15, 0.04, 0.04);
  curve(inner, 0.7, 0.75, true);
  dashed(
    [pad(a.x1 + 0.25, a.y1 + 0.25), pad(a.x2 - 0.25, a.y1 + 0.25), pad(a.x2 - 0.25, a.y2 - 0.25), pad(a.x1 + 0.25, a.y2 - 0.25), pad(a.x1 + 0.25, a.y1 + 0.25)],
    tone(0.45),
    1.4,
    [5, 4]
  );
  for (const [u, v] of [
    [a.x1 + 0.08, a.y1 + 0.08],
    [a.x2 - 0.08, a.y1 + 0.08],
    [a.x1 + 0.08, a.y2 - 0.08],
    [a.x2 - 0.08, a.y2 - 0.08]
  ]) {
    dot(pad(u, v), 0.9, PAPER, 0.5);
  }
}

// The route back for changes requested in review: a dashed orange line on the floor with an arrowhead.
export function fixLoop(points) {
  const z = 0.6;
  const pts = points.map(([x, y]) => iso(x, y, z));
  dashed(pts, orange(0.95), 2, [9, 7]);
  // The arrowhead points along the last leg.
  const [ax, ay] = points[points.length - 2];
  const [ex, ey] = points[points.length - 1];
  const len = Math.hypot(ex - ax, ey - ay);
  const ux = (ex - ax) / len;
  const uy = (ey - ay) / len;
  const e = iso(ex + ux * 0.1, ey + uy * 0.1, z);
  const back = iso(ex - ux * 0.15 - uy * 0.25, ey - uy * 0.15 + ux * 0.25, z);
  const back2 = iso(ex - ux * 0.15 + uy * 0.25, ey - uy * 0.15 - ux * 0.25, z);
  lines([back, e, back2], 2.2, 0.95, false, { color: ORANGE, single: true });
}
