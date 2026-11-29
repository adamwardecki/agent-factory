// The furnace: the agent job's engine room, built in the same language as the reference's machines.
// A bolted plinth, a rounded body with a door and an instrument panel, a glowing firebox on the side,
// a box on top with a round chimney, and a junction box on the floor piped into the body.

import { basePlate, contactShadow, cylinder, faceOval, faceRect, faceX, faceY, fu, HZ, iso, roundedBox, screw, tube, v3 } from '../iso.js';
import { curve, dot, fill, line, orange, PAPER, softShadow, streaks, tone } from '../pencil.js';

export const CHIMNEY = { dx: -0.1, dy: -0.2, top: 36 };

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
  roundedBox(bx1, by1, bx2, by2, 1.4, 15, 0.16);
  const front = faceY(by2, bx1);
  const w = bx2 - bx1;
  // Door on the left, with an inset panel, a handle and four screws.
  const door = faceRect(front, 0.18, 3.2, w * 0.58, 14.4, 1.4);
  curve(door, 1, 0.95, true);
  curve(faceRect(front, 0.18 + fu(2.4), 3.2 + 1.2, w * 0.58 - fu(2.4), 14.4 - 1.2, 1), 0.5, 0.4, true);
  line(front(w * 0.52, 7.5), front(w * 0.52, 10.5), 1.6, 0.9, { single: true });
  for (const [u, z] of [
    [0.24, 4],
    [w * 0.58 - 0.07, 4],
    [0.24, 13.6],
    [w * 0.58 - 0.07, 13.6]
  ]) {
    screw(front, u, z, 0.9);
  }
  // Instrument panel on the right: a pressure gauge and two lamps.
  const ip = faceRect(front, w * 0.64, 3.2, w - 0.18, 14.4, 1.4);
  curve(ip, 0.9, 0.9, true);
  const gu = (w * 0.64 + w - 0.18) / 2;
  const gauge = faceOval(front, gu, 11, 4.2, 4.2, 24);
  fill(gauge, PAPER);
  curve(gauge, 1, 0.95, true);
  curve(faceOval(front, gu, 11, 3.2, 3.2, 20), 0.4, 0.5, true);
  const g = front(gu, 11);
  line(g, { x: g.x + 2.4, y: g.y - 2 }, 0.9, 0.95, { single: true });
  dot(front(gu - fu(2.4), 5.6), 1.3, orange(), 0.6);
  dot(front(gu + fu(2.4), 5.6), 1.3, PAPER, 0.6);

  // Firebox on the side: a bolted frame round an orange mouth behind a grille.
  const side = faceX(bx2, by2);
  const d = by2 - by1;
  const frame = faceRect(side, d * 0.2, 3.6, d * 0.8, 12.6, 1.4);
  fill(frame, PAPER);
  curve(frame, 1, 0.95, true);
  const mouth = faceRect(side, d * 0.28, 5, d * 0.72, 11.2, 1);
  fill(mouth, orange());
  softShadow(faceRect(side, d * 0.28, 9.8, d * 0.72, 11.2, 0.6), 0.2, 0.6);
  curve(mouth, 1, 0.95, true);
  for (let k = 1; k < 6; k++) line(side(d * 0.28 + (d * 0.44 * k) / 6, 5.2), side(d * 0.28 + (d * 0.44 * k) / 6, 11), 0.9, 0.9, { single: true });
  for (const [u, z] of [
    [d * 0.23, 4.4],
    [d * 0.77, 4.4],
    [d * 0.23, 11.8],
    [d * 0.77, 11.8]
  ]) {
    screw(side, u, z, 0.9);
  }
  // A heat vent above it.
  for (let z = 13.4; z < 15.4; z += 0.9) line(side(d * 0.3, z), side(d * 0.7, z), 0.6, 0.65, { single: true });

  // Box on top and the chimney.
  roundedBox(cx - 0.62, cy - 0.62, cx + 0.62, cy + 0.62, 16.4, 6, 0.12);
  const tf = faceY(cy + 0.62, cx - 0.62);
  for (const u of [0.1, 1.14]) {
    screw(tf, u, 17.6, 0.8);
    screw(tf, u, 21.2, 0.8);
  }
  const hx = cx + CHIMNEY.dx;
  const hy = cy + CHIMNEY.dy;
  cylinder(hx, hy, 0.3, 22.4, 1.6, { shade: 0.2 });
  cylinder(hx, hy, 0.22, 24, 10.6, { shade: 0.18 });
  const top = cylinder(hx, hy, 0.28, 34.6, 1.4, { shade: 0.2 });
  void top;
  const mouthTop = Array.from({ length: 20 }, (_, i) => {
    const a = (i / 20) * Math.PI * 2;
    return iso(hx + Math.cos(a) * 0.19, hy + Math.sin(a) * 0.19, 36);
  });
  fill(mouthTop, tone(0.55));
  streaks(mouthTop, 0.3, 1, 0.2);
}
