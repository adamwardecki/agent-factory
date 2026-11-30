// Isometric projection and the 3D building blocks every component is made of.
// Grid units on the floor; heights (z) in half-pixels: 1 unit = ZS px.

import { curve, ellipse, fill, hull, line, lines, PAPER, pen, roundRect, softShadow, streaks } from './pencil.js';

export const TILE_W = 64;
export const TILE_H = 32;
export const ZS = 2;
export const FACE_PX = Math.hypot(TILE_W / 2, TILE_H / 2); // one grid unit along a wall-facing face, in px

export const origin = { x: 640, y: 150 };

export function iso(gx, gy, gz = 0) {
  return { x: origin.x + (gx - gy) * (TILE_W / 2), y: origin.y + (gx + gy) * (TILE_H / 2) - gz * ZS };
}

export function screenToIso(sx, sy) {
  const dx = sx - origin.x;
  const dy = sy - origin.y;
  return { gx: (dx / (TILE_W / 2) + dy / (TILE_H / 2)) / 2, gy: (dy / (TILE_H / 2) - dx / (TILE_W / 2)) / 2 };
}

export const onFloor =
  (z = 0) =>
  (u, v) =>
    iso(u, v, z);

// Faces that look at the viewer, as (u, z) => point with u running left to right on screen.
export const faceX = (x, yStart) => (u, z, n = 0) => iso(x + n, yStart - u, z); // the +x face, from y = yStart
export const faceY = (y, xStart) => (u, z, n = 0) => iso(xStart + u, y + n, z); // the +y face, from x = xStart

// On a face, u is in grid units and z in height units. These convert pixel sizes to each.
export const fu = (px) => px / FACE_PX;
export const fz = (px) => px / ZS;
export const faceRect = (face, u1, z1, u2, z2, rpx) => roundRect(face, u1, z1, u2, z2, fu(rpx), fz(rpx));
export const faceOval = (face, cu, cz, rxPx, ryPx, steps) => ellipse(face, cu, cz, fu(rxPx), fz(ryPx), steps);

export function screw(face, u, z, rpx = 1.1) {
  const pts = faceOval(face, u, z, rpx, rpx, 14);
  fill(pts, PAPER);
  curve(pts, 0.7, 0.75, true);
  const c = Math.cos(0.6) * rpx * 0.6;
  const s = Math.sin(0.6) * rpx * 0.6;
  line(face(u - fu(c), z - fz(s)), face(u + fu(c), z + fz(s)), 0.5, 0.6, { single: true });
}

// A plain box: paper faces, the shaded +x face streaked, each visible edge drawn once.
// o.fill paints all faces (the orange accent); o.width scales the outline; o.shade sets the +x streak strength.
export function block(x1, y1, x2, y2, z0, h, o = {}) {
  const z1 = z0 + h;
  const left = [iso(x1, y2, z1), iso(x2, y2, z1), iso(x2, y2, z0), iso(x1, y2, z0)];
  const right = [iso(x2, y1, z1), iso(x2, y2, z1), iso(x2, y2, z0), iso(x2, y1, z0)];
  const top = [iso(x1, y1, z1), iso(x2, y1, z1), iso(x2, y2, z1), iso(x1, y2, z1)];
  for (const f of [left, right, top]) fill(f, o.fill || PAPER);
  if (o.shade !== 0) streaks(right, Math.PI / 2, 1.6, o.shade ?? 0.16);
  if (o.shadeLeft) streaks(left, Math.PI / 2, 2.6, o.shadeLeft);
  const w = o.width || 1;
  lines(top, w, 0.9, true);
  line(iso(x2, y2, z1), iso(x2, y2, z0), w, 0.9);
  line(iso(x1, y2, z1), iso(x1, y2, z0), w, 0.9);
  line(iso(x2, y1, z1), iso(x2, y1, z0), w, 0.9);
  lines([iso(x1, y2, z0), iso(x2, y2, z0), iso(x2, y1, z0)], w, 0.9);
  return { left, right, top };
}

