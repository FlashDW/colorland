import { registerPlugin } from '@capacitor/core';
import { TRIP_UPLOAD_PATH } from '../../shared/protocol';
import { isApp, SERVER } from './native';
import { parseRecorded, type Fix, type Recorded } from './trip';

/**
 * Drawing with the phone locked, in the iPhone app.
 *
 * A phone stops running the page while it is in the background (the screen locked, or another app
 * open), so the page can't send where you go. The app itself can: while drawing, it records the walk
 * there (ios/App/App/BackgroundTripPlugin.swift) and sends it to the server as it goes, every 10
 * seconds or so (TRIP_UPLOAD_PATH), which draws it at once, on the trip's trail: other players see
 * it as it happens. What it couldn't send (no signal) it hands over when the page is back, which
 * sends it like fixes held back while offline (trip.ts), and with it what the uploads drew, for the
 * page to count. So the whole route is drawn, loops included. The website can't do this: there,
 * drawing pauses in the background.
 */
export const canDrawInBackground = isApp;

/** A fix as the app takes it: where, how precise (metres) and when (ms since 1970). */
type AppFix = { lat: number; lng: number; accuracy: number; t: number };

interface BackgroundTripPlugin {
  start(o: { trip: number; url: string; token: string }): Promise<{ background?: boolean }>;
  stop(): Promise<void>;
  take(): Promise<unknown>;
  handOver(o: { trip: number; fixes: AppFix[]; last: AppFix | null }): Promise<void>;
}
const plugin = canDrawInBackground ? registerPlugin<BackgroundTripPlugin>('BackgroundTrip') : null;

/** Where the app sends the walk (the game's server). */
const uploadUrl = () => new URL(TRIP_UPLOAD_PATH, SERVER || location.origin).href;

/**
 * Starts recording trip `trip` while the app is in the background (going on with it if that's the
 * one it is recording), sending it to the server as the player whose login is `token`. Whether it
 * can (false on the website).
 */
export async function startRecording(trip: number, token: string): Promise<boolean> {
  if (!plugin) return false;
  try {
    return (await plugin.start({ trip, url: uploadUrl(), token })).background === true;
  } catch {
    return false;
  }
}

const appFix = ({ lat, lng, accuracy, t }: Fix): AppFix => ({ lat, lng, accuracy, t });

/**
 * Going into the background: the fixes of trip `trip` the server hasn't had yet (no signal) go to the
 * app, which sends them first, from `last`, the last one the server had. (The page keeps them too,
 * till it knows they were sent: see takeRecorded.)
 */
export function handOver(trip: number, held: Fix[], last: Fix | null) {
  if (!plugin || !trip) return;
  const fixes = held.filter((f) => f.trip === trip && !f.simulated).map(appFix);
  try {
    plugin.handOver({ trip, fixes, last: last && !last.simulated ? appFix(last) : null }).catch(() => {});
  } catch {
    // (Nothing to hand over to: the app sends only what it records.)
  }
}

/** Stops recording, and forgets what wasn't taken. */
export function stopRecording() {
  plugin?.stop().catch(() => {});
}

/**
 * What was recorded and not sent since the last time (then no longer kept by the app), with what the
 * uploads drew and the last fix the server has; null if there's no app to ask.
 */
export async function takeRecorded(): Promise<Recorded | null> {
  if (!plugin) return null;
  try {
    // (Not waiting long: the page holds its own fixes back until this answers. The app answers once
    // an upload under way is done, which gives up after 15 seconds.)
    const taken = await Promise.race([plugin.take(), new Promise<null>((res) => setTimeout(() => res(null), 20_000))]);
    return taken === null ? null : parseRecorded(taken);
  } catch {
    return null;
  }
}
