// The things that ride the line: issue cartridges, and the pull request being built and reviewed.

import { block, iso, onFloor } from '../iso.js';
import { curve, line, orange, PAPER, roundRect } from '../pencil.js';

// An issue cartridge: a flat box with a label inset on its lid. The issue being worked on is orange.
// turn: lay it across the other axis.
export function cartridge(gx, gy, gz, o = {}) {
  const [hx, hy] = o.turn ? [0.21, 0.38] : [0.38, 0.21];
  block(gx - hx, gy - hy, gx + hx, gy + hy, gz, 3, { fill: o.accent ? orange() : PAPER, width: 0.9, shade: o.accent ? 0.22 : 0.14 });
  const lid = onFloor(gz + 3);
  const label = roundRect(lid, gx - hx + 0.1, gy - hy + 0.08, gx + hx - 0.1, gy + hy - 0.08, 0.03, 0.03);
  curve(label, 0.55, 0.65, true);
}

// The crate on the belt: the active issue, with the planner's brief on top once it has one.
export function crate(pipeline) {
  const { gx, gy, gz } = pipeline.cratePos;
  cartridge(gx, gy, gz, { accent: true });
  if (!pipeline.hasBlueprint) return;
  const s = onFloor(gz + 3.3);
  const sheet = roundRect(s, gx - 0.26, gy - 0.15, gx + 0.2, gy + 0.13, 0.02, 0.02);
  block(gx - 0.26, gy - 0.15, gx + 0.2, gy + 0.13, gz + 3, 0.4, { width: 0.6, shade: 0 });
  curve(sheet, 0.5, 0.7, true);
  line(s(gx - 0.18, gy - 0.05), s(gx + 0.12, gy - 0.05), 0.45, 0.7, { single: true });
  line(s(gx - 0.18, gy + 0.04), s(gx + 0.02, gy + 0.04), 0.45, 0.7, { single: true });
}

// The pull request: an orange box. Building fills a bar on its lid; review marks it with a tick or a cross.
export function feature(pipeline) {
  const { gx, gy, gz } = pipeline.featurePos;
  const h = 5;
  block(gx - 0.42, gy - 0.42, gx + 0.42, gy + 0.42, gz, h, { fill: orange(), width: 1, shade: 0.22 });
  const lid = onFloor(gz + h);
  const plate = roundRect(lid, gx - 0.3, gy - 0.3, gx + 0.3, gy + 0.3, 0.04, 0.04);
  curve(plate, 0.6, 0.7, true);
  const c = iso(gx, gy, gz + h);
  const failed = pipeline.qaResult === 'FAIL' && (pipeline.state === 'QA_FAIL_HOLD' || pipeline.state === 'REVERTING_TO_BUILDER');
  const passed = pipeline.qaResult === 'PASS' && (pipeline.state === 'QA_PASS_HOLD' || pipeline.state === 'SHIPPING_OUT' || pipeline.state === 'DROPPING');
  if (failed) {
    line({ x: c.x - 8, y: c.y - 4 }, { x: c.x + 8, y: c.y + 4 }, 2.6, 0.95);
    line({ x: c.x + 8, y: c.y - 4 }, { x: c.x - 8, y: c.y + 4 }, 2.6, 0.95);
  } else if (passed) {
    line({ x: c.x - 8, y: c.y }, { x: c.x - 3, y: c.y + 4.5 }, 2.6, 0.95, { overB: false });
    line({ x: c.x - 3, y: c.y + 4.5 }, { x: c.x + 9, y: c.y - 5 }, 2.6, 0.95, { overA: false });
  } else if (pipeline.state === 'BUILDING' || pipeline.state === 'REBUILDING') {
    const t = pipeline.buildProgress / 100;
    line(lid(gx - 0.2, gy - 0.1), lid(gx + 0.2, gy - 0.1), 0.5, 0.6, { single: true });
    line(lid(gx - 0.2, gy - 0.1), lid(gx - 0.2 + 0.4 * t, gy - 0.1), 2, 0.9, { single: true });
  }
}