// A box with rounded vertical corners and a soft bevel round its lid: the moulded look of the machines.
export function roundedBox(x1, y1, x2, y2, z0, h, r, o = {}) {
  const bevel = Math.min(2, h * 0.25);
  const inset = Math.min(0.05, r * 0.5);
  const z1 = z0 + h;
  const zs = z1 - bevel;
  const w = o.width || 1;
  const flat = (x, y) => ({ x, y });
  const outer = roundRect(flat, x1, y1, x2, y2, r, r, 5);
  const inner = roundRect(flat, x1 + inset, y1 + inset, x2 - inset, y2 - inset, r - inset * 0.6, r - inset * 0.6, 5);
  const m = outer.length;
  const visible = [];
  for (let i = 0; i < m; i++) {
    const a = outer[i];
    const b = outer[(i + 1) % m];
    if (b.y - a.y - (b.x - a.x) > 1e-6) visible.push(i); // outward normal points toward +x or +y
  }
  const lastI = (visible[visible.length - 1] + 1) % m;
  const chain = [...visible.map((i) => outer[i]), outer[lastI]];
  const top = chain.map((p) => iso(p.x, p.y, zs));
  const base = chain.map((p) => iso(p.x, p.y, z0));
  fill([...top, ...[...base].reverse()], o.fill || PAPER);
  // Light from the upper left: the +y face takes a few light strokes, the +x face is shaded, the corner between.
  streaks([iso(x1, y2, zs), iso(x2 - r, y2, zs), iso(x2 - r, y2, z0), iso(x1, y2, z0)], Math.PI / 2, 2.6, 0.06);
  const near = chain.filter((p) => p.x > x2 - r - 1e-6 && p.y > y2 - r - 1e-6);
  if (near.length > 1) {
    streaks([...near.map((p) => iso(p.x, p.y, zs)), ...near.map((p) => iso(p.x, p.y, z0)).reverse()], Math.PI / 2, 2.2, 0.1);
  }
  streaks([iso(x2, y2 - r, zs), iso(x2, y1, zs), iso(x2, y1, z0), iso(x2, y2 - r, z0)], Math.PI / 2, 1.7, 0.15);

  fill(outer.map((p) => iso(p.x, p.y, zs)), o.fill || PAPER);
  const lid = inner.map((p) => iso(p.x, p.y, z1));
  fill(lid, o.fill || PAPER);

  curve(base, 1.4 * w, 0.95);
  curve(top, 0.75 * w, 0.6);
  curve(lid, 1.3 * w, 0.95, true);
  line(base[0], top[0], 1.35 * w, 0.95);
  line(base[base.length - 1], top[top.length - 1], 1.35 * w, 0.95);
  line(top[0], iso(inner[visible[0]].x, inner[visible[0]].y, z1), 0.9 * w, 0.8, { overA: false });
  line(top[top.length - 1], iso(inner[lastI].x, inner[lastI].y, z1), 0.9 * w, 0.8, { overA: false });
  line(iso(x2 - r, y2, z0 + 0.6), iso(x2 - r, y2, zs - 0.4), 0.55 * w, 0.35);
  line(iso(x2, y2 - r, z0 + 0.6), iso(x2, y2 - r, zs - 0.4), 0.55 * w, 0.35);
}

// Contact shadow: only the floor right under a thing, a little wider on the side away from the light.
export function contactShadow(x1, y1, x2, y2, strength = 1) {
  if (!pen.shadows) return;
  const r = Math.min(0.12, (x2 - x1) / 3, (y2 - y1) / 3);
  const shape = roundRect(iso, x1 - 0.02, y1 - 0.02, x2 + 0.1, y2 + 0.1, r, r);
  softShadow(shape, 0.1 * strength, 2.5);
  streaks(shape, -0.46, 1.8, 0.2 * strength, 0.45);
}

