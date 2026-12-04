// The robot arm that lifts issues out of the bin. The base, turret and column are static; the arm moves.
// Modelled on the reference: a bolted machine base with louvres, a turret with a window, a round column,
// flat links joined by discs, a ribbed hose into the shoulder, and a two-finger gripper.

import {
  add,
  basePlate,
  block,
  contactShadow,
  cross,
  cylinder,
  disc,
  faceRect,
  faceX,
  faceY,
  facing,
  fu,
  HZ, 
  hose,
  m2s,
  mul,
  norm,
  prism,
  roundedBox,
  screw,
  sub,
  tube,
  v3
} from '../iso.js';
import { CLAW_DROP, GRIP } from '../layout.js';
import { curve, fill, line, PAPER, softShadow, tone } from '../pencil.js';
import { issueSheet } from './items.js';

const LINK = 2.5; // each link's length, in grid units
const UPPER_OFFSET = 0.19; // the upper arm sits this far along the joint axis from the forearm, side by side

function louvres(face, u1, u2, z1, z2, n) {
  const panel = faceRect(face, u1, z1, u2, z2, 1.4);
  fill(panel, PAPER);
  curve(panel, 0.9, 0.9, true);
  const step = (z2 - z1) / (n + 1);
  for (let k = 1; k <= n; k++) {
    const z = z1 + step * k;
    const slot = faceRect(face, u1 + fu(2.4), z - 0.45, u2 - fu(2.4), z + 0.45, 0.5);
    fill(slot, tone(0.3));
    curve(slot, 0.5, 0.7, true);
  }
}

export function craneBase(b) {
  const { x1, y1, x2, y2 } = b;
  const cx = (x1 + x2) / 2;
  const cy = (y1 + y2) / 2;
  contactShadow(x1, y1, x2, y2);
  basePlate(x1, y1, x2, y2, 1.2);

  // Junction box on the floor in front, with an elbow pipe into the base.
  const j = { x1: x1 + 0.12, y1: y2 + 0.12, x2: x1 + 0.52, y2: y2 + 0.48 };
  contactShadow(j.x1, j.y1, j.x2, j.y2, 0.8);
  roundedBox(j.x1, j.y1, j.x2, j.y2, 0, 5, 0.05, { width: 0.9 });
  const jf = faceY(j.y2, j.x1);
  curve(faceRect(jf, 0.06, 1, j.x2 - j.x1 - 0.06, 4, 0.6), 0.6, 0.7, true);
  tube(v3(j.x2, (j.y1 + j.y2) / 2, 2.4 / HZ), v3(j.x2 + 0.18, (j.y1 + j.y2) / 2, 2.4 / HZ), 0.06);
  tube(v3(j.x2 + 0.18, (j.y1 + j.y2) / 2, 2.4 / HZ), v3(j.x2 + 0.18, y2 - 0.06, 2.4 / HZ), 0.06);

  // Body with louvres on both faces we see.
  const bx1 = x1 + 0.08;
  const by1 = y1 + 0.08;
  const bx2 = x2 - 0.08;
  const by2 = y2 - 0.08;
  roundedBox(bx1, by1, bx2, by2, 1.2, 9.8, 0.14);
  const front = faceY(by2, bx1);
  const side = faceX(bx2, by2);
  const w = bx2 - bx1;
  const d = by2 - by1;
  louvres(front, 0.22, w * 0.62, 3.4, 9.6, 4);
  louvres(side, d * 0.32, d - 0.22, 3.4, 8.2, 3);
  line(side(d * 0.2, 6), side(d * 0.2, 8.6), 1.4, 0.85, { single: true });
  for (const [face, len] of [
    [front, w],
    [side, d]
  ]) {
    for (const u of [0.18, len - 0.18]) {
      screw(face, u, 2.6, 0.9);
      screw(face, u, 9.8, 0.9);
    }
  }

  // Turret with a window, then a collar and the round column the arm turns on.
  roundedBox(cx - 0.44, cy - 0.44, cx + 0.44, cy + 0.44, 11, 5, 0.12);
  const tf = faceY(cy + 0.44, cx - 0.44);
  const win = faceRect(tf, 0.2, 12.4, 0.64, 14.6, 0.8);
  fill(win, tone(0.12));
  curve(win, 0.8, 0.9, true);
  for (const u of [0.1, 0.78]) screw(tf, u, 13.5, 0.8);
  cylinder(cx, cy, 0.3, 16, 1.8, { shade: 0.2 });
  cylinder(cx, cy, 0.22, 17.8, 5.6, { shade: 0.18 });
  // A band round the column, and the shadow of the shoulder on its top.
  cylinder(cx, cy, 0.25, 21, 1.2, { shade: 0.22 });
  block(cx - 0.001, cy - 0.001, cx + 0.001, cy + 0.001, 0, 0, { shade: 0 }); // keeps the turret's lines on top of the plate
}

// A flat link: a stadium between two joints, thick along `axis`.
function linkBar(a, b, width, axis, thick) {
  const dir = norm(sub(b, a));
  const across = norm(cross(axis, dir));
  const r = width / 2;
  const pts = [];
  const half = (c, from) => {
    for (let i = 0; i <= 10; i++) {
      const t = from + (i / 10) * Math.PI;
      pts.push(add(c, add(mul(dir, Math.cos(t) * r), mul(across, Math.sin(t) * r))));
    }
  };
  half(b, -Math.PI / 2);
  half(a, Math.PI / 2);
  const back = pts.map((p) => add(p, mul(axis, -thick / 2)));
  const near = prism(back, mul(axis, thick), { shade: 0.2, gap: 1.3 });
  // A shallow groove along the link's face.
  const n = facing(axis) ? thick / 2 : -thick / 2;
  const g1 = add(add(a, mul(dir, r * 1.2)), mul(axis, n));
  const g2 = add(add(b, mul(dir, -r * 1.2)), mul(axis, n));
  line(m2s(add(g1, mul(across, r * 0.35))), m2s(add(g2, mul(across, r * 0.35))), 0.5, 0.45, { single: true });
  line(m2s(add(g1, mul(across, -r * 0.35))), m2s(add(g2, mul(across, -r * 0.35))), 0.5, 0.45, { single: true });
  return near;
}

