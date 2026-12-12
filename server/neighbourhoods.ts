/**
 * Real-world neighbourhoods for local leaderboards, from OpenStreetMap via the Overpass API.
 *
 * The world is split into lookup tiles (grid level 12, roughly 7–10 km across). The first time
 * someone asks about a place, every neighbourhood polygon touching that tile is downloaded once
 * and cached in the database; after that, lookups are local point-in-polygon tests.
 * The smallest area containing a point wins: a neighbourhood if the city has them, otherwise the
 * town, borough or township (many suburbs have no neighbourhoods inside them). Where OpenStreetMap
 * has neither, callers fall back to a fixed radius.
 */
import { gridToLngLat, lngLatToCell } from '../shared/grid.js';
import type { Store, StoredHood } from './db.js';

export type Ring = [number, number][]; // [lng, lat]

export interface Hood {
  id: string;
  name: string;
  kind: string;
  area: number; // m², approximate
  west: number;
  south: number;
  east: number;
  north: number;
  rings: Ring[];
}

export type BBox = { south: number; west: number; north: number; east: number };
export type HoodProvider = (bbox: BBox) => Promise<Hood[]>;

const TILE_LEVEL = 12;
/** Bumped when the query changes, so areas looked up with an older query are fetched again. */
const QUERY_VERSION = 2;
/** After a failed lookup, a tile waits this long before it is tried again, doubling each time (to 30 min). */
const RETRY_AFTER_FAILURE_MS = 60_000;
const MAX_RETRY_AFTER_MS = 30 * 60_000;
/** When every server is busy, wait this long before trying them all again (the servers ask for backoff). */
const BUSY_BACKOFF_MS = [5_000, 15_000, 45_000];
const REFRESH_AFTER_MS = 30 * 24 * 3600_000;

// ---------- geometry ----------

/** Even-odd point-in-polygon over all rings, so inner rings (holes) are handled. */
export function pointInRings(lng: number, lat: number, rings: Ring[]): boolean {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

function ringArea(ring: Ring): number {
  if (ring.length < 3) return 0;
  const lat0 = (ring[0][1] * Math.PI) / 180;
  const kx = 111320 * Math.cos(lat0);
  const ky = 110540;
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    a += ring[j][0] * kx * (ring[i][1] * ky) - ring[i][0] * kx * (ring[j][1] * ky);
  }
  return Math.abs(a / 2);
}

const samePt = (a: [number, number], b: [number, number]) => a[0] === b[0] && a[1] === b[1];

/** Joins the way segments of a multipolygon relation into closed rings. */
export function assembleRings(segments: Ring[]): Ring[] {
  const pool = segments.filter((s) => s.length >= 2).map((s) => s.slice());
  const rings: Ring[] = [];
  while (pool.length) {
    let ring = pool.shift()!;
    let grew = true;
    while (!samePt(ring[0], ring[ring.length - 1]) && grew) {
      grew = false;
      const end = ring[ring.length - 1];
      for (let i = 0; i < pool.length; i++) {
        const s = pool[i];
        if (samePt(s[0], end)) ring = ring.concat(s.slice(1));
        else if (samePt(s[s.length - 1], end)) ring = ring.concat(s.slice(0, -1).reverse());
        else continue;
        pool.splice(i, 1);
        grew = true;
        break;
      }
    }
    if (ring.length >= 4) {
      if (!samePt(ring[0], ring[ring.length - 1])) ring.push(ring[0]);
      rings.push(ring);
    }
  }
  return rings;
}

export function makeHood(id: string, name: string, kind: string, rings: Ring[], outerRings = rings): Hood | null {
  if (!rings.length) return null;
  let west = 180, south = 90, east = -180, north = -90;
  for (const r of rings)
    for (const [x, y] of r) {
      if (x < west) west = x;
      if (x > east) east = x;
      if (y < south) south = y;
      if (y > north) north = y;
    }
  const area = outerRings.reduce((a, r) => a + ringArea(r), 0);
  return { id, name, kind, area, west, south, east, north, rings };
}

