// The ink factory page: canvas and camera, the cached static layer, the frame loop, the page controls,
// and the debug panel.

import { hoverZone } from './components/effects.js';
import { paperSheet, sheetFrame } from './components/room.js';
import { scannerArch } from './components/scanner.js';
import { boxHull, screenToIso } from './iso.js';
import { BIN, SCANNER, ZONES } from './layout.js';
import { pen } from './pencil.js';
import { drawFloor, drawLive, drawLiveFloor, drawObjects, OVERLAYS } from './scene.js';
import * as sim from './sim.js';

const W = 1280;
const H = 720;
const K = 2; // backing-store scale, so lines stay crisp on high-density screens
const params = new URLSearchParams(location.search);

const canvas = document.getElementById('factoryCanvas');
// The canvas paints its background in the page's colour, read from CSS so the two can't drift apart.
const pageColor = getComputedStyle(document.body).backgroundColor;
const ctx = canvas.getContext('2d');
canvas.width = W * K;
canvas.height = H * K;
const staticCanvas = document.createElement('canvas');
staticCanvas.width = W * K;
staticCanvas.height = H * K;
const staticCtx = staticCanvas.getContext('2d');
const objectsCanvas = document.createElement('canvas');
objectsCanvas.width = W * K;
objectsCanvas.height = H * K;
const objectsCtx = objectsCanvas.getContext('2d');

// ---------------------------------------------------------------------------
// Settings (the debug panel edits these) and the camera
// ---------------------------------------------------------------------------
const settings = {
  shadows: true,
  walls: true,
  fine: true,
  zoom: 1,
  seed: 0,
  weight: 1, // base line weight; lower it for a finer drawing
  paused: false
};
const cam = { x: W / 2, y: H / 2 }; // the world point at the centre of the canvas

const lineScaleFor = (zoom) => settings.weight * (settings.fine ? 1 / zoom : 1);

// `ox`, `oy`: where the canvas's top left sits on the screen's backing store, for a canvas smaller than the screen.
function applyCamera(c, scale, ox = 0, oy = 0) {
  c.setTransform(K * scale, 0, 0, K * scale, K * (W / 2 - cam.x * scale) - ox, K * (H / 2 - cam.y * scale) - oy);
}

// The box on the backing store that covers some world points, a pixel wider all round.
function screenBox(pts, scale) {
  const xs = pts.map((p) => K * (scale * (p.x - cam.x) + W / 2));
  const ys = pts.map((p) => K * (scale * (p.y - cam.y) + H / 2));
  const x = Math.floor(Math.min(...xs)) - 2;
  const y = Math.floor(Math.min(...ys)) - 2;
  return { x, y, w: Math.ceil(Math.max(...xs)) + 2 - x, h: Math.ceil(Math.max(...ys)) + 2 - y };
}

function toWorld(sx, sy) {
  return { x: (sx - W / 2) / settings.zoom + cam.x, y: (sy - H / 2) / settings.zoom + cam.y };
}

// ---------------------------------------------------------------------------
// Static layer: paper in screen space, then the scene through the camera. Rebuilt when settings or the view change.
// ---------------------------------------------------------------------------
let cached = null; // the camera the static layer was drawn for

function renderStatic() {
  pen.ctx = staticCtx;
  pen.shadows = settings.shadows;
  pen.seed = settings.seed * 7919;
  pen.anchor = { x: 0, y: 0 };
  staticCtx.setTransform(K, 0, 0, K, 0, 0);
  pen.lineScale = settings.weight; // the frame is in screen space, so it keeps its weight when zoomed
  paperSheet(W, H, pageColor);
  sheetFrame(W, H);
  pen.lineScale = lineScaleFor(settings.zoom);
  applyCamera(staticCtx, settings.zoom);
  drawFloor();
  objectsCtx.setTransform(1, 0, 0, 1, 0, 0);
  objectsCtx.clearRect(0, 0, W * K, H * K);
  pen.ctx = objectsCtx;
  applyCamera(objectsCtx, settings.zoom);
  drawObjects({ walls: settings.walls });
  for (const [name, o] of Object.entries(OVERLAYS)) {
    const box = o.hull ? screenBox(o.hull(), settings.zoom) : { x: 0, y: 0, w: W * K, h: H * K };
    overlays[name] ??= { canvas: document.createElement('canvas') };
    Object.assign(overlays[name], { x: box.x, y: box.y });
    const { canvas: oc } = overlays[name];
    oc.width = box.w; // resizing also clears it
    oc.height = box.h;
    const c = oc.getContext('2d');
    pen.ctx = c;
    applyCamera(c, settings.zoom, box.x, box.y);
    o.draw();
  }
  cached = { x: cam.x, y: cam.y, zoom: settings.zoom };
}
const overlays = {};

