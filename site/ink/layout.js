// Where everything stands on the 16 x 16 factory floor. Grid units; heights (z) in half-pixels.
// The simulation and the drawing both read from here, so moving a machine is a change in one place.

export const GRID = 16;
export const WALL_H = 46;

// Server racks along the back walls. wall 'x': on the left wall, front facing +x. wall 'y': on the right wall.
export const RACKS = [
  { x1: 0.4, y1: 2.0, x2: 1.435, y2: 3.955, wall: 'x', side: 'louvres' },
  { x1: 0.4, y1: 4.205, x2: 1.435, y2: 6.16, wall: 'x', side: 'fan' },
  { x1: 0.4, y1: 10.645, x2: 1.435, y2: 12.6, wall: 'x', side: 'louvres' },
  { x1: 0.4, y1: 12.85, x2: 1.435, y2: 14.805, wall: 'x', side: 'fan' },
  { x1: 11.445, y1: 0.4, x2: 13.4, y2: 1.435, wall: 'y', side: 'fan' },
  { x1: 13.65, y1: 0.4, x2: 15.605, y2: 1.435, wall: 'y', side: 'louvres' }
];

// The open-top bin holding queued issues, and the crane that lifts them onto the intake belt.
export const BIN = { x1: 7.3, y1: 1.3, x2: 9.5, y2: 2.9, h: 12, cap: 12 };
export const CRANE_BASE = { x1: 4.7, y1: 1.4, x2: 6.15, y2: 2.85 };
export const CRANE_SHOULDER = { x: 5.425, y: 2.125, z: 27 };
export const CRANE_REST = { x: 3.6, y: 2.1, z: 34 };
export const BELT_DROP = { x: 3.0, y: 2.1 };
export const CLAW_DROP = 9;
export const GRIP = 1.4; // the claw holds a sheet with its base this far above the bottom of the fingers' drop
export const CRANE_HOVER_Z = 34;
// The crane swings round the open floor in front of its base, never over its own shoulder. Pointing straight at
// the viewer (45° between +x and +y) the arm is seen edge-on, so it crosses that direction stretched out on an arc
// of radius ~4.95 (links are 2.5 each), where it reads as one straight bar. tests/ink.test.ts checks this.
export const SWING_FRONT = [
  { x: 3.7, y: 3.9 },
  { x: 5.45, y: 4.55 },
  { x: 7.9, y: 6.4 },
  { x: 8.92, y: 5.62 },
  { x: 9.71, y: 4.6 }
];

// Position of an issue in the bin. Slot 0 is the bottom back-left; the last visible slot is the next issue out.
export function binSlot(i) {
  const col = i % 2;
  const row = Math.floor(i / 2) % 3;
  const layer = Math.floor(i / 6);
  return { x: 7.95 + col * 0.94, y: 1.66 + row * 0.44, z: 3.2 + layer * 0.9 };
}

// Conveyor runs. alongY: the belt runs along y at x = center (otherwise along x at y = center). dir: travel direction.
export const BELTS = [
  { alongY: true, start: 1.2, end: 7.9, center: 3, dir: 1, chevrons: 3 },
  { alongY: false, start: 3.55, end: 8, center: 8.4, dir: 1, chevrons: 3 },
  { alongY: false, start: 9.2, end: 12.3, center: 8.4, dir: 1, chevrons: 2 },
  { alongY: true, start: 8.9, end: 13.9, center: 12.8, dir: 1, chevrons: 3 }
];
// The run that carries a PR through the scanner to the tray.
export const LAST_BELT = /** @type {(typeof BELTS)[number]} */ (BELTS[BELTS.length - 1]);
// The belt under a point, as an index into BELTS, or -1. Where two runs meet, the earlier one wins.
export function beltAt(gx, gy) {
  return BELTS.findIndex((b) => {
    const [along, across] = b.alongY ? [gy, gx] : [gx, gy];
    return Math.abs(across - b.center) <= 0.5 && along >= Math.min(b.start, b.end) - 0.05 && along <= Math.max(b.start, b.end) + 0.05;
  });
}

export const BELT_TOP = 5.4; // height of the belt surface; things ride on it at gz = 3 (their own base)
export const CORNER_CONTROLLER = { x1: 2.45, y1: 7.9, x2: 3.55, y2: 8.9 };
// The second corner, where the belt from the pad turns toward the viewer.
export const CORNER_2 = { x1: 12.3, y1: 7.9, x2: 13.3, y2: 8.9 };
export const ASSEMBLY_PAD = { x1: 8, y1: 7.8, x2: 9.2, y2: 9.0 };
export const PAD = { x: (ASSEMBLY_PAD.x1 + ASSEMBLY_PAD.x2) / 2, y: (ASSEMBLY_PAD.y1 + ASSEMBLY_PAD.y2) / 2 };
// The route back to the pad when review requests changes. The PR backs out of the arch along the last belt, then
// crosses open floor to the pad's near-right corner, clear of the builder, who works at the pad's far-left corner.
export const FIX_LOOP = [
  [12.8, 9.9],
  [9.0, 9.9],
  [9.0, 9.1]
];

