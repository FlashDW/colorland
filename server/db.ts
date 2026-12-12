/**
 * Persistence layer. All SQL lives here so the store can later be swapped for
 * PostgreSQL/PostGIS without touching game logic.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { hashToken, newToken } from './auth.js';
import { ERASED } from '../shared/protocol.js';
import { STAT_KEYS, levelOf, xpOf, type Counts, type StatKey } from '../shared/levels.js';
import type {
  CanvasId,
  CanvasStats,
  EditTuple,
  LeaderboardEntry,
  PixelDTO,
  PlayerStats,
  Team,
} from '../shared/protocol.js';
import type { StoredCharges } from '../shared/charges.js';

export interface Player {
  id: number;
  username: string;
  team: Team;
}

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

/**
 * 1: two canvases, teams, passwords. 2: session tokens stored hashed. 3: each pixel records the city
 * and country it is in (for city and country leaderboards).
 */
const SCHEMA_VERSION = 3;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS players (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT,
    team          TEXT NOT NULL CHECK (team IN ('red', 'blue')),
    created_at    INTEGER NOT NULL,
    -- 1: other players see this player's pixels without their name.
    hide_name     INTEGER NOT NULL DEFAULT 0
  );
  -- One row per signed-in device. 'token' holds the SHA-256 of the device's token, never the token.
  CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    player_id  INTEGER NOT NULL REFERENCES players(id),
    created_at INTEGER NOT NULL
  );
  -- Only pixels that have ever been edited are stored; every other pixel is white.
  -- city/country: ids in "areas" for where the pixel is, from a lookup of its ~1 km map tile
  -- (NULL: not looked up yet; 0: looked up, none, e.g. at sea).
  CREATE TABLE IF NOT EXISTS pixels (
    canvas     TEXT NOT NULL,
    x          INTEGER NOT NULL,
    y          INTEGER NOT NULL,
    color      INTEGER NOT NULL,
    owner_id   INTEGER NOT NULL REFERENCES players(id),
    updated_at INTEGER NOT NULL,
    city       INTEGER,
    country    INTEGER,
    PRIMARY KEY (canvas, x, y)
  ) WITHOUT ROWID;
  -- Append-only history of every successful edit (used for time-lapse replay). color -1: erased.
  CREATE TABLE IF NOT EXISTS edits (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    canvas     TEXT NOT NULL,
    x          INTEGER NOT NULL,
    y          INTEGER NOT NULL,
    color      INTEGER NOT NULL,
    player_id  INTEGER NOT NULL REFERENCES players(id),
    created_at INTEGER NOT NULL
  );
  -- Pixels each player currently owns on each canvas.
  CREATE TABLE IF NOT EXISTS ownership (
    player_id INTEGER NOT NULL REFERENCES players(id),
    canvas    TEXT NOT NULL,
    owned     INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (player_id, canvas)
  ) WITHOUT ROWID;
  -- Paint charges per player per canvas: the count they had at time "at" (ms); see shared/charges.ts.
  CREATE TABLE IF NOT EXISTS charges (
    player_id INTEGER NOT NULL REFERENCES players(id),
    canvas    TEXT NOT NULL,
    count     INTEGER NOT NULL,
    at        INTEGER NOT NULL,
    PRIMARY KEY (player_id, canvas)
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
  -- The different days, places and colours each player has painted on, in and with (kind: the count
  -- they add to). A day is a UTC day number; a place a ~1 km map tile; a colour 0xRRGGBB.
  CREATE TABLE IF NOT EXISTS progress_marks (
    player_id INTEGER NOT NULL REFERENCES players(id),
    kind      TEXT NOT NULL,
    mark      INTEGER NOT NULL,
    PRIMARY KEY (player_id, kind, mark)
  ) WITHOUT ROWID;
  -- One-off jobs already done on this database (e.g. 'progress': past painting counted).
  CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  -- City borders (GeoJSON Polygon/MultiPolygon, from OpenStreetMap) for drawing on the map.
  -- geometry NULL: looked up, but OpenStreetMap has no outline for this city (e.g. a village point).
  CREATE TABLE IF NOT EXISTS area_shapes (
    id         INTEGER PRIMARY KEY,
    osm        TEXT,
    west REAL, south REAL, east REAL, north REAL,
    geometry   TEXT,
    fetched_at INTEGER NOT NULL
  );
`;

const INDEXES = `
  CREATE INDEX IF NOT EXISTS sessions_player ON sessions (player_id);
  CREATE INDEX IF NOT EXISTS pixels_owner ON pixels (owner_id);
  CREATE INDEX IF NOT EXISTS edits_area ON edits (canvas, x, y);
  CREATE INDEX IF NOT EXISTS ownership_rank ON ownership (canvas, owned DESC);
  CREATE INDEX IF NOT EXISTS hoods_bbox ON neighbourhoods (west, east, south, north);
  CREATE INDEX IF NOT EXISTS pixels_recent ON pixels (canvas, updated_at);
  CREATE INDEX IF NOT EXISTS pixels_city ON pixels (canvas, city, updated_at);
  CREATE INDEX IF NOT EXISTS pixels_country ON pixels (canvas, country, updated_at);
  CREATE INDEX IF NOT EXISTS pixels_unplaced ON pixels (x, y) WHERE country IS NULL;
  CREATE INDEX IF NOT EXISTS area_shapes_bbox ON area_shapes (west, east, south, north);
`;

const randomTeam = (): Team => (Math.random() < 0.5 ? 'red' : 'blue');

export class Store {
  private db: DatabaseSync;
  private q: Record<string, ReturnType<DatabaseSync['prepare']>>;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    // busy_timeout: if another process briefly holds the database, wait instead of failing.
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.migrate();
    const p = (sql: string) => this.db.prepare(sql);
    this.q = {
      insertPlayer: p('INSERT INTO players (username, password_hash, team, created_at) VALUES (?, ?, ?, ?)'),
      insertSession: p('INSERT INTO sessions (token, player_id, created_at) VALUES (?, ?, ?)'),
      deleteSession: p('DELETE FROM sessions WHERE token = ?'),
      deleteOtherSessions: p('DELETE FROM sessions WHERE player_id = ? AND token != ?'),
      playerByToken: p(`SELECT pl.id, pl.username, pl.team FROM sessions s JOIN players pl ON pl.id = s.player_id WHERE s.token = ?`),
      authRow: p('SELECT id, username, team, password_hash FROM players WHERE username = ?'),
      passwordById: p('SELECT password_hash FROM players WHERE id = ?'),
      setPassword: p('UPDATE players SET password_hash = ? WHERE id = ?'),
      playerByName: p('SELECT id, username, team FROM players WHERE username = ?'),
      playerById: p('SELECT id, username, team FROM players WHERE id = ?'),
      owned: p('SELECT owned FROM ownership WHERE player_id = ? AND canvas = ?'),
      rank: p('SELECT COUNT(*) + 1 AS r FROM ownership WHERE canvas = ? AND owned > ?'),
      top: p(`SELECT pl.username, pl.team, o.owned AS value FROM ownership o JOIN players pl ON pl.id = o.player_id
              WHERE o.canvas = ? AND o.owned > 0 ORDER BY o.owned DESC, pl.id ASC LIMIT ?`),
      teamTotals: p(`SELECT pl.team, SUM(o.owned) AS n FROM ownership o JOIN players pl ON pl.id = o.player_id
                     WHERE o.canvas = ? GROUP BY pl.team`),
      playerCount: p('SELECT COUNT(*) AS n FROM players'),
      prevPixel: p('SELECT owner_id, color FROM pixels WHERE canvas = ? AND x = ? AND y = ?'),
      upsertPixel: p(`INSERT INTO pixels (canvas, x, y, color, owner_id, updated_at, city, country) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                      ON CONFLICT (canvas, x, y) DO UPDATE SET color = excluded.color, owner_id = excluded.owner_id,
                        updated_at = excluded.updated_at, city = COALESCE(excluded.city, pixels.city),
                        country = COALESCE(excluded.country, pixels.country)`),
      insertEdit: p('INSERT INTO edits (canvas, x, y, color, player_id, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
      addOwned: p(`INSERT INTO ownership (player_id, canvas, owned) VALUES (?, ?, ?)
                   ON CONFLICT (player_id, canvas) DO UPDATE SET owned = owned + excluded.owned`),
      region: p(`SELECT p.x, p.y, p.color, pl.username AS owner, pl.team AS team, p.updated_at AS t
                 FROM pixels p JOIN players pl ON pl.id = p.owner_id
                 WHERE p.canvas = ? AND p.x BETWEEN ? AND ? AND p.y BETWEEN ? AND ?`),
      // The same, as one player sees them: without the names of players who hide them (but their own).
      regionSeen: p(`SELECT p.x, p.y, p.color, CASE WHEN pl.hide_name = 0 OR pl.id = ? THEN pl.username END AS owner,
                       pl.team AS team, p.updated_at AS t
                     FROM pixels p JOIN players pl ON pl.id = p.owner_id
                     WHERE p.canvas = ? AND p.x BETWEEN ? AND ? AND p.y BETWEEN ? AND ?`),
      hidesName: p('SELECT hide_name FROM players WHERE id = ?'),
      setHideName: p('UPDATE players SET hide_name = ? WHERE id = ?'),
      deletePixel: p('DELETE FROM pixels WHERE canvas = ? AND x = ? AND y = ?'),
      regionColors: p(`SELECT x, y, color FROM pixels WHERE canvas = ? AND x BETWEEN ? AND ? AND y BETWEEN ? AND ?
                       ORDER BY updated_at ASC`),
      density: p(`SELECT (x >> ?) AS bx, (y >> ?) AS by, COUNT(*) AS n,
                    CAST(ROUND(AVG(x)) AS INTEGER) AS ax, CAST(ROUND(AVG(y)) AS INTEGER) AS ay FROM pixels
                  WHERE canvas = ? AND x BETWEEN ? AND ? AND y BETWEEN ? AND ?
                  GROUP BY bx, by ORDER BY n DESC LIMIT ?`),
      pixel: p(`SELECT p.x, p.y, p.color, pl.username AS owner, pl.team AS team, p.updated_at AS t
                FROM pixels p JOIN players pl ON pl.id = p.owner_id WHERE p.canvas = ? AND p.x = ? AND p.y = ?`),
      edits: p(`SELECT x, y, color, created_at AS t FROM edits WHERE canvas = ? AND x BETWEEN ? AND ? AND y BETWEEN ? AND ?
                ORDER BY id DESC LIMIT ?`),
      hoodsAt: p(`SELECT * FROM neighbourhoods WHERE west <= ? AND east >= ? AND south <= ? AND north >= ?`),
      hoodsIn: p(`SELECT * FROM neighbourhoods WHERE east >= ? AND west <= ? AND north >= ? AND south <= ?`),
      upsertHood: p(`INSERT INTO neighbourhoods (id, name, kind, area, west, south, east, north, rings, fetched_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT (id) DO UPDATE SET name = excluded.name, kind = excluded.kind, area = excluded.area,
                       west = excluded.west, south = excluded.south, east = excluded.east, north = excluded.north,
                       rings = excluded.rings, fetched_at = excluded.fetched_at`),
      coverage: p('SELECT fetched_at FROM hood_coverage WHERE tile = ?'),
      charges: p('SELECT count, at FROM charges WHERE player_id = ? AND canvas = ?'),
      setCharges: p('INSERT OR REPLACE INTO charges (player_id, canvas, count, at) VALUES (?, ?, ?, ?)'),
      setCoverage: p('INSERT OR REPLACE INTO hood_coverage (tile, fetched_at) VALUES (?, ?)'),
      // Leaderboards for a time frame and/or a city or country: pixels owned right now, counting
      // only those painted since a moment (0 = all time).
      boardWorld: p(`SELECT pl.username, pl.team, c.value FROM (
                       SELECT owner_id, COUNT(*) AS value FROM pixels WHERE canvas = ? AND updated_at >= ? GROUP BY owner_id
                     ) c JOIN players pl ON pl.id = c.owner_id ORDER BY c.value DESC, pl.username`),
      boardCity: p(`SELECT pl.username, pl.team, c.value FROM (
                      SELECT owner_id, COUNT(*) AS value FROM pixels WHERE canvas = ? AND city = ? AND updated_at >= ? GROUP BY owner_id
                    ) c JOIN players pl ON pl.id = c.owner_id ORDER BY c.value DESC, pl.username`),
      boardCountry: p(`SELECT pl.username, pl.team, c.value FROM (
                         SELECT owner_id, COUNT(*) AS value FROM pixels WHERE canvas = ? AND country = ? AND updated_at >= ? GROUP BY owner_id
                       ) c JOIN players pl ON pl.id = c.owner_id ORDER BY c.value DESC, pl.username`),
      areaId: p(`INSERT INTO areas (kind, key, name) VALUES (?, ?, ?)
                 ON CONFLICT (key) DO UPDATE SET name = excluded.name RETURNING id`),
      areaName: p('SELECT name FROM areas WHERE id = ?'),
      placeTile: p('SELECT city, country, fetched_at FROM place_tiles WHERE tile = ?'),
      setPlaceTile: p('INSERT OR REPLACE INTO place_tiles (tile, city, country, fetched_at) VALUES (?, ?, ?, ?)'),
      stampPlaces: p(`UPDATE pixels SET city = ?, country = ?
                      WHERE canvas = ? AND x BETWEEN ? AND ? AND y BETWEEN ? AND ? AND country IS NULL`),
      paintedTiles: p('SELECT (x >> ?) AS tx, (y >> ?) AS ty, COUNT(*) AS n FROM pixels GROUP BY tx, ty'),
      placeTileKeys: p('SELECT tile FROM place_tiles'),
      unplacedTiles: p('SELECT DISTINCT (x >> ?) AS tx, (y >> ?) AS ty FROM pixels WHERE country IS NULL LIMIT ?'),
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
      // The most pixels a player has owned at once (on either canvas).
      bestOwned: p(`INSERT INTO progress (player_id, stat, value)
                      SELECT ?, 'owned', COALESCE(MAX(owned), 0) FROM ownership WHERE player_id = ?
                    ON CONFLICT (player_id, stat) DO UPDATE SET value = MAX(value, excluded.value)`),
      addMark: p('INSERT OR IGNORE INTO progress_marks (player_id, kind, mark) VALUES (?, ?, ?)'),
      teamOf: p('SELECT team FROM players WHERE id = ?'),
      metaGet: p('SELECT value FROM meta WHERE key = ?'),
      metaSet: p('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)'),
      // Pixels per team in every city / country (for colouring areas by the team that is winning).
      cityTeams: p(`SELECT p.city AS id, pl.team, COUNT(*) AS n FROM pixels p JOIN players pl ON pl.id = p.owner_id
                    WHERE p.canvas = ? AND p.city > 0 AND p.updated_at >= ? GROUP BY p.city, pl.team`),
      countryTeams: p(`SELECT a.key AS id, pl.team, COUNT(*) AS n FROM pixels p JOIN players pl ON pl.id = p.owner_id
                       JOIN areas a ON a.id = p.country
                       WHERE p.canvas = ? AND p.country > 0 AND p.updated_at >= ? GROUP BY p.country, pl.team`),
    };
  }

  /** Creates the schema, or upgrades an older database in place, step by step. */
  private migrate() {
    // Foreign-key checks are off while tables are renamed, copied and dropped (SQLite's advice for
    // schema changes; it only works outside a transaction) and back on afterwards.
    this.db.exec('PRAGMA foreign_keys = OFF');
    // IMMEDIATE takes the write lock before the version is read, so two servers starting at the same
    // moment cannot both run an upgrade: the second waits, then sees the database is up to date.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const version = (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
      if (version > SCHEMA_VERSION) {
        throw new Error(`This database was made by a newer version of Colorland (schema ${version}). Update the game.`);
      }
      if (version === SCHEMA_VERSION) {
        this.db.exec(SCHEMA + INDEXES);
      } else {
        const hasOld = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'players'").get();
        if (version === 0 && hasOld) {
          this.db.exec(`
            ALTER TABLE players RENAME TO players_v0;
            ALTER TABLE pixels  RENAME TO pixels_v0;
            ALTER TABLE edits   RENAME TO edits_v0;
          `);
          this.db.exec(SCHEMA);
          this.db.exec(`
            INSERT INTO players (id, username, password_hash, team, created_at)
              SELECT id, username, NULL, CASE WHEN abs(random()) % 2 = 0 THEN 'red' ELSE 'blue' END, created_at FROM players_v0;
            INSERT INTO sessions (token, player_id, created_at) SELECT token, id, created_at FROM players_v0;
            INSERT INTO pixels (canvas, x, y, color, owner_id, updated_at)
              SELECT 'free', x, y, color, owner_id, updated_at FROM pixels_v0;
            INSERT INTO edits (canvas, x, y, color, player_id, created_at)
              SELECT 'free', x, y, color, player_id, created_at FROM edits_v0 ORDER BY id;
            INSERT INTO ownership (player_id, canvas, owned)
              SELECT owner_id, 'free', COUNT(*) FROM pixels GROUP BY owner_id;
            DROP TABLE pixels_v0;
            DROP TABLE edits_v0;
            DROP TABLE players_v0;
          `);
        } else {
          this.db.exec(SCHEMA);
        }
        if (version < 2) {
          // v2: store only a hash of each session token. Existing devices stay signed in.
          const rows = this.db.prepare('SELECT token FROM sessions').all() as { token: string }[];
          const update = this.db.prepare('UPDATE sessions SET token = ? WHERE token = ?');
          for (const { token } of rows) update.run(hashToken(token), token);
        }
        // v3: where each pixel is (city, country). Existing pixels are filled in by background lookups.
        const pixelColumns = (this.db.prepare('PRAGMA table_info(pixels)').all() as { name: string }[]).map((c) => c.name);
        if (!pixelColumns.includes('city')) this.db.exec('ALTER TABLE pixels ADD COLUMN city INTEGER');
        if (!pixelColumns.includes('country')) this.db.exec('ALTER TABLE pixels ADD COLUMN country INTEGER');
        this.db.exec(INDEXES);
        this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      }
      // Columns added since, which older versions of the game simply ignore (so a database can still
      // be opened by them, e.g. after a rollback): players.hide_name.
      const playerColumns = (this.db.prepare('PRAGMA table_info(players)').all() as { name: string }[]).map((c) => c.name);
      if (!playerColumns.includes('hide_name')) this.db.exec('ALTER TABLE players ADD COLUMN hide_name INTEGER NOT NULL DEFAULT 0');
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON');
    }
  }

  // ---------- accounts ----------
  /** Creates a player (with an already-hashed password) and a session for this device. */
  createPlayer(username: string, passwordHash: string): Player & { token: string } {
    const team = randomTeam();
    const res = this.q.insertPlayer.run(username, passwordHash, team, Date.now());
    const id = Number(res.lastInsertRowid);
    return { id, username, team, token: this.createSession(id) };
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

  /** Whether this player keeps their name off their pixels (for everyone but themselves). */
  hidesName(playerId: number): boolean {
    return !!(this.q.hidesName.get(playerId) as { hide_name: number } | undefined)?.hide_name;
  }

  setHideName(playerId: number, hide: boolean) {
    this.q.setHideName.run(hide ? 1 : 0, playerId);
  }

  teamOf(playerId: number): Team | undefined {
    return (this.q.teamOf.get(playerId) as { team: Team } | undefined)?.team;
  }

  playerByName(username: string): Player | undefined {
    return this.q.playerByName.get(username) as Player | undefined;
  }

  // ---------- stats & leaderboards ----------
  private canvasStats(playerId: number, canvas: CanvasId): CanvasStats {
    const owned = (this.q.owned.get(playerId, canvas) as { owned: number } | undefined)?.owned ?? 0;
    return { owned, rank: (this.q.rank.get(canvas, owned) as { r: number }).r };
  }

  statsById(id: number): PlayerStats {
    const p = this.q.playerById.get(id) as unknown as Player;
    return {
      username: p.username,
      team: p.team,
      free: this.canvasStats(id, 'free'),
      battle: this.canvasStats(id, 'battle'),
      level: levelOf(xpOf(this.progress(id))),
    };
  }

  stats(username: string): PlayerStats | undefined {
    const p = this.playerByName(username);
    return p ? this.statsById(p.id) : undefined;
  }

  worldLeaderboard(canvas: CanvasId, limit = 20) {
    const teams: Record<Team, number> = { red: 0, blue: 0 };
    for (const row of this.q.teamTotals.all(canvas) as { team: Team; n: number }[]) teams[row.team] = row.n ?? 0;
    return {
      entries: this.q.top.all(canvas, limit) as unknown as LeaderboardEntry[],
      teams,
      players: (this.q.playerCount.get() as { n: number }).n,
    };
  }

  // ---------- pixels ----------
  /**
   * Applies one edit atomically: last write wins, history and ownership counters stay consistent.
   * No-ops (`changed: false`): on the free canvas, repainting your own pixel the colour it already is;
   * on the battle canvas, painting a pixel that is already your team's colour.
   */
  paint(canvas: CanvasId, x: number, y: number, color: number, playerId: number, place?: PlaceIds | null) {
    const now = Date.now();
    let prev: { owner_id: number; color: number } | undefined;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      prev = this.q.prevPixel.get(canvas, x, y) as typeof prev;
      const noop =
        prev && prev.color === color && (canvas === 'battle' || prev.owner_id === playerId);
      if (noop) {
        this.db.exec('ROLLBACK');
        return { pixel: this.pixel(canvas, x, y)!, prevOwnerId: prev!.owner_id, changed: false };
      }
      this.q.upsertPixel.run(canvas, x, y, color, playerId, now, place?.city ?? null, place?.country ?? null);
      this.q.insertEdit.run(canvas, x, y, color, playerId, now);
      if (!prev || prev.owner_id !== playerId) {
        this.q.addOwned.run(playerId, canvas, 1);
        if (prev) this.q.addOwned.run(prev.owner_id, canvas, -1);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return { pixel: this.pixel(canvas, x, y)!, prevOwnerId: prev?.owner_id ?? null, changed: true };
  }

  /**
   * Makes a pixel unpainted again (Free draw's eraser): it leaves its owner's count, and the history
   * records it as colour ERASED. An unpainted pixel stays as it is (`changed: false`).
   */
  erase(canvas: CanvasId, x: number, y: number, playerId: number) {
    const now = Date.now();
    const gone: PixelDTO = { x, y, color: ERASED, owner: null, t: now };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const prev = this.q.prevPixel.get(canvas, x, y) as { owner_id: number } | undefined;
      if (!prev) {
        this.db.exec('ROLLBACK');
        return { pixel: gone, prevOwnerId: null, changed: false };
      }
      this.q.deletePixel.run(canvas, x, y);
      this.q.insertEdit.run(canvas, x, y, ERASED, playerId, now);
      this.q.addOwned.run(prev.owner_id, canvas, -1);
      this.db.exec('COMMIT');
      return { pixel: gone, prevOwnerId: prev.owner_id, changed: true };
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** Painted pixels inside an inclusive cell rectangle. */
  region(canvas: CanvasId, x0: number, y0: number, x1: number, y1: number): PixelDTO[] {
    return this.q.region.all(canvas, x0, x1, y0, y1) as unknown as PixelDTO[];
  }

  /**
   * Map tiles at `level` (0–grid level) where something has happened, busiest first: pixels painted
   * there (either canvas), and ~1 km place tiles looked up there (where players have been located).
   */
  activeTiles(level: number, gridLevel: number, placeTileLevel: number): { x: number; y: number; n: number }[] {
    const tally = new Map<string, { x: number; y: number; n: number }>();
    const add = (x: number, y: number, n: number) => {
      const k = `${x}:${y}`;
      const t = tally.get(k) ?? { x, y, n: 0 };
      t.n += n;
      tally.set(k, t);
    };
    const shift = gridLevel - level;
    for (const r of this.q.paintedTiles.all(shift, shift) as { tx: number; ty: number; n: number }[]) add(r.tx, r.ty, r.n);
    const placeShift = placeTileLevel - level;
    for (const { tile } of this.q.placeTileKeys.all() as { tile: string }[]) {
      const [lv, tx, ty] = tile.split(':').map(Number);
      if (lv === placeTileLevel && placeShift >= 0) add(tx >> placeShift, ty >> placeShift, 1);
    }
    return [...tally.values()].sort((a, b) => b.n - a.n);
  }

  /** The same, as player `viewerId` (0: nobody signed in) may see them: see hidesName. */
  regionSeenBy(canvas: CanvasId, x0: number, y0: number, x1: number, y1: number, viewerId: number): PixelDTO[] {
    return this.q.regionSeen.all(viewerId, canvas, x0, x1, y0, y1) as unknown as PixelDTO[];
  }

  regionColors(canvas: CanvasId, x0: number, y0: number, x1: number, y1: number) {
    return this.q.regionColors.all(canvas, x0, x1, y0, y1) as unknown as { x: number; y: number; color: number }[];
  }

  /**
   * Painted pixels per block of 2^shift × 2^shift cells, busiest first, as flat [x, y, n, …] where
   * (x, y) is the cell at the average position of the block's pixels: a heat spot drawn there stays
   * on top of the actual pixels at any zoom.
   */
  density(canvas: CanvasId, shift: number, x0: number, y0: number, x1: number, y1: number, limit: number): number[] {
    const rows = this.q.density.all(shift, shift, canvas, x0, x1, y0, y1, limit) as { ax: number; ay: number; n: number }[];
    const out: number[] = [];
    for (const r of rows) out.push(r.ax, r.ay, r.n);
    return out;
  }

  pixel(canvas: CanvasId, x: number, y: number): PixelDTO | undefined {
    return this.q.pixel.get(canvas, x, y) as unknown as PixelDTO | undefined;
  }

  /** The most recent `limit` edits in a rectangle, oldest first. */
  edits(canvas: CanvasId, x0: number, y0: number, x1: number, y1: number, limit: number): EditTuple[] {
    const rows = this.q.edits.all(canvas, x0, x1, y0, y1, limit) as { x: number; y: number; color: number; t: number }[];
    return rows.reverse().map((r) => [r.x, r.y, r.color, r.t]);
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
   * Adds what a player just did to their counts: `add` to the plain counts, and the days, places and
   * colours in `marks` (each counted once, the first time). Their best "owned at once" is updated
   * from their ownership counters.
   */
  recordProgress(
    playerId: number,
    add: Partial<Record<'painted' | 'battle' | 'captured', number>>,
    marks: { kind: 'days' | 'places' | 'colors'; mark: number }[],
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

  /**
   * Counts what everyone painted before achievements existed, from the edit history (once per
   * database: true when it did). `placeShift`: cells per place tile, as a shift (see placeMark).
   */
  countPastProgress(placeShift: number): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.q.metaGet.get('progress')) {
        this.db.exec('COMMIT');
        return false;
      }
      this.db.exec(`
        DELETE FROM progress;
        DELETE FROM progress_marks;
        INSERT INTO progress (player_id, stat, value)
          SELECT player_id, 'painted', COUNT(*) FROM edits WHERE color != ${ERASED} GROUP BY player_id;
        INSERT INTO progress (player_id, stat, value)
          SELECT player_id, 'battle', COUNT(*) FROM edits WHERE canvas = 'battle' GROUP BY player_id;
        INSERT INTO progress (player_id, stat, value)
          SELECT e.player_id, 'captured', COUNT(*) FROM (
            SELECT player_id, LAG(player_id) OVER (PARTITION BY x, y ORDER BY id) AS prev FROM edits WHERE canvas = 'battle'
          ) e JOIN players a ON a.id = e.player_id JOIN players b ON b.id = e.prev
          WHERE a.team != b.team GROUP BY e.player_id;
        INSERT INTO progress (player_id, stat, value)
          SELECT player_id, 'owned', MAX(owned) FROM ownership GROUP BY player_id;
        INSERT OR IGNORE INTO progress_marks (player_id, kind, mark)
          SELECT DISTINCT player_id, 'days', created_at / 86400000 FROM edits WHERE color != ${ERASED};
        INSERT OR IGNORE INTO progress_marks (player_id, kind, mark)
          SELECT DISTINCT player_id, 'colors', color FROM edits WHERE canvas = 'free' AND color != ${ERASED};
      `);
      this.db
        .prepare(
          `INSERT OR IGNORE INTO progress_marks (player_id, kind, mark)
             SELECT DISTINCT player_id, 'places', (x >> ?) * 65536 + (y >> ?) FROM edits WHERE color != ${ERASED}`,
        )
        .run(placeShift, placeShift);
      this.db.exec(`
        INSERT INTO progress (player_id, stat, value)
          SELECT player_id, kind, COUNT(*) FROM progress_marks GROUP BY player_id, kind;
      `);
      this.q.metaSet.run('progress', String(Date.now()));
      this.db.exec('COMMIT');
      return true;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  // ---------- paint charges ----------
  /** A player's stored paint charges on a canvas (see shared/charges.ts), or null if never used. */
  charges(playerId: number, canvas: CanvasId): StoredCharges | null {
    const row = this.q.charges.get(playerId, canvas) as { count: number; at: number } | undefined;
    return row ? { count: row.count, at: row.at } : null;
  }

  setCharges(playerId: number, canvas: CanvasId, c: StoredCharges) {
    this.q.setCharges.run(playerId, canvas, c.count, c.at);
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
   * Leaderboard rows (pixels owned right now that were painted at or after `since`; 0 = all time),
   * worldwide or in one city or country, most first.
   */
  boardRows(canvas: CanvasId, since: number, area?: { kind: 'city' | 'country'; id: number }): LeaderboardEntry[] {
    const rows = !area
      ? this.q.boardWorld.all(canvas, since)
      : area.kind === 'city'
        ? this.q.boardCity.all(canvas, area.id, since)
        : this.q.boardCountry.all(canvas, area.id, since);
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
   * painted at or after `since`.
   */
  teamsByArea(canvas: CanvasId, kind: 'city' | 'country', since: number): Map<string, Record<Team, number>> {
    const rows = (kind === 'city' ? this.q.cityTeams : this.q.countryTeams).all(canvas, since) as {
      id: number | string;
      team: Team;
      n: number;
    }[];
    const out = new Map<string, Record<Team, number>>();
    for (const r of rows) {
      const key = String(r.id);
      const t = out.get(key) ?? { red: 0, blue: 0 };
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

  /** Records where a map tile is, and fills that in on its pixels that do not know yet. */
  savePlaceTile(tile: string, place: PlaceIds, cells: { x0: number; y0: number; x1: number; y1: number }) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.q.setPlaceTile.run(tile, place.city, place.country, Date.now());
      this.stampPlaces(place, cells);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** Fills in the city and country of pixels in a cell rectangle that do not have them yet. */
  stampPlaces(place: PlaceIds, { x0, y0, x1, y1 }: { x0: number; y0: number; x1: number; y1: number }) {
    for (const canvas of ['free', 'battle'] as const) this.q.stampPlaces.run(place.city, place.country, canvas, x0, x1, y0, y1);
  }

  /** Map tiles (of 2^shift cells) holding pixels whose city and country are not known yet. */
  unplacedTiles(shift: number, limit: number): { tx: number; ty: number }[] {
    return this.q.unplacedTiles.all(shift, shift, limit) as { tx: number; ty: number }[];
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
