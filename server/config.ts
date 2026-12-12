const env = process.env;
const isProd = env.NODE_ENV === 'production';

export const config = {
  isProd,
  port: Number(env.PORT ?? 3001),
  dbPath: env.DB_PATH ?? 'data/colorland.db',
  /**
   * Grid level: the world is 2^level × 2^level pixels. 21 ≈ 19 m pixels at the equator
   * (≈13 m at 45° latitude). Raise to 22 for ~10 m pixels, lower to 20 for ~38 m pixels.
   * Changing this on a populated database re-maps existing pixels, so pick it before launch.
   */
  gridLevel: Number(env.GRID_LEVEL ?? 21),
  /**
   * Location fixes less precise than this are not accepted for painting. Phones with GPS
   * are usually within 5–30 m; laptops/desktops locate by Wi-Fi and are often off by
   * hundreds of metres, so development is lenient by default.
   */
  maxAccuracyMeters: Number(env.MAX_ACCURACY_M ?? (isProd ? 150 : 5000)),
  /** A location older than this no longer grants painting rights. */
  locationTtlMs: Number(env.LOCATION_TTL_MS ?? 2 * 60_000),
  /** Faster apparent movement than this (m/s) is treated as spoofing and ignored. */
  maxSpeedMps: Number(env.MAX_SPEED_MPS ?? 120),
  /** Players paint within this many cells of their own: 3 → a 7×7 block. */
  reachRadius: Number(env.REACH_RADIUS ?? 3),
  /** Fallback "nearby" leaderboard: a square this many cells either side (~13 km at 45°). */
  nearbyRadius: Number(env.NEARBY_RADIUS ?? 1024),
  /** Set NEIGHBOURHOODS=off to skip OpenStreetMap lookups and always use the radius. */
  neighbourhoods: env.NEIGHBOURHOODS !== 'off',
  /** Simulated locations are a development tool and are always refused in production. */
  devLocationAllowed: !isProd && env.ALLOW_DEV_LOCATION !== 'false',
};
