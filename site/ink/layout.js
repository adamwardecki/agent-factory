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
// The crane swings by turning about its column, keeping the arm's pose: the wrist goes round the shoulder on a
// circle, through the open floor in front of the base (+y), never over the back wall. Angles are in radians from +x,
// taken in (-π/2, 3π/2] so a swing from the bin (about 0) to the belt (about π) passes through π/2.
export const CRANE_SWING_SPEED = 0.05; // grid units per frame along the arc
export const CRANE_SWING_RADIUS = 2.4; // the wrist's reach while turning, short of the router beside the belt
export function craneAngle(p) {
  const a = Math.atan2(p.y - CRANE_SHOULDER.y, p.x - CRANE_SHOULDER.x);
  return a <= -Math.PI / 2 ? a + 2 * Math.PI : a;
}
export const craneRadius = (p) => Math.hypot(p.x - CRANE_SHOULDER.x, p.y - CRANE_SHOULDER.y);
export const onSwing = (angle, radius) => ({ x: CRANE_SHOULDER.x + Math.cos(angle) * radius, y: CRANE_SHOULDER.y + Math.sin(angle) * radius });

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
// The belt under a point, as an index into BELTS, or -1.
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
// Grown toward the viewer and the left wall, so the PR's routes behind its back-right corner stay clear of it.
export const FURNACE = { x1: 5.3, y1: 11.7, x2: 8.5, y2: 14.9 };
// The scanner arch stands on the last belt, clear of the corner where the line turns toward the viewer; a PR stops
// at QA, under its scan head.
export const SCANNER = { x: 12.8, y1: 10.6, y2: 11.29 };
export const QA = { x: 12.8, y: 10.95 };

// Where the builder and the inspector wait (home) and stand while working. The builder works at the far edge of
// the pad; the inspector stands to the right of the scanner arch, where the viewer sees it beside the arch rather
// than behind it. Both are clear of the belts and the fix path (tests/ink.test.ts checks this).
// The planner stands on the outer side of the first corner, between it and the planning desk by the wall.
// The router waits beside the first belt, out from in front of the crane so the crane and bin are seen when an
// issue is lifted. It steps a little toward the belt while the crane works.
export const ROUTER_SPOT = { home: { x: 4.0, y: 5.6 }, work: { x: 4.2, y: 5.2 } };
export const PLANNER_SPOT = { home: { x: 1.95, y: 9.55 }, work: { x: 1.95, y: 9.05 } };
export const BUILDER_SPOT = { home: { x: 7.7, y: 7.0 }, work: { x: 8.25, y: 7.4 } };
export const INSPECTOR_SPOT = { home: { x: 14.7, y: 10.2 }, work: { x: 14.55, y: 10.75 } };
// The user's café table in the open floor by the right wall, and the stool the user sits on, beside it on the
// left of the screen, so the table hides none of them.
export const CAFE = { table: { x: 12.7, y: 4.3, r: 0.36 }, seat: { x: 11.95, y: 4.65 } };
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
    gy2: 6.2,
    title: 'Router',
    badge: 'factory-router.yml',
    desc: 'A maintainer labels an issue agent:queued. The router checks who queued it and starts the next stage, one issue at a time. /stop and /retry are comments on the issue.'
  },
  {
    id: 'planner',
    gx1: 1,
    gy1: 6.2,
    gx2: 5,
    gy2: 11,
    title: 'Planner',
    badge: 'factory-stage.yml · planning',
    desc: 'A Claude Code agent reads the repo with a read-only token and writes a brief. A plan that touches risky paths (workflows, agent instructions, manifests) waits for /approve.'
  },
  {
    id: 'furnace',
    // One grid cell of floor round the furnace.
    gx1: FURNACE.x1 - 1,
    gy1: FURNACE.y1 - 1,
    gx2: FURNACE.x2 + 1,
    gy2: Math.min(GRID, FURNACE.y2 + 1),
    title: 'The agent job',
    badge: 'prepare → agent → publish',
    desc: 'Every stage is three jobs. The agent holds the Claude credential and a read-only token, and writes its output to files. A separate publish job checks those files and makes every write with GITHUB_TOKEN.'
  },
  {
    id: 'builder',
    gx1: 6,
    gy1: 6.2,
    gx2: 12,
    gy2: 11,
    title: 'Builder',
    badge: 'factory-stage.yml · building',
    desc: 'The builder agent works from the brief and hands back a git bundle plus PR text. Publish verifies the bundle, pushes the branch and opens the pull request. It runs no code from the target repo.'
  },
  {
    id: 'qa',
    gx1: 11,
    gy1: 7,
    gx2: 15,
    gy2: 12.5,
    title: 'CI + Review',
    badge: 'verify · in-review',
    desc: "verify runs the repo's install, typecheck, lint and test commands on the PR head, each in a sandbox with no secrets. Then a reviewer agent reviews the diff; requested changes loop back to fixing."
  },
  {
    id: 'shipping',
    gx1: 11,
    gy1: 12.5,
    gx2: 15,
    gy2: 16,
    title: 'Ready',
    badge: 'you merge',
    desc: 'The PR is marked ready for review. Nothing merges itself: a maintainer reads it and merges.'
  },
  {
    id: 'user',
    gx1: 11.2,
    gy1: 2.6,
    gx2: 14.2,
    gy2: 5.6,
    title: 'You',
    badge: 'Agent Factory user',
    desc: 'That is you. You label an issue agent:queued and go for a coffee. You come back to read and merge the reviewed pull request.'
  }
];