// ---------------------------------------------------------------------------
// True 3D shapes. "Metric" space measures height in grid units too (1 grid = 16 height units), so circles and
// right angles keep their proportions in any orientation. In metric space the viewer looks along (1, 1, 1):
// a surface faces the viewer when its normal has a positive sum of components.
// ---------------------------------------------------------------------------
export const HZ = 16; // height units per grid unit
export const m2s = (p) => iso(p.x, p.y, p.z * HZ);
export const v3 = (x, y, z) => ({ x, y, z });
export const add = (a, b) => v3(a.x + b.x, a.y + b.y, a.z + b.z);
export const sub = (a, b) => v3(a.x - b.x, a.y - b.y, a.z - b.z);
export const mul = (a, k) => v3(a.x * k, a.y * k, a.z * k);
export const dot3 = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
export const cross = (a, b) => v3(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x);
export const norm = (a) => mul(a, 1 / (Math.hypot(a.x, a.y, a.z) || 1));
export const facing = (n) => n.x + n.y + n.z > 0;

// A prism: a flat convex shape (3D points, metric) pushed along `depth` (a metric vector). The near cap is drawn
// in paper over a shaded silhouette, which for a convex prism is the hull of both caps.
// o.shade: streak strength on the band; o.fill: cap colour; o.width: outline weight. Returns the near cap on screen.
export function prism(shape, depth, o = {}) {
  const n = norm(depth);
  const [nearOff, farOff] = facing(n) ? [depth, v3(0, 0, 0)] : [v3(0, 0, 0), depth];
  const near = shape.map((p) => m2s(add(p, nearOff)));
  const far = shape.map((p) => m2s(add(p, farOff)));
  const outline = hull([...near, ...far]);
  fill(outline, o.fill || PAPER);
  if (o.shade !== 0) streaks(outline, o.angle ?? Math.PI / 2, o.gap ?? 1.6, o.shade ?? 0.16);
  fill(near, o.fill || PAPER);
  if (o.capShade) streaks(near, Math.PI / 2, 2.4, o.capShade);
  const w = o.width ?? 1;
  curve(outline, 1.2 * w, 0.95, true);
  curve(near, 1 * w, 0.9, true);
  return near;
}

// A circle of radius r around c in the plane spanned by unit vectors e1, e2 (metric).
export function circle3(c, e1, e2, r, steps = 28) {
  return Array.from({ length: steps }, (_, i) => {
    const t = (i / steps) * Math.PI * 2;
    return add(c, add(mul(e1, Math.cos(t) * r), mul(e2, Math.sin(t) * r)));
  });
}

// A disc (short cylinder) on axis `axis` through c: radius r, thickness t. Concentric rings mark its face.
export function disc(c, axis, r, t, o = {}) {
  const a = norm(axis);
  const helper = Math.abs(a.z) < 0.9 ? v3(0, 0, 1) : v3(1, 0, 0);
  const e1 = norm(cross(a, helper));
  const e2 = norm(cross(a, e1));
  const back = add(c, mul(a, -t / 2));
  prism(circle3(back, e1, e2, r), mul(a, t), { shade: o.shade ?? 0.2, width: o.width ?? 1 });
  const front = facing(a) ? add(c, mul(a, t / 2)) : back;
  for (const k of o.rings ?? [0.62, 0.3]) {
    const ring = circle3(front, e1, e2, r * k, 20).map(m2s);
    curve(ring, 0.6, 0.75, true);
  }
}

// A vertical cylinder standing on (cx, cy) at height z0 (height units), radius r (grid), h height units tall.
export function cylinder(cx, cy, r, z0, h, o = {}) {
  const c = v3(cx, cy, z0 / HZ);
  const top = prism(circle3(c, v3(1, 0, 0), v3(0, 1, 0), r, 32), v3(0, 0, h / HZ), { shade: o.shade ?? 0.18, width: o.width ?? 1, angle: Math.PI / 2, gap: o.gap ?? 1.4 });
  if (o.topFill) fill(top, o.topFill);
  // Darker on the right, where the light doesn't reach.
  const right = iso(cx + r * 0.7, cy - r * 0.7, z0);
  const rightTop = iso(cx + r * 0.7, cy - r * 0.7, z0 + h);
  const left = iso(cx - r * 0.2, cy + r * 0.2, z0);
  streaks([rightTop, iso(cx + r * 0.71, cy - r * 0.71, z0 + h), iso(cx + r * 0.71, cy - r * 0.71, z0), right, left], Math.PI / 2, 1.2, 0.06);
  return top;
}

