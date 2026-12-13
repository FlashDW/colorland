import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { io as connect, type Socket } from 'socket.io-client';
import { clientIp, createApp, isDirectLocal, type AppOptions } from '../server/app.js';
import { Store } from '../server/db.js';
import { backupDatabase, copyDatabaseOnce, defaultDbPath } from '../server/storage.js';
import { TileRenderer } from '../server/tiles.js';
import { assembleRings, hoodOutline, makeHood, Neighbourhoods, overpassProvider, parseOverpass, pointInRings, TooBigError, type Hood } from '../server/neighbourhoods.js';
import { createServer, get } from 'node:http';
import { lngLatToCell, gridToLngLat, isWithinReach } from '../shared/grid.js';
import { MAX_REACH, squareSize } from '../shared/levels.js';
import { ERASED, TEAM_COLORS, type Leaderboard, type LocationStatus, type PaintManyResult, type PaintResult, type PixelDTO, type PlayerStats } from '../shared/protocol.js';

const LEVEL = 21;
const dir = mkdtempSync(join(tmpdir(), 'colorland-'));
const LAT = 48.8584, LNG = 2.2945; // Paris
const home = lngLatToCell(LNG, LAT, LEVEL);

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
  locationTtlMs: 120_000,
  maxSpeedMps: 120,
  devLocationAllowed: false,
  localTools: false,
  nearbyRadius: 1024,
  hoodProvider: fakeProvider,
  boardCacheMs: 0,
  // Plenty of paint for the other tests; the charges test sets its own.
  paintCharges: 100_000,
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
async function joinGame(token: string, extraHeaders?: Record<string, string>) {
  const s = connect(url, { auth: { token }, transports: ['websocket'], forceNew: true, extraHeaders });
  sockets.push(s);
  await new Promise<void>((res, rej) => {
    s.on('connect', () => res());
    s.on('connect_error', rej);
  });
  return s;
}
const locate = (s: Socket, lat: number, lng: number, extra: object = { accuracy: 10 }) =>
  s.emitWithAck('location', { lat, lng, ...extra }) as Promise<LocationStatus>;
const paint = (s: Socket, x: number, y: number, color: string, canvas = 'free') =>
  s.emitWithAck('paint', { canvas, x, y, color }) as Promise<PaintResult>;
const stats = async (name: string) => (await fetch(`${url}/api/players/${name}`)).json();
const board = async (q: string): Promise<Leaderboard> => (await fetch(`${url}/api/leaderboard?${q}`)).json();
const chunk = async (canvas: string) =>
  (await (await fetch(`${url}/api/chunks/${canvas}/${Math.floor(home.x / 256)}/${Math.floor(home.y / 256)}`)).json()).pixels as PixelDTO[];

let alice = '', bob = '', aliceTeam = '', bobTeam = '';

before(async () => {
  await start();
  const a = await register('alice');
  const b = await register('bob');
  alice = a.body.token; aliceTeam = a.body.team;
  bob = b.body.token; bobTeam = b.body.team;
  // Alice and Bob have reached level 2 (a 7×7 square), which most of these tests were written for:
  // 100 pixels painted (75 XP) and 10 in Competition (25 XP).
  for (const name of ['alice', 'bob']) app.store.recordProgress(app.store.playerByName(name)!.id, { painted: 100, battle: 10 }, []);
});
after(async () => {
  sockets.forEach((s) => s.close());
  await app.close();
});

test('grid is stable and round-trips', () => {
  const c = lngLatToCell(LNG, LAT, LEVEL);
  const [lng, lat] = gridToLngLat(c.x + 0.5, c.y + 0.5, LEVEL);
  assert.deepEqual(lngLatToCell(lng, lat, LEVEL), c);
  assert.ok(isWithinReach(c, { x: c.x + 3, y: c.y - 3 }, 3));
  assert.ok(!isWithinReach(c, { x: c.x + 4, y: c.y }, 3));
});

test('registration: validated, unique, and every player gets a team', async () => {
  assert.equal((await register('alice')).status, 409);
  assert.equal((await register('ALICE')).status, 409);
  assert.equal((await register('x')).status, 400);
  assert.equal((await register('carol', '123')).status, 400, 'short password');
  assert.ok(['red', 'blue'].includes(aliceTeam));
  assert.ok(['red', 'blue'].includes(bobTeam));
  const teams = new Set<string>();
  for (let i = 0; i < 20; i++) teams.add((await register(`p${i}xx`)).body.team);
  assert.deepEqual([...teams].sort(), ['blue', 'red'], 'teams are assigned randomly');
});

