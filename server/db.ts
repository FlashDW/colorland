/**
 * Persistence layer. All SQL lives here so the store can later be swapped for
 * PostgreSQL/PostGIS without touching game logic (see `Store` interface).
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { LeaderboardEntry, PixelDTO, PlayerStats } from '../shared/protocol.js';

export interface Player {
  id: number;
  username: string;
  token: string;
}

export class Store {
  private db: DatabaseSync;
  private q: Record<string, ReturnType<DatabaseSync['prepare']>>;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS players (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
        token         TEXT NOT NULL UNIQUE,
        pixels_placed INTEGER NOT NULL DEFAULT 0,
        pixels_owned  INTEGER NOT NULL DEFAULT 0,
        created_at    INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS players_placed ON players (pixels_placed DESC);
      CREATE INDEX IF NOT EXISTS players_owned  ON players (pixels_owned DESC);

      -- Only pixels that have ever been edited are stored; every other pixel is white.
      CREATE TABLE IF NOT EXISTS pixels (
        x          INTEGER NOT NULL,
        y          INTEGER NOT NULL,
        color      INTEGER NOT NULL,
        owner_id   INTEGER NOT NULL REFERENCES players(id),
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (x, y)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS pixels_owner ON pixels (owner_id);

      -- Append-only history of every successful edit.
      CREATE TABLE IF NOT EXISTS edits (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        x          INTEGER NOT NULL,
        y          INTEGER NOT NULL,
        color      INTEGER NOT NULL,
        player_id  INTEGER NOT NULL REFERENCES players(id),
        created_at INTEGER NOT NULL
      );
    `);
    const p = (sql: string) => this.db.prepare(sql);
    this.q = {
      insertPlayer: p('INSERT INTO players (username, token, created_at) VALUES (?, ?, ?)'),
      playerByToken: p('SELECT id, username, token FROM players WHERE token = ?'),
      playerByName: p('SELECT id, username, pixels_placed, pixels_owned FROM players WHERE username = ?'),
      playerById: p('SELECT id, username, pixels_placed, pixels_owned FROM players WHERE id = ?'),
      rankPlaced: p('SELECT COUNT(*) + 1 AS r FROM players WHERE pixels_placed > ?'),
      rankOwned: p('SELECT COUNT(*) + 1 AS r FROM players WHERE pixels_owned > ?'),
      topPlaced: p('SELECT username, pixels_placed AS value FROM players WHERE pixels_placed > 0 ORDER BY pixels_placed DESC, id ASC LIMIT ?'),
      topOwned: p('SELECT username, pixels_owned AS value FROM players WHERE pixels_owned > 0 ORDER BY pixels_owned DESC, id ASC LIMIT ?'),
      playerCount: p('SELECT COUNT(*) AS n FROM players'),
      pixelOwner: p('SELECT owner_id FROM pixels WHERE x = ? AND y = ?'),
      upsertPixel: p(`INSERT INTO pixels (x, y, color, owner_id, updated_at) VALUES (?, ?, ?, ?, ?)
                      ON CONFLICT (x, y) DO UPDATE SET color = excluded.color, owner_id = excluded.owner_id, updated_at = excluded.updated_at`),
      insertEdit: p('INSERT INTO edits (x, y, color, player_id, created_at) VALUES (?, ?, ?, ?, ?)'),
      incPlaced: p('UPDATE players SET pixels_placed = pixels_placed + 1 WHERE id = ?'),
      incOwned: p('UPDATE players SET pixels_owned = pixels_owned + ? WHERE id = ?'),
      region: p(`SELECT p.x, p.y, p.color, pl.username AS owner, p.updated_at AS t
                 FROM pixels p JOIN players pl ON pl.id = p.owner_id
                 WHERE p.x BETWEEN ? AND ? AND p.y BETWEEN ? AND ?`),
      regionColors: p('SELECT x, y, color FROM pixels WHERE x BETWEEN ? AND ? AND y BETWEEN ? AND ? ORDER BY updated_at ASC'),
      pixel: p(`SELECT p.x, p.y, p.color, pl.username AS owner, p.updated_at AS t
                FROM pixels p JOIN players pl ON pl.id = p.owner_id WHERE p.x = ? AND p.y = ?`),
    };
  }

  createPlayer(username: string): Player {
    const token = randomBytes(24).toString('base64url');
    const res = this.q.insertPlayer.run(username, token, Date.now());
    return { id: Number(res.lastInsertRowid), username, token };
  }

  playerByToken(token: string): Player | undefined {
    return this.q.playerByToken.get(token) as Player | undefined;
  }

  stats(username: string): PlayerStats | undefined {
    const row = this.q.playerByName.get(username) as
      | { id: number; username: string; pixels_placed: number; pixels_owned: number }
      | undefined;
    if (!row) return undefined;
    return this.statsFromRow(row);
  }

  statsById(id: number): PlayerStats {
    return this.statsFromRow(this.q.playerById.get(id) as any);
  }

  private statsFromRow(row: { username: string; pixels_placed: number; pixels_owned: number }): PlayerStats {
    return {
      username: row.username,
      placed: row.pixels_placed,
      owned: row.pixels_owned,
      rankPlaced: (this.q.rankPlaced.get(row.pixels_placed) as { r: number }).r,
      rankOwned: (this.q.rankOwned.get(row.pixels_owned) as { r: number }).r,
    };
  }

  leaderboard(limit = 20): { placed: LeaderboardEntry[]; owned: LeaderboardEntry[]; players: number } {
    return {
      placed: this.q.topPlaced.all(limit) as unknown as LeaderboardEntry[],
      owned: this.q.topOwned.all(limit) as unknown as LeaderboardEntry[],
      players: (this.q.playerCount.get() as { n: number }).n,
    };
  }

  /** Applies one edit atomically: last write wins, history and ownership counters stay consistent. */
  paint(x: number, y: number, color: number, playerId: number): { pixel: PixelDTO; prevOwnerId: number | null } {
    const now = Date.now();
    let prev: { owner_id: number } | undefined;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      prev = this.q.pixelOwner.get(x, y) as { owner_id: number } | undefined;
      this.q.upsertPixel.run(x, y, color, playerId, now);
      this.q.insertEdit.run(x, y, color, playerId, now);
      this.q.incPlaced.run(playerId);
      if (!prev || prev.owner_id !== playerId) {
        this.q.incOwned.run(1, playerId);
        if (prev) this.q.incOwned.run(-1, prev.owner_id);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return { pixel: this.q.pixel.get(x, y) as unknown as PixelDTO, prevOwnerId: prev?.owner_id ?? null };
  }

  /** Painted pixels inside an inclusive cell rectangle. */
  region(x0: number, y0: number, x1: number, y1: number): PixelDTO[] {
    return this.q.region.all(x0, x1, y0, y1) as unknown as PixelDTO[];
  }

  regionColors(x0: number, y0: number, x1: number, y1: number) {
    return this.q.regionColors.all(x0, x1, y0, y1) as unknown as { x: number; y: number; color: number }[];
  }

  pixel(x: number, y: number): PixelDTO | undefined {
    return this.q.pixel.get(x, y) as unknown as PixelDTO | undefined;
  }

  close() {
    this.db.close();
  }
}
