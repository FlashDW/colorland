/**
 * Builds shared/countries.json (country borders for the Country leaderboard map) from Natural
 * Earth's 1:50m countries (public domain, https://www.naturalearthdata.com/):
 *
 *   node scripts/build-countries.mjs path/to/ne_50m_admin_0_countries.geojson
 *
 * Keeps each country's ISO 3166-1 alpha-2 code (the code OpenStreetMap uses) and English name,
 * simplified to about 2 km (the source itself is accurate to about 1 km).
 */
import { readFileSync, writeFileSync } from 'node:fs';

const TOLERANCE = 0.02; // degrees
const DIGITS = 2;
/** Places Natural Earth lists apart but OpenStreetMap counts as part of a country. */
const PART_OF = { Somaliland: 'so', 'N. Cyprus': 'cy' };

/** Douglas–Peucker simplification of one ring, keeping its first and last points. */
function simplify(ring, tol) {
  if (ring.length <= 4) return ring;
  const keep = new Uint8Array(ring.length);
  keep[0] = keep[ring.length - 1] = 1;
  const stack = [[0, ring.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = ring[a];
    const [bx, by] = ring[b];
    const dx = bx - ax, dy = by - ay;
    const len = Math.hypot(dx, dy);
    let worst = -1, at = -1;
    for (let i = a + 1; i < b; i++) {
      // Distance to the segment a–b, or to point a when a and b coincide (a closed ring).
      const d = len
        ? Math.abs(dy * ring[i][0] - dx * ring[i][1] + bx * ay - by * ax) / len
        : Math.hypot(ring[i][0] - ax, ring[i][1] - ay);
      if (d > worst) (worst = d), (at = i);
    }
    if (worst > tol) {
      keep[at] = 1;
      stack.push([a, at], [at, b]);
    }
  }
  return ring.filter((_, i) => keep[i]);
}

const round = (v) => Math.round(v * 10 ** DIGITS) / 10 ** DIGITS;
const src = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const features = [];
for (const f of src.features) {
  const p = f.properties;
  const id = (PART_OF[p.NAME] ?? (p.ISO_A2_EH !== '-99' ? p.ISO_A2_EH : null))?.toLowerCase();
  if (!id) continue;
  const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
  const out = [];
  for (const poly of polys) {
    const rings = poly.map((r) => simplify(r, TOLERANCE).map(([x, y]) => [round(x), round(y)])).filter((r) => r.length >= 4);
    if (rings.length && rings[0].length >= 4) out.push(rings);
  }
  if (!out.length) continue;
  const name = PART_OF[p.NAME] ? null : p.NAME_EN || p.NAME;
  features.push({ type: 'Feature', properties: { id, name }, geometry: { type: 'MultiPolygon', coordinates: out } });
}
// Parts take the name of the country they belong to.
const names = new Map(features.filter((f) => f.properties.name).map((f) => [f.properties.id, f.properties.name]));
for (const f of features) f.properties.name ??= names.get(f.properties.id) ?? f.properties.id.toUpperCase();
features.sort((a, b) => a.properties.id.localeCompare(b.properties.id));
writeFileSync(new URL('../shared/countries.json', import.meta.url), JSON.stringify({ type: 'FeatureCollection', features }));
console.log(`${features.length} countries written to shared/countries.json`);
