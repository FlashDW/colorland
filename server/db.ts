/**
 * Persistence layer. All SQL lives here so the store can later be swapped for
 * PostgreSQL/PostGIS without touching game logic.
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { hashToken, newToken } from './auth.js';
import { STAT_KEYS, levelOf, xpOf, type Counts, type StatKey } from '../shared/levels.js';
import { TEAMS, TEAM_COLORS, noTeams, type EditTuple, type LeaderboardEntry, type PixelDTO, type PlayerStats, type Team } from '../shared/protocol.js';
import type { Cell } from '../shared/grid.js';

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

/** A pixel that changed hands: who held it before (null: nobody), and for which team. */
export interface Painted {
  pixel: PixelDTO;
  prevOwnerId: number | null;
  prevTeam: Team | null;
}

/**
 * 1: two canvases, teams, passwords. 2: session tokens stored hashed. 3: each pixel records the city
 * and country it is in (for city and country leaderboards). 4: one map, four teams, drawn by walking.
 * Upgrading to 4 starts the game afresh: accounts and sign-ins are kept (each player is put on a
 * new random team), everything drawn and earned is erased, after a copy of the old database is
 * saved in "backups".
 */
const SCHEMA_VERSION = 4;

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
  -- Only pixels someone has drawn are stored; every other pixel is empty. team: whose color it
  -- is; owner_id: who drew it (for leaderboards only, never shown on the map).
  -- city/country: ids in "areas" for where the pixel is, from a lookup of its ~1 km map tile
  -- (NULL: not looked up yet; 0: looked up, none, e.g. at sea).
  CREATE TABLE IF NOT EXISTS pixels (
    x          INTEGER NOT NULL,
    y          INTEGER NOT NULL,
    team       TEXT NOT NULL,
    owner_id   INTEGER NOT NULL REFERENCES players(id),
    updated_at INTEGER NOT NULL,
    city       INTEGER,
    country    INTEGER,
    PRIMARY KEY (x, y)
  ) WITHOUT ROWID;
  -- Append-only history of every pixel that changed team (used for time-lapse replay).
  CREATE TABLE IF NOT EXISTS edits (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    x          INTEGER NOT NULL,
    y          INTEGER NOT NULL,
    team       TEXT NOT NULL,
    player_id  INTEGER NOT NULL REFERENCES players(id),
    created_at INTEGER NOT NULL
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
`;

const INDEXES = `
  CREATE INDEX IF NOT EXISTS sessions_player ON sessions (player_id);
  CREATE INDEX IF NOT EXISTS pixels_owner ON pixels (owner_id);
  CREATE INDEX IF NOT EXISTS edits_area ON edits (x, y);
  CREATE INDEX IF NOT EXISTS ownership_rank ON ownership (owned DESC);
  CREATE INDEX IF NOT EXISTS hoods_bbox ON neighbourhoods (west, east, south, north);
  CREATE INDEX IF NOT EXISTS pixels_recent ON pixels (updated_at);
  CREATE INDEX IF NOT EXISTS pixels_city ON pixels (city, updated_at);
  CREATE INDEX IF NOT EXISTS pixels_country ON pixels (country, updated_at);
  CREATE INDEX IF NOT EXISTS pixels_unplaced ON pixels (x, y) WHERE country IS NULL;
  CREATE INDEX IF NOT EXISTS area_shapes_bbox ON area_shapes (west, east, south, north);
`;

/** Tables of an older game, erased when upgrading to version 4 (the lookup caches are kept). */
const OLD_GAME_TABLES = ['pixels', 'edits', 'ownership', 'charges', 'progress', 'progress_marks', 'meta'];

/** Deals players out to the teams in turn, in a random order (so the teams differ by at most one). */
const DEAL_TEAMS_SQL = `CASE (ROW_NUMBER() OVER (ORDER BY random()) - 1) % ${TEAMS.length} ${TEAMS.map((t, i) => `WHEN ${i} THEN '${t}'`).join(' ')} END`;

export class Store {
  private db: DatabaseSync;
  private q: Record<string, ReturnType<DatabaseSync['prepare']>>;

  constructor(private path: string) {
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
      setTeam: p('UPDATE players SET team = ? WHERE id = ?'),
      teamSizes: p('SELECT team, COUNT(*) AS n FROM players GROUP BY team'),
      playerByName: p('SELECT id, username, team FROM players WHERE username = ?'),
      playerById: p('SELECT id, username, team FROM players WHERE id = ?'),
      owned: p('SELECT owned FROM ownership WHERE player_id = ?'),
      rank: p('SELECT COUNT(*) + 1 AS r FROM ownership WHERE owned > ?'),
      top: p(`SELECT pl.username, pl.team, o.owned AS value FROM ownership o JOIN players pl ON pl.id = o.player_id
              WHERE o.owned > 0 ORDER BY o.owned DESC, pl.id ASC LIMIT ?`),
      teamTotals: p(`SELECT pl.team, SUM(o.owned) AS n FROM ownership o JOIN players pl ON pl.id = o.player_id GROUP BY pl.team`),
      playerCount: p('SELECT COUNT(*) AS n FROM players'),
      prevPixel: p('SELECT owner_id, team FROM pixels WHERE x = ? AND y = ?'),
      upsertPixel: p(`INSERT INTO pixels (x, y, team, owner_id, updated_at, city, country) VALUES (?, ?, ?, ?, ?, ?, ?)
                      ON CONFLICT (x, y) DO UPDATE SET team = excluded.team, owner_id = excluded.owner_id,
                        updated_at = excluded.updated_at, city = COALESCE(excluded.city, pixels.city),
                        country = COALESCE(excluded.country, pixels.country)`),
      insertEdit: p('INSERT INTO edits (x, y, team, player_id, created_at) VALUES (?, ?, ?, ?, ?)'),
      addOwned: p(`INSERT INTO ownership (player_id, owned) VALUES (?, ?)
                   ON CONFLICT (player_id) DO UPDATE SET owned = owned + excluded.owned`),
      // With who drew each pixel: for counting leaderboards, never sent to players.
      region: p(`SELECT p.x, p.y, p.team, pl.username AS owner, p.updated_at AS t
                 FROM pixels p JOIN players pl ON pl.id = p.owner_id
                 WHERE p.x BETWEEN ? AND ? AND p.y BETWEEN ? AND ?`),
      chunk: p('SELECT x, y, team, updated_at AS t FROM pixels WHERE x BETWEEN ? AND ? AND y BETWEEN ? AND ?'),
      regionTeams: p(`SELECT x, y, team FROM pixels WHERE x BETWEEN ? AND ? AND y BETWEEN ? AND ? ORDER BY updated_at ASC`),
      density: p(`SELECT (x >> ?) AS bx, (y >> ?) AS by, COUNT(*) AS n,
                    CAST(ROUND(AVG(x)) AS INTEGER) AS ax, CAST(ROUND(AVG(y)) AS INTEGER) AS ay FROM pixels
                  WHERE x BETWEEN ? AND ? AND y BETWEEN ? AND ?
                  GROUP BY bx, by ORDER BY n DESC LIMIT ?`),
      pixel: p('SELECT x, y, team, updated_at AS t FROM pixels WHERE x = ? AND y = ?'),
      edits: p(`SELECT x, y, team, created_at AS t FROM edits WHERE x BETWEEN ? AND ? AND y BETWEEN ? AND ?
                ORDER BY id DESC LIMIT ?`),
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
      // only those drawn since a moment (0 = all time).
      boardWorld: p(`SELECT pl.username, pl.team, c.value FROM (
                       SELECT owner_id, COUNT(*) AS value FROM pixels WHERE updated_at >= ? GROUP BY owner_id
                     ) c JOIN players pl ON pl.id = c.owner_id ORDER BY c.value DESC, pl.username`),
      boardCity: p(`SELECT pl.username, pl.team, c.value FROM (
                      SELECT owner_id, COUNT(*) AS value FROM pixels WHERE city = ? AND updated_at >= ? GROUP BY owner_id
                    ) c JOIN players pl ON pl.id = c.owner_id ORDER BY c.value DESC, pl.username`),
      boardCountry: p(`SELECT pl.username, pl.team, c.value FROM (
                         SELECT owner_id, COUNT(*) AS value FROM pixels WHERE country = ? AND updated_at >= ? GROUP BY owner_id
                       ) c JOIN players pl ON pl.id = c.owner_id ORDER BY c.value DESC, pl.username`),
      areaId: p(`INSERT INTO areas (kind, key, name) VALUES (?, ?, ?)
                 ON CONFLICT (key) DO UPDATE SET name = excluded.name RETURNING id`),
      areaName: p('SELECT name FROM areas WHERE id = ?'),
      placeTile: p('SELECT city, country, fetched_at FROM place_tiles WHERE tile = ?'),
      setPlaceTile: p('INSERT OR REPLACE INTO place_tiles (tile, city, country, fetched_at) VALUES (?, ?, ?, ?)'),
      stampPlaces: p(`UPDATE pixels SET city = ?, country = ?
                      WHERE x BETWEEN ? AND ? AND y BETWEEN ? AND ? AND country IS NULL`),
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
      // The most pixels a player has held at once.
      bestOwned: p(`INSERT INTO progress (player_id, stat, value)
                      SELECT ?, 'owned', COALESCE(MAX(owned), 0) FROM ownership WHERE player_id = ?
                    ON CONFLICT (player_id, stat) DO UPDATE SET value = MAX(value, excluded.value)`),
      addMark: p('INSERT OR IGNORE INTO progress_marks (player_id, kind, mark) VALUES (?, ?, ?)'),
      teamOf: p('SELECT team FROM players WHERE id = ?'),
      // Pixels per team in every city / country (for coloring areas by the team that holds the most).
      cityTeams: p(`SELECT city AS id, team, COUNT(*) AS n FROM pixels
                    WHERE city > 0 AND updated_at >= ? GROUP BY city, team`),
      countryTeams: p(`SELECT a.key AS id, p.team, COUNT(*) AS n FROM pixels p JOIN areas a ON a.id = p.country
                       WHERE p.country > 0 AND p.updated_at >= ? GROUP BY p.country, p.team`),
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
    // An older game is about to be erased: keep a copy of it first.
    if (before < SCHEMA_VERSION && hasTable('players')) this.saveCopyBeforeReset();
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
      if (version < SCHEMA_VERSION && hasTable('players')) this.resetGame(version);
      this.db.exec(SCHEMA + INDEXES);
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON');
    }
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

  /** Saves a copy of the database as it is, in "backups" next to it (once). */
  private saveCopyBeforeReset() {
    if (this.path === ':memory:' || this.path === '') return;
    const dir = join(dirname(this.path), 'backups');
    const file = join(dir, `${basename(this.path).replace(/\.db$/, '')}-before-four-teams.db`);
    if (existsSync(file)) return;
    try {
      mkdirSync(dir, { recursive: true });
      this.db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
      console.log(`[upgrade] the game starts afresh with four teams; the old game is saved in ${file}`);
    } catch (e) {
      console.warn(`[upgrade] could not save a copy of the old game: ${(e as Error).message}`);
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

  /** Creates a player (with an already-hashed password) on the smallest team, and a session for this device. */
  createPlayer(username: string, passwordHash: string): Player & { token: string } {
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
   * changed, with who held them before; history and everyone's counters stay consistent.
   */
  paintCells(cells: Cell[], team: Team, playerId: number, placeOf?: (x: number, y: number) => PlaceIds | null | undefined): Painted[] {
    const now = Date.now();
    const out: Painted[] = [];
    const seen = new Set<string>();
    // How many pixels each player gains or loses, written once at the end.
    const owned = new Map<number, number>();
    const own = (id: number, n: number) => owned.set(id, (owned.get(id) ?? 0) + n);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const { x, y } of cells) {
        const key = `${x}:${y}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const prev = this.q.prevPixel.get(x, y) as { owner_id: number; team: Team } | undefined;
        if (prev?.team === team) continue;
        const place = placeOf?.(x, y);
        this.q.upsertPixel.run(x, y, team, playerId, now, place?.city ?? null, place?.country ?? null);
        this.q.insertEdit.run(x, y, team, playerId, now);
        own(playerId, 1);
        if (prev) own(prev.owner_id, -1);
        out.push({ pixel: { x, y, team, t: now }, prevOwnerId: prev?.owner_id ?? null, prevTeam: prev?.team ?? null });
      }
      for (const [id, n] of owned) if (n) this.q.addOwned.run(id, n);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return out;
  }

  /** One cell (see paintCells): what changed, or null if it was already that team's. */
  paint(x: number, y: number, team: Team, playerId: number, place?: PlaceIds | null): Painted | null {
    return this.paintCells([{ x, y }], team, playerId, () => place)[0] ?? null;
  }

  /** Drawn pixels inside an inclusive cell rectangle, with who drew each (for leaderboards only). */
  region(x0: number, y0: number, x1: number, y1: number): (PixelDTO & { owner: string })[] {
    return this.q.region.all(x0, x1, y0, y1) as unknown as (PixelDTO & { owner: string })[];
  }

  /** Drawn pixels inside an inclusive cell rectangle, as players see them: team only. */
  chunk(x0: number, y0: number, x1: number, y1: number): PixelDTO[] {
    return this.q.chunk.all(x0, x1, y0, y1) as unknown as PixelDTO[];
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
    const shift = gridLevel - level;
    for (const r of this.q.paintedTiles.all(shift, shift) as { tx: number; ty: number; n: number }[]) add(r.tx, r.ty, r.n);
    const placeShift = placeTileLevel - level;
    for (const { tile } of this.q.placeTileKeys.all() as { tile: string }[]) {
      const [lv, tx, ty] = tile.split(':').map(Number);
      if (lv === placeTileLevel && placeShift >= 0) add(tx >> placeShift, ty >> placeShift, 1);
    }
    return [...tally.values()].sort((a, b) => b.n - a.n);
  }

  /** Each drawn pixel's team in a rectangle, oldest first (for overview tiles). */
  regionTeams(x0: number, y0: number, x1: number, y1: number) {
    return this.q.regionTeams.all(x0, x1, y0, y1) as unknown as { x: number; y: number; team: Team }[];
  }

  /**
   * Drawn pixels per block of 2^shift × 2^shift cells, busiest first, as flat [x, y, n, …] where
   * (x, y) is the cell at the average position of the block's pixels: a heat spot drawn there stays
   * on top of the actual pixels at any zoom.
   */
  density(shift: number, x0: number, y0: number, x1: number, y1: number, limit: number): number[] {
    const rows = this.q.density.all(shift, shift, x0, x1, y0, y1, limit) as { ax: number; ay: number; n: number }[];
    const out: number[] = [];
    for (const r of rows) out.push(r.ax, r.ay, r.n);
    return out;
  }

  pixel(x: number, y: number): PixelDTO | undefined {
    return this.q.pixel.get(x, y) as unknown as PixelDTO | undefined;
  }

  /** The most recent `limit` changes in a rectangle, oldest first, each as its team's color. */
  edits(x0: number, y0: number, x1: number, y1: number, limit: number): EditTuple[] {
    const rows = this.q.edits.all(x0, x1, y0, y1, limit) as { x: number; y: number; team: Team; t: number }[];
    return rows.reverse().map((r) => [r.x, r.y, TEAM_COLORS[r.team], r.t]);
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
    const rows = !area
      ? this.q.boardWorld.all(since)
      : area.kind === 'city'
        ? this.q.boardCity.all(area.id, since)
        : this.q.boardCountry.all(area.id, since);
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
    const rows = (kind === 'city' ? this.q.cityTeams : this.q.countryTeams).all(since) as {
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
    this.q.stampPlaces.run(place.city, place.country, x0, x1, y0, y1);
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
