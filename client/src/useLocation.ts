import { useCallback, useEffect, useRef, useState } from 'react';
import { haversine } from '../../shared/grid';
import { isApp } from './native';

export type GeoState =
  | { status: 'idle' | 'locating' | 'denied' | 'unavailable' }
  | {
      status: 'ok';
      lat: number;
      lng: number;
      accuracy: number;
      simulated: boolean;
      /**
       * In the app: where you were when Colorland went to the background, and no fix has come since.
       * Still shown, but no longer where you are, so it isn't sent as that.
       */
      stale?: boolean;
    };

type Fix = { lat: number; lng: number; accuracy: number };
/** Why no fix came: location not allowed (or turned off), too slow (it keeps trying), or none to be had. */
type Trouble = 'denied' | 'timeout' | 'unavailable';
type Options = { enableHighAccuracy: boolean; maximumAge: number; timeout: number };

/** Where fixes come from: the browser's Geolocation API, or in the app, the phone's own. */
interface Source {
  available(): boolean;
  /** Fixes as they come, until the returned function is called. */
  watch(onFix: (f: Fix) => void, onTrouble: (t: Trouble) => void, o: Options): () => void;
  once(o: Options): Promise<Fix | Trouble>;
  /** Calls back when location may have been allowed since (in the browser's or the phone's settings). */
  onAllowed(cb: () => void): () => void;
}

const fixOf = (c: { latitude: number; longitude: number; accuracy: number }): Fix => ({
  lat: c.latitude,
  lng: c.longitude,
  accuracy: c.accuracy,
});

const webTrouble = (e: GeolocationPositionError): Trouble =>
  e.code === e.PERMISSION_DENIED ? 'denied' : e.code === e.TIMEOUT ? 'timeout' : 'unavailable';

const web: Source = {
  available: () => 'geolocation' in navigator,
  watch(onFix, onTrouble, o) {
    const id = navigator.geolocation.watchPosition((p) => onFix(fixOf(p.coords)), (e) => onTrouble(webTrouble(e)), o);
    return () => navigator.geolocation.clearWatch(id);
  },
  once: (o) =>
    new Promise((resolve) =>
      navigator.geolocation.getCurrentPosition(
        (p) => resolve(fixOf(p.coords)),
        (e) => resolve(webTrouble(e)),
        o,
      ),
    ),
  onAllowed(cb) {
    if (!navigator.permissions?.query) return () => {};
    let perm: PermissionStatus | null = null;
    let stopped = false;
    const onChange = () => perm?.state !== 'denied' && cb();
    navigator.permissions.query({ name: 'geolocation' }).then(
      (p) => {
        if (stopped) return;
        perm = p;
        p.addEventListener('change', onChange);
      },
      () => {},
    );
    return () => {
      stopped = true;
      perm?.removeEventListener('change', onChange);
    };
  },
};

// The app's errors (see @capacitor/geolocation): not allowed, location services off or restricted
// (each fixed in the phone's settings), and too slow.
const appTrouble = (e: unknown): Trouble => {
  const code = String((e as { code?: unknown } | null)?.code ?? '');
  if (/GLOC-000[378]$/.test(code)) return 'denied';
  if (/GLOC-0010$/.test(code)) return 'timeout';
  return 'unavailable';
};
// (The module, not the plugin: a Capacitor plugin answers to any method, `then` too, so a promise
// that resolves to one never settles.)
const plugin = () => import('@capacitor/geolocation');

const app: Source = {
  available: () => true,
  watch(onFix, onTrouble, o) {
    let stopped = false;
    const id = plugin().then(({ Geolocation: g }) =>
      g.watchPosition(o, (p, err) => {
        if (stopped) return;
        if (p) onFix(fixOf(p.coords));
        else onTrouble(appTrouble(err));
      }),
    );
    id.catch((e) => !stopped && onTrouble(appTrouble(e)));
    return () => {
      if (stopped) return;
      stopped = true;
      Promise.all([plugin(), id])
        .then(([{ Geolocation: g }, watchId]) => g.clearWatch({ id: watchId }))
        .catch(() => {});
    };
  },
  once: (o) =>
    plugin()
      .then(({ Geolocation: g }) => g.getCurrentPosition(o))
      .then((p) => fixOf(p.coords), appTrouble),
  // Location is allowed in the phone's Settings: coming back to the app, look again.
  onAllowed(cb) {
    const look = () => {
      if (document.visibilityState !== 'visible') return;
      plugin()
        .then(({ Geolocation: g }) => g.checkPermissions())
        .then((p) => p.location === 'granted' && cb(), () => {});
    };
    document.addEventListener('visibilitychange', look);
    return () => document.removeEventListener('visibilitychange', look);
  },
};

const source: Source = isApp ? app : web;

/**
 * The device's location (see Source). When `simulated` is given (testing tools), it replaces the
 * device position entirely. The second value asks the device for a fresh fix right now (see refresh).
 */
