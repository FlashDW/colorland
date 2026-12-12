/**
 * Leaderboards by area (neighbourhood, city, country, world) and time frame (day … all time),
 * and the city/country lookups behind them. Uses its own server and database.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { io as connect, type Socket } from 'socket.io-client';
import { createApp, type AppOptions } from '../server/app.js';
import { Store } from '../server/db.js';
import { Places, parseNominatim, PLACE_TILE_LEVEL, type PlaceInfo } from '../server/places.js';
import { lngLatToCell } from '../shared/grid.js';
import type { Leaderboard, LocationStatus, PaintResult } from '../shared/protocol.js';

const LEVEL = 21;
const DAY = 24 * 3600_000;
const dir = mkdtempSync(join(tmpdir(), 'colorland-boards-'));

const PARIS = { lat: 48.8584, lng: 2.2945 };
const LYON = { lat: 45.764, lng: 4.8357 };
const BERLIN = { lat: 52.52, lng: 13.405 };
const ROME = { lat: 41.9, lng: 12.5 }; // looked up slowly
const SEA = { lat: 0.5, lng: -30 };
const FAIL = { lat: 10.5, lng: 10.5 }; // lookups fail

const inBox = (lat: number, lng: number, p: { lat: number; lng: number }, d = 0.1) =>
  Math.abs(lat - p.lat) < d && Math.abs(lng - p.lng) < d;
const place = (cc: string, city: string, country: string): PlaceInfo => ({
  city: { key: `city:${cc}::${city.toLowerCase()}`, name: city },
  country: { key: `country:${cc}`, name: country },
});

let lookups = 0;
let releaseRome = () => {};
const romeGate = new Promise<void>((r) => (releaseRome = r));
/** A fake OpenStreetMap: a few cities, the open sea, a slow place and a broken one. */
const fakePlaces = async (lng: number, lat: number): Promise<PlaceInfo> => {
  lookups++;
  if (inBox(lat, lng, FAIL)) throw new Error('HTTP 503');
  if (inBox(lat, lng, ROME)) {
    await romeGate;
    return place('it', 'Rome', 'Italy');
  }
  if (inBox(lat, lng, PARIS)) return place('fr', 'Paris', 'France');
  if (inBox(lat, lng, LYON)) return place('fr', 'Lyon', 'France');
  if (inBox(lat, lng, BERLIN)) return place('de', 'Berlin', 'Germany');
  return { city: null, country: null };
};

const opts: AppOptions = {
  port: 0,
  dbPath: join(dir, 'boards.db'),
  gridLevel: LEVEL,
  maxAccuracyMeters: 150,
  relaxedAccuracyMeters: 5000,
  locationTtlMs: 120_000,
  maxSpeedMps: 120,
  devLocationAllowed: false,
  localTools: false,
  reachRadius: 3,
  nearbyRadius: 1024,
  hoodProvider: null,
  placeProvider: fakePlaces,
  placeWaitMs: 300,
  boardCacheMs: 0,
};

let app: ReturnType<typeof createApp>;
let url = '';
const sockets: Socket[] = [];
const tokens: Record<string, string> = {};
const teams: Record<string, 'red' | 'blue'> = {};

async function register(username: string) {
  const r = await fetch(`${url}/api/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: 'secret123' }),
  });
  const body = (await r.json()) as { token: string; team: 'red' | 'blue' };
  tokens[username] = body.token;
  teams[username] = body.team;
}
async function enter(username: string, at: { lat: number; lng: number }) {
  const s = connect(url, { auth: { token: tokens[username] }, transports: ['websocket'], forceNew: true });
  sockets.push(s);
  await new Promise<void>((res, rej) => {
    s.on('connect', () => res());
    s.on('connect_error', rej);
  });
  const loc = (await s.emitWithAck('location', { ...at, accuracy: 10 })) as LocationStatus;
  assert.ok(loc.ok);
  return s;
}
const paint = (s: Socket, x: number, y: number) => s.emitWithAck('paint', { canvas: 'free', x, y, color: '#3366ff' }) as Promise<PaintResult>;
const cellOf = (p: { lat: number; lng: number }) => lngLatToCell(p.lng, p.lat, LEVEL);

async function board(scope: string, period = 'all', at?: { lat: number; lng: number }, as?: string): Promise<Leaderboard> {
  const c = at ? cellOf(at) : undefined;
  const q = `canvas=free&scope=${scope}&period=${period}${c ? `&x=${c.x}&y=${c.y}` : ''}`;
  const r = await fetch(`${url}/api/leaderboard?${q}`, { headers: as ? { authorization: `Bearer ${tokens[as]}` } : {} });
  assert.equal(r.status, 200, await r.clone().text());
  return r.json() as Promise<Leaderboard>;
}
const ranking = (b: Leaderboard) => b.entries.map((e) => [e.username, e.value]);

before(async () => {
  app = createApp(opts);
  url = `http://localhost:${await app.listen()}`;
  for (const name of ['ann', 'ben', 'cat', 'dan']) await register(name);
});
after(async () => {
  sockets.forEach((s) => s.close());
  releaseRome();
  await app.close();
});

