/**
 * For the iPhone app check on GitHub's Macs: .github/workflows/ios.yml builds the app's pages with
 * VITE_STARTUP_LOG=1, and the page then says in the app's output when each part of the first
 * screen is done, and every few seconds whether it is still drawing (frames, and the longest wait
 * between two). That tells a slow simulator from a stuck page. Off, and left out, in every other
 * build.
 */
const on = import.meta.env.VITE_STARTUP_LOG === '1';

/** Notes that a step of starting up is done, with the time since the page began to load. */
export function startupMark(what: string) {
  if (on) console.log(`[startup] ${Math.round(performance.now())} ms: ${what}`);
}

/** Every 3 seconds: frames drawn, the longest wait between two, and what is on the page. */
export function startupWatch() {
  if (!on) return;
  let frames = 0;
  let worst = 0;
  let last = performance.now();
  const frame = (now: number) => {
    frames++;
    worst = Math.max(worst, now - last);
    last = now;
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  const has = (selector: string) => (document.querySelector(selector) ? 'yes' : 'no');
  setInterval(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('.maplibregl-canvas');
    startupMark(
      `${frames} frames, longest wait ${Math.round(worst)} ms; sign-up card ${has('.modal')}, ` +
        `map ${canvas ? `${canvas.width}×${canvas.height}` : 'no'}, page ${document.visibilityState}`,
    );
    frames = 0;
    worst = 0;
  }, 3000);
}

