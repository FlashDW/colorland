/**
 * Overview raster tiles for zoomed-out views. A tile at zoom z covers 2^(level - z) cells
 * per side; at z = level - 8 each tile pixel is exactly one cell, so the map can overzoom
 * that level with nearest-neighbour sampling and stay crisp.
 */
import { PNG } from 'pngjs';
import type { Store } from './db.js';
import { TEAM_COLORS, teamOfCode } from '../shared/protocol.js';
import { BLOCK, BLOCK_SHIFT, blockXY, eachRun } from './blocks.js';

export class TileRenderer {
  /** Rendered tiles, least recently used first. A tile is dropped when a pixel inside it changes. */
  private cache = new Map<string, Buffer>();
  /** Bumped on every change, so clients know to refetch what they show. */
  version = 0;

  constructor(private store: Store, private level: number, private maxTiles = 4000) {}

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
    const shift = this.level - z - 8; // a tile pixel is 2^shift cells across
    const x0 = tx * span;
    const y0 = ty * span;
    // Each tile pixel shows the team of the newest pixel drawn in it.
    const team = new Uint8Array(256 * 256);
    const newest = new Int32Array(256 * 256).fill(-1);
    const put = (px: number, py: number, code: number, minute: number) => {
      const i = py * 256 + px;
      if (minute >= newest[i]) {
        newest[i] = minute;
        team[i] = code;
      }
    };
    if (shift >= BLOCK_SHIFT) {
      // A tile pixel covers whole blocks: their summaries say which team drew there last.
      for (const b of this.store.blocks(x0, y0, x0 + span - 1, y0 + span - 1, false)) {
        const { bx, by } = blockXY(b.id);
        put((bx * BLOCK - x0) >> shift, (by * BLOCK - y0) >> shift, b.last_team, b.last_at);
      }
    } else {
      for (const b of this.store.blocks(x0, y0, x0 + span - 1, y0 + span - 1, true)) {
        const { bx, by } = blockXY(b.id);
        const ox = bx * BLOCK - x0;
        const oy = by * BLOCK - y0;
        eachRun(b.data!, (start, length, code, _owner, minute) => {
          if (!code) return;
          // Row by row through the run, a tile pixel at a time.
          for (let k = start; k < start + length; ) {
            const col = k & (BLOCK - 1);
            const n = Math.min(start + length - k, BLOCK - col);
            const py = (oy + (k >> BLOCK_SHIFT)) >> shift;
            for (let px = (ox + col) >> shift; px <= (ox + col + n - 1) >> shift; px++) put(px, py, code, minute);
            k += n;
          }
        });
      }
    }
    const png = new PNG({ width: 256, height: 256 });
    for (let i = 0; i < team.length; i++) {
      const name = teamOfCode(team[i]);
      if (!name) continue;
      const color = TEAM_COLORS[name];
      png.data[i * 4] = (color >> 16) & 255;
      png.data[i * 4 + 1] = (color >> 8) & 255;
      png.data[i * 4 + 2] = color & 255;
      png.data[i * 4 + 3] = 255;
    }
    const buf = PNG.sync.write(png);
    this.cache.set(key, buf);
    if (this.cache.size > this.maxTiles) this.cache.delete(this.cache.keys().next().value!);
    return buf;
  }
}
