// Server rack: rounded body on four feet, a vented lid, a front with a door and a control panel, and a
// side panel with a fan or louvres. Matches the study page (rack.html).

import { block, FACE_PX, faceOval, faceRect, fu, fz, iso, roundedBox, screw } from '../iso.js';
import { capsule, clipTo, curve, ellipse, fill, line, PAPER, pen, roundRect, softShadow, streaks, tone } from '../pencil.js';

// Racks are drawn at RACK_SCALE times their detailed design size. The footprint passed in is the final one; the
// rack is designed at footprint / RACK_SCALE and scaled about its back corner, with lines kept at normal weight.
export const RACK_SCALE = 1.15;

export function drawRack(x1, y1, x2, y2, wall, sideKind, scale = RACK_SCALE) {
  const ctx = pen.ctx;
  const anchor = iso(x1, y1, 0);
  const prevScale = pen.lineScale;
  ctx.save();
  ctx.translate(anchor.x, anchor.y);
  ctx.scale(scale, scale);
  ctx.translate(-anchor.x, -anchor.y);
  pen.lineScale = prevScale / scale;
  try {
    drawRackAtDesignSize(x1, y1, x1 + (x2 - x1) / scale, y1 + (y2 - y1) / scale, wall, sideKind);
  } finally {
    pen.lineScale = prevScale;
    ctx.restore();
  }
}

function drawRackAtDesignSize(x1, y1, x2, y2, wall, sideKind) {
  const r = 0.13;
  const FOOT = 2.4;
  const BASE = 4.2;
  const TOP = 27.5;
  const along = wall === 'x';
  const lenF = along ? y2 - y1 : x2 - x1;
  const lenS = along ? x2 - x1 : y2 - y1;
  // Faces in (u, z), u running left to right on screen in grid units; n is the distance out of the face.
  const front = along ? (u, z, n = 0) => iso(x2 + n, y2 - u, z) : (u, z, n = 0) => iso(x1 + u, y2 + n, z);
  const side = along ? (u, z) => iso(x1 + u, y2, z) : (u, z) => iso(x2, y2 - u, z);

  const f = 0.2;
  for (const [fx, fy] of [[x1 + 0.05, y1 + 0.05], [x2 - 0.05 - f, y1 + 0.05], [x1 + 0.05, y2 - 0.05 - f], [x2 - 0.05 - f, y2 - 0.05 - f]]) {
    block(fx - 0.03, fy - 0.03, fx + f + 0.03, fy + f + 0.03, 0, 0.9, { width: 0.9 });
    block(fx + 0.03, fy + 0.03, fx + f - 0.03, fy + f - 0.03, 0.9, FOOT - 0.9, { width: 0.8 });
  }
  block(x1 + 0.07, y1 + 0.07, x2 - 0.07, y2 - 0.07, FOOT, BASE - FOOT, { width: 0.9 });

  roundedBox(x1, y1, x2, y2, BASE, TOP - BASE, r);
  drawLid(x1, y1, x2, y2, TOP, along);
  // The door sits beside the corner nearest the viewer: left of the front on the left wall, right on the right wall.
  drawFront(front, lenF, r, BASE, TOP, along);
  drawSide(side, lenS, r, BASE, TOP, sideKind);
}

