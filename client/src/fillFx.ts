/**
 * The animation of a loop filling in: the new color floods out from where the loop closed, with a
 * bright edge and sparkles, then flashes once as it settles (and "+N" rises for whoever closed it).
 * Drawn on a canvas over the map; the map's own pixels take over when it is done.
 *
 * The map never rotates or tilts, so near a shape grid → screen is a scale and a shift: every frame,
 * a cell in the middle of the shape and two beside it are projected and the rest follows, which
 * keeps the flood on its pixels while the map moves (on the globe, too, where the scales across and
 * down differ toward its edge). On the far side of the globe nothing is drawn.
 */
import type { Map as MLMap } from 'maplibre-gl';
import { gridToLngLat } from '../../shared/grid';

/** A region to flood: rows of cells (flat [y, x0, x1, …], x1 included, each `step` rows tall). */
export interface FxRegion {
  spans: number[];
  step: number;
  /** Where it floods from (grid coordinates, may be fractional). */
  origin: [number, number];
  color: string;
}

/**
 * After the flood: a flash fades over FLASH ms; the solid color stays at least HOLD ms (until the
 * map has drawn the new pixels underneath), then fades over FADE.
 */
const FLASH = 450;
export const FX_HOLD = 420;
export const FX_FADE = 260;
const LABEL_MS = 1500;
const MAX_SPARKS = 160;

interface Shape extends FxRegion {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Farthest corner from the origin, in cells. */
  reach: number;
  /** Middle of its cells (for the label). */
  mid: [number, number];
}

interface Effect {
  shape: Shape;
  start: number;
  ms: number;
  label?: string;
  /** How long (ms after the flood) it may wait to be told the map has drawn the pixels underneath (see settle); 0: no wait. */
  waitMax: number;
  /** Time (performance.now) it was told so. */
  drawnAt: number | null;
}

/** A flood playing on the map (see FillFx.play). */
export type FxHandle = object;

interface Spark {
  x: number;
  y: number;
  /** Cells per ms. */
  vx: number;
  vy: number;
  born: number;
  life: number;
  size: number;
}

export interface ReplayFx {
  region: FxRegion;
  /** Time since it started (ms), how long the flood takes, and when (since its start) it fades. */
  t: number;
  ms: number;
  fadeAt: number;
}

/** Quick, slowing down a little at the end (with no long tail: the flash comes as it fills up). */
const ease = (p: number) => 1 - (1 - p) ** 2;

function toShape(r: FxRegion): Shape | null {
  const { spans, step } = r;
  if (spans.length < 3) return null;
  let x0 = Infinity, x1 = -Infinity, sum = 0, mx = 0, my = 0;
  for (let k = 0; k < spans.length; k += 3) {
    const y = spans[k], a = spans[k + 1], b = spans[k + 2];
    if (a < x0) x0 = a;
    if (b + 1 > x1) x1 = b + 1;
    const w = (b - a + 1) * step;
    sum += w;
    mx += w * (a + b + 1) / 2;
    my += w * (y + step / 2);
  }
  const y0 = spans[0], y1 = spans[spans.length - 3] + step;
  const [ox, oy] = r.origin;
  const reach = Math.max(Math.hypot(x0 - ox, y0 - oy), Math.hypot(x1 - ox, y0 - oy), Math.hypot(x0 - ox, y1 - oy), Math.hypot(x1 - ox, y1 - oy));
  return { ...r, x0, y0, x1, y1, reach: Math.max(1, reach), mid: [mx / sum, my / sum] };
}

/** Whether a point (in cells) is inside a shape. */
function inside(s: Shape, x: number, y: number) {
  if (x < s.x0 || x >= s.x1 || y < s.y0 || y >= s.y1) return false;
  const { spans, step } = s;
  const rows = spans.length / 3;
  // The last row starting at or above y.
  let lo = 0, hi = rows - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (spans[mid * 3] <= y) lo = mid;
    else hi = mid - 1;
  }
  const ry = spans[lo * 3];
  if (y >= ry + step) return false;
  for (let k = lo; k >= 0 && spans[k * 3] === ry; k--) if (x >= spans[k * 3 + 1] && x < spans[k * 3 + 2] + 1) return true;
  return false;
}

