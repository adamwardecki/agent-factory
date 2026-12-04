// The furnace: the agent job's engine room, built in the same language as the reference's machines.
// A bolted plinth, a rounded body with a door and an instrument panel, a glowing firebox on the side,
// a box on top with a round chimney, and a junction box on the floor piped into the body.

import { basePlate, contactShadow, cylinder, faceOval, faceRect, faceX, faceY, fu, HZ, iso, roundedBox, screw, tube, v3 } from '../iso.js';
import { FURNACE } from '../layout.js';
import { curve, dot, fill, line, PAPER, softShadow, streaks, tone } from '../pencil.js';

// The furnace was drawn for a 2.2-unit footprint; its parts scale with the footprint across, and more gently in
// height, so a bigger furnace stays squat rather than towering over the floor.
const K = (FURNACE.x2 - FURNACE.x1) / 2.2;
const KZ = Math.sqrt(K);
const z = (v) => v * KZ;

export const CHIMNEY = { dx: -0.1 * K, dy: -0.2 * K, top: z(36) };
// The top of the chimney, for the box round the furnace on screen.
export const FURNACE_TOP = z(36);

export function furnace(f) {
  const { x1, y1, x2, y2 } = f;
  const cx = (x1 + x2) / 2;
  const cy = (y1 + y2) / 2;
  contactShadow(x1, y1, x2, y2);
  basePlate(x1, y1, x2, y2, 1.4, { inset: 0.12 });

  // Junction box on the floor in front, piped into the body.
  const j = { x1: x1 + 0.25, y1: y2 + 0.15, x2: x1 + 0.75, y2: y2 + 0.6 };
  contactShadow(j.x1, j.y1, j.x2, j.y2, 0.8);
  roundedBox(j.x1, j.y1, j.x2, j.y2, 0, 6, 0.05, { width: 0.9 });
  const jf = faceY(j.y2, j.x1);
  curve(faceRect(jf, 0.07, 1.2, j.x2 - j.x1 - 0.07, 4.8, 0.6), 0.6, 0.7, true);
  tube(v3(j.x2, (j.y1 + j.y2) / 2, 3 / HZ), v3(j.x2 + 0.22, (j.y1 + j.y2) / 2, 3 / HZ), 0.07);
  tube(v3(j.x2 + 0.22, (j.y1 + j.y2) / 2, 3 / HZ), v3(j.x2 + 0.22, y2 - 0.12, 3 / HZ), 0.07);

  // Body.
  const bx1 = x1 + 0.12;
  const by1 = y1 + 0.12;
  const bx2 = x2 - 0.12;
  const by2 = y2 - 0.12;
  const top = 1.4 + z(15);
  roundedBox(bx1, by1, bx2, by2, 1.4, z(15), 0.16 * K);
  const front = faceY(by2, bx1);
  const w = bx2 - bx1;
  // Door on the left, with an inset panel, a handle and four screws.
  const door = faceRect(front, 0.18 * K, z(3.2), w * 0.58, z(14.4), 1.4);
  curve(door, 1, 0.95, true);
  curve(faceRect(front, 0.18 * K + fu(2.4), z(3.2) + 1.2, w * 0.58 - fu(2.4), z(14.4) - 1.2, 1), 0.5, 0.4, true);
  line(front(w * 0.52, z(7.5)), front(w * 0.52, z(10.5)), 1.6, 0.9, { single: true });
  for (const [u, h] of [
    [0.24 * K, z(4)],
    [w * 0.58 - 0.07, z(4)],
    [0.24 * K, z(13.6)],
    [w * 0.58 - 0.07, z(13.6)]
  ]) {
    screw(front, u, h, 0.9);
  }
  // Instrument panel on the right: a pressure gauge and two lamps.
  const ip = faceRect(front, w * 0.64, z(3.2), w - 0.18 * K, z(14.4), 1.4);
  curve(ip, 0.9, 0.9, true);
  const gu = (w * 0.64 + w - 0.18 * K) / 2;
  const gauge = faceOval(front, gu, z(11), 4.2 * K, 4.2 * K, 24);
  fill(gauge, PAPER);
  curve(gauge, 1, 0.95, true);
  curve(faceOval(front, gu, z(11), 3.2 * K, 3.2 * K, 20), 0.4, 0.5, true);
  const g = front(gu, z(11));
  line(g, { x: g.x + 2.4 * K, y: g.y - 2 * K }, 0.9, 0.95, { single: true });
  dot(front(gu - fu(2.4 * K), z(5.6)), 1.3, PAPER, 0.6);
  dot(front(gu + fu(2.4 * K), z(5.6)), 1.3, PAPER, 0.6);

  // Firebox on the side: a bolted frame round a shaded mouth behind a grille.
  const side = faceX(bx2, by2);
  const d = by2 - by1;
  const frame = faceRect(side, d * 0.2, z(3.6), d * 0.8, z(12.6), 1.4);
  fill(frame, PAPER);
  curve(frame, 1, 0.95, true);
  const mouth = faceRect(side, d * 0.28, z(5), d * 0.72, z(11.2), 1);
  fill(mouth, tone(0.55));
  softShadow(faceRect(side, d * 0.28, z(9.8), d * 0.72, z(11.2), 0.6), 0.2, 0.6);
  curve(mouth, 1, 0.95, true);
  const bars = 8;
  for (let k = 1; k < bars; k++) {
    const u = d * 0.28 + (d * 0.44 * k) / bars;
    line(side(u, z(5) + 0.2), side(u, z(11.2) - 0.2), 0.9, 0.9, { single: true });
  }
  for (const [u, h] of [
    [d * 0.23, z(4.4)],
    [d * 0.77, z(4.4)],
    [d * 0.23, z(11.8)],
    [d * 0.77, z(11.8)]
  ]) {
    screw(side, u, h, 0.9);
  }
  // A heat vent above it.
  for (let h = z(13.4); h < top - 0.4; h += 0.9) line(side(d * 0.3, h), side(d * 0.7, h), 0.6, 0.65, { single: true });

  // Box on top and the chimney.
  const half = 0.62 * K;
  const boxTop = top + z(6);
  roundedBox(cx - half, cy - half, cx + half, cy + half, top, z(6), 0.12 * K);
  const tf = faceY(cy + half, cx - half);
  for (const u of [0.1 * K, 2 * half - 0.1 * K]) {
    screw(tf, u, top + z(1.2), 0.8);
    screw(tf, u, boxTop - z(1.2), 0.8);
  }
  const hx = cx + CHIMNEY.dx;
  const hy = cy + CHIMNEY.dy;
  const collar = z(1.6);
  const rim = z(1.4);
  cylinder(hx, hy, 0.3 * K, boxTop, collar, { shade: 0.2 });
  cylinder(hx, hy, 0.22 * K, boxTop + collar, CHIMNEY.top - rim - boxTop - collar, { shade: 0.18 });
  cylinder(hx, hy, 0.28 * K, CHIMNEY.top - rim, rim, { shade: 0.2 });
  const mouthTop = Array.from({ length: 20 }, (_, i) => {
    const a = (i / 20) * Math.PI * 2;
    return iso(hx + Math.cos(a) * 0.19 * K, hy + Math.sin(a) * 0.19 * K, CHIMNEY.top);
  });
  fill(mouthTop, tone(0.55));
  streaks(mouthTop, 0.3, 1, 0.2);
}
