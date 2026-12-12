/**
 * Which city and country each part of the map is in, for city and country leaderboards.
 *
 * The map is split into tiles of about 1 km (grid level 15). The first time a tile matters (a
 * player stands in it, or it holds pixels), its centre is looked up once with OpenStreetMap's
 * Nominatim reverse geocoder and the answer is cached in the database. Every pixel records the
 * city and country of its tile, so those leaderboards are plain database counts.
 */
import { gridToLngLat } from '../shared/grid.js';
import type { PlaceIds, Store } from './db.js';

export interface PlaceInfo {
  city: { key: string; name: string } | null;
  country: { key: string; name: string } | null;
}
export type PlaceProvider = (lng: number, lat: number) => Promise<PlaceInfo>;

/** Grid level of a lookup tile (64 × 64 pixels at grid level 21, about 1 km). */
export const PLACE_TILE_LEVEL = 15;
const RETRY_AFTER_FAILURE_MS = 60_000;

// ---------- OpenStreetMap (Nominatim) ----------

interface NominatimReply {
  error?: string;
  address?: Record<string, string>;
}

/** The address fields that name a city, most specific first (towns and villages count as cities). */
const CITY_FIELDS = ['city', 'town', 'village', 'municipality', 'hamlet', 'county', 'state_district'];

/** Reads a Nominatim reverse-geocoding reply (format=jsonv2, addressdetails=1). */
export function parseNominatim(json: NominatimReply): PlaceInfo {
  const a = json.address;
  if (json.error || !a) return { city: null, country: null };
  const cc = a.country_code?.toLowerCase();
  const country = cc ? { key: `country:${cc}`, name: a.country || cc.toUpperCase() } : null;
  const cityName = CITY_FIELDS.map((f) => a[f]).find((v) => typeof v === 'string' && v.trim());
  const region = (a.state || a.region || a.province || '').toLowerCase();
  const city = cityName ? { key: `city:${cc ?? ''}:${region}:${cityName.toLowerCase()}`, name: cityName } : null;
  return { city, country };
}

/**
 * Looks places up with Nominatim. Its public server allows at most one request per second, so
 * requests wait their turn. NOMINATIM_URL can point at another server.
 */
export function nominatimProvider(
  url = process.env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org/reverse',
  minGapMs = 1100,
): PlaceProvider {
  let queue: Promise<unknown> = Promise.resolve();
  let last = 0;
  return (lng, lat) => {
    const run = async () => {
      const wait = last + minGapMs - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      last = Date.now();
      const q = `format=jsonv2&lat=${lat.toFixed(6)}&lon=${lng.toFixed(6)}&zoom=10&addressdetails=1&accept-language=en`;
      const res = await fetch(`${url}?${q}`, {
        headers: { 'user-agent': 'Colorland/0.1 (multiplayer pixel map game; city leaderboards)' },
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const place = parseNominatim((await res.json()) as NominatimReply);
      console.log(
        `[places] ${lat.toFixed(3)}, ${lng.toFixed(3)} is in ${place.city?.name ?? 'no city'}, ${place.country?.name ?? 'no country'}`,
      );
      return place;
    };
    const job = queue.then(run, run);
    queue = job.catch(() => {});
    return job;
  };
}

// ---------- cache + lookup ----------

export interface Place {
  city: { id: number; name: string } | null;
  country: { id: number; name: string } | null;
}

export class Places {
  private inFlight = new Map<string, Promise<void>>();
  private failedAt = new Map<string, number>();
  private shift: number;

  constructor(
    private store: Store,
    private provider: PlaceProvider | null,
    private level: number,
    /** How long a leaderboard request waits for a first lookup. */
    private waitMs = 8000,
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

  /** The city and country ids of the cell's tile, if it has been looked up (for stamping a paint). */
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
