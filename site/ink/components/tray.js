// The tray at the end of the line that ready pull requests drop into. Drawn in three passes so the pile sits
// inside it: the base and far walls, then the pile, then the near walls.

import { block, contactShadow, iso, onFloor } from '../iso.js';
import { fill, line, PAPER, tone } from '../pencil.js';

const WALL = 0.12;
const WALL_H = 5;

export function trayBack(t) {
  contactShadow(t.x1, t.y1, t.x2, t.y2);
  block(t.x1, t.y1, t.x2, t.y2, 0, 1, { width: 1 });
  block(t.x1, t.y1, t.x2, t.y1 + WALL, 1, WALL_H, { width: 1, shade: 0.1 });
  block(t.x1, t.y1, t.x1 + WALL, t.y2, 1, WALL_H, { width: 1, shade: 0.1 });
  fill([iso(t.x1 + WALL, t.y1 + WALL, 1.1), iso(t.x2 - WALL, t.y1 + WALL, 1.1), iso(t.x2 - WALL, t.y2 - WALL, 1.1), iso(t.x1 + WALL, t.y2 - WALL, 1.1)], tone(0.1));
}

// Ready PRs, stacked a little untidily: paper boxes with a tick on the lid. They are done, so they are not orange.
export function trayPile(t, ready) {
  const cx = (t.x1 + t.x2) / 2;
  const cy = (t.y1 + t.y2) / 2;
  for (let n = 0; n < Math.min(ready, t.pileMax); n++) {
    const ox = (((n * 37) % 5) - 2) * 0.03;
    const oy = (((n * 53) % 5) - 2) * 0.03;
    const z = 1 + n * t.step;
    block(cx + ox - 0.38, cy + oy - 0.38, cx + ox + 0.38, cy + oy + 0.38, z, t.step, { fill: PAPER, width: 0.9, shade: 0.14 });
    const lid = onFloor(z + t.step);
    line(lid(cx + ox - 0.12, cy + oy), lid(cx + ox - 0.03, cy + oy + 0.1), 1.2, 0.85, { overB: false });
    line(lid(cx + ox - 0.03, cy + oy + 0.1), lid(cx + ox + 0.15, cy + oy - 0.12), 1.2, 0.85, { overA: false });
  }
}

export function trayFront(t) {
  block(t.x1, t.y2 - WALL, t.x2, t.y2, 1, WALL_H, { width: 1.1 });
  block(t.x2 - WALL, t.y1, t.x2, t.y2, 1, WALL_H, { width: 1.1 });
}