function drawLid(x1, y1, x2, y2, z, along) {
  const P = (x, y) => iso(x, y, z);
  for (const [sx, sy] of [[x1 + 0.13, y1 + 0.13], [x2 - 0.13, y1 + 0.13], [x1 + 0.13, y2 - 0.13], [x2 - 0.13, y2 - 0.13]]) {
    const pts = ellipse(P, sx, sy, 0.035, 0.035, 12);
    fill(pts, PAPER);
    curve(pts, 0.6, 0.7, true);
  }
  const cx = (x1 + x2) / 2 - 0.02;
  const cy = (y1 + y2) / 2 - 0.02;
  const [hx, hy] = along ? [0.21, 0.42] : [0.42, 0.21];
  const vx1 = cx - hx;
  const vx2 = cx + hx;
  const vy1 = cy - hy;
  const vy2 = cy + hy;
  const outer = roundRect(P, vx1, vy1, vx2, vy2, 0.05, 0.05);
  const inner = roundRect(P, vx1 + 0.04, vy1 + 0.04, vx2 - 0.04, vy2 - 0.04, 0.03, 0.03);
  fill(outer, PAPER);
  fill(inner, PAPER);
  curve(outer, 1, 0.85, true);
  curve(inner, 0.6, 0.55, true);
  const n = 4; // vent slots
  for (let k = 0; k < n; k++) {
    const t = (k + 0.75) / (n + 0.5);
    if (along) {
      const x = vx1 + 0.05 + t * (vx2 - vx1 - 0.1);
      line(P(x, vy1 + 0.09), P(x, vy2 - 0.09), 1.3, 0.85);
    } else {
      const y = vy1 + 0.05 + t * (vy2 - vy1 - 0.1);
      line(P(vx1 + 0.09, y), P(vx2 - 0.09, y), 1.3, 0.85);
    }
  }
}

function drawFront(face, len, r, BASE, TOP, doorLeft) {
  const zLo = BASE + 2.2;
  const zHi = TOP - 3.8;
  const u0 = r + 0.08;
  const u1 = len - r - 0.08;
  const span = u1 - u0;
  const doorW = span * 0.34;
  const gap = 0.06;
  const door = doorLeft ? [u0, u0 + doorW] : [u1 - doorW, u1];
  const pan = doorLeft ? [u0 + doorW + gap, u1] : [u0, u1 - doorW - gap];

  curve(faceRect(face, u0 - 0.035, zLo - 1.1, u1 + 0.035, zHi + 1.1, 2.6), 0.65, 0.5, true);

  // Door
  const d = faceRect(face, door[0], zLo, door[1], zHi, 1.8);
  fill(d, PAPER);
  streaks(d, Math.PI / 2, 2.8, 0.06);
  curve(d, 1, 0.9, true);
  curve(faceRect(face, door[0] + fu(2.2), zLo + fz(2.2), door[1] - fu(2.2), zHi - fz(2.2), 1.2), 0.5, 0.35, true);
  // Four screws, one in each corner of the door.
  for (const u of [door[0] + fu(2.4), door[1] - fu(2.4)]) {
    for (const z of [zLo + 1.6, zHi - 1.6]) screw(face, u, z, 1.1);
  }
  drawHandle(face, doorLeft ? door[1] - fu(4.2) : door[0] + fu(4.2), (zLo + zHi) / 2, doorLeft);

  // Control panel, recessed: graphite tone along its top edge and the edge nearest the light.
  const p = faceRect(face, pan[0], zLo, pan[1], zHi, 1.8);
  fill(p, PAPER);
  softShadow([face(pan[0], zHi), face(pan[1], zHi), face(pan[1], zHi - 0.9), face(pan[0] + fu(1.4), zHi - 0.9), face(pan[0] + fu(1.4), zLo), face(pan[0], zLo)], 0.08, 0.6);
  curve(p, 1, 0.9, true);
  drawPanelRows(face, pan[0], pan[1], zLo, zHi);

  line(face(u0, BASE + 1.1), face(u1, BASE + 1.1), 0.55, 0.45);
}

