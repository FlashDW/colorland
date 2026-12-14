import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { LoginProvider } from './db.js';

/**
 * Signing in with Google or Apple. The browser gets a signed ID token from Google's or Apple's own
 * sign-in window and sends it here; this checks it is genuine (signed with the provider's published
 * keys), meant for this game (its client id), and still valid, and says which account it is.
 */
export interface Identity {
  provider: LoginProvider;
  /** The provider's id for the account (never changes). */
  subject: string;
  /** The account's email, when the provider vouches for it (Apple's may be a private relay address). */
  email: string | null;
  /** A name to suggest for the username (Google only: Apple gives it to the browser, once). */
  name: string | null;
}

const ISSUERS: Record<LoginProvider, string[]> = {
  google: ['accounts.google.com', 'https://accounts.google.com'],
  apple: ['https://appleid.apple.com'],
};
const KEYS_URL: Record<LoginProvider, string> = {
  google: 'https://www.googleapis.com/oauth2/v3/certs',
  apple: 'https://appleid.apple.com/auth/keys',
};
/** Keys are fetched again after this long, or sooner when a token names a key not seen yet. */
const KEYS_TTL_MS = 6 * 3600_000;
/** ...but not more often than this. */
const KEYS_RETRY_MS = 60_000;
/** Clocks may disagree by this much. */
const SKEW_S = 120;

/** A public key as the providers publish them (JSON Web Key). */
export interface Jwk {
  kty?: string;
  kid?: string;
  n?: string;
  e?: string;
  [k: string]: unknown;
}
export type FetchKeys = (url: string) => Promise<{ keys: Jwk[] }>;
const fetchKeys: FetchKeys = async (url) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`keys: HTTP ${r.status}`);
  return (await r.json()) as { keys: Jwk[] };
};

export class SignInError extends Error {}

const part = (s: string) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as Record<string, unknown>;

export class IdTokens {
  private keys = new Map<LoginProvider, { byKid: Map<string, KeyObject>; at: number }>();
  private loading = new Map<LoginProvider, Promise<void>>();

  /**
   * `clientIds`: this game's client id with each provider (Google: the OAuth client id; Apple: the
   * Services ID). A provider without one is off.
   */
  constructor(
    private clientIds: Partial<Record<LoginProvider, string>>,
    private fetcher: FetchKeys = fetchKeys,
    private now: () => number = Date.now,
  ) {}

  enabled(provider: LoginProvider) {
    return !!this.clientIds[provider];
  }

  private async load(provider: LoginProvider) {
    const run = (async () => {
      const { keys } = await this.fetcher(KEYS_URL[provider]);
      const byKid = new Map<string, KeyObject>();
      for (const k of keys ?? []) {
        if (k.kty !== 'RSA' || !k.kid) continue;
        try {
          byKid.set(k.kid, createPublicKey({ key: k as Extract<Parameters<typeof createPublicKey>[0], { format: 'jwk' }>['key'], format: 'jwk' }));
        } catch {
          // (a key this can't read is skipped)
        }
      }
      this.keys.set(provider, { byKid, at: this.now() });
    })();
    this.loading.set(provider, run);
    try {
      await run;
    } finally {
      this.loading.delete(provider);
    }
  }

  private async key(provider: LoginProvider, kid: string): Promise<KeyObject | undefined> {
    const have = this.keys.get(provider);
    const stale = !have || this.now() - have.at > KEYS_TTL_MS;
    const unknown = !have?.byKid.has(kid) && (!have || this.now() - have.at > KEYS_RETRY_MS);
    if (stale || unknown) await (this.loading.get(provider) ?? this.load(provider));
    return this.keys.get(provider)?.byKid.get(kid);
  }

  /** The account an ID token is for; throws SignInError if it isn't genuine, for this game, or valid. */
  async verify(provider: LoginProvider, token: unknown): Promise<Identity> {
    const audience = this.clientIds[provider];
    if (!audience) throw new SignInError(`Signing in with ${provider === 'google' ? 'Google' : 'Apple'} is not set up here.`);
    if (typeof token !== 'string' || token.length > 8192) throw new SignInError('That sign-in is not valid.');
    const [h, p, sig] = token.split('.');
    let header: Record<string, unknown>, claims: Record<string, unknown>;
    try {
      header = part(h);
      claims = part(p);
    } catch {
      throw new SignInError('That sign-in is not valid.');
    }
    if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !sig) throw new SignInError('That sign-in is not valid.');
    let key: KeyObject | undefined;
    try {
      key = await this.key(provider, header.kid);
    } catch {
      throw new SignInError('Could not check that sign-in right now. Try again in a moment.');
    }
    if (!key || !verify('RSA-SHA256', Buffer.from(`${h}.${p}`), key, Buffer.from(sig, 'base64url'))) {
      throw new SignInError('That sign-in is not valid.');
    }
    const now = this.now() / 1000;
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!ISSUERS[provider].includes(String(claims.iss)) || !aud.includes(audience)) throw new SignInError('That sign-in is not for this game.');
    if (typeof claims.exp !== 'number' || claims.exp < now - SKEW_S) throw new SignInError('That sign-in has expired. Try again.');
    if (typeof claims.iat === 'number' && claims.iat > now + SKEW_S) throw new SignInError('That sign-in is not valid.');
    if (typeof claims.sub !== 'string' || !claims.sub) throw new SignInError('That sign-in is not valid.');
    // (Apple writes "true" as a string.)
    const verified = claims.email_verified === true || claims.email_verified === 'true';
    const email = verified && typeof claims.email === 'string' && claims.email.length <= 254 ? claims.email : null;
    const name = provider === 'google' && typeof claims.name === 'string' ? claims.name : null;
    return { provider, subject: claims.sub, email, name };
  }
}