// The gripper hangs from the wrist: a stem, a crossbar, and two fingers hung from the crossbar's ends, so every
// part is attached to the one above it. The fingers close on an issue or open when empty.
const FINGER_TIP = 1.6; // the fingertips hang this far below the claw's drop
export const clawBottom = (z) => z - CLAW_DROP - FINGER_TIP;

function gripper(wrist, carrying) {
  const z = wrist.z;
  const spread = carrying ? 0.38 : 0.46; // finger centre from the wrist; a sheet is 0.68 long, so closed tips reach under it
  const barTop = z - 4.2;
  const barBottom = barTop - 1.6;
  const bottom = clawBottom(z);
  cylinderAt(wrist.x, wrist.y, 0.07, barTop - 0.2, z - barTop - 1.6);
  roundedBox(wrist.x - spread - 0.07, wrist.y - 0.09, wrist.x + spread + 0.07, wrist.y + 0.09, barBottom, barTop - barBottom, 0.04, { width: 0.9 });
  const finger = (fx) => {
    block(fx - 0.035, wrist.y - 0.07, fx + 0.035, wrist.y + 0.07, bottom, barBottom - bottom, { width: 0.8 });
    // A tip turned in under the issue.
    const inward = fx < wrist.x ? 0.08 : -0.08;
    block(Math.min(fx, fx + inward), wrist.y - 0.07, Math.max(fx, fx + inward), wrist.y + 0.07, bottom, 0.9, { width: 0.7 });
    // The pin it pivots on, at the crossbar.
    disc(v3(fx, wrist.y + 0.09, (barBottom + 0.8) / HZ), v3(0, 1, 0), 0.045, 0.03, { rings: [] });
  };
  finger(wrist.x - spread);
  if (carrying) issueSheet(wrist.x, wrist.y, z - CLAW_DROP - GRIP);
  finger(wrist.x + spread);
}

function cylinderAt(x, y, r, z0, h) {
  cylinder(x, y, r, z0, h, { shade: 0.2 });
}

// Where the arm's joints are for a wrist position: two equal links in the vertical plane through shoulder and
// wrist, the elbow bent upward. bend is how far the elbow rises off the straight line (0 when fully stretched).
export function armPose(wrist, shoulderAt) {
  const S = v3(shoulderAt.x, shoulderAt.y, shoulderAt.z / HZ);
  const Wr = v3(wrist.x, wrist.y, wrist.z / HZ);
  const flat = Math.hypot(Wr.x - S.x, Wr.y - S.y);
  const h = flat > 1e-6 ? v3((Wr.x - S.x) / flat, (Wr.y - S.y) / flat, 0) : v3(1, 0, 0);
  const rise = Wr.z - S.z;
  const reach = Math.hypot(flat, rise);
  const bend = reach >= 2 * LINK ? 0 : Math.sqrt(LINK * LINK - (reach / 2) ** 2);
  const along = reach > 0 ? flat / 2 - (rise / reach) * bend : 0;
  const up = S.z + rise / 2 + (reach > 0 ? (flat / reach) * bend : bend);
  const E = v3(S.x + h.x * along, S.y + h.y * along, up);
  const axis = v3(-h.y, h.x, 0); // the joints turn about this horizontal axis
  return { S, E, Wr, axis, bend };
}

// Draws the arm, hose and gripper in the pose armPose gives.
export function craneArm(crane, shoulderAt) {
  const { S, E, Wr, axis } = armPose(crane, shoulderAt);

  // The upper arm rides on the side of the forearm that faces the viewer for most of the swing (-axis, from the
  // belt round the front to about 45°), and is always drawn over it, so the forearm reads as behind the arm. The
  // shoulder hub sits on the far side of the upper arm, behind it, between the two links.
  const side = mul(axis, -UPPER_OFFSET);
  const S2 = add(S, side);
  const E2 = add(E, side);
  const hub = add(S2, mul(axis, (0.2 + 0.34) / 2));

  // Hose from the turret up into the back of the shoulder hub.
  const start = v3(S.x - 0.2, S.y + 0.32, 16 / HZ);
  const end = add(hub, mul(axis, facing(axis) ? -0.2 : 0.2));
  const ctrl = v3(start.x - 0.1, start.y + 0.05, S.z + 0.25);
  const pts = Array.from({ length: 16 }, (_, i) => {
    const t = i / 15;
    const k = (1 - t) * (1 - t);
    return add(add(mul(start, k), mul(ctrl, 2 * (1 - t) * t)), mul(end, t * t));
  });
  hose(pts, 6);

  // Things behind the arm's plane first, then the arm, then what's in front.
  const wristUnder = { x: Wr.x, y: Wr.y, z: crane.z };
  const armFacesUs = facing(axis);
  if (!armFacesUs) gripper(wristUnder, crane.carrying);
  linkBar(E, Wr, 0.28, axis, 0.17);
  disc(Wr, axis, 0.17, 0.24, { rings: [0.5] });
  disc(hub, axis, 0.3, 0.34, { rings: [0.66, 0.36, 0.14] });
  linkBar(S2, E2, 0.36, axis, 0.2);
  disc(E2, axis, 0.24, 0.28, { rings: [0.6, 0.3] });
  if (armFacesUs) gripper(wristUnder, crane.carrying);
  void softShadow;
}
