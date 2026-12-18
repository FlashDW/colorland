import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { io as connect, type Socket } from 'socket.io-client';
import { clientIp, createApp, isDirectLocal, OWNER, type AppOptions } from '../server/app.js';
import { Store } from '../server/db.js';
import { backupDatabase, copyDatabaseOnce, defaultDbPath, moveRenamedDatabase, oldDefaultDbPath } from '../server/storage.js';
import { TileRenderer } from '../server/tiles.js';
import { assembleRings, hoodOutline, makeHood, Neighbourhoods, overpassProvider, parseOverpass, pointInRings, TooBigError, type Hood } from '../server/neighbourhoods.js';
import { createServer, get } from 'node:http';
import { gridToLngLat, lineCells, lngLatToCell, loopInterior, loopSpans, type Cell } from '../shared/grid.js';
import { applyRuns, clearRuns } from '../shared/runs.js';
import { planReplay } from '../shared/replay.js';
import {
  LATE_FIX_MAX_MS,
  TEAMS,
  TEAM_CODE,
  TEAM_COLORS,
  TRIP_UPLOAD_MAX,
  TRIP_UPLOAD_PATH,
  teamOfCode,
  type ChunkRuns,
  type DrawnStep,
  type DrawStatus,
  type EditTuple,
  type FillEvent,
  type Leaderboard,
  type LocationStatus,
  type PixelDTO,
  type PlayerStats,
} from '../shared/protocol.js';

const LEVEL = 21;
const dir = mkdtempSync(join(tmpdir(), 'paperirl-'));
const LAT = 48.8584, LNG = 2.2945; // Paris
const home = lngLatToCell(LNG, LAT, LEVEL);
/** Where most drawing tests walk: about 5 km from home, so home's neighbourhood boards stay as set up. */
const field = lngLatToCell(LNG + 0.05, LAT + 0.03, LEVEL);
const at = (dx: number, dy: number): Cell => ({ x: field.x + dx, y: field.y + dy });

// A fake neighbourhood source: a small square around `home` and one next to it.
const square = (id: string, name: string, w: number, s: number, e: number, n: number) =>
  makeHood(id, name, 'neighbourhood', [[[w, s], [e, s], [e, n], [w, n], [w, s]]])!;
const providerAsked: { south: number; west: number; north: number; east: number }[] = [];
const fakeProvider = async (b: (typeof providerAsked)[number]): Promise<Hood[]> => {
  providerAsked.push(b);
  return [
    square('r1', 'Gros-Caillou', LNG - 0.003, LAT - 0.003, LNG + 0.003, LAT + 0.003),
    square('r2', 'Grenelle', LNG + 0.003, LAT - 0.003, LNG + 0.009, LAT + 0.003),
  ];
};

const baseOpts: AppOptions = {
  port: 0,
  dbPath: join(dir, 'test.db'),
  gridLevel: LEVEL,
  maxAccuracyMeters: 150,
  relaxedAccuracyMeters: 5000,
  maxSpeedMps: 120,
  devLocationAllowed: false,
  localTools: false,
  nearbyRadius: 1024,
  hoodProvider: fakeProvider,
  boardCacheMs: 0,
};

let app: ReturnType<typeof createApp>;
let url = '';
const sockets: Socket[] = [];

async function start(opts = baseOpts) {
  app = createApp(opts);
  url = `http://localhost:${await app.listen()}`;
}
async function post(path: string, body: object, token?: string) {
  const r = await fetch(`${url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json()) as any };
}
const register = (username: string, password = 'secret123') => post('/api/register', { username, password });
async function connected(s: Socket) {
  sockets.push(s);
  await new Promise<void>((res, rej) => {
    s.on('connect', () => res());
    s.on('connect_error', rej);
  });
  return s;
}
const joinGame = (token: string, extraHeaders?: Record<string, string>) =>
  connected(connect(url, { auth: { token }, transports: ['websocket'], forceNew: true, extraHeaders }));
const locate = (s: Socket, lat: number, lng: number, extra: object = { accuracy: 10 }) =>
  s.emitWithAck('location', { lat, lng, ...extra }) as Promise<LocationStatus>;
/** The middle of a cell, as a location. */
const spot = (c: Cell) => {
  const [lng, lat] = gridToLngLat(c.x + 0.5, c.y + 0.5, LEVEL);
  return { lat, lng };
};
/** A precise (GPS) location fix in the middle of a cell. */
const goTo = (s: Socket, c: Cell, extra: object = { accuracy: 5 }) => locate(s, spot(c).lat, spot(c).lng, extra);
const setDrawing = (s: Socket, on: boolean) => s.emitWithAck('draw', { on }) as Promise<DrawStatus>;
/** What a fix drew (it must have been accepted, with drawing on). */
async function step(s: Socket, c: Cell, extra?: object) {
  const r = await goTo(s, c, extra);
  assert.ok(r.ok && r.drawn, JSON.stringify(r));
  return r.drawn;
}
/** Walks through these cells, drawing (one cell at a time is a walking pace): pixels colored and metres. */
async function walk(s: Socket, cells: Cell[]) {
  let painted = 0, meters = 0;
  for (const c of cells) {
    const d = await step(s, c);
    painted += d.painted;
    meters += d.meters;
  }
  return { painted, meters };
}
/** `n` cells in a row, going east from `from`. */
const row = (from: Cell, n: number): Cell[] => Array.from({ length: n }, (_, i) => ({ x: from.x + i, y: from.y }));
/** Locates the player at `from` and starts drawing there (nothing is drawn until the next fix). */
async function startAt(s: Socket, from: Cell) {
  assert.ok((await goTo(s, from)).ok);
  assert.deepEqual(await setDrawing(s, true), { ok: true, drawing: true });
}
const stats = async (name: string): Promise<PlayerStats> => (await fetch(`${url}/api/players/${name}`)).json();
const me = async (token: string): Promise<PlayerStats> =>
  (await fetch(`${url}/api/me`, { headers: { authorization: `Bearer ${token}` } })).json();
const board = async (q: string): Promise<Leaderboard> => (await fetch(`${url}/api/leaderboard?${q}`)).json();
/** A chunk as the map loads it. */
const chunkOfCell = async (c: Cell) => (await (await fetch(`${url}/api/chunks/${c.x >> 8}/${c.y >> 8}`)).json()) as ChunkRuns;
/** The team of a pixel, as the map shows it (undefined: not drawn). */
const pixelAt = async (c: Cell) => {
  const teams = new Uint8Array(256 * 256);
  assert.ok(applyRuns(teams, (await chunkOfCell(c)).runs));
  const code = teams[(c.y & 255) * 256 + (c.x & 255)];
  return code ? { team: teamOfCode(code)! } : undefined;
};
/** Pixels drawn in a rectangle of cells (straight from the database). */
const drawnIn = (x0: number, y0: number, x1: number, y1: number) => app.store.chunk(x0, y0, x1, y1);
/** The ring of pixels just outside a w × h rectangle whose top-left pixel is `c`, clockwise from its top-left corner. */
function ringAround(c: Cell, w: number, h: number): Cell[] {
  const x0 = c.x - 1, y0 = c.y - 1, x1 = c.x + w, y1 = c.y + h;
  return [
    ...lineCells({ x: x0, y: y0 }, { x: x1, y: y0 }),
    ...lineCells({ x: x1, y: y0 + 1 }, { x: x1, y: y1 }),
    ...lineCells({ x: x1 - 1, y: y1 }, { x: x0, y: y1 }),
    ...lineCells({ x: x0, y: y1 - 1 }, { x: x0, y: y0 + 1 }),
  ];
}
/** How many players each team has. */
const teamSizes = (store: Store) => {
  const db = (store as unknown as { db: DatabaseSync }).db;
  const rows = db.prepare('SELECT team, COUNT(*) AS n FROM players GROUP BY team').all() as { team: string; n: number }[];
  return TEAMS.map((t) => rows.find((r) => r.team === t)?.n ?? 0);
};

// Alice and Bob are on the red team, Carol on blue.
let alice = '', bob = '', carol = '';

before(async () => {
  await start();
  alice = (await register('alice')).body.token;
  bob = (await register('bob')).body.token;
  carol = (await register('carol')).body.token;
  for (const [name, team] of [['alice', 'red'], ['bob', 'red'], ['carol', 'blue']] as const) {
    app.store.setTeam(app.store.playerByName(name)!.id, team);
  }
});
after(async () => {
  sockets.forEach((s) => s.close());
  await app.close();
});

test('grid is stable and round-trips; a trail is a joined line; a closed loop has an inside', () => {
  const c = lngLatToCell(LNG, LAT, LEVEL);
  const [lng, lat] = gridToLngLat(c.x + 0.5, c.y + 0.5, LEVEL);
  assert.deepEqual(lngLatToCell(lng, lat, LEVEL), c);

  const line = lineCells({ x: 0, y: 0 }, { x: 3, y: -2 });
  assert.deepEqual([line[0], line.at(-1)], [{ x: 0, y: 0 }, { x: 3, y: -2 }]);
  assert.equal(line.length, 6, 'every step goes to a side neighbour: no gaps a corner could slip through');
  for (let i = 1; i < line.length; i++) {
    assert.equal(Math.abs(line[i].x - line[i - 1].x) + Math.abs(line[i].y - line[i - 1].y), 1);
  }
  assert.deepEqual(lineCells({ x: 5, y: 5 }, { x: 5, y: 5 }), [{ x: 5, y: 5 }]);
  assert.deepEqual(lineCells({ x: 0, y: 0 }, { x: 0, y: 3 }).map((p) => p.y), [0, 1, 2, 3]);


  // A ring of 16 pixels around a 3×3 square.
  const ring = ringAround({ x: 11, y: 21 }, 3, 3);
  assert.equal(ring.length, 16);
  const inside = loopInterior(ring)!;
  assert.deepEqual(inside.map((c) => `${c.x}:${c.y}`).sort(), ['11:21', '11:22', '11:23', '12:21', '12:22', '12:23', '13:21', '13:22', '13:23']);
  // An L-shaped loop: only what it really surrounds.
  const ell = [
    ...lineCells({ x: 0, y: 0 }, { x: 6, y: 0 }),
    ...lineCells({ x: 6, y: 1 }, { x: 6, y: 3 }),
    ...lineCells({ x: 5, y: 3 }, { x: 3, y: 3 }),
    ...lineCells({ x: 3, y: 4 }, { x: 3, y: 6 }),
    ...lineCells({ x: 2, y: 6 }, { x: 0, y: 6 }),
    ...lineCells({ x: 0, y: 5 }, { x: 0, y: 1 }),
  ];
  const ellInside = loopInterior(ell)!;
  assert.equal(ellInside.length, 5 * 2 + 2 * 3);
  assert.ok(!ellInside.some((c) => c.x >= 3 && c.y >= 3), 'not the corner it goes round');
  // Out and back along the same line surrounds nothing; either way round is the same.
  assert.deepEqual(loopInterior([...lineCells({ x: 0, y: 0 }, { x: 9, y: 0 }), ...lineCells({ x: 8, y: 0 }, { x: 1, y: 0 })]), []);
  assert.equal(loopInterior([...ring].reverse()).length, 9);
  // A gap in the trail is closed with a straight line (here the ring's left side).
  assert.equal(loopInterior(ring.slice(0, 13)).length, 9 + 3);
  // Any size works, quickly: a loop round a square 20,000 pixels across (about 250 km).
  const started = Date.now();
  const huge = loopSpans(ringAround({ x: 0, y: 0 }, 20_000, 20_000));
  assert.equal(huge.reduce((n, [, x0, x1]) => n + x1 - x0 + 1, 0), 20_001 * 20_001, 'the inside, and the ring\'s top row and left side');
  assert.ok(Date.now() - started < 2000);
});

test('registration: validated, unique, and every new player joins the team with the fewest players', async () => {
  assert.equal((await register('alice')).status, 409);
  assert.equal((await register('ALICE')).status, 409);
  assert.equal((await register('x')).status, 400);
  assert.equal((await register('dora', '123')).status, 400, 'short password');
  // So far: red 2 (Alice, Bob), blue 1 (Carol), green and yellow none.
  const first = await register('p0xx');
  assert.ok(['green', 'yellow'].includes(first.body.team), first.body.team);
  const second = await register('p1xx');
  assert.ok(['green', 'yellow'].includes(second.body.team) && second.body.team !== first.body.team, 'then the other empty team');
  for (let i = 2; i < 40; i++) {
    const r = await register(`p${i}xx`);
    assert.ok(TEAMS.includes(r.body.team));
    const sizes = teamSizes(app.store);
    assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1, `teams stay even: ${sizes}`);
  }
  assert.equal((await me(alice)).team, 'red');
});

test('log in on another device with username and password', async () => {
  assert.equal((await post('/api/login', { username: 'alice', password: 'wrong-pass' })).status, 401);
  assert.equal((await post('/api/login', { username: 'nobody', password: 'secret123' })).status, 401);
  const r = await post('/api/login', { username: 'Alice', password: 'secret123' });
  assert.equal(r.status, 200);
  assert.notEqual(r.body.token, alice, 'each device gets its own session');
  assert.equal(r.body.team, 'red');
  const me = await (await fetch(`${url}/api/me`, { headers: { authorization: `Bearer ${r.body.token}` } })).json();
  assert.equal(me.username, 'alice');
  assert.deepEqual(me.account, { hasPassword: true, email: null, pendingEmail: null, logins: [] });
  // Logging out one device leaves the other signed in.
  await post('/api/logout', {}, r.body.token);
  assert.equal((await fetch(`${url}/api/me`, { headers: { authorization: `Bearer ${r.body.token}` } })).status, 401);
  assert.equal((await fetch(`${url}/api/me`, { headers: { authorization: `Bearer ${alice}` } })).status, 200);
});

test('changing a password requires the current one', async () => {
  const t = (await register('dave')).body.token;
  assert.equal((await post('/api/password', { password: 'newpass1', current: 'nope' }, t)).status, 403);
  assert.equal((await post('/api/password', { password: 'newpass1', current: 'secret123' }, t)).status, 200);
  assert.equal((await post('/api/login', { username: 'dave', password: 'newpass1' })).status, 200);
});

test('sessions are stored hashed, never as the token itself', async () => {
  const t = (await register('hashcheck')).body.token as string;
  const db = new DatabaseSync(baseOpts.dbPath);
  const rows = db.prepare('SELECT token FROM sessions').all() as { token: string }[];
  db.close();
  assert.ok(!rows.some((r) => r.token === t), 'raw token must not be in the database');
  assert.ok(rows.every((r) => /^[0-9a-f]{64}$/.test(r.token)));
});

test('repeated wrong passwords are slowed down, then a correct one still works later', async () => {
  await register('guessme', 'rightpass');
  for (let i = 0; i < 10; i++) {
    assert.equal((await post('/api/login', { username: 'guessme', password: `wrong${i}xx` })).status, 401);
  }
  const blocked = await post('/api/login', { username: 'guessme', password: 'rightpass' });
  assert.equal(blocked.status, 429);
  assert.match(blocked.body.error, /Too many attempts/);
  // Other accounts are unaffected.
  assert.equal((await post('/api/login', { username: 'bob', password: 'secret123' })).status, 200);
});

test('logging out ends that device\'s live connection only', async () => {
  const second = (await post('/api/login', { username: 'bob', password: 'secret123' })).body.token;
  const keep = await joinGame(bob);
  const gone = await joinGame(second);
  const closed = new Promise<string>((res) => gone.on('disconnect', res));
  await post('/api/logout', {}, second);
  assert.equal(await closed, 'io server disconnect');
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(keep.connected, 'the other device stays connected');
  const retry = connect(url, { auth: { token: second }, transports: ['websocket'], forceNew: true });
  sockets.push(retry);
  assert.equal((await new Promise<Error>((res) => retry.on('connect_error', res))).message, 'unauthorized');
});

test('sign-ups through the tunnel are limited per visitor, but not from the host computer', async () => {
  const viaTunnel = (name: string, ip: string) =>
    fetch(`${url}/api/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip, 'cf-ray': 'test' },
      body: JSON.stringify({ username: name, password: 'secret123' }),
    });
  for (let i = 0; i < 20; i++) assert.equal((await viaTunnel(`spam${i}x`, '203.0.113.9')).status, 200);
  assert.equal((await viaTunnel('spam20x', '203.0.113.9')).status, 429);
  assert.equal((await viaTunnel('friend1', '198.51.100.7')).status, 200, 'another visitor is fine');
  assert.equal((await register('hostuser')).status, 200, 'the host computer is never limited');
});

