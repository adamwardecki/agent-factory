// The Agent Factory user: a little cream character at a round café table by the right wall, having a coffee while
// the factory turns its issues into pull requests. After the router in the old synthwave page, drawn in ink: a
// boxy body with a rounded top, arm stubs, dot eyes and rosy cheeks.

import { cylinder, iso } from '../iso.js';
import { curve, dot, fill, INK, line, orange, PAPER, pen, rgba, softShadow, streaks } from '../pencil.js';

const S = 1.05; // as tall and wide as the ghosts
const CREAM = '#f7e2bb';
const SEAT_Z = 5; // the stool's seat, in height units
const TOP_Z = 12.5; // the table top
// A sip every SIP_EVERY frames: the mug comes up over SIP_UP frames, stays at the mouth, and goes back down.
const SIP_EVERY = 660;
const SIP_UP = 40;
const SIP_HOLD = 70;

// How far the mug is lifted toward the mouth at a tick, 0 on the table to 1 at the mouth, eased at both ends.
export function sipLift(tick) {
  const t = (tick + SIP_EVERY - 150) % SIP_EVERY; // the first sip comes a few seconds in
  const k = t < SIP_UP ? t / SIP_UP : t < SIP_UP + SIP_HOLD ? 1 : t < 2 * SIP_UP + SIP_HOLD ? 1 - (t - SIP_UP - SIP_HOLD) / SIP_UP : 0;
  return k * k * (3 - 2 * k);
}

function ellipse(c, rx, ry, n = 24) {
  return Array.from({ length: n }, (_, i) => {
    const a = (i / n) * Math.PI * 2;
    return { x: c.x + Math.cos(a) * rx, y: c.y + Math.sin(a) * ry };
  });
}

function floorShadow(x, y, rx, ry, alpha) {
  if (!pen.shadows) return;
  softShadow(ellipse(iso(x, y, 0), rx, ry, 20), alpha, 3);
}

// The mug: a paper cup with an ink rim, dark coffee, and a loop handle on the side away from the face.
function mug(at, f, tilt) {
  const w = 4.2;
  const h = 7.5;
  const c = Math.cos(tilt);
  const s = Math.sin(tilt);
  const P = (u, v) => ({ x: at.x + f * (u * c - v * s), y: at.y + u * s + v * c });
  const body = [P(-w, -h), P(w, -h), P(w * 0.9, -1), P(w * 0.7, 0), P(-w * 0.7, 0), P(-w * 0.9, -1)];
  const handle = [P(w, -h * 0.75), P(w + 3, -h * 0.72), P(w + 3.4, -h * 0.4), P(w + 2.6, -h * 0.18), P(w * 0.95, -h * 0.2)];
  curve(handle, 1.2, 0.95);
  fill(body, PAPER);
  curve(body, 1.1, 0.95, true);
  const rim = [-w, -w * 0.5, 0, w * 0.5, w].map((u) => P(u, -h + Math.cos((u / w) * (Math.PI / 2)) * 1.2));
  fill([...rim, P(w * 0.5, -h - 1), P(-w * 0.5, -h - 1)], rgba(INK, 0.85));
  line(P(-w + 1, -h * 0.45), P(w - 1, -h * 0.45), 0.6, 0.5, { single: true });
  return P(0, -h - 1);
}

// Two wisps of steam rising off the cup and fading, drifting a little as they go.
function steam(top, tick, alpha) {
  if (alpha <= 0) return;
  for (const [dx, phase] of [
    [-1.5, 0],
    [2, 2.1]
  ]) {
    const pts = Array.from({ length: 9 }, (_, i) => {
      const t = i / 8;
      return { x: top.x + dx + Math.sin(tick * 0.06 + phase + t * 5) * 2.2 * t, y: top.y - 3 - t * 14 };
    });
    for (let i = 0; i + 1 < pts.length; i++) {
      line(pts[i], pts[i + 1], 0.9, alpha * 0.55 * (1 - i / pts.length), { single: true, overA: false, overB: false });
    }
  }
}

// A polygon with each corner rounded by up to radii[i] px (a quadratic curve between points cut back along the
// two edges), so boxes keep straight sides and only their corners soften.
function roundPoly(pts, radii) {
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const a = pts[(i + pts.length - 1) % pts.length];
    const b = pts[(i + 1) % pts.length];
    const r = Array.isArray(radii) ? radii[i] : radii;
    const da = Math.hypot(a.x - p.x, a.y - p.y);
    const db = Math.hypot(b.x - p.x, b.y - p.y);
    const ra = Math.min(r, da / 2) / da;
    const rb = Math.min(r, db / 2) / db;
    const p0 = { x: p.x + (a.x - p.x) * ra, y: p.y + (a.y - p.y) * ra };
    const p1 = { x: p.x + (b.x - p.x) * rb, y: p.y + (b.y - p.y) * rb };
    for (let k = 0; k <= 6; k++) {
      const t = k / 6;
      out.push({ x: (1 - t) ** 2 * p0.x + 2 * (1 - t) * t * p.x + t * t * p1.x, y: (1 - t) ** 2 * p0.y + 2 * (1 - t) * t * p.y + t * t * p1.y });
    }
  }
  return out;
}

// A cream arm stub from the shoulder to `tip`, square-ended with soft corners.
function armStub(shoulder, tip) {
  const dx = tip.x - shoulder.x;
  const dy = tip.y - shoulder.y;
  const len = Math.hypot(dx, dy) || 1;
  const n = { x: (-dy / len) * 3.4 * S, y: (dx / len) * 3.4 * S };
  const pts = roundPoly(
    [
      { x: shoulder.x + n.x, y: shoulder.y + n.y },
      { x: tip.x + n.x, y: tip.y + n.y },
      { x: tip.x - n.x, y: tip.y - n.y },
      { x: shoulder.x - n.x, y: shoulder.y - n.y }
    ],
    [0, 2, 2, 0]
  );
  fill(pts, CREAM);
  curve(pts, 1.1, 0.95, true);
}

