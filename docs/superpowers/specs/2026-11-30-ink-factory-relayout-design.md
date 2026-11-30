# Ink factory page: stage 2 re-layout

Stage 1 (`2026-11-29-ink-factory-polish-design.md`) fixed how the scene reads without moving machines. Stage 2
moves the few things that still make the line hard to follow. Everything else stays where it is.

## Goals

- The start of the story (the crane lifting an issue from the bin) is visible, not hidden behind a ghost.
- The line from the pad to the tray reads as one belt with square turns, not a broken zig-zag.
- Nothing on the floor is drawn over something it stands behind.

## Out of scope

- Moving the crane or the bin. In this isometric view moving them forward doesn't make them bigger. It moves them
  down the picture and crowds the ghosts, so they stay at the back.
- The furnace: it stays where it is, unconnected, with its tooltip as it is.
- The desk and the six racks: they stay where they are.
- Mobile layout, and `site/index.html`.

## 1. Layout changes

All positions are in `site/ink/layout.js` unless noted. Grid units.

### The line from the pad to the tray

The three short belt pieces between the pad and the scanner (`BELTS[2]`, `[3]` and `[4]`) are replaced by one
straight belt and a second corner box. `BELTS` has four runs:

| # | Run | Value |
| --- | --- | --- |
| 0 | Bin to the first corner | unchanged |
| 1 | First corner to the pad | unchanged |
| 2 | Pad to the second corner | `{ alongY: false, start: 9.2, end: 12.3, center: 8.4, dir: 1, chevrons: 2 }` |
| 3 | Second corner to the tray | `{ alongY: true, start: 8.9, end: 13.9, center: 12.8, dir: 1, chevrons: 3 }` |

- New `CORNER_2 = { x1: 12.3, y1: 7.9, x2: 13.3, y2: 8.9 }`, drawn with the same `cornerController` component as the
  first corner.
- The scanner moves down the last belt, clear of the turn: `SCANNER = { x: 12.8, y1: 10.6, y2: 11.29 }`,
  `QA = { x: 12.8, y: 10.95 }`.
- The inspector moves with it and keeps standing to the right of the arch:
  `INSPECTOR_SPOT = { home: { x: 14.7, y: 10.2 }, work: { x: 14.55, y: 10.75 } }`.
- The tray stays where it is, at the end of the last belt.

### The router

The router stands in front of the crane today. It moves out to the open floor beside the first belt. Its spot
moves into `layout.js` like the other ghosts: `ROUTER_SPOT = { home: { x: 4.0, y: 5.6 } }`. The simulation reads it
instead of the hard-coded `4.3, 3.8` in `sim.js`. If the hand-over line from the router to the planner, or the
router's hold on the issue while the crane lifts it, looks wrong from there, the spot may move up to one tile, as
long as it stays clear of the crane's swing and the first belt.

### Pipes

The two pipes that connect to nothing are removed from `wallFittings` in `scene.js`: the riser in the back corner
and the run along the left wall. The terminal's pipe stays.

### Unchanged

Crane, bin, crane swing, the first belt and corner, the planner, the pad, the builder, the furnace, the desk, the
six racks, the terminal, the tray, the walls, the grates and the plates.

## 2. What follows from the move

### Simulation (`site/ink/sim.js`)

- The ride from the pad to the scanner follows the new belts: along belt 2 to the second corner (12.8, 8.4), then
  down belt 3 to `QA`. The hard-coded corners `(11.2, 8.4)`, `(11.2, 7.4)` and `(12.8, 7.4)` go.
- `SHIPPING_OUT` uses the last belt by reference (`BELTS.at(-1)` or a named constant) rather than `BELTS[5]`.
- `activeBelt()`, `beltAt` and the moving-belt overlays work from the new `BELTS` list unchanged. The overlay
  parts list in `scene.js` (`LINE`) drops belts 3 and 4 and gains `CORNER_2` after belt 2.

### The fix route

`FIX_LOOP` is redrawn from the new scanner back to the pad. The PR backs out of the arch along the last belt (going
sideways would take it through the arch's far leg), then runs over open floor to the pad's near-right corner, which
the builder doesn't stand at: `[[12.8, 9.9], [9.0, 9.9], [9.0, 9.1]]`. The existing tests for the fix route (it
stays on its drawn path and clear of the builder, the inspector and the belts) apply to it unchanged.

### Hover zones

| Zone | gx | gy |
| --- | --- | --- |
| `intake` (Router) | 1–10 | 1–6.2 |
| `planner` | 1–5 | 6.2–11 |
| `furnace` | 6–10 | 11–15 |
| `builder` | 6–12 | 6.2–11 |
| `qa` (CI + Review) | 11–15 | 7–12.5 |
| `shipping` (Ready) | 11–15 | 12.5–16 |

Where two zones meet, the earlier one in `ZONES` wins, as now. A test checks every machine and ghost spot is in its
own zone: the router, bin and crane in `intake`, the pad and builder in `builder`, the second corner, scanner and
inspector in `qa`, the tray in `shipping`. The scanner's click area already comes from `SCANNER`, so it follows on
its own.

### Draw order

Two drawing bugs left from stage 1 are re-checked:

- A PR riding into the scanner was drawn over the arch's left leg. The PR now reaches the arch head-on along one
  belt, so the existing arch overlays should cover it. Screenshots of the PR entering, under and leaving the arch
  confirm it, and the overlay rule is fixed if not.
- The router was drawn over the gripper on one stretch of the swing. Its move should remove the overlap.
  Screenshots across one full swing confirm it.

## 3. Checks

- `tests/ink.test.ts` is updated to the new layout: the belts the work rides in each state, the fix route, the
  ghosts' spots clear of the belts and the fix route, and the scanner position the tests read. No test is removed
  without a replacement.
- Screenshots at 1024×768, 1366×680, 1440×900 and 1920×1080 through the full cycle with a fix (`check.mjs --bug`):
  the statuses run in order to `#105 QUEUED` and the header doesn't move.
- Close-ups: the second corner while the PR turns, the PR entering and leaving the scanner arch, the crane across one
  full swing with the router in view, and the fix route from the scanner to the pad.
- A hover over each zone shows its tooltip, and clicking the bin and the scanner still works.
