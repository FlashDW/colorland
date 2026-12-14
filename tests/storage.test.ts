/**
 * How the map is stored (server/blocks.ts, server/db.ts): blocks of 64 × 64 pixels, counts per
 * ~1 km tile and hour for the leaderboards, history as strokes, and the upgrade from the format
 * before (a row per pixel).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PNG } from 'pngjs';
import { BLOCK_PIXELS, Reader, Writer, decodeBlock, eachRun, emptyBlock, encodeBlock, type BlockPixels } from '../server/blocks.js';
import { hashToken } from '../server/auth.js';
import { MAP_RESET, Store } from '../server/db.js';
import { TileRenderer } from '../server/tiles.js';
import { lngLatToCell, type Span } from '../shared/grid.js';
import { TEAM_COLORS, type Team } from '../shared/protocol.js';
import { applyRuns, chunkRects, runsOf, teamRuns } from '../shared/runs.js';

const LEVEL = 21;
const dir = mkdtempSync(join(tmpdir(), 'colorland-storage-'));
const DAY = 86_400_000;
const MINUTE = 60_000;
const paris = lngLatToCell(2.3522, 48.8566, LEVEL);
/** A pixel 10 in from the corner of a block (and of a ~1 km tile), so a few to its right share both. */
const p0 = { x: (paris.x & ~63) + 10, y: (paris.y & ~63) + 10 };
const tileOf = (c: { x: number; y: number }) => `15:${c.x >> 6}:${c.y >> 6}`;
const dbOf = (store: Store) => (store as unknown as { db: DatabaseSync }).db;
const sameBlock = (a: BlockPixels, b: BlockPixels) =>
  assert.ok(
    a.team.every((v, i) => v === b.team[i]) && a.owner.every((v, i) => v === b.owner[i]) && a.minute.every((v, i) => v === b.minute[i]),
  );

test('varints round-trip, large and negative numbers included', () => {
  const values = [0, 1, 127, 128, 300, 2 ** 31, 2 ** 32 - 1, 2 ** 40 + 5, Number.MAX_SAFE_INTEGER];
  const w = new Writer();
  for (const v of values) w.varint(v);
  for (const v of [0, -1, 1, -64, 64, -(2 ** 33), 2 ** 33]) w.svarint(v);
  const r = new Reader(w.bytes());
  for (const v of values) assert.equal(r.varint(), v);
  for (const v of [0, -1, 1, -64, 64, -(2 ** 33), 2 ** 33]) assert.equal(r.svarint(), v);
  assert.ok(r.done);
  assert.throws(() => r.byte(), /Truncated/);
});

test('blocks round-trip, and alike pixels take next to no room', () => {
  // Empty, full of one team, and a mess of everything.
  const empty = emptyBlock();
  assert.equal(encodeBlock(empty).n, 0);
  sameBlock(decodeBlock(encodeBlock(empty).data), empty);

  const full = emptyBlock();
  full.team.fill(3);
  full.owner.fill(4_000_000_000);
  full.minute.fill(29_500_000);
  const f = encodeBlock(full);
  assert.ok(f.data.length < 16, `${f.data.length} bytes`);
  assert.deepEqual([f.n, f.lastTeam, f.lastAt], [BLOCK_PIXELS, 3, 29_500_000]);
  // Every row has x = 0…63 (and every column y = 0…63): 64 × (0 + 1 + … + 63) each.
  assert.deepEqual([f.sx, f.sy], [64 * 2016, 64 * 2016]);
  sameBlock(decodeBlock(f.data), full);

  let seed = 7;
  const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const messy = emptyBlock();
  for (let i = 0; i < BLOCK_PIXELS; i++) {
    if (random() < 0.3) continue;
    messy.team[i] = 1 + Math.floor(random() * 4);
    messy.owner[i] = 1 + Math.floor(random() * 5);
    messy.minute[i] = 29_000_000 + Math.floor(random() * 1000);
  }
  const m = encodeBlock(messy);
  sameBlock(decodeBlock(m.data), messy);
  let n = 0, sx = 0, sy = 0;
  messy.team.forEach((t, i) => t && (n++, (sx += i % 64), (sy += Math.floor(i / 64))));
  assert.deepEqual([m.n, m.sx, m.sy], [n, sx, sy]);
  const newest = Math.max(...messy.minute);
  assert.equal(m.lastAt, newest);

  // Runs cover the block exactly; damaged data is refused rather than misread.
  let covered = 0;
  eachRun(m.data, (start, length) => {
    assert.equal(start, covered);
    covered += length;
  });
  assert.equal(covered, BLOCK_PIXELS);
  assert.throws(() => decodeBlock(m.data.slice(0, m.data.length - 3)));
  assert.throws(() => decodeBlock(new Uint8Array([9, 0, 0])), /format/);
});