test('city, country and world leaderboards, over every time frame', async () => {
  const ann = await enter('ann', PARIS);
  const ben = await enter('ben', LYON);
  const cat = await enter('cat', BERLIN);
  // Asking for your city's board waits for the first lookup, so the paints below are stamped at once.
  for (const p of [PARIS, LYON, BERLIN]) assert.equal((await board('city', 'all', p)).area?.status, undefined);

  const paris = cellOf(PARIS), lyon = cellOf(LYON), berlin = cellOf(BERLIN);
  for (let i = 0; i < 3; i++) assert.ok((await paint(ann, paris.x + i, paris.y)).ok);
  for (let i = 0; i < 2; i++) assert.ok((await paint(ben, lyon.x + i, lyon.y)).ok);
  for (let i = 0; i < 4; i++) assert.ok((await paint(cat, berlin.x + i, berlin.y)).ok);

  const parisBoard = await board('city', 'all', PARIS);
  assert.deepEqual(parisBoard.area && [parisBoard.area.name, parisBoard.area.kind], ['Paris', 'city']);
  assert.deepEqual(ranking(parisBoard), [['ann', 3]]);
  assert.equal(parisBoard.players, 1);
  const france = await board('country', 'all', LYON);
  assert.equal(france.area?.name, 'France');
  assert.deepEqual(ranking(france), [['ann', 3], ['ben', 2]], 'a country counts all its cities');
  assert.equal(france.teams.red + france.teams.blue, 5);
  assert.deepEqual(ranking(await board('country', 'all', BERLIN)), [['cat', 4]]);
  assert.deepEqual(ranking(await board('world')), [['cat', 4], ['ann', 3], ['ben', 2]]);

  // Age the pixels: ann painted two of hers 2 days ago, ben one of his 400 days ago, cat all 40 days ago.
  const db = new DatabaseSync(opts.dbPath);
  const age = (x: number, y: number, ms: number) =>
    db.prepare("UPDATE pixels SET updated_at = ? WHERE canvas = 'free' AND x = ? AND y = ?").run(Date.now() - ms, x, y);
  age(paris.x + 1, paris.y, 2 * DAY);
  age(paris.x + 2, paris.y, 2 * DAY);
  age(lyon.x + 1, lyon.y, 400 * DAY);
  for (let i = 0; i < 4; i++) age(berlin.x + i, berlin.y, 40 * DAY);
  db.close();

  assert.deepEqual(ranking(await board('world', 'day')), [['ann', 1], ['ben', 1]]);
  assert.deepEqual(ranking(await board('world', 'week')), [['ann', 3], ['ben', 1]]);
  assert.deepEqual(ranking(await board('world', 'month')), [['ann', 3], ['ben', 1]]);
  assert.deepEqual(ranking(await board('world', 'year')), [['cat', 4], ['ann', 3], ['ben', 1]]);
  assert.deepEqual(ranking(await board('world', 'all')), [['cat', 4], ['ann', 3], ['ben', 2]], 'all time ignores age');
  assert.deepEqual(ranking(await board('country', 'day', PARIS)), [['ann', 1], ['ben', 1]]);
  assert.deepEqual(ranking(await board('city', 'day', PARIS)), [['ann', 1]]);
  assert.deepEqual(ranking(await board('country', 'month', BERLIN)), [], 'nothing recent in Germany');
  assert.equal((await board('world', 'day')).players, 2);
  const week = await board('world', 'week');
  assert.equal(week.teams.red + week.teams.blue, 4);

  // The neighbourhood board (here the radius around you) has time frames too.
  assert.deepEqual(ranking(await board('hood', 'all', PARIS)), [['ann', 3]]);
  assert.deepEqual(ranking(await board('hood', 'day', PARIS)), [['ann', 1]]);

  // Signed in, the board says where you stand, tied players sharing a rank.
  assert.deepEqual((await board('world', 'day', undefined, 'ben')).you, { rank: 1, value: 1 });
  assert.deepEqual((await board('world', 'day', undefined, 'cat')).you, { rank: null, value: 0 });
  assert.deepEqual((await board('world', 'all', undefined, 'ann')).you, { rank: 2, value: 3 });
  assert.deepEqual((await board('world', 'all', undefined, 'dan')).you, { rank: null, value: 0 });
  assert.deepEqual((await board('country', 'year', LYON, 'ben')).you, { rank: 2, value: 1 });
  assert.equal((await board('world', 'day')).you, undefined, 'no place without signing in');
});

