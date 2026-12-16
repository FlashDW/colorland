import { Capacitor } from '@capacitor/core';
import { startupMark } from './startupLog';

/**
 * The game as an iPhone app (Capacitor: these same pages, in an app), not in a browser. The app
 * uses the phone's own location, buzz and keep-awake, and talks to the live server (SERVER).
 */
export const isApp = Capacitor.isNativePlatform();

/**
 * The game server's address: empty for the website (the server that served the page), and the
 * live server for the app, set when it is built (VITE_SERVER_URL in client/.env.app).
 */
export const SERVER = ((import.meta.env.VITE_SERVER_URL as string | undefined) ?? '').trim().replace(/\/+$/, '');

/**
 * The app's version as on the App Store (1.0, 1.0.1…), built in when GitHub builds it for upload
 * (VITE_APP_VERSION). Empty on the website and in other builds, which are never asked to update.
 */
export const APP_VERSION = isApp ? ((import.meta.env.VITE_APP_VERSION as string | undefined) ?? '').trim() : '';

/** A short buzz on the phone: in the app, and in browsers that can (not Safari). */
export function buzz(pattern: number[]) {
  if (!isApp) {
    navigator.vibrate?.(pattern);
    return;
  }
  import('@capacitor/haptics')
    .then(({ Haptics, NotificationType }) => Haptics.notification({ type: NotificationType.Success }))
    .catch(() => {});
}

/**
 * Keeps the screen on (phones stop sending your location once it goes dark) until the returned
 * function is called.
 */
export function keepScreenOn(): () => void {
  if (isApp) {
    // (The module, not the plugin: a promise that resolves to a Capacitor plugin never settles, as
    // the plugin answers to `then` too.)
    const plugin = import('@capacitor-community/keep-awake');
    let stopped = false;
    plugin
      .then(({ KeepAwake }) => {
        if (!stopped) return KeepAwake.keepAwake();
      })
      .catch(() => {});
    return () => {
      stopped = true;
      plugin.then(({ KeepAwake }) => KeepAwake.allowSleep()).catch(() => {});
    };
  }
  if (!('wakeLock' in navigator)) return () => {};
  let lock: WakeLockSentinel | null = null;
  let stopped = false;
  const acquire = () => {
    if (document.visibilityState !== 'visible') return;
    navigator.wakeLock.request('screen').then(
      (l) => {
        if (stopped) void l.release();
        else lock = l;
      },
      () => {},
    );
  };
  acquire();
  // The browser lets the lock go whenever the page is hidden: take it again on coming back.
  document.addEventListener('visibilitychange', acquire);
  return () => {
    stopped = true;
    document.removeEventListener('visibilitychange', acquire);
    void lock?.release();
  };
}

/** Once the game is on screen, the app's launch screen gives way to it. */
export function appReady() {
  startupMark('game on screen');
  if (isApp) import('@capacitor/splash-screen').then(({ SplashScreen }) => SplashScreen.hide()).catch(() => {});
}
