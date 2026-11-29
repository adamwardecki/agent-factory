// The ink factory page: canvas and camera, the cached static layer, the frame loop, the page controls,
// and the debug panel.

import { hoverZone } from './components/effects.js';
import { paperSheet } from './components/room.js';
import { screenToIso } from './iso.js';
import { ZONES } from './layout.js';
import { pen } from './pencil.js';
import { drawFloor, drawLive, drawObjects, OVERLAYS } from './scene.js';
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

function applyCamera(c, scale) {
  c.setTransform(K * scale, 0, 0, K * scale, K * (W / 2 - cam.x * scale), K * (H / 2 - cam.y * scale));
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
  pen.lineScale = lineScaleFor(settings.zoom);
  pen.seed = settings.seed * 7919;
  pen.anchor = { x: 0, y: 0 };
  staticCtx.setTransform(K, 0, 0, K, 0, 0);
  paperSheet(W, H, pageColor);
  applyCamera(staticCtx, settings.zoom);
  drawFloor();
  objectsCtx.setTransform(1, 0, 0, 1, 0, 0);
  objectsCtx.clearRect(0, 0, W * K, H * K);
  pen.ctx = objectsCtx;
  applyCamera(objectsCtx, settings.zoom);
  drawObjects({ walls: settings.walls });
  for (const [name, draw] of Object.entries(OVERLAYS)) {
    if (!overlays[name]) {
      overlays[name] = document.createElement('canvas');
      overlays[name].width = W * K;
      overlays[name].height = H * K;
    }
    const c = overlays[name].getContext('2d');
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, W * K, H * K);
    pen.ctx = c;
    applyCamera(c, settings.zoom);
    draw();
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
  // Floor, then the hover highlight, then everything standing on the floor, then what moves.
  ctx.drawImage(staticCanvas, dx, dy);
  pen.ctx = ctx;
  pen.shadows = settings.shadows;
  pen.lineScale = lineScaleFor(settings.zoom);
  pen.seed = 1_000_000 + settings.seed * 7919;
  pen.anchor = { x: 0, y: 0 };
  applyCamera(ctx, settings.zoom);
  if (hoveredZone) hoverZone(hoveredZone, sim.world.tick);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(objectsCanvas, dx, dy);
  ctx.restore();
  const overlay = (name) => {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(overlays[name], dx, dy);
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
const btnBug = $('btn-bug');
const btnBugLabel = $('btn-bug-label');
const btnSpeed = $('btn-speed');
let speed = 1;

function dotClass(kind) {
  if (/rose|red/.test(kind)) return 'dot-bad';
  if (/emerald|green/.test(kind)) return 'dot-ok';
  return 'dot-go';
}

sim.setHooks({
  status: (text, kind) => {
    statusEl.textContent = text;
    statusDot.className = `status-dot ${dotClass(kind)}`;
  },
  telemetry: () => {
    $('stat-issues').textContent = sim.queued();
    $('stat-merged').textContent = sim.world.merged;
    $('stat-reverts').textContent = sim.world.fixLoops;
  },
  bugConsumed: () => {
    btnBugLabel.textContent = 'INJECT BUG';
    btnBug.classList.remove('armed');
  }
});

$('btn-spawn').addEventListener('click', () => {
  if (sim.addIssue()) sim.spawnIsoParticles(8.4, 2.1, 20, [], 1.1, 0.05, 22);
});

btnBug.addEventListener('click', () => {
  sim.world.bugArmed = !sim.world.bugArmed;
  btnBugLabel.textContent = sim.world.bugArmed ? 'BUG ARMED!' : 'INJECT BUG';
  btnBug.classList.toggle('armed', sim.world.bugArmed);
});

// Speed runs the simulation twice per frame.
btnSpeed.addEventListener('click', () => {
  speed = speed === 1 ? 2 : 1;
  btnSpeed.textContent = `${speed}X`;
  btnSpeed.classList.toggle('armed', speed === 2);
});
function step() {
  for (let i = 0; i < speed; i++) sim.update();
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
  sim.spawnIsoParticles(8.5, 8.5, 16, [], 1.8, 0.06, 32);
  setTimeout(() => {
    $('copy-text').textContent = 'COPY';
    $('btn-copy').classList.remove('done');
  }, 1800);
});

// ---------------------------------------------------------------------------
// Canvas size, hover tooltips, and drag to pan
// ---------------------------------------------------------------------------
function resize() {
  const aspect = W / H;
  let w = window.innerWidth;
  let h = w / aspect;
  if (h > window.innerHeight) {
    h = window.innerHeight;
    w = h * aspect;
  }
  canvas.style.width = `${Math.floor(w)}px`;
  canvas.style.height = `${Math.floor(h)}px`;
}
window.addEventListener('resize', resize);
resize();

function canvasPoint(e) {
  const r = canvas.getBoundingClientRect();
  return { x: (e.clientX - r.left) * (W / r.width), y: (e.clientY - r.top) * (H / r.height) };
}

const tooltip = $('hover-tooltip');
let drag = null;

canvas.addEventListener('mousedown', (e) => {
  if (settings.zoom <= 1) return;
  drag = { start: canvasPoint(e), cam: { ...cam } };
  canvas.style.cursor = 'grabbing';
});
window.addEventListener('mouseup', () => {
  if (!drag) return;
  drag = null;
  canvas.style.cursor = 'grab';
  invalidate();
});

canvas.addEventListener('mousemove', (e) => {
  const p = canvasPoint(e);
  if (drag) {
    cam.x = drag.cam.x - (p.x - drag.start.x) / settings.zoom;
    cam.y = drag.cam.y - (p.y - drag.start.y) / settings.zoom;
    invalidate(150);
    tooltip.classList.add('hidden');
    return;
  }
  const w = toWorld(p.x, p.y);
  const g = screenToIso(w.x, w.y);
  hoveredZone = ZONES.find((z) => g.gx >= z.gx1 && g.gx <= z.gx2 && g.gy >= z.gy1 && g.gy <= z.gy2) || null;
  if (hoveredZone) {
    tooltip.classList.remove('hidden');
    $('tt-title').textContent = hoveredZone.title;
    $('tt-badge').textContent = hoveredZone.badge;
    $('tt-desc').textContent = hoveredZone.desc;
    tooltip.style.left = `${Math.min(window.innerWidth - 340, Math.max(16, e.clientX + 14))}px`;
    tooltip.style.top = `${Math.min(window.innerHeight - 160, Math.max(70, e.clientY + 14))}px`;
    canvas.style.cursor = settings.zoom > 1 ? 'grab' : 'help';
  } else {
    tooltip.classList.add('hidden');
    canvas.style.cursor = settings.zoom > 1 ? 'grab' : 'default';
  }
});

canvas.addEventListener('mouseleave', () => {
  hoveredZone = null;
  tooltip.classList.add('hidden');
});

// ---------------------------------------------------------------------------
// Debug panel: open with the "debug" button, the D key, or ?debug in the URL
// ---------------------------------------------------------------------------
const panel = $('debug-panel');
const toggleDebug = (open = panel.hidden) => {
  panel.hidden = !open;
};
$('debug-toggle').addEventListener('click', () => toggleDebug());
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
$('stat-issues').textContent = sim.queued();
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