test('pixels painted while their city is still being looked up are counted once it is known', async () => {
  const dan = await enter('dan', ROME); // starts the (slow) lookup
  const waiting = await board('city', 'all', ROME);
  assert.deepEqual(waiting.area, { id: null, name: 'Your city', kind: 'city', status: 'pending' });
  assert.deepEqual(waiting.entries, []);
  const rome = cellOf(ROME);
  assert.ok((await paint(dan, rome.x, rome.y)).ok);
  releaseRome();
  const city = await board('city', 'all', ROME);
  assert.equal(city.area?.name, 'Rome');
  assert.deepEqual(ranking(city), [['dan', 1]]);
  assert.deepEqual(ranking(await board('country', 'day', ROME)), [['dan', 1]]);
});

test('at sea there is no city or country; failed lookups are explained and not retried at once', async () => {
  const sea = await board('city', 'all', SEA);
  assert.deepEqual(sea.area, { id: null, name: 'Your city', kind: 'city', status: 'ready' });
  assert.equal((await board('country', 'all', SEA)).area?.name, 'Your country');
  const before = lookups;
  const failed = await board('country', 'all', FAIL);
  assert.equal(failed.area?.status, 'failed');
  await board('country', 'all', FAIL);
  assert.equal(lookups - before, 1, 'a failed tile waits before it is tried again');
});

test('leaderboard requests are checked; "nearby" still means the neighbourhood board', async () => {
  const status = async (q: string) => (await fetch(`${url}/api/leaderboard?${q}`)).status;
  assert.equal(await status('canvas=free&scope=galaxy'), 400);
  assert.equal(await status('canvas=free&period=decade'), 400);
  assert.equal(await status('canvas=free&scope=city'), 400, 'a city board needs your location');
  assert.equal(await status('canvas=moon'), 400);
  const c = cellOf(PARIS);
  const old = (await (await fetch(`${url}/api/leaderboard?canvas=free&scope=nearby&x=${c.x}&y=${c.y}`)).json()) as Leaderboard;
  assert.equal(old.scope, 'hood');
  assert.equal(old.period, 'all');
  const world = await board('world');
  assert.equal(world.scope, 'world');
  assert.equal(world.period, 'all');
  assert.equal(world.players, 4, 'all time, the world board counts every registered player');
});

