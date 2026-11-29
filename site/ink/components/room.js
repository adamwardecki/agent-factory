// The room: the paper sheet and drafting frame, the floor slab and tiles, the two back walls and what hangs on them.

import { block, faceRect, fu, iso, onFloor } from '../iso.js';
import {
  capsule,
  curve,
  dashed,
  dot,
  ellipse,
  fill,
  line,
  lines,
  orange,
  PAPER,
  pen,
  roundRect,
  softShadow,
  streaks,
  tone
} from '../pencil.js';

// The sheet under the factory: one flat colour, the page's own background, so the canvas has no visible edge.
export function paperSheet(W, H, color = PAPER) {
  const ctx = pen.ctx;
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, W, H);
}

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

// The floor, optionally standing on a slab with visible sides. Tile seams every cell, heavier every fourth.
export function floor(gw, gh, o = {}) {
  const c = [iso(0, 0), iso(gw, 0), iso(gw, gh), iso(0, gh)];
  if (o.slab) {
    const depth = 14;
    const below = (p) => iso(p[0], p[1], -depth);
    const left = [iso(0, gh), iso(gw, gh), below([gw, gh]), below([0, gh])];
    const right = [iso(gw, gh), iso(gw, 0), below([gw, 0]), below([gw, gh])];
    fill(left, PAPER);
    fill(right, PAPER);
    streaks(left, Math.PI / 2, 2.6, 0.08);
    streaks(right, Math.PI / 2, 1.6, 0.18);
    lines([iso(0, gh, -depth), iso(gw, gh, -depth), iso(gw, 0, -depth)], 1.4, 0.9);
    line(iso(0, gh), iso(0, gh, -depth), 1.3, 0.9);
    line(iso(gw, gh), iso(gw, gh, -depth), 1.3, 0.9);
    line(iso(gw, 0), iso(gw, 0, -depth), 1.3, 0.9);
  }
  fill(c, PAPER);
  for (let i = 1; i < Math.max(gw, gh); i++) {
    const heavy = o.slab && i % 4 === 0;
    if (i < gw) line(iso(i, 0), iso(i, gh), heavy ? 0.7 : 0.5, heavy ? 0.3 : 0.16, { single: true });
    if (i < gh) line(iso(0, i), iso(gw, i), heavy ? 0.7 : 0.5, heavy ? 0.3 : 0.16, { single: true });
  }
  lines(c, 1.5, 0.9, true);
}

// A few inset tiles break the grid up, as in the reference sheet.
export function insetTile(gx, gy) {
  const f = onFloor();
  const pts = roundRect(f, gx + 0.12, gy + 0.12, gx + 0.88, gy + 0.88, 0.04, 0.04);
  curve(pts, 0.6, 0.5, true);
  streaks(pts, 0.46, 3, 0.05);
}

export function grate(gx, gy) {
  const f = onFloor();
  const outer = roundRect(f, gx + 0.08, gy + 0.12, gx + 0.92, gy + 0.88, 0.05, 0.05);
  fill(outer, PAPER);
  curve(outer, 1, 0.9, true);
  const inner = roundRect(f, gx + 0.16, gy + 0.2, gx + 0.84, gy + 0.8, 0.03, 0.03);
  fill(inner, tone(0.12));
  curve(inner, 0.6, 0.7, true);
  for (let n = 1; n < 7; n++) {
    const u = gx + 0.16 + n * (0.68 / 7);
    line(f(u, gy + 0.2), f(u, gy + 0.8), 0.7, 0.75, { single: true });
    const v = gy + 0.2 + n * (0.6 / 7);
    line(f(gx + 0.16, v), f(gx + 0.84, v), 0.5, 0.5, { single: true });
  }
  for (const [u, v] of [
    [0.12, 0.16],
    [0.88, 0.16],
    [0.12, 0.84],
    [0.88, 0.84]
  ]) {
    const p = f(gx + u, gy + v);
    dot(p, 0.9, PAPER, 0.5);
  }
}

export function plate(gx, gy) {
  const f = onFloor();
  const pts = roundRect(f, gx, gy, gx + 0.8, gy + 0.8, 0.04, 0.04);
  fill(pts, PAPER);
  curve(pts, 0.9, 0.85, true);
  for (const [u, v] of [
    [0.1, 0.1],
    [0.7, 0.1],
    [0.1, 0.7],
    [0.7, 0.7]
  ]) {
    dot(f(gx + u, gy + v), 0.9, PAPER, 0.5);
  }
}

