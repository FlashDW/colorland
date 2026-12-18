import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { io as connect, type Socket } from 'socket.io-client';
import { createApp, OWNER, type AppOptions } from '../server/app.js';
import { nameProblem } from '../server/names.js';
import { appVersion, httpsAddress } from '../server/config.js';
import { versionBefore, type PlayerStats, type ReportedPlayer, type ServerConfig } from '../shared/protocol.js';

const dir = mkdtempSync(join(tmpdir(), 'paperirl-safety-'));
const opts: AppOptions = {
  port: 0,
  dbPath: join(dir, 'safety.db'),
  gridLevel: 21,
  maxAccuracyMeters: 150,
  relaxedAccuracyMeters: 5000,
  maxSpeedMps: 120,
  devLocationAllowed: false,
  localTools: false,
  nearbyRadius: 1024,
  hoodProvider: null,
  boardCacheMs: 0,
  contactEmail: 'help@paperirl.test',
  admins: ['Boss', ' ', 'Deputy'],
  publicUrl: 'https://paperirl.test',
  minAppVersion: '1.1',
  appStoreUrl: 'https://apps.apple.com/app/id123',
};

let app: ReturnType<typeof createApp>;
let url = '';
const sockets: Socket[] = [];
before(async () => {
  app = createApp(opts);
  url = `http://localhost:${await app.listen()}`;
});
after(async () => {
  sockets.forEach((s) => s.close());
  await app.close();
});