let rebuildTimer = 0;
function invalidate(delay = 0) {
  clearTimeout(rebuildTimer);
  if (delay) rebuildTimer = setTimeout(renderStatic, delay);
  else renderStatic();
}

// ---------------------------------------------------------------------------
// Frame
// ---------------------------------------------------------------------------
// ?hover=<zone id> highlights a zone on load, for checking the highlight without a mouse.
let hoveredZone = ZONES.find((z) => z.id === params.get('hover')) || null;

function frame() {
  if (!settings.paused) step();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  // While panning, slide the old static layer (and its overlays) until the new one is drawn.
  const same = cached.zoom === settings.zoom;
  const dx = same ? (cached.x - cam.x) * settings.zoom * K : 0;
  const dy = same ? (cached.y - cam.y) * settings.zoom * K : 0;
  if (same) {
    if (dx || dy) {
      ctx.fillStyle = pageColor;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
  }
  // Floor, then the floor markings that come and go, then the hover highlight, then everything standing on the
  // floor, then what moves.
  ctx.drawImage(staticCanvas, dx, dy);
  pen.ctx = ctx;
  pen.shadows = settings.shadows;
  pen.lineScale = lineScaleFor(settings.zoom);
  pen.seed = 1_000_000 + settings.seed * 7919;
  pen.anchor = { x: 0, y: 0 };
  applyCamera(ctx, settings.zoom);
  drawLiveFloor(sim);
  if (hoveredZone) hoverZone(hoveredZone, sim.world.tick);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(objectsCanvas, dx, dy);
  ctx.restore();
  const overlay = (name) => {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const o = overlays[name];
    ctx.drawImage(o.canvas, dx + o.x, dy + o.y);
    ctx.restore();
  };
  drawLive(sim, { hoveredZone, overlay });
}

function loop() {
  frame();
  requestAnimationFrame(loop);
}

// ---------------------------------------------------------------------------
// Page controls
// ---------------------------------------------------------------------------
const $ = (id) => document.getElementById(id);
const statusEl = $('pipeline-status');
const statusDot = $('status-indicator');
const btnQueue = $('btn-queue');
const btnBug = $('btn-bug');

function queueIssue() {
  if (sim.addIssue()) sim.spawnIsoParticles(8.4, 2.1, 20, 8, { speed: 1.1, gravity: 0.05, life: 22 });
}

function toggleBug() {
  sim.world.bugArmed = !sim.world.bugArmed;
  btnBug.setAttribute('aria-pressed', String(sim.world.bugArmed));
}

// The bin and the scanner are buttons: their screen outlines, the zone each explains, and what a click does.
const SCAN_ARCH = scannerArch(SCANNER);
const CONTROLS = [
  {
    hull: boxHull(BIN.x1, BIN.y1, BIN.x2, BIN.y2, 0, BIN.h),
    zone: 'intake',
    action: () => 'Click to queue an issue.',
    run: queueIssue
  },
  {
    hull: boxHull(SCAN_ARCH.x1, SCAN_ARCH.y1, SCAN_ARCH.x2, SCAN_ARCH.y2, 0, SCAN_ARCH.h),
    zone: 'qa',
    action: () =>
      sim.world.bugArmed
        ? 'Bug armed: the reviewer will request changes on the next PR. Click to disarm.'
        : 'Click to make the reviewer request changes on the next PR.',
    run: toggleBug
  }
];

function insidePoly(p, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i];
    const b = poly[j];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}
const controlAt = (w) => CONTROLS.find((c) => insidePoly(w, c.hull)) || null;
let hoveredControl = null; // the control under the pointer, so its hint can be refreshed when the state changes

btnQueue.addEventListener('click', queueIssue);
btnBug.addEventListener('click', toggleBug);

