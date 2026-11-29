// The planner's desk against the left wall, with three sheets laid out on it.

import { block, contactShadow, onFloor } from '../iso.js';
import { curve, fill, line, PAPER, roundRect } from '../pencil.js';

export function desk(d) {
  contactShadow(d.x1, d.y1, d.x2, d.y2);
  block(d.x1, d.y1, d.x2, d.y2, 0, 2.2, { width: 0.9 });
  block(d.x1 + 0.06, d.y1 + 0.03, d.x2 - 0.01, d.y2 - 0.03, 2.2, 6, { width: 1.1 });
  const top = onFloor(8.2);
  for (let k = 0; k < 3; k++) {
    const y = d.y1 + 0.35 + k * 0.7;
    const sheet = roundRect(top, d.x1 + 0.18, y, d.x2 - 0.12, y + 0.5, 0.02, 0.02);
    fill(sheet, PAPER);
    curve(sheet, 0.6, 0.8, true);
    line(top(d.x1 + 0.24, y + 0.14), top(d.x2 - 0.18, y + 0.14), 0.45, 0.6, { single: true });
    line(top(d.x1 + 0.24, y + 0.28), top(d.x2 - 0.3, y + 0.28), 0.45, 0.6, { single: true });
  }
}
