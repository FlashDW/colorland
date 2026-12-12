/**
 * Overview raster tiles for zoomed-out views. A tile at zoom z covers 2^(level - z) cells
 * per side; at z = level - 8 each tile pixel is exactly one cell, so the map can overzoom
 * that level with nearest-neighbour sampling and stay crisp.
 */
import { PNG } from 'pngjs';
import type { Store } from './db.js';
import type { CanvasId } from '../shared/protocol.js';

export class TileRenderer {
  /** Rendered tiles, least recently used first. A tile is dropped when a pixel inside it changes. */
  private cache = new Map<string, Buffer>();
  /** Bumped on every change, so clients know to refetch what they show. */
  version = 0;

  constructor(private store: Store, private level: number, private canvas: CanvasId, private maxTiles = 4000) {}

  get maxZoom() {
    return this.level - 8;
  }

  /** Called on every edit: only the tiles containing that cell are re-rendered, when next requested. */
  invalidate(x: number, y: number) {
    this.version++;
    for (let z = 0; z <= this.maxZoom; z++) {
      const shift = this.level - z;
      this.cache.delete(`${z}/${Math.floor(x / 2 ** shift)}/${Math.floor(y / 2 ** shift)}`);
    }
  }

  get cachedTiles() {
    return this.cache.size;
  }

  render(z: number, tx: number, ty: number): Buffer | null {
    if (![z, tx, ty].every(Number.isInteger) || z < 0 || z > this.maxZoom) return null;
    const n = 2 ** z;
    if (tx < 0 || ty < 0 || tx >= n || ty >= n) return null;
    const key = `${z}/${tx}/${ty}`;
    const hit = this.cache.get(key);
    if (hit) {
      this.cache.delete(key); // move to the most-recently-used end
      this.cache.set(key, hit);
      return hit;
    }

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
    this.cache.set(key, buf);
    if (this.cache.size > this.maxTiles) this.cache.delete(this.cache.keys().next().value!);
    return buf;
  }
}
