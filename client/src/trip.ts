import { LATE_FIX_MAX_MS, type DrawnStep } from '../../shared/protocol';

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
 *
 * The iPhone app also records the walk while it is in the background (the phone locked), where the
 * page stops, and sends it to the server itself as it goes: what it couldn't send is held here too
 * once the page is back, and what it drew counts toward the trip (backgroundTrip.ts).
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

/**
 * A walk with what these steps drew added: pixels, metres, and loops that took something. (Big ones,
 * filled in the background, count once they are done: see 'loopFilled'.)
 */
export function addSteps(w: Walk, steps: DrawnStep[]): Walk {
  let { painted, meters, loops } = w;
  for (const d of steps) {
    const { loops: l = 0, filled: f = 0, filling: g = 0, bigLoops = g ? 1 : 0 } = d;
    painted += d.painted;
    meters += d.meters;
    if (f) loops += Math.max(0, l - bigLoops);
  }
  return { painted, meters, loops };
}

/**
 * At most this many fixes are held, the newest (hours of walking: the app's recording keeps one every
 * 8 metres or so, see backgroundTrip.ts).
 */
export const HELD_MAX = 20_000;
/**
 * A trip cut off (the page reloaded, or the app closed) can be carried on for this long after it was
 * last drawing. (What it held back is sent for longer: up to LATE_FIX_MAX_MS after it was walked.)
 */
export const RESUME_MAX_MS = 30 * 60_000;

/**
 * Holds a fix the server didn't get, in the order they were taken. One taken before the last fix
 * the server did get is no use (the trail has moved on), and a fix held twice is kept once.
 */
export function holdFix(held: Fix[], f: Fix, sentT: number): Fix[] {
  return holdFixes(held, [f], sentT);
}

/** Holds fixes the server didn't get (as holdFix, for many at once). */
export function holdFixes(held: Fix[], fixes: Fix[], sentT: number): Fix[] {
  const add = fixes.filter((f) => f.t > sentT);
  if (!add.length) return held;
  // (Usually they come in order, after the ones held already.)
  const inOrder = add.every((f, i) => f.t > (i ? add[i - 1].t : (held[held.length - 1]?.t ?? -Infinity)));
  const next = inOrder
    ? held.concat(add)
    : held
        .concat(add)
        .sort((a, b) => a.t - b.t)
        .filter((f, i, all) => !i || f.t !== all[i - 1].t);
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
  /** The trail since the last loop closed (see extendTrail). */
  trail: number[][];
}

/** The trail highlight keeps at most this many pixels (the newest). */
export const TRAIL_MAX = 6000;

/**
 * The trail you are drawing, since the last loop closed: stretches of pixels (x, y, x, y…), a new
 * one after a gap. A move that closes a loop starts it afresh from where you are.
 */
export function extendTrail(trail: number[][], step: { path?: number[]; restart?: boolean; loops?: number }): number[][] {
  const path = step.path ?? [];
  if (!path.length) return trail;
  if (step.loops) return [path.slice(-2)];
  // A fresh start (after a gap) is a new stretch, unless it starts where the last one ended.
  const last = trail[trail.length - 1];
  const joins = !!last && last[last.length - 2] === path[0] && last[last.length - 1] === path[1];
  const next = (step.restart && !joins) || !trail.length ? [...trail, []] : trail.slice();
  const cur = (next[next.length - 1] = next[next.length - 1].slice());
  for (let i = 0; i < path.length; i += 2) {
    const n = cur.length;
    if (n && cur[n - 2] === path[i] && cur[n - 1] === path[i + 1]) continue; // (each move starts where the last ended)
    cur.push(path[i], path[i + 1]);
  }
  // Too long: the oldest go.
  let total = next.reduce((n, s) => n + s.length / 2, 0);
  while (total > TRAIL_MAX && next.length) {
    const drop = Math.min(next[0].length / 2, total - TRAIL_MAX);
    if (drop === next[0].length / 2) next.shift();
    else next[0] = next[0].slice(drop * 2);
    total -= drop;
  }
  return next;
}

// ---- what the iPhone app recorded in the background (see backgroundTrip.ts) ----

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Why the app stopped recording by itself. */
export type StopReason = 'still' | 'time' | 'full' | 'denied';

/** What the app recorded since the page last took it. */
export interface Recorded {
  /** The trip it is (or was) recording, by the page's id for it (0: none). */
  trip: number;
  /** Still recording: the app wasn't closed meanwhile, and recording didn't stop by itself. */
  recording: boolean;
  /**
   * Why recording stopped by itself: the player hadn't moved for an hour, 10 hours in the background,
   * too many fixes waiting, or location was turned off for the app.
   */
  stopped?: StopReason;
  /** The fixes it hasn't sent the server, in the order they were taken (as fixes held for that trip). */
  fixes: Fix[];
  /** What the fixes it did send drew, in order. */
  drawn: DrawnStep[];
  /** The last fix of the trip the server has (sent by the app, or by the page before it went away). */
  sent: Fix | null;
}

