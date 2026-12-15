import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';
import { IdTokens, type Jwk } from '../server/oauth.js';
import type { Mail } from '../server/mail.js';
import type { PlayerStats, ServerConfig } from '../shared/protocol.js';

// Stand-ins for Google's and Apple's signing keys, published the way they publish theirs.
const pair = () => generateKeyPairSync('rsa', { modulusLength: 2048 });
const google = pair(), apple = pair(), stranger = pair();
const jwk = (k: KeyObject, kid: string): Jwk => ({ ...(k.export({ format: 'jwk' }) as Jwk), kid, alg: 'RS256', use: 'sig' });
let googleKeys = [jwk(google.publicKey, 'g1')];
const keyFetches: string[] = [];
const fetchKeys = async (url: string) => {
  keyFetches.push(url);
  return { keys: url.includes('google') ? googleKeys : [jwk(apple.publicKey, 'a1')] };
};
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
/** An ID token as the provider's sign-in window gives it. */
function idToken(claims: Record<string, unknown>, key: KeyObject = google.privateKey, header: Record<string, unknown> = { alg: 'RS256', kid: 'g1' }) {
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64(header)}.${b64({ iat: now, exp: now + 3600, ...claims })}`;
  return `${body}.${sign('RSA-SHA256', Buffer.from(body), key).toString('base64url')}`;
}
const gToken = (sub: string, extra: Record<string, unknown> = {}) =>
  idToken({ iss: 'https://accounts.google.com', aud: 'g-client', sub, ...extra });
const aToken = (sub: string, extra: Record<string, unknown> = {}) =>
  idToken({ iss: 'https://appleid.apple.com', aud: 'a-services', sub, ...extra }, apple.privateKey, { alg: 'RS256', kid: 'a1' });

const mails: Mail[] = [];
let failMail = false;
let app: ReturnType<typeof createApp>;
let url = '';
const dir = mkdtempSync(join(tmpdir(), 'colorland-signin-'));

before(async () => {
  app = createApp({
    port: 0,
    dbPath: join(dir, 'signin.db'),
    gridLevel: 21,
    maxAccuracyMeters: 150,
    relaxedAccuracyMeters: 5000,
    maxSpeedMps: 120,
    devLocationAllowed: false,
    localTools: false,
    nearbyRadius: 1024,
    hoodProvider: null,
    boardCacheMs: 0,
    publicUrl: 'https://colorland.test',
    mailer: async (m) => {
      if (failMail) throw new Error('mail is down');
      mails.push(m);
    },
    googleClientId: 'g-client',
    appleClientId: 'a-services',
    contactEmail: 'help@colorland.test',
    idTokens: new IdTokens({ google: 'g-client', apple: 'a-services' }, fetchKeys),
  });
  url = `http://localhost:${await app.listen()}`;
});
after(() => app.close());