/** Douglas–Peucker simplification of a closed ring (tolerance in degrees); keeps at least a triangle. */
export function simplifyRing(ring: Ring, tol: number): Ring {
  if (ring.length <= 5) return ring;
  const keep = new Uint8Array(ring.length);
  keep[0] = keep[ring.length - 1] = 1;
  const stack: [number, number][] = [[0, ring.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    const [ax, ay] = ring[a];
    const [bx, by] = ring[b];
    const dx = bx - ax, dy = by - ay;
    const len = Math.hypot(dx, dy);
    let worst = -1, at = -1;
    for (let i = a + 1; i < b; i++) {
      // Distance to the segment a–b, or to point a when they coincide (the ends of a closed ring).
      const d = len ? Math.abs(dy * ring[i][0] - dx * ring[i][1] + bx * ay - by * ax) / len : Math.hypot(ring[i][0] - ax, ring[i][1] - ay);
      if (d > worst) (worst = d), (at = i);
    }
    if (worst > tol) {
      keep[at] = 1;
      stack.push([a, at], [at, b]);
    }
  }
  const out = ring.filter((_, i) => keep[i]);
  return out.length >= 4 ? out : ring;
}

/**
 * A neighbourhood's rings as a GeoJSON MultiPolygon for drawing: each ring inside an odd number
 * of others is a hole in the smallest ring around it. Simplified to about 5 m, coordinates to ~1 m.
 */
export function hoodOutline(rings: Ring[], tol = 5e-5): GeoJSON.MultiPolygon {
  const r5 = (v: number) => Math.round(v * 1e5) / 1e5;
  const info = rings.map((r) => ({ r, area: ringArea(r), depth: 0 }));
  const inside = (a: { r: Ring }, b: { r: Ring }) => pointInRings(a.r[0][0], a.r[0][1], [b.r]);
  for (const a of info) for (const b of info) if (a !== b && b.area > a.area && inside(a, b)) a.depth++;
  const outers = info.filter((x) => x.depth % 2 === 0).sort((a, b) => a.area - b.area);
  const polys = outers.map((o) => [o.r]);
  for (const hole of info.filter((x) => x.depth % 2 === 1)) {
    const k = outers.findIndex((o) => o.area > hole.area && inside(hole, o));
    if (k >= 0) polys[k].push(hole.r);
  }
  return {
    type: 'MultiPolygon',
    coordinates: polys.map((p) => p.map((r) => simplifyRing(r, tol).map(([x, y]) => [r5(x), r5(y)]))),
  };
}

/** A point inside a neighbourhood (its box centre if that is inside, else a corner of its outline). */
function innerPoint(h: Hood): [number, number] {
  const c: [number, number] = [(h.west + h.east) / 2, (h.south + h.north) / 2];
  return pointInRings(c[0], c[1], h.rings) ? c : h.rings[0][0];
}

// ---------- OpenStreetMap (Overpass) ----------

interface OsmGeomPoint { lat: number; lon: number }
interface OsmElement {
  type: 'way' | 'relation';
  id: number;
  tags?: Record<string, string>;
  geometry?: OsmGeomPoint[];
  members?: { type: string; role: string; geometry?: OsmGeomPoint[] }[];
}

const toRing = (g: OsmGeomPoint[] = []): Ring => g.map((p) => [p.lon, p.lat]);

function kindOf(tags: Record<string, string>): string {
  if (tags.place) return tags.place;
  if (tags.admin_level === '10') return 'neighbourhood';
  if (tags.admin_level === '9') return 'district';
  if (tags.admin_level === '8') return 'town';
  return 'neighbourhood';
}

/** Towns/boroughs/townships are the fallback tier; everything else counts as a neighbourhood. */
export const tierOf = (kind: string) => (kind === 'town' ? 'town' : 'hood');

export function parseOverpass(json: { elements?: OsmElement[] }): Hood[] {
  const out: Hood[] = [];
  for (const el of json.elements ?? []) {
    const tags = el.tags ?? {};
    const name = tags['name:en'] || tags.name;
    if (!name) continue;
    let hood: Hood | null = null;
    if (el.type === 'way') {
      const ring = toRing(el.geometry);
      if (ring.length >= 4 && samePt(ring[0], ring[ring.length - 1])) hood = makeHood(`w${el.id}`, name, kindOf(tags), [ring]);
    } else {
      const outer = assembleRings((el.members ?? []).filter((m) => m.type === 'way' && m.role !== 'inner').map((m) => toRing(m.geometry)));
      const inner = assembleRings((el.members ?? []).filter((m) => m.type === 'way' && m.role === 'inner').map((m) => toRing(m.geometry)));
      hood = makeHood(`r${el.id}`, name, kindOf(tags), [...outer, ...inner], outer);
    }
    // Ignore implausibly large areas (bad tagging, or whole big cities): a local leaderboard should
    // stay local. 250 km² is bigger than any real neighbourhood; most towns are well under 400 km².
    const maxArea = hood && tierOf(hood.kind) === 'town' ? 400e6 : 250e6;
    if (hood && hood.area > 0 && hood.area < maxArea) out.push(hood);
  }
  return out;
}

/** Public Overpass servers, tried in order when one is busy or down. */
export const OVERPASS_SERVERS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];