// A metal plate on the floor with a bolt in each corner.
export function basePlate(x1, y1, x2, y2, h = 1.2, o = {}) {
  roundedBox(x1, y1, x2, y2, 0, h, Math.min(0.08, (x2 - x1) / 4), { width: 0.9 });
  const inset = o.inset ?? 0.09;
  for (const [x, y] of [
    [x1 + inset, y1 + inset],
    [x2 - inset, y1 + inset],
    [x1 + inset, y2 - inset],
    [x2 - inset, y2 - inset]
  ]) {
    const p = ellipse(onFloor(h), x, y, 0.035, 0.035, 12);
    fill(p, PAPER);
    curve(p, 0.6, 0.8, true);
  }
}

// A flexible tube through metric points, drawn on screen as a paper band with two edges and ribs across it.
export function hose(points, w, o = {}) {
  const pts = points.map(m2s);
  const left = [];
  const right = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[Math.max(0, i - 1)];
    const b = pts[Math.min(pts.length - 1, i + 1)];
    const d = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const nx = (-(b.y - a.y) / d) * (w / 2);
    const ny = ((b.x - a.x) / d) * (w / 2);
    left.push({ x: pts[i].x + nx, y: pts[i].y + ny });
    right.push({ x: pts[i].x - nx, y: pts[i].y - ny });
  }
  const band = [...left, ...right.reverse()];
  fill(band, PAPER);
  streaks(band, Math.PI / 2, 1.2, 0.1, 0.35);
  right.reverse();
  curve(left, 0.9, 0.9);
  curve(right, 0.9, 0.9);
  if (o.ribs !== false) {
    for (let i = 1; i < pts.length - 1; i += o.ribEvery ?? 1) line(left[i], right[i], 0.45, 0.55, { single: true });
  }
}