test('chunk runs: what the map loads and is sent live, and the rectangles it draws', () => {
  const teams = new Uint8Array(256 * 256);
  // A filled square, a trail across it, and an L shape.
  for (let y = 10; y < 110; y++) teams.fill(2, y * 256 + 20, y * 256 + 120);
  for (let x = 0; x < 256; x++) teams[50 * 256 + x] = 1;
  for (let y = 200; y < 250; y++) teams[y * 256 + 5] = 4;
  teams.fill(4, 249 * 256 + 5, 249 * 256 + 60);

  const runs = teamRuns(teams);
  const back = new Uint8Array(256 * 256);
  assert.ok(applyRuns(back, runs));
  assert.deepEqual(back, teams);

  const rects = chunkRects(teams);
  const drawn = new Uint8Array(256 * 256);
  for (const [x, y, w, h, t] of rects) {
    for (let j = y; j < y + h; j++) {
      for (let i = x; i < x + w; i++) {
        assert.equal(drawn[j * 256 + i], 0, 'rectangles do not overlap');
        drawn[j * 256 + i] = t;
      }
    }
  }
  assert.deepEqual(drawn, teams, 'the rectangles are exactly the drawn pixels');
  assert.ok(rects.length <= 8, `${rects.length} rectangles`);
  const full = new Uint8Array(256 * 256).fill(3);
  assert.deepEqual(chunkRects(full), [[0, 0, 256, 256, 3]], 'a filled-in chunk is one rectangle');

  assert.deepEqual(runsOf([{ i: 7, team: 1 }, { i: 5, team: 1 }, { i: 6, team: 1 }, { i: 9, team: 2 }]), [5, 3, 1, 9, 1, 2]);
  for (const bad of [[0, 0, 1], [0, 1, 5], [65535, 2, 1], [0, 1], [-1, 1, 1], [0.5, 1, 1], 'x', null]) {
    assert.equal(applyRuns(new Uint8Array(256 * 256), bad), false, JSON.stringify(bad));
  }
});

