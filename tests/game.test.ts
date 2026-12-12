import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { io as connect, type Socket } from 'socket.io-client';
import { createApp } from '../server/app.js';
import { lngLatToCell, gridToLngLat, isWithinReach } from '../shared/grid.js';
import type { PaintResult, LocationStatus, PixelDTO } from '../shared/protocol.js';

const LEVEL = 21;
const dbPath = join(mkdtempSync(join(tmpdir(), 'colorland-')), 'test.db');
const baseOpts = {
  port: 0,
  dbPath,
  gridLevel: LEVEL,
  maxAccuracyMeters: 150,
  locationTtlMs: 120_000,
  maxSpeedMps: 120,
  devLocationAllowed: true,
};

let app: ReturnType<typeof createApp>;
let url = '';
const sockets: Socket[] = [];

async function start(opts = baseOpts) {
  app = createApp(opts);
  url = `http://localhost:${await app.listen()}`;
}
async function register(username: string) {
  const r = await fetch(`${url}/api/players`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username }),
  });
  return { status: r.status, body: (await r.json()) as { token: string; error?: string } };
}
async function joinGame(token: string) {
  const s = connect(url, { auth: { token }, transports: ['websocket'], forceNew: true });
  sockets.push(s);
  await new Promise<void>((res, rej) => {
    s.on('connect', () => res());
    s.on('connect_error', rej);
  });
  return s;
}
const locate = (s: Socket, lat: number, lng: number, extra: object = { accuracy: 10 }) =>
  s.emitWithAck('location', { lat, lng, ...extra }) as Promise<LocationStatus>;
const paint = (s: Socket, x: number, y: number, color: string) =>
  s.emitWithAck('paint', { x, y, color }) as Promise<PaintResult>;
const stats = async (name: string) => (await fetch(`${url}/api/players/${name}`)).json();

// Somewhere in Paris.
const LAT = 48.8584, LNG = 2.2945;
const home = lngLatToCell(LNG, LAT, LEVEL);
let alice = '', bob = '';

before(async () => {
  await start();
  alice = (await register('alice')).body.token;
  bob = (await register('bob')).body.token;
});
after(async () => {
  sockets.forEach((s) => s.close());
  await app.close();
});

test('grid is stable and round-trips', () => {
  const c = lngLatToCell(LNG, LAT, LEVEL);
  const [lng, lat] = gridToLngLat(c.x + 0.5, c.y + 0.5, LEVEL);
  assert.deepEqual(lngLatToCell(lng, lat, LEVEL), c);
  assert.ok(isWithinReach(c, { x: c.x + 1, y: c.y - 1 }));
  assert.ok(!isWithinReach(c, { x: c.x + 2, y: c.y }));
});

test('usernames are validated and unique', async () => {
  assert.equal((await register('alice')).status, 409);
  assert.equal((await register('ALICE')).status, 409);
  assert.equal((await register('x')).status, 400);
});

test('unauthenticated sockets are rejected', async () => {
  const s = connect(url, { auth: { token: 'nope' }, transports: ['websocket'], forceNew: true });
  sockets.push(s);
  const err = await new Promise<Error>((res) => s.on('connect_error', res));
  assert.equal(err.message, 'unauthorized');
});

test('painting requires a known location', async () => {
  const s = await joinGame(alice);
  const r = await paint(s, home.x, home.y, '#ff0000');
  assert.equal(r.ok, false);
});

test('imprecise real locations are refused', async () => {
  const s = await joinGame(alice);
  const r = await locate(s, LAT, LNG, { accuracy: 900 });
  assert.equal(r.ok, false);
});

test('only the 3×3 block around the player is editable', async () => {
  const s = await joinGame(alice);
  const loc = await locate(s, LAT, LNG);
  assert.ok(loc.ok);
  assert.deepEqual({ x: loc.x, y: loc.y }, home);
  for (let dx = -2; dx <= 2; dx++) {
    for (let dy = -2; dy <= 2; dy++) {
      const r = await paint(s, home.x + dx, home.y + dy, '#e53935');
      const eligible = Math.abs(dx) <= 1 && Math.abs(dy) <= 1;
      assert.equal(r.ok, eligible, `dx=${dx} dy=${dy}`);
    }
  }
  const st = await stats('alice');
  assert.equal(st.owned, 9);
});

test('pixels can be overwritten immediately and repeatedly; latest edit wins', async () => {
  const a = await joinGame(alice);
  const b = await joinGame(bob);
  await locate(a, LAT, LNG);
  await locate(b, LAT, LNG);
  const colors = ['#000000', '#00ff00', '#123456', '#ffffff', '#ff00ff'];
  for (let i = 0; i < colors.length; i++) {
    const r = await paint(i % 2 ? b : a, home.x, home.y, colors[i]);
    assert.ok(r.ok);
  }
  const chunk = await (await fetch(`${url}/api/chunks/${Math.floor(home.x / 256)}/${Math.floor(home.y / 256)}`)).json();
  const px = chunk.pixels.find((p: PixelDTO) => p.x === home.x && p.y === home.y);
  assert.equal(px.color, 0xff00ff);
  assert.equal(px.owner, 'alice');
});

