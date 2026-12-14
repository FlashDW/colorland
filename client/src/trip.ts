import { LATE_FIX_MAX_MS } from '../../shared/protocol';

/**
 * Keeping a trip going through dead zones and reloads.
 *
 * While drawing, every location fix goes to the server, which draws the line from the last one.
 * When the connection drops (no signal on the way), fixes are held here and sent once it is back,
 * each saying how long ago it was taken, so the server joins them up as they were walked. Sending
 * them starts with the last fix the server did get, so the stretch walked while the connection was
 * going down is drawn too (a new connection starts a new trail on the server).
 *
 * Phones also reload pages they have put away. The trip in progress is saved on the device as it
 * goes, so after a reload it can carry on (see loadTrip), with whatever was held back.
 */

/** A location fix taken while drawing: `t` is when (by this device's clock), `trip` which trip it was on. */
export interface Fix {
  lat: number;
  lng: number;
  accuracy: number;
  simulated: boolean;
  t: number;
  trip: number;
}

/** What you have drawn since pressing Start drawing. */
export type Walk = { painted: number; meters: number; loops: number };

/** At most this many fixes are held (hours of walking: a fix comes every few metres at best). */
export const HELD_MAX = 2000;
/** A trip cut off by a reload can be carried on for this long. */
export const RESUME_MAX_MS = LATE_FIX_MAX_MS;

/**
 * Holds a fix the server didn't get, in the order they were taken. One taken before the last fix
 * the server did get is no use (the trail has moved on), and a fix held twice is kept once.
 */
export function holdFix(held: Fix[], f: Fix, sentT: number): Fix[] {
  if (f.t <= sentT || held.some((h) => h.t === f.t)) return held;
  const next = [...held, f].sort((a, b) => a.t - b.t);
  return next.length > HELD_MAX ? next.slice(next.length - HELD_MAX) : next;
}

/**
 * What to send on getting back online, in order: the last fix the server had (so the line goes on
 * from it), then the ones held back. Fixes too old for the server to draw are left out. While not
 * drawing and with nothing held back, nothing.
 */
export function lateFixes(held: Fix[], last: Fix | null, now: number, drawing: boolean): Fix[] {
  const fresh = (f: Fix) => now - f.t < LATE_FIX_MAX_MS;
  const out = held.filter((f) => fresh(f) && (!last || f.t > last.t));
  if (!out.length && !drawing) return [];
  if (last && fresh(last)) out.unshift(last);
  return out;
}

/** The trip in progress, as saved on the device. */
export interface SavedTrip {
  user: string;
  /** When it was last saved (while drawing). */
  at: number;
  trip: number;
  walk: Walk;
  held: Fix[];
  last: Fix | null;
}

const TRIP_KEY = 'colorland.trip';

export function saveTrip(t: SavedTrip) {
  try {
    localStorage.setItem(TRIP_KEY, JSON.stringify(t));
  } catch {
    // (Storage full or blocked: the trip just can't be carried on after a reload.)
  }
}
export function clearTrip() {
  try {
    localStorage.removeItem(TRIP_KEY);
  } catch {
    // ignore
  }
}
/** A trip that was being drawn when the page went away, if it was recent enough to carry on. */
export function loadTrip(now = Date.now()): SavedTrip | null {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(TRIP_KEY);
  } catch {
    return null;
  }
  const t = parseTrip(raw, now);
  if (raw && !t) clearTrip();
  return t;
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isFix = (f: unknown): f is Fix => {
  const x = f as Fix;
  return !!x && isNum(x.lat) && isNum(x.lng) && isNum(x.accuracy) && isNum(x.t) && isNum(x.trip) && typeof x.simulated === 'boolean';
};
/** A saved trip read back (null if there is none, it is broken, or it is too old to carry on). */
export function parseTrip(raw: string | null, now: number): SavedTrip | null {
  if (!raw) return null;
  try {
    const t = JSON.parse(raw) as SavedTrip;
    const w = t?.walk;
    if (typeof t?.user !== 'string' || !isNum(t.at) || !isNum(t.trip) || !w || !isNum(w.painted) || !isNum(w.meters) || !isNum(w.loops)) return null;
    if (!Array.isArray(t.held) || !t.held.every(isFix) || (t.last !== null && !isFix(t.last))) return null;
    if (now - t.at > RESUME_MAX_MS || t.at > now + 60_000) return null;
    return { user: t.user, at: t.at, trip: t.trip, walk: { painted: w.painted, meters: w.meters, loops: w.loops }, held: t.held, last: t.last };
  } catch {
    return null;
  }
}
