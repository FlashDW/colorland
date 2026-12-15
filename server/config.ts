import { APP_VERSION_RE } from '../shared/protocol.js';
import { defaultDbPath } from './storage.js';

const env = process.env;
/** A version like 1.0 or 1.2.3; anything else counts as not set. */
export const appVersion = (v: string | undefined) => (v && APP_VERSION_RE.test(v.trim()) ? v.trim() : undefined);
/** An https:// address; anything else counts as not set. */
export const httpsAddress = (v: string | undefined) => (v && /^https:\/\/[^\s"'<>]+$/i.test(v.trim()) ? v.trim() : undefined);
const isProd = env.NODE_ENV === 'production';
/** Hosted on Railway (it sets these on every service). */
export const onRailway = !!(env.RAILWAY_PROJECT_ID || env.RAILWAY_ENVIRONMENT_NAME || env.RAILWAY_ENVIRONMENT);

export const config = {
  isProd,
  port: Number(env.PORT ?? 3001),
  /** The SQLite database (see storage.ts: on Windows it is kept out of OneDrive). */
  dbPath: defaultDbPath(),
  /**
   * Grid level: the world is 2^level × 2^level pixels. 21 ≈ 19 m pixels at the equator
   * (≈13 m at 45° latitude). Raise to 22 for ~10 m pixels, lower to 20 for ~38 m pixels.
   * Changing this on a populated database re-maps existing pixels, so pick it before launch.
   */
  gridLevel: Number(env.GRID_LEVEL ?? 21),
  /**
   * Location fixes less precise than this are not accepted at all. Phones with GPS are usually
   * within 5–30 m.
   */
  maxAccuracyMeters: Number(env.MAX_ACCURACY_M ?? 150),
  /** Fixes less precise than this (metres) draw nothing: the trail would land on the wrong pixels. */
  drawAccuracyMeters: Number(env.DRAW_ACCURACY_M ?? 40),
  /**
   * The looser limit used with testing tools (development, or the host computer with --local-tools):
   * laptops and desktops locate by Wi-Fi and are often off by hundreds of metres.
   */
  relaxedAccuracyMeters: Number(env.RELAXED_ACCURACY_M ?? 5000),
  /** Faster apparent movement than this (m/s) is treated as a jump and the location refused. */
  maxSpeedMps: Number(env.MAX_SPEED_MPS ?? 120),
  /** Fallback "nearby" leaderboard: a square this many cells either side (~13 km at 45°). */
  nearbyRadius: Number(env.NEARBY_RADIUS ?? 1024),
  /** Set NEIGHBOURHOODS=off to skip OpenStreetMap lookups and always use the radius. */
  neighbourhoods: env.NEIGHBOURHOODS !== 'off',
  /** Look up neighbourhood borders ahead of time where players are: every 6 hours (PREPARE_BORDERS=off to stop). */
  prepareBorders: env.PREPARE_BORDERS === 'off' ? undefined : { everyMs: 6 * 3600_000 },
  /** Set PLACES=off to skip OpenStreetMap city/country lookups (city and country boards stay empty). */
  places: env.PLACES !== 'off',
  /** Development mode: every player gets the testing tools (simulated location, relaxed accuracy). */
  devLocationAllowed: !isProd && env.ALLOW_DEV_LOCATION !== 'false',
  /**
   * Production, but the person on the computer running the server (a browser on localhost, not
   * through a tunnel or proxy) still gets the testing tools. Used by the Play launchers.
   */
  localTools: env.LOCAL_TOOLS === '1' || process.argv.includes('--local-tools'),
  /**
   * Accounts (usernames, comma-separated) that may set their location by hand anywhere, live site
   * included: the "Simulate location" tool, without the looser accuracy. Not set: the owner's
   * account (OWNER in app.ts). LOCATION_TESTERS= (empty) turns it off.
   */
  locationTesters: env.LOCATION_TESTERS?.split(','),
  /**
   * Accounts (usernames, comma-separated) that look after the game: they see players' reports and
   * can rename or remove players, from the profile. Not set: the owner's account (OWNER in app.ts).
   */
  admins: env.ADMINS?.split(','),
  /**
   * Header with the visitor's real IP when hosted behind a proxy (see AppOptions.clientIpHeader).
   * Railway and Fly.io are recognised automatically; elsewhere set CLIENT_IP_HEADER, but only to a
   * header your host's proxy always overwrites, or visitors could fake their address.
   */
  clientIpHeader:
    env.CLIENT_IP_HEADER?.trim().toLowerCase() ||
    (onRailway ? 'x-real-ip' : env.FLY_APP_NAME ? 'fly-client-ip' : undefined),
  /** Daily copies of the database kept next to it (0 = none). */
  backups: Number(env.BACKUPS ?? 3),
  /**
   * The site's address, for the links in emails (PUBLIC_URL, e.g. https://colorland.example.com). On
   * Railway its own domain is used when this is not set.
   */
  publicUrl: env.PUBLIC_URL?.trim().replace(/\/+$/, '') || (env.RAILWAY_PUBLIC_DOMAIN ? `https://${env.RAILWAY_PUBLIC_DOMAIN}` : undefined),
  /**
   * Email (confirming addresses, password resets) through Resend: its API key and the sender, e.g.
   * "Colorland <hello@yourdomain.com>" (a domain verified in Resend).
   */
  resendApiKey: env.RESEND_API_KEY?.trim() || undefined,
  mailFrom: env.MAIL_FROM?.trim() || undefined,
  /** Sign in with Google: the OAuth client id (Google Cloud console, a "Web application" client). */
  googleClientId: env.GOOGLE_CLIENT_ID?.trim() || undefined,
  /** Sign in with Apple: the Services ID (Apple Developer account). */
  appleClientId: env.APPLE_CLIENT_ID?.trim() || undefined,
  /** Where players can ask about their data or have their account deleted (shown on /privacy). */
  contactEmail: env.CONTACT_EMAIL?.trim() || undefined,
  /**
   * The oldest version of the iPhone app that still works with this server (MIN_APP_VERSION, like
   * 1.1): older ones ask the player to update instead of starting the game. Not set (or not a
   * version): every version plays.
   */
  minAppVersion: appVersion(env.MIN_APP_VERSION),
  /** The app's App Store address (APP_STORE_URL, https://apps.apple.com/…), for the update button. */
  appStoreUrl: httpsAddress(env.APP_STORE_URL),
};
