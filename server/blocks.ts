/**
 * How the map is stored: in blocks of 64 × 64 pixels, one database row each (blocks nobody has
 * drawn in are not stored at all). A block holds, for every pixel, which team holds it, who drew
 * it and the minute they did, run-length encoded: a stretch of pixels that are alike is stored
 * once. A filled-in area takes a few bytes per block, a trail a few bytes per pixel.
 *
 * Encoding (format 1): a format byte, then runs that together cover the block's 4096 pixels row
 * by row. Each run: varint (length - 1), then a byte with the team code (0: not drawn, 1–4) in
 * bits 0–2, bit 3 set if the holder differs from the previous drawn run's (then a varint player
 * id follows) and bit 4 set if the minute differs (then a zigzag varint of the difference follows).
 */
export const BLOCK_SHIFT = 6;
export const BLOCK = 1 << BLOCK_SHIFT;
export const BLOCK_PIXELS = BLOCK * BLOCK;
/** Block ids: by * BLOCK_ROW + bx (room for any grid level up to 30). */
export const BLOCK_ROW = 2 ** 24;
const FORMAT = 1;

export const blockId = (bx: number, by: number) => by * BLOCK_ROW + bx;
export const blockXY = (id: number) => ({ bx: id % BLOCK_ROW, by: Math.floor(id / BLOCK_ROW) });
/** A pixel's place in its block (row by row). */
export const pixelIndex = (x: number, y: number) => ((y & (BLOCK - 1)) << BLOCK_SHIFT) | (x & (BLOCK - 1));

/** A block decoded: for every pixel (row by row), its team code (0: not drawn), holder and minute. */
export interface BlockPixels {
  team: Uint8Array;
  owner: Uint32Array;
  minute: Uint32Array;
}

export const emptyBlock = (): BlockPixels => ({
  team: new Uint8Array(BLOCK_PIXELS),
  owner: new Uint32Array(BLOCK_PIXELS),
  minute: new Uint32Array(BLOCK_PIXELS),
});

/** What is kept next to a block's pixels, so zoomed-out views need not decode them. */
export interface BlockSummary {
  /** Pixels drawn. */
  n: number;
  /** Sums of their x and y within the block (for the heat map's average position). */
  sx: number;
  sy: number;
  /** The team and minute of the newest pixel. */
  lastTeam: number;
  lastAt: number;
}

// ---------- varints ----------
export class Writer {
  private buf = new Uint8Array(256);
  length = 0;
  byte(b: number) {
    if (this.length === this.buf.length) {
      const bigger = new Uint8Array(this.buf.length * 2);
      bigger.set(this.buf);
      this.buf = bigger;
    }
    this.buf[this.length++] = b;
  }
  /** A whole number from 0 up to 2^53. */
  varint(v: number) {
    while (v >= 128) {
      this.byte((v % 128) | 128);
      v = Math.floor(v / 128);
    }
    this.byte(v);
  }
  /** Any whole number (small ones, positive or negative, take few bytes). */
  svarint(v: number) {
    this.varint(v >= 0 ? v * 2 : -v * 2 - 1);
  }
  bytes(): Uint8Array {
    return this.buf.slice(0, this.length);
  }
}

export class Reader {
  pos = 0;
  constructor(private buf: Uint8Array) {}
  get done() {
    return this.pos >= this.buf.length;
  }
  byte() {
    if (this.pos >= this.buf.length) throw new Error('Truncated data');
    return this.buf[this.pos++];
  }
  varint() {
    let v = 0;
    let scale = 1;
    for (;;) {
      const b = this.byte();
      v += (b & 127) * scale;
      if (b < 128) return v;
      scale *= 128;
    }
  }
  svarint() {
    const v = this.varint();
    return v % 2 ? -(v + 1) / 2 : v / 2;
  }
}

// ---------- blocks ----------
/** Encodes a block, with its summary. */
export function encodeBlock(b: BlockPixels): { data: Uint8Array } & BlockSummary {
  const w = new Writer();
  w.byte(FORMAT);
  let prevOwner = 0;
  let prevMinute = 0;
  let n = 0, sx = 0, sy = 0, lastTeam = 0, lastAt = 0;
  for (let i = 0; i < BLOCK_PIXELS; ) {
    const t = b.team[i];
    let j = i + 1;
    if (t === 0) {
      while (j < BLOCK_PIXELS && b.team[j] === 0) j++;
      w.varint(j - i - 1);
      w.byte(0);
    } else {
      const o = b.owner[i];
      const m = b.minute[i];
      while (j < BLOCK_PIXELS && b.team[j] === t && b.owner[j] === o && b.minute[j] === m) j++;
      w.varint(j - i - 1);
      const newOwner = o !== prevOwner;
      const newMinute = m !== prevMinute;
      w.byte(t | (newOwner ? 8 : 0) | (newMinute ? 16 : 0));
      if (newOwner) w.varint(o);
      if (newMinute) w.svarint(m - prevMinute);
      prevOwner = o;
      prevMinute = m;
      for (let k = i; k < j; k++) {
        sx += k & (BLOCK - 1);
        sy += k >> BLOCK_SHIFT;
      }
      n += j - i;
      if (m >= lastAt) [lastTeam, lastAt] = [t, m];
    }
    i = j;
  }
  return { data: w.bytes(), n, sx, sy, lastTeam, lastAt };
}

/**
 * Calls `run` for each run of alike pixels in an encoded block, in order: where it starts (index
 * row by row), how long it is, and its team code (0: not drawn), holder and minute.
 */
export function eachRun(
  data: Uint8Array,
  run: (start: number, length: number, team: number, owner: number, minute: number) => void,
) {
  const r = new Reader(data);
  if (r.byte() !== FORMAT) throw new Error('Unknown block format');
  let owner = 0;
  let minute = 0;
  let i = 0;
  while (i < BLOCK_PIXELS) {
    const length = r.varint() + 1;
    const h = r.byte();
    const team = h & 7;
    if (team) {
      if (h & 8) owner = r.varint();
      if (h & 16) minute += r.svarint();
    }
    if (i + length > BLOCK_PIXELS) throw new Error('Corrupt block');
    run(i, length, team, team ? owner : 0, team ? minute : 0);
    i += length;
  }
}

export function decodeBlock(data: Uint8Array): BlockPixels {
  const b = emptyBlock();
  eachRun(data, (start, length, team, owner, minute) => {
    if (!team) return;
    const end = start + length;
    b.team.fill(team, start, end);
    b.owner.fill(owner, start, end);
    b.minute.fill(minute, start, end);
  });
  return b;
}