const REASONS: StopReason[] = ['still', 'time', 'full', 'denied'];

/** A fix from the app ({ lat, lng, accuracy, t }), if it is a whole one. */
function appFix(raw: unknown, trip: number): Fix | null {
  const { lat, lng, accuracy, t } = (raw ?? {}) as Record<string, unknown>;
  if (!isNum(lat) || !isNum(lng) || !isNum(accuracy) || !isNum(t)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180 || accuracy < 0 || t <= 0) return null;
  return { lat, lng, accuracy, simulated: false, t, trip };
}

/** A step the server drew (as the app kept it), if it is a whole one: only what the page uses of it. */
function drawnStep(raw: unknown): DrawnStep | null {
  const d = (raw ?? {}) as Record<string, unknown>;
  if (!isNum(d.painted) || !isNum(d.meters)) return null;
  const step: DrawnStep = { painted: d.painted, meters: d.meters };
  for (const k of ['loops', 'filled', 'filling', 'bigLoops'] as const) {
    const v = d[k];
    if (isNum(v)) step[k] = v;
  }
  if (Array.isArray(d.path) && d.path.length % 2 === 0 && d.path.every(isNum)) step.path = d.path;
  if (d.restart === true) step.restart = true;
  return step;
}

/** The app's answer, checked: fixes and steps with anything missing or out of range are left out. */
export function parseRecorded(raw: unknown): Recorded {
  const r = (raw ?? {}) as Record<string, unknown>;
  const trip = isNum(r.trip) && r.trip > 0 ? r.trip : 0;
  const fixes: Fix[] = [];
  for (const f of Array.isArray(r.fixes) ? r.fixes : []) {
    const fix = appFix(f, trip);
    if (fix) fixes.push(fix);
  }
  fixes.sort((a, b) => a.t - b.t);
  const drawn: DrawnStep[] = [];
  for (const d of Array.isArray(r.drawn) ? r.drawn : []) {
    const step = drawnStep(d);
    if (step) drawn.push(step);
  }
  const stopped = REASONS.find((s) => s === r.stopped);
  return { trip, recording: r.recording === true, ...(stopped && { stopped }), fixes, drawn, sent: appFix(r.sent, trip) };
}

/**
 * Taking what the app recorded: the fixes held (and the last one the server had) once it says what
 * the server has had since (they were sent from the app), with the fixes it couldn't send.
 */
export function afterRecorded(held: Fix[], last: Fix | null, r: Recorded): { held: Fix[]; last: Fix | null } {
  if (r.sent && r.sent.t > (last?.t ?? 0)) {
    last = r.sent;
    held = held.filter((f) => f.t > r.sent!.t);
  }
  return { held: holdFixes(held, r.fixes, last?.t ?? 0), last };
}

/** What to tell the player when recording stopped by itself. */
export function stoppedText(reason: StopReason): string {
  switch (reason) {
    case 'still':
      return 'Drawing stopped: you hadn’t moved for an hour while Colorland was in the background.';
    case 'time':
      return 'Drawing stopped after 10 hours in the background.';
    case 'denied':
      return 'Drawing stopped: Colorland can no longer use your location.';
    default:
      return 'Drawing stopped while Colorland was in the background.';
  }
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
/**
 * A trip that was being drawn when the page went away, if what it held back can still be sent (see
 * RESUME_MAX_MS for carrying on with it).
 */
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

const isFix = (f: unknown): f is Fix => {
  const x = f as Fix;
  return !!x && isNum(x.lat) && isNum(x.lng) && isNum(x.accuracy) && isNum(x.t) && isNum(x.trip) && typeof x.simulated === 'boolean';
};
/** A saved trip read back (null if there is none, it is broken, or it is too old to send what it held). */
export function parseTrip(raw: string | null, now: number): SavedTrip | null {
  if (!raw) return null;
  try {
    const t = JSON.parse(raw) as SavedTrip;
    const w = t?.walk;
    if (typeof t?.user !== 'string' || !isNum(t.at) || !isNum(t.trip) || !w || !isNum(w.painted) || !isNum(w.meters) || !isNum(w.loops)) return null;
    if (!Array.isArray(t.held) || !t.held.every(isFix) || (t.last !== null && !isFix(t.last))) return null;
    if (now - t.at > LATE_FIX_MAX_MS || t.at > now + 60_000) return null;
    // (Trips saved before the trail highlight have none.)
    const trail = Array.isArray(t.trail) && t.trail.every((s) => Array.isArray(s) && s.length % 2 === 0 && s.every(isNum)) ? t.trail : [];
    return { user: t.user, at: t.at, trip: t.trip, walk: { painted: w.painted, meters: w.meters, loops: w.loops }, held: t.held, last: t.last, trail };
  } catch {
    return null;
  }
}