async function post(path: string, body: object, token?: string) {
  const r = await fetch(`${url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json()) as any };
}
const me = async (token: string) => {
  const r = await fetch(`${url}/api/me`, { headers: { authorization: `Bearer ${token}` } });
  return r.status === 200 ? ((await r.json()) as PlayerStats) : r.status;
};
/** The link in the last email, and its secret. */
const lastLink = (kind: 'confirm' | 'reset') => {
  const m = mails[mails.length - 1];
  const found = m.text.match(new RegExp(`https://colorland\\.test/\\?${kind}=([\\w-]+)`));
  assert.ok(found, m.text);
  return found[1];
};

test('ID tokens: genuine ones for this game pass; forged, foreign, expired or unsigned ones do not', async () => {
  const ids = new IdTokens({ google: 'g-client', apple: 'a-services' }, fetchKeys);
  assert.deepEqual(await ids.verify('google', gToken('111', { email: 'ann@example.com', email_verified: true, name: 'Ann Lee' })), {
    provider: 'google', subject: '111', email: 'ann@example.com', name: 'Ann Lee',
  });
  // Apple says "true" as a string; an unconfirmed email is not taken.
  assert.equal((await ids.verify('apple', aToken('a-9', { email: 'x@privaterelay.appleid.com', email_verified: 'true' }))).email, 'x@privaterelay.appleid.com');
  assert.equal((await ids.verify('google', gToken('112', { email: 'bob@example.com', email_verified: false }))).email, null);
  const fails = async (provider: 'google' | 'apple', token: string, msg: RegExp) => assert.rejects(ids.verify(provider, token), msg);
  await fails('google', idToken({ iss: 'https://accounts.google.com', aud: 'g-client', sub: '1' }, stranger.privateKey), /not valid/);
  await fails('google', gToken('1', { aud: 'someone-else' }), /not for this game/);
  await fails('google', gToken('1', { iss: 'https://evil.example' }), /not for this game/);
  await fails('apple', gToken('1'), /not valid|not for this game/); // a Google token offered as Apple's
  await fails('google', gToken('1', { exp: Math.floor(Date.now() / 1000) - 3600 }), /expired/);
  await fails('google', `${b64({ alg: 'none' })}.${b64({ iss: 'accounts.google.com', aud: 'g-client', sub: '1' })}.`, /not valid/);
  await fails('google', 'nonsense', /not valid/);
  // A key published after this started (they rotate keys): fetched when a token names it.
  const before = keyFetches.length;
  const rotated = pair();
  googleKeys = [...googleKeys, jwk(rotated.publicKey, 'g2')];
  const later = new IdTokens({ google: 'g-client' }, fetchKeys, () => Date.now() + 120_000);
  await later.verify('google', gToken('1'));
  assert.equal((await later.verify('google', idToken({ iss: 'accounts.google.com', aud: 'g-client', sub: '2' }, rotated.privateKey, { alg: 'RS256', kid: 'g2' }))).subject, '2');
  assert.ok(keyFetches.length > before);
  // Off without a client id.
  await assert.rejects(new IdTokens({}, fetchKeys).verify('apple', aToken('1')), /not set up/);
});

test('the privacy policy is served, with the contact address to ask about your data', async () => {
  const r = await fetch(`${url}/privacy`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') ?? '', /text\/html/);
  const html = await r.text();
  assert.match(html, /<h1>Privacy policy<\/h1>/);
  assert.match(html, /mailto:help@colorland\.test/);
  assert.match(html, /never\s+saved and never shown to anyone/);
});

test('with email on, the help page sends players who forgot their password to the log-in screen', async () => {
  const html = await (await fetch(`${url}/support`)).text();
  assert.match(html, /Forgot your password\?<\/strong> If your account has a confirmed email, use “Forgot password\?”/);
});

test('the server says which ways to sign in are set up', async () => {
  const c = (await (await fetch(`${url}/api/config`)).json()) as ServerConfig;
  assert.deepEqual(c.signIn, { email: true, google: 'g-client', apple: 'a-services' });
  assert.deepEqual(c.app, { minVersion: null, storeUrl: null }, 'unless the server says otherwise, every app version plays');
});

test('an email given at sign-up is confirmed by a link, then logs in and resets a forgotten password', async () => {
  mails.length = 0;
  const { body: reg } = await post('/api/register', { username: 'mailer1', password: 'secret123', email: 'Mailer1@Example.com' });
  assert.ok(reg.token, JSON.stringify(reg));
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, 'Mailer1@Example.com');
  assert.match(mails[0].subject, /Confirm/);
  let m = (await me(reg.token)) as PlayerStats;
  assert.deepEqual(m.account, { hasPassword: true, email: null, pendingEmail: 'Mailer1@Example.com', logins: [] });
  // Not confirmed yet: no logging in with it.
  assert.equal((await post('/api/login', { username: 'mailer1@example.com', password: 'secret123' })).status, 401);
  const confirm = lastLink('confirm');
  assert.deepEqual((await post('/api/email/confirm', { token: confirm })).body, { ok: true, email: 'Mailer1@Example.com' });
  assert.equal((await post('/api/email/confirm', { token: confirm })).status, 400, 'each link works once');
  m = (await me(reg.token)) as PlayerStats;
  assert.deepEqual(m.account, { hasPassword: true, email: 'Mailer1@Example.com', pendingEmail: null, logins: [] });
  // Logging in with it (any letter case).
  const byEmail = await post('/api/login', { username: 'MAILER1@example.com', password: 'secret123' });
  assert.equal(byEmail.body.username, 'mailer1');
  assert.deepEqual((await post('/api/login', { username: 'mailer1@example.com', password: 'nope' })).body, { error: 'Wrong email or password.' });
  // Someone else can't use it, and isn't told whose it is: their account is made and shows the
  // address as waiting, like any other, while its owner gets a note (no link: it can't be confirmed).
  mails.length = 0;
  const taken = await post('/api/register', { username: 'mailer2', password: 'secret123', email: 'mailer1@example.com' });
  assert.ok(taken.body.token, JSON.stringify(taken.body));
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, 'mailer1@example.com');
  assert.match(mails[0].text, /already belongs to your account/);
  assert.doesNotMatch(mails[0].text, /confirm=/);
  assert.equal(((await me(taken.body.token)) as PlayerStats).account?.pendingEmail, 'mailer1@example.com');
  assert.equal(app.store.playerByEmail('mailer1@example.com')?.username, 'mailer1');
  assert.equal((await post('/api/register', { username: 'mailer3', password: 'secret123', email: 'not-an-email' })).status, 400);

  // Forgot the password: by username or email, the link goes to the confirmed address.
  mails.length = 0;
  assert.deepEqual((await post('/api/password/forgot', { login: 'mailer1@example.com' })).body, { ok: true });
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, 'Mailer1@Example.com');
  assert.match(mails[0].subject, /Reset/);
  const reset = lastLink('reset');
  // The same answer for an account that doesn't exist, and nothing is sent.
  assert.deepEqual((await post('/api/password/forgot', { login: 'nobody-here' })).body, { ok: true });
  assert.equal(mails.length, 1);
  // A new password: every device is signed out, this one signed in.
  assert.equal((await post('/api/password/reset', { token: reset, password: '123' })).status, 400, 'too short');
  const done = await post('/api/password/reset', { token: reset, password: 'brandnew9' });
  assert.equal(done.body.username, 'mailer1');
  assert.equal(await me(reg.token), 401, 'the old device is signed out');
  assert.equal(typeof (await me(done.body.token)), 'object');
  assert.equal((await post('/api/password/reset', { token: reset, password: 'another99' })).status, 400, 'each link works once');
  assert.equal((await post('/api/login', { username: 'mailer1', password: 'brandnew9' })).status, 200);
  // A newer link replaces an older one.
  await post('/api/password/forgot', { login: 'mailer1' });
  const first = lastLink('reset');
  await post('/api/password/forgot', { login: 'mailer1' });
  assert.equal((await post('/api/password/reset', { token: first, password: 'another99' })).status, 400);
});

