import { useEffect, useRef, useState } from 'react';
import { haversine } from '../../shared/grid';
import type { GeoState } from './useLocation';

/**
 * Which way you are facing, in degrees clockwise from north (null: not known yet).
 *
 * The phone's compass says which way it points; the direction you have been moving says which
 * way you are going. Moving faster than a walk (on a bike, in a car), the direction of travel
 * wins: a phone in a holder or a pocket points anywhere, and a car's metal confuses compasses.
 * Otherwise the compass wins, and without one (computers, or compass access not allowed) the
 * direction of travel is used.
 */
export function useHeading(geo: GeoState, enabled: boolean): number | null {
  const compass = useCompass(enabled);
  const course = useCourse(geo);
  const now = Date.now();
  if (course && course.speed > FASTER_THAN_WALKING && now - course.at < 15_000) return course.deg;
  if (compass !== null) return compass;
  if (course && now - course.at < 5 * 60_000) return course.deg;
  return null;
}

/** Metres per second (9 km/h): faster than this is not walking. */
const FASTER_THAN_WALKING = 2.5;

// ---- compass ----

type OrientationEventWithPermission = typeof DeviceOrientationEvent & { requestPermission?: () => Promise<'granted' | 'denied'> };

const orientationEvent = (): OrientationEventWithPermission | null =>
  typeof window !== 'undefined' && 'DeviceOrientationEvent' in window ? (window.DeviceOrientationEvent as OrientationEventWithPermission) : null;

let asked = false;
/** Called when the compass has just been allowed. */
const grantListeners = new Set<() => void>();

/**
 * Asks to use the compass where the browser asks first (iPhone and iPad; readings simply don't come
 * until it is allowed). Only works from a tap or a click, so call it straight from a button's
 * handler. Asks once.
 */
export function askForCompass() {
  const request = orientationEvent()?.requestPermission;
  if (asked || typeof request !== 'function') return;
  asked = true;
  request.call(orientationEvent()).then(
    (answer) => answer === 'granted' && grantListeners.forEach((f) => f()),
    () => {},
  );
}

/** How far the screen is turned from the way the device is held upright (landscape: 90 or 270). */
const screenAngle = () => (typeof screen !== 'undefined' && screen.orientation ? screen.orientation.angle : 0) || 0;

/** Smallest difference between two angles, in degrees. */
const angleDiff = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);

/** The compass heading of the top of the screen, while `enabled`, if the device has a compass. */
function useCompass(enabled: boolean): number | null {
  const [grants, setGrants] = useState(0);
  const [heading, setHeading] = useState<number | null>(null);
  useEffect(() => {
    const granted = () => setGrants((n) => n + 1);
    grantListeners.add(granted);
    return () => void grantListeners.delete(granted);
  }, []);
  useEffect(() => {
    if (!enabled || !orientationEvent()) return;
    let last = { deg: -1000, at: 0 };
    const onTurn = (e: DeviceOrientationEvent) => {
      // iPhone: the compass heading itself. Others: how far the device is turned from north
      // (counter-clockwise), when the reading is relative to north ("absolute").
      const ios = (e as DeviceOrientationEvent & { webkitCompassHeading?: number }).webkitCompassHeading;
      let deg: number | null = null;
      if (typeof ios === 'number' && !Number.isNaN(ios)) deg = ios;
      else if (e.absolute && typeof e.alpha === 'number') deg = 360 - e.alpha;
      if (deg === null) return;
      deg = (deg + screenAngle() + 360) % 360;
      const now = performance.now();
      // A few updates a second, and only for a visible turn: plenty for an arrow, easy on the battery.
      if (now - last.at < 120 || angleDiff(deg, last.deg) < 3) return;
      last = { deg, at: now };
      setHeading(Math.round(deg));
    };
    // Chrome on Android sends north-relative readings as their own event.
    const name = 'ondeviceorientationabsolute' in window ? 'deviceorientationabsolute' : 'deviceorientation';
    window.addEventListener(name, onTurn as EventListener);
    return () => window.removeEventListener(name, onTurn as EventListener);
  }, [enabled, grants]); // listen afresh once allowed
  return enabled ? heading : null;
}

// ---- direction of travel ----

/** Initial compass bearing from one point to another, in degrees. */
export function bearing(from: { lat: number; lng: number }, to: { lat: number; lng: number }) {
  const r = Math.PI / 180;
  const lat1 = from.lat * r, lat2 = to.lat * r, dLng = (to.lng - from.lng) * r;
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return (Math.atan2(y, x) / r + 360) % 360;
}

/** The direction you have been moving in, once you have moved far enough for it to be clear. */
function useCourse(geo: GeoState) {
  const from = useRef<{ lat: number; lng: number; at: number } | null>(null);
  const [course, setCourse] = useState<{ deg: number; speed: number; at: number } | null>(null);
  const key = geo.status === 'ok' ? `${geo.lat},${geo.lng}` : geo.status;
  useEffect(() => {
    if (geo.status !== 'ok') return;
    const now = Date.now();
    const a = from.current;
    if (!a) {
      from.current = { lat: geo.lat, lng: geo.lng, at: now };
      return;
    }
    const moved = haversine(a.lat, a.lng, geo.lat, geo.lng);
    // Less than this could be the location wandering, not you moving.
    if (moved < Math.max(8, geo.accuracy * 0.5)) return;
    setCourse({ deg: Math.round(bearing(a, geo)), speed: moved / Math.max(1, (now - a.at) / 1000), at: now });
    from.current = { lat: geo.lat, lng: geo.lng, at: now };
  }, [key]);
  return course;
}
