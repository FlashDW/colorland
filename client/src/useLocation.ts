import { useCallback, useEffect, useRef, useState } from 'react';
import { haversine } from '../../shared/grid';

export type GeoState =
  | { status: 'idle' | 'locating' | 'denied' | 'unavailable' }
  | { status: 'ok'; lat: number; lng: number; accuracy: number; simulated: boolean };

/**
 * Wraps the Geolocation API. When `simulated` is given (testing tools), it replaces the device
 * position entirely. The second value asks the device for a fresh fix right now (see refresh).
 */
export function useLocation(
  enabled: boolean,
  simulated: { lat: number; lng: number } | null,
): [GeoState, () => Promise<GeoState>] {
  const [real, setReal] = useState<GeoState>({ status: 'idle' });
  const [watchRun, setWatchRun] = useState(0);
  const watchId = useRef<number | null>(null);

  useEffect(() => {
    if (!enabled || simulated) return;
    if (!('geolocation' in navigator)) {
      setReal({ status: 'unavailable' });
      return;
    }
    setReal((s) => (s.status === 'ok' ? s : { status: 'locating' }));
    watchId.current = navigator.geolocation.watchPosition(
      (pos) => {
        const next = { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy };
        setReal((prev) => (isJitter(prev, next) ? prev : { status: 'ok', ...next, simulated: false }));
      },
      (err) => {
        if (err.code === err.PERMISSION_DENIED) return setReal({ status: 'denied' });
        // A slow or missed update (common indoors) is not fatal: the watch keeps trying, so keep the
        // last good fix, or keep "locating" until the first one arrives.
        if (err.code === err.TIMEOUT) return setReal((s) => (s.status === 'ok' ? s : { status: 'locating' }));
        setReal((s) => (s.status === 'ok' ? s : { status: 'unavailable' }));
      },
      { enableHighAccuracy: true, maximumAge: 5_000, timeout: 30_000 },
    );
    return () => {
      if (watchId.current !== null) navigator.geolocation.clearWatch(watchId.current);
      watchId.current = null;
    };
  }, [enabled, simulated === null, watchRun]);

  // Once location is allowed again (in the browser's or the phone's settings), start again without
  // waiting for a tap. (Only on a change, so a refusal is never asked about again unprompted.)
  const blocked = real.status === 'denied' || real.status === 'unavailable';
  useEffect(() => {
    if (!enabled || simulated || !blocked || !navigator.permissions?.query) return;
    let perm: PermissionStatus | null = null;
    let stopped = false;
    const onChange = () => perm?.state !== 'denied' && setWatchRun((n) => n + 1);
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
  }, [enabled, simulated === null, blocked]);

  /**
   * A fresh, precise fix (no cached one), taken as it is: small moves the watch would ignore as
   * wander go through. The watch is paused meanwhile (Chrome holds a fresh fix back while a watch
   * runs) and started again afterwards, which also revives one that had stalled (phones sometimes
   * stop sending updates) or had been refused before location access was allowed.
   */
  const refresh = useCallback((): Promise<GeoState> => {
    if (simulated) return Promise.resolve({ status: 'ok', lat: simulated.lat, lng: simulated.lng, accuracy: 0, simulated: true });
    if (!('geolocation' in navigator)) return Promise.resolve({ status: 'unavailable' });
    if (watchId.current !== null) navigator.geolocation.clearWatch(watchId.current);
    watchId.current = null;
    return new Promise((resolve) => {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          const next: GeoState = { status: 'ok', lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy, simulated: false };
          setReal(next);
          setWatchRun((n) => n + 1);
          resolve(next);
        },
        (err) => {
          setWatchRun((n) => n + 1);
          if (err.code === err.PERMISSION_DENIED) {
            setReal({ status: 'denied' });
            return resolve({ status: 'denied' });
          }
          // Keep whatever fix there was; the caller says this one did not come.
          resolve({ status: err.code === err.TIMEOUT ? 'locating' : 'unavailable' });
        },
        { enableHighAccuracy: true, maximumAge: 0, timeout: 20_000 },
      );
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
  if (prev.status !== 'ok' || prev.simulated) return false;
  if (next.accuracy < prev.accuracy * 0.7) return false;
  const moved = haversine(prev.lat, prev.lng, next.lat, next.lng);
  return moved < Math.max(10, 0.75 * Math.min(prev.accuracy, next.accuracy));
}