test('an email can be added, changed and removed from the profile', async () => {
  const { body } = await post('/api/register', { username: 'profiler', password: 'secret123' });
  mails.length = 0;
  const added = await post('/api/email', { email: 'pro@example.com' }, body.token);
  assert.equal(added.body.account.pendingEmail, 'pro@example.com');
  await post('/api/email/confirm', { token: lastLink('confirm') });
  assert.equal(((await me(body.token)) as PlayerStats).account?.email, 'pro@example.com');
  // Another account's address: answered like any other (its owner gets a note; nothing to confirm).
  mails.length = 0;
  const other = await post('/api/email', { email: 'MAILER1@example.com' }, body.token);
  assert.deepEqual(other.body.account, { hasPassword: true, email: 'pro@example.com', pendingEmail: 'MAILER1@example.com', logins: [] });
  assert.match(mails[0].text, /already belongs to your account/);
  // A change waits for its confirmation (the old one keeps working meanwhile), and can be called off.
  const change = await post('/api/email', { email: 'pro2@example.com' }, body.token);
  assert.deepEqual(change.body.account, { hasPassword: true, email: 'pro@example.com', pendingEmail: 'pro2@example.com', logins: [] });
  assert.equal((await post('/api/email/cancel', {}, body.token)).body.account.pendingEmail, null);
  // Mail that can't be sent: said so, nothing pending.
  failMail = true;
  assert.equal((await post('/api/email', { email: 'pro3@example.com' }, body.token)).status, 502);
  failMail = false;
  assert.equal(((await me(body.token)) as PlayerStats).account?.pendingEmail, null);
  // Removed.
  assert.equal((await post('/api/email', { email: null }, body.token)).body.account.email, null);
  assert.equal((await post('/api/email', { email: 'x@example.com' })).status, 401);
});

