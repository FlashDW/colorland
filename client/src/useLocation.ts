import { useEffect, useRef, useState } from 'react';

export type GeoState =
  | { status: 'idle' | 'locating' | 'denied' | 'unavailable' }
  | { status: 'ok'; lat: number; lng: number; accuracy: number; simulated: boolean };

/**
 * Wraps the Geolocation API. When `simulated` is given (development only), it replaces
 * the device position entirely.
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
      (pos) =>
        setReal({
          status: 'ok',
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracy: pos.coords.accuracy,
          simulated: false,
        }),
      (err) => setReal({ status: err.code === err.PERMISSION_DENIED ? 'denied' : 'unavailable' }),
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