/** A server that is busy (or rate-limiting us): worth trying again a little later. */
class BusyError extends Error {}

/** The readable part of an error page (Overpass sends HTML/XML, or plain text, when it cannot answer). */
export function errorPageText(text: string): string {
  const plain = text
    .replace(/<\?xml[^>]*>|<!DOCTYPE[^>]*>|<(script|style|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z]+;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const error = /\bError\s*:\s*(.+)/i.exec(plain)?.[1] ?? plain.replace(/^#\s*/, '');
  return error.slice(0, 160) || '(empty reply)';
}
const BUSY_RE = /rate.?limit|too many|capacity|busy|timeout|timed out|try again/i;

async function queryOverpass(url: string, { south, west, north, east }: BBox): Promise<Hood[]> {
  const b = `${south},${west},${north},${east}`;
  const query = `[out:json][timeout:30];
(
  relation["boundary"="administrative"]["admin_level"~"^(9|10)$"](${b});
  relation["place"~"^(neighbourhood|suburb|quarter|borough)$"](${b});
  way["place"~"^(neighbourhood|suburb|quarter|borough)$"](${b});
  relation["boundary"~"^(neighbourhood|neighborhood|place)$"](${b});
  relation["boundary"="administrative"]["admin_level"="8"](${b});
);
out geom;`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': 'Colorland/0.1 (prototype game; neighbourhood leaderboards)',
    },
    body: 'data=' + encodeURIComponent(query),
    // A busy server can take a minute to answer even a modest query.
    signal: AbortSignal.timeout(120_000),
  });
  const text = await res.text();
  if (!res.ok) {
    const why = `HTTP ${res.status}: ${errorPageText(text)}`;
    throw [429, 502, 503, 504].includes(res.status) ? new BusyError(why) : new Error(why);
  }
  let json: { remark?: unknown };
  try {
    json = JSON.parse(text);
  } catch {
    // Some servers answer "200" with an error page instead of data.
    const why = `not data: ${errorPageText(text)}`;
    throw BUSY_RE.test(why) ? new BusyError(why) : new Error(why);
  }
  // A query that ran out of time or memory still answers 200, with partial data and a remark.
  if (typeof json.remark === 'string' && /error|timed out|out of memory/i.test(json.remark)) {
    throw new BusyError(json.remark.slice(0, 120));
  }
  return parseOverpass(json as Parameters<typeof parseOverpass>[0]);
}