test('a database from before blocks is converted: pixels, counts, history and boards all kept', () => {
  const folder = join(dir, 'v4');
  mkdirSync(folder);
  const path = join(folder, 'game.db');
  const now = Date.now();
  const old = new DatabaseSync(path);
  old.exec(`
    CREATE TABLE players (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT,
      team TEXT NOT NULL CHECK (team IN ('red', 'blue', 'green', 'yellow')), created_at INTEGER NOT NULL);
    CREATE TABLE sessions (token TEXT PRIMARY KEY, player_id INTEGER NOT NULL REFERENCES players(id), created_at INTEGER NOT NULL);
    CREATE TABLE pixels (x INTEGER NOT NULL, y INTEGER NOT NULL, team TEXT NOT NULL, owner_id INTEGER NOT NULL REFERENCES players(id),
      updated_at INTEGER NOT NULL, city INTEGER, country INTEGER, PRIMARY KEY (x, y)) WITHOUT ROWID;
    CREATE TABLE edits (id INTEGER PRIMARY KEY AUTOINCREMENT, x INTEGER NOT NULL, y INTEGER NOT NULL, team TEXT NOT NULL,
      player_id INTEGER NOT NULL REFERENCES players(id), created_at INTEGER NOT NULL);
    CREATE TABLE ownership (player_id INTEGER PRIMARY KEY REFERENCES players(id), owned INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
    CREATE TABLE areas (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL CHECK (kind IN ('city', 'country')),
      key TEXT NOT NULL UNIQUE, name TEXT NOT NULL);
    CREATE TABLE place_tiles (tile TEXT PRIMARY KEY, city INTEGER NOT NULL, country INTEGER NOT NULL, fetched_at INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE progress (player_id INTEGER NOT NULL REFERENCES players(id), stat TEXT NOT NULL, value INTEGER NOT NULL,
      PRIMARY KEY (player_id, stat)) WITHOUT ROWID;
    CREATE INDEX pixels_owner ON pixels (owner_id);
    CREATE INDEX edits_area ON edits (x, y);
    CREATE INDEX pixels_city ON pixels (city, updated_at);
    INSERT INTO players (username, password_hash, team, created_at) VALUES ('ann', 'scrypt$a$b', 'red', 1), ('ben', NULL, 'blue', 1), ('cat', NULL, 'green', 1);
    INSERT INTO sessions VALUES ('hash-of-ann', 1, 1);
    INSERT INTO areas (kind, key, name) VALUES ('city', 'city:fr::paris', 'Paris'), ('country', 'country:fr', 'France');
    INSERT INTO place_tiles VALUES ('${tileOf(p0)}', 1, 2, 1);
    INSERT INTO ownership VALUES (1, 4), (2, 2), (3, 1);
    INSERT INTO progress VALUES (1, 'painted', 5), (2, 'painted', 3);
    PRAGMA user_version = 4;
  `);
  // ann: four in a row (one drawn 2 days ago, over one of ben's); ben: one next to them, and one far
  // away 500 days ago; cat: one in the block's last corner.
  const far = { x: p0.x + 5000, y: p0.y };
  const corner = { x: p0.x | 63, y: p0.y | 63 };
  const pixels: [number, number, Team, number, number][] = [
    [p0.x, p0.y, 'red', 1, now - 3600_000],
    [p0.x + 1, p0.y, 'red', 1, now - 3600_000],
    [p0.x + 2, p0.y, 'red', 1, now - 3600_000],
    [p0.x + 3, p0.y, 'red', 1, now - 2 * DAY],
    [p0.x, p0.y + 1, 'blue', 2, now - 600_000],
    [far.x, far.y, 'blue', 2, now - 500 * DAY],
    [corner.x, corner.y, 'green', 3, now - 300_000],
  ];
  const addPixel = old.prepare('INSERT INTO pixels (x, y, team, owner_id, updated_at, city, country) VALUES (?, ?, ?, ?, ?, 1, 2)');
  const addEdit = old.prepare('INSERT INTO edits (x, y, team, player_id, created_at) VALUES (?, ?, ?, ?, ?)');
  addEdit.run(p0.x + 3, p0.y, 'blue', 2, now - 3 * DAY); // ben's, later taken by ann
  for (const [x, y, team, owner, t] of [...pixels].sort((a, b) => a[4] - b[4])) {
    addPixel.run(x, y, team, owner, t);
    addEdit.run(x, y, team, owner, t);
  }
  old.close();

  const store = new Store(path);
  // The old rows are gone, a copy is kept.
  const db = dbOf(store);
  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 5);
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
  assert.ok(!tables.includes('pixels') && !tables.includes('edits'), tables.join());
  const copy = new DatabaseSync(join(folder, 'backups', 'game-before-blocks.db'));
  assert.equal((copy.prepare('SELECT COUNT(*) AS n FROM pixels').get() as { n: number }).n, pixels.length);
  copy.close();

  // Every pixel is where it was, with its team and time (to the minute).
  for (const [x, y, team, , t] of pixels) {
    assert.deepEqual(store.pixel(x, y), { x, y, team, t: Math.floor(t / MINUTE) * MINUTE });
  }
  assert.equal(store.pixel(p0.x + 4, p0.y), undefined);
  assert.equal(store.region(p0.x, p0.y, p0.x + 3, p0.y).filter((p) => p.owner === 'ann').length, 4);

  // Accounts, counters and boards carry on.
  const ann = store.playerByName('ann')!;
  assert.equal(store.playerByTokenHash('hash-of-ann')?.username, 'ann', 'devices stay signed in');
  assert.equal(store.passwordHash(ann.id), 'scrypt$a$b');
  assert.equal(store.statsById(ann.id).owned, 4);
  const rows = (since: number, area?: { kind: 'city' | 'country'; id: number }) =>
    store.boardRows(since, area).map((r) => [r.username, r.value]);
  assert.deepEqual(rows(0), [['ann', 4], ['ben', 2], ['cat', 1]]);
  assert.deepEqual(rows(now - DAY), [['ann', 3], ['ben', 1], ['cat', 1]]);
  assert.deepEqual(rows(now - 365 * DAY), [['ann', 4], ['ben', 1], ['cat', 1]], 'the far one is older than a year');
  assert.deepEqual(rows(0, { kind: 'city', id: 1 }), [['ann', 4], ['ben', 1], ['cat', 1]], 'the far one is not in Paris');
  assert.deepEqual(store.unplacedTiles(10), [{ tx: far.x >> 6, ty: far.y >> 6 }]);
  assert.deepEqual(store.teamsByArea('country', 0).get('country:fr'), { red: 4, blue: 1, green: 1, yellow: 0 });

  // The history, oldest first: ben's pixel, then everyone's as drawn.
  const history = store.edits(p0.x - 1, p0.y - 1, corner.x, corner.y, 100);
  assert.equal(history.length, 7);
  assert.deepEqual(history[0].slice(0, 3), [p0.x + 3, p0.y, TEAM_COLORS.blue]);
  assert.deepEqual(history.map((e) => e[2]), [
    TEAM_COLORS.blue, TEAM_COLORS.red, TEAM_COLORS.red, TEAM_COLORS.red, TEAM_COLORS.red, TEAM_COLORS.blue, TEAM_COLORS.green,
  ]);
  for (let i = 1; i < history.length; i++) assert.ok(history[i][3] >= history[i - 1][3]);
  assert.ok(Math.abs(history[0][3] - (now - 3 * DAY)) < 1000);

  // Taking a converted pixel over moves it between players everywhere.
  const ben = store.playerByName('ben')!;
  assert.ok(store.paint(p0.x, p0.y, 'blue', ben.id));
  assert.equal(store.statsById(ann.id).owned, 3);
  assert.equal(store.statsById(ben.id).owned, 3);
  assert.deepEqual(rows(0, { kind: 'city', id: 1 }), [['ann', 3], ['ben', 2], ['cat', 1]]);
  assert.deepEqual(rows(now - DAY), [['ann', 2], ['ben', 2], ['cat', 1]], 'ties in name order');
  store.close();

  // Opening again changes nothing.
  const again = new Store(path);
  assert.equal(again.pixel(p0.x, p0.y)?.team, 'blue');
  assert.deepEqual(again.boardRows(0).map((r) => r.value), [3, 3, 1]);
  again.close();
});