export class FillFx {
  private canvas = document.createElement('canvas');
  private g: CanvasRenderingContext2D;
  private effects: Effect[] = [];
  private sparks: Spark[] = [];
  private replayItems: { shape: Shape; t: number; ms: number; fadeAt: number }[] = [];
  private replayShapes = new WeakMap<FxRegion, Shape | null>();
  private frame = 0;
  private dpr = 1;
  /** Last, while any flood is showing: keeps your own dot clear of them. */
  onTop: ((g: CanvasRenderingContext2D) => void) | null = null;

  constructor(
    private map: MLMap,
    private level: number,
  ) {
    const c = this.canvas;
    c.className = 'fill-fx';
    Object.assign(c.style, { position: 'absolute', left: '0', top: '0', width: '100%', height: '100%', pointerEvents: 'none' });
    const box = map.getContainer();
    box.insertBefore(c, box.querySelector('.maplibregl-control-container'));
    this.g = c.getContext('2d')!;
    this.resize();
    map.on('resize', this.resize);
    map.on('move', this.kick);
  }

  private resize = () => {
    const box = this.map.getContainer();
    this.dpr = Math.min(3, window.devicePixelRatio || 1);
    this.canvas.width = Math.round(box.clientWidth * this.dpr);
    this.canvas.height = Math.round(box.clientHeight * this.dpr);
    this.kick();
  };

  /**
   * Grid → screen (CSS px) around a cell (anchored there for precision); `s` is the larger of the
   * two scales (px a cell), and `hidden` says the cell is on the far side of the globe.
   */
  private projection(ax: number, ay: number) {
    const at = gridToLngLat(ax, ay, this.level);
    const a = this.map.project(at);
    // Cells about 50 px away (a whole number of them, at least one), toward the inside of the world.
    const zoom = this.map.getZoom();
    const max = 2 ** this.level - 1;
    const k = Math.max(1, Math.min(2 ** (this.level - 3), 2 ** Math.round(Math.log2((50 * 2 ** this.level) / (512 * 2 ** zoom)))));
    const dx = ax + k <= max ? k : -k, dy = ay + k <= max ? k : -k;
    const b = this.map.project(gridToLngLat(ax + dx, ay, this.level));
    const c = this.map.project(gridToLngLat(ax, ay + dy, this.level));
    const sx = (b.x - a.x) / dx, sy = (c.y - a.y) / dy;
    // Seen from the front, the place on screen there is the cell itself; behind the globe it is
    // whatever is in front of it.
    const back = this.map.unproject(a);
    const off = Math.hypot((back.lng - at[0]) * Math.cos((at[1] * Math.PI) / 180), back.lat - at[1]);
    const perPx = 360 / (512 * 2 ** zoom);
    const hidden = !(off <= 2 * perPx) || !(sx > 0 && sy > 0);
    return { x: (gx: number) => a.x + (gx - ax) * sx, y: (gy: number) => a.y + (gy - ay) * sy, s: Math.max(sx, sy), hidden };
  }

  /** The projection around a shape's middle. */
  private around(s: Shape) {
    return this.projection(Math.floor(s.mid[0]), Math.floor(s.mid[1]));
  }

  /**
   * Floods a region in (live). Returns how long the flood takes (ms) and a handle, or null when it
   * is off screen or too small to see (nothing is drawn then). With `waitMax`, its color stays
   * until `settle` says the map has drawn the pixels underneath (at most that long after the flood).
   */
  play(region: FxRegion, label?: string, waitMax = 0): { ms: number; handle: FxHandle } | null {
    const shape = toShape(region);
    if (!shape) return null;
    const p = this.around(shape);
    const w = this.canvas.width / this.dpr, h = this.canvas.height / this.dpr;
    const left = p.x(shape.x0), right = p.x(shape.x1), top = p.y(shape.y0), bottom = p.y(shape.y1);
    if (p.hidden || right < 0 || left > w || bottom < 0 || top > h || Math.max(right - left, bottom - top) < 3) return null;
    const ms = Math.round(Math.max(550, Math.min(1400, 380 + 1.1 * shape.reach * p.s)));
    const effect: Effect = { shape, start: performance.now(), ms, label, waitMax, drawnAt: null };
    this.effects.push(effect);
    this.kick();
    return { ms, handle: effect };
  }

