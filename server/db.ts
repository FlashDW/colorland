/**
 * Persistence layer. All SQL lives here so the store can later be swapped for
 * PostgreSQL/PostGIS without touching game logic.
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { hashToken, newToken } from './auth.js';
import { STAT_KEYS, levelOf, xpOf, type Counts, type StatKey } from '../shared/levels.js';
import {
  TEAMS,
  TEAM_CODE,
  TEAM_COLORS,
  noTeams,
  teamOfCode,
  type EditTuple,
  type LeaderboardEntry,
  type LoginProvider,
  type PixelDTO,
  type PlayerStats,
  type Team,
  type ReportReason,
} from '../shared/protocol.js';
import { CHUNK_SIZE, type Cell, type Span } from '../shared/grid.js';
import { CHUNK_PIXELS, teamRuns } from '../shared/runs.js';
import {
  BLOCK,
  BLOCK_PIXELS,
  BLOCK_ROW,
  BLOCK_SHIFT,
  Reader,
  Writer,
  blockId,
  blockXY,
  decodeBlock,
  eachRun,
  emptyBlock,
  encodeBlock,
  pixelIndex,
  type BlockPixels,
} from './blocks.js';
import { PLACE_TILE_LEVEL } from './places.js';

export interface Player {
  id: number;
  username: string;
  team: Team;
}

export type { LoginProvider };
export type EmailLinkKind = 'confirm' | 'reset';

export interface StoredHood {
  id: string;
  name: string;
  kind: string;
  area: number;
  west: number;
  south: number;
  east: number;
  north: number;
  rings: string; // JSON: [lng, lat][][]
}

/** A report of a player, with both players' usernames. */
export interface ReportRow {
  player: string;
  team: Team;
  reporter: string;
  reason: ReportReason;
  note: string;
  at: number;
}

/** A pixel that changed hands: who held it before (null: nobody), and for which team. */
export interface Painted {
  pixel: PixelDTO;
  prevOwnerId: number | null;
  prevTeam: Team | null;
}

/**
 * 1: two canvases, teams, passwords. 2: session tokens stored hashed. 3: each pixel records the city
 * and country it is in (for city and country leaderboards). 4: one map, four teams, drawn by walking.
 * 5: the map is stored in compressed blocks of 64 × 64 pixels, leaderboards count pixels per ~1 km
 * tile and hour, and history is kept as strokes rather than a row per pixel.
 * Upgrading from 0–3 to 4 starts the game afresh: accounts and sign-ins are kept (each player is put
 * on a new random team), everything drawn and earned is erased, after a copy of the old database is
 * saved in "backups". Upgrading from 4 to 5 keeps everything: the pixels and their history are
 * converted (a copy of the database is saved in "backups" first).
 */
const SCHEMA_VERSION = 5;

/**
 * Raise this to clear the map once, the next time the server starts: every pixel, trail, filled
 * loop, leaderboard count, time-lapse stroke, level and achievement is erased. Accounts, teams,
 * signed-in devices and the looked-up places and borders stay. A copy of the database is saved in
 * "backups" first (and nothing is erased if it cannot be). The number done is kept in game_state.
 * 1: December 2026, clearing test drawing made with the location simulator.
 * 2: December 2026, a fresh map again, asked for by the game's owner.
 */
export const MAP_RESET = 2;
/** What a map reset erases. */
const MAP_TABLES = ['blocks', 'held', 'strokes', 'ownership', 'progress', 'progress_marks'];

/** Everything kept about a player, by table (see deletePlayer): each has a player_id column. */
const PLAYER_TABLES = ['sessions', 'held', 'strokes', 'ownership', 'progress', 'progress_marks', 'emails', 'logins', 'email_links', 'reports'];

const TEAM_CHECK = `CHECK (team IN (${TEAMS.map((t) => `'${t}'`).join(', ')}))`;
const PLAYERS = (name: string) => `
  CREATE TABLE IF NOT EXISTS ${name} (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT,
    team          TEXT NOT NULL ${TEAM_CHECK},
    created_at    INTEGER NOT NULL
  );`;
// One row per signed-in device. 'token' holds the SHA-256 of the device's token, never the token.
const SESSIONS = (name: string) => `
  CREATE TABLE IF NOT EXISTS ${name} (
    token      TEXT PRIMARY KEY,
    player_id  INTEGER NOT NULL REFERENCES players(id),
    created_at INTEGER NOT NULL
  );`;

const SCHEMA = `
  ${PLAYERS('players')}
  ${SESSIONS('sessions')}
  -- The map, in blocks of 64 × 64 pixels (id: by * 2^24 + bx); blocks nobody has drawn in are not
  -- stored. data: every pixel's team, who drew it (for leaderboards only, never shown on the map)
  -- and the minute they did, run-length encoded (see server/blocks.ts). n: pixels drawn; sx, sy:
  -- the sums of their x and y within the block (for the heat map); last_team, last_at: the team
  -- code and minute of the newest pixel (for zoomed-out tiles).
  CREATE TABLE IF NOT EXISTS blocks (
    id        INTEGER PRIMARY KEY,
    n         INTEGER NOT NULL,
    sx        INTEGER NOT NULL,
    sy        INTEGER NOT NULL,
    last_team INTEGER NOT NULL,
    last_at   INTEGER NOT NULL,
    data      BLOB NOT NULL
  );
  -- How many pixels each player holds in each ~1 km map tile (keyed as in place_tiles), by the hour
  -- they were drawn (hours since 1970; 0: over 400 days ago). For the leaderboards of cities,
  -- countries and time frames: the tile says which city and country, the hour which time frames.
  CREATE TABLE IF NOT EXISTS held (
    tile      TEXT NOT NULL,
    player_id INTEGER NOT NULL REFERENCES players(id),
    hour      INTEGER NOT NULL,
    n         INTEGER NOT NULL,
    PRIMARY KEY (tile, player_id, hour)
  ) WITHOUT ROWID;
  -- What was drawn, for time-lapse replay, per chunk of 256 × 256 pixels (cy * 2^24 + cx), in the
  -- order drawn. kind 0: pixels that changed team, in order, each with its time (a player's run of
  -- them in a chunk over a few minutes is one stroke); kind 1: the rows of a filled-in loop, all at
  -- time t. team: the team code. See recordCells and recordFill.
  CREATE TABLE IF NOT EXISTS strokes (
    id        INTEGER PRIMARY KEY,
    chunk     INTEGER NOT NULL,
    player_id INTEGER NOT NULL REFERENCES players(id),
    team      INTEGER NOT NULL,
    kind      INTEGER NOT NULL,
    t         INTEGER NOT NULL,
    data      BLOB NOT NULL
  );
  -- Pixels each player holds right now.
  CREATE TABLE IF NOT EXISTS ownership (
    player_id INTEGER PRIMARY KEY REFERENCES players(id),
    owned     INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID;
  -- Cached neighbourhood boundaries (from OpenStreetMap) for local leaderboards.
  CREATE TABLE IF NOT EXISTS neighbourhoods (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    kind       TEXT NOT NULL,
    area       REAL NOT NULL,
    west REAL NOT NULL, south REAL NOT NULL, east REAL NOT NULL, north REAL NOT NULL,
    rings      TEXT NOT NULL,
    fetched_at INTEGER NOT NULL
  );
  -- Which map tiles have already been looked up.
  CREATE TABLE IF NOT EXISTS hood_coverage (
    tile       TEXT PRIMARY KEY,
    fetched_at INTEGER NOT NULL
  );
  -- Cities and countries, for city and country leaderboards.
  CREATE TABLE IF NOT EXISTS areas (
    id   INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('city', 'country')),
    key  TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL
  );
  -- The city and country of each looked-up ~1 km map tile (ids in "areas"; 0 = none).
  CREATE TABLE IF NOT EXISTS place_tiles (
    tile       TEXT PRIMARY KEY,
    city       INTEGER NOT NULL,
    country    INTEGER NOT NULL,
    fetched_at INTEGER NOT NULL
  ) WITHOUT ROWID;
  -- What each player has done, for achievements and levels (see shared/levels.ts): one row per count.
  CREATE TABLE IF NOT EXISTS progress (
    player_id INTEGER NOT NULL REFERENCES players(id),
    stat      TEXT NOT NULL,
    value     INTEGER NOT NULL,
    PRIMARY KEY (player_id, stat)
  ) WITHOUT ROWID;
  -- The different days each player has drawn on (kind: the count they add to; a day is a UTC day
  -- number). Rows of kind 'places' from an earlier version are no longer used.
  CREATE TABLE IF NOT EXISTS progress_marks (
    player_id INTEGER NOT NULL REFERENCES players(id),
    kind      TEXT NOT NULL,
    mark      INTEGER NOT NULL,
    PRIMARY KEY (player_id, kind, mark)
  ) WITHOUT ROWID;
  -- City borders (GeoJSON Polygon/MultiPolygon, from OpenStreetMap) for drawing on the map.
  -- geometry NULL: looked up, but OpenStreetMap has no outline for this city (e.g. a village point).
  CREATE TABLE IF NOT EXISTS area_shapes (
    id         INTEGER PRIMARY KEY,
    osm        TEXT,
    west REAL, south REAL, east REAL, north REAL,
    geometry   TEXT,
    fetched_at INTEGER NOT NULL
  );
  -- Settings of the game itself, such as 'map_reset': the last MAP_RESET done.
  CREATE TABLE IF NOT EXISTS game_state (
    key   TEXT PRIMARY KEY,
    value INTEGER NOT NULL
  ) WITHOUT ROWID;
  -- A player's email address, once they have confirmed it (by a link sent to it): for logging in
  -- with it and resetting a forgotten password.
  CREATE TABLE IF NOT EXISTS emails (
    player_id    INTEGER PRIMARY KEY REFERENCES players(id),
    email        TEXT NOT NULL UNIQUE COLLATE NOCASE,
    confirmed_at INTEGER NOT NULL
  );
  -- Signing in with Google or Apple: which account each of their accounts opens ('subject': the
  -- provider's id for it).
  CREATE TABLE IF NOT EXISTS logins (
    provider   TEXT NOT NULL CHECK (provider IN ('google', 'apple')),
    subject    TEXT NOT NULL,
    player_id  INTEGER NOT NULL REFERENCES players(id),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (provider, subject)
  ) WITHOUT ROWID;
  -- Players reported by other players, for the game's owner to look at (one report per player and
  -- reporter: reporting again replaces it). reason: 'name', 'cheating' or 'other'; note: their words.
  CREATE TABLE IF NOT EXISTS reports (
    player_id   INTEGER NOT NULL REFERENCES players(id),
    reporter_id INTEGER NOT NULL REFERENCES players(id),
    reason      TEXT NOT NULL,
    note        TEXT NOT NULL DEFAULT '',
    created_at  INTEGER NOT NULL,
    PRIMARY KEY (player_id, reporter_id)
  ) WITHOUT ROWID;
  -- Links sent by email, to confirm an address or reset a password. 'token' holds the SHA-256 of the
  -- link's secret, never the secret; each works once, until 'expires_at'.
  CREATE TABLE IF NOT EXISTS email_links (
    token      TEXT PRIMARY KEY,
    player_id  INTEGER NOT NULL REFERENCES players(id),
    kind       TEXT NOT NULL CHECK (kind IN ('confirm', 'reset')),
    email      TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) WITHOUT ROWID;
`;