test('an address gets only a few emails an hour, however many accounts ask', async () => {
  mails.length = 0;
  for (const name of ['spam1', 'spam2']) {
    const { body } = await post('/api/register', { username: name, password: 'secret123' });
    for (let i = 0; i < 2; i++) {
      const r = await post('/api/email', { email: i ? 'Target@example.com' : 'target@example.com' }, body.token);
      assert.equal(r.body.account.pendingEmail.toLowerCase(), 'target@example.com', 'the same answer every time');
    }
  }
  assert.equal(mails.filter((m) => m.to.toLowerCase() === 'target@example.com').length, 3);
});

test('signing in with Google or Apple: a username the first time, the same account after', async () => {
  // First time: pick a username (one is suggested from the Google name).
  const first = await post('/api/signin/google', { token: gToken('g-100', { name: 'Zoë Walker', email: 'zoe@example.com', email_verified: true }) });
  assert.equal(first.body.needsName, true);
  assert.equal(first.body.suggestion, 'ZoeWalker');
  assert.equal(first.body.email, 'zoe@example.com');
  assert.equal((await post('/api/signin/finish', { ticket: first.body.ticket, username: 'mailer1' })).status, 409, 'taken');
  assert.deepEqual(
    (await post('/api/signin/finish', { ticket: first.body.ticket, username: 'BigDick99' })).body,
    { error: 'Please pick a different name: that one is not allowed.' },
  );
  // A name to suggest is never an offensive one.
  assert.equal((await post('/api/signin/google', { token: gToken('g-rude', { name: 'Shit Head' }) })).body.suggestion, 'player');
  assert.equal((await post('/api/signin/finish', { ticket: 'made-up', username: 'zoe' })).status, 400);
  const made = await post('/api/signin/finish', { ticket: first.body.ticket, username: 'zoe' });
  assert.equal(made.body.username, 'zoe');
  assert.equal(made.body.created, true);
  assert.deepEqual(((await me(made.body.token)) as PlayerStats).account, { hasPassword: false, email: 'zoe@example.com', pendingEmail: null, logins: ['google'] });
  assert.equal((await post('/api/signin/finish', { ticket: first.body.ticket, username: 'zoe2' })).status, 400, 'a ticket works once');
  // Next time: straight in.
  const again = await post('/api/signin/google', { token: gToken('g-100') });
  assert.equal(again.body.username, 'zoe');
  assert.equal(again.body.created, undefined);
  // Apple too, linked from the profile; then either opens the account.
  const linked = await post('/api/signin/apple/link', { token: aToken('a-100') }, made.body.token);
  assert.deepEqual(linked.body.account.logins, ['apple', 'google']);
  assert.equal((await post('/api/signin/apple', { token: aToken('a-100') })).body.username, 'zoe');
  // An Apple account that opens another player can't be linked.
  const other = await post('/api/register', { username: 'otherone', password: 'secret123' });
  assert.equal((await post('/api/signin/apple/link', { token: aToken('a-100') }, other.body.token)).status, 409);
  // Unlinking: not the last way in, while there's no password.
  assert.equal((await post('/api/signin/google/unlink', {}, made.body.token)).status, 200);
  assert.equal((await post('/api/signin/apple/unlink', {}, made.body.token)).status, 400);
  assert.equal((await post('/api/signin/google', { token: gToken('g-100') })).body.needsName, true, 'unlinked');
  const back = await post('/api/signin/google', { token: gToken('g-100', { email: 'zoe@example.com', email_verified: true }) });
  assert.equal(back.body.username, 'zoe', 'the confirmed email still finds it');
  // A forged token gets nowhere.
  assert.equal((await post('/api/signin/google', { token: idToken({ iss: 'accounts.google.com', aud: 'g-client', sub: 'g-100' }, stranger.privateKey) })).status, 401);
  assert.equal((await post('/api/signin/facebook', { token: 'x' })).status, 404);
});

test('a Google account with the confirmed email of an existing player opens that player', async () => {
  const r = await post('/api/signin/google', { token: gToken('g-200', { email: 'mailer1@EXAMPLE.com', email_verified: true }) });
  assert.equal(r.body.username, 'mailer1');
  assert.deepEqual(((await me(r.body.token)) as PlayerStats).account?.logins, ['google']);
  // An unconfirmed one doesn't.
  const s = await post('/api/signin/google', { token: gToken('g-201', { email: 'pro2@example.com', email_verified: false }) });
  assert.equal(s.body.needsName, true);
  assert.equal(s.body.suggestion, 'player');
});
