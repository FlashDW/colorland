import { useEffect, useRef, useState } from 'react';
import { haversine } from '../../shared/grid';

export type GeoState =
  | { status: 'idle' | 'locating' | 'denied' | 'unavailable' }
  | { status: 'ok'; lat: number; lng: number; accuracy: number; simulated: boolean };

/**
 * Wraps the Geolocation API. When `simulated` is given (testing tools), it replaces the device
 * position entirely.
 */
export function useLocation(enabled: boolean, simulated: { lat: number; lng: number } | null): GeoState {
  const [real, setReal] = useState<GeoState>({ status: 'idle' });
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
  }, [enabled, simulated === null]);

  if (simulated) return { status: 'ok', lat: simulated.lat, lng: simulated.lng, accuracy: 0, simulated: true };
  return real;
}

/**
 * Location fixes wander around inside their accuracy circle even when you stand still (a lot, on
 * computers, which locate by Wi-Fi). Small wanders are ignored so your painting area stays put;
 * real moves, and clearly more precise fixes, go through.
 */
function isJitter(prev: GeoState, next: { lat: number; lng: number; accuracy: number }) {
  if (prev.status !== 'ok' || prev.simulated) return false;
  if (next.accuracy < prev.accuracy * 0.7) return false;
  const moved = haversine(prev.lat, prev.lng, next.lat, next.lng);
  return moved < Math.max(10, 0.75 * Math.min(prev.accuracy, next.accuracy));
}
