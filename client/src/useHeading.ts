import { useEffect, useState } from 'react';

/**
 * Which way you are facing, from the phone's compass, in degrees clockwise from north (null: no
 * compass reading, e.g. on a computer, or before compass access is allowed).
 */
export function useHeading(enabled: boolean): number | null {
  return useCompass(enabled);
}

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
      // A few updates a second, and only for a visible turn: plenty for the beam, easy on the battery.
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