test('repainting your own pixel with the same colour changes nothing', async () => {
  const a = await joinGame(alice);
  await locate(a, LAT, LNG);
  const before = await stats('alice');
  for (let i = 0; i < 5; i++) {
    const r = await paint(a, home.x, home.y, '#ff00ff');
    assert.ok(r.ok && !r.changed);
  }
  assert.deepEqual(await stats('alice'), before);
});

test('leaderboard: ownership follows overwrites', async () => {
  const before = { a: await stats('alice'), b: await stats('bob') };
  const a = await joinGame(alice);
  const b = await joinGame(bob);
  await locate(a, LAT, LNG);
  await locate(b, LAT, LNG);
  // Bob takes over three of Alice's pixels.
  for (const dx of [-1, 0, 1]) assert.ok((await paint(b, home.x + dx, home.y + 1, '#2196f3')).ok);
  const after = { a: await stats('alice'), b: await stats('bob') };
  assert.equal(after.a.owned, before.a.owned - 3);
  assert.equal(after.b.owned, before.b.owned + 3);
  // Ownership totals equal the number of painted pixels.
  assert.equal(after.a.owned + after.b.owned, 9);
  const lb = await (await fetch(`${url}/api/leaderboard`)).json();
  assert.deepEqual(
    lb.owned.map((e: { value: number }) => e.value),
    [after.a.owned, after.b.owned].sort((x, y) => y - x),
  );
  assert.equal(lb.owned[0].username, after.a.owned >= after.b.owned ? 'alice' : 'bob');
  assert.equal(after.a.rank, after.a.owned >= after.b.owned ? 1 : 2);
});

test('other players receive real-time updates for subscribed chunks', async () => {
  const a = await joinGame(alice);
  const watcher = await joinGame(bob);
  watcher.emit('subscribe', [`${Math.floor(home.x / 256)}:${Math.floor(home.y / 256)}`]);
  await new Promise((r) => setTimeout(r, 50));
  const got = new Promise<PixelDTO>((res) => watcher.on('pixel', res));
  const lb = new Promise<any>((res) => watcher.on('leaderboard', res));
  await locate(a, LAT, LNG);
  await paint(a, home.x - 1, home.y - 1, '#ffeb3b');
  const p = await got;
  assert.deepEqual([p.x, p.y, p.color, p.owner], [home.x - 1, home.y - 1, 0xffeb3b, 'alice']);
  assert.ok((await lb).owned.length >= 2);
});

test('the previous owner is told their ownership changed', async () => {
  const a = await joinGame(alice);
  const b = await joinGame(bob);
  await locate(a, LAT, LNG);
  const me = new Promise<any>((res) => b.on('me', res));
  // (bob owns home.x, home.y+1 from the leaderboard test)
  assert.ok((await paint(a, home.x, home.y + 1, '#795548')).ok);
  const s = await me;
  assert.equal(s.username, 'bob');
});

test('implausible location jumps are rejected', async () => {
  const s = await joinGame(alice);
  assert.ok((await locate(s, LAT, LNG)).ok);
  const r = await locate(s, 40.7128, -74.006); // Paris → New York in a second
  assert.equal(r.ok, false);
  // Still bound to the old cell, so New York is not paintable.
  const ny = lngLatToCell(-74.006, 40.7128, LEVEL);
  assert.equal((await paint(s, ny.x, ny.y, '#000000')).ok, false);
});

test('overview tiles render painted pixels', async () => {
  const z = LEVEL - 8;
  const r = await fetch(`${url}/tiles/${z}/${Math.floor(home.x / 256)}/${Math.floor(home.y / 256)}.png`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/png');
});

test('pixels persist across a server restart', async () => {
  sockets.forEach((s) => s.close());
  await app.close();
  await start();
  const chunk = await (await fetch(`${url}/api/chunks/${Math.floor(home.x / 256)}/${Math.floor(home.y / 256)}`)).json();
  assert.equal(chunk.pixels.length, 9);
  const px = chunk.pixels.find((p: PixelDTO) => p.x === home.x && p.y === home.y);
  assert.equal(px.color, 0xff00ff);
});

test('simulated locations are refused when dev mode is off (production)', async () => {
  sockets.forEach((s) => s.close());
  await app.close();
  await start({ ...baseOpts, devLocationAllowed: false });
  const s = await joinGame(alice);
  const r = await locate(s, LAT, LNG, { accuracy: 0, simulated: true });
  assert.equal(r.ok, false);
  assert.equal((await paint(s, home.x, home.y, '#000000')).ok, false);
  const cfg = await (await fetch(`${url}/api/config`)).json();
  assert.equal(cfg.devLocationAllowed, false);
});
