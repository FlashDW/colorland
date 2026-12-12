/**
 * Overview raster tiles for zoomed-out views. A tile at zoom z covers 2^(level - z) cells
 * per side; at z = level - 8 each tile pixel is exactly one cell, so the map can overzoom
 * that level with nearest-neighbour sampling and stay crisp.
 */
import { PNG } from 'pngjs';
import type { Store } from './db.js';
import type { CanvasId } from '../shared/protocol.js';

export class TileRenderer {
  private cache = new Map<string, { version: number; png: Buffer }>();
  version = 0;

  constructor(private store: Store, private level: number, private canvas: CanvasId) {}

  get maxZoom() {
    return this.level - 8;
  }

  /** Called on every edit: tiles are re-rendered lazily when next requested. */
  invalidate() {
    this.version++;
    if (this.cache.size > 5000) this.cache.clear();
  }

  render(z: number, tx: number, ty: number): Buffer | null {
    if (z < 0 || z > this.maxZoom) return null;
    const n = 2 ** z;
    if (tx < 0 || ty < 0 || tx >= n || ty >= n) return null;
    const key = `${z}/${tx}/${ty}`;
    const hit = this.cache.get(key);
    if (hit && hit.version === this.version) return hit.png;

    const span = 2 ** (this.level - z); // cells per tile side
    const per = span / 256; // cells per tile pixel (>= 1)
    const x0 = tx * span;
    const y0 = ty * span;
    const png = new PNG({ width: 256, height: 256 });
    // Ordered oldest → newest so the latest edit wins inside an aggregated tile pixel.
    for (const p of this.store.regionColors(this.canvas, x0, y0, x0 + span - 1, y0 + span - 1)) {
      const px = Math.floor((p.x - x0) / per);
      const py = Math.floor((p.y - y0) / per);
      const i = (py * 256 + px) * 4;
      png.data[i] = (p.color >> 16) & 255;
      png.data[i + 1] = (p.color >> 8) & 255;
      png.data[i + 2] = p.color & 255;
      png.data[i + 3] = 255;
    }
    const buf = PNG.sync.write(png);
    this.cache.set(key, { version: this.version, png: buf });
    return buf;
  }
}
