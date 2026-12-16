import { registerPlugin } from '@capacitor/core';
import { isApp } from './native';
import { parseRecorded, type Recorded } from './trip';

/**
 * Drawing with the phone locked, in the iPhone app.
 *
 * A phone stops running the page while it is in the background (the screen locked, or another app
 * open), so the page can't send where you go. The app itself can: while drawing, it records the walk
 * there (ios/App/App/BackgroundTripPlugin.swift) and hands it over when the page is back, which sends
 * it like fixes held back while offline (trip.ts), so the whole route is drawn, loops included. The
 * website can't do this: there, drawing pauses in the background.
 */
export const canDrawInBackground = isApp;

interface BackgroundTripPlugin {
  start(o: { trip: number }): Promise<{ background?: boolean }>;
  stop(): Promise<void>;
  take(): Promise<unknown>;
}
const plugin = canDrawInBackground ? registerPlugin<BackgroundTripPlugin>('BackgroundTrip') : null;

/**
 * Starts recording trip `trip` while the app is in the background (going on with it if that's the
 * one it is recording). Whether it can (false on the website).
 */
export async function startRecording(trip: number): Promise<boolean> {
  if (!plugin) return false;
  try {
    return (await plugin.start({ trip })).background === true;
  } catch {
    return false;
  }
}

/** Stops recording, and forgets what wasn't taken. */
export function stopRecording() {
  plugin?.stop().catch(() => {});
}

/** What was recorded since the last time (then no longer kept by the app); null if there's no app to ask. */
export async function takeRecorded(): Promise<Recorded | null> {
  if (!plugin) return null;
  try {
    // (Never waiting long: the page holds its own fixes back until this answers.)
    const taken = await Promise.race([plugin.take(), new Promise<null>((res) => setTimeout(() => res(null), 5000))]);
    return taken === null ? null : parseRecorded(taken);
  } catch {
    return null;
  }
}