test('counts of pixels drawn over 400 days ago are merged, and still taken away when the pixel is', () => {
  const store = new Store(':memory:');
  const a = store.createPlayer('old-timer', 'x');
  store.setTeam(a.id, 'red');
  const b = store.createPlayer('newcomer', 'x');
  store.setTeam(b.id, 'blue');
  store.paint(p0.x, p0.y, 'red', a.id);
  store.paint(p0.x + 1, p0.y, 'red', a.id);
  assert.ok(store.backdate(p0.x, p0.y, Date.now() - 500 * DAY));
  const rows = (since: number) => store.boardRows(since).map((r) => [r.username, r.value]);
  assert.deepEqual(rows(Date.now() - 365 * DAY), [['old-timer', 1]]);
  assert.deepEqual(rows(0), [['old-timer', 2]]);
  assert.equal(store.compactCounts(), 1);
  assert.equal(store.compactCounts(), 0, 'nothing more to merge');
  const held = dbOf(store).prepare('SELECT hour, n FROM held ORDER BY hour').all() as { hour: number; n: number }[];
  assert.deepEqual(held.map((h) => [h.hour === 0, h.n]), [[true, 1], [false, 1]]);
  assert.deepEqual(rows(0), [['old-timer', 2]], 'all time still counts it');
  assert.deepEqual(rows(Date.now() - 365 * DAY), [['old-timer', 1]]);
  // Taken over: the merged count goes down.
  store.paint(p0.x, p0.y, 'blue', b.id);
  assert.deepEqual(rows(0), [['newcomer', 1], ['old-timer', 1]]);
  assert.equal((dbOf(store).prepare('SELECT COUNT(*) AS n FROM held WHERE hour = 0').get() as { n: number }).n, 0, 'empty counts are removed');
  store.close();
});

