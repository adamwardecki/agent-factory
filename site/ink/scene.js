// Puts the components together. The static scene is drawn once into a cached layer; the live scene is
// redrawn every frame on top of it. Draw order is back to front.

import { assemblyPad, beltRun, cornerController, fixLoop } from './components/belt.js';
import { binBack, binContents, binFront } from './components/bin.js';
import { craneArm, craneBase } from './components/crane.js';
import { desk } from './components/desk.js';
import { dockGate, gateArch, shipBinBack, shipBinFront } from './components/dock.js';
import { chatter, smoke, sparks } from './components/effects.js';
import { furnace } from './components/furnace.js';
import { ghost } from './components/ghost.js';
import { crate, feature } from './components/items.js';
import { drawRack } from './components/rack.js';
import { floor, grate, insetTile, pipe, planningBoard, plate, stripLight, walls } from './components/room.js';
import { scanBeam, scanner, scannerArch } from './components/scanner.js';
import { terminal } from './components/terminal.js';
import { archNear, boxHull, contactShadow, iso } from './iso.js';
import {
  ASSEMBLY_PAD,
  BELTS,
  BIN,
  CORNER_CONTROLLER,
  CRANE_BASE,
  CRANE_SHOULDER,
  DESK,
  DOCK,
  FIX_LOOP,
  FURNACE,
  GRATES,
  GRID,
  PLATES,
  RACKS,
  SCANNER,
  SHIP_BIN,
  TERMINAL,
  WALL_H
} from './layout.js';
import { clipInside, clipOutside, moving, pen } from './pencil.js';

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
  pipe(
    [
      [0.32, 0.32, 3],
      [0.32, 0.32, WALL_H - 2]
    ],
    2.6
  );
  pipe(
    [
      [0.3, 6.45, 13],
      [0.3, 10.35, 13]
    ],
    2.4
  );
}

// The two arches over the last belt. Each is drawn in two parts with the belt between them (far leg, belt, near
// leg and beam), and always from the same pencil seed, so a redraw over a moving PR matches the cached one.
const SCAN = scannerArch(SCANNER);
const GATE = { ...gateArch(SCANNER.x, DOCK) };
const ARCHES = [
  { g: SCAN, draw: () => withSeed(70001, () => scanner(SCANNER)) },
  { g: GATE, draw: () => withSeed(70002, () => dockGate(SCANNER.x, DOCK)) }
];
const LAST_BELT = BELTS[5];

function withSeed(seed, fn) {
  const saved = pen.seed;
  pen.seed = seed;
  try {
    fn();
  } finally {
    pen.seed = saved;
  }
}

// Cached overlays: the parts of each arch that can be in front of something moving. Drawn once with the static
// layer, each into its own transparent canvas.
const beltBy = (g) => boxHull(LAST_BELT.center - 0.5, g.y1 - 1, LAST_BELT.center + 0.5, g.y2 + 1, 0, 8);
// The corner controller and the belt leaving it, which stand in front of the planner. Fixed seed, so the overlay
// matches the cached drawing stroke for stroke.
const drawCornerBelt = () => {
  cornerController(CORNER_CONTROLLER);
  beltRun(BELTS[1]);
};
const CORNER_BELT_HULLS = [
  boxHull(CORNER_CONTROLLER.x1, CORNER_CONTROLLER.y1, CORNER_CONTROLLER.x2, CORNER_CONTROLLER.y2, 0, 7),
  boxHull(BELTS[1].start, BELTS[1].center - 0.5, BELTS[1].end, BELTS[1].center + 0.5, 0, 7.2)
];

export const OVERLAYS = {
  'corner-belt': () => clipInside(CORNER_BELT_HULLS, () => withSeed(70010, drawCornerBelt)),
  'scan-near': () => clipInside(archNear(SCAN), ARCHES[0].draw),
  'scan-full': () => {
    clipOutside([...archNear(SCAN), beltBy(SCAN)], ARCHES[0].draw);
    clipInside(archNear(SCAN), ARCHES[0].draw);
  },
  'gate-near': () => clipInside(archNear(GATE), ARCHES[1].draw),
  'gate-full': () => {
    clipOutside([...archNear(GATE), beltBy(GATE)], ARCHES[1].draw);
    clipInside(archNear(GATE), ARCHES[1].draw);
  }
};

