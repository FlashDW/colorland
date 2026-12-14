/**
 * The time-lapse's timeline. Trail pixels appear one after another, but a filled-in loop appears
 * as one event: it floods in from where the loop closed, all at once, instead of row by row.
 */
import type { Span } from './grid';
import type { EditTuple } from './protocol';

/** A filled-in loop in the time-lapse: edits [start, end) of the plan. */
export interface ReplayFill {
  start: number;
  end: number;
  color: number;
  /** Where it floods in from: the pixel that closed the loop (or the middle). */
  origin: [x: number, y: number];
  /** Its pixels, as rows (in order of y, then x). */
  spans: Span[];
  /** When it starts on the time-lapse's clock, and how long it takes (ms). */
  at: number;
  ms: number;
}

/** A stretch of the timeline: trail pixels at an even pace, or one fill. */
interface Segment {
  start: number;
  end: number;
  at: number;
  /** Per pixel for trail stretches; the whole flood for a fill. */
  ms: number;
  fill: ReplayFill | null;
}

export interface ReplayPlan {
  /** The edits, in the order they are shown (a fill's pixels after the trail that closed it). */
  edits: EditTuple[];
  fills: ReplayFill[];
  /** How long it plays (ms). */
  total: number;
  /** How many edits are on the map at a time on the clock (a fill counts once it has flooded in). */
  countAt(ms: number): number;
  /** The fill flooding in at a time (null: none). */
  fillAt(ms: number): ReplayFill | null;
}

/** Trail pixels take this long each, within the bounds below for all of them together. */
const TRAIL_MS = 150;
const TRAIL_MIN = 3000;
const TRAIL_MAX = 8000;
/** All the fills together take about this long, each between FILL_MIN and FILL_MAX ms. */
const FILLS_MS = 8000;
const FILL_MIN = 150;
const FILL_MAX = 1000;
/** A trail pixel this close (in time, and in pixels around the fill) is where its loop closed. */
const CLOSE_MS = 3000;
const CLOSE_PX = 2;
/** After the last fill the time-lapse runs on this long, for it to settle on the map. */
export const FILL_SETTLE_MS = 700;

/** Rows of cells, sorted by y then x, with neighbouring cells merged. */
export function cellsToSpans(cells: [number, number][]): Span[] {
  const sorted = cells.slice().sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  const spans: Span[] = [];
  for (const [x, y] of sorted) {
    const last = spans[spans.length - 1];
    if (last && last[0] === y && x <= last[2] + 1) last[2] = Math.max(last[2], x);
    else spans.push([y, x, x]);
  }
  return spans;
}

/**
 * Pixels changed at the same moment in the same color, filling an area rather than drawing a
 * line: how a loop's fill was saved before fills were marked in the history. A trail is one
 * pixel wide, so it never has a 2 × 2 square of pixels; a fill's inside does.
 */
function looksLikeFill(group: EditTuple[]) {
  if (group.length < 4) return false;
  const key = (x: number, y: number) => y * 4_194_304 + x; // 2^22 > the grid's width
  const cells = new Set(group.map(([x, y]) => key(x, y)));
  return group.some(([x, y]) => cells.has(key(x + 1, y)) && cells.has(key(x, y + 1)) && cells.has(key(x + 1, y + 1)));
}

export function planReplay(input: EditTuple[]): ReplayPlan {
  const edits: EditTuple[] = [];
  /** [start, end) of each fill's pixels in `edits`. */
  const groups: [number, number][] = [];
  for (let i = 0; i < input.length; ) {
    let j = i + 1;
    while (j < input.length && input[j][3] === input[i][3] && input[j][2] === input[i][2]) j++;
    const group = input.slice(i, j);
    const marked = group.filter((e) => e[4] === 1);
    if (marked.length) {
      for (const e of group) if (e[4] !== 1) edits.push(e);
      groups.push([edits.length, edits.length + marked.length]);
      edits.push(...marked);
    } else if (looksLikeFill(group)) {
      groups.push([edits.length, edits.length + group.length]);
      edits.push(...group);
    } else edits.push(...group);
    i = j;
  }

  const fillCount = groups.length;
  const trailCount = edits.length - groups.reduce((n, [a, b]) => n + b - a, 0);
  const trailTotal = trailCount ? Math.max(TRAIL_MIN, Math.min(TRAIL_MAX, trailCount * TRAIL_MS)) : 0;
  const perTrail = trailCount ? trailTotal / trailCount : 0;
  const fillCap = fillCount ? Math.max(FILL_MIN, Math.min(FILL_MAX, FILLS_MS / fillCount)) : 0;

  const fills: ReplayFill[] = [];
  const segments: Segment[] = [];
  let clock = 0;
  let next = 0;
  const trailUntil = (end: number) => {
    if (end <= next) return;
    segments.push({ start: next, end, at: clock, ms: perTrail, fill: null });
    clock += (end - next) * perTrail;
    next = end;
  };
  for (const [start, end] of groups) {
    trailUntil(start);
    const cells = edits.slice(start, end).map(([x, y]): [number, number] => [x, y]);
    const spans = cellsToSpans(cells);
    let x0 = Infinity, x1 = -Infinity;
    for (const [, a, b] of spans) {
      if (a < x0) x0 = a;
      if (b > x1) x1 = b;
    }
    const y0 = spans[0][0], y1 = spans[spans.length - 1][0];
    const first = edits[start];
    const before = edits[start - 1];
    const closer =
      before &&
      before[2] === first[2] &&
      first[3] - before[3] <= CLOSE_MS &&
      before[0] >= x0 - CLOSE_PX && before[0] <= x1 + CLOSE_PX && before[1] >= y0 - CLOSE_PX && before[1] <= y1 + CLOSE_PX;
    const origin: [number, number] = closer ? [before[0] + 0.5, before[1] + 0.5] : [(x0 + x1 + 1) / 2, (y0 + y1 + 1) / 2];
    // Small fills are quicker; all of them together take about FILLS_MS.
    const ms = Math.min(fillCap, 350 + 60 * Math.sqrt(end - start));
    const fill: ReplayFill = { start, end, color: first[2], origin, spans, at: clock, ms };
    fills.push(fill);
    segments.push({ start, end, at: clock, ms, fill });
    clock += ms;
    next = end;
  }
  trailUntil(edits.length);
  const last = fills[fills.length - 1];
  const total = last ? Math.max(clock, last.at + last.ms + FILL_SETTLE_MS) : clock;

  /** The last segment that has started by `ms`. */
  const segmentAt = (ms: number) => {
    let lo = 0, hi = segments.length - 1;
    if (hi < 0 || ms < segments[0].at) return null;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (segments[mid].at <= ms) lo = mid;
      else hi = mid - 1;
    }
    return segments[lo];
  };
  return {
    edits,
    fills,
    total,
    countAt(ms) {
      if (ms >= total) return edits.length;
      const s = segmentAt(ms);
      if (!s) return 0;
      if (s.fill) return ms >= s.at + s.ms ? s.end : s.start;
      return Math.min(s.end, s.start + Math.floor((ms - s.at) / s.ms + 1e-9));
    },
    fillAt(ms) {
      const s = segmentAt(ms);
      return s?.fill && ms < s.at + s.ms ? s.fill : null;
    },
  };
}
