/**
 * Real-world neighbourhoods for local leaderboards, from OpenStreetMap via the Overpass API.
 *
 * The world is split into lookup areas (grid level 10, roughly 25–40 km across: a whole city in
 * one query, as the public servers take ~40 s to answer even a tiny one). The first time someone
 * asks about a place, or looks at it on the map, every neighbourhood polygon touching that area is
 * downloaded once and cached in the database; after that, lookups are local point-in-polygon tests.
 * An area too big for one query is asked for in quarters (down to level 12).
 * The smallest area containing a point wins: a neighbourhood if the city has them, otherwise the
 * town, borough or township (many suburbs have no neighbourhoods inside them). A city with
 * neighbourhoods is never used itself. Where OpenStreetMap has neither, callers fall back to a
 * fixed radius.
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

/** Lookup areas: one query each, split into quarters (down to the smallest level) when too big. */
export const TILE_LEVEL = 10;
const SMALLEST_TILE_LEVEL = 12;
/** Lookups a map view keeps going at once (about as many as the servers run in parallel). */
const VIEW_LOOKUPS = 4;
/** Lookups started in the background around players, only while fewer than this many are running. */
const WARM_LOOKUPS = 2;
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
/** The query ran out of time or memory: ask for a smaller area instead. */
export class TooBigError extends Error {}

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
const TOO_BIG_RE = /query timed out|out of memory/i;