test('Places: older pixels get their city and country in the background', async () => {
  const store = new Store(join(dir, 'places.db'));
  const zed = store.createPlayer('zed', 'x');
  let calls = 0;
  const places = new Places(store, (lng, lat) => (calls++, fakePlaces(lng, lat)), LEVEL, 1000);
  const shift = LEVEL - PLACE_TILE_LEVEL;
  const p = cellOf(PARIS), s = cellOf(SEA);
  store.paint('free', p.x, p.y, 0xff0000, zed.id);
  store.paint('battle', p.x, p.y, 0xff0000, zed.id);
  store.paint('free', s.x, s.y, 0xff0000, zed.id);
  assert.equal(store.unplacedTiles(shift, 10).length, 2);
  places.backfill();
  const paris = await places.at(p.x, p.y);
  await places.at(s.x, s.y);
  assert.equal(calls, 2);
  assert.equal(paris?.city?.name, 'Paris');
  assert.deepEqual(await places.at(s.x, s.y), { city: null, country: null });
  assert.equal(store.unplacedTiles(shift, 10).length, 0, 'every pixel is placed, the one at sea as "none"');
  for (const canvas of ['free', 'battle'] as const) {
    assert.deepEqual(store.boardRows(canvas, 0, { kind: 'city', id: paris!.city!.id }).map((r) => [r.username, r.value]), [['zed', 1]]);
  }
  // A pixel painted without a stamp in a tile that is already known is filled in without a lookup.
  store.paint('free', p.x + 1, p.y, 0xff0000, zed.id);
  places.backfill();
  assert.equal(calls, 2);
  assert.equal(store.boardRows('free', 0, { kind: 'country', id: paris!.country!.id })[0].value, 2);
  // Repainting a pixel without a stamp keeps the one it has.
  store.paint('free', p.x, p.y, 0x00ff00, zed.id, null);
  assert.equal(store.boardRows('free', 0, { kind: 'country', id: paris!.country!.id })[0].value, 2);
  store.close();
});

test('a database from before city and country boards is upgraded in place', () => {
  const path = join(dir, 'v2.db');
  const store = new Store(path);
  const p = store.createPlayer('old', 'x');
  store.paint('free', 10, 20, 0xff0000, p.id, { city: 1, country: 1 });
  store.close();
  // Turn it back into a version-2 database: no city/country columns or tables.
  const db = new DatabaseSync(path);
  db.exec(`
    DROP INDEX pixels_city; DROP INDEX pixels_country; DROP INDEX pixels_unplaced; DROP INDEX pixels_recent;
    ALTER TABLE pixels DROP COLUMN city; ALTER TABLE pixels DROP COLUMN country;
    DROP TABLE areas; DROP TABLE place_tiles;
    PRAGMA user_version = 2;
  `);
  db.close();
  const upgraded = new Store(path);
  assert.equal(upgraded.region('free', 0, 0, 100, 100).length, 1, 'pixels are kept');
  assert.equal(upgraded.statsById(p.id).free.owned, 1);
  assert.deepEqual(upgraded.unplacedTiles(LEVEL - PLACE_TILE_LEVEL, 10).map((t) => ({ ...t })), [{ tx: 0, ty: 0 }], 'and wait for a lookup');
  assert.deepEqual(upgraded.boardRows('free', 0).map((r) => [r.username, r.value]), [['old', 1]]);
  upgraded.close();
  const check = new DatabaseSync(path);
  assert.equal((check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 3);
  check.close();
  new Store(path).close(); // opening again is a no-op
});

test('OpenStreetMap (Nominatim) replies are read into a city and a country', () => {
  const paris = parseNominatim({
    address: { city: 'Paris', state: 'Île-de-France', country: 'France', country_code: 'fr', suburb: 'Gros-Caillou' },
  });
  assert.deepEqual(paris, {
    city: { key: 'city:fr:île-de-france:paris', name: 'Paris' },
    country: { key: 'country:fr', name: 'France' },
  });
  const village = parseNominatim({ address: { village: 'Gruyères', state: 'Fribourg', country: 'Switzerland', country_code: 'ch' } });
  assert.equal(village.city?.name, 'Gruyères');
  const springfieldIL = parseNominatim({ address: { city: 'Springfield', state: 'Illinois', country_code: 'us', country: 'United States' } });
  const springfieldMA = parseNominatim({ address: { city: 'Springfield', state: 'Massachusetts', country_code: 'us', country: 'United States' } });
  assert.notEqual(springfieldIL.city?.key, springfieldMA.city?.key, 'same-named cities stay apart');
  assert.deepEqual(parseNominatim({ error: 'Unable to geocode' }), { city: null, country: null });
  const countryOnly = parseNominatim({ address: { country: 'Antarctica', country_code: 'aq' } });
  assert.deepEqual(countryOnly, { city: null, country: { key: 'country:aq', name: 'Antarctica' } });
});