async function post(path: string, body: object, token?: string) {
  const r = await fetch(`${url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json()) as any };
}
const get = async (path: string, token?: string) => {
  const r = await fetch(`${url}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: r.status, body: (await r.json()) as any };
};
const signUp = async (username: string) => {
  const r = await post('/api/register', { username, password: 'secret123' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.token as string;
};
const reports = async (token: string) => (await get('/api/admin/reports', token)).body.players as ReportedPlayer[];
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('plainly offensive usernames, and ones passing for staff, are refused; ordinary names are not', () => {
  const fine = [
    'wbk2011', 'Dickens', 'therapist_jo', 'Pornchai', 'Sussex99', 'Scunthorpe', 'Fukuda', 'Nigeria_fan', 'Analyst',
    'Cocktail', 'Hancock', 'grape', 'Spicy', 'Raccoon', 'mod_fan2', 'Nazir', 'Bassist', 'pass_word', 'Admiral',
    'ClassAct', 'Penistone', 'Cumberland', 'Matsushita', 'Shitake',
  ];
  for (const name of fine) assert.equal(nameProblem(name), null, name);
  const offensive = [
    'BigDick99', 'f_u_c_k', 'fuuuck', 'n1gger', 'hitler88', 'xXporn0Xx', 'kkk', '455', 'Mike_Ass', 'shit', 'BullShit',
    'cocksucker', 'SiegHeil',
  ];
  for (const name of offensive) assert.match(nameProblem(name) ?? '', /not allowed/, name);
  for (const name of ['admin', 'Admin_Jo', 'paperirl_team', 'PaperIRL', 'Moderator', 'support', 'OFFICIAL']) {
    assert.match(nameProblem(name) ?? '', /staff/, name);
  }
});

test('a new account can\'t take an offensive name', async () => {
  const r = await post('/api/register', { username: 'BigDick99', password: 'secret123' });
  assert.deepEqual(r, { status: 400, body: { error: 'Please pick a different name: that one is not allowed.' } });
  assert.equal((await post('/api/register', { username: 'admin', password: 'secret123' })).status, 400);
  assert.equal(app.store.playerByName('BigDick99'), undefined);
});

test('players can report another player; whoever looks after the game sees the reports', async () => {
  const boss = await signUp('boss');
  const amy = await signUp('amy');
  const ben = await signUp('ben');
  await signUp('rudename');

  // Who may report, whom, and why.
  assert.equal((await post('/api/report', { username: 'rudename', reason: 'name' })).status, 401, 'visitors log in first');
  assert.equal((await post('/api/report', { username: 'nobody-here', reason: 'name' }, amy)).status, 404);
  assert.equal((await post('/api/report', { username: 'amy', reason: 'name' }, amy)).status, 400, 'not yourself');
  assert.deepEqual((await post('/api/report', { username: 'rudename', reason: 'spite' }, amy)).body, { error: 'Pick a reason.' });

  assert.deepEqual((await post('/api/report', { username: 'rudename', reason: 'name', note: 'not nice' }, amy)).body, { ok: true });
  // Reporting again replaces your report; another player's adds one.
  await pause(5);
  assert.equal((await post('/api/report', { username: 'RudeName', reason: 'other', note: `  ${'x'.repeat(400)}  ` }, amy)).status, 200);
  await pause(5);
  assert.equal((await post('/api/report', { username: 'rudename', reason: 'cheating' }, ben)).status, 200);
  await pause(5);
  assert.equal((await post('/api/report', { username: 'ben', reason: 'other' }, amy)).status, 200);

  // Only whoever looks after the game sees them (ADMINS here; the owner where none are named).
  assert.equal((await get('/api/admin/reports', amy)).status, 403);
  assert.equal((await get('/api/admin/reports')).status, 403);
  assert.equal((await get('/api/me', boss)).body.isAdmin, true);
  assert.equal('isAdmin' in (await get('/api/me', amy)).body, false);
  assert.equal('isAdmin' in (await get('/api/players/boss')).body, false, 'not on the public profile');
  const list = await reports(boss);
  assert.deepEqual(list.map((p) => p.username), ['ben', 'rudename'], 'the most recently reported first');
  const rude = list[1];
  assert.deepEqual(rude.reports.map((r) => [r.by, r.reason]), [['ben', 'cheating'], ['amy', 'other']]);
  assert.equal(rude.reports[1].note, 'x'.repeat(300), 'notes are trimmed and kept short');
});

test('whoever looks after the game can give a player a plain name, dismiss reports, and remove a player', async () => {
  const boss = (await post('/api/login', { username: 'boss', password: 'secret123' })).body.token as string;
  const amy = (await post('/api/login', { username: 'amy', password: 'secret123' })).body.token as string;
  const rude = (await post('/api/login', { username: 'rudename', password: 'secret123' })).body.token as string;

  // Players can't use the tools, and nobody can use them on whoever looks after the game.
  const deputy = await signUp('deputy');
  for (const path of ['/api/admin/rename', '/api/admin/remove', '/api/admin/dismiss', '/api/admin/reset-link']) {
    assert.equal((await post(path, { username: 'rudename' }, amy)).status, 403, path);
  }
  for (const path of ['/api/admin/rename', '/api/admin/remove', '/api/admin/reset-link']) {
    assert.equal((await post(path, { username: 'boss' }, deputy)).status, 403, `${path} on another admin`);
    assert.equal((await post(path, { username: 'boss' }, boss)).status, 400, `${path} on yourself`);
  }
  // (Reports about anyone can be dismissed, an admin's included.)
  assert.equal((await post('/api/admin/dismiss', { username: 'boss' }, deputy)).status, 200);
  assert.equal((await post('/api/admin/rename', { username: 'no-such-player' }, boss)).status, 404);
  assert.equal((await post('/api/admin/rename', { username: 'rudename', to: 'amy' }, boss)).status, 409, 'a taken name');

  // Renamed while playing: their game hears of it at once, and they stay logged in.
  const s = connect(url, { auth: { token: rude }, transports: ['websocket'], forceNew: true });
  sockets.push(s);
  await new Promise<void>((res, rej) => (s.on('connect', () => res()), s.on('connect_error', rej)));
  await new Promise((r) => setTimeout(r, 100));
  const heard = new Promise<PlayerStats>((res) => s.on('me', (m: PlayerStats) => m.username !== 'rudename' && res(m)));
  const renamed = await post('/api/admin/rename', { username: 'rudename' }, boss);
  assert.equal(renamed.status, 200);
  const to = renamed.body.username as string;
  assert.match(to, /^player\d{4}$/);
  assert.equal((await heard).username, to);
  assert.equal((await get('/api/me', rude)).body.username, to);
  assert.equal((await get('/api/players/rudename')).status, 404);
  assert.equal((await get(`/api/players/${to}`)).status, 200);
  assert.deepEqual((await reports(boss)).map((p) => p.username), ['ben'], 'their reports are dealt with');
  // The old name is free again; a name the owner picks is fine too.
  assert.equal((await post('/api/admin/rename', { username: to, to: 'calmname' }, boss)).body.username, 'calmname');

  // Dismissing: looked at, nothing to do.
  assert.deepEqual((await post('/api/admin/dismiss', { username: 'ben' }, boss)).body, { ok: true });
  assert.deepEqual(await reports(boss), []);

  // Removing: the account is deleted, as if they deleted it themselves (and their reports with it).
  assert.equal((await post('/api/report', { username: 'amy', reason: 'other' }, rude)).status, 200);
  assert.equal((await post('/api/admin/remove', { username: 'boss' }, boss)).status, 400, 'not yourself');
  const gone = new Promise<string>((res) => s.on('disconnect', res));
  assert.deepEqual((await post('/api/admin/remove', { username: 'calmname' }, boss)).body, { ok: true });
  assert.equal(await gone, 'io server disconnect');
  assert.equal(app.store.playerByName('calmname'), undefined);
  assert.equal((await get('/api/me', rude)).status, 401);
  assert.deepEqual(await reports(boss), [], 'reports they sent went with them');
});

test('a player who forgot their password gets back in with a link from the owner', async () => {
  const boss = (await post('/api/login', { username: 'boss', password: 'secret123' })).body.token as string;
  const kim = await signUp('kim');
  const r = await post('/api/admin/reset-link', { username: 'KIM' }, boss);
  assert.equal(r.status, 200);
  const url = new URL(r.body.url as string);
  assert.equal(url.origin, 'https://paperirl.test');
  const link = url.searchParams.get('reset')!;
  assert.ok(link.length >= 20);
  // Making another replaces it.
  const again = new URL((await post('/api/admin/reset-link', { username: 'kim' }, boss)).body.url as string).searchParams.get('reset')!;
  assert.equal((await post('/api/password/reset', { token: link, password: 'new-secret' })).status, 400, 'the first link is gone');
  assert.equal((await post('/api/password/reset', { token: again, password: 'short' })).status, 400, 'a password long enough');
  const done = await post('/api/password/reset', { token: again, password: 'new-secret' });
  assert.equal(done.status, 200);
  assert.equal(done.body.username, 'kim');
  assert.equal((await get('/api/me', kim)).status, 401, 'logged out everywhere else');
  assert.equal((await post('/api/login', { username: 'kim', password: 'new-secret' })).status, 200);
  assert.equal((await post('/api/password/reset', { token: again, password: 'other-secret' })).status, 400, 'once only');
});

test('deleting an account removes the reports about it and the ones it sent', async () => {
  const eve = await signUp('eve');
  const fay = await signUp('fay');
  assert.equal((await post('/api/report', { username: 'fay', reason: 'name' }, eve)).status, 200);
  assert.equal((await post('/api/report', { username: 'eve', reason: 'name' }, fay)).status, 200);
  assert.deepEqual((await post('/api/account/delete', { password: 'secret123' }, eve)).body, { ok: true });
  const db = (app.store as unknown as { db: DatabaseSync }).db;
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM reports').get() as { n: number }).n, 0);
  assert.equal((await get('/api/players/fay')).status, 200);
});

test('with no ADMINS, the owner\'s own account (made before the cutoff) looks after the game', async () => {
  const solo = createApp({ ...opts, dbPath: join(dir, 'owner.db'), admins: undefined });
  const base = `http://localhost:${await solo.listen()}`;
  try {
    const make = async (username: string) =>
      (await (await fetch(`${base}/api/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password: 'secret123' }),
      })).json()).token as string;
    const admin = async (token: string) =>
      ((await (await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${token}` } })).json()) as PlayerStats).isAdmin === true;
    const owner = await make(OWNER.username);
    const other = await make('boss');
    const db = (solo.store as unknown as { db: DatabaseSync }).db;
    db.prepare('UPDATE players SET created_at = ?').run(OWNER.madeBefore - 86_400_000);
    assert.equal(await admin(owner), true);
    assert.equal(await admin(other), false, 'ADMINS of another server mean nothing here');
    db.prepare('UPDATE players SET created_at = ?').run(OWNER.madeBefore);
    assert.equal(await admin(owner), false, 'the name taken later, elsewhere');
  } finally {
    await solo.close();
  }
});