test('log in on another device with username and password', async () => {
  assert.equal((await post('/api/login', { username: 'alice', password: 'wrong-pass' })).status, 401);
  assert.equal((await post('/api/login', { username: 'nobody', password: 'secret123' })).status, 401);
  const r = await post('/api/login', { username: 'Alice', password: 'secret123' });
  assert.equal(r.status, 200);
  assert.notEqual(r.body.token, alice, 'each device gets its own session');
  assert.equal(r.body.team, aliceTeam);
  const me = await (await fetch(`${url}/api/me`, { headers: { authorization: `Bearer ${r.body.token}` } })).json();
  assert.equal(me.username, 'alice');
  assert.equal(me.hasPassword, true);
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

test('painting requires a known, precise location', async () => {
  const s = await joinGame(alice);
  assert.equal((await paint(s, home.x, home.y, '#ff0000')).ok, false);
  assert.equal((await locate(s, LAT, LNG, { accuracy: 900 })).ok, false);
});

test('at level 2, only the 7×7 block around the player is editable', async () => {
  const s = await joinGame(alice);
  const loc = await locate(s, LAT, LNG);
  assert.ok(loc.ok);
  for (let dx = -4; dx <= 4; dx++) {
    for (let dy = -4; dy <= 4; dy++) {
      const r = await paint(s, home.x + dx, home.y + dy, '#e53935');
      assert.equal(r.ok, Math.abs(dx) <= 3 && Math.abs(dy) <= 3, `dx=${dx} dy=${dy}`);
    }
  }
  assert.equal((await stats('alice')).free.owned, 49);
});

test('repainting your own pixel the same colour changes nothing', async () => {
  const a = await joinGame(alice);
  await locate(a, LAT, LNG);
  const before = await stats('alice');
  for (let i = 0; i < 3; i++) {
    const r = await paint(a, home.x, home.y, '#e53935');
    assert.ok(r.ok && !r.changed);
  }
  assert.deepEqual(await stats('alice'), before);
});

test('free canvas: overwrite immediately, latest edit wins, ownership moves', async () => {
  const a = await joinGame(alice);
  const b = await joinGame(bob);
  await locate(a, LAT, LNG);
  await locate(b, LAT, LNG);
  const colors = ['#000000', '#00ff00', '#123456', '#ffffff', '#ff00ff'];
  for (let i = 0; i < colors.length; i++) assert.ok((await paint(i % 2 ? b : a, home.x, home.y, colors[i])).ok);
  const px = (await chunk('free')).find((p) => p.x === home.x && p.y === home.y)!;
  assert.equal(px.color, 0xff00ff);
  assert.equal(px.owner, 'alice');
  for (const dx of [-1, 0, 1]) assert.ok((await paint(b, home.x + dx, home.y + 1, '#2196f3')).ok);
  const sa = await stats('alice');
  const sb = await stats('bob');
  assert.equal(sa.free.owned, 46);
  assert.equal(sb.free.owned, 3);
  const w = await board('canvas=free');
  assert.deepEqual(w.entries.map((e) => [e.username, e.value]), [['alice', 46], ['bob', 3]]);
  assert.equal(sa.free.rank, 1);
  assert.equal(sb.free.rank, 2);
});

test('competition canvas is separate and always paints in your team colour', async () => {
  const a = await joinGame(alice);
  const b = await joinGame(bob);
  await locate(a, LAT, LNG);
  await locate(b, LAT, LNG);
  assert.equal((await chunk('battle')).length, 0, 'free-draw pixels do not leak onto the competition canvas');
  const r = await paint(a, home.x, home.y, '#00ff00', 'battle');
  assert.ok(r.ok && r.changed);
  const teamColor = { red: 0xe53935, blue: 0x1e6fe5 } as const;
  assert.equal(r.pixel.color, teamColor[aliceTeam as 'red' | 'blue'], 'requested colour is ignored');
  const rb = await paint(b, home.x, home.y, '#000000', 'battle');
  assert.ok(rb.ok);
  assert.equal(rb.changed, aliceTeam !== bobTeam, 'painting a pixel already your team colour does nothing');
  const w = await board('canvas=battle');
  assert.equal(w.teams.red + w.teams.blue, 1);
  // The free canvas is untouched.
  assert.equal((await chunk('free')).find((p) => p.x === home.x && p.y === home.y)!.color, 0xff00ff);
  const s = await stats('alice');
  assert.equal(s.battle.owned, aliceTeam !== bobTeam ? 0 : 1);
  assert.equal(s.free.owned, 46);
});

test('local leaderboard uses the real neighbourhood boundary, looked up once', async () => {
  const a = await joinGame(alice);
  await locate(a, LAT, LNG);
  const callsBefore = providerAsked.length;
  const local = await board(`canvas=free&scope=nearby&x=${home.x}&y=${home.y}`);
  assert.equal(local.area?.name, 'Gros-Caillou');
  assert.deepEqual(local.entries.map((e) => [e.username, e.value]), [['alice', 46], ['bob', 3]]);
  assert.equal(local.area?.id, 'r1');
  await board(`canvas=free&scope=nearby&x=${home.x}&y=${home.y}`);
  const homeLookups = providerAsked.slice(callsBefore).filter((b) => b.west <= LNG && LNG <= b.east && b.south <= LAT && LAT <= b.north);
  assert.ok(homeLookups.length <= 1, 'boundaries are cached (only the areas around are looked up in the background)');
  // A pixel just over the border into Grenelle counts there, not in Gros-Caillou.
  const g = lngLatToCell(LNG + 0.005, LAT, LEVEL);
  const grenelle = await board(`canvas=free&scope=nearby&x=${g.x}&y=${g.y}`);
  assert.equal(grenelle.area?.name, 'Grenelle');
  assert.equal(grenelle.entries.length, 0);
  // Any neighbourhood can be picked on the map by its id.
  const picked = await board('canvas=free&scope=hood&area=r1');
  assert.deepEqual([picked.area?.name, picked.entries[0].username], ['Gros-Caillou', 'alice']);
  // The map shows both, with the competition score of each (one pixel was painted at home).
  const map = await (await fetch(`${url}/api/areas?canvas=battle&scope=hood&w=${LNG - 0.01}&s=${LAT - 0.01}&e=${LNG + 0.01}&n=${LAT + 0.01}`)).json();
  assert.deepEqual(map.areas.map((a: { id: string }) => a.id).sort(), ['r1', 'r2']);
  assert.equal(map.areas[0].geometry.type, 'MultiPolygon');
  assert.equal(map.scores.r1.red + map.scores.r1.blue, 1);
  assert.equal(map.scores.r2.red + map.scores.r2.blue, 0);
});

test('local leaderboard falls back to a radius where there is no neighbourhood data', async () => {
  const far = lngLatToCell(LNG + 0.1, LAT + 0.1, LEVEL);
  const r = await board(`canvas=free&scope=nearby&x=${far.x}&y=${far.y}`);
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
      return board(`canvas=free&scope=nearby&x=${c.x}&y=${c.y}`);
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

test('painting uses paint charges, one per pixel that changes, each canvas its own, and they come back', async () => {
  sockets.forEach((s) => s.close());
  await app.close();
  await start({ ...baseOpts, paintCharges: 3, chargeEveryMs: 400 });
  try {
    const { body } = await register('painter');
    const s = await joinGame(body.token);
    const fresh = await (await fetch(`${url}/api/me`, { headers: { authorization: `Bearer ${body.token}` } })).json();
    assert.deepEqual(fresh.charges.free, { count: 3, max: 3, everyMs: 400, nextInMs: null }, 'a new player has a full set');
    const P = { lat: 48.85, lng: 2.35 };
    await locate(s, P.lat, P.lng);
    const c = lngLatToCell(P.lng, P.lat, LEVEL);
    const r1 = await paint(s, c.x, c.y, '#ff0000');
    assert.ok(r1.ok && r1.stats.charges);
    assert.equal(r1.ok && r1.stats.charges!.free.count, 2);
    assert.ok(r1.ok && r1.stats.charges!.free.nextInMs! > 300, 'the next one is on its way');
    // The same colour again changes nothing, and costs nothing.
    const same = await paint(s, c.x, c.y, '#ff0000');
    assert.ok(same.ok && !same.changed);
    assert.equal(same.ok && same.stats.charges!.free.count, 2);
    assert.ok((await paint(s, c.x + 1, c.y, '#ff0000')).ok);
    assert.ok((await paint(s, c.x + 2, c.y, '#ff0000')).ok);
    const out = await paint(s, c.x - 1, c.y, '#ff0000');
    assert.equal(out.ok, false);
    assert.match(!out.ok ? out.error : '', /Out of paint\. One more in 0:0\d\./);
    assert.equal(!out.ok && out.charges?.count, 0);
    const pixels = (await (await fetch(`${url}/api/chunks/free/${Math.floor(c.x / 256)}/${Math.floor(c.y / 256)}`)).json()).pixels as PixelDTO[];
    assert.equal(pixels.some((p) => p.x === c.x - 1 && p.y === c.y), false, 'not painted');
    // The competition canvas has its own charges.
    const battle = await paint(s, c.x - 1, c.y, '#ff0000', 'battle');
    assert.ok(battle.ok && battle.changed);
    assert.equal(battle.ok && battle.stats.charges!.battle.count, 2);
    // One comes back after a while.
    await new Promise((r) => setTimeout(r, 450));
    const again = await paint(s, c.x - 1, c.y, '#ff0000');
    assert.ok(again.ok && again.changed);
    assert.equal(again.ok && again.stats.charges!.free.count, 0);
  } finally {
    sockets.forEach((s) => s.close());
    await app.close();
    await start();
  }
});

test('a draft is painted in one go: each pixel checked and charged like a single paint, in order', async () => {
  sockets.forEach((s) => s.close());
  await app.close();
  await start({ ...baseOpts, paintCharges: 4, chargeEveryMs: 60_000 });
  try {
    const { body } = await register('drafter');
    const s = await joinGame(body.token);
    const many = (pixels: object[], canvas = 'free', socket = s) =>
      socket.emitWithAck('paintMany', { canvas, pixels }) as Promise<PaintManyResult>;
    const P = { lat: 48.86, lng: 2.36 };
    const c = lngLatToCell(P.lng, P.lat, LEVEL);
    const px = (dx: number, color: string) => ({ x: c.x + dx, y: c.y, color });

    // Without a location nothing is painted, and each pixel says why.
    const early = await many([px(0, '#ff0000')]);
    assert.ok(early.ok);
    assert.deepEqual(early.ok && early.failed, [{ x: c.x, y: c.y, error: 'Waiting for your location.' }]);
    await locate(s, P.lat, P.lng);

    // Malformed drafts are refused whole.
    assert.equal((await many([])).ok, false);
    const bad = await many([px(0, '#ff0000'), px(1, 'nope')]);
    assert.ok(!bad.ok && /Invalid color/.test(bad.error));
    // More pixels than the biggest square (15×15) holds.
    const side = squareSize(MAX_REACH);
    const tooMany = await many(Array.from({ length: side * side + 1 }, (_, i) => ({ x: c.x + (i % side) - MAX_REACH, y: c.y + Math.floor(i / side) - MAX_REACH, color: '#ff0000' })));
    assert.ok(!tooMany.ok && /At most 225/.test(tooMany.error));

    const watcher = await joinGame(alice);
    watcher.emit('subscribe', { canvas: 'free', keys: [`${Math.floor(c.x / 256)}:${Math.floor(c.y / 256)}`] });
    await new Promise((r) => setTimeout(r, 50));
    const live: PixelDTO[] = [];
    watcher.on('pixel', ({ pixel }: { pixel: PixelDTO }) => live.push(pixel));

    assert.ok((await paint(s, c.x, c.y, '#ff0000')).ok); // 3 charges left
    const r = await many([
      px(0, '#ff0000'), // already yours in this colour: free
      px(1, '#0000ff'), // replaced by a later entry for the same pixel
      px(9, '#0000ff'), // outside a new player's 5×5 square
      px(2, '#0000ff'),
      px(1, '#00ff00'),
      px(-2, '#0000ff'), // the last charge
      px(-1, '#0000ff'), // no paint left
    ]);
    assert.ok(r.ok);
    if (!r.ok) return;
    assert.equal(r.changed, 3);
    assert.deepEqual(r.pixels.map((p) => [p.x - c.x, p.color]), [[0, 0xff0000], [2, 0x0000ff], [1, 0x00ff00], [-2, 0x0000ff]]);
    assert.deepEqual(r.failed.map((f) => f.x - c.x), [9, -1]);
    assert.match(r.failed[0].error, /out of reach/);
    assert.match(r.failed[1].error, /Out of paint\. One more in \d:\d\d\./);
    assert.equal(r.stats.charges!.free.count, 0);
    assert.equal(r.stats.free.owned, 4);
    const pixels = (await (await fetch(`${url}/api/chunks/free/${Math.floor(c.x / 256)}/${Math.floor(c.y / 256)}`)).json()).pixels as PixelDTO[];
    assert.equal(pixels.find((p) => p.x === c.x + 1 && p.y === c.y)?.color, 0x00ff00);
    assert.equal(pixels.some((p) => p.x === c.x - 1 && p.y === c.y), false, 'not painted');
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(live.map((p) => p.x - c.x).sort((a, b) => a - b), [-2, 0, 1, 2], 'everyone watching sees each change');

    // On the competition canvas, a draft (if one were sent) still paints in your team colour.
    const battle = await many([px(0, '#123456')], 'battle');
    assert.ok(battle.ok && battle.changed === 1);
    assert.equal(battle.ok && battle.pixels[0].color, TEAM_COLORS[body.team as 'red' | 'blue']);
  } finally {
    sockets.forEach((s) => s.close());
    await app.close();
    await start();
  }
});

test('a player can hide their name from their pixels; they still see it themselves', async () => {
  const { body } = await register('shy');
  const s = await joinGame(body.token);
  const other = await joinGame(bob);
  const own2 = await joinGame(body.token); // the same player on a second device
  const P = { lat: 48.87, lng: 2.37 };
  const c = lngLatToCell(P.lng, P.lat, LEVEL);
  const key = `${Math.floor(c.x / 256)}:${Math.floor(c.y / 256)}`;
  for (const w of [other, own2]) w.emit('subscribe', { canvas: 'free', keys: [key] });
  await new Promise((r) => setTimeout(r, 50));
  await locate(s, P.lat, P.lng);
  const chunkAs = async (token?: string) =>
    (await (await fetch(`${url}/api/chunks/free/${Math.floor(c.x / 256)}/${Math.floor(c.y / 256)}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    })).json()).pixels.find((p: PixelDTO) => p.x === c.x && p.y === c.y) as PixelDTO | undefined;
  const settings = (hideName: unknown, token = body.token) => post('/api/settings', { hideName }, token);

  assert.ok((await paint(s, c.x, c.y, '#123456')).ok);
  assert.equal((await chunkAs())?.owner, 'shy', 'shown by default');
  const me = await (await fetch(`${url}/api/me`, { headers: { authorization: `Bearer ${body.token}` } })).json();
  assert.equal(me.hideName, false);

  assert.equal((await settings('yes')).status, 400);
  assert.equal((await settings(true, 'nope')).status, 401);
  const devices = new Promise<PlayerStats>((res) => own2.once('me', res));
  const on = await settings(true);
  assert.equal(on.status, 200);
  assert.equal(on.body.hideName, true);
  assert.equal((await devices).hideName, true, 'your other devices hear about it');
  assert.equal((await chunkAs())?.owner, null, 'hidden from visitors');
  assert.equal((await chunkAs(bob))?.owner, null, 'hidden from other players');
  assert.equal((await chunkAs(body.token))?.owner, 'shy', 'but not from yourself');

  // Live updates: others get the pixel without the name, your own devices with it.
  const seenByOther = new Promise<PixelDTO>((res) => other.once('pixel', ({ pixel }: { pixel: PixelDTO }) => res(pixel)));
  const seenByOwn = new Promise<PixelDTO>((res) => own2.once('pixel', ({ pixel }: { pixel: PixelDTO }) => res(pixel)));
  const r = await paint(s, c.x + 1, c.y, '#123456');
  assert.ok(r.ok && r.pixel.owner === 'shy', 'the painter is told their own name');
  assert.equal((await seenByOther).owner, null);
  assert.equal((await seenByOwn).owner, 'shy');
  // Leaderboards still count (and name) them.
  assert.ok((await board('canvas=free&scope=world&period=all')).entries.some((e) => e.username === 'shy'));

  assert.equal((await settings(false)).body.hideName, false);
  assert.equal((await chunkAs())?.owner, 'shy', 'shown again');
});

test('the eraser makes pixels unpainted again, in Free draw only, and costs paint like painting', async () => {
  const { body } = await register('eraser');
  const s = await joinGame(body.token);
  const P = { lat: 48.875, lng: 2.375 };
  const c = lngLatToCell(P.lng, P.lat, LEVEL);
  await locate(s, P.lat, P.lng);
  const many = (pixels: object[], canvas = 'free') => s.emitWithAck('paintMany', { canvas, pixels }) as Promise<PaintManyResult>;
  const chunkHere = async () =>
    (await (await fetch(`${url}/api/chunks/free/${Math.floor(c.x / 256)}/${Math.floor(c.y / 256)}`)).json()).pixels.filter(
      (p: PixelDTO) => p.y === c.y && Math.abs(p.x - c.x) <= 3,
    ) as PixelDTO[];
  // Bob paints one, we paint one.
  const b = await joinGame(bob);
  await locate(b, P.lat, P.lng);
  assert.ok((await paint(b, c.x, c.y, '#00ff00')).ok);
  assert.ok((await paint(s, c.x + 1, c.y, '#0000ff')).ok);
  const bobBefore = (await stats('bob')).free.owned;
  const watcher = await joinGame(alice);
  watcher.emit('subscribe', { canvas: 'free', keys: [`${Math.floor(c.x / 256)}:${Math.floor(c.y / 256)}`] });
  await new Promise((r) => setTimeout(r, 50));
  const live: PixelDTO[] = [];
  watcher.on('pixel', ({ pixel }: { pixel: PixelDTO }) => live.push(pixel));

  const r = await many([
    { x: c.x, y: c.y, color: 'erase' }, // bob's
    { x: c.x + 1, y: c.y, color: 'erase' }, // ours
    { x: c.x + 2, y: c.y, color: 'erase' }, // never painted: nothing to do, free
  ]);
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.changed, 2);
  assert.deepEqual(r.pixels.map((p) => [p.x - c.x, p.color, p.owner]), [[0, ERASED, null], [1, ERASED, null], [2, ERASED, null]]);
  assert.deepEqual(await chunkHere(), [], 'both are unpainted again');
  assert.equal((await stats('bob')).free.owned, bobBefore - 1, 'bob no longer owns it');
  assert.equal(r.stats.free.owned, 0);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(live.map((p) => [p.x - c.x, p.color]).sort(), [[0, ERASED], [1, ERASED]], 'others see it go');
  // The time-lapse records the erasures.
  const q = `canvas=free&x0=${c.x}&y0=${c.y}&x1=${c.x + 2}&y1=${c.y}`;
  const { edits } = await (await fetch(`${url}/api/edits?${q}`)).json();
  assert.deepEqual(edits.map((e: number[]) => [e[0] - c.x, e[2]]), [[0, 0x00ff00], [1, 0x0000ff], [0, ERASED], [1, ERASED]]);
  // Not on the competition canvas.
  const battle = await many([{ x: c.x, y: c.y, color: 'erase' }], 'battle');
  assert.ok(!battle.ok && /Free draw/.test(battle.error));
  // Painting there again works as before.
  assert.ok((await paint(s, c.x, c.y, '#ff0000')).ok);
  assert.equal((await chunkHere()).length, 1);
});

test('you start with a 5×5 square; achievements give XP, and levels make it bigger, up to 15×15', async () => {
  const { body } = await register('newbie');
  const s = await joinGame(body.token);
  const P = { lat: 48.84, lng: 2.25 }; // away from the other tests' pixels
  const c = lngLatToCell(P.lng, P.lat, LEVEL);
  assert.ok((await locate(s, P.lat, P.lng)).ok);
  const me = async () => (await (await fetch(`${url}/api/me`, { headers: { authorization: `Bearer ${body.token}` } })).json()) as PlayerStats;
  const fresh = await me();
  assert.equal(fresh.level, 1);
  assert.deepEqual(fresh.progress, { painted: 0, days: 0, places: 0, colors: 0, battle: 0, captured: 0, owned: 0 });

  assert.ok((await paint(s, c.x + 2, c.y - 2, '#111111')).ok, 'the corner of a 5×5 square');
  const out = await paint(s, c.x + 3, c.y, '#111111');
  assert.ok(!out.ok && /out of reach/.test(out.error));

  // Ten more pixels in five colours: "First strokes" (10 painted) and "Colourful" (5 colours).
  const colors = ['#111111', '#222222', '#333333', '#444444', '#555555'];
  const cells: [number, number][] = [[c.x + 2, c.y - 2]];
  let last: PaintResult | undefined;
  for (let i = 0; i < 10; i++) {
    const x = c.x - 2 + (i % 5), y = c.y + Math.floor(i / 5);
    cells.push([x, y]);
    last = await paint(s, x, y, colors[i % 5]);
    assert.ok(last.ok);
  }
  const places = new Set(cells.map(([x, y]) => `${x >> 6}:${y >> 6}`)).size; // ~1 km tiles
  assert.ok(last?.ok);
  if (!last?.ok) return;
  assert.deepEqual(last.stats.progress, { painted: 11, days: 1, places, colors: 5, battle: 0, captured: 0, owned: 11 });
  assert.equal(last.stats.level, 1, `${places === 1 ? 50 : 75} XP is not level 2 yet`);
  // Other players see your level, but not your progress.
  const pub = await stats('newbie');
  assert.equal(pub.level, 1);
  assert.equal(pub.progress, undefined);

  // 100 pixels painted: "Painter", +50 XP, level 2 and a 7×7 square.
  const id = app.store.playerByName('newbie')!.id;
  app.store.recordProgress(id, { painted: 89 }, []);
  const lv2 = await paint(s, c.x + 3, c.y, '#111111');
  assert.ok(lv2.ok && lv2.stats.level === 2);
  assert.equal((await paint(s, c.x + 4, c.y, '#111111')).ok, false);
  assert.equal((await stats('newbie')).level, 2);

  // Everything in Painting, Competition and Takeovers, and a week of days: level 6 (2,400 XP and up),
  // a 15×15 square, and no further.
  const days = Array.from({ length: 7 }, (_, i) => ({ kind: 'days' as const, mark: i + 1 }));
  app.store.recordProgress(id, { painted: 50_000, battle: 2_000, captured: 2_500 }, days);
  const lv6 = await paint(s, c.x + MAX_REACH, c.y - MAX_REACH, '#111111');
  assert.ok(lv6.ok && lv6.stats.level === 6);
  assert.equal((await paint(s, c.x + MAX_REACH + 1, c.y, '#111111')).ok, false);
  // A draft is checked against the square too.
  const draft = (await s.emitWithAck('paintMany', {
    canvas: 'free',
    pixels: [{ x: c.x - MAX_REACH, y: c.y + MAX_REACH, color: '#222222' }, { x: c.x - MAX_REACH - 1, y: c.y, color: '#222222' }],
  })) as PaintManyResult;
  assert.ok(draft.ok && draft.changed === 1);
  assert.deepEqual(draft.ok && draft.failed.map((f) => f.x - c.x), [-MAX_REACH - 1]);
});

test('you start with 20 drops of paint; each level holds more, and the extra ones come at once', async () => {
  sockets.forEach((s) => s.close());
  await app.close();
  await start({ ...baseOpts, paintCharges: undefined, chargeEveryMs: 60_000 }); // the levels' own drops
  try {
    const { body } = await register('dropper');
    const s = await joinGame(body.token);
    const P = { lat: 48.83, lng: 2.24 };
    const c = lngLatToCell(P.lng, P.lat, LEVEL);
    await locate(s, P.lat, P.lng);
    const fresh = (await (await fetch(`${url}/api/me`, { headers: { authorization: `Bearer ${body.token}` } })).json()) as PlayerStats;
    assert.deepEqual(fresh.charges!.free, { count: 20, max: 20, everyMs: 60_000, nextInMs: null });
    assert.equal(fresh.charges!.battle.max, 20);
    assert.ok((await paint(s, c.x, c.y, '#111111')).ok);
    assert.ok((await paint(s, c.x + 1, c.y, '#111111')).ok);
    // 99 pixels painted and 10 in Competition (50 XP): the next pixel, the 100th, reaches level 2.
    app.store.recordProgress(app.store.playerByName('dropper')!.id, { painted: 97, battle: 10 }, []);
    const up = await paint(s, c.x + 2, c.y, '#111111');
    assert.ok(up.ok && up.stats.level === 2);
    if (!up.ok) return;
    // 18 left, one used, and the 10 that level 2 adds: 27 of 30. Competition was full: 30 of 30.
    assert.deepEqual([up.stats.charges!.free.count, up.stats.charges!.free.max], [27, 30]);
    assert.deepEqual([up.stats.charges!.battle.count, up.stats.charges!.battle.max], [30, 30]);
    assert.equal(up.stats.charges!.battle.nextInMs, null, 'still full');
    // And it stays that way.
    const again = (await (await fetch(`${url}/api/me`, { headers: { authorization: `Bearer ${body.token}` } })).json()) as PlayerStats;
    assert.deepEqual([again.charges!.free.count, again.charges!.free.max], [27, 30]);
  } finally {
    sockets.forEach((s) => s.close());
    await app.close();
    await start();
  }
});

test('what counts toward achievements: changes you paint, in each canvas, and pixels taken from the other team', async () => {
  const players: Partial<Record<'red' | 'blue', { token: string; team: 'red' | 'blue'; username: string }>> = {};
  for (let i = 0; !players.red || !players.blue; i++) {
    const username = `counter${i}`;
    const r = (await register(username)).body;
    players[r.team as 'red' | 'blue'] ??= { ...r, username };
  }
  const red = await joinGame(players.red!.token);
  const red2 = await joinGame(players.red!.token); // the same player on another device
  const blue = await joinGame(players.blue!.token);
  const P = { lat: 48.89, lng: 2.26 };
  const c = lngLatToCell(P.lng, P.lat, LEVEL);
  await locate(red, P.lat, P.lng);
  await locate(blue, P.lat, P.lng);
  const progress = async (token: string) =>
    ((await (await fetch(`${url}/api/me`, { headers: { authorization: `Bearer ${token}` } })).json()) as PlayerStats).progress!;
  const tile = (x: number, y: number) => `${x >> 6}:${y >> 6}`;

  // Competition: red paints three, blue takes two of them, red takes one back.
  for (const dx of [0, 1, 2]) assert.ok((await paint(red, c.x + dx, c.y, '#000000', 'battle')).ok);
  for (const dx of [0, 1]) assert.ok((await paint(blue, c.x + dx, c.y, '#000000', 'battle')).ok);
  const pushed = new Promise<PlayerStats>((res) => red2.on('me', (m: PlayerStats) => m.progress?.captured === 1 && res(m)));
  assert.ok((await paint(red, c.x, c.y, '#000000', 'battle')).ok);
  assert.equal((await pushed).progress?.battle, 4, 'your other devices hear about it');
  const battlePlaces = new Set([0, 1, 2].map((dx) => tile(c.x + dx, c.y)));
  assert.deepEqual(await progress(players.blue!.token), {
    painted: 2, days: 1, places: new Set([0, 1].map((dx) => tile(c.x + dx, c.y))).size, colors: 0, battle: 2, captured: 2, owned: 2,
  });

  // Free draw: the same colour again changes nothing and counts nothing; erasing doesn't count;
  // each colour counts once. The most pixels owned at once (3, in Competition) is kept.
  assert.ok((await paint(red, c.x, c.y + 1, '#ff0000')).ok);
  const same = await paint(red, c.x, c.y + 1, '#ff0000');
  assert.ok(same.ok && !same.changed);
  assert.ok((await paint(red, c.x + 1, c.y + 1, '#ff0000')).ok);
  const batch = (await red.emitWithAck('paintMany', {
    canvas: 'free',
    pixels: [{ x: c.x + 2, y: c.y + 1, color: '#00ff00' }, { x: c.x, y: c.y + 1, color: 'erase' }],
  })) as PaintManyResult;
  assert.ok(batch.ok && batch.changed === 2);
  const places = new Set([...battlePlaces, ...[0, 1, 2].map((dx) => tile(c.x + dx, c.y + 1))]).size;
  assert.deepEqual(batch.ok && batch.stats.progress, { painted: 7, days: 1, places, colors: 2, battle: 4, captured: 1, owned: 3 });
});

test('painting from before achievements existed is counted once, from the history', () => {
  const path = join(dir, 'history.db');
  let store = new Store(path);
  const a = store.createPlayer('old-a', 'x');
  const b = store.createPlayer('old-b', 'x');
  store.close();
  const raw = new DatabaseSync(path);
  raw.exec("UPDATE players SET team = 'red' WHERE username = 'old-a'; UPDATE players SET team = 'blue' WHERE username = 'old-b';");
  raw.close();
  store = new Store(path);
  store.paint('free', 0, 0, 0xff0000, a.id);
  store.paint('free', 1, 0, 0x00ff00, a.id);
  store.paint('free', 200, 0, 0xff0000, a.id); // another ~1 km place
  store.erase('free', 1, 0, a.id); // doesn't count
  store.paint('battle', 0, 0, TEAM_COLORS.red, a.id);
  store.paint('battle', 0, 0, TEAM_COLORS.blue, b.id); // b takes it
  store.paint('battle', 0, 0, TEAM_COLORS.red, a.id); // a takes it back
  store.paint('free', 0, 0, 0x0000ff, b.id);
  // a's first edit was three days ago.
  const first = new DatabaseSync(path);
  first.prepare('UPDATE edits SET created_at = ? WHERE id = (SELECT MIN(id) FROM edits)').run(Date.now() - 3 * 86_400_000);
  first.close();

  assert.equal(store.countPastProgress(6), true);
  assert.deepEqual(store.progress(a.id), { painted: 5, days: 2, places: 2, colors: 2, battle: 2, captured: 1, owned: 1 });
  assert.deepEqual(store.progress(b.id), { painted: 2, days: 1, places: 1, colors: 1, battle: 1, captured: 1, owned: 1 });
  assert.equal(store.statsById(a.id).level, 1);
  // Only once: what is counted from then on is added as it happens.
  store.recordProgress(a.id, { painted: 1 }, [{ kind: 'colors', mark: 0x00ff00 }, { kind: 'colors', mark: 0x123456 }]);
  assert.equal(store.countPastProgress(6), false);
  assert.deepEqual(store.progress(a.id), { painted: 6, days: 2, places: 2, colors: 3, battle: 2, captured: 1, owned: 1 });
  store.close();
});

test('visitors without an account watch the map live, but cannot paint', async () => {
  const v = connect(url, { transports: ['websocket'], forceNew: true });
  sockets.push(v);
  const boards = new Promise<Leaderboard>((res) => v.on('leaderboard', res));
  const me = new Promise<'me'>((res) => v.on('me', () => res('me')));
  await new Promise<void>((res, rej) => {
    v.on('connect', () => res());
    v.on('connect_error', rej);
  });
  assert.ok((await boards).entries, 'the world boards come straight away');
  const P = { lat: 48.86, lng: 2.39 };
  const c = lngLatToCell(P.lng, P.lat, LEVEL);
  v.emit('subscribe', { canvas: 'free', keys: [`${Math.floor(c.x / 256)}:${Math.floor(c.y / 256)}`] });
  await new Promise((r) => setTimeout(r, 50));
  const seen = new Promise<PixelDTO>((res) => v.on('pixel', ({ pixel }: { pixel: PixelDTO }) => res(pixel)));
  const b = await joinGame(bob);
  await locate(b, P.lat, P.lng);
  assert.ok((await paint(b, c.x, c.y, '#abcdef')).ok);
  assert.deepEqual([(await seen).color, (await seen).owner], [0xabcdef, 'bob'], 'live pixels arrive');
  // Painting and locating need an account (and are answered, not left hanging).
  assert.deepEqual(await locate(v, P.lat, P.lng), { ok: false, reason: 'Sign up or log in to paint.' });
  assert.deepEqual(await paint(v, c.x, c.y, '#000000'), { ok: false, error: 'Sign up or log in to paint.' });
  assert.deepEqual(await v.emitWithAck('paintMany', { canvas: 'free', pixels: [{ x: c.x, y: c.y, color: '#000000' }] }), {
    ok: false,
    error: 'Sign up or log in to paint.',
  });
  const still = (await (await fetch(`${url}/api/chunks/free/${Math.floor(c.x / 256)}/${Math.floor(c.y / 256)}`)).json()).pixels as PixelDTO[];
  assert.equal(still.find((p) => p.x === c.x && p.y === c.y)?.color, 0xabcdef, 'nothing changed');
  assert.equal(await Promise.race([me, new Promise((r) => setTimeout(() => r('none'), 100))]), 'none', 'no player stats for visitors');
});

test('neighbourhood borders are looked up ahead of time where players have been or painted, and around there', async () => {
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
    // Someone painted in Lyon (straight into the store: arriving would look up the surroundings
    // at once, and this test is about the background rounds); someone else was located in
    // Marseille (a ~1 km place tile there).
    const { body } = await register('lyonnais');
    const s = await joinGame(body.token);
    const LYON = { lat: 45.76, lng: 4.835 };
    const c = lngLatToCell(LYON.lng, LYON.lat, LEVEL);
    app.store.paint('free', c.x, c.y, 0xff0000, app.store.playerByName('lyonnais')!.id);
    const m = lngLatToCell(5.37, 43.3, 15);
    app.store.savePlaceTile(`15:${m.x}:${m.y}`, { city: 0, country: 0 }, { x0: 0, y0: 0, x1: -1, y1: -1 });
    const holds = (b: (typeof asked)[number], lng: number, lat: number) => b.west <= lng && lng <= b.east && b.south <= lat && lat <= b.north;

    const made = await app.prepareBorders();
    assert.ok(made >= 2, `looked up ${made}`);
    assert.ok(asked.some((b) => holds(b, LYON.lng, LYON.lat)), 'where someone painted');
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
  const q = `canvas=free&x0=${home.x - 5}&y0=${home.y - 5}&x1=${home.x + 5}&y1=${home.y + 5}`;
  const { edits, truncated } = await (await fetch(`${url}/api/edits?${q}`)).json();
  assert.equal(truncated, false);
  assert.equal(edits.length, 49 + 5 + 3);
  for (let i = 1; i < edits.length; i++) assert.ok(edits[i][3] >= edits[i - 1][3]);
  const last = edits.filter((e: number[]) => e[0] === home.x && e[1] === home.y).at(-1);
  assert.equal(last[2], 0xff00ff);
  assert.equal((await fetch(`${url}/api/edits?canvas=free&x0=0&y0=0&x1=100000&y1=100000`)).status, 400);
});

test('other players receive real-time updates for subscribed chunks', async () => {
  const a = await joinGame(alice);
  const watcher = await joinGame(bob);
  watcher.emit('subscribe', { canvas: 'free', keys: [`${Math.floor(home.x / 256)}:${Math.floor(home.y / 256)}`] });
  await new Promise((r) => setTimeout(r, 50));
  const got = new Promise<{ canvas: string; pixel: PixelDTO }>((res) => watcher.on('pixel', res));
  const lb = new Promise<Leaderboard>((res) => watcher.on('leaderboard', (l: Leaderboard) => l.canvas === 'free' && res(l)));
  await locate(a, LAT, LNG);
  await paint(a, home.x - 1, home.y - 1, '#ffeb3b');
  const p = await got;
  assert.equal(p.canvas, 'free');
  assert.deepEqual([p.pixel.x, p.pixel.y, p.pixel.color, p.pixel.owner], [home.x - 1, home.y - 1, 0xffeb3b, 'alice']);
  assert.ok((await lb).entries.length >= 2);
});

test('implausible location jumps are rejected', async () => {
  const s = await joinGame(alice);
  assert.ok((await locate(s, LAT, LNG)).ok);
  assert.equal((await locate(s, 40.7128, -74.006)).ok, false);
  const ny = lngLatToCell(-74.006, 40.7128, LEVEL);
  assert.equal((await paint(s, ny.x, ny.y, '#000000')).ok, false);
});

test('overview tiles render per canvas', async () => {
  const z = LEVEL - 8;
  for (const c of ['free', 'battle']) {
    const r = await fetch(`${url}/tiles/${c}/${z}/${Math.floor(home.x / 256)}/${Math.floor(home.y / 256)}.png`);
    assert.equal(r.status, 200);
  }
});

test('heat map counts painted pixels per block, per canvas, and refreshes after an edit', async () => {
  // About a kilometre from home, where nothing has been painted yet.
  const lat = LAT + 0.01, lng = LNG + 0.01;
  const c = lngLatToCell(lng, lat, LEVEL);
  const level = LEVEL - 4; // blocks of 16×16 cells
  const heat = async (canvas = 'free', q = `level=${level}&x0=${c.x - 40}&y0=${c.y - 40}&x1=${c.x + 40}&y1=${c.y + 40}`) => {
    const r = await fetch(`${url}/api/heat?canvas=${canvas}&${q}`);
    return r.status === 200 ? ((await r.json()).cells as number[]) : r.status;
  };
  assert.deepEqual(await heat(), []);

  const s = await joinGame(alice);
  await locate(s, lat, lng);
  const bx = c.x >> 4, by = c.y >> 4;
  const sameBlock: [number, number][] = [];
  for (let dx = -3; dx <= 3; dx++)
    for (let dy = -3; dy <= 3; dy++) if ((c.x + dx) >> 4 === bx && (c.y + dy) >> 4 === by) sameBlock.push([c.x + dx, c.y + dy]);
  const painted = sameBlock.slice(0, 3);
  for (const [x, y] of painted) assert.equal((await paint(s, x, y, '#123456')).ok, true);
  // One block, placed at the average position of its three pixels (the earlier empty answer was
  // not served from the cache).
  const avg = (i: 0 | 1) => Math.round(painted.reduce((t, p) => t + p[i], 0) / 3);
  assert.deepEqual(await heat(), [avg(0), avg(1), 3]);
  // Zoomed further out (bigger blocks), the spot stays on the pixels.
  assert.deepEqual(await heat('free', `level=${LEVEL - 10}&x0=${c.x - 40}&y0=${c.y - 40}&x1=${c.x + 40}&y1=${c.y + 40}`), [avg(0), avg(1), 3]);
  assert.deepEqual(await heat('battle'), []);

  // Bad requests.
  assert.equal(await heat('free', `level=1&x0=0&y0=0&x1=10&y1=10`), 400);
  assert.equal(await heat('free', `level=${LEVEL - 1}&x0=0&y0=0&x1=10&y1=10`), 400);
  assert.equal(await heat('free', `level=${level}&x0=10&y0=0&x1=5&y1=10`), 400);
  assert.equal(await heat('nope'), 400);
});

test('pixels and accounts persist across a server restart', async () => {
  sockets.forEach((s) => s.close());
  await app.close();
  await start();
  const px = (await chunk('free')).find((p) => p.x === home.x && p.y === home.y)!;
  assert.equal(px.color, 0xff00ff);
  assert.equal((await post('/api/login', { username: 'bob', password: 'secret123' })).status, 200);
});

test('simulated locations are refused in production', async () => {
  sockets.forEach((s) => s.close());
  await app.close();
  await start({ ...baseOpts, devLocationAllowed: false });
  const s = await joinGame(alice);
  assert.equal((await locate(s, LAT, LNG, { accuracy: 0, simulated: true })).ok, false);
  assert.equal((await paint(s, home.x, home.y, '#000000')).ok, false);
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

// The real first-version layout, foreign keys included (they once made this upgrade fail).
test('an old single-canvas database is upgraded without losing anything', () => {
  const path = join(dir, 'old.db');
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
  assert.ok(['red', 'blue'].includes(p!.team));
  assert.equal(store.hasPassword(p!.id), false);
  assert.equal(store.statsById(p!.id).free.owned, 2);
  assert.equal(store.region('free', 0, 0, 10, 10).length, 2);
  assert.equal(store.edits('free', 0, 0, 10, 10, 100).length, 2);
  store.close();
  new Store(path).close(); // opening again is a no-op
});

test('overview tiles: only tiles containing an edit are re-rendered, and the cache is bounded', () => {
  const store = new Store(':memory:');
  const { id } = store.createPlayer('tiler', 'scrypt$x$y');
  const tiles = new TileRenderer(store, LEVEL, 'free', 50);
  const z = LEVEL - 8; // one tile pixel per cell
  const tx = Math.floor(home.x / 256), ty = Math.floor(home.y / 256);
  const before = tiles.render(z, tx, ty)!;
  const neighbour = tiles.render(z, tx + 1, ty)!;
  assert.equal(tiles.render(z, tx, ty), before, 'served from cache');

  store.paint('free', home.x, home.y, 0xff0000, id);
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
  assert.equal(defaultDbPath({ LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, 'win32').endsWith('colorland.db'), true);
  assert.equal(defaultDbPath({}, 'linux'), join('data', 'colorland.db'));
  assert.equal(defaultDbPath({ RAILWAY_VOLUME_MOUNT_PATH: '/data' }, 'linux'), join('/data', 'colorland.db'));
  assert.equal(defaultDbPath({ RAILWAY_VOLUME_MOUNT_PATH: '/data', DB_PATH: '/x/y.db' }, 'linux'), '/x/y.db');

  const from = join(dir, 'legacy', 'colorland.db');
  const to = join(dir, 'appdata', 'Colorland', 'colorland.db');
  const store = new Store(from);
  const { id, token } = store.createPlayer('mover', 'scrypt$x$y');
  store.paint('free', 1, 2, 0x123456, id);
  // Still open (data partly in the write-ahead log) while it is copied.
  assert.equal(copyDatabaseOnce(from, to), true);
  store.close();
  assert.equal(copyDatabaseOnce(from, to), false, 'only once');
  assert.ok(existsSync(from), 'old copy kept');
  const moved = new Store(to);
  assert.equal(moved.playerByToken(token)?.username, 'mover', 'devices stay signed in');
  assert.equal(moved.pixel('free', 1, 2)?.color, 0x123456);
  moved.close();
  assert.equal(copyDatabaseOnce(join(dir, 'missing.db'), join(dir, 'other.db')), false);
});

test('a copy of the database is kept each day, and only the newest few', () => {
  const path = join(dir, 'backed', 'colorland.db');
  const store = new Store(path);
  const { id } = store.createPlayer('keeper', 'scrypt$x$y');
  store.paint('free', 5, 6, 0xabcdef, id);
  const day = (d: number) => new Date(Date.UTC(2026, 11, d, 12));
  try {
    const first = backupDatabase(path, 2, day(1));
    assert.ok(first && existsSync(first), 'made while the game is running');
    assert.equal(backupDatabase(path, 2, day(1)), null, 'one per day');
    backupDatabase(path, 2, day(2));
    backupDatabase(path, 2, day(3));
    assert.deepEqual(readdirSync(join(dir, 'backed', 'backups')).sort(), ['colorland-2026-12-02.db', 'colorland-2026-12-03.db']);
    assert.equal(backupDatabase(path, 0, day(4)), null, 'off');
  } finally {
    store.close();
  }
  const copy = new Store(join(dir, 'backed', 'backups', 'colorland-2026-12-03.db'));
  assert.equal(copy.pixel('free', 5, 6)?.color, 0xabcdef);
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