export function useLocation(
  enabled: boolean,
  simulated: { lat: number; lng: number } | null,
): [GeoState, () => Promise<GeoState>] {
  const [real, setReal] = useState<GeoState>({ status: 'idle' });
  const [watchRun, setWatchRun] = useState(0);
  const stopWatch = useRef<(() => void) | null>(null);
  // In the app, the watch stops while Colorland is in the background, where the page is paused and
  // can't take fixes anyway, and starts again on coming back. (A walk with the screen locked is drawn
  // from what the app's own recorder took meanwhile: see backgroundTrip.ts.)
  const [inView, setInView] = useState(() => !isApp || document.visibilityState !== 'hidden');
  useEffect(() => {
    if (!isApp) return;
    const look = () => {
      const shown = document.visibilityState !== 'hidden';
      if (!shown) {
        // Now, before the page is paused.
        stopWatch.current?.();
        stopWatch.current = null;
        setReal((s) => (s.status === 'ok' ? { ...s, stale: true } : s));
      }
      setInView(shown);
    };
    document.addEventListener('visibilitychange', look);
    return () => document.removeEventListener('visibilitychange', look);
  }, []);

  useEffect(() => {
    if (!enabled || simulated || !inView) return;
    if (!source.available()) {
      setReal({ status: 'unavailable' });
      return;
    }
    setReal((s) => (s.status === 'ok' ? s : { status: 'locating' }));
    const stop = source.watch(
      (next) => setReal((prev) => (isJitter(prev, next) ? prev : { status: 'ok', ...next, simulated: false })),
      (trouble) => {
        if (trouble === 'denied') return setReal({ status: 'denied' });
        // A slow or missed update (common indoors) is not fatal: the watch keeps trying, so keep the
        // last good fix, or keep "locating" until the first one arrives.
        if (trouble === 'timeout') return setReal((s) => (s.status === 'ok' ? s : { status: 'locating' }));
        setReal((s) => (s.status === 'ok' ? s : { status: 'unavailable' }));
      },
      { enableHighAccuracy: true, maximumAge: 5_000, timeout: 30_000 },
    );
    stopWatch.current = stop;
    return () => {
      stop();
      if (stopWatch.current === stop) stopWatch.current = null;
    };
  }, [enabled, simulated === null, watchRun, inView]);

  // Once location is allowed again (in the browser's or the phone's settings), start again without
  // waiting for a tap. (Only on a change, so a refusal is never asked about again unprompted.)
  const blocked = real.status === 'denied' || real.status === 'unavailable';
  useEffect(() => {
    if (!enabled || simulated || !blocked) return;
    return source.onAllowed(() => setWatchRun((n) => n + 1));
  }, [enabled, simulated === null, blocked]);

  /**
   * A fresh, precise fix (no cached one), taken as it is: small moves the watch would ignore as
   * wander go through. The watch is paused meanwhile (Chrome holds a fresh fix back while a watch
   * runs) and started again afterwards, which also revives one that had stalled (phones sometimes
   * stop sending updates) or had been refused before location access was allowed.
   */
  const refresh = useCallback((): Promise<GeoState> => {
    if (simulated) return Promise.resolve({ status: 'ok', lat: simulated.lat, lng: simulated.lng, accuracy: 0, simulated: true });
    if (!source.available()) return Promise.resolve({ status: 'unavailable' });
    stopWatch.current?.();
    stopWatch.current = null;
    return source.once({ enableHighAccuracy: true, maximumAge: 0, timeout: 20_000 }).then((got) => {
      setWatchRun((n) => n + 1);
      if (typeof got === 'object') {
        const next: GeoState = { status: 'ok', ...got, simulated: false };
        setReal(next);
        return next;
      }
      if (got === 'denied') {
        setReal({ status: 'denied' });
        return { status: 'denied' };
      }
      // Keep whatever fix there was; the caller says this one did not come.
      return { status: got === 'timeout' ? 'locating' : 'unavailable' };
    });
  }, [simulated?.lat, simulated?.lng]);

  if (simulated) return [{ status: 'ok', lat: simulated.lat, lng: simulated.lng, accuracy: 0, simulated: true }, refresh];
  return [real, refresh];
}

/**
 * Location fixes wander around inside their accuracy circle even when you stand still (a lot, on
 * computers, which locate by Wi-Fi). Small wanders are ignored so standing still draws no scribbles;
 * real moves, and clearly more precise fixes, go through.
 */
function isJitter(prev: GeoState, next: { lat: number; lng: number; accuracy: number }) {
  if (prev.status !== 'ok' || prev.simulated || prev.stale) return false;
  if (next.accuracy < prev.accuracy * 0.7) return false;
  const moved = haversine(prev.lat, prev.lng, next.lat, next.lng);
  return moved < Math.max(10, 0.75 * Math.min(prev.accuracy, next.accuracy));
}
