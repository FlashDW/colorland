import { ERASE, type DraftPixel } from '../../shared/protocol';

/** One pixel's change within an undo step: what the draft had there before, and after. */
interface Change {
  key: string;
  before: DraftPixel | null;
  after: DraftPixel | null;
}

const STORAGE_KEY = 'colorland.draft';
/** Plenty for many visits to your square; keeps what is saved on the device small. */
export const MAX_DRAFT_PIXELS = 2000;
const MAX_STEPS = 300;

export const draftKey = (x: number, y: number) => `${x}:${y}`;

/**
 * Your Free-draw draft: pixels you have placed but not painted yet (a colour, or ERASE to make a
 * painted pixel unpainted), saved on this device, with undo. Each tap or drag is one undo step.
 */
export class Draft {
  private pixels = new Map<string, DraftPixel>();
  private steps: Change[][] = [];
  private step: Change[] | null = null;

  static load(): Draft {
    const d = new Draft();
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as { pixels?: DraftPixel[]; steps?: Change[][] } | null;
      const valid = (p: DraftPixel | null): p is DraftPixel =>
        !!p && Number.isInteger(p.x) && Number.isInteger(p.y) && (p.color === ERASE || /^#[0-9a-f]{6}$/i.test(p.color));
      for (const p of saved?.pixels ?? []) if (valid(p)) d.pixels.set(draftKey(p.x, p.y), p);
      d.steps = (saved?.steps ?? []).filter((s) => Array.isArray(s) && s.length);
    } catch {
      // A damaged save starts an empty draft.
    }
    return d;
  }

  save() {
    try {
      if (!this.pixels.size && !this.steps.length) return localStorage.removeItem(STORAGE_KEY);
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ pixels: this.list(), steps: this.steps }));
    } catch {
      // Storage full or blocked: the draft still works until the page is closed.
    }
  }

  get size() {
    return this.pixels.size;
  }

  get canUndo() {
    return this.steps.length > 0;
  }

  /** In the order they were drafted. */
  list(): DraftPixel[] {
    return [...this.pixels.values()];
  }

  /** Starts a new undo step (a new tap or drag). */
  begin() {
    this.step = null;
  }

  /**
   * Puts a colour on one pixel of the draft (null takes it out). 'full' when the draft has no room
   * for another pixel.
   */
  set(x: number, y: number, color: string | null): 'changed' | 'same' | 'full' {
    const key = draftKey(x, y);
    const before = this.pixels.get(key) ?? null;
    if ((before?.color ?? null) === color) return 'same';
    if (!before && this.pixels.size >= MAX_DRAFT_PIXELS) return 'full';
    const after = color === null ? null : { x, y, color };
    if (after) {
      this.pixels.delete(key); // a re-coloured pixel moves to the end: it is painted last
      this.pixels.set(key, after);
    } else this.pixels.delete(key);
    if (!this.step) {
      this.step = [];
      this.steps.push(this.step);
      if (this.steps.length > MAX_STEPS) this.steps.shift();
    }
    // Crossing the same pixel twice in one drag: keep what it was before the drag began.
    const earlier = this.step.find((c) => c.key === key);
    if (earlier) earlier.after = after;
    else this.step.push({ key, before, after });
    return 'changed';
  }

  /** Takes back the last tap or drag. */
  undo(): boolean {
    this.step = null;
    const last = this.steps.pop();
    if (!last) return false;
    for (const c of [...last].reverse()) {
      if (c.before) this.pixels.set(c.key, c.before);
      else this.pixels.delete(c.key);
    }
    return true;
  }

  clear() {
    this.pixels.clear();
    this.steps = [];
    this.step = null;
  }

  /** These pixels are on the map now: they leave the draft, and its undo steps. */
  remove(keys: Iterable<string>) {
    const gone = new Set(keys);
    for (const k of gone) this.pixels.delete(k);
    this.step = null;
    if (!this.pixels.size) {
      this.steps = [];
      return;
    }
    this.steps = this.steps.map((s) => s.filter((c) => !gone.has(c.key))).filter((s) => s.length);
  }
}