  /** The map has drawn a flood's pixels underneath it: it can fade. */
  settle(handle: FxHandle) {
    const e = handle as Effect;
    e.drawnAt ??= performance.now();
    this.kick();
  }

  /** When (ms since its start) an effect fades. */
  private fadeAt(e: Effect) {
    const hold = e.ms + FX_HOLD;
    if (!e.waitMax) return hold;
    const until = e.drawnAt ?? performance.now();
    return Math.max(hold, Math.min(e.ms + e.waitMax, until - e.start));
  }

  /** The time-lapse's fills at its current moment (none: []); `spawn` while it plays forward. */
  setReplay(items: ReplayFx[], spawn: boolean) {
    const now = performance.now();
    this.replayItems = [];
    for (const { region, t, ms, fadeAt } of items) {
      let shape = this.replayShapes.get(region);
      if (shape === undefined) this.replayShapes.set(region, (shape = toShape(region)));
      if (!shape) continue;
      this.replayItems.push({ shape, t, ms, fadeAt });
      if (spawn && t < ms) this.spawn(shape, t / ms, now);
    }
    this.kick();
  }

  clear() {
    this.effects = [];
    this.sparks = [];
    this.replayItems = [];
    this.kick();
  }

  destroy() {
    cancelAnimationFrame(this.frame);
    this.map.off('resize', this.resize);
    this.map.off('move', this.kick);
    this.canvas.remove();
  }

  private kick = () => {
    if (!this.frame) this.frame = requestAnimationFrame(this.draw);
  };

