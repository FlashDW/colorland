import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

const KEYLEN = 64;

function scryptAsync(password: string, salt: Buffer, keylen: number): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password, salt, keylen, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

/** Hashes a password with scrypt and a random salt: "scrypt$<salt>$<hash>". Runs off the main thread. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, KEYLEN);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  if (!stored) return false;
  const [scheme, saltHex, hashHex] = stored.split('$');
  if (scheme !== 'scrypt' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = await scryptAsync(password, Buffer.from(saltHex, 'hex'), expected.length);
  return timingSafeEqual(expected, actual);
}

/** A new random session token (given to the device; only its hash is stored). */
export const newToken = () => randomBytes(24).toString('base64url');
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export const PASSWORD_MIN = 6;
export const validPassword = (p: unknown): p is string =>
  typeof p === 'string' && p.length >= PASSWORD_MIN && p.length <= 200;

/**
 * A hash of a random password nobody knows: checked against when there is no account (or it has no
 * password), so a wrong login takes as long either way and doesn't tell who has an account.
 */
const NOBODY = 'scrypt$11dc402b155cc587826f83f04158d2db$9b15947e8053cbb0e9a5bcf395f04fed2cfcdf52e94888b74fad8cf24fcb620e29ee258d0db164fe2c484c5c88e4750979115ef95e26de7ba719bb2dcc61e96a';

/** Checks a password against a stored hash, taking as long when there is none. */
export async function checkPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  const ok = await verifyPassword(password, stored ?? NOBODY);
  return ok && !!stored;
}

/**
 * The part of an IP address one visitor controls, for limits: an IPv4 address, or an IPv6
 * address's /64 network (one connection usually gets a whole /64, so each of its addresses
 * shouldn't get its own allowance).
 */
export function ipKey(ip: string): string {
  const bare = ip.trim().replace(/^\[|\]$/g, '').split('%')[0];
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(bare);
  if (mapped) return mapped[1];
  if (!bare.includes(':')) return bare;
  // Groups, with "::" expanded and a trailing dotted IPv4 part counted as two.
  const part = (s: string) => (s ? s.split(':').flatMap((g) => (g.includes('.') ? ['0', '0'] : [g])) : []);
  const [head, tail] = bare.split('::');
  const h = part(head);
  const t = tail === undefined ? [] : part(tail);
  const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return `${groups.slice(0, 4).map((g) => (parseInt(g, 16) || 0).toString(16)).join(':')}::/64`;
}

/**
 * Counts attempts per key inside a sliding window, to slow down password guessing and mass
 * sign-ups. (Account security only; drawing has no limits.) Count an attempt before any slow
 * check, so a burst of requests sent at once can't all get past the limit, and take it back with
 * `forgive` (or `reset`) when it turns out fine.
 */
export class Throttle {
  private hits = new Map<string, number[]>();

  constructor(
    private limit: number,
    private windowMs: number,
    private maxKeys = 50_000,
  ) {}

  private recent(key: string, now: number) {
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length) this.hits.set(key, list);
    else this.hits.delete(key);
    return list;
  }

  /** Milliseconds until `key` may try again, or 0 if it may now. */
  retryAfter(key: string, now = Date.now()): number {
    const list = this.recent(key, now);
    return list.length >= this.limit ? this.windowMs - (now - list[0]) : 0;
  }

  record(key: string, now = Date.now()) {
    const list = this.recent(key, now);
    list.push(now);
    // Most recently used last, so the memory guard drops the keys idle longest.
    this.hits.delete(key);
    this.hits.set(key, list);
    if (this.hits.size > this.maxKeys) this.prune(now);
  }

  /** Takes back the attempt counted at `at` (it went through). */
  forgive(key: string, at: number) {
    const list = this.hits.get(key);
    const i = list ? list.lastIndexOf(at) : -1;
    if (i < 0) return;
    list!.splice(i, 1);
    if (!list!.length) this.hits.delete(key);
  }

  reset(key: string) {
    this.hits.delete(key);
  }

  /**
   * Memory guard: drops what has expired, then the keys idle longest. Never everything at once,
   * or making lots of new keys would lift every lockout.
   */
  private prune(now: number) {
    for (const [k, list] of this.hits) if (now - list[list.length - 1] >= this.windowMs) this.hits.delete(k);
    for (const k of this.hits.keys()) {
      if (this.hits.size <= this.maxKeys * 0.9) break;
      this.hits.delete(k);
    }
  }
}