/**
 * Looks neighbourhoods up on OpenStreetMap's Overpass API, one query at a time (the public
 * servers allow only a couple per visitor), moving on to the next server when one is busy.
 * OVERPASS_URL may name one server or a comma-separated list.
 */
export function overpassProvider(
  urls = process.env.OVERPASS_URL?.split(',').map((u) => u.trim()).filter(Boolean) ?? OVERPASS_SERVERS,
  backoffMs = BUSY_BACKOFF_MS,
): HoodProvider {
  let preferred = 0;
  let queue: Promise<unknown> = Promise.resolve();
  return (bbox) => {
    const where = `${((bbox.north + bbox.south) / 2).toFixed(2)}, ${((bbox.east + bbox.west) / 2).toFixed(2)}`;
    const run = async () => {
      let errors: string[] = [];
      for (let round = 0; ; round++) {
        let busy = false;
        errors = [];
        for (let i = 0; i < urls.length; i++) {
          const k = (preferred + i) % urls.length;
          try {
            const started = Date.now();
            const hoods = await queryOverpass(urls[k], bbox);
            preferred = k;
            console.log(`[neighbourhoods] ${hoods.length} areas around ${where} from ${new URL(urls[k]).host} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
            return hoods;
          } catch (e) {
            busy ||= e instanceof BusyError || (e as Error).name === 'TimeoutError';
            errors.push(`${new URL(urls[k]).host}: ${(e as Error).message}`);
          }
        }
        // Every server failed. If any was only busy, wait (longer each time) and try them all again.
        if (!busy || round >= backoffMs.length) break;
        console.log(`[neighbourhoods] servers busy around ${where}; trying again in ${backoffMs[round] / 1000} s`);
        await new Promise((r) => setTimeout(r, backoffMs[round]));
      }
      throw new Error(errors.join('; '));
    };
    const job = queue.then(run, run);
    queue = job.catch(() => {});
    return job;
  };
}

// ---------- cache + lookup ----------

const fromStored = (h: StoredHood): Hood => ({ ...h, rings: JSON.parse(h.rings) });

export class Neighbourhoods {
  private inFlight = new Map<string, Promise<void>>();
  /** Whether a neighbourhood is covered by smaller ones (reset whenever new ones are saved). */
  private covered = new Map<string, boolean>();
  private failedAt = new Map<string, { at: number; wait: number }>();

  constructor(
    private store: Store,
    private provider: HoodProvider | null,
    /** How long a leaderboard request waits for a first download before using the radius. */
    private waitMs = 12_000,
  ) {}

  private tileOf(lng: number, lat: number) {
    const c = lngLatToCell(lng, lat, TILE_LEVEL);
    return { key: `v${QUERY_VERSION}:${TILE_LEVEL}:${c.x}:${c.y}`, ...c };
  }

  /** Whether this point's area has been looked up: for explaining a radius fallback. */
  status(lng: number, lat: number): 'ready' | 'pending' | 'failed' | 'off' {
    if (!this.provider) return 'off';
    const t = this.tileOf(lng, lat);
    if (this.inFlight.has(t.key)) return 'pending';
    if (this.store.coverage(t.key)) return 'ready';
    return this.failedAt.has(t.key) ? 'failed' : 'pending';
  }

  /** Makes sure the lookup tile containing this point has been downloaded (once). */
  private async ensure(lng: number, lat: number) {
    if (!this.provider) return;
    const t = this.tileOf(lng, lat);
    const fetched = this.store.coverage(t.key);
    if (fetched && Date.now() - fetched < REFRESH_AFTER_MS) return;
    const failed = this.failedAt.get(t.key);
    if (failed && Date.now() - failed.at < failed.wait) return;
    let job = this.inFlight.get(t.key);
    if (!job) {
      const [west, north] = gridToLngLat(t.x, t.y, TILE_LEVEL);
      const [east, south] = gridToLngLat(t.x + 1, t.y + 1, TILE_LEVEL);
      job = this.provider({ south, west, north, east })
        .then((hoods) => {
          this.store.saveHoods(t.key, hoods);
          this.covered.clear();
          this.failedAt.delete(t.key);
        })
        .catch((e) => {
          const wait = failed ? Math.min(MAX_RETRY_AFTER_MS, failed.wait * 2) : RETRY_AFTER_FAILURE_MS;
          this.failedAt.set(t.key, { at: Date.now(), wait });
          console.warn(
            `[neighbourhoods] lookup failed (${(e as Error).message}); using radius fallback, trying again in ${Math.round(wait / 60_000)} min`,
          );
        })
        .finally(() => this.inFlight.delete(t.key));
      this.inFlight.set(t.key, job);
    }
    await job;
  }

  /**
   * The smallest known neighbourhood containing the point, or null. Waits at most `waitMs` for a
   * first download of the area; after that the lookup carries on in the background.
   */
  async at(lng: number, lat: number, waitMs = this.waitMs): Promise<Hood | null> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.ensure(lng, lat),
      new Promise((r) => (timer = setTimeout(r, waitMs))),
    ]).finally(() => clearTimeout(timer));
    const matches = this.store
      .hoodsAt(lng, lat)
      .map(fromStored)
      .filter((h) => pointInRings(lng, lat, h.rings))
      .sort((a, b) => a.area - b.area);
    return matches[0] ?? null;
  }

  byId(id: string): Hood | null {
    const h = this.store.hoodById(id);
    return h ? fromStored(h) : null;
  }

  /**
   * Starts looking up every lookup tile a map view touches, if it touches at most `maxTiles`.
   * True while any of them is still being looked up.
   */
  prefetch(west: number, south: number, east: number, north: number, maxTiles = 4): boolean {
    if (!this.provider) return false;
    const a = lngLatToCell(west, north, TILE_LEVEL);
    const b = lngLatToCell(east, south, TILE_LEVEL);
    if ((b.x - a.x + 1) * (b.y - a.y + 1) > maxTiles) return false;
    let pending = false;
    for (let x = a.x; x <= b.x; x++) {
      for (let y = a.y; y <= b.y; y++) {
        const [lng, lat] = gridToLngLat(x + 0.5, y + 0.5, TILE_LEVEL);
        void this.ensure(lng, lat);
        if (this.inFlight.has(this.tileOf(lng, lat).key)) pending = true;
      }
    }
    return pending;
  }

  /**
   * True if smaller neighbourhoods cover (nearly) all of this one, like a city made of
   * neighbourhoods: then those are shown instead. One with only a few small ones inside stays.
   */
  private isCovered(h: Hood): boolean {
    let known = this.covered.get(h.id);
    if (known === undefined) {
      const inside = this.store
        .hoodsIn(h.west, h.south, h.east, h.north)
        .map(fromStored)
        .filter((o) => o.id !== h.id && o.area < h.area * 0.9 && pointInRings(...innerPoint(o), h.rings));
      known = inside.reduce((sum, o) => sum + o.area, 0) >= h.area * 0.85;
      this.covered.set(h.id, known);
    }
    return known;
  }

  /**
   * The neighbourhoods to draw in a map view: the smallest areas, as the local leaderboard uses
   * (a town only where it has no neighbourhoods of its own). A click picks the smallest one there.
   */
  inView(west: number, south: number, east: number, north: number, limit = 300): Hood[] {
    return this.store
      .hoodsIn(west, south, east, north)
      .map(fromStored)
      .filter((h) => !this.isCovered(h))
      .sort((a, b) => a.area - b.area)
      .slice(0, limit);
  }

  /** Neighbourhoods whose bounding box overlaps the given box (for drawing borders). */
  near(west: number, south: number, east: number, north: number, limit = 150): Hood[] {
    return this.store
      .hoodsIn(west, south, east, north)
      .map(fromStored)
      .sort((a, b) => a.area - b.area)
      .slice(0, limit);
  }
}
