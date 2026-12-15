/**
 * The tutorial's demo, played on the real map around you with the time-lapse's machinery: a walk
 * round a block that cuts through another team's pixels, then closes and floods in. Nothing here
 * is sent to the server.
 */
import type { Cell } from '../../shared/grid';
import { TEAM_COLORS, type EditTuple, type Team } from '../../shared/protocol';
import { FILL_SETTLE_MS, cellsToSpans, type ReplayFill, type ReplayPlan } from '../../shared/replay';

/** The walk from where you stand, as legs of [dx, dy, pixels] (y grows southwards): round a block, with a jog. */
const LEGS: [number, number, number][] = [
  [0, -1, 9],
  [1, 0, 5],
  [0, -1, 2],
  [1, 0, 9],
  [0, 1, 11],
  [-1, 0, 13],
];
/** Another team's patch on the walk's east side, row by row: [dy, first dx, last dx]. */
const RIVAL_ROWS: [number, number, number][] = [
  [-7, 13, 16],
  [-6, 12, 17],
  [-5, 11, 18],
  [-4, 11, 18],
  [-3, 12, 17],
  [-2, 13, 16],
];
/** Pauses and paces (ms). */
const START_MS = 700;
const STEP_MS = 85;
/** Pixels taken from the other team go slower, so you can see them change. */
const TAKE_MS = 260;
const FLOOD_MS = 1000;

/** A stretch of the demo's clock one tutorial step plays: from `from` to `to` (ms). */
export interface DemoPart {
  from: number;
  to: number;
}

export interface DemoScene {
  plan: ReplayPlan;
  /** The cells the demo covers (for fitting the map to it). */
  box: { x0: number; y0: number; x1: number; y1: number };
  parts: { you: DemoPart; move: DemoPart; take: DemoPart; loop: DemoPart };
  /** Where you are at a time: a cell position (cell + 0.5 is a pixel's middle), the way you face, and whether drawing. */
  walker(ms: number): { x: number; y: number; heading: number | null; drawing: boolean };
  /** When the loop closes and starts flooding in, and when it has. */
  closeAt: number;
  floodedAt: number;
  /** Pixels the loop fills in, and pixels taken from the other team along the way (trail and loop). */
  filled: number;
  taken: number;
  /** The middle of the other team's patch outside the loop, and of the loop (cell positions). */
  rivalLabel: { x: number; y: number };
  loopLabel: { x: number; y: number };
}

