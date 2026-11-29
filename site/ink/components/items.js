// The things that ride the line: issue sheets, and the pull request being built and reviewed.

import { block, iso, onFloor } from '../iso.js';
import { curve, dot, fill, line, orange, PAPER, roundRect, tone } from '../pencil.js';

// An issue: a sheet of paper with a couple of lines of text and an orange tag on one corner.
export function issueSheet(gx, gy, gz) {
  const hx = 0.34;
  const hy = 0.24;
  block(gx - hx, gy - hy, gx + hx, gy + hy, gz, 0.8, { fill: PAPER, width: 0.9, shade: 0.1 });
  const top = onFloor(gz + 0.8);
  line(top(gx - hx + 0.1, gy - 0.06), top(gx + hx - 0.16, gy - 0.06), 0.5, 0.6, { single: true });
  line(top(gx - hx + 0.1, gy + 0.06), top(gx + hx - 0.3, gy + 0.06), 0.5, 0.6, { single: true });
  fill([top(gx + hx - 0.16, gy - hy), top(gx + hx, gy - hy), top(gx + hx, gy - hy + 0.16)], orange());
}

// The issue on the line, with the planner's blueprint pinned across one corner once it has one.
export function crate(pipeline) {
  const { gx, gy, gz } = pipeline.cratePos;
  issueSheet(gx, gy, gz);
  if (!pipeline.hasBlueprint) return;
  const z = gz + 0.8;
  block(gx - 0.3, gy - 0.02, gx + 0.06, gy + 0.22, z, 0.3, { fill: PAPER, width: 0.6, shade: 0 });
  const top = onFloor(z + 0.3);
  for (const v of [0.05, 0.12, 0.19]) line(top(gx - 0.27, gy + v), top(gx + 0.03, gy + v), 0.4, 0.5, { single: true });
  for (const u of [-0.2, -0.1]) line(top(gx + u, gy + 0.01), top(gx + u, gy + 0.21), 0.4, 0.5, { single: true });
  dot(top(gx - 0.26, gy + 0.02), 1.3, tone(0.9), 0);
}

// The sheet folding up into the PR box at the end of building. pipeline.foldT runs from 0 to 1.
export function folding(pipeline) {
  const { gx, gy, gz } = pipeline.cratePos;
  const t = pipeline.foldT;
  const hx = 0.34 + (0.42 - 0.34) * t;
  const hy = 0.24 + (0.42 - 0.24) * t;
  const h = 0.8 + (5 - 0.8) * t;
  block(gx - hx, gy - hy, gx + hx, gy + hy, gz, h, { fill: t < 0.5 ? PAPER : orange(), width: 1, shade: 0.18 });
}

// The pull request: an orange box. Rebuilding fills a bar on its lid; review marks it with a tick or a cross.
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
  } else if (pipeline.state === 'REBUILDING') {
    const t = pipeline.buildProgress / 100;
    line(lid(gx - 0.2, gy - 0.1), lid(gx + 0.2, gy - 0.1), 0.5, 0.6, { single: true });
    line(lid(gx - 0.2, gy - 0.1), lid(gx - 0.2 + 0.4 * t, gy - 0.1), 2, 0.9, { single: true });
  }
}