export const DESK = { x1: 0.94, y1: 7.2, x2: 1.64, y2: 9.8 };
export const FURNACE = { x1: 6.3, y1: 11.7, x2: 8.5, y2: 13.9 };
// The scanner arch stands on the last belt, clear of the corner where the line turns toward the viewer; a PR stops
// at QA, under its scan head.
export const SCANNER = { x: 12.8, y1: 10.6, y2: 11.29 };
export const QA = { x: 12.8, y: 10.95 };

// Where the builder and the inspector wait (home) and stand while working. The builder works at the far edge of
// the pad; the inspector stands to the right of the scanner arch, where the viewer sees it beside the arch rather
// than behind it. Both are clear of the belts and the fix path (tests/ink.test.ts checks this).
// The planner stands just behind the belt that leaves the corner, so the belt hides its feet.
// The router waits beside the first belt, out from in front of the crane so the crane and bin are seen when an
// issue is lifted. It steps a little toward the belt while the crane works.
export const ROUTER_SPOT = { home: { x: 4.0, y: 5.6 }, work: { x: 4.2, y: 5.2 } };
export const PLANNER_SPOT = { home: { x: 4.4, y: 7.62 }, work: { x: 3.95, y: 7.62 } };
export const BUILDER_SPOT = { home: { x: 7.7, y: 7.0 }, work: { x: 8.25, y: 7.4 } };
export const INSPECTOR_SPOT = { home: { x: 14.7, y: 10.2 }, work: { x: 14.55, y: 10.75 } };
// The tray at the end of the last belt that ready PRs drop into. Up to pileMax show as a pile, each `step` high.
export const TRAY = { x1: 12.15, y1: 14.0, x2: 13.45, y2: 15.3, pileMax: 5, step: 2.4 };
// The status terminal against the right wall, and the pipes that run from it along the wall.
export const TERMINAL = { x1: 7.64, y1: 0.3, x2: 8.36, y2: 1.0, pipesTo: 11.2 };

export const GRATES = [
  [4, 13],
  [10, 12],
  [7, 3],
  [14, 10]
];
export const PLATES = [
  [1.8, 15],
  [5.4, 6.3]
];

// Hover zones and what each explains.
export const ZONES = [
  {
    id: 'intake',
    gx1: 1,
    gy1: 1,
    gx2: 10,
    gy2: 5,
    title: 'Router',
    badge: 'factory-router.yml',
    desc: 'A maintainer labels an issue agent:queued. The router checks who queued it and starts the next stage, one issue at a time. /stop and /retry are comments on the issue.'
  },
  {
    id: 'planner',
    gx1: 1,
    gy1: 6,
    gx2: 5,
    gy2: 11,
    title: 'Planner',
    badge: 'factory-stage.yml · planning',
    desc: 'A Claude Code agent reads the repo with a read-only token and writes a brief. A plan that touches risky paths (workflows, agent instructions, manifests) waits for /approve.'
  },
  {
    id: 'furnace',
    gx1: 6,
    gy1: 11,
    gx2: 10,
    gy2: 15,
    title: 'The agent job',
    badge: 'prepare → agent → publish',
    desc: 'Every stage is three jobs. The agent holds the Claude credential and a read-only token, and writes its output to files. A separate publish job checks those files and makes every write with GITHUB_TOKEN.'
  },
  {
    id: 'builder',
    gx1: 6,
    gy1: 5,
    gx2: 11,
    gy2: 11,
    title: 'Builder',
    badge: 'factory-stage.yml · building',
    desc: 'The builder agent works from the brief and hands back a git bundle plus PR text. Publish verifies the bundle, pushes the branch and opens the pull request. It runs no code from the target repo.'
  },
  {
    id: 'qa',
    gx1: 11,
    gy1: 4,
    gx2: 15,
    gy2: 10,
    title: 'CI + Review',
    badge: 'verify · in-review',
    desc: "verify runs the repo's install, typecheck, lint and test commands on the PR head, each in a sandbox with no secrets. Then a reviewer agent reviews the diff; requested changes loop back to fixing."
  },
  {
    id: 'shipping',
    gx1: 11,
    gy1: 11,
    gx2: 15,
    gy2: 15,
    title: 'Ready',
    badge: 'you merge',
    desc: 'The PR is marked ready for review. Nothing merges itself: a maintainer reads it and merges.'
  }
];
