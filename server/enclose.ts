// Closed loops of a team's color, found where they close.
//
// When a cell turns a team's color, it may close a ring of that team's pixels (its own trail from
// any time, teammates' pixels, filled land): the cells the ring surrounds are then cut off from the
// rest of the map, and they get filled in. Pixels of a team are walls when they touch, side by side
// or corner to corner; everything else (undrawn, other teams) is open ground, connected side by side.
//
// A cell can only cut ground off if the open ground round it falls into separate groups (a cheap look
// at its eight neighbours). Then the edge between the team's pixels and each group is followed from
// the new cell, all groups in turn, until each comes back: following an edge costs its length, not the
// area it surrounds, so a ring of any size is found as soon as it closes. The way an edge goes round
// says whether the ground beside it is surrounded (a hole in the team's land: filled) or outside.

import type { Span } from '../shared/grid.js';

/**
 * Edge steps followed per check, at most: a safety limit for the server. A loop's edge is followed
 * alongside the outside's, so loops with up to about 2 million pixels of edge (thousands of km across)
 * are found.
 */
export const TRACE_MAX = 4_000_000;
/** Steps given to each group in turn. */
const SLICE = 1024;
/**
 * When every group but one is settled and none of them was the outside, the last one is the outside
 * unless it closes within this many steps (or four times those already taken): ground that was
 * already surrounded before, now split in two.
 */
const LAST_MIN = 20_000;

// Directions, clockwise on the map (y grows southwards): east, south, west, north.
const DX = [1, 0, -1, 0];
const DY = [0, 1, 0, -1];
// Walking along a grid line from a corner (vx, vy) in direction d: the cell on the left and on the right.
const LX = [0, 0, -1, -1];
const LY = [-1, 0, 0, -1];
const RX = [0, -1, -1, 0];
const RY = [0, 0, -1, -1];
/** Row keys for edges: y * ROW + x (x below 2^26: grid levels up to 25). */
const ROW = 2 ** 26;

interface Trace {
  /** Where it has got to: a corner and the direction of the next edge (open ground on its left). */
  vx: number;
  vy: number;
  d: number;
  /** Sum of x × (step down or up) over the vertical edges: its sign says which way round it goes. */
  area: number;
  /** The vertical edges passed, as y * ROW + x (the edge on the left of cell x in row y). */
  edges: Float64Array;
  count: number;
  /** The group whose start it came to (itself: back where it began); -1 while still going. */
  next: number;
}

/**
 * The ground that cell (cx, cy), now the team's (`isTeam(cx, cy)` is true), cuts off: one list of
 * rows of cells per surrounded area, with how many cells that is (the team's own pixels inside
 * included). Empty when it closes nothing.
 */
