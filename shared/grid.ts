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

/** The square of `width` × `width` cells drawn around a cell (for an even width, the extra row and column go right and down). */
export function brushCells(c: Cell, width: number): Cell[] {
  const lo = -Math.floor((width - 1) / 2);
  const out: Cell[] = [];
  for (let dy = lo; dy < lo + width; dy++) for (let dx = lo; dx < lo + width; dx++) out.push({ x: c.x + dx, y: c.y + dy });
  return out;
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
