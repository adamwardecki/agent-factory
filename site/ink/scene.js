// Puts the components together. The static scene is drawn once into a cached layer; the live scene is
// redrawn every frame on top of it. Draw order is back to front.

import { assemblyPad, beltBase, beltClip, beltRails, beltSurface, cornerController, fixLoop } from './components/belt.js';
import { binBack, binContents, binFront } from './components/bin.js';
import { clawBottom, craneArm, craneBase } from './components/crane.js';
import { desk } from './components/desk.js';
import { chatter, smoke, sparks } from './components/effects.js';
import { furnace } from './components/furnace.js';
import { ghost } from './components/ghost.js';
import { crate, feature, folding } from './components/items.js';
import { drawRack } from './components/rack.js';
import { floor, grate, insetTile, planningBoard, plate, stripLight, walls } from './components/room.js';
import { armedLight, scanBeam, scanner, scannerArch } from './components/scanner.js';
import { terminal } from './components/terminal.js';
import { trayBack, trayFront, trayPile } from './components/tray.js';
import { archNear, boxHull, contactShadow, iso } from './iso.js';
import {
  ASSEMBLY_PAD,
  BELT_TOP,
  BELTS,
  BIN,
  CORNER_2,
  CORNER_CONTROLLER,
  CRANE_BASE,
  CRANE_SHOULDER,
  DESK,
  FIX_LOOP,
  FURNACE,
  GRATES,
  GRID,
  LAST_BELT,
  PLATES,
  RACKS,
  SCANNER,
  TERMINAL,
  TRAY,
  WALL_H
} from './layout.js';
import { clipInside, clipOutside, clipTo, moving, pen } from './pencil.js';

const INSET_TILES = [
  [5, 4],
  [9, 5],
  [2, 12],
  [11, 12],
  [4, 9],
  [8, 12]
];

function wallFittings() {
  const L = (u, z) => iso(0, u, z);
  const R = (u, z) => iso(u, 0, z);
  stripLight(R, 2.2, 5.2, 37.5, 40.5);
  stripLight(R, 12.4, 15.2, 37.5, 40.5);
  stripLight(L, 1.4, 4.6, 37.5, 40.5);
  stripLight(L, 12.2, 15.2, 37.5, 40.5);
  planningBoard(6.5, 10.3, 22, 39);
}

// The scanner arch over the last belt is drawn in two parts with the belt between them (far leg, belt, near leg
// and beam), and always from the same pencil seed, so a redraw over a moving PR matches the cached one.
const SCAN = scannerArch(SCANNER);
const drawScanner = () => withSeed(70001, () => scanner(SCANNER));

function withSeed(seed, fn) {
  const saved = pen.seed;
  pen.seed = seed;
  try {
    fn();
  } finally {
    pen.seed = saved;
  }
}

// The line from the first belt to the tray, back to front. Each part is drawn from its own pencil seed, so a cached
// overlay can redraw it stroke for stroke (the scanner seeds itself). `hull` is a box around the part, roomy enough
// to hold everything it draws; `belt` marks a belt's frame and surface, and its rails are the next part.
const part = (seed, draw, hull, belt = -1) => ({ seed, draw, hull, belt });
const around = (r, h) => boxHull(r.x1, r.y1, r.x2, r.y2, 0, h);
const beltHull = ({ alongY, start, end, center }) =>
  alongY ? boxHull(center - 0.5, start, center + 0.5, end, 0, BELT_TOP + 1.2) : boxHull(start, center - 0.5, end, center + 0.5, 0, BELT_TOP + 1.2);
const beltParts = (i) => [
  part(70100 + 10 * i, () => beltBase(BELTS[i]), beltHull(BELTS[i]), i),
  part(70101 + 10 * i, () => beltRails(BELTS[i]), beltHull(BELTS[i]))
];
// The first corner's controller and the belt leaving it, which stand in front of the planner.
const CORNER_BELT = [part(70010, () => cornerController(CORNER_CONTROLLER), around(CORNER_CONTROLLER, 8)), ...beltParts(1)];
const LINE = [
  ...beltParts(0),
  ...CORNER_BELT,
  part(70020, () => assemblyPad(ASSEMBLY_PAD), around(ASSEMBLY_PAD, 8)),
  ...beltParts(2),
  part(70070, () => cornerController(CORNER_2), around(CORNER_2, 8)),
  part(70030, () => furnace(FURNACE), around(FURNACE, 40)),
  part(0, () => clipOutside(archNear(SCAN), drawScanner), around(SCAN, 30)),
  ...beltParts(3),
  part(0, () => clipInside(archNear(SCAN), drawScanner), around(SCAN, 30)),
  part(70060, () => trayBack(TRAY), around(TRAY, 8))
];
const drawPart = (p) => withSeed(p.seed, p.draw);