const INDEXES = `
  CREATE INDEX IF NOT EXISTS sessions_player ON sessions (player_id);
  CREATE INDEX IF NOT EXISTS logins_player ON logins (player_id);
  CREATE INDEX IF NOT EXISTS reports_reporter ON reports (reporter_id);
  CREATE INDEX IF NOT EXISTS email_links_player ON email_links (player_id, kind);
  CREATE INDEX IF NOT EXISTS ownership_rank ON ownership (owned DESC);
  CREATE INDEX IF NOT EXISTS hoods_bbox ON neighbourhoods (west, east, south, north);
  CREATE INDEX IF NOT EXISTS held_hour ON held (hour);
  CREATE INDEX IF NOT EXISTS strokes_chunk ON strokes (chunk, id);
  CREATE INDEX IF NOT EXISTS place_tiles_city ON place_tiles (city);
  CREATE INDEX IF NOT EXISTS place_tiles_country ON place_tiles (country);
  CREATE INDEX IF NOT EXISTS area_shapes_bbox ON area_shapes (west, east, south, north);
`;

/** Tables of an older game, erased when upgrading to version 4 (the lookup caches are kept). */
const OLD_GAME_TABLES = ['pixels', 'edits', 'ownership', 'charges', 'progress', 'progress_marks', 'meta'];

/** A player's pixels changed within a chunk over at most this long (and this many) make one stroke. */
const STROKE_MS = 10 * 60_000;
const STROKE_MAX = 2000;
/** Counts of pixels drawn longer ago than this are merged into one (no time frame goes back so far). */
const HELD_KEEP_HOURS = 400 * 24;
const MINUTE = 60_000;
const HOUR = 3_600_000;
const CHUNK_SHIFT = Math.log2(CHUNK_SIZE);

/** A stroke still being added to (see recordCells). */
interface OpenStroke {
  id: number;
  team: number;
  t0: number;
  lastT: number;
  x: number;
  y: number;
  count: number;
  w: Writer;
}

/** A stored block, with or without its pixels. */
interface BlockRow {
  id: number;
  n: number;
  sx: number;
  sy: number;
  last_team: number;
  last_at: number;
  data?: Uint8Array;
}

/** Changes to the held counts, added up before they are written. */
class HeldChanges {
  private map = new Map<string, { tile: string; player: number; hour: number; n: number }>();
  private last: { tile: string; player: number; hour: number; n: number } | null = null;
  add(tile: string, player: number, hour: number, n: number) {
    let e = this.last;
    if (!e || e.tile !== tile || e.player !== player || e.hour !== hour) {
      const key = `${tile}|${player}|${hour}`;
      e = this.map.get(key) ?? null;
      if (!e) this.map.set(key, (e = { tile, player, hour, n: 0 }));
      this.last = e;
    }
    e.n += n;
  }
  get entries() {
    return this.map.values();
  }
}

/** Deals players out to the teams in turn, in a random order (so the teams differ by at most one). */
const DEAL_TEAMS_SQL = `CASE (ROW_NUMBER() OVER (ORDER BY random()) - 1) % ${TEAMS.length} ${TEAMS.map((t, i) => `WHEN ${i} THEN '${t}'`).join(' ')} END`;

export class Store {
  private db: DatabaseSync;
  private q!: Record<string, ReturnType<DatabaseSync['prepare']>>;
  /** From a pixel to its ~1 km map tile (see places.ts): x >> placeShift. */
  private placeShift: number;
  /** Strokes still being added to, by player and chunk. */
  private openStrokes = new Map<string, OpenStroke>();

  /** `gridLevel`: the grid level of the game's pixels (21 unless configured otherwise). */
  constructor(private path: string, private gridLevel = 21) {
    this.placeShift = gridLevel - PLACE_TILE_LEVEL;
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    // busy_timeout: if another process briefly holds the database, wait instead of failing.
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.migrate();
    this.q ??= this.prepareQueries();
  }

