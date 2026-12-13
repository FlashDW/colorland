/**
 * Which city and country each part of the map is in, for city and country leaderboards.
 *
 * The map is split into tiles of about 1 km (grid level 15). The first time a tile matters (a
 * player stands in it, or it holds pixels), its centre is looked up once with OpenStreetMap's
 * Nominatim reverse geocoder and the answer is cached in the database. Every pixel records the
 * city and country of its tile, so those leaderboards are plain database counts.
 */
import { gridToLngLat, lngLatToCell } from '../shared/grid.js';
import type { PlaceIds, Store } from './db.js';

export interface PlaceInfo {
  /** `osm`: the city's own OpenStreetMap object (e.g. "R188553"), when the reply named it. */
  city: { key: string; name: string; osm?: string } | null;
  country: { key: string; name: string } | null;
}
export type PlaceProvider = (lng: number, lat: number) => Promise<PlaceInfo>;
export type Outline = GeoJSON.Polygon | GeoJSON.MultiPolygon;
/** The outline of an OpenStreetMap object, or null if it has none (e.g. a village mapped as a point). */
export type ShapeProvider = (osm: string) => Promise<Outline | null>;

/** Grid level of a lookup tile (64 × 64 pixels at grid level 21, about 1 km). */
export const PLACE_TILE_LEVEL = 15;
const RETRY_AFTER_FAILURE_MS = 60_000;

// ---------- OpenStreetMap (Nominatim) ----------

interface NominatimReply {
  error?: string;
  address?: Record<string, string>;
  osm_type?: string;
  osm_id?: number;
  addresstype?: string;
  name?: string;
}

/** The address fields that name a city, most specific first (towns and villages count as cities). */
const CITY_FIELDS = ['city', 'town', 'village', 'municipality', 'hamlet', 'county', 'state_district'];

/** Reads a Nominatim reverse-geocoding reply (format=jsonv2, addressdetails=1). */
export function parseNominatim(json: NominatimReply): PlaceInfo {
  const a = json.address;
  if (json.error || !a) return { city: null, country: null };
  const cc = a.country_code?.toLowerCase();
  const country = cc ? { key: `country:${cc}`, name: a.country || cc.toUpperCase() } : null;
  const field = CITY_FIELDS.find((f) => typeof a[f] === 'string' && a[f].trim());
  const cityName = field ? a[field] : undefined;
  const region = (a.state || a.region || a.province || '').toLowerCase();
  const city: PlaceInfo['city'] = cityName ? { key: `city:${cc ?? ''}:${region}:${cityName.toLowerCase()}`, name: cityName } : null;
  // At this zoom the reply is usually the city itself; then its outline can be fetched.
  const type = { relation: 'R', way: 'W' }[json.osm_type ?? ''];
  if (city && type && json.osm_id && json.addresstype === field && json.name === cityName) city.osm = `${type}${json.osm_id}`;
  return { city, country };
}

/** Keeps outlines small: coordinates to ~1 m, and only polygons. */
function cleanOutline(g: { type?: string; coordinates?: unknown } | undefined): Outline | null {
  if (!g || (g.type !== 'Polygon' && g.type !== 'MultiPolygon')) return null;
  const r = (v: number) => Math.round(v * 1e5) / 1e5;
  const ring = (pts: number[][]) => pts.map(([x, y]) => [r(x), r(y)]);
  return g.type === 'Polygon'
    ? { type: 'Polygon', coordinates: (g.coordinates as number[][][]).map(ring) }
    : { type: 'MultiPolygon', coordinates: (g.coordinates as number[][][][]).map((p) => p.map(ring)) };
}

/** [west, south, east, north] of an outline. */
export function outlineBBox(g: Outline): [number, number, number, number] {
  let w = 180, s = 90, e = -180, n = -90;
  const polys = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
  for (const poly of polys) {
    for (const [x, y] of poly[0] ?? []) {
      if (x < w) w = x;
      if (x > e) e = x;
      if (y < s) s = y;
      if (y > n) n = y;
    }
  }
  return [w, s, e, n];
}

/**
 * Looks places (and city outlines) up with Nominatim. Its public server allows at most one request
 * per second, so requests wait their turn. NOMINATIM_URL can point at another server.
 */