// A pipe through 3D points: paper tube, shaded underside, a flange at each end.
export function pipe(points, r = 3) {
  const pts = points.map(([x, y, z]) => iso(x, y, z));
  for (let i = 0; i < pts.length - 1; i++) {
    const body = capsule(pts[i], pts[i + 1], r * 2);
    fill(body, PAPER);
    streaks(body, Math.atan2(pts[i + 1].y - pts[i].y, pts[i + 1].x - pts[i].x), 1, 0.14, 0.35);
    curve(body, 0.9, 0.9, true);
  }
  for (const p of [pts[0], pts[pts.length - 1]]) dot(p, r + 1.2, PAPER, 0.9);
}

// Back walls: paper panels with vertical ribs and a skirting line, a cap rail along the top, a riser in the corner.
export function walls(gw, gh, h, o = {}) {
  const L = (u, z) => iso(0, u, z);
  const R = (u, z) => iso(u, 0, z);
  for (const [wall, len, shade] of [
    [L, gh, 0.07],
    [R, gw, 0.1]
  ]) {
    const pts = [wall(0, 0), wall(len, 0), wall(len, h), wall(0, h)];
    fill(pts, PAPER);
    streaks(pts, Math.PI / 2, 2.8, shade);
    for (let u = 1.3; u < len - 0.2; u += 1.3) line(wall(u, 5.5), wall(u, h - 2.5), 0.5, 0.28);
    line(wall(0, 5), wall(len, 5), 0.8, 0.75);
    line(wall(0, h - 2.5), wall(len, h - 2.5), 0.6, 0.4);
    // The wall's open end, at the front edge of the floor.
    line(wall(len, 0), wall(len, h), 1.2, 0.9);
  }
  if (o.capRail) {
    block(-0.5, -0.5, 0.12, gh, h, 3, { width: 1.2, shade: 0.1 });
    block(0.12, -0.5, gw, 0.12, h, 3, { width: 1.2, shade: 0.1 });
  } else {
    line(L(0, h), L(gh, h), 1.2, 0.9);
    line(R(0, h), R(gw, h), 1.2, 0.9);
  }
  line(iso(0, 0, 0), iso(0, 0, h), 1.2, 0.9);
  if (pen.shadows) softShadow([iso(0, 0), iso(gw, 0), iso(gw, 0.22), iso(0.22, 0.22), iso(0.22, gh), iso(0, gh)], 0.05, 2);
}

export function stripLight(wall, u1, u2, z1, z2) {
  const pts = faceRect(wall, u1, z1, u2, z2, 1.2);
  fill(pts, PAPER);
  curve(pts, 0.9, 0.85, true);
  line(wall(u1 + fu(2), (z1 + z2) / 2), wall(u2 - fu(2), (z1 + z2) / 2), 0.5, 0.4, { single: true });
}

// The planning board on the left wall: three pinned cards.
export function planningBoard(u1, u2, z1, z2) {
  const L = (u, z) => iso(0, u, z);
  const frame = faceRect(L, u1, z1, u2, z2, 2);
  fill(frame, PAPER);
  curve(frame, 1.3, 0.95, true);
  curve(faceRect(L, u1 + 0.3, z1 + 2, u2 - 0.3, z2 - 2, 1.2), 0.6, 0.6, true);
  const w = (u2 - u1 - 1.2) / 3;
  for (let k = 0; k < 3; k++) {
    const a = u1 + 0.45 + k * (w + 0.15);
    const b = a + w;
    const top = z2 - 4 - (k % 2) * 1.2;
    const card = faceRect(L, a, top - 9, b, top, 0.8);
    fill(card, PAPER);
    curve(card, 0.8, 0.9, true);
    for (let r = 0; r < 3; r++) line(L(a + 0.15, top - 3 - r * 2), L(b - 0.15 - (r === 2 ? 0.4 : 0), top - 3 - r * 2), 0.5, 0.6, { single: true });
    dot(L((a + b) / 2, top - 1), 1.1, k === 1 ? orange() : PAPER, 0.5);
  }
}