// The cached scene is two layers so the hover highlight can sit between them: the floor and its markings, then
// everything standing on it (drawn on a transparent layer).
export function drawFloor() {
  floor(GRID, GRID, { slab: true });
  for (const [x, y] of INSET_TILES) insetTile(x, y);
  for (const [x, y] of GRATES) grate(x, y);
  for (const [x, y] of PLATES) plate(x, y);
  fixLoop(FIX_LOOP);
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
  beltRun(BELTS[0]);
  withSeed(70010, drawCornerBelt);
  assemblyPad(ASSEMBLY_PAD);
  for (const b of BELTS.slice(2, 5)) beltRun(b);
  furnace(FURNACE);
  for (const a of ARCHES) clipOutside(archNear(a.g), a.draw);
  beltRun(LAST_BELT);
  for (const a of ARCHES) clipInside(archNear(a.g), a.draw);
  shipBinBack(SHIP_BIN);
}

export function drawLive(sim, opts) {
  const { pipeline, agents, crane, backlog, world, particles, smokePuffs } = sim;
  const tick = world.tick;

  binContents(BIN, backlog);
  moving(iso(CRANE_SHOULDER.x, CRANE_SHOULDER.y, 0), 1, () => craneArm(crane, CRANE_SHOULDER));
  binFront(BIN);
  shipBinFront(SHIP_BIN, world.merged);

  // Agents and the things on the belts, sorted by depth (gx + gy).
  // The planner stands behind the corner belt: put the belt back over its feet straight after drawing it. Anything
  // riding that belt is drawn after the planner, so it stays on top.
  const plannerBehindBelt = (a) => a.gy < BELTS[1].center - 0.5 && a.gx > BELTS[1].start - 1 && a.gy > BELTS[1].center - 1.4;
  const entities = Object.entries(agents).map(([kind, a], i) => ({
    depth: a.gx + a.gy,
    draw: () => {
      moving(iso(a.gx, a.gy), 10 + i, () => ghost(kind, a, { tick, pipeline, craneBusy: !!crane.carrying }));
      if (kind === 'planner' && plannerBehindBelt(a)) opts.overlay('corner-belt');
    }
  }));
  if (pipeline.crateVisible && pipeline.currentIssue) {
    const c = pipeline.cratePos;
    const onCornerBelt = c.gy > BELTS[1].center - 0.6;
    entities.push({ depth: c.gx + c.gy + 0.05 + (onCornerBelt ? 2 : 0), draw: () => moving(iso(c.gx, c.gy), 20, () => crate(pipeline)) });
  }
  if (pipeline.featureVisible) {
    const f = pipeline.featurePos;
    entities.push({ depth: f.gx + f.gy + 0.1, draw: () => moving(iso(f.gx, f.gy), 21, () => feature(pipeline)) });
  }
  entities.sort((a, b) => a.depth - b.depth);
  for (const e of entities) e.draw();

  // The arches are part of the cached floor, so anything that moves is drawn over them. Put back the parts that
  // are in front of it from cached overlays (see OVERLAYS): the near leg and beam over a PR under an arch; the far
  // leg too (except where the belt covers it) over a PR or the inspector behind one.
  const insp = agents.inspector;
  const shown = new Set();
  if (insp.gx + insp.gy < SCAN.x1 + SCAN.y1 + 0.5 && insp.gx > SCAN.x1 - 1.2 && insp.gy > SCAN.y1 - 2.4) shown.add('scan-full');
  const f = pipeline.featureVisible ? pipeline.featurePos : null;
  for (const [name, g] of [
    ['scan', SCAN],
    ['gate', GATE]
  ]) {
    if (!f || f.gx + 0.42 < g.x1 || f.gx - 0.42 > g.x2 || f.gy - 0.42 >= g.y2 || f.gy + 0.42 < g.y1 - 1) continue;
    shown.add(f.gy + 0.42 <= g.y1 ? `${name}-full` : `${name}-near`);
  }
  if (shown.has('scan-full')) shown.delete('scan-near');
  for (const name of shown) opts.overlay(name);
  // A PR already out in front of the scanner goes back on top of the arch put back for the inspector.
  if (shown.has('scan-full') && f && f.gy - 0.42 >= SCAN.y2 && f.gy < SCAN.y2 + 1.2) moving(iso(f.gx, f.gy), 21, () => feature(pipeline));
  scanBeam(SCANNER, pipeline.state === 'INSPECTING', tick);

  chatter(pipeline.state, agents, tick);
  smoke(smokePuffs);
  sparks(particles);
}
