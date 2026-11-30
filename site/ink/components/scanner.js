// The CI and review gate: a rounded arch over the belt. The right leg is a machine housing, cut away to show the
// board and pipes that run the checks; a scan head hangs under the beam and throws orange light on the belt.

import { arch, basePlate, contactShadow, cylinder, faceRect, faceX, fu, iso, screw } from '../iso.js';
import { curve, dot, fill, line, lines, ORANGE, orange, PAPER, softShadow, streaks, tone } from '../pencil.js';

const G = { legL: 0.36, legR: 0.62, h: 31, beam: 7, r: 0.5, ri: 0.2 };
const x1Of = (s) => s.x - 0.95;
const x2Of = (s) => s.x + 1.14;

// The arch's geometry, for drawing it in two parts around the belt (see archNear in iso.js).
export const scannerArch = (s) => ({ ...G, x1: x1Of(s), x2: x2Of(s), y1: s.y1, y2: s.y2 });

// The housing's cutaway: a recess with a circuit board, a vertical rail, and two bent pipes.
function machinery(front, u1, u2, z1, z2) {
  const well = faceRect(front, u1, z1, u2, z2, 1.6);
  fill(well, tone(0.12));
  streaks(well, Math.PI / 2, 1, 0.22, 0.4);
  softShadow([front(u1, z2), front(u2, z2), front(u2, z2 - 1.2), front(u1 + fu(2), z2 - 1.2), front(u1 + fu(2), z1), front(u1, z1)], 0.12, 0.7);
  curve(well, 1, 0.95, true);
  const w = u2 - u1;
  // Circuit board: a framed block with ribs.
  const board = faceRect(front, u1 + w * 0.12, z1 + (z2 - z1) * 0.38, u1 + w * 0.68, z2 - (z2 - z1) * 0.18, 0.8);
  fill(board, PAPER);
  curve(board, 0.9, 0.95, true);
  for (let k = 1; k < 6; k++) {
    const u = u1 + w * 0.12 + (w * 0.56 * k) / 6;
    line(front(u, z1 + (z2 - z1) * 0.42), front(u, z2 - (z2 - z1) * 0.22), 0.5, 0.7, { single: true });
  }
  // Vertical rail on the right.
  const rail = faceRect(front, u1 + w * 0.76, z1 + 1.2, u1 + w * 0.9, z2 - 3, 0.6);
  fill(rail, PAPER);
  curve(rail, 0.7, 0.9, true);
  for (let z = z1 + 3; z < z2 - 4; z += 2.2) line(front(u1 + w * 0.79, z), front(u1 + w * 0.87, z), 0.45, 0.7, { single: true });
  // Pipes: in from the top, round the board, out at the bottom.
  const pipePath = (pts, wPx) => {
    const p = pts.map(([u, z]) => front(u, z));
    lines(p, wPx, 0.9);
    lines(p, wPx * 0.55, 1, false, { color: [244, 233, 214], single: true });
  };
  pipePath(
    [
      [u1 + w * 0.3, z2 - 0.2],
      [u1 + w * 0.3, z2 - (z2 - z1) * 0.12],
      [u1 + w * 0.55, z2 - (z2 - z1) * 0.12]
    ],
    2.4
  );
  pipePath(
    [
      [u1 + w * 0.08, z1 + (z2 - z1) * 0.25],
      [u1 + w * 0.5, z1 + (z2 - z1) * 0.25],
      [u1 + w * 0.5, z1 + 0.2]
    ],
    2.4
  );
  dot(front(u1 + w * 0.6, z1 + (z2 - z1) * 0.3), 1.2, PAPER, 0.5);
}