test('the terms of use are a page of their own', async () => {
  const r = await fetch(`${url}/terms`);
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /<title>[^<]*Terms of use/);
  assert.match(html, /help@paperirl\.test/);
  assert.match(html, /report/i);
});

test('the help page answers the usual questions and says how to get in touch', async () => {
  const r = await fetch(`${url}/support`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') ?? '', /text\/html/);
  const html = await r.text();
  assert.match(html, /<title>[^<]*Help/);
  assert.match(html, /mailto:help@paperirl\.test/);
  for (const topic of [/location/i, /Delete account/, /Report/, /Block/, /href="\/privacy"/, /href="\/terms"/]) assert.match(html, topic);
  // No email on this server: no "Forgot password?" to send players to, but a way back in.
  assert.doesNotMatch(html, /Forgot password\?/);
  assert.match(html, /Forgot your password\?<\/strong> If you joined with Google or Apple/);
});

test('a player sends at most 20 reports a day', async () => {
  const gus = await signUp('gus');
  const names = Array.from({ length: 21 }, (_, i) => `target${i}`);
  for (const n of names) await signUp(n);
  const statuses: number[] = [];
  for (const n of names) statuses.push((await post('/api/report', { username: n, reason: 'other' }, gus)).status);
  assert.deepEqual([statuses.filter((s) => s === 200).length, statuses.filter((s) => s === 429).length], [20, 1]);
});

test('the iPhone app\'s pages may call the server from their own origin; other sites get no such answer', async () => {
  const preflight = await fetch(`${url}/api/login`, {
    method: 'OPTIONS',
    headers: { origin: 'capacitor://localhost', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'capacitor://localhost');
  assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /authorization/);
  for (const path of ['/api/config', '/tiles/3/4/2.png', '/api/leaderboard?scope=world&period=all']) {
    const r = await fetch(`${url}${path}`, { headers: { origin: 'capacitor://localhost' } });
    assert.equal(r.headers.get('access-control-allow-origin'), 'capacitor://localhost', path);
    assert.match(r.headers.get('vary') ?? '', /Origin/i, path);
  }
  const elsewhere = await fetch(`${url}/api/config`, { headers: { origin: 'https://example.com' } });
  assert.equal(elsewhere.headers.get('access-control-allow-origin'), null);
  assert.match(elsewhere.headers.get('vary') ?? '', /Origin/i, 'caches keep the two answers apart');
});

test('the server names the oldest iPhone app that still works with it, and where to get a newer one', async () => {
  const c = (await (await fetch(`${url}/api/config`, { headers: { origin: 'capacitor://localhost' } })).json()) as ServerConfig;
  assert.deepEqual(c.app, { minVersion: '1.1', storeUrl: 'https://apps.apple.com/app/id123' });

  // How an app compares its own version with that.
  assert.equal(versionBefore('1.0', '1.1'), true);
  assert.equal(versionBefore('1.0.9', '1.1'), true);
  assert.equal(versionBefore('1.2', '1.10'), true, 'numbers, not text');
  assert.equal(versionBefore('1', '1.0.1'), true);
  for (const [v, min] of [['1.1', '1.1'], ['1.1.0', '1.1'], ['1.10', '1.2'], ['2', '1.9.9'], ['1.1.1', '1.1']]) {
    assert.equal(versionBefore(v, min), false, `${v} is not before ${min}`);
  }
  // Something unreadable on either side never shuts an app out.
  for (const v of ['', 'dev', '1.0-beta', '1.2.3.4', ' 1.0', 'v1.0', '1..0']) assert.equal(versionBefore(v, '9'), false, v);
  assert.equal(versionBefore('1.0', 'soon'), false);

  // The Railway variables: anything that isn't a version or an https:// address is left out.
  assert.deepEqual(['1.1', ' 2.0.1 ', 'x', '1.0 beta', '', undefined].map(appVersion), ['1.1', '2.0.1', undefined, undefined, undefined, undefined]);
  assert.deepEqual(
    ['https://apps.apple.com/app/id1', 'http://apps.apple.com/app/id1', 'javascript:alert(1)', 'https://a b', undefined].map(httpsAddress),
    ['https://apps.apple.com/app/id1', undefined, undefined, undefined, undefined],
  );
});
