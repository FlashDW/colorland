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

/** A run of cells along one row: y, and x from x0 to x1 (both included). */
export type Span = [y: number, x0: number, x1: number];

/**
 * What a closed trail surrounds, as runs of cells along rows. `loop` is the trail in the order it
 * was walked; the last cell joins back to the first, and cells that don't touch are joined by
 * straight lines. A cell is inside when the trail winds round it: going out and back the same way
 * surrounds nothing. The trail's own cells may be in the runs too. The work and memory grow with
 * the length of the trail and the number of rows, not with the area inside: any size of loop works.
 */
export function loopSpans(loop: Cell[]): Span[] {
  // Every step up or down the grid, by the row it leaves downwards: where it is and which way it goes.
  const rows = new Map<number, number[]>();
  const step = (a: Cell, b: Cell) => {
    if (a.y === b.y) return;
    const y = Math.min(a.y, b.y);
    let list = rows.get(y);
    if (!list) rows.set(y, (list = []));
    list.push(a.x, b.y > a.y ? 1 : -1);
  };
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i], b = loop[(i + 1) % loop.length];
    if (Math.abs(a.x - b.x) + Math.abs(a.y - b.y) <= 1) step(a, b);
    else {
      const line = lineCells(a, b);
      for (let k = 1; k < line.length; k++) step(line[k - 1], line[k]);
    }
  }
  // Along each row, how many times the trail winds round a cell is the sum of the directions of
  // the steps to its right: count from the right-hand end.
  const spans: Span[] = [];
  for (const y of [...rows.keys()].sort((a, b) => a - b)) {
    const list = rows.get(y)!;
    const steps: [x: number, dir: number][] = [];
    for (let k = 0; k < list.length; k += 2) steps.push([list[k], list[k + 1]]);
    steps.sort((p, q) => p[0] - q[0]);
    let winding = 0;
    for (let k = steps.length - 1; k >= 1; k--) {
      winding += steps[k][1];
      const x0 = steps[k - 1][0], x1 = steps[k][0] - 1;
      if (winding !== 0 && x0 <= x1) spans.push([y, x0, x1]);
    }
  }
  return spans;
}

/** The cells a closed trail surrounds (see loopSpans), without the trail's own cells. */
export function loopInterior(loop: Cell[]): Cell[] {
  const trail = new Set(loop.map((c) => `${c.x}:${c.y}`));
  const inside: Cell[] = [];
  for (const [y, x0, x1] of loopSpans(loop)) {
    for (let x = x0; x <= x1; x++) if (!trail.has(`${x}:${y}`)) inside.push({ x, y });
  }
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