// A D-handle standing off the door on two short posts. The posts run out of the face, so the grip
// sits in front of the door, shifted along the face's outward direction, with its shadow on the door behind.
function drawHandle(face, hu, hzMid, leftWall) {
  const OUT = 0.11;               // stand-off, grid units
  const hz0 = hzMid - 3.6;
  const hz1 = hzMid + 3.6;
  const post = [hz0 + 0.9, hz1 - 0.9];
  // Shadow of the grip on the door, to the right of where it stands: the grip itself leans right on the
  // left wall (the face turns away from the light) and left on the right wall (the face turns toward it).
  const su = hu + fu(leftWall ? 2.4 : 0.9);
  softShadow(capsule(face(su, hz0 - 0.9), face(su, hz1 - 0.9), 2.2), 0.12, 0.9);
  for (const hz of post) {
    const plate = faceOval(face, hu, hz, 1.6, 1.5, 14);
    fill(plate, PAPER);
    curve(plate, 0.6, 0.75, true);
  }
  for (const hz of post) {
    const stem = capsule(face(hu, hz), face(hu, hz, OUT), 1.8);
    fill(stem, PAPER);
    streaks(stem, Math.PI / 2, 0.9, 0.16, 0.35);
    curve(stem, 0.7, 0.9, true);
  }
  const a = face(hu, hz0, OUT);
  const b = face(hu, hz1, OUT);
  const grip = capsule(a, b, 2.6);
  fill(grip, PAPER);
  // Shade the half of the grip turned away from the light.
  clipTo(grip, () => softShadow(capsule({ x: a.x + 1, y: a.y + 0.6 }, { x: b.x + 1, y: b.y + 0.6 }, 1.2), 0.12, 0.4));
  curve(grip, 1, 0.95, true);
}

// Three rows of indicators. Every row has the same padding to the panel's edges and the same gap between
// its elements; flexible elements take the space that's left. First and last elements line up in columns.
function drawPanelRows(face, ua, ub, zLo, zHi) {
  const PAD = 2.4;
  const GAP = 1.5;
  const H = 4;
  const rows = [
    [['lamp', 3.4], ['display', 0], ['pill', 2.6]],
    [['lamp', 3.4], ['diode', 2.2], ['diode', 2.2], ['bars', 0], ['pill', 2.6]],
    [['lamp', 3.4], ['diode', 2.2], ['readout', 0], ['readout', 0], ['pill', 2.6]]
  ];
  const widthPx = (ub - ua) * FACE_PX;
  const step = (zHi - zLo) / 3;
  rows.forEach((row, i) => {
    const z = zHi - step * (i + 0.5);
    const fixed = row.reduce((s, [, w]) => s + w, 0);
    const flex = row.filter(([, w]) => w === 0).length;
    const flexW = flex ? (widthPx - 2 * PAD - GAP * (row.length - 1) - fixed) / flex : 0;
    const gap = flex ? GAP : (widthPx - 2 * PAD - fixed) / (row.length - 1);
    let x = PAD;
    for (const [kind, w0] of row) {
      const w = w0 || flexW;
      const cu = ua + fu(x + w / 2);
      element(face, kind, cu, z, w, H);
      x += w + gap;
    }
  });
}

function element(face, kind, cu, z, w, h) {
  const hz = fz(h) / 2;
  const hw = fu(w) / 2;
  if (kind === 'lamp' || kind === 'pill') {
    const rx = w / 2;
    const ry = kind === 'pill' ? h / 2 + 0.4 : h / 2 - 0.2;
    const outer = faceOval(face, cu, z, rx, ry, 18);
    fill(outer, PAPER);
    curve(outer, 0.75, 0.9, true);
    const inner = faceOval(face, cu, z, rx - 0.7, ry - 0.7, 14);
    fill(inner, tone(0.12));
    curve(inner, 0.45, 0.55, true);
    return;
  }
  if (kind === 'diode') {
    const pts = faceRect(face, cu - hw, z - hz * 0.7, cu + hw, z + hz * 0.7, 0.6);
    fill(pts, PAPER);
    curve(pts, 0.65, 0.85, true);
    return;
  }
  if (kind === 'bars') {
    for (const dz of [hz * 0.5, -hz * 0.5]) {
      const pts = faceRect(face, cu - hw, z + dz - fz(0.65), cu + hw, z + dz + fz(0.65), 0.35);
      fill(pts, PAPER);
      curve(pts, 0.55, 0.85, true);
    }
    return;
  }
  if (kind === 'display') {
    const pts = faceRect(face, cu - hw, z - hz, cu + hw, z + hz, 0.8);
    fill(pts, PAPER);
    curve(pts, 0.9, 0.9, true);
    const glass = faceRect(face, cu - hw + fu(0.8), z - hz + fz(0.8), cu + hw - fu(0.8), z + hz - fz(0.8), 0.4);
    fill(glass, tone(0.12));
    for (let u = cu - hw + fu(2); u < cu + hw - fu(3.5); u += fu(1.4)) line(face(u, z - hz * 0.4), face(u, z + hz * 0.4), 0.35, 0.45, { single: true });
    return;
  }
  // readout: a framed box with three ribs
  const pts = faceRect(face, cu - hw, z - hz, cu + hw, z + hz, 0.7);
  fill(pts, PAPER);
  curve(pts, 0.8, 0.9, true);
  for (const dz of [-hz * 0.45, 0, hz * 0.45]) line(face(cu - hw + fu(0.9), z + dz), face(cu + hw - fu(0.9), z + dz), 0.4, 0.6, { single: true });
}

