// The open-top bin of queued issues. Drawn in three passes so the issues sit inside it:
// the base and far walls, then the issues, then the near walls.

import { block, contactShadow, faceRect, faceX, faceY, fu, iso } from '../iso.js';
import { binSlot } from '../layout.js';
import { curve, dot, fill, line, orange, PAPER, tone } from '../pencil.js';
import { issueSheet } from './items.js';

const WALL = 0.12;

export function binBack(b) {
  contactShadow(b.x1, b.y1, b.x2, b.y2);
  block(b.x1 - 0.05, b.y1 - 0.05, b.x2 + 0.05, b.y2 + 0.05, 0, 3, { width: 1 });
  block(b.x1, b.y1, b.x2, b.y1 + WALL, 3, b.h, { width: 1, shade: 0.1 });
  block(b.x1, b.y1, b.x1 + WALL, b.y2, 3, b.h, { width: 1, shade: 0.1 });
  const inside = [iso(b.x1 + WALL, b.y1 + WALL, 3.1), iso(b.x2 - WALL, b.y1 + WALL, 3.1), iso(b.x2 - WALL, b.y2 - WALL, 3.1), iso(b.x1 + WALL, b.y2 - WALL, 3.1)];
  fill(inside, tone(0.1));
}

export function binContents(b, backlog) {
  const visible = Math.min(backlog.length, b.cap);
  for (let slot = 0; slot < visible; slot++) {
    const at = binSlot(slot);
    issueSheet(at.x, at.y, at.z);
  }
}

export function binFront(b) {
  block(b.x1, b.y2 - WALL, b.x2, b.y2, 3, b.h, { width: 1.1 });
  block(b.x2 - WALL, b.y1, b.x2, b.y2, 3, b.h, { width: 1.1 });
  // A vent on the side, and a label plate with one orange status dot on the front.
  const side = faceX(b.x2, b.y2);
  const vent = faceRect(side, 0.3, 5.5, 1.3, 12.5, 1);
  curve(vent, 0.8, 0.85, true);
  for (let z = 7; z < 12; z += 1.4) line(side(0.38, z), side(1.22, z), 0.6, 0.6, { single: true });
  const front = faceY(b.y2, b.x1);
  const plate = faceRect(front, 0.65, 6.5, 1.55, 12, 1);
  fill(plate, PAPER);
  curve(plate, 0.8, 0.85, true);
  line(front(0.75, 10.4), front(1.3, 10.4), 0.5, 0.6, { single: true });
  line(front(0.75, 8.8), front(1.2, 8.8), 0.5, 0.6, { single: true });
  dot(front(1.45 - fu(1.5), 8.8), 1.3, orange(), 0.5);
}