// An arch over a belt: an inverted U extruded along y. legL / legR: leg widths (grid), beam: beam depth and
// r: outer corner radius (height units for z, grid for x). Returns its front face for decoration.
export function arch(g) {
  const { x1, x2, y1, y2, h } = g;
  const legL = g.legL;
  const legR = g.legR;
  const beam = g.beam;
  const r = g.r ?? 0.3;
  const ri = g.ri ?? r * 0.6;
  const rz = r * HZ;
  const riz = ri * HZ;
  const xi1 = x1 + legL;
  const xi2 = x2 - legR;
  const zi = h - beam;
  const corner = (cx, cz, rx, rzz, from, to, steps = 8) =>
    Array.from({ length: steps + 1 }, (_, i) => {
      const t = from + ((to - from) * i) / steps;
      return [cx + Math.cos(t) * rx, cz + Math.sin(t) * rzz];
    });
  // Profile in (x, z), counter-clockwise starting at the outer foot of the left leg.
  const outer = [[x1, 0], ...corner(x1 + r, h - rz, r, rz, Math.PI, Math.PI / 2), ...corner(x2 - r, h - rz, r, rz, Math.PI / 2, 0), [x2, 0]];
  const inner = [[xi2, 0], ...corner(xi2 - ri, zi - riz, ri, riz, 0, Math.PI / 2), ...corner(xi1 + ri, zi - riz, ri, riz, Math.PI / 2, Math.PI), [xi1, 0]];
  const at = (y) => (p) => iso(p[0], y, p[1]);

  // Surfaces running back from the profile: the inner face of the left leg (it faces +x), then the outer top.
  const quad = (a, b) => [iso(a[0], y2, a[1]), iso(b[0], y2, b[1]), iso(b[0], y1, b[1]), iso(a[0], y1, a[1])];
  const innerLeft = quad([xi1, 0], [xi1, zi - riz]);
  fill(innerLeft, PAPER);
  streaks(innerLeft, Math.PI / 2, 1.5, 0.2);
  for (let i = 0; i < outer.length - 1; i++) {
    const a = outer[i];
    const b = outer[i + 1];
    const tx = b[0] - a[0];
    const tz = (b[1] - a[1]) / HZ;
    const n = { x: -tz, z: tx }; // outward for this traversal (clockwise in screen terms)
    if (n.x + n.z <= 0) continue; // faces away from the viewer
    const q = quad(a, b);
    fill(q, PAPER);
    const len = Math.hypot(n.x, n.z) || 1;
    const shade = Math.max(0, n.x / len); // how much it faces +x, the shaded side
    if (shade > 0.05) streaks(q, Math.PI / 2, 1.5, 0.18 * shade);
  }
  // Front face with the opening cut out.
  const front = [...outer.map(at(y2)), ...inner.map(at(y2))];
  fill(front, PAPER);
  streaks(front, Math.PI / 2, 2.6, 0.05);

  // Lines: the front outline, the visible back edge, and where the faces turn.
  const w = g.width ?? 1;
  curve(outer.map(at(y2)), 1.4 * w, 0.95);
  curve(inner.map(at(y2)), 1.1 * w, 0.9);
  line(iso(x1, y2, 0), iso(xi1, y2, 0), 1.2 * w, 0.9);
  line(iso(xi2, y2, 0), iso(x2, y2, 0), 1.2 * w, 0.9);
  // Silhouette of the top-left rounding: where its surface turns edge-on to the viewer (normal at 135°).
  const sx = x1 + r - r * Math.SQRT1_2;
  const sz = h - rz + rz * Math.SQRT1_2;
  line(iso(sx, y2, sz), iso(sx, y1, sz), 1.1 * w, 0.9);
  // Back edge over the top, from the silhouette on the left round to the foot on the right.
  const back = outer.filter((p) => (p[1] > h - rz * 1.01 && p[0] >= sx - 1e-6) || p[0] >= x2 - 1e-6).map(at(y1));
  curve(back, 1.2 * w, 0.9);
  line(iso(x2, y2, 0), iso(x2, y1, 0), 1.1 * w, 0.9);
  line(iso(x2 - r, y2, h), iso(x2 - r, y1, h), 0.5, 0.35); // where the top turns into the right corner
  line(iso(x2, y2, h - rz), iso(x2, y1, h - rz), 0.5, 0.35);
  line(iso(xi1, y2, zi - riz), iso(xi1, y1, zi - riz), 0.8 * w, 0.8);
  line(iso(xi1, y1, 0), iso(xi1, y1, zi - riz), 0.8 * w, 0.7);
  return faceY(y2, x1);
}

// A straight tube between metric points a and b, radius r (grid).
export function tube(a, b, r, o = {}) {
  const axis = norm(sub(b, a));
  const helper = Math.abs(axis.z) < 0.9 ? v3(0, 0, 1) : v3(1, 0, 0);
  const e1 = norm(cross(axis, helper));
  const e2 = norm(cross(axis, e1));
  return prism(circle3(a, e1, e2, r, 20), sub(b, a), { shade: o.shade ?? 0.16, width: o.width ?? 0.9, angle: Math.atan2(m2s(b).y - m2s(a).y, m2s(b).x - m2s(a).x), gap: 1.2 });
}

// Screen hull of the box x1..x2, y1..y2, z1..z2 (height units).
export function boxHull(x1, y1, x2, y2, z1, z2) {
  const pts = [];
  for (const x of [x1, x2]) for (const y of [y1, y2]) for (const z of [z1, z2]) pts.push(iso(x, y, z));
  return hull(pts);
}

// An arch over a belt is drawn in two parts so the belt can go between them: the far leg (smaller x) is behind
// the belt, the near leg and the beam are in front of it. These are the screen shapes of the near part.
export function archNear(g) {
  const pad = 0.03;
  const zi = g.h - g.beam - (g.ri ?? (g.r ?? 0.3) * 0.6) * HZ;
  return [
    boxHull(g.x2 - g.legR - pad, g.y1 - pad, g.x2 + pad, g.y2 + pad, -1, g.h + 1),
    boxHull(g.x1 - pad, g.y1 - pad, g.x2 + pad, g.y2 + pad, zi - 1, g.h + 1)
  ];
}