test('zoomed-out tiles show the newest team, from whole blocks or single pixels', () => {
  const store = new Store(':memory:');
  const a = store.createPlayer('painter', 'x');
  const b = store.createPlayer('rival', 'x');
  const tiles = new TileRenderer(store, LEVEL);
  const colorAt = (z: number, c: { x: number; y: number }) => {
    const shift = LEVEL - z - 8;
    const png = PNG.sync.read(tiles.render(z, (c.x >> shift) >> 8, (c.y >> shift) >> 8)!);
    const i = (((c.y >> shift) & 255) * 256 + ((c.x >> shift) & 255)) * 4;
    return png.data[i + 3] ? (png.data[i] << 16) | (png.data[i + 1] << 8) | png.data[i + 2] : null;
  };
  store.paint(p0.x, p0.y, 'yellow', a.id);
  assert.equal(colorAt(13, p0), TEAM_COLORS.yellow, 'a tile pixel per map pixel');
  assert.equal(colorAt(10, p0), TEAM_COLORS.yellow, 'a tile pixel per 8 × 8 map pixels');
  assert.equal(colorAt(3, p0), TEAM_COLORS.yellow, 'a tile pixel per many blocks');
  assert.equal(colorAt(13, { x: p0.x + 1, y: p0.y }), null);
  // The newest pixel in a tile pixel wins.
  store.backdate(p0.x, p0.y, Date.now() - DAY);
  store.paint(p0.x + 1, p0.y, 'green', b.id);
  tiles.invalidate(p0.x, p0.y);
  assert.equal(colorAt(10, p0), TEAM_COLORS.green);
  assert.equal(colorAt(0, p0), TEAM_COLORS.green);
  assert.equal(colorAt(13, p0), TEAM_COLORS.yellow);
  store.close();
});

test('storage: a huge filled-in area takes a few bytes a block, a trail a few bytes a pixel', () => {
  const store = new Store(join(dir, 'size.db'));
  const p = store.createPlayer('filler', 'x');
  const db = dbOf(store);
  const bytes = () =>
    (db.prepare(`SELECT SUM(pgsize) AS n FROM dbstat WHERE name IN ('blocks', 'held', 'held_hour', 'strokes', 'strokes_chunk')`).get() as {
      n: number;
    }).n;
  const before = bytes();
  // A filled square 1024 pixels across (about 13 km): a million pixels, then its history.
  const side = 1024;
  const spans: Span[] = [];
  for (let y = 0; y < side; y += 16) {
    const cells = [];
    for (let j = y; j < y + 16; j++) {
      spans.push([p0.y + j, p0.x, p0.x + side - 1]);
      for (let x = 0; x < side; x++) cells.push({ x: p0.x + x, y: p0.y + j });
    }
    store.paintCells(cells, 'red', p.id, { history: false });
  }
  store.recordFill(p.id, 'red', spans, Date.now());
  assert.equal(store.statsById(p.id).owned, side * side);
  const filled = bytes() - before;
  assert.ok(filled < 400_000, `${filled} bytes for ${side * side} pixels`);

  // A wandering trail, a pixel at a time as walking draws it.
  const trail = 3000;
  let c = { x: p0.x + 2000, y: p0.y };
  for (let i = 0; i < trail; i++) {
    c = i % 50 < 40 ? { x: c.x + 1, y: c.y } : { x: c.x, y: c.y + 1 };
    store.paint(c.x, c.y, 'red', p.id);
  }
  const perPixel = (bytes() - before - filled) / trail;
  assert.ok(perPixel < 24, `${perPixel.toFixed(1)} bytes per trail pixel`);
  assert.equal(store.edits(c.x - 100, c.y - 100, c.x, c.y, 100_000).at(-1)!.slice(0, 2).join(), `${c.x},${c.y}`);
  store.close();
});