  private draw = (now: number) => {
    this.frame = 0;
    const g = this.g;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, this.canvas.width, this.canvas.height);
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.effects = this.effects.filter((e) => {
      const t = now - e.start;
      if (t < e.ms) this.spawn(e.shape, t / e.ms, now);
      const fadeAt = this.fadeAt(e);
      this.drawShape(e.shape, t, e.ms, fadeAt);
      if (e.label) this.drawLabel(e.shape, e.label, t - e.ms * 0.45);
      return t < Math.max(fadeAt + FX_FADE, e.label ? e.ms * 0.45 + LABEL_MS : 0);
    });
    for (const r of this.replayItems) this.drawShape(r.shape, r.t, r.ms, r.fadeAt);
    this.drawSparks(now);
    if (this.effects.length) this.onTop?.(g);
    if (this.effects.length || this.sparks.length) this.kick();
  };

  /** Draws a shape `t` ms into its flood of `ms` ms, fading from `fadeAt`. */
  private drawShape(s: Shape, t: number, ms: number, fadeAt: number) {
    if (t < 0 || t >= fadeAt + FX_FADE) return;
    const g = this.g;
    const p = this.around(s);
    if (p.hidden) return;
    const path = this.path(s, p);
    if (!path) return;
    const ox = p.x(s.origin[0]), oy = p.y(s.origin[1]);
    g.save();
    if (t < ms) {
      // The flood: a circle growing from the origin, its edge glowing.
      const r = s.reach * p.s * ease(t / ms);
      g.beginPath();
      g.arc(ox, oy, Math.max(0.5, r), 0, Math.PI * 2);
      g.clip();
      g.fillStyle = s.color;
      g.fill(path);
      const band = Math.max(8, Math.min(70, r * 0.35));
      const glow = g.createRadialGradient(ox, oy, Math.max(0, r - band), ox, oy, Math.max(0.5, r));
      glow.addColorStop(0, 'rgba(255,255,255,0)');
      glow.addColorStop(0.75, 'rgba(255,255,255,0.45)');
      glow.addColorStop(1, 'rgba(255,255,255,0.85)');
      g.fillStyle = glow;
      g.fill(path);
    } else {
      // Settled: one flash, then the map's own pixels show through as it fades.
      const after = t - ms;
      g.globalAlpha = t < fadeAt ? 1 : 1 - (t - fadeAt) / FX_FADE;
      g.fillStyle = s.color;
      g.fill(path);
      if (after < FLASH) {
        g.fillStyle = `rgba(255,255,255,${0.45 * (1 - after / FLASH) ** 2})`;
        g.fill(path);
      }
    }
    g.restore();
  }

  /** The shape's rows on screen, with edges on whole device pixels (no seams between rows). */
  private path(s: Shape, p: ReturnType<FillFx['projection']>) {
    const h = this.canvas.height / this.dpr, w = this.canvas.width / this.dpr;
    const snap = (v: number) => Math.round(v * this.dpr) / this.dpr;
    const path = new Path2D();
    let any = false;
    const { spans, step } = s;
    for (let k = 0; k < spans.length; k += 3) {
      const top = p.y(spans[k]);
      const bottom = p.y(spans[k] + step);
      if (bottom < 0 || top > h) continue;
      const left = p.x(spans[k + 1]), right = p.x(spans[k + 2] + 1);
      if (right < 0 || left > w) continue;
      const x = snap(Math.max(-2, left)), y = snap(top);
      path.rect(x, y, snap(Math.min(w + 2, right)) - x, snap(bottom) - y);
      any = true;
    }
    return any ? path : null;
  }

  /** Sparkles along the flood's edge, inside the shape, drifting outward. */
  private spawn(s: Shape, progress: number, now: number) {
    if (this.sparks.length >= MAX_SPARKS) return;
    const p = this.around(s);
    if (p.hidden) return;
    const r = s.reach * ease(progress);
    const [ox, oy] = s.origin;
    const tries = Math.min(10, 2 + Math.ceil((r * p.s) / 80));
    for (let i = 0; i < tries && this.sparks.length < MAX_SPARKS; i++) {
      const a = Math.random() * Math.PI * 2;
      const d = r * (0.82 + Math.random() * 0.18);
      const x = ox + Math.cos(a) * d, y = oy + Math.sin(a) * d;
      if (!inside(s, x, y)) continue;
      const speed = (0.02 + Math.random() * 0.06) / p.s; // 20–80 px a second, in cells
      this.sparks.push({ x, y, vx: Math.cos(a) * speed, vy: Math.sin(a) * speed, born: now, life: 420 + Math.random() * 420, size: 1.2 + Math.random() * 2.2 });
    }
  }

  private drawSparks(now: number) {
    if (!this.sparks.length) return;
    const g = this.g;
    const anchor = this.sparks[0];
    const p = this.projection(Math.floor(anchor.x), Math.floor(anchor.y));
    this.sparks = this.sparks.filter((k) => now - k.born < k.life);
    if (p.hidden) return;
    for (const k of this.sparks) {
      const age = now - k.born;
      const fade = (1 - age / k.life) ** 1.5;
      const x = p.x(k.x + k.vx * age), y = p.y(k.y + k.vy * age);
      const size = k.size * (0.6 + 0.4 * fade);
      g.globalAlpha = 0.35 * fade;
      g.fillStyle = '#ffffff';
      g.beginPath();
      g.arc(x, y, size * 2.4, 0, Math.PI * 2);
      g.fill();
      g.globalAlpha = fade;
      g.beginPath();
      g.arc(x, y, size, 0, Math.PI * 2);
      g.fill();
    }
    g.globalAlpha = 1;
  }

  /** "+N" rising from the middle of the fill (t: ms since it appeared). */
  private drawLabel(s: Shape, text: string, t: number) {
    if (t < 0 || t >= LABEL_MS) return;
    const g = this.g;
    const p = this.around(s);
    if (p.hidden) return;
    const x = p.x(s.mid[0]), y = p.y(s.mid[1]) - 8 - 34 * ease(t / LABEL_MS);
    const alpha = t < 140 ? t / 140 : t > LABEL_MS - 500 ? (LABEL_MS - t) / 500 : 1;
    const scale = t < 200 ? 0.7 + 0.3 * ease(t / 200) : 1;
    g.save();
    g.globalAlpha = Math.max(0, alpha);
    g.translate(x, y);
    g.scale(scale, scale);
    g.font = '800 22px system-ui, -apple-system, "Segoe UI", sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.lineJoin = 'round';
    g.lineWidth = 5;
    g.strokeStyle = 'rgba(17,17,24,0.7)';
    g.strokeText(text, 0, 0);
    g.fillStyle = '#ffffff';
    g.fillText(text, 0, 0);
    g.restore();
  }
}