/** Builds the demo for someone on `team` standing on `at`, with `rival`'s pixels nearby. */
export function demoScene(at: Cell, team: Team, rival: Team): DemoScene {
  const key = (x: number, y: number) => `${x},${y}`;
  const rivalCells = new Set<string>();
  const edits: EditTuple[] = [];
  const times: number[] = [];
  for (const [dy, a, b] of RIVAL_ROWS) {
    for (let dx = a; dx <= b; dx++) {
      rivalCells.add(key(dx, dy));
      edits.push([at.x + dx, at.y + dy, TEAM_COLORS[rival], 0]);
      times.push(0);
    }
  }

  // The trail: one pixel at a time, from where you stand.
  const path: [number, number][] = [[0, 0]];
  for (const [dx, dy, n] of LEGS) {
    for (let i = 0; i < n; i++) {
      const [x, y] = path[path.length - 1];
      path.push([x + dx, y + dy]);
    }
  }
  const trailTimes: number[] = [];
  let t = START_MS;
  let taken = 0;
  path.forEach(([x, y], i) => {
    const take = rivalCells.has(key(x, y));
    if (i > 0) t += take ? TAKE_MS : STEP_MS;
    if (take) taken++;
    trailTimes.push(t);
    edits.push([at.x + x, at.y + y, TEAM_COLORS[team], t]);
    times.push(t);
  });
  // The last step is back onto where it started: the loop closes there.
  const closeAt = t + STEP_MS;

  // Inside the loop: whatever the outside cannot reach without crossing the trail.
  const trail = new Set(path.map(([x, y]) => key(x, y)));
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of path) {
    x0 = Math.min(x0, x - 1); x1 = Math.max(x1, x + 1);
    y0 = Math.min(y0, y - 1); y1 = Math.max(y1, y + 1);
  }
  const outside = new Set<string>([key(x0, y0)]);
  const queue: [number, number][] = [[x0, y0]];
  while (queue.length) {
    const [x, y] = queue.pop()!;
    for (const [nx, ny] of [[x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]]) {
      const k = key(nx, ny);
      if (nx < x0 || nx > x1 || ny < y0 || ny > y1 || outside.has(k) || trail.has(k)) continue;
      outside.add(k);
      queue.push([nx, ny]);
    }
  }
  const inside: [number, number][] = [];
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (!outside.has(key(x, y)) && !trail.has(key(x, y))) inside.push([x, y]);
  for (const [x, y] of inside) if (rivalCells.has(key(x, y))) taken++;

  const floodedAt = closeAt + FLOOD_MS;
  const start = edits.length;
  for (const [x, y] of inside) {
    edits.push([at.x + x, at.y + y, TEAM_COLORS[team], closeAt, 1]);
    times.push(floodedAt);
  }
  const fill: ReplayFill = {
    start,
    end: edits.length,
    color: TEAM_COLORS[team],
    origin: [at.x + 0.5, at.y + 0.5],
    spans: cellsToSpans(inside.map(([x, y]) => [at.x + x, at.y + y])),
    at: closeAt,
    ms: FLOOD_MS,
  };
  const total = floodedAt + FILL_SETTLE_MS;
  const plan: ReplayPlan = {
    edits,
    fills: [fill],
    total,
    countAt(ms) {
      // How many edits are on the map: the first whose time is still to come.
      let lo = 0, hi = times.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (times[mid] <= ms) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    },
    fillAt: (ms) => (ms >= fill.at && ms < fill.at + fill.ms ? fill : null),
  };

  /** The time the trail reaches path[i]. */
  const reach = (i: number) => trailTimes[i];
  const firstTaken = path.findIndex(([x, y]) => rivalCells.has(key(x, y)));
  let lastTaken = firstTaken;
  while (lastTaken + 1 < path.length && rivalCells.has(key(...path[lastTaken + 1]))) lastTaken++;
  const moveEnd = reach(firstTaken - 1) + 1;
  // Past the patch, to the corner, so the walk carries on home in the last part.
  const corner = path.findIndex(([x, y], i) => i > lastTaken && path[i + 1] && path[i + 1][1] === y && path[i + 1][0] !== x);
  const takeEnd = reach(corner) + 1;

  const headingOf = (a: [number, number], b: [number, number]) =>
    b[0] > a[0] ? 90 : b[0] < a[0] ? 270 : b[1] > a[1] ? 180 : 0;
  const route = [...path, path[0]];
  const routeTimes = [...trailTimes, closeAt];
  const walker = (ms: number) => {
    if (ms < START_MS) return { x: at.x + 0.5, y: at.y + 0.5, heading: null, drawing: ms > 0 };
    if (ms >= closeAt) return { x: at.x + 0.5, y: at.y + 0.5, heading: 270, drawing: true };
    let i = 0;
    while (i + 1 < routeTimes.length && routeTimes[i + 1] <= ms) i++;
    const a = route[i], b = route[i + 1];
    const f = Math.min(1, (ms - routeTimes[i]) / (routeTimes[i + 1] - routeTimes[i]));
    return {
      x: at.x + a[0] + (b[0] - a[0]) * f + 0.5,
      y: at.y + a[1] + (b[1] - a[1]) * f + 0.5,
      heading: headingOf(a, b),
      drawing: true,
    };
  };

  // (The rival's patch reaches past the loop's box, where the flood above doesn't go: outside is
  // whatever is neither in the loop nor on the trail.)
  const inLoop = new Set(inside.map(([x, y]) => key(x, y)));
  const rivalOut = [...rivalCells]
    .filter((k) => !inLoop.has(k) && !trail.has(k))
    .map((k) => k.split(',').map(Number));
  const mid = (cells: number[][]) => ({
    x: at.x + cells.reduce((s, c) => s + c[0], 0) / cells.length + 0.5,
    y: at.y + cells.reduce((s, c) => s + c[1], 0) / cells.length + 0.5,
  });
  let rx1 = -Infinity;
  for (const [, , b] of RIVAL_ROWS) rx1 = Math.max(rx1, b);
  return {
    plan,
    box: { x0: at.x + x0, y0: at.y + y0, x1: at.x + Math.max(x1, rx1 + 1), y1: at.y + y1 },
    parts: {
      you: { from: 0, to: 0 },
      move: { from: 0, to: moveEnd },
      take: { from: moveEnd, to: takeEnd },
      loop: { from: takeEnd, to: total },
    },
    walker,
    closeAt,
    floodedAt,
    filled: inside.length,
    taken,
    rivalLabel: mid(rivalOut),
    loopLabel: mid(inside),
  };
}