// Cached overlays: the parts of the scene that can be in front of something moving. Drawn once with the static
// layer, each into its own transparent canvas; one with a `hull` gets a canvas only the size of that hull on screen.
const beltBy = (g) => boxHull(LAST_BELT.center - 0.5, g.y1 - 1, LAST_BELT.center + 0.5, g.y2 + 1, 0, 8);
const CORNER_BELT_HULLS = [
  boxHull(CORNER_CONTROLLER.x1, CORNER_CONTROLLER.y1, CORNER_CONTROLLER.x2, CORNER_CONTROLLER.y2, 0, 7),
  boxHull(BELTS[1].start, BELTS[1].center - 0.5, BELTS[1].end, BELTS[1].center + 0.5, 0, 7.2)
];

export const OVERLAYS = {
  'corner-belt': { draw: () => clipInside(CORNER_BELT_HULLS, () => CORNER_BELT.forEach(drawPart)) },
  'scan-near': { draw: () => clipInside(archNear(SCAN), drawScanner) },
  'scan-full': {
    draw: () => {
      clipOutside([...archNear(SCAN), beltBy(SCAN)], drawScanner);
      clipInside(archNear(SCAN), drawScanner);
    }
  }
};
// A belt carrying the work is repainted every frame, over everything drawn after its surface: its own rails, the
// corner box after it, the scanner arch. These put that back, inside the repainted area only.
const bounds = (pts) => ({ x1: Math.min(...pts.map((p) => p.x)), y1: Math.min(...pts.map((p) => p.y)), x2: Math.max(...pts.map((p) => p.x)), y2: Math.max(...pts.map((p) => p.y)) });
const overlaps = (a, b) => a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;
// The scanner arch's outline on screen, for checking what it stands in front of.
const SCAN_BOUNDS = bounds(around(SCAN, SCAN.h + 4));
BELTS.forEach((b, i) => {
  // Only the later parts that reach the belt's top on screen. The camera only scales and moves, so that holds at
  // every zoom.
  const top = bounds(beltClip(b));
  const after = LINE.slice(LINE.findIndex((p) => p.belt === i) + 1).filter((p) => overlaps(bounds(p.hull), top));
  OVERLAYS[`belt-${i}`] = { hull: () => beltClip(b), draw: () => clipTo(beltClip(b), () => after.forEach(drawPart)) };
});

// The cached scene is two layers so the hover highlight can sit between them: the floor and its markings, then
// everything standing on it (drawn on a transparent layer).
export function drawFloor() {
  floor(GRID, GRID, { slab: true });
  for (const [x, y] of INSET_TILES) insetTile(x, y);
  for (const [x, y] of GRATES) grate(x, y);
  for (const [x, y] of PLATES) plate(x, y);
}

// Floor markings that come and go, drawn every frame between the floor and the objects standing on it: the fix
// path, only while a PR is being sent back.
export function drawLiveFloor(sim) {
  const s = sim.pipeline.state;
  // Its own seed, so the wobble of what is drawn after it doesn't change when it appears and goes.
  if (s === 'QA_FAIL_HOLD' || s === 'REVERTING_TO_BUILDER') withSeed(70300, () => fixLoop(FIX_LOOP));
}

export function drawObjects(opts) {
  if (opts.walls) {
    walls(GRID, GRID, WALL_H, { capRail: true });
    wallFittings();
  }
  terminal(TERMINAL);
  const racks = [...RACKS].sort((a, b) => a.x1 + a.y1 - (b.x1 + b.y1));
  for (const r of racks) contactShadow(r.x1, r.y1, r.x2, r.y2);
  for (const r of racks) drawRack(r.x1, r.y1, r.x2, r.y2, r.wall, r.side);
  desk(DESK);
  craneBase(CRANE_BASE);
  binBack(BIN);
  for (const p of LINE) drawPart(p);
}

