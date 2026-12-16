import type { Counts } from './levels.js';

/** The four teams. Every player is on one: the team with the fewest players when they make their account. */
export type Team = 'red' | 'blue' | 'green' | 'yellow';
export const TEAMS: Team[] = ['red', 'blue', 'green', 'yellow'];
export const isTeam = (v: unknown): v is Team => TEAMS.includes(v as Team);
export const TEAM_COLORS: Record<Team, number> = { red: 0xe53935, blue: 0x1e6fe5, green: 0x2e9d48, yellow: 0xf2c200 };
export const TEAM_NAMES: Record<Team, string> = { red: 'Red', blue: 'Blue', green: 'Green', yellow: 'Yellow' };
/** Teams as stored and sent compactly: 1–4 (0: not drawn). */
export const TEAM_CODE: Record<Team, number> = { red: 1, blue: 2, green: 3, yellow: 4 };
export const teamOfCode = (code: number): Team | undefined => TEAMS[code - 1];
/** A count for every team, all 0. */
export const noTeams = (): Record<Team, number> => ({ red: 0, blue: 0, green: 0, yellow: 0 });

/**
 * A pixel on the map: which team holds it, and since when. Who drew it is never sent to anyone
 * (the leaderboards count it for them).
 */
export interface PixelDTO {
  x: number;
  y: number;
  team: Team;
  t: number;
}

export interface PlayerStats {
  username: string;
  team: Team;
  /** Pixels this player holds right now, and their place among everyone. */
  owned: number;
  rank: number;
  /** 1 to 6 (see shared/levels.ts), from the XP of the achievements earned. */
  level: number;
  /**
   * What you have done, counted for achievements, from which your XP and level follow (see
   * shared/levels.ts). Only present for your own account.
   */
  progress?: Counts;
  /** How you can sign in to your account: only present for your own. */
  account?: Account;
  /** Your account may set its location by hand (LOCATION_TESTERS): only present, and true, if so. */
  canSetLocation?: true;
  /** You look after the game (ADMINS, or the owner): reports, renaming and removing players. */
  isAdmin?: true;
}

/** Why a player is reported: an offensive username, cheating (a faked location), or something else. */
export type ReportReason = 'name' | 'cheating' | 'other';

/** A player others have reported, with their reports (newest first), for whoever looks after the game. */
export interface ReportedPlayer {
  username: string;
  team: Team;
  reports: { reason: ReportReason; note: string; at: number; by: string }[];
}

export interface LeaderboardEntry {
  username: string;
  team: Team;
  value: number;
}

/** Leaderboard areas: your neighbourhood, city, country, or the whole world. */
export type BoardScope = 'hood' | 'city' | 'country' | 'world';
export const BOARD_SCOPES: BoardScope[] = ['hood', 'city', 'country', 'world'];
/** Leaderboard time frames: pixels held now that were drawn in the past day, week, … */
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
  scope: BoardScope;
  period: Period;
  /** The top players: pixels they hold right now (drawn within the period). */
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
  /** Pixels per team in each area (by id), for coloring it by the team that holds the most. */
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
  /**
   * Ways to sign in that are set up on this server: email (confirming addresses, logging in with
   * them, resetting passwords), and the client ids for Google and Apple sign-in (null: off).
   */
  signIn: { email: boolean; google: string | null; apple: string | null };
  /**
   * The iPhone app: the oldest version that still works with this server (an older one asks the
   * player to update instead of starting the game; null: every version plays), and the app's App
   * Store page, for the button to it (null: not given).
   */
  app: { minVersion: string | null; storeUrl: string | null };
}

/** An app version as on the App Store: one to three numbers with dots between, like 1.0 or 1.2.3. */
export const APP_VERSION_RE = /^\d{1,6}(\.\d{1,6}){0,2}$/;

/**
 * Whether app version `version` comes before `min` (1.2 before 1.10; 1.0 and 1.0.0 are the same).
 * If either can't be read, it doesn't: an app is never shut out by mistake.
 */
export function versionBefore(version: string, min: string): boolean {
  if (!APP_VERSION_RE.test(version) || !APP_VERSION_RE.test(min)) return false;
  const a = version.split('.').map(Number);
  const b = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d < 0;
  }
  return false;
}

export interface AuthResult {
  token: string;
  username: string;
  team: Team;
  /** A new account was made (signing in with Google or Apple for the first time). */
  created?: boolean;
}

/** Ways to sign in besides a username and password. */
export type LoginProvider = 'google' | 'apple';

/** How a player can sign in to their account (shown to them only). */
export interface Account {
  hasPassword: boolean;
  /** The confirmed email: for logging in with it and resetting a forgotten password. */
  email: string | null;
  /** An address a confirmation link was sent to, not confirmed yet. */
  pendingEmail: string | null;
  /** Google and Apple accounts that open this one. */
  logins: LoginProvider[];
}