async function queryOverpass(url: string, { south, west, north, east }: BBox): Promise<Hood[]> {
  const b = `${south},${west},${north},${east}`;
  const query = `[out:json][timeout:60];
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
      'user-agent': 'paper.irl/0.1 (prototype game; neighbourhood leaderboards)',
    },
    body: 'data=' + encodeURIComponent(query),
    // A busy server can take a minute to answer even a modest query.
    signal: AbortSignal.timeout(120_000),
  });
  const text = await res.text();
  if (!res.ok) {
    const why = `HTTP ${res.status}: ${errorPageText(text)}`;
    if (TOO_BIG_RE.test(why)) throw new TooBigError(why);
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
    const why = json.remark.slice(0, 120);
    throw TOO_BIG_RE.test(why) ? new TooBigError(why) : new BusyError(why);
  }
  return parseOverpass(json as Parameters<typeof parseOverpass>[0]);
}

/** One public Overpass server, as the lookups see it. */
interface OverpassServer {
  url: string;
  host: string;
  /** Lookups we run there at once: the main server allows two per visitor, mirrors get one. */
  slots: number;
  active: number;
  /** After a busy answer, not asked again until then (longer after each busy answer in a row). */
  restUntil: number;
  busyInARow: number;
  /** How long it usually takes to answer (ms), learnt from its answers; null until it has answered. */
  typicalMs: number | null;
}

/**
 * Looks neighbourhoods up on OpenStreetMap's public Overpass servers. Several lookups run at once,
 * spread over the servers (each answers in ~10–40 s however small the query, so one at a time
 * left whole map views waiting minutes). Each lookup goes to the free server that usually answers
 * fastest (untried ones get a turn); a busy server rests for a while (5 s, 15 s, 45 s…) while
 * the others carry on, and a lookup gives up once every server has been busy for it repeatedly
 * (`backoffMs.length + 1` times each). A server saying the area is too big ends the lookup at
 * once (the caller asks for quarters). OVERPASS_URL may name one server or a comma-separated list.
 */
export function overpassProvider(
  urls = process.env.OVERPASS_URL?.split(',').map((u) => u.trim()).filter(Boolean) ?? OVERPASS_SERVERS,
  backoffMs = BUSY_BACKOFF_MS,
): HoodProvider {
  const servers: OverpassServer[] = urls.map((url, _, all) => {
    const u = new URL(url);
    // Named by host in the logs, or host and path when several share a host.
    const host = all.filter((o) => new URL(o).host === u.host).length > 1 ? u.host + u.pathname : u.host;
    return { url, host, slots: u.host === 'overpass-api.de' ? 2 : 1, active: 0, restUntil: 0, busyInARow: 0, typicalMs: null };
  });
  // Lookups waiting for a free server: woken whenever one frees up.
  const waiting = new Set<() => void>();
  const wake = () => [...waiting].forEach((w) => w());
  // Quickest first; a server not heard from yet counts as fairly quick, so it gets tried.
  const expected = (s: OverpassServer) => s.typicalMs ?? 20_000 + servers.indexOf(s);

  return async (bbox) => {
    const where = `${((bbox.north + bbox.south) / 2).toFixed(2)}, ${((bbox.east + bbox.west) / 2).toFixed(2)}`;
    const begun = Date.now();
    const errors = new Map<string, string>();
    const busyFor = new Map<OverpassServer, number>();
    const ruledOut = new Set<OverpassServer>();
    for (;;) {
      const usable = servers.filter((s) => !ruledOut.has(s));
      if (!usable.length) break;
      const now = Date.now();
      const free = usable.filter((s) => s.active < s.slots && s.restUntil <= now).sort((a, b) => expected(a) - expected(b));
      if (!free.length) {
        // Wait for a server to free up or finish resting.
        const restEnds = usable.filter((s) => s.restUntil > now).map((s) => s.restUntil - now);
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            waiting.delete(done);
            resolve();
          };
          const timer = setTimeout(done, restEnds.length ? Math.min(...restEnds) : 60_000);
          waiting.add(done);
        });
        continue;
      }
      const s = free[0];
      s.active++;
      const started = Date.now();
      try {
        const hoods = await queryOverpass(s.url, bbox);
        const ms = Date.now() - started;
        s.typicalMs = s.typicalMs === null ? ms : Math.round(s.typicalMs * 0.6 + ms * 0.4);
        s.busyInARow = 0;
        const all = Date.now() - begun;
        console.log(
          `[neighbourhoods] ${hoods.length} areas around ${where} from ${s.host} (${(ms / 1000).toFixed(1)} s${all - ms > 1000 ? `; ${Math.round(all / 1000)} s in all` : ''})`,
        );
        return hoods;
      } catch (e) {
        const err = e as Error;
        errors.set(s.host, err.message);
        if (e instanceof TooBigError) throw new TooBigError(`${s.host}: ${err.message}`);
        if (e instanceof BusyError || err.name === 'TimeoutError') {
          s.busyInARow++;
          const rest = backoffMs[Math.min(s.busyInARow, backoffMs.length) - 1] ?? 0;
          s.restUntil = Date.now() + rest;
          const times = (busyFor.get(s) ?? 0) + 1;
          busyFor.set(s, times);
          if (times > backoffMs.length) ruledOut.add(s);
          console.log(`[neighbourhoods] ${s.host} is busy (around ${where}); asking it again in ${Math.round(rest / 1000)} s at the earliest`);
        } else {
          ruledOut.add(s); // a real error: another server may still answer
        }
      } finally {
        s.active--;
        wake();
      }
    }
    throw new Error([...errors].map(([host, why]) => `${host}: ${why}`).join('; '));
  };
}

// ---------- cache + lookup ----------

const fromStored = (h: StoredHood): Hood => ({ ...h, rings: JSON.parse(h.rings) });

/** Distance in metres from a point to the nearest edge of some rings (flat-earth, fine for ~1 km). */
function distanceToRings(lng: number, lat: number, rings: Ring[]): number {
  const kx = 111320 * Math.cos((lat * Math.PI) / 180);
  const ky = 110540;
  let best = Infinity;
  for (const ring of rings) {
    for (let i = 1; i < ring.length; i++) {
      const ax = (ring[i - 1][0] - lng) * kx, ay = (ring[i - 1][1] - lat) * ky;
      const bx = (ring[i][0] - lng) * kx, by = (ring[i][1] - lat) * ky;
      const dx = bx - ax, dy = by - ay;
      const t = dx || dy ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy))) : 0;
      best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
    }
  }
  return best;
}

type TileState = 'ready' | 'loading' | 'waiting' | 'failed';

export class Neighbourhoods {
  private inFlight = new Map<string, Promise<void>>();
  /** Whether a neighbourhood is left off the map (reset whenever new ones are saved). */
  private hidden = new Map<string, boolean>();
  /** Parsed outlines, so map views do not re-read every polygon (reset whenever new ones are saved). */
  private parsed = new Map<string, Hood>();
  private failedAt = new Map<string, { at: number; wait: number }>();
  /** Lookup areas a server could not answer in one query: asked for in quarters instead. */
  private tooBig = new Set<string>();

  constructor(
    private store: Store,
    private provider: HoodProvider | null,
    /** How long a leaderboard request waits for a first download before using the radius. */
    private waitMs = 12_000,
  ) {}

  private key = (level: number, x: number, y: number) => `v${QUERY_VERSION}:${level}:${x}:${y}`;

  private fresh(key: string) {
    const fetched = this.store.coverage(key);
    return !!fetched && Date.now() - fetched < REFRESH_AFTER_MS;
  }

  private waitingAfterFailure(key: string) {
    const f = this.failedAt.get(key);
    return !!f && Date.now() - f.at < f.wait;
  }

  private parse = (h: StoredHood): Hood => {
    let out = this.parsed.get(h.id);
    if (!out) {
      out = fromStored(h);
      if (this.parsed.size >= 4000) this.parsed.clear();
      this.parsed.set(h.id, out);
    }
    return out;
  };

  /** Whether the lookup area around this point, or the part of it holding the point, is downloaded. */
  private readyAt(lng: number, lat: number) {
    for (let level = TILE_LEVEL; level <= SMALLEST_TILE_LEVEL; level++) {
      const c = lngLatToCell(lng, lat, level);
      if (this.fresh(this.key(level, c.x, c.y))) return true;
    }
    return false;
  }

  /** Downloads one lookup area (once at a time, and not while waiting after a failure). */
  private fetchTile(level: number, x: number, y: number): Promise<void> {
    const key = this.key(level, x, y);
    const running = this.inFlight.get(key);
    if (running) return running;
    if (!this.provider || this.waitingAfterFailure(key)) return Promise.resolve();
    const failed = this.failedAt.get(key);
    const [west, north] = gridToLngLat(x, y, level);
    const [east, south] = gridToLngLat(x + 1, y + 1, level);
    const job = this.provider({ south, west, north, east })
      .then((hoods) => {
        this.store.saveHoods(key, hoods);
        this.hidden.clear();
        this.parsed.clear();
        this.failedAt.delete(key);
      })
      .catch((e) => {
        if (e instanceof TooBigError && level < SMALLEST_TILE_LEVEL) {
          this.tooBig.add(key);
          console.log(`[neighbourhoods] too much around ${((north + south) / 2).toFixed(2)}, ${((east + west) / 2).toFixed(2)} for one query; asking for quarters`);
          return;
        }
        const wait = failed ? Math.min(MAX_RETRY_AFTER_MS, failed.wait * 2) : RETRY_AFTER_FAILURE_MS;
        this.failedAt.set(key, { at: Date.now(), wait });
        console.warn(
          `[neighbourhoods] lookup failed (${(e as Error).message}); using radius fallback, trying again in ${Math.round(wait / 60_000)} min`,
        );
      })
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, job);
    return job;
  }

  /** The quarters of a lookup area that `want` accepts (e.g. those in view, or holding a point). */
  private quarters(level: number, x: number, y: number, want: (level: number, x: number, y: number) => boolean) {
    return [[0, 0], [1, 0], [0, 1], [1, 1]]
      .map(([dx, dy]) => [level + 1, 2 * x + dx, 2 * y + dy] as const)
      .filter(([l, qx, qy]) => want(l, qx, qy));
  }

  /** Makes sure a lookup area is downloaded: in one query, or as quarters if that proved too big. */
  private async ensureTile(level: number, x: number, y: number, want: (level: number, x: number, y: number) => boolean): Promise<void> {
    const key = this.key(level, x, y);
    if (this.fresh(key)) return;
    if (!this.tooBig.has(key)) {
      await this.fetchTile(level, x, y);
      if (!this.tooBig.has(key)) return;
    }
    await Promise.all(this.quarters(level, x, y, want).map(([l, qx, qy]) => this.ensureTile(l, qx, qy, want)));
  }

  /** Where a lookup area stands, combining its quarters if it had to be split. */
  private tileState(level: number, x: number, y: number, want: (level: number, x: number, y: number) => boolean): TileState {
    const key = this.key(level, x, y);
    if (this.fresh(key)) return 'ready';
    if (this.tooBig.has(key)) {
      const states = this.quarters(level, x, y, want).map(([l, qx, qy]) => this.tileState(l, qx, qy, want));
      for (const s of ['loading', 'waiting', 'failed'] as const) if (states.includes(s)) return s;
      return 'ready';
    }
    if (this.inFlight.has(key)) return 'loading';
    return this.waitingAfterFailure(key) ? 'failed' : 'waiting';
  }

  /** Makes sure the area around this point has been downloaded. */
  private async ensure(lng: number, lat: number) {
    if (!this.provider || this.readyAt(lng, lat)) return;
    const holds = (level: number, x: number, y: number) => {
      const c = lngLatToCell(lng, lat, level);
      return c.x === x && c.y === y;
    };
    const c = lngLatToCell(lng, lat, TILE_LEVEL);
    await this.ensureTile(TILE_LEVEL, c.x, c.y, holds);
  }

  /** Whether this point's area has been looked up: for explaining a radius fallback. */
  status(lng: number, lat: number): 'ready' | 'pending' | 'failed' | 'off' {
    if (!this.provider) return 'off';
    if (this.readyAt(lng, lat)) return 'ready';
    const c = lngLatToCell(lng, lat, TILE_LEVEL);
    const state = this.tileState(TILE_LEVEL, c.x, c.y, (level, x, y) => {
      const p = lngLatToCell(lng, lat, level);
      return p.x === x && p.y === y;
    });
    return state === 'failed' ? 'failed' : 'pending';
  }

  /**
   * The neighbourhood a point is in, or null. Waits at most `waitMs` for a first download of the
   * area; after that the lookup carries on in the background. A city with neighbourhoods is never
   * the answer: in a gap between its neighbourhoods (a river, an unmapped corner), the nearest
   * one within a kilometre is.
   */
  async at(lng: number, lat: number, waitMs = this.waitMs): Promise<Hood | null> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.ensure(lng, lat),
      new Promise((r) => (timer = setTimeout(r, waitMs))),
    ]).finally(() => clearTimeout(timer));
    this.warmAround(lng, lat);
    const here = this.store
      .hoodsAt(lng, lat)
      .map(this.parse)
      .filter((h) => pointInRings(lng, lat, h.rings))
      .sort((a, b) => a.area - b.area);
    const shown = here.find((h) => !this.isHidden(h));
    if (shown || !here.length) return shown ?? null;
    return this.nearest(lng, lat, 1000) ?? here.find((h) => tierOf(h.kind) === 'hood') ?? null;
  }

  /**
   * Looks up the lookup areas around a player in the background, while the servers are not busy
   * with views, so their surroundings are usually ready before anyone opens the map there.
   */
  warmAround(lng: number, lat: number) {
    if (!this.provider || this.inFlight.size >= WARM_LOOKUPS) return;
    const dLng = 360 / 2 ** TILE_LEVEL;
    const dLat = dLng * Math.cos((lat * Math.PI) / 180);
    this.prefetch(lng - dLng, lat - dLat, lng + dLng, lat + dLat, WARM_LOOKUPS);
  }

  /**
   * Looks up these lookup areas (TILE_LEVEL tiles) ahead of time: one at a time, only while nothing
   * else is being looked up (players' own views and surroundings come first), with a pause between
   * them to go easy on the free servers. Areas already looked up are skipped, and any that fail
   * are left for the next round. Returns how many lookups were made.
   */
  async prepare(tiles: { x: number; y: number }[], opts: { pauseMs?: number; stopped?: () => boolean } = {}): Promise<number> {
    if (!this.provider) return 0;
    const stopped = opts.stopped ?? (() => false);
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms).unref());
    const all = () => true;
    let made = 0;
    for (const t of tiles) {
      // An area too big for one query is looked up in quarters: a few lookups for one tile.
      for (let i = 0; i < 25 && !stopped(); i++) {
        const next = this.missing(TILE_LEVEL, t.x, t.y, all).find(([l, x, y]) => !this.waitingAfterFailure(this.key(l, x, y)));
        if (!next) break;
        while (this.inFlight.size > 0 && !stopped()) await pause(1000);
        if (stopped()) break;
        await this.fetchTile(...next);
        made++;
        await pause(opts.pauseMs ?? 2000);
      }
      if (stopped()) break;
    }
    return made;
  }

  /** The closest area shown on the map within `maxMetres` of a point. */
  private nearest(lng: number, lat: number, maxMetres: number): Hood | null {
    const dLat = maxMetres / 110540;
    const dLng = maxMetres / (111320 * Math.cos((lat * Math.PI) / 180));
    let best: Hood | null = null;
    let bestD = maxMetres;
    for (const h of this.store.hoodsIn(lng - dLng, lat - dLat, lng + dLng, lat + dLat).map(this.parse)) {
      if (this.isHidden(h)) continue;
      const d = distanceToRings(lng, lat, h.rings);
      if (d <= bestD) (best = h), (bestD = d);
    }
    return best;
  }

  byId(id: string): Hood | null {
    const h = this.store.hoodById(id);
    return h ? fromStored(h) : null;
  }

  /** The parts of a lookup area still to download: itself, or the wanted quarters of one too big. */
  private missing(level: number, x: number, y: number, want: (level: number, x: number, y: number) => boolean): [number, number, number][] {
    if (this.fresh(this.key(level, x, y))) return [];
    if (!this.tooBig.has(this.key(level, x, y))) return [[level, x, y]];
    return this.quarters(level, x, y, want).flatMap(([l, qx, qy]) => this.missing(l, qx, qy, want));
  }

  /**
   * Starts looking up the lookup areas a map view touches, nearest the middle first, keeping at
   * most `maxActive` lookups going (the rest start on later calls, as the client asks again, so a
   * view the player has moved on from does not hold up the one they are looking at).
   * `pending`: some are still to come; `failed`: some could not be looked up just now.
   */
  prefetch(west: number, south: number, east: number, north: number, maxActive = VIEW_LOOKUPS): { pending: boolean; failed: boolean } {
    if (!this.provider) return { pending: false, failed: false };
    const a = lngLatToCell(west, north, TILE_LEVEL);
    const b = lngLatToCell(east, south, TILE_LEVEL);
    if ((b.x - a.x + 1) * (b.y - a.y + 1) > 40) return { pending: false, failed: false };
    const inView = (level: number, x: number, y: number) => {
      const [w, n] = gridToLngLat(x, y, level);
      const [e, s] = gridToLngLat(x + 1, y + 1, level);
      return w < east && e > west && s < north && n > south;
    };
    const mid = [(west + east) / 2, (south + north) / 2];
    const away = ([level, x, y]: [number, number, number]) => {
      const [lng, lat] = gridToLngLat(x + 0.5, y + 0.5, level);
      return Math.hypot(lng - mid[0], lat - mid[1]);
    };
    const todo: [number, number, number][] = [];
    for (let x = a.x; x <= b.x; x++) for (let y = a.y; y <= b.y; y++) todo.push(...this.missing(TILE_LEVEL, x, y, inView));
    todo.sort((p, q) => away(p) - away(q));
    let pending = false;
    let failed = false;
    for (const [level, x, y] of todo) {
      const key = this.key(level, x, y);
      if (this.waitingAfterFailure(key)) {
        failed = true;
        continue;
      }
      pending = true;
      if (!this.inFlight.has(key) && this.inFlight.size < maxActive) void this.fetchTile(level, x, y);
    }
    return { pending, failed };
  }

  /**
   * Whether an area is left off the map, its neighbourhoods shown instead: a town or city with
   * neighbourhoods of its own (at least three, or covering 30% of it), or any area almost
   * entirely split into smaller ones. A district with only a few small ones inside stays.
   */
  private isHidden(h: Hood): boolean {
    let known = this.hidden.get(h.id);
    if (known === undefined) {
      const inside = this.store
        .hoodsIn(h.west, h.south, h.east, h.north)
        .map(this.parse)
        .filter((o) => o.id !== h.id && o.area < h.area * 0.9 && pointInRings(...innerPoint(o), h.rings));
      const share = (list: Hood[]) => list.reduce((sum, o) => sum + o.area, 0) / h.area;
      const hoods = inside.filter((o) => tierOf(o.kind) === 'hood');
      known = (tierOf(h.kind) === 'town' && (hoods.length >= 3 || share(hoods) >= 0.3)) || share(inside) >= 0.85;
      this.hidden.set(h.id, known);
    }
    return known;
  }

  /**
   * The neighbourhoods to draw in a map view: the smallest areas, as the local leaderboard uses
   * (a town only where it has no neighbourhoods of its own). A click picks the smallest one there.
   */
  inView(west: number, south: number, east: number, north: number, limit = 500): Hood[] {
    return this.store
      .hoodsIn(west, south, east, north)
      .map(this.parse)
      .filter((h) => !this.isHidden(h))
      .sort((a, b) => a.area - b.area)
      .slice(0, limit);
  }
}
