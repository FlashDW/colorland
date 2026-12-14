/**
 * Phones, Safari on iPhone above all, can leave the page shifted after the keyboard closes, the
 * phone is turned, or the browser comes back from the background: the game is drawn where it
 * should be, but taps are matched to where things were, and land on the map behind the buttons.
 * The page itself never scrolls or zooms (the map does its own), so whenever that may have
 * happened it is put back in place; and a tap that reaches the map where a button is drawn
 * presses that button (see buttonAt).
 */

/** Typing in a field: the keyboard may move the page to show it, and that is left alone. */
const typing = () => {
  const el = document.activeElement;
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || (el as HTMLElement).isContentEditable);
};

/** Puts the page back: not scrolled, not zoomed. */
export function settlePage() {
  if (typing()) return;
  if (window.scrollX || window.scrollY) window.scrollTo(0, 0);
  for (const el of [document.scrollingElement, document.documentElement, document.body, document.getElementById('root')]) {
    if (el && (el.scrollTop || el.scrollLeft)) {
      el.scrollTop = 0;
      el.scrollLeft = 0;
    }
  }
  // Zoomed in by a pinch outside the map: rewriting the viewport setting brings it back to size.
  const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  const vv = window.visualViewport;
  if (meta && vv && vv.scale > 1.01) {
    const content = meta.content;
    meta.content = `${content.replace(/,\s*user-scalable=\w+/, '')}, user-scalable=no`;
    requestAnimationFrame(() => (meta.content = content));
  }
}

/** Watches for the moments the page can shift (once, at start-up). */
export function keepPageInPlace() {
  let timers: number[] = [];
  const soon = () => {
    settlePage();
    // Turning the phone, the keyboard closing and coming back all settle over a moment.
    for (const t of timers) clearTimeout(t);
    timers = [150, 500, 1200].map((ms) => window.setTimeout(settlePage, ms));
  };
  window.addEventListener('scroll', settlePage, { passive: true });
  for (const type of ['resize', 'orientationchange', 'pageshow', 'focusout']) window.addEventListener(type, soon);
  window.visualViewport?.addEventListener('resize', soon);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') soon();
  });
}

/**
 * The game's button (or other control) drawn at a point on screen, if any: a tap there that
 * reached the map was meant for it. Controls inside the map (its own) and ones that can't be
 * pressed are left out.
 */
export function buttonAt(x: number, y: number): HTMLElement | null {
  const found = document.querySelectorAll<HTMLElement>('.app button, .app input, .app [role="tab"], .app a[href]');
  for (let i = found.length - 1; i >= 0; i--) {
    const el = found[i];
    if (el.closest('.map') || (el as HTMLButtonElement).disabled) continue;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height || x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
    const style = getComputedStyle(el);
    if (style.pointerEvents === 'none' || style.visibility === 'hidden') continue;
    if (Number(getComputedStyle(el.closest('.topbar, .bottom, .sheet, .dev, .modal, .tour') ?? el).opacity) < 0.1) continue;
    return el;
  }
  return null;
}