export function nominatim(base = process.env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org', minGapMs = 1100) {
  const root = base.replace(/\/(reverse|lookup)\/?$/, '').replace(/\/$/, '');
  let queue: Promise<unknown> = Promise.resolve();
  let last = 0;
  const get = <T>(path: string): Promise<T> => {
    const run = async () => {
      const wait = last + minGapMs - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      last = Date.now();
      const res = await fetch(`${root}${path}`, {
        headers: { 'user-agent': 'Colorland/0.1 (multiplayer pixel map game; city leaderboards)' },
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as T;
    };
    const job = queue.then(run, run);
    queue = job.catch(() => {});
    return job;
  };
  const place: PlaceProvider = async (lng, lat) => {
    const q = `format=jsonv2&lat=${lat.toFixed(6)}&lon=${lng.toFixed(6)}&zoom=10&addressdetails=1&accept-language=en`;
    const p = parseNominatim(await get<NominatimReply>(`/reverse?${q}`));
    console.log(`[places] ${lat.toFixed(3)}, ${lng.toFixed(3)} is in ${p.city?.name ?? 'no city'}, ${p.country?.name ?? 'no country'}`);
    return p;
  };
  const shape: ShapeProvider = async (osm) => {
    // Simplified to about 50 m: plenty for a border line, and small to send.
    const q = `osm_ids=${encodeURIComponent(osm)}&format=json&polygon_geojson=1&polygon_threshold=0.0005`;
    const [hit] = await get<{ geojson?: { type?: string; coordinates?: unknown } }[]>(`/lookup?${q}`);
    const outline = cleanOutline(hit?.geojson);
    console.log(`[places] outline of ${osm}: ${outline ? `${JSON.stringify(outline).length >> 10} KB` : 'none'}`);
    return outline;
  };
  return { place, shape };
}

/** Looks places up with Nominatim (see `nominatim`). */
export const nominatimProvider = (url?: string, minGapMs?: number): PlaceProvider => nominatim(url, minGapMs).place;

// ---------- cache + lookup ----------

export interface Place {
  city: { id: number; name: string } | null;
  country: { id: number; name: string } | null;
}

export class Places {
  private inFlight = new Map<string, Promise<void>>();
  private failedAt = new Map<string, number>();
  private shapesInFlight = new Map<number, Promise<void>>();
  private shift: number;

  constructor(
    private store: Store,
    private provider: PlaceProvider | null,
    private level: number,
    /** How long a leaderboard request waits for a first lookup. */
    private waitMs = 8000,
    /** Where city outlines come from (null: cities have no borders on the map). */
    private shapes: ShapeProvider | null = null,
  ) {
    this.shift = Math.max(0, level - PLACE_TILE_LEVEL);
  }

  private tileOf(x: number, y: number) {
    const tx = x >> this.shift;
    const ty = y >> this.shift;
    const size = 2 ** this.shift;
    return {
      key: `${PLACE_TILE_LEVEL}:${tx}:${ty}`,
      tx,
      ty,
      cells: { x0: tx * size, y0: ty * size, x1: tx * size + size - 1, y1: ty * size + size - 1 },
    };
  }

  /** The city and country ids of the cell's tile, if it has been looked up (for stamping a drawn pixel). */
  cached(x: number, y: number): PlaceIds | null {
    if (!this.provider) return null;
    const row = this.store.placeTile(this.tileOf(x, y).key);
    return row ? { city: row.city, country: row.country } : null;
  }

  status(x: number, y: number): 'ready' | 'pending' | 'failed' | 'off' {
    if (!this.provider) return 'off';
    const t = this.tileOf(x, y);
    if (this.inFlight.has(t.key)) return 'pending';
    if (this.store.placeTile(t.key)) return 'ready';
    return this.failedAt.has(t.key) ? 'failed' : 'pending';
  }

  /** Looks the cell's tile up (once), then records it on the tile's pixels. */
  ensure(x: number, y: number): Promise<void> {
    if (!this.provider) return Promise.resolve();
    const t = this.tileOf(x, y);
    if (this.store.placeTile(t.key)) return Promise.resolve();
    if (Date.now() - (this.failedAt.get(t.key) ?? 0) < RETRY_AFTER_FAILURE_MS) return Promise.resolve();
    let job = this.inFlight.get(t.key);
    if (!job) {
      const [lng, lat] = gridToLngLat((t.tx + 0.5) * 2 ** this.shift, (t.ty + 0.5) * 2 ** this.shift, this.level);
      job = this.provider(lng, lat)
        .then((p) => {
          const ids: PlaceIds = {
            city: p.city ? this.store.areaId('city', p.city.key, p.city.name) : 0,
            country: p.country ? this.store.areaId('country', p.country.key, p.country.name) : 0,
          };
          this.store.savePlaceTile(t.key, ids, t.cells);
          this.failedAt.delete(t.key);
          // A city seen for the first time: fetch its outline too (once).
          if (ids.city && p.city?.osm && !this.store.shape(ids.city)) void this.fetchShape(ids.city, p.city.osm);
        })
        .catch((e) => {
          this.failedAt.set(t.key, Date.now());
          console.warn(`[places] lookup failed (${(e as Error).message}); city and country boards wait for it`);
        })
        .finally(() => this.inFlight.delete(t.key));
      this.inFlight.set(t.key, job);
    }
    return job;
  }

  /** The city and country of a cell, waiting at most `waitMs` for a first lookup. */
  async at(x: number, y: number, waitMs = this.waitMs): Promise<Place | null> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.ensure(x, y), new Promise((r) => (timer = setTimeout(r, waitMs)))]).finally(() =>
      clearTimeout(timer),
    );
    const ids = this.cached(x, y);
    if (!ids) return null;
    const named = (id: number) => (id ? { id, name: this.store.areaName(id) ?? '?' } : null);
    return { city: named(ids.city), country: named(ids.country) };
  }

  /** Fetches and stores a city's outline (once at a time per city). */
  fetchShape(id: number, osm: string): Promise<void> {
    if (!this.shapes) return Promise.resolve();
    let job = this.shapesInFlight.get(id);
    if (!job) {
      job = this.shapes(osm)
        .then((g) => this.store.saveShape(id, osm, g && { geometry: JSON.stringify(g), bbox: outlineBBox(g) }))
        .catch((e) => console.warn(`[places] outline of ${osm} failed (${(e as Error).message}); trying again later`))
        .finally(() => this.shapesInFlight.delete(id));
      this.shapesInFlight.set(id, job);
    }
    return job;
  }

  /**
   * Fetches outlines for cities that have none yet (found before outlines existed): their tile is
   * looked up again to learn which OpenStreetMap object the city is, then its outline.
   */
  async backfillShapes(limit = 3) {
    if (!this.provider || !this.shapes) return;
    for (const { id, tile } of this.store.citiesWithoutShape(limit)) {
      if (this.shapesInFlight.has(id)) continue;
      const [, tx, ty] = tile.split(':').map(Number);
      const size = 2 ** this.shift;
      const [lng, lat] = gridToLngLat((tx + 0.5) * size, (ty + 0.5) * size, this.level);
      try {
        const p = await this.provider(lng, lat);
        const sameCity = p.city && this.store.areaByKey(p.city.key)?.id === id;
        if (sameCity && p.city?.osm) await this.fetchShape(id, p.city.osm);
        else this.store.saveShape(id, null, null); // no outline to be had: do not ask again
      } catch (e) {
        console.warn(`[places] outline lookup failed (${(e as Error).message}); trying again later`);
        return;
      }
    }
  }

  /**
   * Looks up a few points spread over a map view, so cities around the ones players have visited
   * get their borders too. Skipped while plenty of lookups are already waiting.
   */
  sampleView(west: number, south: number, east: number, north: number, grid = 3) {
    if (!this.provider || this.inFlight.size > 12) return;
    for (let i = 0; i < grid; i++) {
      for (let j = 0; j < grid; j++) {
        const c = lngLatToCell(west + ((i + 0.5) / grid) * (east - west), north - ((j + 0.5) / grid) * (north - south), this.level);
        void this.ensure(c.x, c.y);
      }
    }
  }

  /** Lookups waiting or running. */
  get pending() {
    return this.inFlight.size + this.shapesInFlight.size;
  }

  /**
   * Fills in the city and country of pixels painted before their tile was looked up (or before
   * this feature existed): tiles already known are filled in at once, others are queued.
   */
  backfill(limit = 40) {
    if (!this.provider) return;
    for (const { tx, ty } of this.store.unplacedTiles(this.shift, limit)) {
      const x = tx * 2 ** this.shift;
      const y = ty * 2 ** this.shift;
      const known = this.cached(x, y);
      if (known) this.store.stampPlaces(known, this.tileOf(x, y).cells);
      else void this.ensure(x, y);
    }
  }
}