test('a map reset clears the map once, keeping accounts, teams and the place lookups, after saving a copy', () => {
  const folder = join(dir, 'reset');
  mkdirSync(folder, { recursive: true });
  const path = join(folder, 'game.db');
  const store = new Store(path);
  const ann = store.createPlayer('ann', 'scrypt$a$b');
  const ben = store.createPlayer('ben', 'scrypt$c$d');
  store.paintCells([p0, { x: p0.x + 1, y: p0.y }], ann.team, ann.id);
  store.recordProgress(ann.id, { painted: 2, loops: 1 }, [{ kind: 'days', mark: 1 }]);
  store.savePlaceTile(tileOf(p0), { city: 1, country: 2 });
  assert.equal(store.statsById(ann.id).owned, 2);
  store.close();
  const marker = (db: DatabaseSync) =>
    (db.prepare("SELECT value FROM game_state WHERE key = 'map_reset'").get() as { value: number } | undefined)?.value;

  // A new database is already up to date: opening it again clears nothing.
  const reopened = new Store(path);
  assert.equal(reopened.pixel(p0.x, p0.y)?.team, ann.team);
  assert.equal(marker(dbOf(reopened)), MAP_RESET);
  // Made before this reset: the map is cleared at the next start.
  dbOf(reopened).exec("DELETE FROM game_state WHERE key = 'map_reset'");
  reopened.close();

  const cleared = new Store(path);
  assert.equal(cleared.pixel(p0.x, p0.y), undefined);
  assert.deepEqual(cleared.blocks(p0.x - 64, p0.y - 64, p0.x + 64, p0.y + 64, false), []);
  assert.deepEqual(cleared.boardRows(0), []);
  assert.equal(cleared.edits(p0.x - 1, p0.y - 1, p0.x + 2, p0.y + 1, 100).length, 0, 'no time-lapse history');
  const stats = cleared.statsById(ann.id);
  assert.equal(stats.owned, 0);
  assert.equal(stats.level, 1);
  assert.deepEqual(cleared.progress(ann.id), { painted: 0, distance: 0, loops: 0, days: 0, captured: 0, owned: 0 });
  // Accounts, teams, sign-ins and lookups are kept.
  assert.equal(cleared.playerByName('ann')?.team, ann.team);
  assert.equal(cleared.playerByName('ben')?.team, ben.team);
  assert.equal(cleared.passwordHash(ann.id), 'scrypt$a$b');
  assert.equal(cleared.playerByTokenHash(hashToken(ann.token))?.username, 'ann');
  assert.deepEqual(
    (({ city, country }) => ({ city, country }))(cleared.placeTile(tileOf(p0))!),
    { city: 1, country: 2 },
  );
  // Drawing works as before.
  assert.ok(cleared.paint(p0.x, p0.y, ben.team, ben.id));
  cleared.close();

  // The copy holds the old map, and is marked so that putting it back does not clear it again.
  const copyPath = join(folder, 'backups', `game-before-map-reset-${MAP_RESET}.db`);
  assert.ok(existsSync(copyPath));
  const copy = new Store(copyPath);
  assert.equal(copy.pixel(p0.x, p0.y)?.team, ann.team);
  assert.equal(copy.statsById(ann.id).owned, 2);
  copy.close();

  // Only once.
  const again = new Store(path);
  assert.equal(again.pixel(p0.x, p0.y)?.team, ben.team);
  again.close();
});