sim.setHooks({
  status: (text, kind) => {
    statusEl.textContent = text;
    statusDot.className = `status-dot dot-${kind}`;
  },
  bugConsumed: () => {
    btnBug.setAttribute('aria-pressed', 'false');
    if (hoveredControl) showTooltip(hoveredControl);
  }
});

function step() {
  sim.update();
}

const COMMANDS = {
  clone: 'git clone https://github.com/adamwardecki/agent-factory && cd agent-factory',
  doctor: 'node --no-warnings cli/factory.ts doctor --repo <owner/name>',
  init: "node --no-warnings cli/factory.ts init --repo <owner/name> --queue <your-login> --test 'npm test'"
};
let cmdMode = 'clone';
const cmdTabs = Array.from(document.querySelectorAll('.cmd-tab'));
for (const tab of cmdTabs) {
  tab.addEventListener('click', () => {
    cmdMode = tab.dataset.cmd;
    $('install-cmd').textContent = COMMANDS[cmdMode];
    for (const t of cmdTabs) t.classList.toggle('on', t === tab);
  });
}
$('btn-copy').addEventListener('click', () => {
  const text = COMMANDS[cmdMode];
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text).catch(() => {});
  } else {
    const helper = $('clipboard-helper');
    helper.value = text;
    helper.select();
    try {
      document.execCommand('copy');
    } catch (_err) {
      // Nothing else to fall back to
    }
  }
  $('copy-text').textContent = 'COPIED ✓';
  $('btn-copy').classList.add('done');
  sim.spawnIsoParticles(8.5, 8.5, 16, 16, { speed: 1.8, gravity: 0.06, life: 32 });
  setTimeout(() => {
    $('copy-text').textContent = 'COPY';
    $('btn-copy').classList.remove('done');
  }, 1800);
});

// ---------------------------------------------------------------------------
// Canvas size, hover tooltips, and drag to pan
// ---------------------------------------------------------------------------
const tooltip = $('hover-tooltip');
const header = document.querySelector('header');
const footer = document.querySelector('footer');
const wrapper = $('canvas-wrapper');

// The canvas fills the space between the header and the footer, so neither ever covers the floor.
function resize() {
  const top = header.offsetHeight;
  const bottom = footer.offsetHeight;
  wrapper.style.top = `${top}px`;
  wrapper.style.bottom = `${bottom}px`;
  const availH = Math.max(120, window.innerHeight - top - bottom);
  let w = window.innerWidth;
  let h = w / (W / H);
  if (h > availH) {
    h = availH;
    w = h * (W / H);
  }
  canvas.style.width = `${Math.floor(w)}px`;
  canvas.style.height = `${Math.floor(h)}px`;
  const brandBottom = document.querySelector('.brand').getBoundingClientRect().bottom;
  const controlsBottom = document.querySelector('.controls').getBoundingClientRect().bottom;
  tooltip.style.top = `${Math.max(brandBottom, controlsBottom) + 12}px`;
}
window.addEventListener('resize', resize);
// The header and footer change height when the web fonts load or their contents wrap.
new ResizeObserver(resize).observe(header);
new ResizeObserver(resize).observe(footer);
resize();

function canvasPoint(e) {
  const r = canvas.getBoundingClientRect();
  return { x: (e.clientX - r.left) * (W / r.width), y: (e.clientY - r.top) * (H / r.height) };
}

let drag = null;
let dragged = false; // the last press moved the view, so its click is not a press on a control
let lastPoint = null;

canvas.addEventListener('mousedown', (e) => {
  dragged = false;
  if (settings.zoom <= 1) return;
  drag = { start: canvasPoint(e), cam: { ...cam }, moved: false };
  canvas.style.cursor = 'grabbing';
});
window.addEventListener('mouseup', () => {
  if (!drag) return;
  dragged = drag.moved;
  drag = null;
  invalidate();
  if (lastPoint) updateHover(lastPoint);
});

function showTooltip(control) {
  if (!hoveredZone) {
    tooltip.classList.add('hidden');
    $('tt-action').textContent = '';
    return;
  }
  tooltip.classList.remove('hidden');
  $('tt-title').textContent = hoveredZone.title;
  $('tt-badge').textContent = hoveredZone.badge;
  $('tt-desc').textContent = hoveredZone.desc;
  $('tt-action').textContent = control ? control.action() : '';
}