function drawSide(face, len, r, BASE, TOP, kind) {
  const zLo = BASE + 2.2;
  const zHi = TOP - 3.8;
  const u0 = r + 0.03;
  const u1 = len - r - 0.03;
  curve(faceRect(face, u0, zLo, u1, zHi, 2), 0.9, 0.85, true);
  curve(faceRect(face, u0 + fu(1.6), zLo + fz(1.6), u1 - fu(1.6), zHi - fz(1.6), 1.4), 0.45, 0.3, true);
  for (const [u, z] of [[u0 + fu(3), zLo + 1.6], [u1 - fu(3), zLo + 1.6], [u0 + fu(3), zHi - 1.6], [u1 - fu(3), zHi - 1.6]]) screw(face, u, z, 1.1);
  const cu = (u0 + u1) / 2;
  const cz = (zLo + zHi) / 2;
  if (kind === 'fan') {
    fan(face, cu, cz, Math.min(11, ((u1 - u0) * FACE_PX) / 2 - 1.2));
    return;
  }
  for (let k = 0; k < 6; k++) {
    const z = zHi - 3.4 - k * 2.4;
    const pts = faceRect(face, u0 + fu(3.2), z - 0.55, u1 - fu(3.2), z + 0.55, 0.5);
    fill(pts, tone(0.1));
    curve(pts, 0.6, 0.8, true);
  }
}

function fan(face, cu, cz, R) {
  const at = (a, rr) => face(cu + fu(Math.cos(a) * rr), cz + fz(Math.sin(a) * rr));
  const rim = faceOval(face, cu, cz, R, R, 36);
  fill(rim, PAPER);
  curve(rim, 1.1, 0.9, true);
  const well = faceOval(face, cu, cz, R - 1.3, R - 1.3, 32);
  fill(well, tone(0.12));
  curve(well, 0.6, 0.7, true);
  for (let k = 0; k < 8; k++) {
    const a = (k / 8) * Math.PI * 2 + 0.2;
    const blade = [at(a - 0.16, 2.8), at(a + 0.12, 2.8), at(a + 0.42, R - 1.5), at(a + 0.02, R - 1.5)];
    fill(blade, PAPER);
    streaks(blade, Math.PI / 2, 1.2, 0.12, 0.35);
    line(blade[0], blade[3], 0.6, 0.8);
    line(blade[1], blade[2], 0.6, 0.8);
    line(blade[3], blade[2], 0.45, 0.5, { single: true });
  }
  const hub = faceOval(face, cu, cz, 2.8, 2.8, 16);
  fill(hub, PAPER);
  curve(hub, 0.8, 0.9, true);
  const dot = faceOval(face, cu, cz, 0.9, 0.9, 10);
  fill(dot, tone(0.15));
  curve(dot, 0.45, 0.7, true);
}