/**
 * Answer to signing in with Google or Apple: signed in, or (the first time) a username to pick:
 * finish with the ticket (for 15 minutes).
 */
export type SignInReply = AuthResult | { needsName: true; ticket: string; suggestion: string; email: string | null };

export interface LocationPayload {
  lat: number;
  lng: number;
  accuracy: number;
  simulated?: boolean;
  /**
   * How long ago (ms) the device took this fix, for fixes sent late: held back while the connection
   * was down, or recorded by the iPhone app while it was in the background (up to LATE_FIX_MAX_MS
   * late). Missing: just now.
   */
  age?: number;
}

/**
 * Fixes sent late (held back while offline, or recorded with the phone locked) are still drawn when
 * they arrive up to this late: a day, for a walk with the phone locked and the app opened the next
 * morning.
 */
export const LATE_FIX_MAX_MS = 24 * 60 * 60_000;

/**
 * Where the iPhone app sends the walk it records while the phone is locked, as it goes (POST, with the
 * player's login as a bearer token): `{ trip, fixes }`, each fix a LocationPayload saying how late it
 * is. They are drawn at once, on the trip's trail, so other players see the walk as it happens. The
 * answer is a TripUploadReply.
 */
export const TRIP_UPLOAD_PATH = '/api/trip';
/** At most this many fixes in one upload. */
export const TRIP_UPLOAD_MAX = 500;
/** What an upload drew: each fix's DrawnStep, in order (those that could be drawn), for the page to count. */
export type TripUploadReply = { ok: true; drawn: DrawnStep[] } | { ok: false; error: string };

/** What one location update drew, while drawing is on. */
export interface DrawnStep {
  /** Pixels that turned your team's color (the trail and any loop filled in). */
  painted: number;
  /** Metres of trail added (0 when this fix started a new stretch, or could not be used). */
  meters: number;
  /** Loops closed by this move that surrounded something. */
  loops?: number;
  /** Of `painted`, the pixels inside closed loops. */
  filled?: number;
  /**
   * A big loop is being filled in the background: about how many pixels it covers. The player is
   * sent 'loopFilled' ({ filled }: how many turned their color) when it is done.
   */
  filling?: number;
  /** Of `loops`, how many are big ones being filled in the background (counted when done). */
  bigLoops?: number;
  /** Why this fix drew nothing (too imprecise), to show the player. */
  note?: string;
  /** The cells the trail went through on this move, in order: x, y, x, y… (for the trail highlight). */
  path?: number[];
  /** This move started a new stretch of trail (no line from the last one). */
  restart?: boolean;
}

export type LocationStatus =
  | { ok: true; x: number; y: number; drawn?: DrawnStep }
  | { ok: false; reason: string };

/** Answer to 'draw' (start or stop drawing). */
export type DrawStatus = { ok: true; drawing: boolean } | { ok: false; error: string };

/**
 * The drawn pixels of a chunk (CHUNK_SIZE² cells, see shared/grid.ts), for the map: flat runs
 * [start, length, team code, …] where start = y * CHUNK_SIZE + x within the chunk, running row by
 * row (a run can carry on into the next row). Pixels in no run are not drawn. Sent by
 * GET /api/chunks/:cx/:cy (every drawn pixel) and the live 'runs' event (pixels that changed).
 */
export interface ChunkRuns {
  cx: number;
  cy: number;
  runs: number[];
  /** Live updates only: pixels no longer drawn (an account was deleted), as [start, length, …]. */
  cleared?: number[];
}

/**
 * A loop was just closed and filled ('fill' event, to whoever watches its chunks and to the player
 * who closed it): what it filled, for the map to show it flooding in from where it closed. Sent
 * before the pixels themselves ('runs').
 */
export interface FillEvent {
  id: number;
  team: Team;
  /** The cell that closed the loop. */
  at: [x: number, y: number];
  /** Rows of cells filled: flat [y, x0, x1, …] (x1 included), each row `step` cells tall. */
  spans: number[];
  /** 1, or more for huge loops (only every step-th row is sent). */
  step: number;
  /** How many pixels it filled (about, for big loops). */
  count: number;
  /** Big loops fill in over a few seconds: 'fillDone' with the same id follows. */
  big: boolean;
  /** Only to the player who closed it. */
  mine?: true;
}

/**
 * One historical edit for time-lapse replay: [x, y, color, time], and a 1 at the end for the
 * pixels of a filled-in loop (all of a loop's pixels have the same time).
 */
export type EditTuple = [x: number, y: number, color: number, t: number, fill?: 1];