export function holesAt(cx: number, cy: number, isTeam: (x: number, y: number) => boolean): { spans: Span[]; size: number }[] {
  // The sides N, E, S, W, and the corner after each going round: NE, SE, SW, NW.
  const open = (dx: number, dy: number) => !isTeam(cx + dx, cy + dy);
  const side = [open(0, -1), open(1, 0), open(0, 1), open(-1, 0)];
  const corner = [open(1, -1), open(1, 1), open(-1, 1), open(-1, -1)];
  /** Side k's ground and side k+1's touch round the corner between them. */
  const joined = (k: number) => side[k] && corner[k] && side[(k + 1) % 4];
  // A group of open sides starts at a side whose previous one doesn't join it. Going round from
  // there, the edge of the team's land passes the group's sides in that order, so the first side's
  // edge is where any walk along that edge comes back to the cell.
  const starts: number[] = [];
  for (let k = 0; k < 4; k++) if (side[k] && !joined((k + 3) % 4)) starts.push(k);
  if (starts.length < 2) return [];

  // The edge on side k of the cell, walked with the open ground on the left: N goes east from the
  // cell's top-left corner, E south from its top-right, S west from its bottom-right, W north from its
  // bottom-left. (The direction is k itself.)
  const CORNER_X = [0, 1, 1, 0];
  const CORNER_Y = [0, 0, 1, 1];
  const traces: Trace[] = starts.map((k) => ({
    vx: cx + CORNER_X[k],
    vy: cy + CORNER_Y[k],
    d: k,
    area: 0,
    edges: new Float64Array(64),
    count: 0,
    next: -1,
  }));

  const walk = (t: Trace, steps: number) => {
    let { vx, vy, d, area, edges, count } = t;
    let done = -1, s = 0;
    for (; s < steps; s++) {
      if (d & 1) {
        // A vertical edge: the left side of cell vx in its row.
        if (count === edges.length) {
          const bigger = new Float64Array(edges.length * 2);
          bigger.set(edges);
          edges = bigger;
        }
        edges[count++] = (d === 1 ? vy : vy - 1) * ROW + vx;
        area += vx * DY[d];
      }
      vx += DX[d];
      vy += DY[d];
      // Keep the team's land on the right: turn left if it comes in ahead on the left (corner to
      // corner counts), go on if it carries on ahead on the right, otherwise turn right round it.
      if (isTeam(vx + LX[d], vy + LY[d])) d = (d + 3) & 3;
      else if (!isTeam(vx + RX[d], vy + RY[d])) d = (d + 1) & 3;
      // Back at the cell: at a group's start?
      const ox = vx - cx, oy = vy - cy;
      if ((ox === 0 || ox === 1) && (oy === 0 || oy === 1)) {
        const g = starts.findIndex((k) => k === d && CORNER_X[k] === ox && CORNER_Y[k] === oy);
        if (g >= 0) {
          done = g;
          s++;
          break;
        }
      }
    }
    Object.assign(t, { vx, vy, d, area, edges, count, next: done });
    return s;
  };

  // Groups whose walks meet are the same ground: one class per piece of ground.
  const parent = traces.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  let total = 0;
  /** When only one class was left open with no outside found: the steps taken by then. */
  let lastFrom = -1;
  for (;;) {
    for (let i = 0; i < traces.length; i++) {
      if (traces[i].next >= 0) continue;
      total += walk(traces[i], SLICE);
      if (traces[i].next >= 0) parent[find(i)] = find(traces[i].next);
    }
    const classes = new Map<number, { open: boolean; area: number }>();
    for (let i = 0; i < traces.length; i++) {
      const r = find(i);
      const c = classes.get(r) ?? { open: false, area: 0 };
      c.open ||= traces[i].next < 0;
      c.area += traces[i].area;
      classes.set(r, c);
    }
    if (classes.size === 1) return []; // all the same ground: nothing new is cut off
    const stillOpen = [...classes.values()].filter((c) => c.open).length;
    if (stillOpen === 0) break;
    if (total > TRACE_MAX) break;
    if (stillOpen === 1) {
      // Only one piece of ground is outside the team's land. Once it is found, the last open class
      // is surrounded too and is followed to its end; if not, it is most likely the outside.
      const outsideFound = [...classes.values()].some((c) => !c.open && c.area > 0);
      if (!outsideFound) {
        if (lastFrom < 0) lastFrom = total;
        if (total - lastFrom > Math.max(LAST_MIN, 4 * lastFrom)) break;
      }
    }
  }

  // Each finished class is one edge all the way round. Going round with the open ground on the left,
  // a negative sum means the ground is inside: what it surrounds, row by row, is filled in.
  const holes: { spans: Span[]; size: number }[] = [];
  const members = new Map<number, number[]>();
  for (let i = 0; i < traces.length; i++) {
    const r = find(i);
    members.set(r, [...(members.get(r) ?? []), i]);
  }
  for (const list of members.values()) {
    if (list.some((i) => traces[i].next < 0)) continue;
    if (list.reduce((a, i) => a + traces[i].area, 0) >= 0) continue;
    const edges = new Float64Array(list.reduce((a, i) => a + traces[i].count, 0));
    let at = 0;
    for (const i of list) {
      edges.set(traces[i].edges.subarray(0, traces[i].count), at);
      at += traces[i].count;
    }
    edges.sort();
    const spans: Span[] = [];
    let size = 0;
    // Along each row the edges come in pairs: the cells from one to the next are inside.
    for (let k = 0; k + 1 < edges.length; k += 2) {
      const y = Math.floor(edges[k] / ROW);
      const x0 = edges[k] - y * ROW;
      const x1 = edges[k + 1] - y * ROW - 1;
      if (x1 >= x0) {
        spans.push([y, x0, x1]);
        size += x1 - x0 + 1;
      }
    }
    holes.push({ spans, size });
  }
  return holes;
}

/** Rows of cells, for quick look-ups: for each row, x0, x1 pairs in order. */
export type SpanIndex = Map<number, number[]>;

export function spanIndex(spans: Span[]): SpanIndex {
  const rows: SpanIndex = new Map();
  for (const [y, x0, x1] of spans) {
    const list = rows.get(y);
    if (list) list.push(x0, x1);
    else rows.set(y, [x0, x1]);
  }
  for (const list of rows.values()) {
    if (list.length <= 2) continue;
    const pairs: [number, number][] = [];
    for (let k = 0; k < list.length; k += 2) pairs.push([list[k], list[k + 1]]);
    pairs.sort((a, b) => a[0] - b[0]);
    list.length = 0;
    for (const [a, b] of pairs) list.push(a, b);
  }
  return rows;
}

export function inSpans(rows: SpanIndex, x: number, y: number): boolean {
  const list = rows.get(y);
  if (!list) return false;
  // Binary search for the last run starting at or before x.
  let lo = 0, hi = list.length / 2 - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid * 2] <= x) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found >= 0 && x <= list[found * 2 + 1];
}
