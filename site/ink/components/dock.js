// Shipping: the hazard-striped gate the finished pull request rides out through, and the bin of shipped ones.

import { arch, basePlate, block, contactShadow, fu, iso, screw } from '../iso.js';
import { clipTo, fill, INK, rgba, tone } from '../pencil.js';
import { cartridge } from './items.js';

// As tall as the scanner arch (scanner.js), so the two gates over the line match.
const GATE = { half: 1, leg: 0.42, h: 31, beam: 7, r: 0.4 };

// The arch's geometry, for drawing it in two parts around the belt (see archNear in iso.js).
export const gateArch = (beltX, d) => ({ x1: beltX - GATE.half, x2: beltX + GATE.half, y1: d.y1, y2: d.y2, h: GATE.h, legL: GATE.leg, legR: GATE.leg, beam: GATE.beam, r: GATE.r, ri: 0.14 });

// Diagonal hazard bands across a leg's front face, between heights z1 and z2.
function hazard(face, u1, u2, z1, z2) {
  const rect = [face(u1, z1), face(u2, z1), face(u2, z2), face(u1, z2)];
  const w = u2 - u1;
  clipTo(rect, () => {
    for (let z = z1 - 12; z < z2; z += 5.2) {
      fill([face(u1, z), face(u2, z + w * 20), face(u2, z + w * 20 + 2.6), face(u1, z + 2.6)], rgba(INK, 0.85));
    }
  });
}

// The gate straddles the belt that runs along y at x = beltX, between y1 and y2.
export function dockGate(beltX, d) {
  const x1 = beltX - GATE.half;
  const x2 = beltX + GATE.half;
  for (const lx of [x1, x2 - GATE.leg]) {
    contactShadow(lx - 0.05, d.y1 - 0.05, lx + GATE.leg + 0.05, d.y2 + 0.05);
    basePlate(lx - 0.08, d.y1 - 0.08, lx + GATE.leg + 0.08, d.y2 + 0.08, 1.2);
  }
  const front = arch({ x1, x2, y1: d.y1, y2: d.y2, h: GATE.h, legL: GATE.leg, legR: GATE.leg, beam: GATE.beam, r: GATE.r, ri: 0.14 });
  const span = x2 - x1;
  const zTop = GATE.h - GATE.beam - 2.6;
  hazard(front, 0.04, GATE.leg - 0.04, 1.6, zTop);
  hazard(front, span - GATE.leg + 0.04, span - 0.04, 1.6, zTop);
  // Screws where the beam meets each leg, and a seam line between them.
  for (const u of [0.1, GATE.leg - 0.1, span - GATE.leg + 0.1, span - 0.1]) screw(front, u, GATE.h - 2.6, 0.9);
  fill([front(GATE.leg + fu(3), GATE.h - 2), front(span - GATE.leg - fu(3), GATE.h - 2), front(span - GATE.leg - fu(3), GATE.h - 2.4), front(GATE.leg + fu(3), GATE.h - 2.4)], tone(0.15));
}

export function shipBinBack(b) {
  contactShadow(b.x1, b.y1, b.x2, b.y2);
  block(b.x1, b.y1, b.x2, b.y2, 0, 2, { width: 1 });
  block(b.x1, b.y1, b.x2, b.y1 + 0.2, 2, 8, { width: 1, shade: 0.1 });
  block(b.x1, b.y1, b.x1 + 0.2, b.y2, 2, 8, { width: 1, shade: 0.1 });
  fill([iso(b.x1 + 0.2, b.y1 + 0.2, 2.1), iso(b.x2 - 0.2, b.y1 + 0.2, 2.1), iso(b.x2 - 0.2, b.y2 - 0.2, 2.1), iso(b.x1 + 0.2, b.y2 - 0.2, 2.1)], tone(0.1));
}

export function shipBinFront(b, shipped) {
  const cx = (b.x1 + b.x2) / 2;
  const cy = (b.y1 + b.y2) / 2;
  for (let n = 0; n < Math.min(shipped, 3); n++) cartridge(cx, cy, 2 + n * 3, { turn: true });
  block(b.x1, b.y2 - 0.2, b.x2, b.y2, 2, 8, { width: 1.1 });
  block(b.x2 - 0.2, b.y1, b.x2, b.y2, 2, 8, { width: 1.1 });
}
