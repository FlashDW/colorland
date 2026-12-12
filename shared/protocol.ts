/** The two shared canvases: anything-goes free drawing, and red-vs-blue competition. */
export type CanvasId = 'free' | 'battle';
export const CANVASES: CanvasId[] = ['free', 'battle'];
export const isCanvasId = (v: unknown): v is CanvasId => v === 'free' || v === 'battle';

export type Team = 'red' | 'blue';
export const TEAM_COLORS: Record<Team, number> = { red: 0xe53935, blue: 0x1e6fe5 };
export const TEAM_NAMES: Record<Team, string> = { red: 'Red', blue: 'Blue' };

export interface PixelDTO {
  x: number;
  y: number;
  color: number;
  owner: string | null;
  team?: Team | null;
  t: number;
}

export interface CanvasStats {
  owned: number;
  rank: number;
}

export interface PlayerStats {
  username: string;
  team: Team;
  free: CanvasStats;
  battle: CanvasStats;
  /** Only present for your own account. */
  hasPassword?: boolean;
}

export interface LeaderboardEntry {
  username: string;
  team: Team;
  value: number;
}

export interface Leaderboard {
  canvas: CanvasId;
  scope: 'world' | 'nearby';
  entries: LeaderboardEntry[];
  teams: Record<Team, number>;
  /** Registered players (world) or players with pixels in the area (nearby). */
  players: number;
  /** Nearby only: the neighbourhood (or fallback radius) the board covers. */
  /**
   * The area ranked. `status` explains a radius fallback: the OpenStreetMap lookup is still running,
   * failed, found no boundary containing you ('ready'), or is turned off.
   */
  area?: { id: string | null; name: string; kind: string; status?: 'ready' | 'pending' | 'failed' | 'off' };
  /** Nearby only: faint neighbourhood borders to draw while the board is open. */
  borders?: GeoJSON.FeatureCollection;
}

export interface ServerConfig {
  gridLevel: number;
  chunkSize: number;
  overviewMaxZoom: number;
  devLocationAllowed: boolean;
  maxAccuracyMeters: number;
  /** Players may paint cells within this many cells of their own (3 → a 7×7 block). */
  reachRadius: number;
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
  | { ok: false; error: string };

/** One historical edit for time-lapse replay: [x, y, color, time]. */
export type EditTuple = [number, number, number, number];
