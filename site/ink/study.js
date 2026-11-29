// The study page (rack.html): one factory element at a time, drawn with the same components and at the same
// place on the floor as in the factory, so what you tune here is what the scene shows.
// URL parameters set the controls on load, e.g. rack.html?element=arm&pose=bin&zoom=3.

import { beltRun } from './components/belt.js';
import { binBack, binContents, binFront } from './components/bin.js';
import { craneArm, craneBase } from './components/crane.js';
import { dockGate, gateArch } from './components/dock.js';
import { furnace } from './components/furnace.js';
import { feature } from './components/items.js';
import { drawRack } from './components/rack.js';
import { floor, walls } from './components/room.js';
import { scanBeam, scanner, scannerArch } from './components/scanner.js';
import { terminal } from './components/terminal.js';
import { archNear, contactShadow, iso, origin } from './iso.js';
import { BELT_DROP, BELTS, BIN, binSlot, CLAW_DROP, CRANE_BASE, CRANE_HOVER_Z, CRANE_REST, CRANE_SHOULDER, DOCK, FURNACE, GRID, QA, SCANNER, SWING_FRONT, TERMINAL, WALL_H } from './layout.js';
import { clipInside, clipOutside, PAPER, pen } from './pencil.js';

const canvas = document.getElementById('c');
const ctx = canvas.getContext('2d');
const W = 1400;
const H = 900;
const K = 2;
canvas.width = W * K;
canvas.height = H * K;
origin.x = 0;
origin.y = 0;

const params = new URLSearchParams(location.search);
const state = { element: 'rack', wall: 'x', side: 'fan', pose: 'bin', carrying: true, inspecting: true, item: true, shadow: true, walls: true, fine: true, zoom: 4, seed: 0 };

const POSES = {
  rest: () => ({ ...CRANE_REST }),
  hover: () => ({ ...binSlot(2), z: CRANE_HOVER_Z }),
  bin: () => {
    const s = binSlot(2);
    return { x: s.x, y: s.y, z: s.z + 3 + CLAW_DROP };
  },
  swing: () => ({ ...SWING_FRONT[1], z: CRANE_HOVER_Z }),
  belt: () => ({ ...BELT_DROP, z: 3 + 3 + CLAW_DROP })
};

// Each element: the point the camera centres on, and what to draw around it.
const ELEMENTS = {
  rack: {
    focus: () => (state.wall === 'x' ? [0.92, 2.98, 15] : [2.98, 0.92, 15]),
    draw: () => {
      const r = state.wall === 'x' ? [0.4, 2.0, 1.435, 3.955] : [2.0, 0.4, 3.955, 1.435];
      contactShadow(...r);
      drawRack(...r, state.wall, state.side);
    }
  },
  arm: {
    focus: () => [5.2, 2.6, 18],
    zoom: 0.65,
    draw: () => {
      beltRun(BELTS[0]);
      craneBase(CRANE_BASE);
      binBack(BIN);
      binContents(BIN, [{}, {}, {}]);
      craneArm({ ...POSES[state.pose](), carrying: state.carrying ? {} : null }, CRANE_SHOULDER);
      binFront(BIN);
    }
  },
  scanner: {
    focus: () => [12.9, 8.3, 14],
    zoom: 0.8,
    draw: () => {
      // As in the scene: far leg, belt, near leg and beam; then the PR and the near part again over it.
      const near = archNear(scannerArch(SCANNER));
      const draw = () => {
        const seed = pen.seed;
        scanner(SCANNER);
        pen.seed = seed;
      };
      beltRun(BELTS[4]);
      clipOutside(near, draw);
      beltRun({ ...BELTS[5], end: 10.2 });
      clipInside(near, draw);
      if (state.item) {
        feature({ featurePos: { gx: QA.x, gy: QA.y, gz: 4 }, state: 'INSPECTING', qaResult: null, buildProgress: 100 });
        clipInside(near, draw);
      }
      scanBeam(SCANNER, state.inspecting, 0);
    }
  },
  gate: {
    focus: () => [12.8, 14.7, 12],
    zoom: 0.8,
    draw: () => {
      const near = archNear(gateArch(SCANNER.x, DOCK));
      const draw = () => dockGate(SCANNER.x, DOCK);
      clipOutside(near, draw);
      beltRun({ ...BELTS[5], start: 12.6 });
      clipInside(near, draw);
    }
  },
  furnace: {
    focus: () => [7.4, 12.9, 16],
    zoom: 0.75,
    draw: () => furnace(FURNACE)
  },
  terminal: {
    focus: () => [9.2, 0.9, 16],
    zoom: 0.75,
    draw: () => terminal(TERMINAL)
  }
};

function render() {
  const el = ELEMENTS[state.element];
  const zoom = state.zoom * (el.zoom ?? 1);
  pen.ctx = ctx;
  pen.shadows = state.shadow;
  pen.lineScale = state.fine ? Math.min(1, 1.5 / zoom) : 1;
  pen.seed = state.seed * 7919;
  pen.anchor = { x: 0, y: 0 };
  ctx.setTransform(K, 0, 0, K, 0, 0);
  ctx.fillStyle = PAPER;
  ctx.fillRect(0, 0, W, H);
  const f = iso(...el.focus());
  ctx.save();
  ctx.translate(W / 2, H / 2);
  ctx.scale(zoom, zoom);
  ctx.translate(-f.x, -f.y);
  floor(GRID, GRID);
  if (state.walls) walls(GRID, GRID, WALL_H);
  el.draw();
  ctx.restore();
}

// Controls: every input writes its value into `state` and redraws.
function sync() {
  for (const g of document.querySelectorAll('[data-for]')) g.hidden = g.dataset.for !== state.element;
}
for (const el of document.querySelectorAll('#bar input, #bar select')) {
  const key = el.type === 'radio' ? el.name : el.id;
  if (params.has(key)) {
    if (el.type === 'radio') el.checked = el.value === params.get(key);
    else if (el.type === 'checkbox') el.checked = params.get(key) !== '0';
    else el.value = params.get(key);
  }
  const read = () => {
    if (el.type === 'radio') {
      if (el.checked) state[key] = el.value;
    } else if (el.type === 'checkbox') state[key] = el.checked;
    else state[key] = el.type === 'range' ? Number(el.value) : el.value;
  };
  read();
  el.addEventListener(el.type === 'range' ? 'input' : 'change', () => {
    read();
    sync();
    render();
  });
}
sync();
render();
