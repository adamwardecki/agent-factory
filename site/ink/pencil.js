// Pencil engine. Every mark on the ink pages goes through here: lines are filled ribbons whose width swells
// and tapers and whose opacity drifts along their length; shading is fine streaks and soft graphite tone.
// Nothing uses Math.random(), so a drawing is the same every frame.

export const INK = [42, 36, 32];
export const ORANGE = [239, 90, 36];
export const PAPER = '#f4e9d6';

export const pen = {
  ctx: null,
  lineScale: 1, // multiplies line weight and wobble; lower it to keep lines fine when zoomed in
  seed: 0, // advances with every stroke so strokes differ, but stays the same from frame to frame
  anchor: { x: 0, y: 0 }, // wobble is sampled relative to this point, so a moving object keeps its lines
  shadows: true
};

export const rgba = (c, a) => `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${Math.max(0, Math.min(1, a)).toFixed(3)})`;
export const tone = (a) => rgba(INK, a);
export const orange = (a = 1) => rgba(ORANGE, a);

export function hash(n) {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return s - Math.floor(s);
}

function vnoise(x, y, s) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const h = (i, j) => hash(i * 57.13 + j * 131.7 + s);
  return (h(xi, yi) * (1 - u) + h(xi + 1, yi) * u) * (1 - v) + (h(xi, yi + 1) * (1 - u) + h(xi + 1, yi + 1) * u) * v - 0.5;
}
const noise1 = (t, s) => vnoise(t, 0.37, s) + 0.5;

// A fixed, gentle displacement field: lines that share a corner bend together.
function disp(p, amp) {
  const f = 1 / (40 * pen.lineScale);
  const x = (p.x - pen.anchor.x) * f;
  const y = (p.y - pen.anchor.y) * f;
  return { x: p.x + vnoise(x, y, 1.3) * amp, y: p.y + vnoise(x, y, 9.7) * amp };
}

// Draw something that moves: its wobble follows it, and its strokes are seeded by `id`, not by draw order.
export function moving(anchor, id, fn) {
  const prevAnchor = pen.anchor;
  const prevSeed = pen.seed;
  pen.anchor = anchor;
  pen.seed = 50000 + id * 997;
  try {
    fn();
  } finally {
    pen.anchor = prevAnchor;
    pen.seed = prevSeed;
  }
}

// ---------------------------------------------------------------------------
// Paths and fills
// ---------------------------------------------------------------------------
export function poly(pts) {
  const ctx = pen.ctx;
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
  ctx.closePath();
}

export function fill(pts, style) {
  poly(pts);
  pen.ctx.fillStyle = style;
  pen.ctx.fill();
}

export function clipTo(pts, fn) {
  pen.ctx.save();
  poly(pts);
  pen.ctx.clip();
  try {
    fn();
  } finally {
    pen.ctx.restore();
  }
}

// Draw fn clipped to the union of the given shapes (all must wind the same way, as hull() returns them).
export function clipInside(shapes, fn) {
  const ctx = pen.ctx;
  ctx.save();
  ctx.beginPath();
  for (const pts of shapes) {
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.closePath();
  }
  ctx.clip();
  try {
    fn();
  } finally {
    ctx.restore();
  }
}

// Draw fn everywhere except inside the given shapes.
export function clipOutside(shapes, fn) {
  const ctx = pen.ctx;
  ctx.save();
  for (const pts of shapes) {
    ctx.beginPath();
    ctx.rect(-1e5, -1e5, 2e5, 2e5);
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.closePath();
    ctx.clip('evenodd');
  }
  try {
    fn();
  } finally {
    ctx.restore();
  }
}

