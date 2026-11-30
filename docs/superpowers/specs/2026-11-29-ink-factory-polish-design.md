# Ink factory page: stage 1 polish

The hand-inked landing page (`site/ink.html`, code in `site/ink/`) was reviewed against the reference drawing
for how it reads to a visitor. This spec covers stage 1: fixes that keep the floor layout. Stage 2 (moving
machines) gets its own spec after this lands.

## Goals

- A visitor can follow one issue from the bin to the tray without losing it.
- Each ghost's role is clear from what it holds.
- The page around the scene never covers or crowds the scene, and doesn't move on its own.

## Out of scope

- Moving machines: bringing the crane forward, filling the empty floor, straightening the zig-zag of short belt
  pieces between the pad and the scanner, and trimming the racks, desk and loose pipes. These are stage 2.
- Mobile layout.
- `site/index.html` (the older page).

## 1. Scene

### Characters

- Ghosts are drawn at 75% of their current size, scaled around their feet. Props (tag, blueprint, hammer,
  torch, magnifier) stay at their current size.
- Each role holds one prop all the time:
  - Router: a label tag. While the crane lifts an issue, the router holds the tag up toward it.
  - Planner: a rolled blueprint, which unrolls while planning.
  - Builder: a hammer, swapped for the torch while welding.
  - Inspector: a magnifier.
- Work spots move so each ghost stands at its machine:
  - The builder works at the build pad, at its edge on the side away from the viewer.
  - The inspector works beside the scanner arch, not behind it. Its head must not overlap the arch.
  - Both stay clear of the belts and the fix-loop path.

### The issue, start to finish

| Stage | What the visitor sees |
| --- | --- |
| Queued | Paper sheets in the bin, each with an orange tag. |
| Router | The crane lifts the top sheet onto the intake belt. |
| Planner | The planner pins its blueprint to the sheet; the sheet now carries a small blueprint corner. |
| Builder | The builder hammers, then welds. At the end of building the sheet folds into the orange PR box, with a burst of ink ticks. |
| CI + Review | The PR stops under the scan head and the beam sweeps. A tick or a cross appears over the inspector. |
| Changes requested | The fix-loop path appears and the PR rides it back to the pad. The builder fixes it, and it returns to CI + Review. |
| Ready | The PR rides the last belt and tips into the tray. PRs pile up in the tray. |

- The tray moves to the end of the last belt. The belt stops before the edge of the floor, so nothing slides
  off.
- The striped gate is removed. The scanner is the only arch.
- The tray shows up to 5 PRs as a pile; more than 5 still shows a full pile of 5.

### Orange follows the work

Orange is used only for what is active at that moment:

- the issue (its tag) and the PR box;
- the chevrons on the belt currently carrying the issue or PR;
- the dashed line between the ghost handing the work over and the ghost receiving it, while it travels;
- the scan beam while scanning;
- the fix-loop path, only while a fix is happening;
- the cross over the inspector when changes are requested.

Everything else is ink: chevrons on idle belts, the build pad's dashed square, the furnace grill, the dots on
the racks, terminal, scanner and wall board, and the screen trace on the terminal.

The fix-loop path is not drawn at all when no fix is happening.

### Motion

- On the belt currently carrying something, the slats and chevrons scroll in the direction of travel at the
  item's speed. Idle belts stay still.
- The crane's swing path changes so the arm never points straight at the viewer. Mid-swing frames must show
  the arm as distinct segments, never collapsed into one vertical column.
- The furnace smoke drifts toward the back-left wall, away from the corner belt, so it never covers the issue
  during planning.

### Controls in the scene

- Clicking the bin adds an issue (what + ISSUE did, with the same limit of 4 waiting).
- Clicking the scanner arms a bug (what INJECT BUG did). While armed, the scanner shows an orange mark, and
  the hover line says so.
- Over either, the cursor becomes a pointer and a short line appears in the tooltip ("Click to queue an
  issue", "Click to make the reviewer request changes on the next PR").
- The 1X speed toggle is removed.
- Both controls are buttons for keyboard and screen-reader users: two visually hidden buttons ("Queue an
  issue", "Arm a bug") with the same actions.

## 2. Page around the scene

### Header

- Left: the brand, as now.
- Right: the status line and the GitHub link, nothing else.
- The status line is a fixed width; text that doesn't fit is truncated with an ellipsis. Changing text never
  moves the header.
- The counters (QUEUED, READY PRs, FIX LOOPS) are removed. The bin shows what's queued and the tray pile shows
  ready PRs. The status line already says "CHANGES REQUESTED" and "FIXING".

### One set of names

Every stage uses the same name in the status line, the legend and the tooltips:
**Router, Planner, Builder, CI + Review, Ready.**

The status line reads, in order: `#104 QUEUED`, `#104 ROUTER → PLANNER`, `#104 PLANNING`,
`#104 PLANNER → BUILDER`, `#104 BUILDING`, `#104 BUILDER → CI + REVIEW`, `#104 CI + REVIEW`, then either
`#104 CHANGES REQUESTED` and `#104 FIXING` (back to CI + Review) or `#104 READY`.

Tooltip titles become "Router", "Planner", "Builder", "CI + Review" and "Ready", without the "ZONE 0n:" prefix.
The furnace keeps its own tooltip, "The agent job", as the explainer of how every stage runs as three jobs.
Old names are removed: "QA RIG", "THE QUEUE", "PR READY FOR YOU", "you merge".

### Layout

- The canvas is sized to fit between the header and the legend, so the legend and the install bar never
  overlap the floor at any desktop size (checked at 1024×768, 1366×680, 1440×900 and 1920×1080).
- The legend shows each ghost with its prop (tag, blueprint, hammer, magnifier) beside its name.

### Tooltip

- Pinned in a fixed spot under the brand panel, not following the cursor. It never covers the floor.
- The hovered zone keeps its highlight on the floor.

### Debug

- No visible debug button. The panel opens with D or `?debug`, as now.

### Sheet frame

- A thin dashed border inset from the canvas edge, with crop marks (a small circle with a cross) at the
  corners and the middle of each edge, drawn in ink on the paper layer.

## Checking it

There are no automated tests for the drawing. Each change is checked with screenshots from a headless browser,
using the page's existing URL options (`?ff=N` to jump ahead, `?paused`), at:

- one frame per pipeline state, including a forced fix loop (arm a bug before the first review);
- the four desktop sizes above;
- a hover over each zone.

Checks: the issue or PR is the only orange object apart from the active belt's chevrons, the active hand-over
line, the scan beam and the fix path; no ghost overlaps a machine it isn't using; the header's left edge doesn't
move across a full cycle; nothing overlaps the floor.