// The user, sitting at `seat` (its base on screen), facing `f`. Returns where the cup goes at the mouth, and the arm
// on the cup side, which the café draws over the cup while it sips.
function userAvatar(seat, f, tick, lift) {
  const bob = Math.sin(tick * 0.05 + 1.1) * 0.8;
  const P = (u, v) => ({ x: seat.x + u * S, y: seat.y + v * S + bob * (-v / 40) });

  // Stubby cream feet under the front.
  for (const u of [-6, 6]) {
    const foot = roundPoly([P(u - 3.2, -1), P(u + 3.2, -1), P(u + 3.2, 2.2), P(u - 3.2, 2.2)], 1.4);
    fill(foot, CREAM);
    curve(foot, 1, 0.95, true);
  }
  // Both arms start inside the body and are drawn behind it, so only their lower ends show at its sides. The one on
  // the cup side comes out in front while it lifts the cup.
  const shoulder = P(f * 6, -19);
  const rest = P(f * 17, -11);
  const holding = P(f * 6, -16);
  const tip = { x: rest.x + (holding.x - rest.x) * lift, y: rest.y + (holding.y - rest.y) * lift };
  const arm = () => armStub(shoulder, tip);
  armStub(P(-f * 6, -19), P(-f * 17, -11));
  if (lift === 0) arm();

  // The body: one boxy shape, a little narrower at the top, its top corners rounder than its bottom ones.
  const body = roundPoly([P(-12, 0), P(-12.5, -30), P(-11, -38), P(11, -38), P(12.5, -30), P(12, 0)], [2.5, 3, 5, 5, 3, 2.5]);
  fill(body, CREAM);
  // Pencil shading down the side away from the light.
  streaks([P(7, -36), P(13, -34), P(13, 0), P(7, 0)], Math.PI / 2, 1.3, 0.13, 0.4);
  curve(body, 1.2, 0.95, true);


  // Ink dot eyes, glancing toward the cup; shut in happy arcs while it sips. Rosy cheeks and a small smile.
  for (const u of [-5, 5]) {
    const c = P(u + f * 0.6, -27);
    if (lift > 0.8) {
      const arc = [-2.6, -1.3, 0, 1.3, 2.6].map((k) => ({ x: c.x + k * S, y: c.y + (1 - Math.cos((k / 2.6) * (Math.PI / 2))) * 1.6 * S }));
      for (let i = 0; i + 1 < arc.length; i++) line(arc[i], arc[i + 1], 1.2, 0.95, { single: true, overA: false, overB: false });
      continue;
    }
    const eye = Array.from({ length: 14 }, (_, n) => {
      const t = (n / 14) * Math.PI * 2;
      return { x: c.x + Math.cos(t) * 1.9 * S, y: c.y + Math.sin(t) * 2.6 * S };
    });
    fill(eye, rgba(INK, 1));
    dot({ x: c.x - 0.5 * S, y: c.y - 0.9 * S }, 0.6 * S, PAPER, 0);
  }
  for (const u of [-8.5, 8.5]) dot(P(u, -22.5), 1.8 * S, orange(0.5), 0);
  const smile = [-1.8, -0.9, 0, 0.9, 1.8].map((k) => P(k, -22 + Math.cos((k / 1.8) * (Math.PI / 2)) * 0.9));
  for (let i = 0; i + 1 < smile.length; i++) line(smile[i], smile[i + 1], 0.9, 0.9, { single: true, overA: false, overB: false });

  return { mouth: { x: holding.x - f * 2 * S, y: holding.y + 1 * S }, arm };
}

// The café corner: stool, user, table and cup, back to front. Everything here moves or stands in front of
// something that moves, so it is all drawn live, as one piece in the depth sort.
export function cafe(c, tick) {
  const { table, seat } = c;
  const f = 1; // facing the table, and past it the scanner and the tray, where its pull requests come out
  const lift = sipLift(tick);

  // The stool: a round seat on a single leg.
  floorShadow(seat.x, seat.y, 12, 5, 0.1);
  cylinder(seat.x, seat.y, 0.04, 0, SEAT_Z - 1.2, { shade: 0.2, width: 0.8 });
  cylinder(seat.x, seat.y, 0.2, SEAT_Z - 1.2, 1.2, { shade: 0.15, width: 0.9 });
  const parts = userAvatar(iso(seat.x, seat.y, SEAT_Z), f, tick, lift);

  // The table: a round foot, a slim column and a round top with a lip.
  floorShadow(table.x, table.y, table.r * 46, table.r * 22, 0.12);
  cylinder(table.x, table.y, 0.2, 0, 0.8, { shade: 0.2, width: 0.9 });
  cylinder(table.x, table.y, 0.045, 0.8, TOP_Z - 2.2, { shade: 0.2, width: 0.9 });
  cylinder(table.x, table.y, table.r, TOP_Z - 1.4, 1.4, { shade: 0.15, topFill: PAPER });
  const saucer = iso(table.x - 0.14, table.y + 0.1, TOP_Z); // on the side nearest the user
  curve(ellipse(saucer, 7.5, 3.2, 20), 0.9, 0.85, true);

  // The cup sits on its saucer, or is up at the mouth mid-sip.
  const at = { x: saucer.x + (parts.mouth.x - saucer.x) * lift, y: saucer.y + (parts.mouth.y - saucer.y) * lift };
  const top = mug(at, f, -0.5 * lift);
  steam(top, tick, 1 - lift);
  // While it sips, the arm holding the cup goes over it.
  if (lift > 0) parts.arm();
}