function arcLengths(pts) {
  const acc = [0];
  for (let i = 1; i < pts.length; i++) acc.push(acc[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
  return acc;
}

function resample(pts, closed, spacing) {
  const src = closed ? [...pts, pts[0]] : pts;
  const out = [src[0]];
  let carry = 0;
  for (let i = 1; i < src.length; i++) {
    const a = src[i - 1];
    const b = src[i];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    let d = spacing - carry;
    while (d <= len) {
      const t = d / len;
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      d += spacing;
    }
    carry = len - (d - spacing);
  }
  const last = src[src.length - 1];
  if (Math.hypot(last.x - out[out.length - 1].x, last.y - out[out.length - 1].y) > spacing * 0.3) out.push(last);
  return out;
}

// ---------------------------------------------------------------------------
// Strokes
// ---------------------------------------------------------------------------
function ribbon(pts, width, alpha, color, seed) {
  if (pts.length < 2) return;
  const ctx = pen.ctx;
  const acc = arcLengths(pts);
  const L = acc[acc.length - 1];
  if (L < 0.2) return;
  const tl = Math.min(L * 0.3, 6 * pen.lineScale);
  const left = [];
  const right = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[Math.max(0, i - 1)];
    const b = pts[Math.min(pts.length - 1, i + 1)];
    const d = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const nx = -(b.y - a.y) / d;
    const ny = (b.x - a.x) / d;
    const end = Math.min(acc[i], L - acc[i]);
    const hw = (width / 2) * (0.72 + 0.5 * noise1(acc[i] / (16 * pen.lineScale), seed)) * (0.35 + 0.65 * Math.min(1, end / tl));
    left.push({ x: pts[i].x + nx * hw, y: pts[i].y + ny * hw });
    right.push({ x: pts[i].x - nx * hw, y: pts[i].y - ny * hw });
  }
  const g = ctx.createLinearGradient(pts[0].x, pts[0].y, pts[pts.length - 1].x, pts[pts.length - 1].y);
  const stops = Math.max(2, Math.min(12, Math.round(L / (14 * pen.lineScale))));
  for (let k = 0; k <= stops; k++) {
    const t = k / stops;
    const lift = t === 0 || t === 1 ? 0.6 : 1;
    g.addColorStop(t, rgba(color, alpha * lift * (0.68 + 0.32 * noise1(k * 0.83, seed + 4.1))));
  }
  ctx.beginPath();
  ctx.moveTo(left[0].x, left[0].y);
  for (let i = 1; i < left.length; i++) ctx.lineTo(left[i].x, left[i].y);
  for (let i = right.length - 1; i >= 0; i--) ctx.lineTo(right[i].x, right[i].y);
  ctx.closePath();
  ctx.fillStyle = g;
  ctx.fill();
}

// One straight pencil line: slight overshoot, a faint bow, the shared wobble field.
// o.overA / o.overB: false stops the overshoot at that end. o.single: no ghost construction line. o.color: [r, g, b].
export function line(a, b, width = 1, alpha = 0.9, o = {}) {
  const seed = ++pen.seed;
  const s = pen.lineScale;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 0.05) return;
  const ux = dx / len;
  const uy = dy / len;
  const cap = Math.min(2.2 * s, len * 0.08);
  const e0 = o.overA === false ? 0 : (hash(seed * 1.7) - 0.25) * cap;
  const e1 = o.overB === false ? 0 : (hash(seed * 2.3 + 1) - 0.25) * cap;
  const bow = (hash(seed * 3.1 + 2) - 0.5) * Math.min(1.2 * s, len * 0.02);
  const amp = 0.9 * s * Math.min(1, len / (50 * s));
  const n = Math.max(2, Math.ceil(len / (4 * s)));
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const along = -e0 + (len + e0 + e1) * t;
    const off = bow * Math.sin(Math.PI * t);
    pts.push(disp({ x: a.x + ux * along - uy * off, y: a.y + uy * along + ux * off }, amp));
  }
  const w = width * 1.15 * s;
  const color = o.color || INK;
  ribbon(pts, w, alpha * (0.85 + 0.15 * hash(seed * 4.4)), color, seed);
  if (!o.single && len > 30 * s && hash(seed * 5.9) < 0.3) {
    // A ghost of the construction line, not quite on top of the final one.
    const shift = (hash(seed * 7.1) - 0.5) * 1.4 * s;
    const ghost = pts.map((p, i) => {
      const k = shift * Math.sin((Math.PI * i) / n + 0.4);
      return { x: p.x - uy * k, y: p.y + ux * k };
    });
    ribbon(ghost, w * 0.45, alpha * 0.22, color, seed + 0.5);
  }
}

// A polyline drawn as separate straight strokes: corners overshoot like a hand going round a box.
export function lines(pts, width, alpha, closed = false, o = {}) {
  const n = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < n; i++) {
    const ends = closed ? o : { ...o, overA: i === 0 ? o.overA : false, overB: i === n - 1 ? o.overB : false };
    line(pts[i], pts[(i + 1) % pts.length], width, alpha, ends);
  }
}

// A curve drawn in one movement. Closed curves run a little past where they started.
export function curve(pts, width, alpha, closed = false, o = {}) {
  const seed = ++pen.seed;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    minX = Math.min(minX, p.x);
    maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y);
    maxY = Math.max(maxY, p.y);
  }
  const size = Math.hypot(maxX - minX, maxY - minY);
  const amp = 0.8 * pen.lineScale * Math.min(1, size / (60 * pen.lineScale));
  let path = resample(pts, closed, Math.max(0.2, Math.min(3 * pen.lineScale, size / 24)));
  if (closed) {
    const start = Math.floor(hash(seed * 2.2) * path.length);
    path = [...path.slice(start), ...path.slice(0, start)];
    const over = Math.max(2, Math.round(path.length * 0.07));
    path = [...path, ...path.slice(1, over)];
  }
  ribbon(path.map((p) => disp(p, amp)), width * 1.15 * pen.lineScale, alpha * (0.85 + 0.15 * hash(seed * 4.4)), o.color || INK, seed);
}

// A dashed route (the fix loop, the chatter between agents). Wobbles like the rest but keeps an even stroke.
export function dashed(pts, color, width, dash, offset = 0) {
  const ctx = pen.ctx;
  const s = pen.lineScale;
  const path = resample(pts, false, 3 * s).map((p) => disp(p, 0.8 * s));
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = width * s;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.setLineDash(dash.map((d) => d * s));
  ctx.lineDashOffset = offset * s;
  ctx.beginPath();
  ctx.moveTo(path[0].x, path[0].y);
  for (let i = 1; i < path.length; i++) ctx.lineTo(path[i].x, path[i].y);
  ctx.stroke();
  ctx.restore();
}