export function scanner(s) {
  const x1 = x1Of(s);
  const x2 = x2Of(s);
  const xr = x2 - G.legR;
  contactShadow(x1 - 0.05, s.y1 - 0.05, x1 + G.legL + 0.05, s.y2 + 0.05);
  contactShadow(xr - 0.05, s.y1 - 0.05, x2 + 0.05, s.y2 + 0.05);
  basePlate(x1 - 0.07, s.y1 - 0.07, x1 + G.legL + 0.07, s.y2 + 0.07, 1.1);
  basePlate(xr - 0.07, s.y1 - 0.07, x2 + 0.07, s.y2 + 0.07, 1.1);
  const front = arch({ x1, x2, y1: s.y1, y2: s.y2, h: G.h, legL: G.legL, legR: G.legR, beam: G.beam, r: G.r, ri: G.ri });
  const span = x2 - x1;
  machinery(front, span - G.legR + 0.07, span - 0.07, 3, G.h - G.beam - 1.5);
  // Screws on the left leg and the beam.
  for (const [u, z] of [
    [0.09, 3],
    [G.legL - 0.09, 3],
    [0.12, G.h - 6],
    [span - 0.12, G.h - 6]
  ]) {
    screw(front, u, z, 0.9);
  }
  // A seam where the beam meets the legs.
  line(front(0, G.h - G.beam - 1), front(G.legL, G.h - G.beam - 1), 0.5, 0.45, { single: true });
  // The housing's outer side: a bolted service panel with a status light.
  const side = faceX(x2, s.y2);
  const depth = s.y2 - s.y1;
  const panel = faceRect(side, 0.1, 5, depth - 0.1, 21, 1.4);
  curve(panel, 0.8, 0.85, true);
  for (const [u, z] of [
    [0.16, 6.4],
    [depth - 0.16, 6.4],
    [0.16, 19.6],
    [depth - 0.16, 19.6]
  ]) {
    screw(side, u, z, 0.8);
  }
  for (let z = 9; z < 15; z += 1.6) line(side(0.22, z), side(depth - 0.22, z), 0.5, 0.6, { single: true });
  dot(side(depth / 2, 17.4), 1.2, PAPER, 0.5);
}

// The status light on the housing's side, orange while a bug is armed for the next review. Drawn every frame.
export function armedLight(s, on) {
  if (!on) return;
  const side = faceX(x2Of(s), s.y2);
  dot(side((s.y2 - s.y1) / 2, 17.4), 1.6, orange(), 0.6);
}

// The scan head under the beam, drawn every frame, and its light, which shows and pulses only while a PR is inspected.
export function scanBeam(s, inspecting, tick) {
  const cx = s.x;
  const cy = (s.y1 + s.y2) / 2;
  const zi = G.h - G.beam;
  cylinder(cx, cy, 0.08, zi - 3, 3, { shade: 0.2 });
  for (let z = zi - 2.6; z < zi; z += 0.8) {
    const ring = [iso(cx - 0.08, cy + 0.08, z), iso(cx + 0.08, cy - 0.08, z)];
    line(ring[0], ring[1], 0.4, 0.5, { single: true });
  }
  cylinder(cx, cy, 0.2, zi - 7, 4, { shade: 0.2 });
  cylinder(cx, cy, 0.11, zi - 9.5, 2.5, { shade: 0.25 });
  const lensZ = zi - 9.5;
  const lens = [iso(cx - 0.08, cy, lensZ), iso(cx, cy - 0.08, lensZ), iso(cx + 0.08, cy, lensZ), iso(cx, cy + 0.08, lensZ)];
  fill(lens, tone(0.6));
  if (!inspecting) return; // the beam shows only while scanning

  const strength = 0.6 + Math.sin(tick * 0.3) * 0.25;
  const apex = iso(cx, cy, lensZ);
  const zb = 5.6;
  const y1 = cy - 0.32;
  const y2 = cy + 0.32;
  const xa = cx - 0.42;
  const xb = cx + 0.42;
  fill([apex, iso(xa, y2, zb), iso(xb, y2, zb), iso(xb, y1, zb)], orange(0.2 * strength));
  for (let n = 0; n <= 10; n++) {
    const t = n / 10;
    line(apex, iso(xa + (xb - xa) * t, y2, zb), 0.45, strength, { color: ORANGE, single: true });
  }
  for (let n = 0; n <= 4; n++) line(apex, iso(xb, y1 + ((y2 - y1) * n) / 4, zb), 0.45, strength * 0.8, { color: ORANGE, single: true });
  lines([iso(xa, y2, zb), iso(xb, y2, zb), iso(xb, y1, zb)], 0.8, strength, false, { color: ORANGE, single: true });
  const k = Math.sin(tick * 0.14) * 0.5 + 0.5;
  const z = zb + (lensZ - zb) * k;
  const shrink = k;
  const ya = cy + 0.32 * (1 - shrink);
  fill([iso(cx - 0.42 * (1 - shrink), ya, z), iso(cx + 0.42 * (1 - shrink), ya, z), iso(cx + 0.42 * (1 - shrink), ya, z + 0.6), iso(cx - 0.42 * (1 - shrink), ya, z + 0.6)], orange(0.85));
}
