import { useState } from 'react';
import { Sheet } from './Panels';
import { isApp } from './native';

type Device = 'app' | 'iphone-safari' | 'iphone-other' | 'android' | 'computer';

/** Which steps to show first (the others are a tap away). */
function thisDevice(): Device {
  if (isApp) return 'app';
  const ua = navigator.userAgent;
  // (iPads ask for the desktop site, so they look like Macs, but with a touch screen.)
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  if (ios) return /CriOS|FxiOS|EdgiOS|OPiOS/.test(ua) ? 'iphone-other' : 'iphone-safari';
  if (/Android/.test(ua)) return 'android';
  return 'computer';
}

const LABEL: Record<Device, string> = {
  app: 'The paper.irl app (iPhone)',
  'iphone-safari': 'iPhone or iPad (Safari)',
  'iphone-other': 'iPhone or iPad (Chrome, Firefox or Edge)',
  android: 'Android',
  computer: 'Computer',
};

/** How to turn location back on, step by step. */
function Steps({ device }: { device: Device }) {
  switch (device) {
    case 'app':
      return (
        <ol className="help-steps">
          <li>
            Open the <b>Settings</b> app, then <b>Privacy &amp; Security</b> → <b>Location Services</b>, and make sure it is on.
          </li>
          <li>
            Then {isApp ? <a className="link inline" href="app-settings:">open paper.irl’s settings</a> : <>open <b>Settings</b> → <b>Apps</b> → <b>paper.irl</b></>}{' '}
            → <b>Location</b>: choose <b>While Using the App</b>, and turn on <b>Precise Location</b> (the map needs to know
            which street you are on).
          </li>
          <li>
            Come back here and tap <b>Try again</b>.
          </li>
        </ol>
      );
    case 'iphone-safari':
      return (
        <ol className="help-steps">
          <li>
            Open the <b>Settings</b> app, then <b>Privacy &amp; Security</b> → <b>Location Services</b>. Turn it on, tap{' '}
            <b>Safari Websites</b> and choose <b>While Using the App</b>.
          </li>
          <li>
            In <b>Settings</b> → <b>Apps</b> → <b>Safari</b> → <b>Location</b> (on older iPhones, <b>Settings</b> → <b>Safari</b> →{' '}
            <b>Location</b>), choose <b>Ask</b> or <b>Allow</b>.
          </li>
          <li>
            Come back here and tap <b>Try again</b>. If Safari asks, tap <b>Allow</b>.
          </li>
        </ol>
      );
    case 'iphone-other':
      return (
        <ol className="help-steps">
          <li>
            Open the <b>Settings</b> app, then <b>Privacy &amp; Security</b> → <b>Location Services</b>. Turn it on, find your browser in
            the list and choose <b>While Using the App</b>.
          </li>
          <li>
            Come back here and tap <b>Try again</b>. If the browser asks, tap <b>Allow</b>.
          </li>
        </ol>
      );
    case 'android':
      return (
        <ol className="help-steps">
          <li>
            Swipe down from the top of the screen and make sure <b>Location</b> is on.
          </li>
          <li>
            In Chrome, tap the icon just left of the web address, then <b>Permissions</b> (or <b>Site settings</b>) → <b>Location</b>,
            and allow it.
          </li>
          <li>
            Tap <b>Try again</b> below. If Chrome asks, tap <b>Allow</b>.
          </li>
        </ol>
      );
    default:
      return (
        <ol className="help-steps">
          <li>
            Click the icon at the left of the address bar and allow <b>Location</b> for this site.
          </li>
          <li>
            Make sure the computer lets the browser use location: on a Mac, <b>System Settings</b> → <b>Privacy &amp; Security</b> →{' '}
            <b>Location Services</b>; on Windows, <b>Settings</b> → <b>Privacy &amp; security</b> → <b>Location</b>.
          </li>
          <li>
            Click <b>Try again</b> below.
          </li>
        </ol>
      );
  }
}

/**
 * Turning location on, when it is off (refused) or can't be found. Browsers don't ask a second time
 * once location was refused, so it has to be allowed again in the settings.
 */
export function LocationHelp({
  status,
  onRetry,
  onClose,
}: {
  status: 'denied' | 'unavailable';
  /** Looks again: whether location works now. */
  onRetry: () => Promise<boolean>;
  onClose: () => void;
}) {
  const [device] = useState(thisDevice);
  const [trying, setTrying] = useState(false);
  const [failed, setFailed] = useState(false);
  const retry = async () => {
    setTrying(true);
    setFailed(false);
    const ok = await onRetry();
    setTrying(false);
    if (!ok) setFailed(true);
  };
  return (
    <Sheet title={status === 'denied' ? 'Turn on location' : 'Can’t find your location'} onClose={onClose}>
      <div className="location-help">
        <p className="small">
          paper.irl draws where you go, so it needs your location while it is open. It is only used to color the map: nobody can
          see which pixels are yours.
        </p>
        {status === 'unavailable' && (
          <p className="small muted">Your device couldn't tell where you are. Location may be off for the whole device, or the signal is weak (it is quicker outdoors).</p>
        )}
        <Steps device={device} />
        <button className="primary help-retry" onClick={retry} disabled={trying} aria-busy={trying}>
          {trying ? 'Looking for you…' : 'Try again'}
        </button>
        {failed && (
          <p className="small help-failed" role="status">
            Still off. Check the steps above, then try again. {isApp ? 'Closing and opening paper.irl again' : 'Reloading the page'} can help too.
          </p>
        )}
        {!isApp && <details className="help-other">
          <summary>On another device</summary>
          {(Object.keys(LABEL) as Device[])
            .filter((d) => d !== device && d !== 'app')
            .map((d) => (
              <div key={d}>
                <h4>{LABEL[d]}</h4>
                <Steps device={d} />
              </div>
            ))}
        </details>}
      </div>
    </Sheet>
  );
}
