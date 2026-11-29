// The status terminal against the right wall: a bolted box, a stem, and a tilted monitor showing a trace,
// with two pipes running from its side along the wall to a floor bracket.

import { add, basePlate, contactShadow, cylinder, faceRect, faceX, faceY, fu, HZ, m2s, mul, prism, roundedBox, screw, tube, v3 } from '../iso.js';
import { curve, dot, fill, lines, orange, PAPER, roundRect, streaks, tone } from '../pencil.js';

export function terminal(t) {
  const { x1, y1, x2, y2 } = t;
  const cx = (x1 + x2) / 2;
  const cy = (y1 + y2) / 2;
  const H = 12;

  // Pipes along the wall, behind the box's side, held by a bracket on the floor.
  const py = y1 + 0.22;
  const bracketX = (x2 + t.pipesTo) / 2;
  contactShadow(bracketX - 0.1, py - 0.16, bracketX + 0.1, py + 0.2, 0.8);
  basePlate(bracketX - 0.12, py - 0.18, bracketX + 0.12, py + 0.22, 0.8, { inset: 0.05 });
  roundedBox(bracketX - 0.07, py - 0.12, bracketX + 0.07, py + 0.16, 0.8, 9.5, 0.03, { width: 0.9 });
  for (const z of [3.8, 8]) tube(v3(x2 - 0.02, py, z / HZ), v3(t.pipesTo, py, z / HZ), 0.07);
  for (const z of [3.8, 8]) {
    const collar = [x2 + 0.18, x2 + 0.28];
    tube(v3(collar[0], py, z / HZ), v3(collar[1], py, z / HZ), 0.09);
  }

  // The box: rounded, on a plinth line, with a recessed panel and a hook on the front.
  contactShadow(x1, y1, x2, y2);
  roundedBox(x1, y1, x2, y2, 0, H, 0.07);
  const front = faceY(y2, x1);
  const w = x2 - x1;
  const panel = faceRect(front, 0.12, 3.2, w - 0.14, 9.2, 1);
  curve(panel, 0.85, 0.9, true);
  lines([front(w * 0.52, 7.6), front(w * 0.62, 7.6), front(w * 0.62, 5.6), front(w * 0.5, 5.6)], 0.8, 0.85);
  for (const [u, z] of [
    [0.06, 1.6],
    [w - 0.06, 1.6],
    [0.06, H - 1.4],
    [w - 0.06, H - 1.4]
  ]) {
    screw(front, u, z, 0.8);
  }
  const side = faceX(x2, y2);
  for (const [u, z] of [
    [0.1, 1.6],
    [y2 - y1 - 0.1, 1.6],
    [0.1, H - 1.4],
    [y2 - y1 - 0.1, H - 1.4]
  ]) {
    screw(side, u, z, 0.8);
  }
  line0(front, w);

  // Collar and stem.
  cylinder(cx, cy, 0.2, H, 1.6, { shade: 0.2 });
  cylinder(cx, cy, 0.09, H + 1.6, 6, { shade: 0.2 });

  // Monitor: a thick rounded panel tilted back, facing +y.
  const tilt = 0.32;
  const e1 = v3(1, 0, 0);
  const e2 = v3(0, -Math.sin(tilt), Math.cos(tilt));
  const n = v3(0, Math.cos(tilt), Math.sin(tilt));
  const MW = 0.66;
  const MH = 0.44;
  const base = v3(cx, cy + 0.05, (H + 7.4) / HZ);
  const c = add(base, mul(e2, MH));
  const at = (u, v) => add(c, add(mul(e1, u), mul(e2, v)));
  const shape = roundRect((u, v) => add(at(u, v), mul(n, -0.06)), -MW, -MH, MW, MH, 0.07, 0.07, 4);
  prism(shape, mul(n, 0.12), { shade: 0.22, gap: 1.2 });
  const face = (u, v) => m2s(add(at(u, v), mul(n, 0.06)));
  const screen = roundRect(face, -MW + 0.08, -MH + 0.08, MW - 0.08, MH - 0.08, 0.04, 0.04, 3);
  fill(screen, tone(0.42));
  streaks(screen, -0.5, 1.4, 0.25, 0.4);
  curve(screen, 0.9, 0.9, true);
  const trace = [
    [-0.46, -0.02],
    [-0.3, -0.02],
    [-0.2, 0.2],
    [-0.08, -0.16],
    [0.04, 0.12],
    [0.16, -0.1],
    [0.28, 0.05],
    [0.46, 0.05]
  ].map(([u, v]) => face(u, v));
  lines(trace, 1.4, 1, false, { color: [250, 244, 232], single: true });
  dot(trace[trace.length - 1], 1.4, orange(), 0);
  void fu;
  void PAPER;
}

function line0(front, w) {
  // A kick line along the bottom of the front.
  lines([front(0.04, 0.9), front(w - 0.04, 0.9)], 0.5, 0.45, false, { single: true });
}
