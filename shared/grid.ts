/**
 * Colorland's global pixel grid.
 *
 * The planet is divided into a fixed Web-Mercator grid: at grid level G there are
 * 2^G × 2^G cells, exactly like the pixels of a slippy-map tile pyramid at zoom (G - 8).
 * Cell (x, y) is an integer pair that never depends on the viewer's zoom or screen.
 * Cells render as perfect squares on the map; their ground size is
 * 40 075 km / 2^G × cos(latitude) (≈19 m at the equator, ≈13 m at 45° for G = 21).
 */

export const MAX_LAT = 85.05112878;

export interface Cell {
  x: number;
  y: number;
}

export const cellsPerSide = (level: number) => 2 ** level;

export function clampLat(lat: number) {
  return Math.max(-MAX_LAT, Math.min(MAX_LAT, lat));
}

/** Longitude/latitude → integer cell. */
export function lngLatToCell(lng: number, lat: number, level: number): Cell {
  const n = cellsPerSide(level);
  const wrapped = ((((lng + 180) % 360) + 360) % 360) - 180;
  const rad = (clampLat(lat) * Math.PI) / 180;
  const fx = (wrapped + 180) / 360;
  const fy = (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2;
  return {
    x: Math.min(n - 1, Math.max(0, Math.floor(fx * n))),
    y: Math.min(n - 1, Math.max(0, Math.floor(fy * n))),
  };
}

/** Top-left corner of a cell (or any fractional grid coordinate) → [lng, lat]. */
export function gridToLngLat(x: number, y: number, level: number): [number, number] {
  const n = cellsPerSide(level);
  const lng = (x / n) * 360 - 180;
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI;
  return [lng, lat];
}

/** Closed polygon ring for a cell, ready for GeoJSON. */
export function cellRing(x: number, y: number, level: number, w = 1, h = 1): [number, number][] {
  const a = gridToLngLat(x, y, level);
  const b = gridToLngLat(x + w, y, level);
  const c = gridToLngLat(x + w, y + h, level);
  const d = gridToLngLat(x, y + h, level);
  return [a, b, c, d, a];
}

/** Approximate ground edge length of a cell in metres at a latitude. */
export function cellSizeMeters(lat: number, level: number) {
  return (40075016.686 / cellsPerSide(level)) * Math.cos((lat * Math.PI) / 180);
}

/**
 * The cells a straight walk from `a` to `b` passes through, both included, each sharing a side
 * with the one before (no corner-to-corner steps, so a trail has no gaps).
 */
export function lineCells(a: Cell, b: Cell): Cell[] {
  const out: Cell[] = [{ x: a.x, y: a.y }];
  const dx = Math.abs(b.x - a.x), dy = Math.abs(b.y - a.y);
  const sx = Math.sign(b.x - a.x), sy = Math.sign(b.y - a.y);
  let x = a.x, y = a.y, ix = 0, iy = 0;
  while (ix < dx || iy < dy) {
    // Step along whichever axis the line crosses into next (x first only when strictly sooner).
    if ((1 + 2 * ix) * dy < (1 + 2 * iy) * dx) {
      x += sx;
      ix++;
    } else {
      y += sy;
      iy++;
    }
    out.push({ x, y });
  }
  return out;
}

/**
 * The cells a closed trail surrounds: every cell that cannot reach the outside of the trail's
 * bounding box by side-to-side steps without crossing the trail. The trail's own cells are not
 * included. Returns [] when the trail encloses nothing (it went out and came back the same way)
 * and null when its bounding box holds more than `maxBox` cells (too big to work out).
 */
export function loopInterior(loop: Cell[], maxBox = 4_000_000): Cell[] | null {
  if (loop.length < 4) return [];
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const c of loop) {
    if (c.x < x0) x0 = c.x;
    if (c.x > x1) x1 = c.x;
    if (c.y < y0) y0 = c.y;
    if (c.y > y1) y1 = c.y;
  }
  // One spare cell on every side, so the outside is connected all the way round.
  x0--, y0--, x1++, y1++;
  const w = x1 - x0 + 1, h = y1 - y0 + 1;
  if (w * h > maxBox) return null;
  if (w < 5 || h < 5) return [];
  const OPEN = 0, TRAIL = 1, OUTSIDE = 2;
  const grid = new Uint8Array(w * h);
  for (const c of loop) grid[(c.y - y0) * w + (c.x - x0)] = TRAIL;
  // Flood the outside from a corner (always outside: it's in the spare border).
  const stack = new Int32Array(w * h);
  let top = 0;
  grid[0] = OUTSIDE;
  stack[top++] = 0;
  const reach = (j: number) => {
    if (grid[j] === OPEN) {
      grid[j] = OUTSIDE;
      stack[top++] = j;
    }
  };
  while (top > 0) {
    const i = stack[--top];
    const x = i % w;
    if (x > 0) reach(i - 1);
    if (x < w - 1) reach(i + 1);
    if (i >= w) reach(i - w);
    if (i + w < grid.length) reach(i + w);
  }
  const inside: Cell[] = [];
  for (let i = 0; i < grid.length; i++) if (grid[i] === OPEN) inside.push({ x: x0 + (i % w), y: y0 + Math.floor(i / w) });
  return inside;
}

/** Chunks group CHUNK_SIZE × CHUNK_SIZE cells; they are the unit of loading and subscription. */
export const CHUNK_SIZE = 256;

export const chunkOf = (c: Cell) => ({
  cx: Math.floor(c.x / CHUNK_SIZE),
  cy: Math.floor(c.y / CHUNK_SIZE),
});
export const chunkKey = (cx: number, cy: number) => `${cx}:${cy}`;

/** Great-circle distance in metres. */
export function haversine(lat1: number, lng1: number, lat2: number, lng2: number) {
  const R = 6371008.8;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

export const colorToHex = (c: number) => '#' + c.toString(16).padStart(6, '0');