export function drawLive(sim, opts) {
  const { pipeline, agents, crane, backlog, world, particles, smokePuffs } = sim;
  const tick = world.tick;

  // The belt carrying the work scrolls, with orange chevrons, and what stands in front of it is put back from its
  // overlay. The planner's first-corner overlay re-runs this.
  const active = sim.activeBelt();
  const liveBelt = () => {
    if (active < 0) return;
    const b = BELTS[active];
    // Its own seed: the number of strokes changes as it scrolls, and must not shift the wobble of what comes after.
    withSeed(70200, () => clipTo(beltClip(b), () => beltSurface(b, { active: true, offset: tick * sim.BELT_SPEED })));
    opts.overlay(`belt-${active}`);
  };
  liveBelt();

  binContents(BIN, backlog);
  // The bin's near walls go over the arm only while its claw is down inside the bin. Anywhere else the arm is above
  // the walls or out in front of them, nearer the viewer.
  const arm = () => moving(iso(CRANE_SHOULDER.x, CRANE_SHOULDER.y, 0), 1, () => craneArm(crane, CRANE_SHOULDER));
  const clawInBin =
    crane.x > BIN.x1 && crane.x < BIN.x2 && crane.y > BIN.y1 && crane.y < BIN.y2 && clawBottom(crane.z) < 3 + BIN.h;
  if (clawInBin) {
    arm();
    binFront(BIN);
  } else {
    binFront(BIN);
    arm();
  }

  armedLight(SCANNER, world.bugArmed);

  // Agents and the things on the belts, sorted by depth (gx + gy).
  // The planner stands behind the corner belt: put the belt back over its feet straight after drawing it. Anything
  // riding that belt is drawn after the planner, so it stays on top.
  const plannerBehindBelt = (a) => a.gy < BELTS[1].center - 0.5 && a.gx > BELTS[1].start - 1 && a.gy > BELTS[1].center - 1.4;
  const entities = Object.entries(agents).map(([kind, a], i) => ({
    depth: a.gx + a.gy,
    draw: () => {
      moving(iso(a.gx, a.gy), 10 + i, () => ghost(kind, a, { tick, pipeline, craneBusy: !!crane.carrying }));
      if (kind === 'planner' && plannerBehindBelt(a)) {
        opts.overlay('corner-belt');
        if (active === 1) liveBelt();
      }
    }
  }));
  if (pipeline.crateVisible && pipeline.currentIssue) {
    const c = pipeline.cratePos;
    const onCornerBelt = c.gy > BELTS[1].center - 0.6;
    entities.push({ depth: c.gx + c.gy + 0.05 + (onCornerBelt ? 2 : 0), draw: () => moving(iso(c.gx, c.gy), 20, () => (pipeline.state === 'FOLDING' ? folding(pipeline) : crate(pipeline))) });
  }
  // The pile sorts with everything else, so a PR waiting at the end of the belt is drawn behind it. A PR hopping in
  // is always drawn over it.
  const trayDepth = (TRAY.x1 + TRAY.x2) / 2 + (TRAY.y1 + TRAY.y2) / 2;
  entities.push({ depth: trayDepth, draw: () => trayPile(TRAY, world.merged) });
  if (pipeline.featureVisible) {
    const f = pipeline.featurePos;
    const depth = pipeline.state === 'DROPPING' ? trayDepth + 0.1 : f.gx + f.gy + 0.1;
    entities.push({ depth, draw: () => moving(iso(f.gx, f.gy), 21, () => feature(pipeline)) });
  }
  entities.sort((a, b) => a.depth - b.depth);
  for (const e of entities) e.draw();
  trayFront(TRAY);

  // The scanner arch is part of the cached floor, so a PR near it is drawn over it. Put back the parts in front of
  // the PR from cached overlays (see OVERLAYS): the near leg and beam over a PR under the arch; the whole arch
  // (except where the belt covers it) over a PR behind it, up the belt or off to its left, wherever the two overlap
  // on screen.
  const shown = new Set();
  const f = pipeline.featureVisible ? pipeline.featurePos : null;
  if (f) {
    const [x1, y1, x2, y2] = [f.gx - 0.42, f.gy - 0.42, f.gx + 0.42, f.gy + 0.42];
    const under = x2 > SCAN.x1 && x1 < SCAN.x2 && y2 > SCAN.y1 && y1 < SCAN.y2;
    const behind = y2 <= SCAN.y1 || x2 <= SCAN.x1;
    if (under) shown.add('scan-near');
    else if (behind && overlaps(bounds(boxHull(x1, y1, x2, y2, f.gz, f.gz + 6)), SCAN_BOUNDS)) shown.add('scan-full');
  }
  for (const name of shown) opts.overlay(name);
  // The overlays repaint the scanner's housing from the cache, so put its armed light back on top.
  if (shown.size) armedLight(SCANNER, world.bugArmed);
  scanBeam(SCANNER, pipeline.state === 'INSPECTING', tick);

  chatter(pipeline.state, agents, tick);
  smoke(smokePuffs);
  sparks(particles);
}