// Fine pencil texture: parallel strokes clipped to a shape, each fading in and out along its length.
export function streaks(shape, angle, gap, alpha, width = 0.45) {
  const ctx = pen.ctx;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of shape) {
    minX = Math.min(minX, p.x);
    maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y);
    maxY = Math.max(maxY, p.y);
  }
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const reach = Math.hypot(maxX - minX, maxY - minY) / 2 + 1;
  const dx = Math.cos(angle);
  const dy = Math.sin(angle);
  // Very large shapes get wider spacing rather than thousands of strokes.
  const step = Math.max(gap * pen.lineScale, reach / 400);
  ctx.save();
  poly(shape);
  ctx.clip();
  for (let t = -reach; t <= reach; t += step) {
    const seed = ++pen.seed;
    const j = (hash(seed * 1.3) - 0.5) * step * 0.8;
    const ox = cx - dy * (t + j);
    const oy = cy + dx * (t + j);
    const s0 = -reach + hash(seed * 3.1) * reach * 0.9;
    const s1 = s0 + reach * (0.4 + hash(seed * 4.9) * 1.3);
    const a = { x: ox + dx * s0, y: oy + dy * s0 };
    const b = { x: ox + dx * s1, y: oy + dy * s1 };
    const peak = alpha * (0.3 + 0.7 * hash(seed * 6.6));
    const g = ctx.createLinearGradient(a.x, a.y, b.x, b.y);
    g.addColorStop(0, tone(0));
    g.addColorStop(0.2 + hash(seed * 8.8) * 0.3, tone(peak));
    g.addColorStop(1, tone(0));
    ctx.strokeStyle = g;
    ctx.lineWidth = width * pen.lineScale * (0.7 + 0.6 * hash(seed * 7.7));
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }
  ctx.restore();
}

// Soft graphite tone: a fill feathered by wider, fainter strokes of the same outline.
export function softShadow(pts, alpha, feather) {
  const ctx = pen.ctx;
  fill(pts, tone(alpha));
  ctx.save();
  ctx.lineJoin = 'round';
  for (let k = 1; k <= 5; k++) {
    poly(pts);
    ctx.strokeStyle = tone(alpha * 0.32 * (1 - k / 6));
    ctx.lineWidth = feather * (k / 5) * 2;
    ctx.stroke();
  }
  ctx.restore();
}

// ---------------------------------------------------------------------------
// Shapes (point lists)
// ---------------------------------------------------------------------------

// Rounded rectangle in the (u, v) space of a projection; the radius is given per axis.
export function roundRect(project, u1, v1, u2, v2, ru, rv, steps = 4) {
  const pts = [];
  const corner = (cu, cv, from) => {
    for (let i = 0; i <= steps; i++) {
      const a = from + (i / steps) * (Math.PI / 2);
      pts.push(project(cu + Math.cos(a) * ru, cv + Math.sin(a) * rv));
    }
  };
  corner(u2 - ru, v1 + rv, -Math.PI / 2);
  corner(u2 - ru, v2 - rv, 0);
  corner(u1 + ru, v2 - rv, Math.PI / 2);
  corner(u1 + ru, v1 + rv, Math.PI);
  return pts;
}

export function ellipse(project, cu, cv, ru, rv, steps = 28) {
  return Array.from({ length: steps }, (_, n) => {
    const a = (n / steps) * Math.PI * 2;
    return project(cu + Math.cos(a) * ru, cv + Math.sin(a) * rv);
  });
}

// A rounded bar from a to b, w wide, in screen units.
export function capsule(a, b, w) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const base = Math.atan2(dy, dx);
  const r = w / 2;
  const pts = [];
  for (let i = 0; i <= 8; i++) {
    const t = base - Math.PI / 2 + (i / 8) * Math.PI;
    pts.push({ x: b.x + Math.cos(t) * r, y: b.y + Math.sin(t) * r });
  }
  for (let i = 0; i <= 8; i++) {
    const t = base + Math.PI / 2 + (i / 8) * Math.PI;
    pts.push({ x: a.x + Math.cos(t) * r, y: a.y + Math.sin(t) * r });
  }
  return pts;
}

export function hull(points) {
  const pts = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (const p of [...pts].reverse()) {
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  return [...lower.slice(0, -1), ...upper.slice(0, -1)];
}

// A small filled circle in screen units (joints, buttons).
export function dot(p, r, style, outline = 0.7) {
  const pts = Array.from({ length: 14 }, (_, n) => {
    const a = (n / 14) * Math.PI * 2;
    return { x: p.x + Math.cos(a) * r, y: p.y + Math.sin(a) * r };
  });
  fill(pts, style);
  if (outline) curve(pts, outline, 0.85, true);
  return pts;
}