  /** The statements the store runs, prepared once (the tables must exist). */
  private prepareQueries(): Record<string, ReturnType<DatabaseSync['prepare']>> {
    const p = (sql: string) => this.db.prepare(sql);
    return {
      insertPlayer: p('INSERT INTO players (username, password_hash, team, created_at) VALUES (?, ?, ?, ?)'),
      insertSession: p('INSERT INTO sessions (token, player_id, created_at) VALUES (?, ?, ?)'),
      deleteSession: p('DELETE FROM sessions WHERE token = ?'),
      deleteOtherSessions: p('DELETE FROM sessions WHERE player_id = ? AND token != ?'),
      playerByToken: p(`SELECT pl.id, pl.username, pl.team FROM sessions s JOIN players pl ON pl.id = s.player_id WHERE s.token = ?`),
      authRow: p('SELECT id, username, team, password_hash FROM players WHERE username = ?'),
      passwordById: p('SELECT password_hash FROM players WHERE id = ?'),
      setPassword: p('UPDATE players SET password_hash = ? WHERE id = ?'),
      setTeam: p('UPDATE players SET team = ? WHERE id = ?'),
      teamSizes: p('SELECT team, COUNT(*) AS n FROM players GROUP BY team'),
      playerByName: p('SELECT id, username, team FROM players WHERE username = ?'),
      playerById: p('SELECT id, username, team FROM players WHERE id = ?'),
      createdAt: p('SELECT created_at FROM players WHERE id = ?'),
      rename: p('UPDATE players SET username = ? WHERE id = ?'),
      addReport: p(`INSERT INTO reports (player_id, reporter_id, reason, note, created_at) VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT (player_id, reporter_id) DO UPDATE SET reason = excluded.reason, note = excluded.note,
                      created_at = excluded.created_at`),
      reports: p(`SELECT p.username AS player, p.team, q.username AS reporter, r.reason, r.note, r.created_at AS at
                  FROM reports r JOIN players p ON p.id = r.player_id JOIN players q ON q.id = r.reporter_id
                  ORDER BY r.created_at DESC LIMIT ?`),
      dropReports: p('DELETE FROM reports WHERE player_id = ?'),
      emailOf: p('SELECT email FROM emails WHERE player_id = ?'),
      playerByEmail: p('SELECT pl.id, pl.username, pl.team FROM emails e JOIN players pl ON pl.id = e.player_id WHERE e.email = ?'),
      setEmail: p(`INSERT INTO emails (player_id, email, confirmed_at) VALUES (?, ?, ?)
                   ON CONFLICT (player_id) DO UPDATE SET email = excluded.email, confirmed_at = excluded.confirmed_at`),
      removeEmail: p('DELETE FROM emails WHERE player_id = ?'),
      loginsOf: p('SELECT provider FROM logins WHERE player_id = ? ORDER BY provider'),
      playerByLogin: p('SELECT pl.id, pl.username, pl.team FROM logins l JOIN players pl ON pl.id = l.player_id WHERE l.provider = ? AND l.subject = ?'),
      addLogin: p('INSERT INTO logins (provider, subject, player_id, created_at) VALUES (?, ?, ?, ?)'),
      removeLogin: p('DELETE FROM logins WHERE player_id = ? AND provider = ?'),
      addLink: p('INSERT INTO email_links (token, player_id, kind, email, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)'),
      dropLinks: p('DELETE FROM email_links WHERE player_id = ? AND kind = ?'),
      dropOldLinks: p('DELETE FROM email_links WHERE expires_at < ?'),
      link: p('SELECT player_id, kind, email, expires_at FROM email_links WHERE token = ?'),
      dropLink: p('DELETE FROM email_links WHERE token = ?'),
      pendingEmail: p(`SELECT email FROM email_links WHERE player_id = ? AND kind = 'confirm' AND expires_at > ?
                       ORDER BY created_at DESC LIMIT 1`),
      deleteAllSessions: p('DELETE FROM sessions WHERE player_id = ?'),
      owned: p('SELECT owned FROM ownership WHERE player_id = ?'),
      rank: p('SELECT COUNT(*) + 1 AS r FROM ownership WHERE owned > ?'),
      top: p(`SELECT pl.username, pl.team, o.owned AS value FROM ownership o JOIN players pl ON pl.id = o.player_id
              WHERE o.owned > 0 ORDER BY o.owned DESC, pl.id ASC LIMIT ?`),
      teamTotals: p(`SELECT pl.team, SUM(o.owned) AS n FROM ownership o JOIN players pl ON pl.id = o.player_id GROUP BY pl.team`),
      playerCount: p('SELECT COUNT(*) AS n FROM players'),
      addOwned: p(`INSERT INTO ownership (player_id, owned) VALUES (?, ?)
                   ON CONFLICT (player_id) DO UPDATE SET owned = owned + excluded.owned`),
      // (Losing pixels: only players who hold some, and still have an account.)
      takeOwned: p('UPDATE ownership SET owned = owned - ? WHERE player_id = ?'),
      dropBlock: p('DELETE FROM blocks WHERE id = ?'),
      heldTilesOf: p('SELECT DISTINCT tile FROM held WHERE player_id = ?'),
      block: p('SELECT data FROM blocks WHERE id = ?'),
      putBlock: p('INSERT OR REPLACE INTO blocks (id, n, sx, sy, last_team, last_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)'),
      blocks: p('SELECT id, n, sx, sy, last_team, last_at, data FROM blocks WHERE id BETWEEN ? AND ?'),
      blockSummaries: p('SELECT id, n, sx, sy, last_team, last_at FROM blocks WHERE id BETWEEN ? AND ?'),
      // Pixels drawn per map tile at some level (blocks are 2^? tiles across), from the blocks.
      blockTiles: p(`SELECT (id % ${BLOCK_ROW}) >> ? AS tx, (id / ${BLOCK_ROW}) >> ? AS ty, SUM(n) AS n FROM blocks GROUP BY tx, ty`),
      heldAdd: p(`INSERT INTO held (tile, player_id, hour, n) VALUES (?, ?, ?, ?)
                  ON CONFLICT (tile, player_id, hour) DO UPDATE SET n = n + excluded.n`),
      heldTake: p('UPDATE held SET n = n - ? WHERE tile = ? AND player_id = ? AND hour = ?'),
      heldDropEmpty: p('DELETE FROM held WHERE tile = ? AND player_id = ? AND n <= 0'),
      heldCompact: p(`INSERT INTO held (tile, player_id, hour, n)
                        SELECT tile, player_id, 0, SUM(n) FROM held WHERE hour > 0 AND hour < ? GROUP BY tile, player_id
                      ON CONFLICT (tile, player_id, hour) DO UPDATE SET n = n + excluded.n`),
      heldCompacted: p('DELETE FROM held WHERE hour > 0 AND hour < ?'),
      insertStroke: p('INSERT INTO strokes (chunk, player_id, team, kind, t, data) VALUES (?, ?, ?, ?, ?, ?)'),
      updateStroke: p('UPDATE strokes SET data = ? WHERE id = ?'),
      strokesIn: p(`SELECT chunk, team, kind, t, data FROM strokes
                    WHERE chunk IN (SELECT value FROM json_each(?)) ORDER BY id DESC`),
      hoodsAt: p(`SELECT * FROM neighbourhoods WHERE west <= ? AND east >= ? AND south <= ? AND north >= ?`),
      hoodsIn: p(`SELECT * FROM neighbourhoods WHERE east >= ? AND west <= ? AND north >= ? AND south <= ?`),
      upsertHood: p(`INSERT INTO neighbourhoods (id, name, kind, area, west, south, east, north, rings, fetched_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT (id) DO UPDATE SET name = excluded.name, kind = excluded.kind, area = excluded.area,
                       west = excluded.west, south = excluded.south, east = excluded.east, north = excluded.north,
                       rings = excluded.rings, fetched_at = excluded.fetched_at`),
      coverage: p('SELECT fetched_at FROM hood_coverage WHERE tile = ?'),
      setCoverage: p('INSERT OR REPLACE INTO hood_coverage (tile, fetched_at) VALUES (?, ?)'),
      // Leaderboards for a time frame and/or a city or country: pixels held right now, counting
      // only those drawn since an hour (0 = all time).
      boardWorld: p(`SELECT pl.username, pl.team, c.value FROM (
                       SELECT player_id, SUM(n) AS value FROM held WHERE hour >= ? GROUP BY player_id
                     ) c JOIN players pl ON pl.id = c.player_id WHERE c.value > 0 ORDER BY c.value DESC, pl.username`),
      boardCity: p(`SELECT pl.username, pl.team, c.value FROM (
                      SELECT h.player_id, SUM(h.n) AS value FROM place_tiles t JOIN held h ON h.tile = t.tile
                      WHERE t.city = ? AND h.hour >= ? GROUP BY h.player_id
                    ) c JOIN players pl ON pl.id = c.player_id WHERE c.value > 0 ORDER BY c.value DESC, pl.username`),
      boardCountry: p(`SELECT pl.username, pl.team, c.value FROM (
                         SELECT h.player_id, SUM(h.n) AS value FROM place_tiles t JOIN held h ON h.tile = t.tile
                         WHERE t.country = ? AND h.hour >= ? GROUP BY h.player_id
                       ) c JOIN players pl ON pl.id = c.player_id WHERE c.value > 0 ORDER BY c.value DESC, pl.username`),
      areaId: p(`INSERT INTO areas (kind, key, name) VALUES (?, ?, ?)
                 ON CONFLICT (key) DO UPDATE SET name = excluded.name RETURNING id`),
      areaName: p('SELECT name FROM areas WHERE id = ?'),
      placeTile: p('SELECT city, country, fetched_at FROM place_tiles WHERE tile = ?'),
      setPlaceTile: p('INSERT OR REPLACE INTO place_tiles (tile, city, country, fetched_at) VALUES (?, ?, ?, ?)'),
      placeTileKeys: p('SELECT tile FROM place_tiles'),
      unplacedTiles: p(`SELECT DISTINCT h.tile FROM held h
                        WHERE NOT EXISTS (SELECT 1 FROM place_tiles t WHERE t.tile = h.tile) LIMIT ?`),
      areaById: p('SELECT id, kind, key, name FROM areas WHERE id = ?'),
      areaByKey: p('SELECT id, kind, key, name FROM areas WHERE key = ?'),
      hoodById: p('SELECT * FROM neighbourhoods WHERE id = ?'),
      saveShape: p(`INSERT OR REPLACE INTO area_shapes (id, osm, west, south, east, north, geometry, fetched_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
      shape: p('SELECT id, osm, west, south, east, north, geometry, fetched_at FROM area_shapes WHERE id = ?'),
      shapesIn: p(`SELECT s.id, a.name, s.west, s.south, s.east, s.north, s.geometry FROM area_shapes s JOIN areas a ON a.id = s.id
                   WHERE s.geometry IS NOT NULL AND s.east >= ? AND s.west <= ? AND s.north >= ? AND s.south <= ? LIMIT ?`),
      citiesWithoutShape: p(`SELECT a.id, MIN(t.tile) AS tile FROM areas a JOIN place_tiles t ON t.city = a.id
                             WHERE a.kind = 'city' AND NOT EXISTS (SELECT 1 FROM area_shapes s WHERE s.id = a.id)
                             GROUP BY a.id LIMIT ?`),
      progress: p('SELECT stat, value FROM progress WHERE player_id = ?'),
      addStat: p(`INSERT INTO progress (player_id, stat, value) VALUES (?, ?, ?)
                  ON CONFLICT (player_id, stat) DO UPDATE SET value = value + excluded.value`),
      // The most pixels a player has held at once.
      bestOwned: p(`INSERT INTO progress (player_id, stat, value)
                      SELECT ?, 'owned', COALESCE(MAX(owned), 0) FROM ownership WHERE player_id = ?
                    ON CONFLICT (player_id, stat) DO UPDATE SET value = MAX(value, excluded.value)`),
      addMark: p('INSERT OR IGNORE INTO progress_marks (player_id, kind, mark) VALUES (?, ?, ?)'),
      teamOf: p('SELECT team FROM players WHERE id = ?'),
      // Pixels per team in every city / country (for coloring areas by the team that holds the most).
      cityTeams: p(`SELECT t.city AS id, pl.team, SUM(h.n) AS n
                    FROM held h JOIN place_tiles t ON t.tile = h.tile JOIN players pl ON pl.id = h.player_id
                    WHERE t.city > 0 AND h.hour >= ? GROUP BY t.city, pl.team`),
      countryTeams: p(`SELECT a.key AS id, pl.team, SUM(h.n) AS n
                       FROM held h JOIN place_tiles t ON t.tile = h.tile JOIN areas a ON a.id = t.country
                         JOIN players pl ON pl.id = h.player_id
                       WHERE t.country > 0 AND h.hour >= ? GROUP BY t.country, pl.team`),
    };
  }

  /** Creates the schema, or upgrades an older database (see SCHEMA_VERSION). */
  private migrate() {
    const versionNow = () => (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    const hasTable = (name: string) => !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
    const before = versionNow();
    if (before > SCHEMA_VERSION) {
      throw new Error(`This database was made by a newer version of Colorland (schema ${before}). Update the game.`);
    }
    // An older game is about to be erased, or its pixels converted: keep a copy of it first.
    if (before < 4 && hasTable('players')) {
      this.saveCopy('before-four-teams', 'the game starts afresh with four teams; the old game is saved in');
    } else if (before === 4 && hasTable('pixels')) {
      this.saveCopy('before-blocks', 'the map is being converted to a more compact format; a copy of it as it was is saved in');
    }
    // A map reset is due (see MAP_RESET). Databases older than this version have nothing to clear.
    const mapResetDone = () =>
      hasTable('game_state')
        ? ((this.db.prepare("SELECT value FROM game_state WHERE key = 'map_reset'").get() as { value: number } | undefined)?.value ?? 0)
        : 0;
    // The copy is marked as reset already, so putting it back in place brings the old map back
    // rather than clearing it again.
    const backedUp =
      before === SCHEMA_VERSION && mapResetDone() < MAP_RESET
        ? this.saveCopy(`before-map-reset-${MAP_RESET}`, 'the map is being cleared; a copy of it as it was is saved in', (copy) =>
            copy.exec(`CREATE TABLE IF NOT EXISTS game_state (key TEXT PRIMARY KEY, value INTEGER NOT NULL) WITHOUT ROWID;
                       INSERT OR REPLACE INTO game_state (key, value) VALUES ('map_reset', ${MAP_RESET});`),
          )
        : true;
    let converted = false;
    let cleared = false;
    // Foreign-key checks are off while tables are swapped (SQLite's advice for schema changes; it
    // only works outside a transaction) and back on afterwards.
    this.db.exec('PRAGMA foreign_keys = OFF');
    // IMMEDIATE takes the write lock before the version is read, so two servers starting at the same
    // moment cannot both run an upgrade: the second waits, then sees the database is up to date.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const version = versionNow();
      if (version > SCHEMA_VERSION) {
        throw new Error(`This database was made by a newer version of Colorland (schema ${version}). Update the game.`);
      }
      if (version < 4 && hasTable('players')) this.resetGame(version);
      this.db.exec(SCHEMA + INDEXES);
      if (version === 4 && hasTable('pixels')) {
        this.q = this.prepareQueries();
        this.convertPixels();
        converted = true;
      }
      if (mapResetDone() < MAP_RESET) {
        if (version === SCHEMA_VERSION && !backedUp) {
          console.warn('[reset] the map was not cleared, as no copy of it could be saved; trying again at the next start');
        } else {
          if (version === SCHEMA_VERSION) {
            for (const t of MAP_TABLES) this.db.exec(`DELETE FROM ${t}`);
            cleared = true;
            console.log(`[reset] the map was cleared (reset ${MAP_RESET}); accounts and teams are kept`);
          }
          this.db
            .prepare("INSERT INTO game_state (key, value) VALUES ('map_reset', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
            .run(MAP_RESET);
        }
      }
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON');
    }
    if (converted || cleared) {
      // Hand the space the old rows took back to the disk (the game works either way).
      try {
        this.db.exec('VACUUM');
      } catch (e) {
        console.warn(`[upgrade] could not shrink the database file: ${(e as Error).message}`);
      }
    }
  }

  /**
   * Upgrading from 4: every pixel goes into its block, the held counts are added up from them,
   * and each change in the history becomes part of a stroke. Then the old tables go.
   */
  private convertPixels() {
    type PixelRow = { x: number; y: number; team: Team; owner_id: number; updated_at: number };
    let current = -1;
    let block: BlockPixels | null = null;
    const pixels = this.db.prepare(
      `SELECT x, y, team, owner_id, updated_at FROM pixels ORDER BY y >> ${BLOCK_SHIFT}, x >> ${BLOCK_SHIFT}`,
    );
    for (const r of pixels.iterate() as Iterable<PixelRow>) {
      const id = blockId(r.x >> BLOCK_SHIFT, r.y >> BLOCK_SHIFT);
      if (id !== current) {
        if (block) this.putBlock(current, block);
        current = id;
        block = emptyBlock();
      }
      const code = TEAM_CODE[r.team];
      if (!code) continue;
      const i = pixelIndex(r.x, r.y);
      block!.team[i] = code;
      block!.owner[i] = r.owner_id;
      block!.minute[i] = Math.floor(r.updated_at / MINUTE);
    }
    if (block) this.putBlock(current, block);
    const ps = this.placeShift;
    this.db.exec(`
      INSERT INTO held (tile, player_id, hour, n)
        SELECT '${PLACE_TILE_LEVEL}:' || (x >> ${ps}) || ':' || (y >> ${ps}), owner_id, updated_at / ${HOUR}, COUNT(*)
        FROM pixels WHERE team IN (${TEAMS.map((t) => `'${t}'`).join(', ')}) GROUP BY 1, 2, 3;
    `);
    // The history, oldest first, a few thousand changes at a time.
    type EditRow = { x: number; y: number; team: Team; player_id: number; created_at: number };
    let batch = new Map<string, { player: number; team: number; cells: { x: number; y: number; t: number }[] }>();
    let size = 0;
    const flush = () => {
      for (const b of batch.values()) this.recordCells(b.player, b.team, b.cells);
      batch = new Map();
      size = 0;
    };
    for (const e of this.db.prepare('SELECT x, y, team, player_id, created_at FROM edits ORDER BY id').iterate() as Iterable<EditRow>) {
      const team = TEAM_CODE[e.team];
      if (!team) continue;
      const key = `${e.player_id}:${team}`;
      let b = batch.get(key);
      if (!b) batch.set(key, (b = { player: e.player_id, team, cells: [] }));
      b.cells.push({ x: e.x, y: e.y, t: e.created_at });
      if (++size >= 5000) flush();
    }
    flush();
    this.openStrokes.clear();
    this.db.exec('DROP TABLE pixels; DROP TABLE edits;');
  }

  /**
   * Upgrading from an older game (schema 0 to 3): accounts and signed-in devices are kept, the
   * players dealt out evenly to the four teams at random; everything drawn and earned is erased.
   */
  private resetGame(version: number) {
    const columns = (table: string) => (this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
    const playerCols = columns('players');
    const hasSessions = !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get();
    this.db.exec(PLAYERS('players_new') + SESSIONS('sessions_new'));
    this.db.exec(`
      INSERT INTO players_new (id, username, password_hash, team, created_at)
        SELECT id, username, ${playerCols.includes('password_hash') ? 'password_hash' : 'NULL'}, ${DEAL_TEAMS_SQL}, created_at FROM players;
    `);
    // Devices stay signed in. Before version 2 tokens were stored as they are (in version 0, one per
    // player, on the player's row): only their hash is kept.
    const sessions = (
      hasSessions
        ? this.db.prepare('SELECT token, player_id, created_at FROM sessions').all()
        : playerCols.includes('token')
          ? this.db.prepare('SELECT token, id AS player_id, created_at FROM players WHERE token IS NOT NULL').all()
          : []
    ) as { token: string; player_id: number; created_at: number }[];
    const keep = this.db.prepare('INSERT OR IGNORE INTO sessions_new (token, player_id, created_at) VALUES (?, ?, ?)');
    for (const s of sessions) keep.run(version < 2 ? hashToken(s.token) : s.token, s.player_id, s.created_at);
    for (const t of ['sessions', 'players', ...OLD_GAME_TABLES]) this.db.exec(`DROP TABLE IF EXISTS ${t}`);
    this.db.exec('ALTER TABLE players_new RENAME TO players; ALTER TABLE sessions_new RENAME TO sessions;');
  }

  /**
   * Saves a copy of the database as it is, in "backups" next to it (once per `suffix`), then lets
   * `finish` change the copy. Returns whether there is a copy (true for a database in memory, which
   * has nothing to keep).
   */
  private saveCopy(suffix: string, saying: string, finish?: (copy: DatabaseSync) => void): boolean {
    if (this.path === ':memory:' || this.path === '') return true;
    const dir = join(dirname(this.path), 'backups');
    const file = join(dir, `${basename(this.path).replace(/\.db$/, '')}-${suffix}.db`);
    if (existsSync(file)) return true;
    const tmp = `${file}.tmp`;
    try {
      mkdirSync(dir, { recursive: true });
      rmSync(tmp, { force: true });
      this.db.exec(`VACUUM INTO '${tmp.replaceAll("'", "''")}'`);
      if (finish) {
        const copy = new DatabaseSync(tmp);
        try {
          finish(copy);
        } finally {
          copy.close();
        }
      }
      renameSync(tmp, file); // only a whole copy gets the name
      console.log(`[upgrade] ${saying} ${file}`);
      return true;
    } catch (e) {
      rmSync(tmp, { force: true });
      console.warn(`[upgrade] could not save a copy of the database: ${(e as Error).message}`);
      return false;
    }
  }

  // ---------- accounts ----------
  /** The team a new player joins: the one with the fewest players (a random one of those if several tie). */
  smallestTeam(): Team {
    const sizes = new Map<Team, number>(TEAMS.map((t) => [t, 0]));
    for (const r of this.q.teamSizes.all() as { team: Team; n: number }[]) if (sizes.has(r.team)) sizes.set(r.team, r.n);
    const fewest = Math.min(...sizes.values());
    const smallest = TEAMS.filter((t) => sizes.get(t) === fewest);
    return smallest[Math.floor(Math.random() * smallest.length)];
  }

  /**
   * Creates a player on the smallest team (with an already-hashed password, or none for one who
   * signs in with Google or Apple), and a session for this device.
   */
  createPlayer(username: string, passwordHash: string | null): Player & { token: string } {
    const team = this.smallestTeam();
    const res = this.q.insertPlayer.run(username, passwordHash, team, Date.now());
    const id = Number(res.lastInsertRowid);
    return { id, username, team, token: this.createSession(id) };
  }

  /** Moves a player to another team (tests and maintenance; their pixels keep the color they have). */
  setTeam(playerId: number, team: Team) {
    this.q.setTeam.run(team, playerId);
  }

  /** Returns the new device token; only its hash is stored. */
  createSession(playerId: number): string {
    const token = newToken();
    this.q.insertSession.run(hashToken(token), playerId, Date.now());
    return token;
  }

  deleteSession(token: string) {
    this.q.deleteSession.run(hashToken(token));
  }

  /** Signs out every device of this player except the one holding `keepToken`. */
  deleteOtherSessions(playerId: number, keepToken: string) {
    this.q.deleteOtherSessions.run(playerId, hashToken(keepToken));
  }

  authRow(username: string) {
    return this.q.authRow.get(username) as (Player & { password_hash: string | null }) | undefined;
  }

  hasPassword(playerId: number) {
    return !!(this.q.passwordById.get(playerId) as { password_hash: string | null }).password_hash;
  }

  passwordHash(playerId: number) {
    return (this.q.passwordById.get(playerId) as { password_hash: string | null }).password_hash;
  }

  setPasswordHash(playerId: number, passwordHash: string) {
    this.q.setPassword.run(passwordHash, playerId);
  }

  playerByToken(token: string): Player | undefined {
    if (!token) return undefined;
    return this.q.playerByToken.get(hashToken(token)) as Player | undefined;
  }

  playerByTokenHash(tokenHash: string): Player | undefined {
    return this.q.playerByToken.get(tokenHash) as Player | undefined;
  }

  teamOf(playerId: number): Team | undefined {
    return (this.q.teamOf.get(playerId) as { team: Team } | undefined)?.team;
  }

  playerByName(username: string): Player | undefined {
    return this.q.playerByName.get(username) as Player | undefined;
  }

  playerById(id: number): Player | undefined {
    return this.q.playerById.get(id) as Player | undefined;
  }

  /** Gives a player another username (false: it is taken). */
  rename(playerId: number, username: string): boolean {
    try {
      return this.q.rename.run(username, playerId).changes > 0;
    } catch (e) {
      if (/UNIQUE/i.test(String((e as Error).message))) return false;
      throw e;
    }
  }

  /** A player reported by another (again: the newer report replaces theirs). */
  report(playerId: number, reporterId: number, reason: ReportReason, note: string) {
    this.q.addReport.run(playerId, reporterId, reason, note, Date.now());
  }

  /** The newest reports, newest first. */
  reports(limit = 500): ReportRow[] {
    return this.q.reports.all(limit) as unknown as ReportRow[];
  }

  /** Forgets the reports about a player (looked at, and nothing to do). */
  dismissReports(playerId: number) {
    this.q.dropReports.run(playerId);
  }

  /** When the account was made (ms; Infinity if there is no such account). */
  createdAt(id: number): number {
    return (this.q.createdAt.get(id) as { created_at: number } | undefined)?.created_at ?? Infinity;
  }

  /** Signs out every device of this player. */
  deleteAllSessions(playerId: number) {
    this.q.deleteAllSessions.run(playerId);
  }

  // ---------- email and other sign-ins ----------
  /** The player's confirmed email address, if any. */
  emailOf(playerId: number): string | null {
    return (this.q.emailOf.get(playerId) as { email: string } | undefined)?.email ?? null;
  }

  /** The player with this confirmed email address (any letter case). */
  playerByEmail(email: string): Player | undefined {
    return this.q.playerByEmail.get(email) as Player | undefined;
  }

  /** Sets the player's confirmed email (false if another player has it). */
  setEmail(playerId: number, email: string): boolean {
    const owner = this.playerByEmail(email);
    if (owner && owner.id !== playerId) return false;
    this.q.setEmail.run(playerId, email, Date.now());
    return true;
  }

  removeEmail(playerId: number) {
    this.q.removeEmail.run(playerId);
    this.q.dropLinks.run(playerId, 'confirm');
  }

  /** Which of Google and Apple the player can sign in with. */
  loginsOf(playerId: number): LoginProvider[] {
    return (this.q.loginsOf.all(playerId) as { provider: LoginProvider }[]).map((r) => r.provider);
  }

  /** The player a Google or Apple account opens. */
  playerByLogin(provider: LoginProvider, subject: string): Player | undefined {
    return this.q.playerByLogin.get(provider, subject) as Player | undefined;
  }

  /** Lets a Google or Apple account open this player's account (false if it opens another one). */
  addLogin(provider: LoginProvider, subject: string, playerId: number): boolean {
    const owner = this.playerByLogin(provider, subject);
    if (owner) return owner.id === playerId;
    this.q.addLogin.run(provider, subject, playerId, Date.now());
    return true;
  }

  removeLogin(playerId: number, provider: LoginProvider) {
    this.q.removeLogin.run(playerId, provider);
  }

  /**
   * A new link to send by email (its secret: only the hash is stored), replacing the player's
   * earlier ones of this kind. Expired links are tidied away meanwhile.
   */
  createEmailLink(playerId: number, kind: EmailLinkKind, email: string, ttlMs: number): string {
    const now = Date.now();
    const token = newToken();
    this.q.dropOldLinks.run(now);
    this.q.dropLinks.run(playerId, kind);
    this.q.addLink.run(hashToken(token), playerId, kind, email, now, now + ttlMs);
    return token;
  }

  /** Uses up a link sent by email: whose it is and for which address (null: unknown, used or expired). */
  useEmailLink(token: string, kind: EmailLinkKind): { playerId: number; email: string } | null {
    if (!token) return null;
    const hash = hashToken(token);
    const row = this.q.link.get(hash) as { player_id: number; kind: EmailLinkKind; email: string; expires_at: number } | undefined;
    if (!row || row.kind !== kind) return null;
    this.q.dropLink.run(hash);
    return row.expires_at > Date.now() ? { playerId: row.player_id, email: row.email } : null;
  }

  /** An address the player has been sent a confirmation link for, not yet confirmed. */
  pendingEmail(playerId: number): string | null {
    return (this.q.pendingEmail.get(playerId, Date.now()) as { email: string } | undefined)?.email ?? null;
  }

  /** Forgets the player's unconfirmed address. */
  cancelPendingEmail(playerId: number) {
    this.q.dropLinks.run(playerId, 'confirm');
  }

  // ---------- stats & leaderboards ----------
  statsById(id: number): PlayerStats {
    const p = this.q.playerById.get(id) as unknown as Player;
    const owned = (this.q.owned.get(id) as { owned: number } | undefined)?.owned ?? 0;
    return {
      username: p.username,
      team: p.team,
      owned,
      rank: (this.q.rank.get(owned) as { r: number }).r,
      level: levelOf(xpOf(this.progress(id))),
    };
  }

  stats(username: string): PlayerStats | undefined {
    const p = this.playerByName(username);
    return p ? this.statsById(p.id) : undefined;
  }

  worldLeaderboard(limit = 20) {
    const teams = noTeams();
    for (const row of this.q.teamTotals.all() as { team: Team; n: number }[]) teams[row.team] = row.n ?? 0;
    return {
      entries: this.q.top.all(limit) as unknown as LeaderboardEntry[],
      teams,
      players: (this.q.playerCount.get() as { n: number }).n,
    };
  }

  // ---------- pixels ----------
  /**
   * Turns these cells `team`'s color, drawn by `playerId`, in one transaction. Cells that are
   * already that team's (drawn by you or a teammate) stay as they are. Returns the cells that
   * changed, with who held them before; everyone's counters stay consistent. The changes go into
   * the history too, unless `history` is false (a filled-in loop is recorded whole: recordFill).
   */
  paintCells(cells: Cell[], team: Team, playerId: number, opts: { history?: boolean } = {}): Painted[] {
    const now = Date.now();
    const minute = Math.floor(now / MINUTE);
    const hour = Math.floor(now / HOUR);
    const code = TEAM_CODE[team];
    const byBlock = new Map<number, Cell[]>();
    for (const c of cells) {
      const id = blockId(c.x >> BLOCK_SHIFT, c.y >> BLOCK_SHIFT);
      const list = byBlock.get(id);
      if (list) list.push(c);
      else byBlock.set(id, [c]);
    }
    const out: Painted[] = [];
    // How many pixels each player gains or loses, written once at the end.
    const owned = new Map<number, number>();
    const own = (id: number, n: number) => owned.set(id, (owned.get(id) ?? 0) + n);
    const held = new HeldChanges();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const [id, list] of byBlock) {
        const row = this.q.block.get(id) as { data: Uint8Array } | undefined;
        const b = row ? decodeBlock(row.data) : emptyBlock();
        let changed = false;
        for (const { x, y } of list) {
          const i = pixelIndex(x, y);
          const prev = b.team[i];
          if (prev === code) continue;
          const tile = this.tileOf(x, y);
          const prevOwner = b.owner[i];
          if (prev) {
            own(prevOwner, -1);
            held.add(tile, prevOwner, Math.floor(b.minute[i] / 60), -1);
          }
          b.team[i] = code;
          b.owner[i] = playerId;
          b.minute[i] = minute;
          own(playerId, 1);
          held.add(tile, playerId, hour, 1);
          changed = true;
          out.push({ pixel: { x, y, team, t: now }, prevOwnerId: prev ? prevOwner : null, prevTeam: prev ? teamOfCode(prev)! : null });
        }
        if (changed) this.putBlock(id, b);
      }
      for (const [id, n] of owned) {
        if (n > 0) this.q.addOwned.run(id, n);
        else if (n < 0) this.q.takeOwned.run(-n, id);
      }
      this.applyHeld(held);
      if (opts.history !== false && out.length) {
        this.recordCells(playerId, code, out.map(({ pixel: { x, y } }) => ({ x, y, t: now })));
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return out;
  }

  /**
   * Deletes an account and everything it made: its pixels come off the map (pixels others have
   * drawn over since are theirs, and stay), its strokes leave the time-lapse, and its sessions,
   * sign-ins, email, counts and achievements go. Returns the pixels that came off the map.
   */
  deletePlayer(playerId: number): Cell[] {
    const erased: Cell[] = [];
    const tiles = this.q.heldTilesOf.all(playerId) as { tile: string }[];
    const side = 2 ** this.placeShift;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Where they hold pixels: the tiles of their held counts.
      for (const { tile } of tiles) {
        const [, tx, ty] = tile.split(':').map(Number);
        for (const r of this.blocks(tx * side, ty * side, tx * side + side - 1, ty * side + side - 1, true)) {
          const b = decodeBlock(r.data!);
          const { bx, by } = blockXY(r.id);
          let left = 0, changed = false;
          for (let i = 0; i < BLOCK_PIXELS; i++) {
            if (!b.team[i]) continue;
            if (b.owner[i] !== playerId) {
              left++;
              continue;
            }
            b.team[i] = 0;
            b.owner[i] = 0;
            b.minute[i] = 0;
            erased.push({ x: bx * BLOCK + (i & (BLOCK - 1)), y: by * BLOCK + (i >> BLOCK_SHIFT) });
            changed = true;
          }
          if (!changed) continue;
          if (left) this.putBlock(r.id, b);
          else this.q.dropBlock.run(r.id);
        }
      }
      for (const table of PLAYER_TABLES) this.db.prepare(`DELETE FROM ${table} WHERE player_id = ?`).run(playerId);
      this.db.prepare('DELETE FROM reports WHERE reporter_id = ?').run(playerId);
      this.db.prepare('DELETE FROM players WHERE id = ?').run(playerId);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    for (const key of this.openStrokes.keys()) if (key.startsWith(`${playerId}:`)) this.openStrokes.delete(key);
    return erased;
  }

  /**
   * A quick reader of cells' team codes (0: undrawn) for following the edges of loops: each block
   * is read once. It shows the map as it is now: make a new one after changes.
   */
  teamReader(): (x: number, y: number) => number {
    const cache = new Map<number, Uint8Array | null>();
    return (x, y) => {
      const id = blockId(x >> BLOCK_SHIFT, y >> BLOCK_SHIFT);
      let teams = cache.get(id);
      if (teams === undefined) {
        if (cache.size >= 4096) cache.clear(); // at most 16 MB
        const row = this.q.block.get(id) as { data: Uint8Array } | undefined;
        if (row) {
          const t = (teams = new Uint8Array(BLOCK_PIXELS));
          eachRun(row.data, (start, length, team) => t.fill(team, start, start + length));
        } else teams = null;
        cache.set(id, teams);
      }
      return teams ? teams[pixelIndex(x, y)] : 0;
    };
  }

  /** One cell (see paintCells): what changed, or null if it was already that team's. */
  paint(x: number, y: number, team: Team, playerId: number): Painted | null {
    return this.paintCells([{ x, y }], team, playerId)[0] ?? null;
  }

  private putBlock(id: number, b: BlockPixels) {
    const e = encodeBlock(b);
    this.q.putBlock.run(id, e.n, e.sx, e.sy, e.lastTeam, e.lastAt, e.data);
  }

  /** The ~1 km map tile of a pixel, keyed as in place_tiles (the last one is remembered: runs of pixels share one). */
  private lastTile = { tx: -1, ty: -1, key: '' };
  private tileOf(x: number, y: number) {
    const tx = x >> this.placeShift;
    const ty = y >> this.placeShift;
    const t = this.lastTile;
    if (t.tx !== tx || t.ty !== ty) this.lastTile = { tx, ty, key: `${PLACE_TILE_LEVEL}:${tx}:${ty}` };
    return this.lastTile.key;
  }

  private applyHeld(changes: HeldChanges) {
    for (const e of changes.entries) {
      if (e.n > 0) this.q.heldAdd.run(e.tile, e.player, e.hour, e.n);
      else if (e.n < 0) {
        // Pixels drawn over 400 days ago are counted in hour 0 (see compactCounts).
        if (!this.q.heldTake.run(-e.n, e.tile, e.player, e.hour).changes) this.q.heldTake.run(-e.n, e.tile, e.player, 0);
        this.q.heldDropEmpty.run(e.tile, e.player);
      }
    }
  }

  /**
   * Merges the counts of pixels drawn over 400 days ago (no time frame reaches back that far), so
   * the counts stay small however long the game runs. Returns how many counts were merged.
   */
  compactCounts(now = Date.now()): number {
    const before = Math.floor(now / HOUR) - HELD_KEEP_HOURS;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.q.heldCompact.run(before);
      const merged = Number(this.q.heldCompacted.run(before).changes);
      this.db.exec('COMMIT');
      return merged;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** Sets when a pixel was drawn (tests and maintenance), keeping the counts consistent. */
  backdate(x: number, y: number, at: number): boolean {
    const id = blockId(x >> BLOCK_SHIFT, y >> BLOCK_SHIFT);
    const row = this.q.block.get(id) as { data: Uint8Array } | undefined;
    if (!row) return false;
    const b = decodeBlock(row.data);
    const i = pixelIndex(x, y);
    if (!b.team[i]) return false;
    const tile = this.tileOf(x, y);
    const held = new HeldChanges();
    held.add(tile, b.owner[i], Math.floor(b.minute[i] / 60), -1);
    b.minute[i] = Math.floor(at / MINUTE);
    held.add(tile, b.owner[i], Math.floor(b.minute[i] / 60), 1);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.applyHeld(held);
      this.putBlock(id, b);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return true;
  }

  /** Stored blocks overlapping an inclusive cell rectangle: with their pixels, or only their summaries. */
  blocks(x0: number, y0: number, x1: number, y1: number, withData: boolean): BlockRow[] {
    const max = 2 ** this.gridLevel - 1;
    [x0, y0, x1, y1] = [Math.max(0, x0), Math.max(0, y0), Math.min(max, x1), Math.min(max, y1)];
    if (x1 < x0 || y1 < y0) return [];
    const [bx0, by0, bx1, by1] = [x0 >> BLOCK_SHIFT, y0 >> BLOCK_SHIFT, x1 >> BLOCK_SHIFT, y1 >> BLOCK_SHIFT];
    const q = withData ? this.q.blocks : this.q.blockSummaries;
    const rows: BlockRow[] = [];
    if (by1 - by0 < 256) {
      // Row by row: only the blocks inside are read.
      for (let by = by0; by <= by1; by++) for (const r of q.all(blockId(bx0, by), blockId(bx1, by))) rows.push(r as unknown as BlockRow);
    } else {
      for (const r of q.all(blockId(bx0, by0), blockId(bx1, by1)) as unknown as BlockRow[]) {
        const bx = r.id % BLOCK_ROW;
        if (bx >= bx0 && bx <= bx1) rows.push(r);
      }
    }
    return rows;
  }

  /** Calls `each` for every drawn pixel in an inclusive cell rectangle: its team code, holder and minute. */
  private eachPixel(
    x0: number, y0: number, x1: number, y1: number,
    each: (x: number, y: number, team: number, owner: number, minute: number) => void,
  ) {
    for (const r of this.blocks(x0, y0, x1, y1, true)) {
      const { bx, by } = blockXY(r.id);
      const ox = bx * BLOCK;
      const oy = by * BLOCK;
      const whole = ox >= x0 && oy >= y0 && ox + BLOCK - 1 <= x1 && oy + BLOCK - 1 <= y1;
      eachRun(r.data!, (start, length, team, owner, minute) => {
        if (!team) return;
        for (let k = start; k < start + length; k++) {
          const x = ox + (k & (BLOCK - 1));
          const y = oy + (k >> BLOCK_SHIFT);
          if (whole || (x >= x0 && x <= x1 && y >= y0 && y <= y1)) each(x, y, team, owner, minute);
        }
      });
    }
  }

  /** Drawn pixels inside an inclusive cell rectangle, as players see them: team only. */
  chunk(x0: number, y0: number, x1: number, y1: number): PixelDTO[] {
    const out: PixelDTO[] = [];
    this.eachPixel(x0, y0, x1, y1, (x, y, team, _owner, minute) => out.push({ x, y, team: teamOfCode(team)!, t: minute * MINUTE }));
    return out;
  }

  /** Drawn pixels inside an inclusive cell rectangle, with who drew each (tests and maintenance). */
  region(x0: number, y0: number, x1: number, y1: number): (PixelDTO & { owner: string })[] {
    const names = new Map<number, string>();
    const out: (PixelDTO & { owner: string })[] = [];
    this.eachPixel(x0, y0, x1, y1, (x, y, team, owner, minute) => {
      let name = names.get(owner);
      if (name === undefined) names.set(owner, (name = (this.q.playerById.get(owner) as Player | undefined)?.username ?? '?'));
      out.push({ x, y, team: teamOfCode(team)!, t: minute * MINUTE, owner: name });
    });
    return out;
  }

  pixel(x: number, y: number): PixelDTO | undefined {
    const row = this.q.block.get(blockId(x >> BLOCK_SHIFT, y >> BLOCK_SHIFT)) as { data: Uint8Array } | undefined;
    if (!row) return undefined;
    const b = decodeBlock(row.data);
    const i = pixelIndex(x, y);
    return b.team[i] ? { x, y, team: teamOfCode(b.team[i])!, t: b.minute[i] * MINUTE } : undefined;
  }

  /** A chunk's drawn pixels for the map, as runs (see ChunkRuns). */
  chunkRuns(cx: number, cy: number): number[] {
    const teams = new Uint8Array(CHUNK_PIXELS);
    const x0 = cx * CHUNK_SIZE;
    const y0 = cy * CHUNK_SIZE;
    for (const r of this.blocks(x0, y0, x0 + CHUNK_SIZE - 1, y0 + CHUNK_SIZE - 1, true)) {
      const { bx, by } = blockXY(r.id);
      const lx = bx * BLOCK - x0;
      const ly = by * BLOCK - y0;
      eachRun(r.data!, (start, length, team) => {
        if (!team) return;
        // A run can go on over several of the block's rows: copied a row at a time.
        for (let k = start; k < start + length; ) {
          const row = k >> BLOCK_SHIFT;
          const col = k & (BLOCK - 1);
          const n = Math.min(start + length - k, BLOCK - col);
          const at = (ly + row) * CHUNK_SIZE + lx + col;
          teams.fill(team, at, at + n);
          k += n;
        }
      });
    }
    return teamRuns(teams);
  }

  /**
   * Pixels per player in an inclusive cell rectangle, held now and drawn at or after `since` (0:
   * any time), counting only those `keep` accepts; most first.
   */
  tally(x0: number, y0: number, x1: number, y1: number, since: number, keep?: (x: number, y: number) => boolean): LeaderboardEntry[] {
    const from = Math.floor(since / MINUTE);
    const counts = new Map<number, number>();
    this.eachPixel(x0, y0, x1, y1, (x, y, _team, owner, minute) => {
      if (minute < from || (keep && !keep(x, y))) return;
      counts.set(owner, (counts.get(owner) ?? 0) + 1);
    });
    const rows: LeaderboardEntry[] = [];
    for (const [id, value] of counts) {
      const p = this.q.playerById.get(id) as Player | undefined;
      if (p) rows.push({ username: p.username, team: p.team, value });
    }
    return rows.sort((a, b) => b.value - a.value || a.username.localeCompare(b.username));
  }

  /**
   * Map tiles at `level` (0–grid level) where something has happened, busiest first: pixels drawn
   * there, and ~1 km place tiles looked up there (where players have been located).
   */
  activeTiles(level: number, gridLevel: number, placeTileLevel: number): { x: number; y: number; n: number }[] {
    const tally = new Map<string, { x: number; y: number; n: number }>();
    const add = (x: number, y: number, n: number) => {
      const k = `${x}:${y}`;
      const t = tally.get(k) ?? { x, y, n: 0 };
      t.n += n;
      tally.set(k, t);
    };
    const shift = gridLevel - BLOCK_SHIFT - level;
    if (shift >= 0) for (const r of this.q.blockTiles.all(shift, shift) as { tx: number; ty: number; n: number }[]) add(r.tx, r.ty, r.n);
    const placeShift = placeTileLevel - level;
    for (const { tile } of this.q.placeTileKeys.all() as { tile: string }[]) {
      const [lv, tx, ty] = tile.split(':').map(Number);
      if (lv === placeTileLevel && placeShift >= 0) add(tx >> placeShift, ty >> placeShift, 1);
    }
    return [...tally.values()].sort((a, b) => b.n - a.n);
  }

  /**
   * Drawn pixels per block of 2^shift × 2^shift cells, busiest first, as flat [x, y, n, …] where
   * (x, y) is the cell at the average position of the block's pixels: a heat spot drawn there stays
   * on top of the actual pixels at any zoom. Blocks of 64 cells or more are counted from the
   * stored blocks' totals (whole blocks); smaller ones pixel by pixel.
   */
  density(shift: number, x0: number, y0: number, x1: number, y1: number, limit: number): number[] {
    const spots = new Map<number, { n: number; sx: number; sy: number }>();
    const add = (hx: number, hy: number, n: number, sx: number, sy: number) => {
      const key = hy * 2 ** 31 + hx;
      const s = spots.get(key);
      if (s) {
        s.n += n;
        s.sx += sx;
        s.sy += sy;
      } else spots.set(key, { n, sx, sy });
    };
    if (shift >= BLOCK_SHIFT) {
      const s = shift - BLOCK_SHIFT;
      for (const r of this.blocks(x0, y0, x1, y1, false)) {
        const { bx, by } = blockXY(r.id);
        add(bx >> s, by >> s, r.n, bx * BLOCK * r.n + r.sx, by * BLOCK * r.n + r.sy);
      }
    } else {
      this.eachPixel(x0, y0, x1, y1, (x, y) => add(x >> shift, y >> shift, 1, x, y));
    }
    const out: number[] = [];
    for (const s of [...spots.values()].sort((a, b) => b.n - a.n).slice(0, limit)) {
      out.push(Math.round(s.sx / s.n), Math.round(s.sy / s.n), s.n);
    }
    return out;
  }

  // ---------- history (time-lapse) ----------
  /**
   * Adds pixels a player turned their team's color to the history. A player's changes in a chunk
   * over a few minutes make one stroke: per pixel, its step from the one before (zigzag varints x,
   * y, from the chunk's corner for the first) and the time since (varint, tenths of a second).
   */
  private recordCells(playerId: number, team: number, cells: { x: number; y: number; t: number }[]) {
    const byChunk = new Map<number, typeof cells>();
    let latest = 0;
    for (const c of cells) {
      const chunk = (c.y >> CHUNK_SHIFT) * BLOCK_ROW + (c.x >> CHUNK_SHIFT);
      const list = byChunk.get(chunk);
      if (list) list.push(c);
      else byChunk.set(chunk, [c]);
      latest = Math.max(latest, c.t);
    }
    for (const [chunk, list] of byChunk) {
      const key = `${playerId}:${chunk}`;
      let s = this.openStrokes.get(key);
      let dirty = false;
      for (const c of list) {
        if (!s || s.team !== team || c.t - s.t0 > STROKE_MS || s.count >= STROKE_MAX) {
          if (s && dirty) this.saveStroke(s, chunk, playerId);
          s = { id: 0, team, t0: c.t, lastT: c.t, x: 0, y: 0, count: 0, w: new Writer() };
        }
        const x = c.x & (CHUNK_SIZE - 1);
        const y = c.y & (CHUNK_SIZE - 1);
        const dt = Math.max(0, Math.round((c.t - s.lastT) / 100));
        s.w.svarint(x - s.x);
        s.w.svarint(y - s.y);
        s.w.varint(dt);
        [s.x, s.y, s.lastT] = [x, y, s.lastT + dt * 100];
        s.count++;
        dirty = true;
      }
      if (s && dirty) this.saveStroke(s, chunk, playerId);
      if (s) this.openStrokes.set(key, s);
    }
    if (this.openStrokes.size > 10_000) {
      for (const [k, s] of this.openStrokes) if (latest - s.t0 > STROKE_MS) this.openStrokes.delete(k);
    }
  }

  private saveStroke(s: OpenStroke, chunk: number, playerId: number) {
    const data = s.w.bytes();
    if (s.id) this.q.updateStroke.run(data, s.id);
    else s.id = Number(this.q.insertStroke.run(chunk, playerId, s.team, 0, s.t0, data).lastInsertRowid);
  }

  /**
   * Adds a filled-in loop to the history, at time `t`: per chunk, its rows (varints: the step down
   * from the row before, the first x, then how many more), so even a huge loop takes little room.
   */
  recordFill(playerId: number, team: Team, spans: Span[], t: number) {
    // Trail times are kept to the nearest 0.1 s, so up to 50 ms late: 50 ms on, the fill comes
    // after the trail that closed it.
    t += 50;
    const byChunk = new Map<number, number[]>();
    for (const [y, x0, x1] of spans) {
      const cy = y >> CHUNK_SHIFT;
      for (let cx = x0 >> CHUNK_SHIFT; cx <= x1 >> CHUNK_SHIFT; cx++) {
        const left = cx * CHUNK_SIZE;
        const chunk = cy * BLOCK_ROW + cx;
        let list = byChunk.get(chunk);
        if (!list) byChunk.set(chunk, (list = []));
        list.push(y & (CHUNK_SIZE - 1), Math.max(x0, left) - left, Math.min(x1, left + CHUNK_SIZE - 1) - left);
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const [chunk, flat] of byChunk) {
        const rows: [number, number, number][] = [];
        for (let k = 0; k < flat.length; k += 3) rows.push([flat[k], flat[k + 1], flat[k + 2]]);
        rows.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        const w = new Writer();
        let y = 0;
        for (const [ry, a, b] of rows) {
          w.varint(ry - y);
          w.varint(a);
          w.varint(b - a);
          y = ry;
        }
        this.q.insertStroke.run(chunk, playerId, TEAM_CODE[team], 1, t, w.bytes());
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** The most recent `limit` changes in a rectangle, oldest first, each as its team's color. */
  edits(x0: number, y0: number, x1: number, y1: number, limit: number): EditTuple[] {
    const chunks: number[] = [];
    for (let cy = y0 >> CHUNK_SHIFT; cy <= y1 >> CHUNK_SHIFT; cy++) {
      for (let cx = x0 >> CHUNK_SHIFT; cx <= x1 >> CHUNK_SHIFT; cx++) chunks.push(cy * BLOCK_ROW + cx);
    }
    const strokes: EditTuple[][] = [];
    let count = 0;
    type StrokeRow = { chunk: number; team: number; kind: number; t: number; data: Uint8Array };
    for (const r of this.q.strokesIn.iterate(JSON.stringify(chunks)) as Iterable<StrokeRow>) {
      const team = teamOfCode(r.team);
      if (!team) continue;
      const color = TEAM_COLORS[team];
      const ox = (r.chunk % BLOCK_ROW) * CHUNK_SIZE;
      const oy = Math.floor(r.chunk / BLOCK_ROW) * CHUNK_SIZE;
      const list: EditTuple[] = [];
      const rd = new Reader(r.data);
      if (r.kind === 0) {
        let x = 0, y = 0, t = r.t;
        while (!rd.done) {
          x += rd.svarint();
          y += rd.svarint();
          t += rd.varint() * 100;
          const ax = ox + x, ay = oy + y;
          if (ax >= x0 && ax <= x1 && ay >= y0 && ay <= y1) list.push([ax, ay, color, t]);
        }
      } else {
        let y = 0;
        while (!rd.done) {
          y += rd.varint();
          const a = rd.varint();
          const b = a + rd.varint();
          const ay = oy + y;
          if (ay < y0 || ay > y1) continue;
          for (let x = Math.max(ox + a, x0); x <= Math.min(ox + b, x1); x++) list.push([x, ay, color, r.t, 1]);
        }
      }
      if (list.length) {
        strokes.push(list);
        count += list.length;
        if (count >= limit) break;
      }
    }
    // Newest strokes were read first; in the order drawn (a stroke spans a few minutes, so by time).
    const all = strokes.reverse().flat();
    all.sort((a, b) => a[3] - b[3]);
    return all.slice(-limit);
  }

  // ---------- achievements and levels ----------
  /** A player's counts (see shared/levels.ts); 0 for anything they have not done yet. */
  progress(playerId: number): Counts {
    const counts = Object.fromEntries(STAT_KEYS.map((k) => [k, 0])) as Counts;
    for (const r of this.q.progress.all(playerId) as { stat: string; value: number }[]) {
      if (r.stat in counts) counts[r.stat as StatKey] = r.value;
    }
    return counts;
  }

  /**
   * Adds what a player just did to their counts: `add` to the plain counts, and the days in
   * `marks` (each counted once, the first time). Their best "held at once" is updated from their
   * ownership counter.
   */
  recordProgress(
    playerId: number,
    add: Partial<Record<'painted' | 'distance' | 'captured' | 'loops', number>>,
    marks: { kind: 'days'; mark: number }[],
  ) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const [stat, n] of Object.entries(add)) if (n) this.q.addStat.run(playerId, stat, n);
      for (const { kind, mark } of marks) {
        if (this.q.addMark.run(playerId, kind, mark).changes) this.q.addStat.run(playerId, kind, 1);
      }
      this.q.bestOwned.run(playerId, playerId);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  // ---------- neighbourhood cache ----------
  hoodsAt(lng: number, lat: number): StoredHood[] {
    return this.q.hoodsAt.all(lng, lng, lat, lat) as unknown as StoredHood[];
  }

  hoodsIn(west: number, south: number, east: number, north: number): StoredHood[] {
    return this.q.hoodsIn.all(west, east, south, north) as unknown as StoredHood[];
  }

  saveHoods(tile: string, hoods: (Omit<StoredHood, 'rings'> & { rings: [number, number][][] })[]) {
    const now = Date.now();
    this.db.exec('BEGIN');
    try {
      for (const h of hoods) {
        this.q.upsertHood.run(h.id, h.name, h.kind, h.area, h.west, h.south, h.east, h.north, JSON.stringify(h.rings), now);
      }
      this.q.setCoverage.run(tile, now);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  coverage(tile: string): number | undefined {
    return (this.q.coverage.get(tile) as { fetched_at: number } | undefined)?.fetched_at;
  }

  // ---------- city / country ----------
  /**
   * Leaderboard rows (pixels held right now that were drawn at or after `since`; 0 = all time),
   * worldwide or in one city or country, most first.
   */
  boardRows(since: number, area?: { kind: 'city' | 'country'; id: number }): LeaderboardEntry[] {
    const hour = Math.floor(since / HOUR);
    const rows = !area
      ? this.q.boardWorld.all(hour)
      : area.kind === 'city'
        ? this.q.boardCity.all(area.id, hour)
        : this.q.boardCountry.all(area.id, hour);
    return rows as unknown as LeaderboardEntry[];
  }

  areaById(id: number): AreaRow | undefined {
    return this.q.areaById.get(id) as AreaRow | undefined;
  }

  areaByKey(key: string): AreaRow | undefined {
    return this.q.areaByKey.get(key) as AreaRow | undefined;
  }

  hoodById(id: string): StoredHood | undefined {
    return this.q.hoodById.get(id) as StoredHood | undefined;
  }

  /** Records a city's outline (null: OpenStreetMap has none), with its bounding box. */
  saveShape(id: number, osm: string | null, shape: { geometry: string; bbox: [number, number, number, number] } | null) {
    const [w, s, e, n] = shape?.bbox ?? [null, null, null, null];
    this.q.saveShape.run(id, osm, w, s, e, n, shape?.geometry ?? null, Date.now());
  }

  shape(id: number): ShapeRow | undefined {
    return this.q.shape.get(id) as ShapeRow | undefined;
  }

  /** City outlines overlapping a box. */
  shapesIn(west: number, south: number, east: number, north: number, limit = 200): (ShapeRow & { name: string })[] {
    return this.q.shapesIn.all(west, east, south, north, limit) as unknown as (ShapeRow & { name: string })[];
  }

  /** Cities whose outline has not been looked up yet, each with one of its lookup tiles. */
  citiesWithoutShape(limit: number): { id: number; tile: string }[] {
    return this.q.citiesWithoutShape.all(limit) as { id: number; tile: string }[];
  }

  /**
   * Pixels per team in each city (keyed by area id) or country (keyed by its "country:xx" key),
   * drawn at or after `since`.
   */
  teamsByArea(kind: 'city' | 'country', since: number): Map<string, Record<Team, number>> {
    const rows = (kind === 'city' ? this.q.cityTeams : this.q.countryTeams).all(Math.floor(since / HOUR)) as {
      id: number | string;
      team: Team;
      n: number;
    }[];
    const out = new Map<string, Record<Team, number>>();
    for (const r of rows) {
      const key = String(r.id);
      const t = out.get(key) ?? noTeams();
      t[r.team] += r.n;
      out.set(key, t);
    }
    return out;
  }

  /** The id of a city or country, added the first time it is seen. */
  areaId(kind: 'city' | 'country', key: string, name: string): number {
    return (this.q.areaId.get(kind, key, name) as { id: number }).id;
  }

  areaName(id: number): string | undefined {
    return (this.q.areaName.get(id) as { name: string } | undefined)?.name;
  }

  placeTile(tile: string): (PlaceIds & { fetched_at: number }) | undefined {
    return this.q.placeTile.get(tile) as (PlaceIds & { fetched_at: number }) | undefined;
  }

  /**
   * Records which city and country a ~1 km map tile is in. The leaderboards count a tile's pixels
   * for them from then on, including pixels drawn there before.
   */
  savePlaceTile(tile: string, place: PlaceIds) {
    this.q.setPlaceTile.run(tile, place.city, place.country, Date.now());
  }

  /** ~1 km map tiles (at PLACE_TILE_LEVEL) holding pixels whose city and country are not known yet. */
  unplacedTiles(limit: number): { tx: number; ty: number }[] {
    return (this.q.unplacedTiles.all(limit) as { tile: string }[]).map(({ tile }) => {
      const [, tx, ty] = tile.split(':').map(Number);
      return { tx, ty };
    });
  }

  close() {
    this.db.close();
  }
}

/** Ids in the areas table; 0 = none (e.g. at sea). */
export interface AreaRow {
  id: number;
  kind: 'city' | 'country';
  key: string;
  name: string;
}
export interface ShapeRow {
  id: number;
  osm: string | null;
  west: number | null;
  south: number | null;
  east: number | null;
  north: number | null;
  geometry: string | null;
  fetched_at: number;
}

export interface PlaceIds {
  city: number;
  country: number;
}
