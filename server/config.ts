import { defaultDbPath } from './storage.js';

const env = process.env;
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
   * Location fixes less precise than this are not accepted for painting. Phones with GPS are
   * usually within 5–30 m.
   */
  maxAccuracyMeters: Number(env.MAX_ACCURACY_M ?? 150),
  /**
   * The looser limit used with testing tools (development, or the host computer with --local-tools):
   * laptops and desktops locate by Wi-Fi and are often off by hundreds of metres.
   */
  relaxedAccuracyMeters: Number(env.RELAXED_ACCURACY_M ?? 5000),
  /** A location older than this no longer grants painting rights. */
  locationTtlMs: Number(env.LOCATION_TTL_MS ?? 2 * 60_000),
  /** Faster apparent movement than this (m/s) is treated as spoofing and ignored. */
  maxSpeedMps: Number(env.MAX_SPEED_MPS ?? 120),
  /** Players paint within this many cells of their own: 5 → an 11×11 block. */
  reachRadius: Number(env.REACH_RADIUS ?? 5),
  /** Paint charges per canvas: painting a pixel uses one; one comes back every CHARGE_SECONDS. */
  paintCharges: Number(env.PAINT_CHARGES ?? 50),
  chargeEveryMs: Number(env.CHARGE_SECONDS ?? 30) * 1000,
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
   * Header with the visitor's real IP when hosted behind a proxy (see AppOptions.clientIpHeader).
   * Railway and Fly.io are recognised automatically; elsewhere set CLIENT_IP_HEADER, but only to a
   * header your host's proxy always overwrites, or visitors could fake their address.
   */
  clientIpHeader:
    env.CLIENT_IP_HEADER?.trim().toLowerCase() ||
    (onRailway ? 'x-real-ip' : env.FLY_APP_NAME ? 'fly-client-ip' : undefined),
  /** Daily copies of the database kept next to it (0 = none). */
  backups: Number(env.BACKUPS ?? 3),
};
