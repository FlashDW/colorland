/** Chunk pixels as runs (see ChunkRuns in protocol.ts), for the server and the map. */
import { CHUNK_SIZE } from './grid.js';

export const CHUNK_PIXELS = CHUNK_SIZE * CHUNK_SIZE;

/** The runs of drawn pixels in a chunk's team codes (row by row, CHUNK_SIZE² of them). */
export function teamRuns(teams: Uint8Array): number[] {
  const runs: number[] = [];
  for (let i = 0; i < teams.length; ) {
    const t = teams[i];
    let j = i + 1;
    while (j < teams.length && teams[j] === t) j++;
    if (t) runs.push(i, j - i, t);
    i = j;
  }
  return runs;
}

/** Runs from pixels at chunk positions (in any order, each once): consecutive alike ones are joined. */
export function runsOf(pixels: { i: number; team: number }[]): number[] {
  const sorted = [...pixels].sort((a, b) => a.i - b.i);
  const runs: number[] = [];
  for (const p of sorted) {
    const k = runs.length - 3;
    if (k >= 0 && runs[k + 2] === p.team && runs[k] + runs[k + 1] === p.i) runs[k + 1]++;
    else runs.push(p.i, 1, p.team);
  }
  return runs;
}

/** Runs [start, length, …] of chunk positions (in any order, each once): consecutive ones are joined. */
export function spansOf(positions: number[]): number[] {
  const sorted = [...positions].sort((a, b) => a - b);
  const out: number[] = [];
  for (const i of sorted) {
    const k = out.length - 2;
    if (k >= 0 && out[k] + out[k + 1] === i) out[k + 1]++;
    else out.push(i, 1);
  }
  return out;
}

/** Makes pixels undrawn: runs [start, length, …] (see spansOf). Returns false if they don't fit in a chunk. */
export function clearRuns(teams: Uint8Array, cleared: unknown): boolean {
  if (!Array.isArray(cleared) || cleared.length % 2) return false;
  for (let k = 0; k < cleared.length; k += 2) {
    const [start, length] = [cleared[k], cleared[k + 1]];
    if (!Number.isInteger(start) || !Number.isInteger(length) || start < 0 || length < 1 || start + length > teams.length) return false;
  }
  for (let k = 0; k < cleared.length; k += 2) teams.fill(0, cleared[k], cleared[k] + cleared[k + 1]);
  return true;
}

/** Writes runs into a chunk's team codes. Returns false if they don't fit in a chunk. */
export function applyRuns(teams: Uint8Array, runs: unknown): boolean {
  if (!Array.isArray(runs) || runs.length % 3) return false;
  for (let k = 0; k < runs.length; k += 3) {
    const [start, length, team] = [runs[k], runs[k + 1], runs[k + 2]];
    if (!Number.isInteger(start) || !Number.isInteger(length) || !Number.isInteger(team)) return false;
    if (start < 0 || length < 1 || start + length > teams.length || team < 1 || team > 4) return false;
    teams.fill(team, start, start + length);
  }
  return true;
}

/**
 * The drawn pixels of a chunk as few rectangles: [x, y, width, height, team code] each. Runs
 * along rows are joined with identical runs in the rows below, so a filled-in area is one
 * rectangle rather than thousands of squares.
 */
export function chunkRects(teams: Uint8Array, size = CHUNK_SIZE): [number, number, number, number, number][] {
  const out: [number, number, number, number, number][] = [];
  let above = new Map<number, number>();
  for (let y = 0; y < size; y++) {
    const here = new Map<number, number>();
    const row = y * size;
    for (let x = 0; x < size; ) {
      const t = teams[row + x];
      if (!t) {
        x++;
        continue;
      }
      let e = x + 1;
      while (e < size && teams[row + e] === t) e++;
      const key = (x * (size + 1) + e) * 8 + t;
      const k = above.get(key);
      if (k !== undefined) {
        out[k][3]++;
        here.set(key, k);
      } else {
        here.set(key, out.length);
        out.push([x, y, e - x, 1, t]);
      }
      x = e;
    }
    above = here;
  }
  return out;
}
