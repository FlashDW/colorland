import type { Counts } from './levels.js';

/** The two shared canvases: anything-goes free drawing, and red-vs-blue competition. */
export type CanvasId = 'free' | 'battle';
export const CANVASES: CanvasId[] = ['free', 'battle'];
export const isCanvasId = (v: unknown): v is CanvasId => v === 'free' || v === 'battle';

export type Team = 'red' | 'blue';
export const TEAM_COLORS: Record<Team, number> = { red: 0xe53935, blue: 0x1e6fe5 };
export const TEAM_NAMES: Record<Team, string> = { red: 'Red', blue: 'Blue' };

/** A pixel's colour in live updates and the time-lapse when it has been erased (unpainted again). */
export const ERASED = -1;
/** The "colour" of an eraser stroke in a Free-draw draft. */
export const ERASE = 'erase';

export interface PixelDTO {
  x: number;
  y: number;
  /** 0xRRGGBB, or ERASED. */
  color: number;
  /** Who painted it; null when they hide their name (or it has been erased). */
  owner: string | null;
  team?: Team | null;
  t: number;
}

export interface CanvasStats {
  owned: number;
  rank: number;
}

/** Paint charges on one canvas (see shared/charges.ts). */
export interface Charges {
  count: number;
  max: number;
  /** One comes back this often (ms). */
  everyMs: number;
  /** Until the next one comes back (ms, counted from when this was sent); null when full. */
  nextInMs: number | null;
}

export interface PlayerStats {
  username: string;
  team: Team;
  free: CanvasStats;
  battle: CanvasStats;
  /** 1 to 6 (see shared/levels.ts): the higher, the bigger the square you can paint in. */
  level: number;
  /**
   * What you have done, counted for achievements, from which your XP and level follow (see
   * shared/levels.ts). Only present for your own account.
   */
  progress?: Counts;
  /** Only present for your own account. */
  hasPassword?: boolean;
  /** Your paint charges on each canvas. Only present for your own account. */
  charges?: Record<CanvasId, Charges>;
  /** Other players see your pixels without your name. Only present for your own account. */
  hideName?: boolean;
}

export interface LeaderboardEntry {
  username: string;
  team: Team;
  value: number;
}

/** Leaderboard areas: your neighbourhood, city, country, or the whole world. */
export type BoardScope = 'hood' | 'city' | 'country' | 'world';
export const BOARD_SCOPES: BoardScope[] = ['hood', 'city', 'country', 'world'];
/** Leaderboard time frames: pixels owned now that were painted in the past day, week, … */
export type Period = 'day' | 'week' | 'month' | 'year' | 'all';
export const PERIODS: Period[] = ['day', 'week', 'month', 'year', 'all'];
export const PERIOD_MS: Record<Period, number> = {
  day: 24 * 3600_000,
  week: 7 * 24 * 3600_000,
  month: 30 * 24 * 3600_000,
  year: 365 * 24 * 3600_000,
  all: 0,
};

export interface Leaderboard {
  canvas: CanvasId;
  scope: BoardScope;
  period: Period;
  /** The top players: pixels they own right now (painted within the period). */
  entries: LeaderboardEntry[];
  teams: Record<Team, number>;
  /** World, all time: registered players. Otherwise: players with pixels on this board. */
  players: number;
  /** The asking player's own place (rank null: not on this board). */
  you?: { rank: number | null; value: number };
  /**
   * The area ranked (not for the world). `status` explains a missing area: the OpenStreetMap
   * lookup is still running, failed, found nothing here ('ready'), or is turned off.
   */
  area?: {
    /** Neighbourhood: OpenStreetMap id ("r123"); city: a number; country: its ISO code ("fr"). */
    id: string | null;
    name: string;
    kind: string;
    status?: 'ready' | 'pending' | 'failed' | 'off';
    /** [west, south, east, north], when the area's outline is known. */
    bbox?: [number, number, number, number];
  };
}

/** Areas that can be drawn on the map and picked: every scope but the world. */
export type AreaScope = Exclude<BoardScope, 'world'>;

/** The areas of one kind in a map view, for drawing their borders (GET /api/areas). */
export interface AreaMap {
  canvas: CanvasId;
  scope: AreaScope;
  period: Period;
  /**
   * Neighbourhoods or cities in view (countries ship with the game). `geometry` is left out for
   * areas the client said it already has.
   */
  areas: {
    id: string;
    name: string;
    kind: string;
    bbox: [number, number, number, number];
    geometry?: GeoJSON.Polygon | GeoJSON.MultiPolygon;
  }[];
  /** Competition canvas: pixels per team in each area (by id), for colouring it by the winner. */
  scores: Record<string, Record<Team, number>>;
  /** Lookups for this view are still running: ask again shortly. */
  pending?: boolean;
  /** Some of this view could not be looked up just now (the map data server is busy); retried later. */
  failed?: boolean;
  /** The view is too large to show these borders. */
  zoomIn?: boolean;
}

export interface ServerConfig {
  gridLevel: number;
  chunkSize: number;
  overviewMaxZoom: number;
  devLocationAllowed: boolean;
  maxAccuracyMeters: number;
  /** Half-width, in cells, of the "nearby" leaderboard area. */
  nearbyRadius: number;
}

export interface AuthResult {
  token: string;
  username: string;
  team: Team;
}

export interface LocationPayload {
  lat: number;
  lng: number;
  accuracy: number;
  simulated?: boolean;
}

export type LocationStatus =
  | { ok: true; x: number; y: number }
  | { ok: false; reason: string };

export interface PaintRequest {
  canvas: CanvasId;
  x: number;
  y: number;
  color: string | number;
}

export type PaintResult =
  | { ok: true; changed: boolean; pixel: PixelDTO; stats: PlayerStats }
  | { ok: false; error: string; /** Set when you are out of paint. */ charges?: Charges };

/** One pixel of a draft being painted (colour as '#rrggbb', or ERASE to make it unpainted again). */
export interface DraftPixel {
  x: number;
  y: number;
  color: string;
}

/**
 * Answer to 'paintMany' (painting a whole draft). Every pixel goes through the same checks as a
 * single paint, in order: `pixels` are the ones now painted (or already yours in that colour),
 * `changed` how many of them used paint, and `failed` the ones left over and why.
 */
export type PaintManyResult =
  | {
      ok: true;
      pixels: PixelDTO[];
      changed: number;
      failed: { x: number; y: number; error: string }[];
      stats: PlayerStats;
    }
  | { ok: false; error: string };

/** One historical edit for time-lapse replay: [x, y, color, time]. */
export type EditTuple = [number, number, number, number];