test('hosted behind a provider\'s proxy, each visitor is told apart by the header the proxy sets', async () => {
  // Without the setting, a visitor-supplied header from a non-local address is ignored.
  assert.equal(clientIp('10.0.0.5', { 'x-real-ip': '203.0.113.9' }), '10.0.0.5');
  assert.equal(clientIp('10.0.0.5', { 'x-real-ip': '203.0.113.9' }, 'x-real-ip'), '203.0.113.9');
  assert.equal(clientIp('10.0.0.5', { 'x-forwarded-for': '1.2.3.4, 203.0.113.9' }, 'x-forwarded-for'), '203.0.113.9');
  assert.equal(clientIp('10.0.0.5', {}, 'x-real-ip'), '10.0.0.5');

  const hosted = createApp({ ...baseOpts, dbPath: join(dir, 'hosted.db'), clientIpHeader: 'x-real-ip' });
  const base = `http://localhost:${await hosted.listen()}`;
  try {
    const signUp = (name: string, ip: string) =>
      fetch(`${base}/api/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-real-ip': ip },
        body: JSON.stringify({ username: name, password: 'secret123' }),
      });
    for (let i = 0; i < 20; i++) assert.equal((await signUp(`host${i}x`, '203.0.113.50')).status, 200);
    assert.equal((await signUp('host20x', '203.0.113.50')).status, 429, 'one visitor is limited');
    assert.equal((await signUp('neighbour', '198.51.100.70')).status, 200, 'other visitors are not');
  } finally {
    await hosted.close();
  }
});

test('changing a password signs out the other devices', async () => {
  const t1 = (await register('erin')).body.token;
  const t2 = (await post('/api/login', { username: 'erin', password: 'secret123' })).body.token;
  const other = await joinGame(t2);
  const closed = new Promise<string>((res) => other.on('disconnect', res));
  const r = await post('/api/password', { password: 'brandnew1', current: 'secret123' }, t1);
  assert.equal(r.status, 200);
  assert.equal(r.body.signedOutOthers, true);
  await closed;
  assert.equal((await fetch(`${url}/api/me`, { headers: { authorization: `Bearer ${t2}` } })).status, 401);
  assert.equal((await fetch(`${url}/api/me`, { headers: { authorization: `Bearer ${t1}` } })).status, 200);
});

test('sockets with an unknown sign-in are rejected', async () => {
  const s = connect(url, { auth: { token: 'nope' }, transports: ['websocket'], forceNew: true });
  sockets.push(s);
  const err = await new Promise<Error>((res) => s.on('connect_error', res));
  assert.equal(err.message, 'unauthorized');
});

test('moving colors nothing until Start drawing; locations must be precise', async () => {
  const s = await joinGame(alice);
  for (const c of row(at(0, 0), 3)) {
    const r = await goTo(s, c);
    assert.ok(r.ok);
    assert.equal(r.drawn, undefined, 'drawing is off');
  }
  assert.equal(drawnIn(field.x - 5, field.y - 5, field.x + 5, field.y + 5).length, 0);
  assert.equal((await me(alice)).owned, 0);
  assert.equal((await locate(s, LAT, LNG, { accuracy: 900 })).ok, false);
});

test('while drawing, each step colors the line walked in your team color, 1 pixel wide at level 1', async () => {
  const s = await joinGame(alice);
  const a = at(0, 10);
  await startAt(s, a);
  const first = await step(s, a);
  assert.deepEqual(first, { painted: 1, meters: 0, path: [a.x, a.y], restart: true }, 'the pixel you stand on');
  const east = await step(s, at(1, 10));
  assert.equal(east.painted, 1);
  assert.deepEqual(east.path, [a.x, a.y, a.x + 1, a.y], 'the cells the trail went through');
  assert.ok(east.meters >= 10 && east.meters <= 16, `a pixel is ~13 m here (${east.meters})`);
  // Two east and one south at once: the cells in between are colored too.
  assert.equal((await step(s, at(3, 11))).painted, 3);
  const drawn = drawnIn(a.x - 2, a.y - 2, a.x + 5, a.y + 3);
  assert.equal(drawn.length, 5);
  assert.ok(drawn.every((p) => p.team === 'red'));
  const keys = drawn.map((p) => `${p.x - a.x}:${p.y - a.y}`).sort();
  assert.equal(keys.length, new Set(keys).size);
  assert.ok(keys.includes('0:0') && keys.includes('3:1'));

  const mine = await me(alice);
  assert.equal(mine.owned, 5);
  assert.equal(mine.progress!.painted, 5);
  assert.ok(mine.progress!.distance >= 35 && mine.progress!.distance <= 50, `walked ${mine.progress!.distance} m`);
  assert.equal(mine.progress!.days, 1);
  // Time-lapse colors are the team's.
  const { edits } = await (await fetch(`${url}/api/edits?x0=${a.x - 2}&y0=${a.y - 2}&x1=${a.x + 5}&y1=${a.y + 3}`)).json();
  assert.equal(edits.length, 5);
  assert.ok(edits.every((e: number[]) => e[2] === TEAM_COLORS.red));
});

test('teammates never take each other\'s pixels; other teams take them over', async () => {
  const a = await joinGame(alice), b = await joinGame(bob), c = await joinGame(carol);
  const line = row(at(0, 20), 5);
  for (const s of [a, b, c]) await startAt(s, line[0]);
  assert.equal((await walk(a, line)).painted, 5);
  const aliceHad = (await me(alice)).owned;
  const bobWalk = await walk(b, line);
  assert.equal(bobWalk.painted, 0, 'Bob is on Alice\'s team');
  assert.ok(bobWalk.meters > 0, 'his walk still counts as distance');
  const bobs = await me(bob);
  assert.deepEqual([bobs.owned, bobs.progress!.painted, bobs.progress!.days], [0, 0, 0]);
  assert.ok(bobs.progress!.distance > 0);

  assert.equal((await walk(c, line)).painted, 5, 'Carol (blue) takes all five');
  assert.ok(line.every((p) => app.store.pixel(p.x, p.y)?.team === 'blue'));
  assert.equal((await me(alice)).owned, aliceHad - 5);
  const carols = await me(carol);
  assert.deepEqual([carols.owned, carols.progress!.painted, carols.progress!.captured], [5, 5, 5]);
  // Alice walks back the other way and takes them back.
  assert.equal((await walk(a, [...line].reverse())).painted, 5);
  assert.equal((await me(carol)).owned, 0);
  assert.equal((await me(alice)).progress!.captured, 5);
});

test('a rough location draws nothing until a precise one comes', async () => {
  const s = await joinGame(alice);
  const c = at(0, 30);
  await startAt(s, c);
  const rough = await step(s, c, { accuracy: 60 });
  assert.equal(rough.painted, 0);
  assert.match(rough.note ?? '', /more precise location/);
  assert.equal(app.store.pixel(c.x, c.y), undefined);
  assert.equal((await step(s, c, { accuracy: 8 })).painted, 1);
});

test('any speed draws: in a car or on a train the trail is drawn all the way', async () => {
  const s = await joinGame(alice);
  const c = at(0, 40);
  await startAt(s, c);
  assert.equal((await step(s, c)).painted, 1);
  // ~190 m in a moment, then on down the road.
  let painted = 0;
  for (const x of [15, 30, 45]) {
    const fast = await step(s, at(x, 40));
    assert.equal(fast.note, undefined);
    assert.ok(fast.meters > 170 && fast.meters < 210, `${fast.meters} m`);
    painted += fast.painted;
  }
  assert.equal(painted, 45);
  assert.equal(drawnIn(c.x, c.y, c.x + 45, c.y).length, 46, 'every pixel along the road');
});

test('Stop drawing stops coloring; starting again does not join up with where you stopped', async () => {
  const s = await joinGame(alice);
  const c = at(0, 50);
  await startAt(s, c);
  assert.equal((await walk(s, row(c, 2))).painted, 2);
  assert.deepEqual(await setDrawing(s, false), { ok: true, drawing: false });
  const off = await goTo(s, at(2, 50));
  assert.ok(off.ok);
  assert.equal(off.drawn, undefined);
  assert.equal(app.store.pixel(c.x + 2, c.y), undefined);
  await setDrawing(s, true);
  const p3 = at(3, 50);
  assert.deepEqual(await step(s, p3), { painted: 1, meters: 0, path: [p3.x, p3.y], restart: true });
  assert.equal(app.store.pixel(c.x + 2, c.y), undefined);
});

test('after a long pause or a jump of over 1 km a new stretch starts, with no line across', async () => {
  let later = 0;
  const dev = createApp({ ...baseOpts, dbPath: join(dir, 'gap.db'), devLocationAllowed: true, now: () => Date.now() + later });
  const base = `http://localhost:${await dev.listen()}`;
  try {
    const { token } = await (
      await fetch(`${base}/api/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'jumper', password: 'secret123' }),
      })
    ).json();
    const s = await connected(connect(base, { auth: { token }, transports: ['websocket'], forceNew: true }));
    const sim = async (c: Cell) => {
      const r = (await s.emitWithAck('location', { ...spot(c), accuracy: 0, simulated: true })) as LocationStatus;
      assert.ok(r.ok && r.drawn, JSON.stringify(r));
      return r.drawn;
    };
    await setDrawing(s, true);
    const a = at(0, 60);
    assert.deepEqual(await sim(a), { painted: 1, meters: 0, path: [a.x, a.y], restart: true });
    // ~1.3 km away at once (simulated locations are not checked for jumps).
    const b = at(100, 60);
    assert.deepEqual(await sim(b), { painted: 1, meters: 0, path: [b.x, b.y], restart: true });
    assert.equal(dev.store.chunk(a.x, a.y, a.x + 100, a.y).length, 2);
    // A step after more than two minutes without a location: no line, no distance.
    later = 121_000;
    const c = at(102, 60);
    assert.deepEqual(await sim(c), { painted: 1, meters: 0, path: [c.x, c.y], restart: true });
    assert.equal(dev.store.pixel(a.x + 101, a.y), undefined);
    const next = await sim(at(103, 60));
    assert.ok(next.painted === 1 && next.meters > 0, 'and joined up again after that');
    // The path of a joined-up move runs from the last cell to this one.
    assert.deepEqual(next.path, [c.x, c.y, c.x + 1, c.y]);
    assert.equal(next.restart, undefined);
  } finally {
    await dev.close();
  }
});

test('fixes held back while offline are drawn when they arrive, joined up by when they were taken', async () => {
  const { body } = await register('tunnel');
  const s = await joinGame(body.token);
  const a = at(0, 600);
  const late = (c: Cell, age: number, on = s) => goTo(on, c, { accuracy: 5, age });
  await setDrawing(s, true);
  // A walk through a dead zone, sent in one go when the connection came back: fixes taken
  // seconds apart join up, even though they all arrive at once.
  const first = await late(a, 100_000);
  assert.ok(first.ok && first.drawn?.painted === 1, JSON.stringify(first));
  const second = await late({ x: a.x + 3, y: a.y }, 95_000);
  assert.ok(second.ok && second.drawn?.painted === 3 && second.drawn.meters > 0, JSON.stringify(second));
  assert.equal(drawnIn(a.x, a.y, a.x + 3, a.y).length, 4);
  // The fix from just now joins on too (95 s after the last held-back one).
  const back = await goTo(s, { x: a.x + 5, y: a.y });
  assert.ok(back.ok && back.drawn?.painted === 2 && back.drawn.meters > 0, JSON.stringify(back));
  // One taken before the last fix (it came too late): where the player was, so nothing is drawn
  // and the trail carries on from the newer one.
  const stale = await late({ x: a.x + 5, y: a.y + 9 }, 60_000);
  assert.ok(stale.ok && !stale.drawn && stale.x === a.x + 5 && stale.y === a.y, JSON.stringify(stale));
  assert.equal(app.store.pixel(a.x + 5, a.y + 9), undefined);
  assert.equal((await goTo(s, { x: a.x + 7, y: a.y })).ok, true);
  assert.ok(app.store.pixel(a.x + 6, a.y), 'still joined up from the newer fix');
  // On another connection (the next time it comes back): more than two minutes between two held-back
  // fixes, by when they were taken, starts a new stretch with no line across.
  const s2 = await joinGame(body.token);
  await setDrawing(s2, true);
  const b = at(0, 610);
  assert.ok((await late(b, 1_000_000, s2)).ok);
  const gap = await late({ x: b.x + 3, y: b.y }, 800_000, s2);
  assert.ok(gap.ok && gap.drawn?.painted === 1 && gap.drawn.meters === 0, JSON.stringify(gap));
  assert.equal(app.store.pixel(b.x + 1, b.y), undefined);
  // Too late, or a nonsense age.
  assert.deepEqual(await late(b, LATE_FIX_MAX_MS + 120_000, s2), { ok: false, reason: 'Location too old.' });
  assert.deepEqual(await late(b, -5, s2), { ok: false, reason: 'Invalid location.' });
  assert.deepEqual(await goTo(s2, b, { accuracy: 5, age: 'soon' }), { ok: false, reason: 'Invalid location.' });
});

test('the trail stays 1 pixel wide at every level', async () => {
  const { body } = await register('thinpath');
  const id = app.store.playerByName('thinpath')!.id;
  const s = await joinGame(body.token);
  const c = at(100, 0);
  await startAt(s, c);
  assert.equal((await step(s, c)).painted, 1);
  app.store.recordProgress(id, { painted: 50_000, distance: 1_000_000, captured: 2_500, loops: 50 }, []);
  assert.equal((await me(body.token)).level, 6);
  assert.equal((await step(s, at(101, 0))).painted, 1);
  assert.equal(drawnIn(c.x - 3, c.y - 3, c.x + 4, c.y + 3).length, 2);
});

test('closing a loop fills in what it surrounds: other teams\' pixels are taken, teammates\' kept', async () => {
  const a = await joinGame(alice), b = await joinGame(bob), c = await joinGame(carol);
  const corner = at(200, 0);
  const middle = { x: corner.x + 2, y: corner.y + 2 };
  // Carol (blue) and Bob (Alice's teammate) each have a pixel inside.
  await startAt(c, middle);
  await step(c, middle);
  const bobs = { x: corner.x + 1, y: corner.y + 3 };
  await startAt(b, bobs);
  await step(b, bobs);
  for (const s of [b, c]) await setDrawing(s, false);
  const before = { alice: await me(alice), carol: await me(carol) };

  // Alice walks a ring round the 3×3 square in the middle, back to where she started.
  const ring = ringAround({ x: corner.x + 1, y: corner.y + 1 }, 3, 3);
  await startAt(a, ring[0]);
  let painted = 0, loops = 0, filled = 0;
  for (const p of [...ring, ring[0]]) {
    const d = await step(a, p);
    painted += d.painted;
    loops += d.loops ?? 0;
    filled += d.filled ?? 0;
  }
  assert.equal(loops, 1);
  assert.equal(filled, 8, 'seven empty pixels and Carol\'s; Bob\'s was already red');
  assert.equal(painted, 16 + 8);
  const square = drawnIn(corner.x, corner.y, corner.x + 4, corner.y + 4);
  assert.equal(square.length, 25);
  assert.ok(square.every((p) => p.team === 'red'));
  assert.equal(app.store.region(bobs.x, bobs.y, bobs.x, bobs.y)[0].owner, 'bob', 'Bob keeps his');
  const after = { alice: await me(alice), carol: await me(carol) };
  assert.equal(after.alice.owned - before.alice.owned, 24);
  assert.equal(after.carol.owned - before.carol.owned, -1);
  assert.equal(after.alice.progress!.loops - before.alice.progress!.loops, 1);
  assert.equal(after.alice.progress!.captured - before.alice.progress!.captured, 1);
  await setDrawing(a, false);
});

test('a closed loop floods in on the map: watchers hear of it just before its pixels, and the time-lapse has it whole', async () => {
  const corner = at(300, 120);
  const watcher = await joinGame(carol);
  watcher.emit('subscribe', { keys: [`${corner.x >> 8}:${corner.y >> 8}`] });
  await new Promise((r) => setTimeout(r, 50));
  // What the watcher's map shows when the fill comes, and what it heard.
  const teams = new Uint8Array(256 * 256);
  const seen: { ev: FillEvent; before: Uint8Array }[] = [];
  watcher.on('runs', (u: ChunkRuns) => applyRuns(teams, u.runs));
  watcher.on('fill', (ev: FillEvent) => seen.push({ ev, before: teams.slice() }));
  const a = await joinGame(alice);
  const mine: FillEvent[] = [];
  a.on('fill', (ev: FillEvent) => mine.push(ev));

  // Alice walks a ring round a 3 × 2 inside.
  const ring = ringAround({ x: corner.x + 1, y: corner.y + 1 }, 3, 2);
  await startAt(a, ring[0]);
  for (const p of [...ring, ring[0]]) await step(a, p);
  await setDrawing(a, false);
  await new Promise((r) => setTimeout(r, 100));
  const y1 = corner.y + 1, y2 = corner.y + 2, x1 = corner.x + 1, x3 = corner.x + 3;
  assert.equal(seen.length, 1);
  const { ev, before } = seen[0];
  assert.ok(ring.some((c) => c.x === ev.at[0] && c.y === ev.at[1]), 'from the pixel that closed it');
  assert.deepEqual({ ...ev, at: null }, { id: ev.id, team: 'red', at: null, spans: [y1, x1, x3, y2, x1, x3], step: 1, count: 6, big: false });
  const local = (x: number, y: number) => (y & 255) * 256 + (x & 255);
  assert.equal(before[local(x1, y1)], 0, 'heard of before its pixels came');
  assert.equal(teams[local(x1, y1)], TEAM_CODE.red, 'then they came');
  assert.deepEqual(mine, [{ ...ev, mine: true }], 'Alice hears of it too, as hers');

  // In the time-lapse, the inside is one fill, flooding in from where the ring closed.
  const q = `x0=${corner.x}&y0=${corner.y}&x1=${corner.x + 4}&y1=${corner.y + 3}`;
  const { edits } = (await (await fetch(`${url}/api/edits?${q}`)).json()) as { edits: EditTuple[] };
  assert.equal(edits.length, ring.length + 6);
  assert.equal(edits.filter((e) => e[4] === 1).length, 6, 'the inside is marked as a fill');
  const plan = planReplay(edits);
  assert.equal(plan.fills.length, 1);
  assert.deepEqual(plan.fills[0].spans, [[y1, x1, x3], [y2, x1, x3]]);
  assert.deepEqual(plan.fills[0].origin, [ev.at[0] + 0.5, ev.at[1] + 0.5]);
});

test('going out and back the same way fills nothing; a loop closed near the trail (not on it) still fills', async () => {
  const s = await joinGame(alice);
  const p = at(200, 20);
  await startAt(s, p);
  let r = await walk(s, [...row(p, 6), ...row(p, 5).reverse()]);
  assert.equal(r.painted, 6);
  assert.equal(drawnIn(p.x - 2, p.y - 2, p.x + 8, p.y + 2).length, 6, 'just the line');
  // From the start, round a 2×2 square to the north, ending a pixel short of the line.
  const up = [
    ...lineCells({ x: p.x, y: p.y - 1 }, { x: p.x, y: p.y - 3 }),
    ...lineCells({ x: p.x + 1, y: p.y - 3 }, { x: p.x + 3, y: p.y - 3 }),
    { x: p.x + 3, y: p.y - 2 },
  ];
  let loops = 0, filled = 0;
  for (const c of up) {
    const d = await step(s, c);
    loops += d.loops ?? 0;
    filled += d.filled ?? 0;
  }
  assert.deepEqual([loops, filled], [1, 4], 'within 2 pixels of the trail closes the loop');
  assert.equal(drawnIn(p.x + 1, p.y - 2, p.x + 2, p.y - 1).length, 4);
  assert.equal(app.store.pixel(p.x + 3, p.y - 1)?.team, 'red', 'with a short line to the trail');
  await setDrawing(s, false);
});

// ---- trips: drawing across connections, and the walk the iPhone app sends while the phone is locked ----
/** A precise fix in the middle of a cell, as the iPhone app sends it: taken `age` ms ago. */
const fixIn = (c: Cell, age = 0) => ({ ...spot(c), accuracy: 5, age });
/** The iPhone app sending fixes for a trip, as the player `token` (to `base`: the main test server by default). */
async function upload(token: string | undefined, body: object, base = url) {
  const r = await fetch(`${base}${TRIP_UPLOAD_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json()) as any, retryAfter: r.headers.get('retry-after') };
}
const total = (steps: DrawnStep[], k: 'painted' | 'meters' | 'loops' | 'filled') => steps.reduce((t, d) => t + (d[k] ?? 0), 0);
const drawTrip = (s: Socket, trip: number) => s.emitWithAck('draw', { on: true, trip }) as Promise<DrawStatus>;

test('a trip goes on across connections: back near its trail after reconnecting still closes a loop', async () => {
  // (The iPhone app reconnects each time it comes back from the background, as a page does after a dead zone.)
  const { body } = await register('pocket');
  /** Out east along a line on one connection; back on another, round a square to the north of it, ending a pixel short of it. */
  const outAndBack = async (p: Cell, trips: [number, number]) => {
    const out = await joinGame(body.token);
    assert.ok((await goTo(out, p)).ok);
    assert.deepEqual(await drawTrip(out, trips[0]), { ok: true, drawing: true });
    await walk(out, row(p, 6));
    out.disconnect();
    const back = await joinGame(body.token);
    assert.deepEqual(await drawTrip(back, trips[1]), { ok: true, drawing: true });
    // The page first sends the last fix the server had, so the line goes on from it.
    await step(back, { x: p.x + 5, y: p.y });
    let loops = 0, filled = 0;
    for (const c of [
      ...lineCells({ x: p.x + 5, y: p.y - 1 }, { x: p.x + 5, y: p.y - 3 }),
      ...lineCells({ x: p.x + 4, y: p.y - 3 }, { x: p.x + 2, y: p.y - 3 }),
      { x: p.x + 2, y: p.y - 2 },
    ]) {
      const d = await step(back, c);
      loops += d.loops ?? 0;
      filled += d.filled ?? 0;
    }
    await setDrawing(back, false);
    return [loops, filled];
  };
  assert.deepEqual(await outAndBack(at(300, 20), [77, 77]), [1, 4], 'the same trip: its trail is still there to get back near');
  assert.deepEqual(await outAndBack(at(320, 20), [78, 79]), [0, 0], 'a new trip: a new trail');
});

test('the iPhone app sends the walk it records with the phone locked as it goes: drawn at once, on the trip\'s trail', async () => {
  const { body } = await register('sleepwalker');
  const p = at(340, 20);
  // The page draws a trip; then the phone is locked, the page is paused and its connection goes.
  const page = await joinGame(body.token);
  assert.ok((await goTo(page, p)).ok);
  assert.deepEqual(await drawTrip(page, 91), { ok: true, drawing: true });
  const before = await walk(page, row(p, 4));
  page.disconnect();
  // Somebody watching that part of the map sees the walk as the app sends it.
  const watcher = await connected(connect(url, { transports: ['websocket'], forceNew: true }));
  watcher.emit('subscribe', { keys: [`${p.x >> 8}:${p.y >> 8}`] });
  await new Promise((r) => setTimeout(r, 50));
  const seen = new Promise<ChunkRuns>((res) => watcher.on('runs', res));
  const sent = await upload(body.token, { trip: 91, fixes: row({ x: p.x + 4, y: p.y }, 4).map((c) => fixIn(c)) });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const drawn: DrawnStep[] = sent.body.drawn;
  assert.equal(sent.body.ok, true);
  // On from where the page got to: a line from its last point, no new stretch.
  assert.equal(drawn.length, 4);
  assert.deepEqual(drawn[0].path, [p.x + 3, p.y, p.x + 4, p.y]);
  assert.ok(drawn.every((d) => d.painted === 1 && d.meters > 12 && !d.restart), JSON.stringify(drawn));
  const live = await seen;
  assert.deepEqual([live.cx, live.cy], [p.x >> 8, p.y >> 8]);
  assert.equal(live.runs[2], TEAM_CODE[body.team as keyof typeof TEAM_CODE]);
  assert.equal(drawnIn(p.x, p.y - 1, p.x + 7, p.y + 1).length, 8);
  // Back in the page, on a new connection: the trip goes on from the phone's last point.
  const back = await joinGame(body.token);
  assert.deepEqual(await drawTrip(back, 91), { ok: true, drawing: true });
  const next = await step(back, { x: p.x + 8, y: p.y });
  assert.deepEqual(next.path, [p.x + 7, p.y, p.x + 8, p.y]);
  assert.equal(next.restart, undefined);
  assert.equal(drawnIn(p.x, p.y - 1, p.x + 8, p.y + 1).length, 9, 'one line, nothing across');
  // Eight steps of a pixel (12.5 m, said as 13), counted once each, whichever device sent them.
  assert.equal(before.meters + total(drawn, 'meters') + next.meters, 8 * 13);
  assert.equal((await me(body.token)).progress!.distance, 8 * 13);
});

test('a walk sent twice, by the phone and by the page, or an upload sent again, is drawn and counted once', async () => {
  let clock = Date.now();
  const twin = createApp({ ...baseOpts, dbPath: join(dir, 'twice.db'), now: () => clock });
  const base = `http://localhost:${await twin.listen()}`;
  try {
    const { token } = await (
      await fetch(`${base}/api/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'twice', password: 'secret123' }),
      })
    ).json();
    const T = clock;
    /** A fix in cell p + i, taken at T + `taken` (the clock is at T + `now`). */
    const fix = (i: number, taken: number, now: number) => fixIn({ x: p.x + i, y: p.y }, now - taken);
    const p = at(0, 30);
    const page = await connected(connect(base, { auth: { token }, transports: ['websocket'], forceNew: true }));
    assert.ok((await goTo(page, p)).ok);
    assert.deepEqual(await drawTrip(page, 7), { ok: true, drawing: true });
    const steps: DrawnStep[] = [];
    for (const i of [0, 1, 2]) {
      clock = T + 1000 * (i + 1);
      steps.push(await step(page, { x: p.x + i, y: p.y }));
    }
    // The phone was locked as the page sent p + 2 (at T + 3 s): the app sends what it recorded from
    // a little before that. Only what comes after the page's last point is drawn.
    clock = T + 6000;
    const fixes = [fix(1, 2000, 6000), fix(2, 3000, 6000), fix(3, 4000, 6000), fix(4, 5000, 6000)];
    const first = await upload(token, { trip: 7, fixes }, base);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(total(first.body.drawn, 'painted'), 2);
    assert.ok(first.body.drawn.every((d: DrawnStep) => !d.restart));
    steps.push(...first.body.drawn);
    // Its answer got lost, and the app sends it again a second later (each fix a second older).
    clock = T + 7000;
    const again = await upload(token, { trip: 7, fixes: fixes.map((f) => ({ ...f, age: f.age + 1000 })) }, base);
    assert.equal(again.status, 200);
    assert.deepEqual([total(again.body.drawn, 'painted'), total(again.body.drawn, 'meters')], [0, 0]);
    steps.push(...again.body.drawn);
    // The page is back (on a new connection) and sends what it held from before the phone was
    // locked, then where it is now: the old fix was drawn already, the new one goes on from the phone's.
    clock = T + 9000;
    const back = await connected(connect(base, { auth: { token }, transports: ['websocket'], forceNew: true }));
    assert.deepEqual(await drawTrip(back, 7), { ok: true, drawing: true });
    const old = await goTo(back, { x: p.x + 2, y: p.y }, { accuracy: 5, age: 6000 });
    assert.ok(old.ok && old.drawn === undefined, JSON.stringify(old));
    const now = await step(back, { x: p.x + 5, y: p.y });
    assert.deepEqual(now.path, [p.x + 4, p.y, p.x + 5, p.y]);
    steps.push(now);
    // p to p + 5 in a line, once: 6 pixels and 5 steps of a pixel (12.5 m, said as 13).
    assert.equal(twin.store.chunk(p.x - 5, p.y - 5, p.x + 10, p.y + 5).length, 6);
    assert.equal(total(steps, 'painted'), 6);
    assert.equal(total(steps, 'meters'), 5 * 13);
    const mine = (await (await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${token}` } })).json()) as PlayerStats;
    assert.equal(mine.progress!.distance, 5 * 13);
  } finally {
    await twin.close();
  }
});

test('going out on the page and round and back with the phone locked closes a loop', async () => {
  const { body } = await register('roundabout');
  const p = at(380, 20);
  const page = await joinGame(body.token);
  assert.ok((await goTo(page, p)).ok);
  assert.deepEqual(await drawTrip(page, 95), { ok: true, drawing: true });
  await walk(page, row(p, 6));
  page.disconnect();
  // Up and back round a square north of the line, ending a pixel short of it.
  const round = [
    ...lineCells({ x: p.x + 5, y: p.y - 1 }, { x: p.x + 5, y: p.y - 3 }),
    ...lineCells({ x: p.x + 4, y: p.y - 3 }, { x: p.x + 2, y: p.y - 3 }),
    { x: p.x + 2, y: p.y - 2 },
  ];
  const sent = await upload(body.token, { trip: 95, fixes: round.map((c) => fixIn(c)) });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.deepEqual([total(sent.body.drawn, 'loops'), total(sent.body.drawn, 'filled')], [1, 4]);
  for (const c of [at(383, 18), at(384, 18), at(383, 19), at(384, 19)]) assert.equal((await pixelAt(c))?.team, body.team);
});

test('trip uploads: a login is needed, the trip and fixes are checked, a trip moved on from is over, and they are throttled', async () => {
  const { body } = await register('uploader');
  const p = at(400, 20);
  assert.equal((await upload(undefined, { trip: 1, fixes: [fixIn(p)] })).status, 401);
  assert.equal((await upload('nope', { trip: 1, fixes: [fixIn(p)] })).status, 401);
  for (const bad of [{ fixes: [fixIn(p)] }, { trip: 0, fixes: [] }, { trip: 'x', fixes: [] }, { trip: 1 }, { trip: 1, fixes: {} }]) {
    assert.deepEqual(await upload(body.token, bad), { status: 400, body: { ok: false, error: 'Bad upload.' }, retryAfter: null }, JSON.stringify(bad));
  }
  // As many fixes as an upload may have (more than other requests' size limit) are fine; one more isn't.
  const many = Array.from({ length: TRIP_UPLOAD_MAX }, () => fixIn(p));
  const full = await upload(body.token, { trip: 1, fixes: many });
  assert.equal(full.status, 200, JSON.stringify(full.body));
  assert.equal(full.body.drawn.length, TRIP_UPLOAD_MAX);
  assert.equal(total(full.body.drawn, 'painted'), 1);
  assert.equal((await upload(body.token, { trip: 1, fixes: [...many, fixIn(p)] })).status, 400);
  // Bad fixes are skipped, the rest drawn.
  const mixed = await upload(body.token, { trip: 1, fixes: [{ lat: 'x' }, null, fixIn({ x: p.x + 1, y: p.y })] });
  assert.equal(mixed.status, 200);
  assert.deepEqual(mixed.body.drawn.map((d: DrawnStep) => d.painted), [1]);
  // The player started another trip since (on the page): the app's is over, and isn't drawn.
  const page = await joinGame(body.token);
  assert.ok((await goTo(page, { x: p.x + 1, y: p.y })).ok);
  assert.deepEqual(await drawTrip(page, 2), { ok: true, drawing: true });
  const over = await upload(body.token, { trip: 1, fixes: [fixIn({ x: p.x + 2, y: p.y })] });
  assert.deepEqual([over.status, over.body], [409, { ok: false, error: 'That trip is over.' }]);
  assert.equal(app.store.pixel(p.x + 2, p.y), undefined);
  // That trip's own uploads go on.
  assert.equal((await upload(body.token, { trip: 2, fixes: [fixIn({ x: p.x + 2, y: p.y })] })).status, 200);
  assert.equal((await pixelAt({ x: p.x + 2, y: p.y }))?.team, body.team);
  // An upload every few seconds is usual; a flood is turned away for a while.
  let status = 200, retryAfter: string | null = null;
  for (let i = 0; i < 130 && status === 200; i++) ({ status, retryAfter } = await upload(body.token, { trip: 2, fixes: [] }));
  assert.equal(status, 429);
  assert.ok(Number(retryAfter) > 0 && Number(retryAfter) <= 60, `Retry-After: ${retryAfter}`);
});

test('loops of any size fill in: big ones in the background, while the game carries on', async () => {
  const dev = createApp({ ...baseOpts, dbPath: join(dir, 'bigloop.db'), devLocationAllowed: true });
  const base = `http://localhost:${await dev.listen()}`;
  try {
    const { token } = await (
      await fetch(`${base}/api/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'lasso', password: 'secret123' }),
      })
    ).json();
    const s = await connected(connect(base, { auth: { token }, transports: ['websocket'], forceNew: true }));
    const done = new Promise<{ filled: number }>((res) => s.on('loopFilled', res));
    const sim = async (c: Cell) => {
      const r = (await s.emitWithAck('location', { ...spot(c), accuracy: 0, simulated: true })) as LocationStatus;
      assert.ok(r.ok && r.drawn, JSON.stringify(r));
      return r.drawn;
    };
    await setDrawing(s, true);
    // Round a square 150 pixels across (about 1.9 km), 50 pixels a step (by car, say).
    const side = 150;
    const corners: [number, number][] = [];
    for (let i = 0; i < side; i += 50) corners.push([i, 0]);
    for (let i = 0; i < side; i += 50) corners.push([side, i]);
    for (let i = side; i > 0; i -= 50) corners.push([i, side]);
    for (let i = side; i >= 0; i -= 50) corners.push([0, i]);
    let filling = 0;
    for (const [dx, dy] of corners) filling += (await sim(at(dx, dy))).filling ?? 0;
    assert.ok(filling >= 149 * 149, `filling ${filling}`);
    // The game answers meanwhile.
    assert.equal((await fetch(`${base}/api/config`)).status, 200);
    const { filled } = await done;
    assert.equal(filled, 149 * 149, 'everything inside the ring');
    assert.equal(dev.store.chunk(field.x, field.y, field.x + side, field.y + side).length, 151 * 151);
    const stats = dev.store.statsById(dev.store.playerByName('lasso')!.id);
    assert.equal(stats.owned, 151 * 151);
    assert.equal(dev.store.progress(dev.store.playerByName('lasso')!.id).loops, 1);
    // The time-lapse has the whole loop: its trail, then everything inside in one go.
    const history = dev.store.edits(field.x, field.y, field.x + side, field.y + side, 100_000);
    assert.equal(new Set(history.map(([x, y]) => `${x}:${y}`)).size, 151 * 151);
    assert.ok(history.every((e) => e[2] === TEAM_COLORS[stats.team]));
    assert.deepEqual(history.at(-1)!.slice(0, 2), [field.x + side - 1, field.y + side - 1], 'the inside comes last, row by row');
    // Stored in a few blocks of 64 × 64 pixels, a few bytes each, rather than a row per pixel.
    const db = (dev.store as unknown as { db: DatabaseSync }).db;
    const blocks = db.prepare('SELECT COUNT(*) AS n, SUM(LENGTH(data)) AS bytes FROM blocks').get() as { n: number; bytes: number };
    assert.ok(blocks.n <= 16, `${blocks.n} blocks`);
    assert.ok(blocks.bytes < 2000, `${blocks.bytes} bytes for ${151 * 151} pixels`);
  } finally {
    await dev.close();
  }
});

test('a ring of the team\'s color fills however it was drawn: over several trips, or with teammates', async () => {
  const a = await joinGame(alice), b = await joinGame(bob), c = await joinGame(carol);
  /** Walks through cells, adding up the loops closed and the pixels they filled. */
  const tally = async (s: Socket, cells: Cell[]) => {
    let loops = 0, filled = 0;
    for (const p of cells) {
      const d = await step(s, p);
      loops += d.loops ?? 0;
      filled += d.filled ?? 0;
    }
    return { loops, filled };
  };
  const path = (...corners: Cell[]) => corners.slice(1).flatMap((p, k) => lineCells(corners[k], p).slice(k ? 1 : 0));

  // Trip 1: Alice draws a U and stops. Trip 2: she starts again at the gap and closes it.
  const u = (x: number, y: number) => at(300 + x, y);
  await startAt(a, u(0, 0));
  assert.deepEqual(await tally(a, path(u(0, 0), u(0, 6), u(6, 6), u(6, 0))), { loops: 0, filled: 0 });
  await setDrawing(a, false);
  await startAt(a, u(1, 0));
  assert.deepEqual(await tally(a, row(u(1, 0), 5)), { loops: 1, filled: 25 }, 'the inside, 5 × 5');
  const box = drawnIn(u(0, 0).x, u(0, 0).y, u(6, 6).x, u(6, 6).y);
  assert.equal(box.length, 49);
  assert.ok(box.every((p) => p.team === 'red'));
  await setDrawing(a, false);

  // Alice draws a U; Carol (blue) closes its top with her own pixels: no wall for red, nor a ring
  // for blue. Then Bob, Alice's teammate, walks along the top and closes it red: he takes it all.
  const t = (x: number, y: number) => at(320 + x, y);
  await startAt(a, t(0, 0));
  await tally(a, path(t(0, 0), t(0, 4), t(4, 4), t(4, 0)));
  await setDrawing(a, false);
  await startAt(c, t(1, 0));
  assert.deepEqual(await tally(c, row(t(1, 0), 3)), { loops: 0, filled: 0 });
  await setDrawing(c, false);
  assert.equal(drawnIn(t(1, 1).x, t(1, 1).y, t(3, 3).x, t(3, 3).y).length, 0, 'nothing filled');
  const carolBefore = (await me(carol)).owned;
  await startAt(b, t(0, -1));
  assert.deepEqual(await tally(b, row(t(0, -1), 5)), { loops: 1, filled: 12 }, '3 × 3 empty and Carol\'s 3');
  const inside = app.store.region(t(1, 0).x, t(1, 0).y, t(3, 3).x, t(3, 3).y);
  assert.equal(inside.length, 12);
  assert.ok(inside.every((p) => p.team === 'red' && p.owner === 'bob'));
  assert.equal((await me(carol)).owned, carolBefore - 3);
  await setDrawing(b, false);

  // Walking about on land that is already red closes nothing new.
  await startAt(a, t(4, 0));
  assert.deepEqual(await tally(a, path(t(4, 0), t(2, 0), t(2, 3), t(3, 3), t(3, -1))), { loops: 0, filled: 0 });
  await setDrawing(a, false);
});

test('a big ring closed on a later trip fills in the background', async () => {
  const dev = createApp({ ...baseOpts, dbPath: join(dir, 'bigring.db'), devLocationAllowed: true });
  const base = `http://localhost:${await dev.listen()}`;
  try {
    const { token } = await (
      await fetch(`${base}/api/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'ringer', password: 'secret123' }),
      })
    ).json();
    const s = await connected(connect(base, { auth: { token }, transports: ['websocket'], forceNew: true }));
    const done = new Promise<{ filled: number }>((res) => s.on('loopFilled', res));
    const fill = new Promise<FillEvent>((res) => s.on('fill', res));
    const fillDone = new Promise<{ id: number }>((res) => s.on('fillDone', res));
    const sim = async (c: Cell) => {
      const r = (await s.emitWithAck('location', { ...spot(c), accuracy: 0, simulated: true })) as LocationStatus;
      assert.ok(r.ok && r.drawn, JSON.stringify(r));
      return r.drawn;
    };
    const side = 300;
    // Trip 1: three sides, 50 pixels a step. Trip 2, a day's worth of trips later: the fourth.
    await setDrawing(s, true);
    const three: [number, number][] = [];
    for (let i = 0; i <= side; i += 50) three.push([0, i]);
    for (let i = 50; i <= side; i += 50) three.push([i, side]);
    for (let i = side - 50; i >= 0; i -= 50) three.push([side, i]);
    for (const [dx, dy] of three) assert.equal((await sim(at(dx, dy))).loops, undefined);
    await setDrawing(s, false);
    await setDrawing(s, true);
    let loops = 0, filling = 0;
    for (const dx of [side - 1, 250, 200, 150, 100, 50, 1]) {
      const d = await sim(at(dx, 0));
      loops += d.loops ?? 0;
      filling += d.filling ?? 0;
    }
    assert.equal(loops, 1);
    assert.equal(filling, (side - 1) ** 2);
    assert.equal((await done).filled, (side - 1) ** 2);
    assert.equal(dev.store.chunk(field.x, field.y, field.x + side, field.y + side).length, (side + 1) ** 2);
    // The map floods it in at once, then hears when the server has filled it all in.
    const ev = await fill;
    assert.deepEqual([ev.big, ev.mine, ev.count, ev.step, ev.spans.length / 3], [true, true, (side - 1) ** 2, 1, side - 1]);
    assert.deepEqual(await fillDone, { id: ev.id });
  } finally {
    await dev.close();
  }
});

test('visitors watch the map live but cannot draw; nobody is told who drew a pixel, only its team', async () => {
  const v = connect(url, { transports: ['websocket'], forceNew: true });
  const boards = new Promise<Leaderboard>((res) => v.on('leaderboard', res));
  const meSent = new Promise<'me'>((res) => v.on('me', () => res('me')));
  await connected(v);
  assert.ok((await boards).entries, 'the world board comes straight away');
  const c = at(0, 70);
  v.emit('subscribe', { keys: [`${c.x >> 8}:${c.y >> 8}`] });
  await new Promise((r) => setTimeout(r, 50));
  const live = new Promise<ChunkRuns>((res) => v.on('runs', res));
  const s = await joinGame(carol);
  await startAt(s, c);
  await step(s, c);
  const update = await live;
  assert.deepEqual(update, { cx: c.x >> 8, cy: c.y >> 8, runs: [(c.y & 255) * 256 + (c.x & 255), 1, TEAM_CODE.blue] }, 'no name');
  assert.deepEqual(await pixelAt(c), { team: 'blue' });
  assert.deepEqual(Object.keys(await chunkOfCell(c)).sort(), ['cx', 'cy', 'runs'], 'no names in what the map loads');
  const replay = await (await fetch(`${url}/api/edits?x0=${c.x}&y0=${c.y}&x1=${c.x}&y1=${c.y}`)).text();
  assert.ok(!replay.includes('carol'));

  // Drawing needs an account (and is answered, not left hanging).
  const signUp = 'Sign up or log in to draw.';
  assert.deepEqual(await setDrawing(v, true), { ok: false, error: signUp });
  assert.deepEqual(await goTo(v, at(1, 70)), { ok: false, reason: signUp });
  assert.equal(app.store.pixel(c.x + 1, c.y), undefined);
  assert.equal(await Promise.race([meSent, new Promise((r) => setTimeout(() => r('none'), 100))]), 'none', 'no player stats for visitors');
});

test('the world leaderboard: pixels each player holds right now, and each team\'s total', async () => {
  const w = await board('');
  const all = app.store.chunk(0, 0, 2 ** LEVEL - 1, 2 ** LEVEL - 1);
  assert.equal(TEAMS.reduce((n, t) => n + w.teams[t], 0), all.length);
  for (const t of TEAMS) assert.equal(w.teams[t], all.filter((p) => p.team === t).length);
  assert.ok(w.entries.length >= 3);
  for (let i = 1; i < w.entries.length; i++) assert.ok(w.entries[i].value <= w.entries[i - 1].value);
  for (const e of w.entries) {
    const s = await stats(e.username);
    assert.equal(s.owned, e.value);
    assert.equal(s.team, e.team);
  }
  assert.equal((await stats(w.entries[0].username)).rank, 1);
});

test('local leaderboard uses the real neighbourhood boundary, looked up once', async () => {
  // At home: Alice (red) draws 4 pixels, Carol (blue) 2 on the row below.
  const a = await joinGame(alice), c = await joinGame(carol);
  await startAt(a, home);
  assert.equal((await walk(a, row(home, 4))).painted, 4);
  const below = { x: home.x, y: home.y + 1 };
  await startAt(c, below);
  assert.equal((await walk(c, row(below, 2))).painted, 2);
  for (const s of [a, c]) await setDrawing(s, false);

  const callsBefore = providerAsked.length;
  const local = await board(`scope=nearby&x=${home.x}&y=${home.y}`);
  assert.equal(local.area?.name, 'Gros-Caillou');
  assert.deepEqual(local.entries.map((e) => [e.username, e.team, e.value]), [['alice', 'red', 4], ['carol', 'blue', 2]]);
  assert.deepEqual(local.teams, { red: 4, blue: 2, green: 0, yellow: 0 });
  assert.equal(local.area?.id, 'r1');
  await board(`scope=nearby&x=${home.x}&y=${home.y}`);
  const homeLookups = providerAsked.slice(callsBefore).filter((b) => b.west <= LNG && LNG <= b.east && b.south <= LAT && LAT <= b.north);
  assert.ok(homeLookups.length <= 1, 'boundaries are cached (only the areas around are looked up in the background)');
  // Pixels over the border in Grenelle count there, not in Gros-Caillou.
  const g = lngLatToCell(LNG + 0.005, LAT, LEVEL);
  const grenelle = await board(`scope=nearby&x=${g.x}&y=${g.y}`);
  assert.equal(grenelle.area?.name, 'Grenelle');
  assert.equal(grenelle.entries.length, 0);
  // Any neighbourhood can be picked on the map by its id.
  const picked = await board('scope=hood&area=r1');
  assert.deepEqual([picked.area?.name, picked.entries[0].username], ['Gros-Caillou', 'alice']);
  // The map shows both, each with every team's pixels there.
  const map = await (await fetch(`${url}/api/areas?scope=hood&w=${LNG - 0.01}&s=${LAT - 0.01}&e=${LNG + 0.01}&n=${LAT + 0.01}`)).json();
  assert.deepEqual(map.areas.map((a: { id: string }) => a.id).sort(), ['r1', 'r2']);
  assert.equal(map.areas[0].geometry.type, 'MultiPolygon');
  assert.deepEqual(map.scores.r1, { red: 4, blue: 2, green: 0, yellow: 0 });
  assert.deepEqual(map.scores.r2, { red: 0, blue: 0, green: 0, yellow: 0 });
});

test('local leaderboard falls back to a radius where there is no neighbourhood data', async () => {
  const far = lngLatToCell(LNG + 0.1, LAT + 0.1, LEVEL);
  const r = await board(`scope=nearby&x=${far.x}&y=${far.y}`);
  assert.equal(r.area?.id, null);
  assert.match(r.area!.name, /Within ~\d+ km/);
});

test('outside any neighbourhood the town is used; slow or failed lookups are explained', async () => {
  sockets.forEach((s) => s.close());
  await app.close();
  // Three places in different lookup tiles: a suburb (town, no neighbourhoods), a slow lookup, a failing one.
  const SUBURB = { lat: 40.3943, lng: -80.045 }, SLOW = { lat: 41.0, lng: -81.0 }, FAIL = { lat: 42.0, lng: -82.0 };
  let release = () => {};
  const slow = new Promise<void>((r) => (release = r));
  const near = (b: { south: number; north: number }, p: { lat: number }) => b.south <= p.lat && p.lat <= b.north;
  const provider = async (b: { south: number; west: number; north: number; east: number }): Promise<Hood[]> => {
    if (near(b, FAIL)) throw new Error('HTTP 429');
    if (near(b, SLOW)) await slow;
    const { lat, lng } = SUBURB;
    return [
      makeHood('r8', 'Mt. Lebanon', 'town', [[[lng - 0.03, lat - 0.03], [lng + 0.03, lat - 0.03], [lng + 0.03, lat + 0.03], [lng - 0.03, lat + 0.03], [lng - 0.03, lat - 0.03]]])!,
      square('r10', 'Some Neighbourhood', lng + 0.04, lat - 0.01, lng + 0.05, lat + 0.01),
    ];
  };
  await start({ ...baseOpts, hoodProvider: provider, hoodWaitMs: 200 });
  try {
    const at = (p: { lat: number; lng: number }) => {
      const c = lngLatToCell(p.lng, p.lat, LEVEL);
      return board(`scope=nearby&x=${c.x}&y=${c.y}`);
    };
    const town = await at(SUBURB);
    assert.equal(town.area?.name, 'Mt. Lebanon');
    // On the map: the town (no neighbourhoods of its own) and the neighbourhood next to it.
    const { lat, lng } = SUBURB;
    const map = await (await fetch(`${url}/api/areas?scope=hood&w=${lng - 0.06}&s=${lat - 0.05}&e=${lng + 0.06}&n=${lat + 0.05}`)).json();
    assert.deepEqual(map.areas.map((a: { name: string }) => a.name).sort(), ['Mt. Lebanon', 'Some Neighbourhood']);

    const waiting = await at(SLOW);
    assert.equal(waiting.area?.id, null);
    assert.equal(waiting.area?.status, 'pending');
    release();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal((await at(SLOW)).area?.status, 'ready', 'looked up; nothing contains this point');

    assert.equal((await at(FAIL)).area?.status, 'failed');
    const failed = await (await fetch(`${url}/api/areas?scope=hood&w=${FAIL.lng - 0.01}&s=${FAIL.lat - 0.01}&e=${FAIL.lng + 0.01}&n=${FAIL.lat + 0.01}`)).json();
    assert.equal(failed.failed, true, 'the map says this view could not be loaded yet');
    assert.ok(!failed.pending);
  } finally {
    await app.close();
    await start();
  }
});

test('neighbourhood borders are looked up ahead of time where players have been or drawn, and around there', async () => {
  sockets.forEach((s) => s.close());
  await app.close();
  const asked: { south: number; west: number; north: number; east: number }[] = [];
  let release: () => void = () => {};
  let hold = false;
  const provider = async (b: (typeof asked)[number]): Promise<Hood[]> => {
    asked.push(b);
    if (hold) await new Promise<void>((r) => (release = r));
    return [];
  };
  await start({ ...baseOpts, dbPath: join(dir, 'prepare.db'), hoodProvider: provider, prepareBorders: { everyMs: 3600_000, firstAfterMs: 3600_000, pauseMs: 1 } });
  try {
    // Someone drew in Lyon (straight into the store: arriving would look up the surroundings
    // at once, and this test is about the background rounds); someone else was located in
    // Marseille (a ~1 km place tile there).
    const { body } = await register('lyonnais');
    const s = await joinGame(body.token);
    const LYON = { lat: 45.76, lng: 4.835 };
    const c = lngLatToCell(LYON.lng, LYON.lat, LEVEL);
    app.store.paint(c.x, c.y, 'red', app.store.playerByName('lyonnais')!.id);
    const m = lngLatToCell(5.37, 43.3, 15);
    app.store.savePlaceTile(`15:${m.x}:${m.y}`, { city: 0, country: 0 });
    const holds = (b: (typeof asked)[number], lng: number, lat: number) => b.west <= lng && lng <= b.east && b.south <= lat && lat <= b.north;

    const made = await app.prepareBorders();
    assert.ok(made >= 2, `looked up ${made}`);
    assert.ok(asked.some((b) => holds(b, LYON.lng, LYON.lat)), 'where someone drew');
    assert.ok(asked.some((b) => holds(b, 5.37, 43.3)), 'where someone was');
    assert.ok(asked.length <= 18, 'both places and the areas around them: at most 2 × 9');
    const lyonFirst = asked.findIndex((b) => holds(b, LYON.lng, LYON.lat));
    assert.ok(lyonFirst <= 1, 'the busiest places first, before their surroundings');
    assert.equal(await app.prepareBorders(), 0, 'a second round finds nothing left to do');

    // A round waits while players' own lookups are running.
    asked.length = 0;
    hold = true;
    await locate(s, 47.2184, -1.5536); // Nantes: arriving starts lookups of its own
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(asked.length > 0);
    const before = asked.length;
    const round = app.prepareBorders();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(asked.length, before, 'nothing new while those run');
    hold = false;
    for (let i = 0; i < 40 && asked.length < 30; i++) {
      release();
      await new Promise((r) => setTimeout(r, 25));
    }
    release();
    await round;
  } finally {
    hold = false;
    release();
    sockets.forEach((s) => s.close());
    await app.close();
    await start();
  }
});

test('time-lapse returns the edit history of an area, oldest first', async () => {
  const q = `x0=${home.x - 5}&y0=${home.y - 5}&x1=${home.x + 5}&y1=${home.y + 5}`;
  const { edits, truncated } = await (await fetch(`${url}/api/edits?${q}`)).json();
  assert.equal(truncated, false);
  assert.equal(edits.length, 6);
  for (let i = 1; i < edits.length; i++) assert.ok(edits[i][3] >= edits[i - 1][3]);
  assert.deepEqual(edits.map((e: number[]) => e[2]), [...Array(4).fill(TEAM_COLORS.red), ...Array(2).fill(TEAM_COLORS.blue)]);
  assert.equal((await fetch(`${url}/api/edits?x0=0&y0=0&x1=100000&y1=100000`)).status, 400);
});

test('other players receive real-time updates for the chunks they watch, and the world board', async () => {
  const a = await joinGame(alice);
  const watcher = await joinGame(bob);
  const c = at(0, 80);
  watcher.emit('subscribe', { keys: [`${c.x >> 8}:${c.y >> 8}`] });
  await new Promise((r) => setTimeout(r, 50));
  const got = new Promise<ChunkRuns>((res) => watcher.on('runs', res));
  const lb = new Promise<Leaderboard>((res) => watcher.on('leaderboard', res));
  const bobMe = new Promise<PlayerStats>((res) => a.on('me', res));
  await startAt(a, c);
  await step(a, c);
  // Only the pixel that changed, as a run: [where in the chunk, how many, team code].
  assert.deepEqual(await got, { cx: c.x >> 8, cy: c.y >> 8, runs: [(c.y & 255) * 256 + (c.x & 255), 1, TEAM_CODE.red] });
  assert.ok((await lb).entries.some((e) => e.username === 'alice'));
  assert.equal((await bobMe).username, 'alice', 'your own counters come back after each step');
});

test('implausible location jumps are rejected', async () => {
  const s = await joinGame(alice);
  assert.ok((await locate(s, LAT, LNG)).ok);
  await setDrawing(s, true);
  const ny = await locate(s, 40.7128, -74.006);
  assert.equal(ny.ok, false);
  const c = lngLatToCell(-74.006, 40.7128, LEVEL);
  assert.equal(app.store.pixel(c.x, c.y), undefined);
});

test('overview tiles render', async () => {
  const z = LEVEL - 8;
  const r = await fetch(`${url}/tiles/${z}/${home.x >> 8}/${home.y >> 8}.png`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/png');
});

test('heat map counts drawn pixels per block, and refreshes after a change', async () => {
  // About a kilometre from home, where nothing has been drawn yet.
  const p = lngLatToCell(LNG + 0.01, LAT + 0.01, LEVEL);
  const level = LEVEL - 4; // blocks of 16×16 cells
  const c = { x: (p.x & ~15) + 2, y: p.y }; // three cells east of here stay in one block
  const heat = async (q = `level=${level}&x0=${c.x - 40}&y0=${c.y - 40}&x1=${c.x + 40}&y1=${c.y + 40}`) => {
    const r = await fetch(`${url}/api/heat?${q}`);
    return r.status === 200 ? ((await r.json()).cells as number[]) : r.status;
  };
  assert.deepEqual(await heat(), []);
  const s = await joinGame(carol);
  await startAt(s, c);
  assert.equal((await walk(s, row(c, 3))).painted, 3);
  // One block, placed at the average position of its three pixels (the earlier empty answer was
  // not served from the cache).
  assert.deepEqual(await heat(), [c.x + 1, c.y, 3]);
  // Zoomed further out (bigger blocks), the spot stays on the pixels.
  assert.deepEqual(await heat(`level=${LEVEL - 10}&x0=${c.x - 40}&y0=${c.y - 40}&x1=${c.x + 40}&y1=${c.y + 40}`), [c.x + 1, c.y, 3]);
  // Bad requests.
  assert.equal(await heat(`level=1&x0=0&y0=0&x1=10&y1=10`), 400);
  assert.equal(await heat(`level=${LEVEL - 1}&x0=0&y0=0&x1=10&y1=10`), 400);
  assert.equal(await heat(`level=${level}&x0=10&y0=0&x1=5&y1=10`), 400);
});

test('pixels and accounts persist across a server restart', async () => {
  sockets.forEach((s) => s.close());
  await app.close();
  await start();
  assert.equal((await pixelAt(home))?.team, 'red');
  assert.equal((await post('/api/login', { username: 'bob', password: 'secret123' })).status, 200);
  assert.equal((await me(alice)).team, 'red');
});

test('simulated locations are refused in production', async () => {
  sockets.forEach((s) => s.close());
  await app.close();
  await start({ ...baseOpts, devLocationAllowed: false });
  const s = await joinGame(alice);
  await setDrawing(s, true);
  const c = at(0, 90);
  assert.equal((await goTo(s, c, { accuracy: 0, simulated: true })).ok, false);
  assert.equal(app.store.pixel(c.x, c.y), undefined);
});

test('testing tools (simulated location, loose accuracy) are for the host computer only', async () => {
  sockets.forEach((s) => s.close());
  await app.close();
  await start({ ...baseOpts, localTools: true });
  const tunnel = { 'cf-connecting-ip': '203.0.113.9', 'cf-ray': 'test' };
  const config = async (headers = {}) => (await fetch(`${url}/api/config`, { headers })).json();
  assert.deepEqual(
    [(await config()).devLocationAllowed, (await config()).maxAccuracyMeters],
    [true, baseOpts.relaxedAccuracyMeters],
  );
  assert.deepEqual(
    [(await config(tunnel)).devLocationAllowed, (await config(tunnel)).maxAccuracyMeters],
    [false, baseOpts.maxAccuracyMeters],
  );

  // Another site's name in the Host header (a tunnel without forwarding headers, DNS rebinding).
  const viaHost = (host: string) =>
    new Promise<{ devLocationAllowed: boolean }>((done, fail) =>
      get(`${url}/api/config`, { headers: { host } }, (r) => {
        let body = '';
        r.on('data', (d) => (body += d)).on('end', () => done(JSON.parse(body)));
      }).on('error', fail),
    );
  assert.equal((await viaHost('evil.example')).devLocationAllowed, false);
  assert.equal((await viaHost(new URL(url).host)).devLocationAllowed, true);
  assert.equal(isDirectLocal('127.0.0.1', { host: 'localhost:5173' }), true);
  assert.equal(isDirectLocal('::1', { host: '[::1]:5173' }), true);
  assert.equal(isDirectLocal('127.0.0.1', { host: 'abc.trycloudflare.com' }), false);
  assert.equal(isDirectLocal('192.168.1.20', { host: 'localhost:5173' }), false);

  const host = await joinGame(alice);
  assert.equal((await locate(host, LAT, LNG, { accuracy: 0, simulated: true })).ok, true);
  assert.equal((await locate(host, LAT, LNG, { accuracy: 900 })).ok, true, 'Wi-Fi-grade fix is fine on the host');

  const phone = await joinGame(bob, tunnel);
  assert.equal((await locate(phone, LAT, LNG, { accuracy: 0, simulated: true })).ok, false);
  assert.equal((await locate(phone, LAT, LNG, { accuracy: 900 })).ok, false);
  assert.equal((await locate(phone, LAT, LNG, { accuracy: 20 })).ok, true);
});

test('accounts named in locationTesters may set their location by hand on the live site, no one else', async () => {
  sockets.forEach((s) => s.close());
  await app.close();
  await start({ ...baseOpts, devLocationAllowed: false, localTools: false, locationTesters: [' WBK2011 ', ''] });
  const tester = (await register('wbk2011')).body.token as string;
  const other = (await register('notwbk')).body.token as string;
  const tunnel = { 'cf-connecting-ip': '203.0.113.9', 'cf-ray': 'test' };

  // The site-wide config doesn't change; only the tester's own account says so.
  const config = await (await fetch(`${url}/api/config`)).json();
  assert.deepEqual([config.devLocationAllowed, config.maxAccuracyMeters], [false, baseOpts.maxAccuracyMeters]);
  assert.equal((await me(tester)).canSetLocation, true);
  assert.equal('canSetLocation' in (await me(other)), false);
  assert.equal('canSetLocation' in (await stats('wbk2011')), false, 'not shown on the public profile');

  // From a phone, through the site's proxy: the tester can jump anywhere and draw there.
  const raw = connect(url, { auth: { token: tester }, transports: ['websocket'], forceNew: true, extraHeaders: tunnel });
  const live = new Promise<PlayerStats>((done) => raw.once('me', done));
  const s = await connected(raw);
  assert.equal((await live).canSetLocation, true);
  const far = at(400, 400);
  assert.equal((await goTo(s, at(0, 200), { accuracy: 0, simulated: true })).ok, true);
  assert.equal((await goTo(s, far, { accuracy: 0, simulated: true })).ok, true, 'a jump is fine');
  await setDrawing(s, true);
  const next = { x: far.x + 1, y: far.y };
  const r = await goTo(s, next, { accuracy: 0, simulated: true });
  assert.ok(r.ok && r.drawn && r.drawn.painted === 1, JSON.stringify(r));
  assert.equal(app.store.pixel(next.x, next.y)?.team, (await me(tester)).team);
  // Real fixes keep the normal precision rules.
  assert.equal((await locate(s, LAT, LNG, { accuracy: 900 })).ok, false);

  const o = await joinGame(other, tunnel);
  const refused = await goTo(o, at(0, 210), { accuracy: 0, simulated: true });
  assert.equal(refused.ok, false);
});

test('with no list of testers, only the owner\'s own account (made before the cutoff) may set its location by hand', async () => {
  const solo = createApp({ ...baseOpts, dbPath: join(dir, 'owner.db') });
  const base = `http://localhost:${await solo.listen()}`;
  try {
    const signUp = async (username: string) =>
      (await (await fetch(`${base}/api/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password: 'secret123' }),
      })).json()).token as string;
    const canSet = async (token: string) =>
      ((await (await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${token}` } })).json()) as PlayerStats).canSetLocation === true;
    const owner = await signUp(OWNER.username);
    const other = await signUp('someoneelse');
    const db = (solo.store as unknown as { db: DatabaseSync }).db;
    const madeAt = (name: string, t: number) => db.prepare('UPDATE players SET created_at = ? WHERE username = ?').run(t, name);
    madeAt(OWNER.username, OWNER.madeBefore - 86_400_000);
    madeAt('someoneelse', OWNER.madeBefore - 86_400_000);
    assert.equal(await canSet(owner), true, 'the owner\'s account');
    assert.equal(await canSet(other), false);
    // The same name taken on a new server, later: an ordinary player.
    madeAt(OWNER.username, OWNER.madeBefore);
    assert.equal(await canSet(owner), false);
  } finally {
    await solo.close();
  }
});

test('a refused fix leaves the last good one in place: a jump after it is still caught', async () => {
  const t = (await register('jumper')).body.token as string;
  const s = await joinGame(t);
  assert.equal((await goTo(s, at(0, 300))).ok, true);
  // Refused (no testing tools; too imprecise), then a fix 50 km away a moment later.
  assert.equal((await goTo(s, at(0, 300), { accuracy: 0, simulated: true })).ok, false);
  assert.equal((await goTo(s, at(0, 300), { accuracy: 5000 })).ok, false);
  const far = await locate(s, LAT + 0.45, LNG);
  assert.deepEqual(far, { ok: false, reason: 'Location jump rejected.' });
  // Somewhere near is fine.
  assert.equal((await goTo(s, at(1, 300))).ok, true);
});

test('tries sent all at once are counted too: logins, password changes and sign-ups', async () => {
  const from = (ip: string) => ({ 'content-type': 'application/json', 'cf-connecting-ip': ip, 'cf-ray': 'test' });
  const send = (path: string, body: object, ip: string, token?: string) =>
    fetch(`${url}${path}`, {
      method: 'POST',
      headers: { ...from(ip), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    }).then((r) => r.status);
  const count = (statuses: number[], code: number) => statuses.filter((s) => s === code).length;

  // Logins: 10 wrong passwords per account, whatever letter case its name is typed in.
  await register('burstme', 'rightpass');
  const logins = await Promise.all(
    Array.from({ length: 30 }, (_, i) => send('/api/login', { username: i % 2 ? 'BURSTME' : 'burstme', password: `wrong${i}xx` }, '203.0.113.21')),
  );
  assert.deepEqual([count(logins, 401), count(logins, 429)], [10, 20], logins.join());
  assert.equal(await send('/api/login', { username: 'burstme', password: 'rightpass' }, '203.0.113.22'), 429, 'the account waits');
  // A name nobody has: wrong, like any other.
  assert.deepEqual(
    (await post('/api/login', { username: 'nobody-at-all', password: 'whatever1' })).body,
    { error: 'Wrong username or password.' },
  );

  // Password changes: 10 wrong current passwords.
  const t = (await register('pwburst')).body.token as string;
  const changes = await Promise.all(
    Array.from({ length: 15 }, (_, i) => send('/api/password', { password: 'newpass12', current: `wrong${i}xx` }, '203.0.113.23', t)),
  );
  assert.deepEqual([count(changes, 403), count(changes, 429)], [10, 5], changes.join());

  // Sign-ups: 20 an hour from one visitor.
  const signUps = await Promise.all(
    Array.from({ length: 25 }, (_, i) => send('/api/register', { username: `burst${i}x`, password: 'secret123' }, '203.0.113.24')),
  );
  assert.deepEqual([count(signUps, 200), count(signUps, 429)], [20, 5], signUps.join());
});

test('a failure making an account says so, rather than that the name is taken', async () => {
  const make = app.store.createPlayer;
  app.store.createPlayer = () => {
    throw new Error('disk I/O error');
  };
  try {
    const r = await register('unlucky');
    assert.equal(r.status, 500);
    assert.match(r.body.error, /Couldn't make the account/);
  } finally {
    app.store.createPlayer = make;
  }
  assert.equal((await register('unlucky')).status, 200);
  assert.deepEqual((await register('UNLUCKY')).body, { error: 'That name is taken.' });
});

test('one move that closes many loops fills some at once and the rest in the background, and the server stays up', async () => {
  let clock = Date.now();
  const comb = createApp({ ...baseOpts, dbPath: join(dir, 'comb.db'), now: () => clock });
  const base = `http://localhost:${await comb.listen()}`;
  try {
    const { token, team } = await (
      await fetch(`${base}/api/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'combber', password: 'secret123' }),
      })
    ).json();
    const id = comb.store.playerByName('combber')!.id;
    // A comb of the team's pixels: 10 pockets, 5 × 3800 pixels each, open to the south, where the
    // player then walks past all of them in one move.
    const X0 = field.x + 3, Y0 = field.y, W = 6, D = 3801, K = 10;
    const cells: Cell[] = [];
    for (let k = 0; k <= K; k++) for (let y = Y0 - D; y <= Y0 - 1; y++) cells.push({ x: X0 + k * W, y });
    for (let x = X0; x <= X0 + K * W; x++) cells.push({ x, y: Y0 - D });
    comb.store.paintCells(cells, team, id);
    const s = await connected(connect(base, { auth: { token }, transports: ['websocket'], forceNew: true }));
    const pocket = (W - 1) * (D - 1);
    let filledLater = 0, bigDone = 0;
    const allDone = new Promise<void>((res) =>
      s.on('loopFilled', ({ filled }: { filled: number }) => {
        filledLater += filled;
        if (++bigDone === K - 1) res();
      }),
    );
    await setDrawing(s, true);
    assert.ok((await goTo(s, { x: X0 - 2, y: Y0 })).ok);
    clock += 10_000;
    const r = await goTo(s, { x: X0 + K * W + 2, y: Y0 });
    assert.ok(r.ok && r.drawn, JSON.stringify(r));
    assert.equal(r.drawn.loops, K);
    assert.equal(r.drawn.filled, pocket, 'one pocket at once (no more than 20,000 pixels)');
    assert.equal(r.drawn.bigLoops, K - 1);
    assert.equal(r.drawn.filling, (K - 1) * pocket);
    assert.equal((await fetch(`${base}/api/config`)).status, 200, 'still up');
    await allDone;
    assert.equal(filledLater, (K - 1) * pocket);
    const combPixels = new Set(cells.map((c) => `${c.x}:${c.y}`)).size;
    assert.equal(comb.store.statsById(id).owned, combPixels + K * pocket + (K * W + 5), 'the comb, every pocket, and the trail');
  } finally {
    await comb.close();
  }
});

test('big loops still filling in when the server stops are finished first', async () => {
  const dev = createApp({ ...baseOpts, dbPath: join(dir, 'stopfill.db'), devLocationAllowed: true });
  const base = `http://localhost:${await dev.listen()}`;
  const { token } = await (
    await fetch(`${base}/api/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'stopper', password: 'secret123' }),
    })
  ).json();
  const s = await connected(connect(base, { auth: { token }, transports: ['websocket'], forceNew: true }));
  const sim = (c: Cell) => s.emitWithAck('location', { ...spot(c), accuracy: 0, simulated: true }) as Promise<LocationStatus>;
  // Round a square 600 pixels across, 50 a move: the last move closes it, and the server stops at once.
  const side = 600;
  try {
    await setDrawing(s, true);
    const corners: [number, number][] = [];
    for (let i = 0; i < side; i += 50) corners.push([i, 0]);
    for (let i = 0; i < side; i += 50) corners.push([side, i]);
    for (let i = side; i > 0; i -= 50) corners.push([i, side]);
    for (let i = side; i > 0; i -= 50) corners.push([0, i]);
    for (const [dx, dy] of corners) assert.ok((await sim(at(dx, dy))).ok);
    const last = await sim(at(0, 0));
    assert.ok(last.ok && last.drawn?.filling, JSON.stringify(last));
  } finally {
    s.close();
    await dev.close();
  }
  const store = new Store(join(dir, 'stopfill.db'), LEVEL);
  try {
    assert.equal(store.statsById(store.playerByName('stopper')!.id).owned, (side + 1) * (side + 1));
  } finally {
    store.close();
  }
});

test('deleting your account erases it everywhere and takes its pixels off the map', async () => {
  const token = (await register('leaver', 'leaverpass')).body.token as string;
  const id = app.store.playerByName('leaver')!.id;
  const carolId = app.store.playerByName('carol')!.id;
  app.store.setTeam(id, 'red');
  app.store.addLogin('google', 'g-leaver', id);
  app.store.setEmail(id, 'leaver@example.com');
  app.store.createEmailLink(id, 'reset', 'leaver@example.com', 60_000);
  // A trip of 5 pixels, and a watcher of that part of the map.
  const s = await joinGame(token);
  const from = at(0, 2600);
  await startAt(s, from);
  await walk(s, row({ x: from.x + 1, y: from.y }, 5));
  assert.equal(drawnIn(from.x, from.y, from.x + 5, from.y).length, 5);
  // Carol takes one of them; that one stays hers.
  app.store.paint(from.x + 2, from.y, 'blue', carolId);
  const watcher = await connected(connect(url, { transports: ['websocket'], forceNew: true }));
  watcher.emit('subscribe', { keys: [`${from.x >> 8}:${from.y >> 8}`] });
  await new Promise((r) => setTimeout(r, 100));
  const cleared = new Promise<ChunkRuns>((res) => watcher.on('runs', (u: ChunkRuns) => u.cleared && res(u)));
  const gone = new Promise<string>((res) => s.on('disconnect', res));
  const del = (body: object, t = token) => post('/api/account/delete', body, t);

  assert.equal((await del({ password: 'nope' })).status, 403, 'the password is needed');
  assert.equal((await del({ password: 'leaverpass' }, 'made-up')).status, 401);
  assert.deepEqual((await del({ password: 'leaverpass' })).body, { ok: true });
  assert.equal(await gone, 'io server disconnect', 'its devices are signed out');
  // Its pixels came off the map, for watchers too; Carol's stayed.
  assert.deepEqual(drawnIn(from.x, from.y, from.x + 5, from.y).map((p) => [p.x - from.x, p.team]), [[2, 'blue']]);
  const u = await cleared;
  const teams = new Uint8Array(256 * 256).fill(1);
  assert.ok(clearRuns(teams, u.cleared));
  const i0 = (from.y & 255) * 256 + (from.x & 255);
  assert.deepEqual([...teams.slice(i0, i0 + 6)], [1, 0, 1, 0, 0, 0], 'the 4 still its own');
  // Nothing of it is left: not the account, its sign-ins, email, history or counts.
  assert.equal(app.store.playerByName('leaver'), undefined);
  assert.equal(app.store.playerByLogin('google', 'g-leaver'), undefined);
  assert.equal(app.store.playerByEmail('leaver@example.com'), undefined);
  assert.equal((await fetch(`${url}/api/me`, { headers: { authorization: `Bearer ${token}` } })).status, 401);
  assert.equal((await post('/api/login', { username: 'leaver', password: 'leaverpass' })).status, 401);
  assert.equal((await fetch(`${url}/api/players/leaver`)).status, 404);
  const db = (app.store as unknown as { db: DatabaseSync }).db;
  for (const table of ['sessions', 'held', 'strokes', 'ownership', 'progress', 'progress_marks', 'emails', 'logins', 'email_links', 'reports']) {
    assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE player_id = ?`).get(id) as { n: number }).n, 0, table);
  }
  assert.equal(app.store.edits(from.x, from.y, from.x + 5, from.y, 100).length, 1, 'only Carol\'s pixel is in the time-lapse');
  // Drawing over where it was works as usual, and the name is free again.
  assert.ok(app.store.paint(from.x + 3, from.y, 'blue', carolId));
  assert.equal((await register('leaver')).status, 200);
});

test('an account without a password is deleted by typing its username', async () => {
  const p = app.store.createPlayer('nopassword', null);
  const del = (username: string) => post('/api/account/delete', { username }, p.token);
  assert.deepEqual((await del('someone')).body, { error: 'Type your username, nopassword, to confirm.', field: 'username' });
  assert.equal((await del(' NoPassword ')).status, 200);
  assert.equal(app.store.playerByName('nopassword'), undefined);
});

test('a big loop still filling in when its player deletes the account stops, and leaves nothing behind', async () => {
  const dev = createApp({ ...baseOpts, dbPath: join(dir, 'leavefill.db'), devLocationAllowed: true });
  const base = `http://localhost:${await dev.listen()}`;
  try {
    const { token } = await (
      await fetch(`${base}/api/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'quitter', password: 'secret123' }),
      })
    ).json();
    const s = await connected(connect(base, { auth: { token }, transports: ['websocket'], forceNew: true }));
    const sim = (c: Cell) => s.emitWithAck('location', { ...spot(c), accuracy: 0, simulated: true }) as Promise<LocationStatus>;
    await setDrawing(s, true);
    const side = 600;
    const corners: [number, number][] = [];
    for (let i = 0; i < side; i += 50) corners.push([i, 0]);
    for (let i = 0; i < side; i += 50) corners.push([side, i]);
    for (let i = side; i > 0; i -= 50) corners.push([i, side]);
    for (let i = side; i > 0; i -= 50) corners.push([0, i]);
    for (const [dx, dy] of corners) assert.ok((await sim(at(dx, dy))).ok);
    const last = await sim(at(0, 0));
    assert.ok(last.ok && last.drawn?.filling, JSON.stringify(last));
    const r = await fetch(`${base}/api/account/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ password: 'secret123' }),
    });
    assert.equal(r.status, 200);
    await new Promise((res) => setTimeout(res, 300));
    assert.equal(dev.store.chunk(field.x, field.y, field.x + side, field.y + side).length, 0);
  } finally {
    await dev.close();
  }
});

// The real first-version layout, foreign keys included (they once made an upgrade fail).
test('a first-version database starts the new game afresh, keeping accounts and sign-ins, and a copy', () => {
  const folder = join(dir, 'v0');
  mkdirSync(folder);
  const path = join(folder, 'paperirl.db');
  const old = new DatabaseSync(path);
  old.exec(`
    CREATE TABLE players (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      token TEXT NOT NULL UNIQUE, pixels_placed INTEGER NOT NULL DEFAULT 0, pixels_owned INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
    CREATE INDEX players_owned ON players (pixels_owned DESC);
    CREATE TABLE pixels (x INTEGER NOT NULL, y INTEGER NOT NULL, color INTEGER NOT NULL, owner_id INTEGER NOT NULL REFERENCES players(id),
      updated_at INTEGER NOT NULL, PRIMARY KEY (x, y)) WITHOUT ROWID;
    CREATE INDEX pixels_owner ON pixels (owner_id);
    CREATE TABLE edits (id INTEGER PRIMARY KEY AUTOINCREMENT, x INTEGER NOT NULL, y INTEGER NOT NULL, color INTEGER NOT NULL,
      player_id INTEGER NOT NULL REFERENCES players(id), created_at INTEGER NOT NULL);
    INSERT INTO players (username, token, pixels_owned, created_at) VALUES ('olduser', 'oldtoken', 2, 1);
    INSERT INTO pixels VALUES (5, 5, 255, 1, 1), (6, 5, 255, 1, 2);
    INSERT INTO edits (x, y, color, player_id, created_at) VALUES (5, 5, 255, 1, 1), (6, 5, 255, 1, 2);
  `);
  old.close();
  const store = new Store(path);
  const p = store.playerByToken('oldtoken');
  assert.equal(p?.username, 'olduser', 'existing devices stay signed in');
  assert.ok(TEAMS.includes(p!.team));
  assert.equal(store.hasPassword(p!.id), false);
  assert.deepEqual(store.statsById(p!.id), { username: 'olduser', team: p!.team, owned: 0, rank: 1, level: 1 });
  assert.equal(store.chunk(0, 0, 10, 10).length, 0, 'the old pixels are gone');
  assert.equal(store.edits(0, 0, 10, 10, 100).length, 0);
  store.close();
  const saved = join(folder, 'backups', 'paperirl-before-four-teams.db');
  assert.ok(existsSync(saved), 'a copy of the old game is kept');
  const copy = new DatabaseSync(saved);
  assert.equal((copy.prepare('SELECT COUNT(*) AS n FROM pixels').get() as { n: number }).n, 2);
  copy.close();
  new Store(path).close(); // opening again is a no-op
});

test('a two-team database starts afresh with four teams: accounts, passwords, sign-ins and lookups are kept', () => {
  const folder = join(dir, 'v3');
  mkdirSync(folder);
  const path = join(folder, 'game.db');
  const sha = (t: string) => createHash('sha256').update(t).digest('hex');
  const old = new DatabaseSync(path);
  // The tables of the two-canvas game (schema 3), with some of everything in them.
  old.exec(`
    CREATE TABLE players (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT,
      team TEXT NOT NULL CHECK (team IN ('red', 'blue')), created_at INTEGER NOT NULL, hide_name INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE sessions (token TEXT PRIMARY KEY, player_id INTEGER NOT NULL REFERENCES players(id), created_at INTEGER NOT NULL);
    CREATE TABLE pixels (canvas TEXT NOT NULL, x INTEGER NOT NULL, y INTEGER NOT NULL, color INTEGER NOT NULL,
      owner_id INTEGER NOT NULL REFERENCES players(id), updated_at INTEGER NOT NULL, city INTEGER, country INTEGER,
      PRIMARY KEY (canvas, x, y)) WITHOUT ROWID;
    CREATE INDEX pixels_owner ON pixels (canvas, owner_id);
    CREATE TABLE edits (id INTEGER PRIMARY KEY AUTOINCREMENT, canvas TEXT NOT NULL, x INTEGER NOT NULL, y INTEGER NOT NULL,
      color INTEGER NOT NULL, player_id INTEGER NOT NULL REFERENCES players(id), created_at INTEGER NOT NULL);
    CREATE TABLE ownership (player_id INTEGER NOT NULL REFERENCES players(id), canvas TEXT NOT NULL, owned INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (player_id, canvas)) WITHOUT ROWID;
    CREATE TABLE charges (player_id INTEGER NOT NULL REFERENCES players(id), canvas TEXT NOT NULL, count INTEGER NOT NULL,
      at INTEGER NOT NULL, PRIMARY KEY (player_id, canvas)) WITHOUT ROWID;
    CREATE TABLE neighbourhoods (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, area REAL NOT NULL,
      west REAL NOT NULL, south REAL NOT NULL, east REAL NOT NULL, north REAL NOT NULL, rings TEXT NOT NULL, fetched_at INTEGER NOT NULL);
    CREATE TABLE hood_coverage (tile TEXT PRIMARY KEY, fetched_at INTEGER NOT NULL);
    CREATE TABLE areas (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL CHECK (kind IN ('city', 'country')),
      key TEXT NOT NULL UNIQUE, name TEXT NOT NULL);
    CREATE TABLE place_tiles (tile TEXT PRIMARY KEY, city INTEGER NOT NULL, country INTEGER NOT NULL, fetched_at INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE progress (player_id INTEGER NOT NULL REFERENCES players(id), stat TEXT NOT NULL, value INTEGER NOT NULL,
      PRIMARY KEY (player_id, stat)) WITHOUT ROWID;
    CREATE TABLE progress_marks (player_id INTEGER NOT NULL REFERENCES players(id), kind TEXT NOT NULL, mark INTEGER NOT NULL,
      PRIMARY KEY (player_id, kind, mark)) WITHOUT ROWID;
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE area_shapes (id INTEGER PRIMARY KEY, osm TEXT, west REAL, south REAL, east REAL, north REAL, geometry TEXT,
      fetched_at INTEGER NOT NULL);

    INSERT INTO players (username, password_hash, team, created_at, hide_name) VALUES ('ann', 'scrypt$a$b', 'red', 1, 1);
    INSERT INTO sessions VALUES ('${sha('tok-ann')}', 1, 1);
    INSERT INTO pixels VALUES ('free', 1, 1, 255, 1, 1, 1, 2), ('battle', 1, 1, 15016245, 1, 1, 1, 2);
    INSERT INTO edits (canvas, x, y, color, player_id, created_at) VALUES ('free', 1, 1, 255, 1, 1), ('battle', 1, 1, 15016245, 1, 1);
    INSERT INTO ownership VALUES (1, 'free', 1), (1, 'battle', 1);
    INSERT INTO charges VALUES (1, 'free', 3, 1);
    INSERT INTO progress VALUES (1, 'painted', 5000), (1, 'colors', 12);
    INSERT INTO progress_marks VALUES (1, 'days', 20000);
    INSERT INTO meta VALUES ('progress', 'done');
    INSERT INTO neighbourhoods VALUES ('r1', 'Gros-Caillou', 'neighbourhood', 1, 2.29, 48.85, 2.30, 48.86, '[]', 1);
    INSERT INTO hood_coverage VALUES ('t1', 1);
    INSERT INTO areas (kind, key, name) VALUES ('city', 'city:fr::paris', 'Paris'), ('country', 'country:fr', 'France');
    INSERT INTO place_tiles VALUES ('15:1:2', 1, 2, 1);
    PRAGMA user_version = 3;
  `);
  // Enough players that every team turns up.
  const add = old.prepare("INSERT INTO players (username, team, created_at) VALUES (?, 'blue', 1)");
  for (let i = 0; i < 40; i++) add.run(`player${i}`);
  old.close();

  const store = new Store(path);
  const ann = store.playerByToken('tok-ann');
  assert.equal(ann?.username, 'ann', 'signed-in devices stay signed in');
  assert.equal(store.passwordHash(ann!.id), 'scrypt$a$b', 'and passwords still work');
  const sizes = teamSizes(store);
  assert.equal(sizes.reduce((a, b) => a + b, 0), 41);
  assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1, `players are dealt out evenly to the four teams: ${sizes}`);
  // Everything drawn and earned is gone.
  assert.deepEqual(store.statsById(ann!.id), { username: 'ann', team: ann!.team, owned: 0, rank: 1, level: 1 });
  assert.equal(store.chunk(0, 0, 10, 10).length, 0);
  assert.equal(store.edits(0, 0, 10, 10, 100).length, 0);
  assert.ok(Object.values(store.progress(ann!.id)).every((n) => n === 0));
  // Lookups of neighbourhoods, cities and countries are kept.
  assert.equal(store.hoodById('r1')?.name, 'Gros-Caillou');
  assert.equal(store.areaByKey('city:fr::paris')?.name, 'Paris');
  assert.equal(store.placeTile('15:1:2')?.country, 2);
  // The new game works: four teams, team-colored pixels.
  store.setTeam(ann!.id, 'yellow');
  assert.equal(store.teamOf(ann!.id), 'yellow');
  assert.ok(store.paint(1, 1, 'yellow', ann!.id));
  assert.equal(store.statsById(ann!.id).owned, 1);
  store.close();
  assert.ok(existsSync(join(folder, 'backups', 'game-before-four-teams.db')));
  const check = new DatabaseSync(path);
  assert.equal((check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 5);
  const tables = (check.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
  assert.ok(!tables.includes('charges') && !tables.includes('meta'), 'drops and old jobs are gone');
  check.close();
  const again = new Store(path); // opening again is a no-op
  assert.equal(again.teamOf(ann!.id), 'yellow');
  again.close();
});

test('overview tiles: only tiles containing an edit are re-rendered, and the cache is bounded', () => {
  const store = new Store(':memory:');
  const { id } = store.createPlayer('tiler', 'scrypt$x$y');
  const tiles = new TileRenderer(store, LEVEL, 50);
  const z = LEVEL - 8; // one tile pixel per cell
  const tx = Math.floor(home.x / 256), ty = Math.floor(home.y / 256);
  const before = tiles.render(z, tx, ty)!;
  const neighbour = tiles.render(z, tx + 1, ty)!;
  assert.equal(tiles.render(z, tx, ty), before, 'served from cache');

  store.paint(home.x, home.y, 'green', id);
  tiles.invalidate(home.x, home.y);
  const after = tiles.render(z, tx, ty)!;
  assert.notEqual(after, before, 'the edited tile is re-rendered');
  assert.notDeepEqual(after, before);
  assert.equal(tiles.render(z, tx + 1, ty), neighbour, 'its neighbour is untouched');
  assert.notEqual(tiles.render(0, 0, 0), null);

  assert.equal(tiles.render(1.5, 0, 0), null);
  assert.equal(tiles.render(Number.NaN, 0, 0), null);
  for (let i = 0; i < 80; i++) tiles.render(z, tx + i, ty);
  assert.ok(tiles.cachedTiles <= 50);
  store.close();
});

test('on Windows the database moves out of the project folder (OneDrive) once, keeping the old copy', () => {
  assert.equal(defaultDbPath({ DB_PATH: 'x.db' }, 'win32'), 'x.db');
  assert.equal(defaultDbPath({ LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, 'win32').endsWith(join('paper.irl', 'paperirl.db')), true);
  assert.equal(defaultDbPath({}, 'linux'), join('data', 'paperirl.db'));
  assert.equal(defaultDbPath({ RAILWAY_VOLUME_MOUNT_PATH: '/data' }, 'linux'), join('/data', 'paperirl.db'));
  assert.equal(defaultDbPath({ RAILWAY_VOLUME_MOUNT_PATH: '/data', DB_PATH: '/x/y.db' }, 'linux'), '/x/y.db');

  const from = join(dir, 'legacy', 'colorland.db');
  const to = join(dir, 'appdata', 'paper.irl', 'paperirl.db');
  const store = new Store(from);
  const { id, token } = store.createPlayer('mover', 'scrypt$x$y');
  store.paint(1, 2, 'blue', id);
  // Still open (data partly in the write-ahead log) while it is copied.
  assert.equal(copyDatabaseOnce(from, to), true);
  store.close();
  assert.equal(copyDatabaseOnce(from, to), false, 'only once');
  assert.ok(existsSync(from), 'old copy kept');
  const moved = new Store(to);
  assert.equal(moved.playerByToken(token)?.username, 'mover', 'devices stay signed in');
  assert.equal(moved.pixel(1, 2)?.team, 'blue');
  moved.close();
  assert.equal(copyDatabaseOnce(join(dir, 'missing.db'), join(dir, 'other.db')), false);
});

test("the database kept under the game's old name moves to the new one once, with its copies", () => {
  assert.equal(oldDefaultDbPath({ DB_PATH: 'x.db' }, 'linux'), null, 'a database set by hand stays where it is');
  assert.equal(oldDefaultDbPath({}, 'linux'), join('data', 'colorland.db'));
  assert.equal(oldDefaultDbPath({ RAILWAY_VOLUME_MOUNT_PATH: '/data' }, 'linux'), join('/data', 'colorland.db'));
  assert.equal(oldDefaultDbPath({ LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, 'win32')?.endsWith(join('Colorland', 'colorland.db')), true);

  // On the server's volume: the same folder.
  const folder = join(dir, 'volume');
  const from = join(folder, 'colorland.db');
  const to = join(folder, 'paperirl.db');
  const store = new Store(from);
  const { id, token } = store.createPlayer('renamed', 'scrypt$x$y');
  store.paint(3, 4, 'green', id);
  assert.ok(backupDatabase(from, 3, new Date(Date.UTC(2026, 11, 17, 12))));
  writeFileSync(join(folder, 'backups', 'colorland-before-blocks.db'), '');
  writeFileSync(join(folder, 'backups', 'notes.txt'), '');
  // Still open (a server that hasn't stopped yet): it stays where it is, and goes on working.
  assert.deepEqual(moveRenamedDatabase(from, to), { path: from, moved: false });
  assert.equal(existsSync(to), false);
  store.paint(3, 5, 'green', id);
  store.close();
  assert.deepEqual(moveRenamedDatabase(from, to), { path: to, moved: true });
  assert.deepEqual(readdirSync(folder).sort(), ['backups', 'paperirl.db']);
  assert.deepEqual(readdirSync(join(folder, 'backups')).sort(), ['notes.txt', 'paperirl-2026-12-17.db', 'paperirl-before-blocks.db']);
  const moved = new Store(to);
  assert.equal(moved.playerByToken(token)?.username, 'renamed', 'devices stay signed in');
  assert.equal(moved.pixel(3, 5)?.team, 'green', 'nothing is lost');
  moved.close();
  assert.deepEqual(moveRenamedDatabase(from, to), { path: to, moved: false }, 'only once');

  // On Windows: from a folder of the old name to one of the new name, and the old folder goes.
  const local = join(dir, 'local');
  const winFrom = join(local, 'Colorland', 'colorland.db');
  const winTo = join(local, 'paper.irl', 'paperirl.db');
  const win = new Store(winFrom);
  const player = win.createPlayer('windows', 'scrypt$x$y');
  backupDatabase(winFrom, 3, new Date(Date.UTC(2026, 11, 17, 12)));
  win.close();
  assert.deepEqual(moveRenamedDatabase(winFrom, winTo), { path: winTo, moved: true });
  assert.deepEqual(readdirSync(local), ['paper.irl']);
  assert.deepEqual(readdirSync(join(local, 'paper.irl', 'backups')), ['paperirl-2026-12-17.db']);
  const winMoved = new Store(winTo);
  assert.equal(winMoved.playerByToken(player.token)?.username, 'windows');
  winMoved.close();

  // If it can't be moved, the game goes on using it where it is.
  const stuck = join(dir, 'stuck', 'colorland.db');
  new Store(stuck).close();
  writeFileSync(join(dir, 'not-a-folder'), '');
  assert.deepEqual(moveRenamedDatabase(stuck, join(dir, 'not-a-folder', 'paperirl.db')), { path: stuck, moved: false });
  assert.ok(existsSync(stuck));
});

test('a copy of the database is kept each day, and only the newest few', () => {
  const path = join(dir, 'backed', 'paperirl.db');
  const store = new Store(path);
  const { id } = store.createPlayer('keeper', 'scrypt$x$y');
  store.paint(5, 6, 'yellow', id);
  const day = (d: number) => new Date(Date.UTC(2026, 11, d, 12));
  try {
    const first = backupDatabase(path, 2, day(1));
    assert.ok(first && existsSync(first), 'made while the game is running');
    assert.equal(backupDatabase(path, 2, day(1)), null, 'one per day');
    // Copies saved before upgrades are kept for 30 days.
    const oneOff = (name: string, d: number) => {
      const f = join(dir, 'backed', 'backups', `paperirl-before-${name}.db`);
      writeFileSync(f, '');
      utimesSync(f, day(d), day(d));
    };
    oneOff('old', -28);
    oneOff('recent', 1);
    backupDatabase(path, 2, day(2));
    backupDatabase(path, 2, day(3));
    assert.deepEqual(readdirSync(join(dir, 'backed', 'backups')).sort(), [
      'paperirl-2026-12-02.db',
      'paperirl-2026-12-03.db',
      'paperirl-before-recent.db',
    ]);
    assert.equal(backupDatabase(path, 0, day(4)), null, 'off');
  } finally {
    store.close();
  }
  const copy = new Store(join(dir, 'backed', 'backups', 'paperirl-2026-12-03.db'));
  assert.equal(copy.pixel(5, 6)?.team, 'yellow');
  copy.close();
});

test('OpenStreetMap relations are stitched into rings and tested correctly', () => {
  const rings = assembleRings([
    [[0, 0], [1, 0], [1, 1]],
    [[0, 1], [0, 0]],
    [[0, 1], [1, 1]], // reversed segment
  ]);
  assert.equal(rings.length, 1);
  assert.ok(pointInRings(0.5, 0.5, rings));
  assert.ok(!pointInRings(1.5, 0.5, rings));
  const hoods = parseOverpass({
    elements: [
      {
        type: 'relation', id: 7, tags: { name: 'Squirrel Hill North', admin_level: '10', boundary: 'administrative' },
        members: [
          { type: 'way', role: 'outer', geometry: [{ lat: 40.44, lon: -79.93 }, { lat: 40.44, lon: -79.92 }, { lat: 40.45, lon: -79.92 }] },
          { type: 'way', role: 'outer', geometry: [{ lat: 40.45, lon: -79.92 }, { lat: 40.45, lon: -79.93 }, { lat: 40.44, lon: -79.93 }] },
        ],
      },
      { type: 'way', id: 9, tags: { place: 'neighbourhood' }, geometry: [] }, // no name: skipped
    ],
  });
  assert.equal(hoods.length, 1);
  assert.equal(hoods[0].name, 'Squirrel Hill North');
  assert.ok(pointInRings(-79.925, 40.445, hoods[0].rings));
});

test('neighbourhood outlines for the map: holes stay holes, and only the smallest areas are shown', () => {
  const sq = (x: number, y: number, d: number): [number, number][] => [[x, y], [x + d, y], [x + d, y + d], [x, y + d], [x, y]];
  // A ring with a hole, and a separate island.
  const outline = hoodOutline([sq(0, 0, 0.1), sq(0.04, 0.04, 0.02), sq(0.5, 0.5, 0.05)]);
  assert.equal(outline.coordinates.length, 2, 'two polygons');
  const big = outline.coordinates.find((p) => p[0].some(([x]) => x === 0.1))!;
  assert.equal(big.length, 2, 'the hole belongs to the ring around it');

  const store = new Store(join(dir, 'outlines.db'));
  // A city made of four neighbourhoods; a town with no neighbourhoods; a district with one small one.
  const city = makeHood('r1', 'Big City', 'town', [sq(0, 0, 0.1)])!;
  const quarters = [[0, 0], [0.05, 0], [0, 0.05], [0.05, 0.05]].map(([x, y], i) =>
    makeHood(`r${10 + i}`, `Quarter ${i + 1}`, 'neighbourhood', [sq(x, y, 0.05)])!);
  const village = makeHood('r4', 'Small Town', 'town', [sq(0.2, 0, 0.05)])!;
  const district = makeHood('r5', 'Old District', 'neighbourhood', [sq(0.4, 0, 0.1)])!;
  const corner = makeHood('r6', 'Little Corner', 'neighbourhood', [sq(0.4, 0, 0.02)])!;
  store.saveHoods('t', [city, ...quarters, village, district, corner]);
  const shown = new Neighbourhoods(store, null).inView(-0.1, -0.1, 0.6, 0.2).map((h) => h.name);
  assert.deepEqual(
    shown.sort(),
    ['Little Corner', 'Old District', 'Quarter 1', 'Quarter 2', 'Quarter 3', 'Quarter 4', 'Small Town'],
    'the city is shown as its neighbourhoods; a district mostly without them stays',
  );
  store.close();
});

test('a city with neighbourhoods is never shown or used as one; a township with a hamlet still is', async () => {
  const sq = (x: number, y: number, d: number): [number, number][] => [[x, y], [x + d, y], [x + d, y + d], [x, y + d], [x, y]];
  const store = new Store(join(dir, 'cities.db'));
  // Pittsburgh: only three of its neighbourhoods known so far, covering a small part of it.
  const city = makeHood('r1', 'Pittsburgh', 'town', [sq(0, 0, 0.2)])!;
  const parts = [0.01, 0.05, 0.09].map((x, i) => makeHood(`r${10 + i}`, `Hood ${i + 1}`, 'neighbourhood', [sq(x, 0.01, 0.02)])!);
  // A rural township with one small hamlet mapped inside it.
  const township = makeHood('r2', 'Rural Township', 'town', [sq(1, 0, 0.2)])!;
  const hamlet = makeHood('r3', 'Hamlet', 'neighbourhood', [sq(1.01, 0.01, 0.01)])!;
  store.saveHoods('t', [city, ...parts, township, hamlet]);
  const hoods = new Neighbourhoods(store, null);
  assert.deepEqual(
    hoods.inView(-0.1, -0.1, 1.3, 0.3).map((h) => h.name).sort(),
    ['Hamlet', 'Hood 1', 'Hood 2', 'Hood 3', 'Rural Township'],
  );
  assert.equal((await hoods.at(0.02, 0.02))?.name, 'Hood 1');
  assert.equal((await hoods.at(0.035, 0.02))?.name, 'Hood 1', 'between neighbourhoods: the nearest one');
  assert.equal(await hoods.at(0.15, 0.15), null, 'far from any: not the city (the caller uses a radius)');
  assert.equal((await hoods.at(1.15, 0.15))?.name, 'Rural Township');
  assert.equal((await hoods.at(1.015, 0.015))?.name, 'Hamlet');
  store.close();
});

test('neighbourhoods are looked up a whole city at a time, nearest the middle of the map first', async () => {
  const store = new Store(join(dir, 'lookups.db'));
  const asked: { south: number; west: number; north: number; east: number }[] = [];
  const waiting: (() => void)[] = [];
  const square = (id: string, x: number, y: number) => makeHood(id, id, 'neighbourhood', [[[x, y], [x + 0.001, y], [x + 0.001, y + 0.001], [x, y + 0.001], [x, y]]])!;
  // Areas a whole lookup area wide (0.35°) are too big; quarters answer.
  const provider = async (b: { south: number; west: number; north: number; east: number }) => {
    asked.push(b);
    if (b.east - b.west > 0.3) throw new TooBigError('runtime error: Query timed out in "query" at line 3');
    await new Promise<void>((r) => waiting.push(r));
    return [square(`q${asked.length}`, (b.west + b.east) / 2, (b.south + b.north) / 2)];
  };
  const hoods = new Neighbourhoods(store, provider, 2000);
  const release = async () => {
    while (waiting.length) waiting.shift()!();
    await new Promise((r) => setTimeout(r, 10));
  };
  // A point: one lookup area, too big, so only the quarter holding the point.
  const P = { lng: 2.35, lat: 48.86 };
  const found = hoods.at(P.lng, P.lat);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(asked.length, 2);
  assert.ok(asked[0].east - asked[0].west > 0.3 && asked[1].east - asked[1].west < 0.2, 'the whole area, then a quarter');
  assert.ok(asked[1].west <= P.lng && P.lng <= asked[1].east && asked[1].south <= P.lat && P.lat <= asked[1].north);
  await release();
  await found;
  assert.equal(hoods.status(P.lng, P.lat), 'ready');
  await new Promise((r) => setTimeout(r, 10)); // the areas around it, looked up in the background (too big)
  assert.ok(asked.length > 2, 'the areas around a player are looked up too');
  await release();

  // A map view of several lookup areas: at most four at a time, the middle first.
  asked.length = 0;
  const view = { w: -80.6, s: 40.2, e: -79.4, n: 40.7 }; // ~4 × 2 lookup areas around Pittsburgh
  const inside = (q: (typeof asked)[number], lng: number, lat: number) => q.west <= lng && lng <= q.east && q.south <= lat && lat <= q.north;
  const first = hoods.prefetch(view.w, view.s, view.e, view.n);
  assert.deepEqual(first, { pending: true, failed: false });
  assert.equal(asked.length, 4, 'four lookups at once');
  assert.ok(inside(asked[0], -80, 40.45), 'the middle first');
  await new Promise((r) => setTimeout(r, 10)); // all three too big
  // Asked again (as the map does while loading): their quarters, still four at a time, middle first.
  asked.length = 0;
  assert.deepEqual(hoods.prefetch(view.w, view.s, view.e, view.n), { pending: true, failed: false });
  assert.equal(asked.length, 4);
  assert.ok(asked.every((q) => q.east - q.west < 0.2));
  assert.ok(inside(asked[0], -80, 40.45), 'the quarter in the middle first');
  await release();
  store.close();

  // Areas already looked up in the older, smaller pieces still count for leaderboards.
  const old = new Store(join(dir, 'older-lookups.db'));
  const c = lngLatToCell(-79.92, 40.44, 12);
  old.saveHoods(`v2:12:${c.x}:${c.y}`, [makeHood('r9', 'Squirrel Hill North', 'neighbourhood', [[[-79.93, 40.43], [-79.91, 40.43], [-79.91, 40.45], [-79.93, 40.45], [-79.93, 40.43]]])!]);
  // (Lookups never answer here: the leaderboard must not wait for one.)
  const legacy = new Neighbourhoods(old, () => new Promise<Hood[]>(() => {}), 2000);
  const t = Date.now();
  assert.equal((await legacy.at(-79.92, 40.44))?.name, 'Squirrel Hill North');
  assert.ok(Date.now() - t < 500, 'no wait for a new lookup');
  old.close();
});

test('neighbourhood lookups run on several Overpass servers at once, the quickest first, resting busy ones', async () => {
  const hits: string[] = [];
  let flaky = 0;
  const open: Record<string, number> = {};
  let mostAtOnce = 0;
  let mostOnOne = 0;
  const good = { elements: [{
    type: 'way', id: 1, tags: { place: 'neighbourhood', name: 'Shadyside' },
    geometry: [{ lat: 0, lon: 0 }, { lat: 0, lon: 0.01 }, { lat: 0.01, lon: 0.01 }, { lat: 0, lon: 0 }],
  }] };
  const xmlError = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="en" lang="en"><head><title>OSM3S Response</title></head>
<body><p><strong style="color:#FF0000">Error</strong>: runtime error: open64: 0 Success /osm3s_osm_base Dispatcher_Client::request_read_and_idx::rate_limited. Please check /api/status for the quota of your IP address. </p></body></html>`;
  const answers: Record<string, () => [number, string, number?]> = {
    busy: () => [429, '{}'],
    capacity: () => [502, '# 502 Gateway Timeout\n\nThis Overpass API server is currently at capacity. All query workers are busy\nand the request queue is full.'],
    xml: () => [200, xmlError],
    partial: () => [200, JSON.stringify({ remark: 'runtime error: Query timed out in "query" at line 3', elements: [] })],
    good: () => [200, JSON.stringify(good), 30],
    slow: () => [200, JSON.stringify(good), 150],
    // Busy twice, then fine.
    flaky: () => (++flaky <= 2 ? [502, 'at capacity'] : [200, JSON.stringify(good)]),
    broken: () => [400, '<p><strong>Error</strong>: line 2: parse error: unknown query</p>'],
  };
  const server = createServer((req, res) => {
    const name = req.url!.slice(1);
    hits.push(name);
    open[name] = (open[name] ?? 0) + 1;
    mostOnOne = Math.max(mostOnOne, open[name]);
    mostAtOnce = Math.max(mostAtOnce, Object.values(open).reduce((a, b) => a + b, 0));
    const [status, body, delay = 0] = answers[name]();
    setTimeout(() => {
      open[name]--;
      res.writeHead(status, { 'content-type': body.startsWith('<') ? 'text/html' : 'application/json' }).end(body);
    }, delay);
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://localhost:${(server.address() as { port: number }).port}`;
  const bbox = { south: 0, west: 0, north: 1, east: 1 };
  const count = (name: string) => hits.filter((h) => h === name).length;
  try {
    // Three lookups at once over two servers: both servers work at the same time, one lookup each.
    const lookup = overpassProvider([`${base}/slow`, `${base}/good`], [10]);
    const found = await Promise.all([lookup(bbox), lookup(bbox), lookup(bbox)]);
    assert.ok(found.every((f) => f[0].name === 'Shadyside'));
    assert.equal(mostAtOnce, 2, 'both servers at once');
    assert.equal(mostOnOne, 1, 'one lookup per server at a time');
    // It has learnt which one answers faster.
    hits.length = 0;
    await lookup(bbox);
    assert.deepEqual(hits, ['good'], 'the quicker server first');

    // A busy server rests while another one answers.
    hits.length = 0;
    assert.equal((await overpassProvider([`${base}/capacity`, `${base}/good`], [10])(bbox))[0].name, 'Shadyside');
    assert.deepEqual(hits, ['capacity', 'good']);

    // Every server busy: each is asked again after resting, until one answers.
    hits.length = 0;
    const hoods = await overpassProvider([`${base}/capacity`, `${base}/flaky`], [10, 10, 10])(bbox);
    assert.equal(hoods[0].name, 'Shadyside');
    assert.equal(count('flaky'), 3, 'busy twice, then it answered');

    // Still busy after every retry: give up, saying what each server said.
    hits.length = 0;
    await assert.rejects(
      overpassProvider([`${base}/capacity`, `${base}/xml`], [10, 10])(bbox),
      (e: Error) => /HTTP 502: .*at capacity/.test(e.message) && /rate_limited/.test(e.message) && !/<|DOCTYPE/.test(e.message),
    );
    assert.deepEqual([count('capacity'), count('xml')], [3, 3], 'each server three times');
    // A real error (not busy) is not retried.
    hits.length = 0;
    await assert.rejects(overpassProvider([`${base}/broken`], [10, 10])(bbox), /HTTP 400: line 2: parse error/);
    assert.equal(hits.length, 1);
    // Too big for one query: said at once, so the caller can ask for quarters.
    hits.length = 0;
    await assert.rejects(overpassProvider([`${base}/partial`, `${base}/good`], [10])(bbox), (e: Error) => e instanceof TooBigError);
    assert.deepEqual(hits, ['partial']);
  } finally {
    server.close();
  }
});
