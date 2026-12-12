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
const RETRY_AFTER_FAILURE_MS = 45_000;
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
    signal: AbortSignal.timeout(40_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = (await res.json()) as { remark?: unknown };
  // A query that ran out of time or memory still answers 200, with partial data and a remark.
  if (typeof json.remark === 'string' && /error|timed out|out of memory/i.test(json.remark)) {
    throw new Error(json.remark.slice(0, 120));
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
): HoodProvider {
  let preferred = 0;
  let queue: Promise<unknown> = Promise.resolve();
  return (bbox) => {
    const run = async () => {
      const errors: string[] = [];
      for (let i = 0; i < urls.length; i++) {
        const k = (preferred + i) % urls.length;
        try {
          const started = Date.now();
          const hoods = await queryOverpass(urls[k], bbox);
          preferred = k;
          const where = `${((bbox.north + bbox.south) / 2).toFixed(2)}, ${((bbox.east + bbox.west) / 2).toFixed(2)}`;
          console.log(`[neighbourhoods] ${hoods.length} areas around ${where} from ${new URL(urls[k]).host} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
          return hoods;
        } catch (e) {
          errors.push(`${new URL(urls[k]).host}: ${(e as Error).message}`);
        }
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
  private failedAt = new Map<string, number>();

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
    if (Date.now() - (this.failedAt.get(t.key) ?? 0) < RETRY_AFTER_FAILURE_MS) return;
    let job = this.inFlight.get(t.key);
    if (!job) {
      const [west, north] = gridToLngLat(t.x, t.y, TILE_LEVEL);
      const [east, south] = gridToLngLat(t.x + 1, t.y + 1, TILE_LEVEL);
      job = this.provider({ south, west, north, east })
        .then((hoods) => {
          this.store.saveHoods(t.key, hoods);
          this.failedAt.delete(t.key);
        })
        .catch((e) => {
          this.failedAt.set(t.key, Date.now());
          console.warn(`[neighbourhoods] lookup failed (${(e as Error).message}); using radius fallback`);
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

  /** Neighbourhoods whose bounding box overlaps the given box (for drawing borders). */
  near(west: number, south: number, east: number, north: number, limit = 150): Hood[] {
    return this.store
      .hoodsIn(west, south, east, north)
      .map(fromStored)
      .sort((a, b) => a.area - b.area)
      .slice(0, limit);
  }
}