canvas.addEventListener('click', (e) => {
  if (dragged) {
    dragged = false;
    return;
  }
  const p = canvasPoint(e);
  const control = controlAt(toWorld(p.x, p.y));
  if (!control) return;
  control.run();
  showTooltip(control);
});

canvas.addEventListener('mousemove', (e) => {
  const p = canvasPoint(e);
  lastPoint = p;
  if (drag) {
    if (Math.hypot(p.x - drag.start.x, p.y - drag.start.y) > 3) drag.moved = true;
    cam.x = drag.cam.x - (p.x - drag.start.x) / settings.zoom;
    cam.y = drag.cam.y - (p.y - drag.start.y) / settings.zoom;
    invalidate(150);
    tooltip.classList.add('hidden');
    hoveredControl = null;
    return;
  }
  updateHover(p);
});

// The zone and control under a point on the canvas: the tooltip, its hint and the cursor.
function updateHover(p) {
  const w = toWorld(p.x, p.y);
  const control = controlAt(w);
  hoveredControl = control;
  const g = screenToIso(w.x, w.y);
  hoveredZone = control
    ? ZONES.find((z) => z.id === control.zone)
    : ZONES.find((z) => g.gx >= z.gx1 && g.gx <= z.gx2 && g.gy >= z.gy1 && g.gy <= z.gy2) || null;
  showTooltip(control);
  canvas.style.cursor = control ? 'pointer' : settings.zoom > 1 ? 'grab' : hoveredZone ? 'help' : 'default';
}

canvas.addEventListener('mouseleave', () => {
  hoveredZone = null;
  hoveredControl = null;
  lastPoint = null;
  tooltip.classList.add('hidden');
});

// ---------------------------------------------------------------------------
// Debug panel: open with the D key or ?debug in the URL
// ---------------------------------------------------------------------------
const panel = $('debug-panel');
const toggleDebug = (open = panel.hidden) => {
  panel.hidden = !open;
};
window.addEventListener('keydown', (e) => {
  if (e.key === 'd' && !e.metaKey && !e.ctrlKey && !(e.target instanceof HTMLInputElement)) toggleDebug();
});
if (params.has('debug')) toggleDebug(true);

// URL overrides for the panel's values, e.g. ?zoom=3&at=500,300&weight=0.9 (at: the world point to centre on).
const bind = (id, key, parse, rebuild = true) => {
  const el = $(id);
  if (params.has(key)) {
    if (el.type === 'checkbox') el.checked = params.get(key) !== '0';
    else el.value = params.get(key);
  }
  const read = () => (el.type === 'checkbox' ? el.checked : parse(el.value));
  const out = $(`${id}-value`);
  const show = () => {
    if (out) out.textContent = el.value;
  };
  el.addEventListener(el.type === 'range' ? 'input' : 'change', () => {
    settings[key] = read();
    show();
    if (rebuild) invalidate(el.type === 'range' ? 60 : 0);
  });
  settings[key] = read();
  show();
};
bind('dbg-shadow', 'shadows');
bind('dbg-walls', 'walls');
bind('dbg-fine', 'fine');
bind('dbg-zoom', 'zoom', Number);
bind('dbg-seed', 'seed', Number);
bind('dbg-weight', 'weight', Number);
bind('dbg-pause', 'paused', null, false);
$('dbg-reset').addEventListener('click', () => {
  cam.x = W / 2;
  cam.y = H / 2;
  $('dbg-zoom').value = '1';
  $('dbg-zoom').dispatchEvent(new Event('input'));
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
if (params.has('at')) {
  const [x, y] = params.get('at').split(',').map(Number);
  cam.x = x;
  cam.y = y;
}
renderStatic();
// ?ff=N runs the simulation N steps before the first frame (for checking a later moment); ?perf times frames.
for (let i = 0; i < Number(params.get('ff') || 0); i++) sim.update();
if (params.has('perf')) {
  const t0 = performance.now();
  renderStatic();
  const t1 = performance.now();
  for (let i = 0; i < 60; i++) frame();
  document.title = `static ${(t1 - t0).toFixed(0)} ms, frame ${((performance.now() - t1) / 60).toFixed(1)} ms`;
} else {
  loop();
}
