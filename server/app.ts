import express, { type Request, type Response } from 'express';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { Server, type Socket } from 'socket.io';
import { Store, type LoginProvider, type Painted, type Player } from './db.js';
import { IdTokens, SignInError, type Identity } from './oauth.js';
import { confirmMail, resetMail, takenMail, type Mailer } from './mail.js';
import { privacyPage } from './privacy.js';
import { supportPage } from './support.js';
import { termsPage } from './terms.js';
import { TileRenderer } from './tiles.js';
import { nameProblem } from './names.js';
import { checkPassword, hashPassword, hashToken, ipKey, newToken, PASSWORD_MIN, Throttle, validPassword, verifyPassword } from './auth.js';
import { readFileSync } from 'node:fs';
import { hoodOutline, Neighbourhoods, pointInRings, TILE_LEVEL as HOOD_TILE_LEVEL, type Hood, type HoodProvider } from './neighbourhoods.js';
import { Places, PLACE_TILE_LEVEL, type PlaceProvider, type ShapeProvider } from './places.js';
import {
  CHUNK_SIZE,
  cellSizeMeters,
  chunkKey,
  chunkOf,
  gridToLngLat,
  haversine,
  lineCells,
  lngLatToCell,
  type Cell,
  type Span,
} from '../shared/grid.js';
import {
  BOARD_SCOPES,
  LATE_FIX_MAX_MS,
  PERIODS,
  PERIOD_MS,
  TEAM_CODE,
  TRIP_UPLOAD_MAX,
  TRIP_UPLOAD_PATH,
  noTeams,
  type AreaMap,
  type AreaScope,
  type AuthResult,
  type ChunkRuns,
  type BoardScope,
  type DrawStatus,
  type DrawnStep,
  type FillEvent,
  type Leaderboard,
  type LeaderboardEntry,
  type LocationPayload,
  type LocationStatus,
  type Account,
  type Period,
  type PlayerStats,
  type ReportedPlayer,
  type ReportReason,
  type ServerConfig,
  type SignInReply,
  type Team,
  type TripUploadReply,
} from '../shared/protocol.js';
import { runsOf, spansOf } from '../shared/runs.js';
import { holesAt, inSpans, spanIndex, type SpanIndex } from './enclose.js';

export interface AppOptions {
  port: number;
  dbPath: string;
  gridLevel: number;
  /** Strictest accepted location precision (metres), for ordinary players. */
  maxAccuracyMeters: number;
  /** Looser precision for players who have the testing tools (it also applies to drawing). */
  relaxedAccuracyMeters: number;
  /** Faster apparent movement than this (m/s) is treated as a jump and the location refused. */
  maxSpeedMps: number;
  /** Location fixes less precise than this (metres) draw nothing (default 40). */
  drawAccuracyMeters?: number;
  /** Everyone gets testing tools (simulated location, relaxed accuracy): development only. */
  devLocationAllowed: boolean;
  /** Only browsers on the host computer itself (not via tunnel/proxy) get the testing tools. */
  localTools: boolean;
  /**
   * Usernames that may set their location by hand from anywhere (no looser accuracy). Not given:
   * the owner's account (see OWNER).
   */
  locationTesters?: string[];
  /**
   * Usernames that look after the game: they see players' reports, and can rename and remove
   * players. Not given: the owner's account (see OWNER).
   */
  admins?: string[];
  nearbyRadius: number;
  /** Where neighbourhood boundaries come from; null disables lookups (radius fallback only). */
  hoodProvider: HoodProvider | null;
  /** How long a local leaderboard waits for a first neighbourhood lookup (default 12 s). */
  hoodWaitMs?: number;
  /** Where city and country names come from; null turns city and country boards off. */
  placeProvider?: PlaceProvider | null;
  /** Where city outlines come from (for drawing city borders); null: none. */
  shapeProvider?: ShapeProvider | null;
  /** How long a city or country leaderboard waits for a first lookup (default 8 s). */
  placeWaitMs?: number;
  /** How long a leaderboard is reused before it is counted again (default 10 s). */
  boardCacheMs?: number;
  /**
   * Look up neighbourhood borders ahead of time wherever players have been or drawn, and next to
   * those: a first round soon after start, then one every `everyMs` (off when not given).
   */
  prepareBorders?: { everyMs: number; firstAfterMs?: number; pauseMs?: number };
  staticDir?: string;
  /** The clock location fixes are timed by (tests move it on). */
  now?: () => number;
  /**
   * When hosted behind a provider's proxy, the request header that carries the visitor's real IP
   * (set by that proxy, overwriting anything the visitor sent), e.g. x-real-ip on Railway.
   * Without it, every visitor would look like the proxy, and share one sign-up/log-in limit.
   */
  clientIpHeader?: string;
  /** Sends email (confirming addresses, password resets); null or missing: email is off. */
  mailer?: Mailer | null;
  /** The site's address for links in emails (development: the address a request came to). */
  publicUrl?: string;
  /** Sign in with Google / Apple: this game's client ids (missing: off). */
  googleClientId?: string;
  appleClientId?: string;
  /** Shown on the privacy policy, for questions about your data and deleting accounts. */
  contactEmail?: string;
  /** The oldest iPhone app version that still works with this server: older ones ask to be updated. */
  minAppVersion?: string;
  /** The iPhone app's App Store page, for the button on that request. */
  appStoreUrl?: string;
  /** Checks Google and Apple sign-ins (tests give one with their own keys). */
  idTokens?: IdTokens;
}

/** Server-side knowledge of where a connected player is. Never sent to other players. */
interface PlayerLocation {
  lat: number;
  lng: number;
  cell: Cell;
  at: number;
  simulated: boolean;
}

const USERNAME_RE = /^[A-Za-z0-9_\-.]{3,20}$/;
/** A plausible email address (trimmed), or null. */
const emailAddress = (v: string) => {
  const e = v.trim();
  return e.length <= 254 && /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]{2,}$/.test(e) ? e : null;
};

const isLoopback = (addr?: string) => addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
type Headers = Record<string, string | string[] | undefined>;
/** Headers that mean a request was relayed by a proxy or tunnel (e.g. Cloudflare) rather than made directly. */
const PROXY_HEADERS = ['cf-connecting-ip', 'cf-ray', 'x-forwarded-for', 'forwarded', 'x-real-ip'];
const isProxied = (headers: Headers) => PROXY_HEADERS.some((h) => headers[h] !== undefined);

/** The visitor's IP. Behind the local Cloudflare tunnel every request comes from localhost. */
export function clientIp(addr: string | undefined, headers: Headers, trustedHeader?: string): string {
  if (trustedHeader) {
    const v = headers[trustedHeader];
    // A list is "client, proxy, …" with the hosting proxy's own entry last: take that one.
    const ip = (Array.isArray(v) ? v.at(-1) : v)?.split(',').at(-1)?.trim();
    if (ip) return ip;
  }
  if (isLoopback(addr)) {
    const cf = headers['cf-connecting-ip'];
    if (typeof cf === 'string' && cf) return cf;
    const xff = headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff) return xff.split(',')[0].trim();
  }
  return addr ?? 'unknown';
}

/** The Host header names this computer (a tunnel or a rebinding web page would name another site). */
const LOCAL_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

/** True for a browser on the computer running the server (not through a tunnel or proxy). */
export const isDirectLocal = (addr: string | undefined, headers: Headers) =>
  isLoopback(addr) && !isProxied(headers) && typeof headers.host === 'string' && LOCAL_HOST_RE.test(headers.host);
const EDIT_REPLAY_LIMIT = 50_000;
const MAX_REPLAY_CELLS = 4096;
/** Most blocks sent for one heat-map view (the busiest ones). */
const HEAT_LIMIT = 20_000;
/** Players listed on a leaderboard. */
const BOARD_TOP = 20;
/** How often pixels drawn before their area was known get their city and country filled in. */
const BACKFILL_EVERY_MS = 120_000;
/** Largest map views (degrees across) that show neighbourhood or city borders. */
const HOOD_VIEW_MAX = 0.8;
const CITY_VIEW_MAX = 8;
/** Views up to this size (degrees) also look up a few points, so nearby cities get borders. */
const CITY_SAMPLE_MAX = 1.5;

// ---- drawing ----
/**
 * Two fixes further apart than this in time or distance are not joined by a line: a new stretch
 * starts (any speed draws, so a car's fixes a few seconds apart still join up).
 */
const DRAW_GAP_MS = 120_000;
const DRAW_GAP_M = 1_000;
/**
 * Getting back within this many pixels of the trail drawn on this trip (not only onto it) closes a
 * loop too, for GPS that doesn't quite meet up.
 */
const LOOP_REACH = 2;
/**
 * How many pixels walked (repeats included) a stretch remembers for getting back near it, about
 * 2,500 km: older ones are forgotten.
 */
const LOOP_PATH_MAX = 200_000;
/**
 * The stretch of trail being drawn, for getting back near it (GPS that doesn't quite meet up): every
 * pixel walked, in order (with repeats), and when each was last walked on (its position in the walk,
 * counted from the stretch's start, `walkStart` being how many of the oldest have been forgotten).
 */
interface Stretch {
  walk: Cell[];
  walkStart: number;
  lastWalked: Map<number, number>;
}
const newStretch = (): Stretch => ({ walk: [], walkStart: 0, lastWalked: new Map() });
/**
 * A trip being drawn, kept across connections (see `trips`): its stretch, its last point (whichever
 * device sent it: a page's connection, or the iPhone app while the phone is locked) and when it last
 * drew.
 */
interface KeptTrip {
  trip: number;
  stretch: Stretch;
  last: PlayerLocation | null;
  at: number;
}
/** Loops with up to this many pixels inside are filled in at once; bigger ones in the background. */
const FILL_NOW = 20_000;
/** Pixels filled per turn in the background (a few hundredths of a second, so the game stays quick). */
const FILL_BATCH = 16_000;

/** What closing loops on one move added up to. */
interface Loops {
  /** Pixels inside small loops, filled in at once. */
  inside: Cell[];
  /** What big loops surround, to fill in the background (with their fill's id). */
  later: { spans: Span[]; id: number }[];
  /** Pixels of the short lines that closed loops ending near this trip's trail rather than on it. */
  links: Cell[];
  /** Loops that surrounded something. */
  count: number;
  /** Each loop's fill, for the map to show it flooding in. */
  shapes: FillShape[];
}

/** A loop's fill as the map is told about it ('fill' event). */
interface FillShape {
  id: number;
  spans: Span[];
  /** The cell that closed it. */
  at: Cell;
  count: number;
  big: boolean;
}

/** Fill events carry at most this many rows (huge loops send every few rows). */
const FILL_EVENT_ROWS = 4096;

/** A big loop being filled in the background, a batch at a time. */
interface FillJob {
  playerId: number;
  team: Team;
  spans: Span[];
  /** Where it has got to: the span, and the next x along it. */
  span: number;
  x: number;
  filled: number;
  lastUpdate: number;
  /** When the loop was closed (its time in the history). */
  closedAt: number;
  /** Its cells, for looking up: they count as the team's while waiting (more loops can close on them). */
  rows: SpanIndex;
  /** Its 'fill' event's id ('fillDone' follows when it is done). */
  id: number;
}

/** Country names by ISO code, from the country borders that ship with the game. */
const COUNTRY_NAMES = new Map<string, string>(
  (JSON.parse(readFileSync(new URL('../shared/countries.json', import.meta.url), 'utf8')) as GeoJSON.FeatureCollection).features.map(
    (f) => [f.properties!.id as string, f.properties!.name as string],
  ),
);

/**
 * The game's owner: their account, made before this date (so whoever takes the name on another
 * server isn't). With no LOCATION_TESTERS they may set their location by hand, and with no ADMINS
 * they look after the game (reports, renaming and removing players).
 */
export const OWNER = { username: 'wbk2011', madeBefore: Date.UTC(2026, 11, 16) };

/** Where the app's pages run: the iPhone app (Capacitor), and an Android one should there be one. */
export const APP_ORIGINS = new Set(['capacitor://localhost', 'https://localhost', 'http://localhost']);

export function createApp(opts: AppOptions) {
  const L = opts.gridLevel;
  const store = new Store(opts.dbPath, L);
  const hoods = new Neighbourhoods(store, opts.hoodProvider, opts.hoodWaitMs);
  const places = new Places(store, opts.placeProvider ?? null, L, opts.placeWaitMs, opts.shapeProvider ?? null);
  const drawAccuracy = opts.drawAccuracyMeters ?? 40;
  const clock = opts.now ?? Date.now;
  /**
   * The trip each player is drawing (by player id), with its stretch of trail, kept across connections
   * for as long as fixes can come late: a phone coming back from the background (the iPhone app
   * records the walk meanwhile) or out of a dead zone reconnects, and getting back near the trail
   * should still close a loop then (see 'draw').
   */
  const trips = new Map<number, KeptTrip>();

  // ---- achievements and levels (see shared/levels.ts) ----
  /** Counts a stretch of drawing toward the player's achievements. */
  const recordDrawing = (playerId: number, team: Team, painted: Painted[], meters: number, loops: number) => {
    // A day counts when something turned your color (not walks over your own team's).
    const days = painted.length ? [{ kind: 'days' as const, mark: Math.floor(Date.now() / 86_400_000) }] : [];
    const captured = painted.filter((p) => p.prevTeam !== null && p.prevTeam !== team).length;
    store.recordProgress(playerId, { painted: painted.length, distance: Math.round(meters), captured, loops }, days);
  };
  type Someone = { id: number; username: string } | null | undefined;
  const nameSet = (names?: string[]) => names && new Set(names.map((u) => u.trim().toLowerCase()).filter(Boolean));
  const isOwner = (p: Someone) => !!p && p.username.toLowerCase() === OWNER.username && store.createdAt(p.id) < OWNER.madeBefore;
  const testers = nameSet(opts.locationTesters);
  const admins = nameSet(opts.admins);
  /** May set their location by hand: a named tester, or with no list, the owner. */
  const isTester = (p: Someone) => !!p && (testers ? testers.has(p.username.toLowerCase()) : isOwner(p));
  /** Looks after the game: a named admin, or with no list, the owner. */
  const isAdmin = (p: Someone) => !!p && (admins ? admins.has(p.username.toLowerCase()) : isOwner(p));
  /** A player's own stats: with their progress toward achievements. */
  const ownStats = (id: number): PlayerStats => {
    const stats = store.statsById(id);
    const who = { id, username: stats.username };
    return {
      ...stats,
      progress: store.progress(id),
      ...(isTester(who) && { canSetLocation: true as const }),
      ...(isAdmin(who) && { isAdmin: true as const }),
    };
  };

  const backfill = () => {
    try {
      places.backfill();
      void places.backfillShapes();
    } catch (e) {
      console.error('[places] backfill failed', e);
    }
  };
  const backfillTimers = opts.placeProvider
    ? [setTimeout(backfill, 2000).unref(), setInterval(backfill, BACKFILL_EVERY_MS).unref()]
    : [];
  // Once a day, the counts of pixels drawn over 400 days ago are merged (no time frame goes so far back).
  const compact = () => {
    try {
      store.compactCounts();
    } catch (e) {
      console.error('[store] merging old counts failed', e);
    }
  };
  const compactTimers = [setTimeout(compact, 60_000).unref(), setInterval(compact, 24 * 3600_000).unref()];
  // ---- neighbourhood borders, looked up ahead of time ----
  // Wherever players have been located or have drawn (busiest first), then the areas around
  // those, so the Local tab and its borders are ready before anyone opens them there.
  let preparing: Promise<number> | null = null;
  let closing = false;
  const prepareBorders = (): Promise<number> => {
    if (preparing) return preparing;
    const active = store.activeTiles(HOOD_TILE_LEVEL, L, PLACE_TILE_LEVEL);
    const seen = new Set(active.map((t) => `${t.x}:${t.y}`));
    const around: { x: number; y: number }[] = [];
    const last = 2 ** HOOD_TILE_LEVEL - 1;
    for (const t of active) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const x = t.x + dx;
          const y = t.y + dy;
          if (x < 0 || y < 0 || x > last || y > last || seen.has(`${x}:${y}`)) continue;
          seen.add(`${x}:${y}`);
          around.push({ x, y });
        }
      }
    }
    const todo = [...active, ...around].slice(0, 600);
    const started = Date.now();
    preparing = hoods
      .prepare(todo, { pauseMs: opts.prepareBorders?.pauseMs, stopped: () => closing })
      .then((made) => {
        if (made) {
          const min = ((Date.now() - started) / 60_000).toFixed(1);
          console.log(`[neighbourhoods] prepared ${made} area lookup${made === 1 ? '' : 's'} ahead of time (${min} min, ${todo.length} areas checked)`);
        }
        return made;
      })
      .catch((e) => {
        console.error('[neighbourhoods] preparing borders failed', e);
        return 0;
      })
      .finally(() => (preparing = null));
    return preparing;
  };
  const prepareTimers =
    opts.prepareBorders && opts.hoodProvider
      ? [
          setTimeout(() => void prepareBorders(), opts.prepareBorders.firstAfterMs ?? 30_000).unref(),
          setInterval(() => void prepareBorders(), opts.prepareBorders.everyMs).unref(),
        ]
      : [];

  const tiles = new TileRenderer(store, L);
  const app = express();
  // The iPhone app runs these same pages from its own origin (see APP_ORIGINS) and calls this
  // server from there, which browsers allow only when the server says so. (Log-ins are tokens the
  // pages send themselves, never cookies, so this lets no other site act as a player.)
  app.use((req, res, next) => {
    res.vary('Origin');
    const origin = req.headers.origin;
    if (origin && APP_ORIGINS.has(origin)) {
      res.set({
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Headers': 'authorization, content-type',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Expose-Headers': 'Retry-After',
        'Access-Control-Max-Age': '3600',
      });
      if (req.method === 'OPTIONS') return void res.status(204).end();
    }
    next();
  });
  // (The iPhone app's trip uploads are bigger: see TRIP_UPLOAD_PATH.)
  const smallJson = express.json({ limit: '16kb' });
  app.use((req, res, next) => (req.path === TRIP_UPLOAD_PATH ? next() : smallJson(req, res, next)));
  const http = createServer(app);
  const io = new Server(http, { cors: { origin: true } });

  const publicConfig: ServerConfig = {
    gridLevel: L,
    chunkSize: CHUNK_SIZE,
    overviewMaxZoom: L - 8,
    devLocationAllowed: false,
    maxAccuracyMeters: opts.maxAccuracyMeters,
    nearbyRadius: opts.nearbyRadius,
    signIn: {
      email: !!opts.mailer && (!!opts.publicUrl || opts.devLocationAllowed),
      google: opts.googleClientId ?? null,
      apple: opts.appleClientId ?? null,
    },
    app: { minVersion: opts.minAppVersion ?? null, storeUrl: opts.appStoreUrl ?? null },
  };
  const n = 2 ** L;
  const maxChunk = n / CHUNK_SIZE;
  const isCellInt = (v: number) => Number.isInteger(v) && v >= 0 && v < n;

  const tokenOf = (req: Request) => String(req.headers.authorization ?? '').replace(/^Bearer /, '');
  const playerOf = (req: Request) => store.playerByToken(tokenOf(req));
  const authResult = (p: Player, token: string): AuthResult => ({ token, username: p.username, team: p.team });

  // Slow down password guessing and mass sign-ups (account security only — drawing has no limits).
  const loginByName = new Throttle(10, 15 * 60_000);
  const loginByIp = new Throttle(50, 15 * 60_000);
  const signupByIp = new Throttle(20, 60 * 60_000);
  const passwordByPlayer = new Throttle(10, 15 * 60_000);
  /** Who is asking, for these limits: their IP (an IPv6 address by its /64 network). */
  const visitor = (req: Request) => ipKey(clientIp(req.socket.remoteAddress, req.headers, opts.clientIpHeader));
  const tooMany = (res: Response, ms: number) =>
    res.status(429).json({ error: `Too many attempts. Try again in ${Math.max(1, Math.ceil(ms / 60_000))} min.` });
  // Emails: at most a few an hour to any one account, and from any one address.
  const mailByPlayer = new Throttle(5, 60 * 60_000);
  const mailByIp = new Throttle(20, 60 * 60_000);
  const mailTo = new Throttle(3, 60 * 60_000);
  const mailer = opts.mailer ?? null;
  const emailOn = publicConfig.signIn.email;
  /** Where links in emails lead: the site's address (in development, the address the request came to). */
  const siteUrl = (req: Request) =>
    opts.publicUrl ?? (opts.devLocationAllowed ? String(req.headers.origin ?? `${req.protocol}://${req.headers.host}`) : null);
  const idTokens = opts.idTokens ?? new IdTokens({ google: opts.googleClientId, apple: opts.appleClientId });
  /** How the player can sign in (sent to them only). */
  const accountOf = (id: number): Account => ({
    hasPassword: store.hasPassword(id),
    email: store.emailOf(id),
    pendingEmail: store.pendingEmail(id),
    logins: store.loginsOf(id),
  });
  /** Tells the player's open devices how they can sign in now. */
  const accountChanged = (id: number) => io.to(`p:${id}`).emit('me', { ...ownStats(id), account: accountOf(id) });

  /** Ends the live connections of signed-out devices so they stop drawing immediately. */
  const disconnectSessions = (playerId: number, keep?: string) => {
    const keepHash = keep ? hashToken(keep) : null;
    for (const s of io.sockets.sockets.values()) {
      if (s.data.player?.id === playerId && s.data.tokenHash !== keepHash && !store.playerByTokenHash(s.data.tokenHash)) {
        s.disconnect(true);
      }
    }
  };

  // ---------- HTTP API ----------
  /**
   * What a given connection may do: testing tools are for development or the host computer only;
   * the accounts in `locationTesters` may also set their location by hand, from anywhere.
   */
  const perksFor = (addr: string | undefined, headers: Parameters<typeof isDirectLocal>[1], player?: Player) => {
    const tools = opts.devLocationAllowed || (opts.localTools && isDirectLocal(addr, headers));
    return {
      simulate: tools || isTester(player),
      maxAccuracy: tools ? opts.relaxedAccuracyMeters : opts.maxAccuracyMeters,
      drawAccuracy: tools ? Math.max(drawAccuracy, opts.relaxedAccuracyMeters) : drawAccuracy,
    };
  };

  app.get('/api/config', (req, res) => {
    const perks = perksFor(req.socket.remoteAddress, req.headers);
    res.json({ ...publicConfig, devLocationAllowed: perks.simulate, maxAccuracyMeters: perks.maxAccuracy } satisfies ServerConfig);
  });

  app.post('/api/register', async (req, res) => {
    const username = String(req.body?.username ?? '').trim();
    const password = req.body?.password;
    if (!USERNAME_RE.test(username)) {
      return res.status(400).json({ error: 'Use 3–20 letters, numbers, dots, dashes or underscores.' });
    }
    const unfit = nameProblem(username);
    if (unfit) return res.status(400).json({ error: unfit });
    if (!validPassword(password)) return res.status(400).json({ error: `Use a password of at least ${PASSWORD_MIN} characters.` });
    // An email is optional (and only taken where email is set up): a link is sent to confirm it.
    const rawEmail = emailOn ? String(req.body?.email ?? '').trim() : '';
    const email = rawEmail ? emailAddress(rawEmail) : null;
    if (rawEmail && !email) return res.status(400).json({ error: "That email address doesn't look right.", field: 'email' });
    // Sign-ups from the computer running the server are never limited; visitors are. Counted before
    // the slow part, so a burst of sign-ups sent at once can't all get through.
    const local = isDirectLocal(req.socket.remoteAddress, req.headers);
    const ip = visitor(req);
    const now = Date.now();
    const wait = local ? 0 : signupByIp.retryAfter(ip, now);
    if (wait) return tooMany(res, wait);
    if (store.playerByName(username)) return res.status(409).json({ error: 'That name is taken.' });
    if (!local) signupByIp.record(ip, now);
    let p: ReturnType<Store['createPlayer']>;
    try {
      p = store.createPlayer(username, await hashPassword(password));
    } catch (e) {
      if (!local) signupByIp.forgive(ip, now);
      if (/UNIQUE/i.test(String((e as Error).message))) return res.status(409).json({ error: 'That name is taken.' });
      console.error(`[register] ${(e as Error).message}`);
      return res.status(500).json({ error: "Couldn't make the account just now. Try again." });
    }
    if (email) await askToConfirm(req, p, email).catch(() => {});
    res.json(authResult(p, p.token));
  });

  app.post('/api/login', async (req, res) => {
    // A username, or the account's confirmed email.
    const username = String(req.body?.username ?? '').trim();
    const password = String(req.body?.password ?? '');
    const byEmail = username.includes('@');
    const ip = visitor(req);
    const named = byEmail ? store.playerByEmail(username)?.username : username;
    const row = named ? store.authRow(named) : undefined;
    // Limited per account (whichever name or email was typed for it) and per visitor, counting each
    // try before the slow check so that tries sent all at once are limited too.
    const account = row ? String(row.id) : null;
    const now = Date.now();
    const wait = Math.max(loginByIp.retryAfter(ip, now), account ? loginByName.retryAfter(account, now) : 0);
    if (wait) return tooMany(res, wait);
    loginByIp.record(ip, now);
    if (account) loginByName.record(account, now);
    // (As slow whether or not the account exists.)
    if (!row || !(await checkPassword(password, row.password_hash))) {
      return res.status(401).json({ error: byEmail ? 'Wrong email or password.' : 'Wrong username or password.' });
    }
    loginByName.reset(account!);
    loginByIp.forgive(ip, now);
    res.json(authResult(row, store.createSession(row.id)));
  });

  app.post('/api/logout', (req, res) => {
    const token = tokenOf(req);
    const player = store.playerByToken(token);
    store.deleteSession(token);
    if (player) disconnectSessions(player.id);
    res.json({ ok: true });
  });

  /**
   * Set a password (accounts made before passwords existed) or change it (needs the current one).
   * Changing it signs out every other device.
   */
  app.post('/api/password', async (req, res) => {
    const token = tokenOf(req);
    const player = store.playerByToken(token);
    if (!player) return res.status(401).json({ error: 'Unknown player' });
    const { password, current } = req.body ?? {};
    if (!validPassword(password)) return res.status(400).json({ error: `Use a password of at least ${PASSWORD_MIN} characters.` });
    const existing = store.passwordHash(player.id);
    if (existing) {
      const key = String(player.id);
      const now = Date.now();
      const wait = passwordByPlayer.retryAfter(key, now);
      if (wait) return tooMany(res, wait);
      passwordByPlayer.record(key, now);
      if (!(await verifyPassword(String(current ?? ''), existing))) {
        return res.status(403).json({ error: 'Your current password is wrong.' });
      }
      passwordByPlayer.reset(key);
    }
    store.setPasswordHash(player.id, await hashPassword(password));
    if (existing) {
      store.deleteOtherSessions(player.id, token);
      disconnectSessions(player.id, token);
    }
    accountChanged(player.id);
    res.json({ ok: true, signedOutOthers: !!existing });
  });

  /**
   * Delete your account, and everything it made (see Store.deletePlayer). To be sure it's you:
   * your password, or for an account without one, your username typed out.
   */
  app.post('/api/account/delete', async (req, res) => {
    const player = playerOf(req);
    if (!player) return res.status(401).json({ error: 'Unknown player' });
    const hash = store.passwordHash(player.id);
    if (hash) {
      const key = String(player.id);
      const now = Date.now();
      const wait = passwordByPlayer.retryAfter(key, now);
      if (wait) return tooMany(res, wait);
      passwordByPlayer.record(key, now);
      if (!(await verifyPassword(String(req.body?.password ?? ''), hash))) {
        return res.status(403).json({ error: 'Your password is wrong.', field: 'password' });
      }
      passwordByPlayer.reset(key);
    } else if (String(req.body?.username ?? '').trim().toLowerCase() !== player.username.toLowerCase()) {
      return res.status(400).json({ error: `Type your username, ${player.username}, to confirm.`, field: 'username' });
    }
    // (Deleted meanwhile, e.g. from another device: done already.)
    if (!store.playerById(player.id)) return res.json({ ok: true });
    deleteAccount(player.id);
    res.json({ ok: true });
  });

  // ---------- keeping the game friendly: reports, and the owner's tools ----------
  const reportsByPlayer = new Throttle(20, 24 * 3600_000);
  const REASONS: ReportReason[] = ['name', 'cheating', 'other'];
  /** Report a player: an offensive username, cheating (a faked location), or something else. */
  app.post('/api/report', (req, res) => {
    const me = playerOf(req);
    if (!me) return res.status(401).json({ error: 'Log in to report a player.' });
    const target = store.playerByName(String(req.body?.username ?? '').trim());
    if (!target) return res.status(404).json({ error: 'No such player.' });
    if (target.id === me.id) return res.status(400).json({ error: "You can't report yourself." });
    const reason = REASONS.find((r) => r === req.body?.reason);
    if (!reason) return res.status(400).json({ error: 'Pick a reason.' });
    const key = String(me.id);
    const wait = reportsByPlayer.retryAfter(key);
    if (wait) return tooMany(res, wait);
    reportsByPlayer.record(key);
    store.report(target.id, me.id, reason, String(req.body?.note ?? '').trim().slice(0, 300));
    console.log(`[report] a player was reported (${reason})`);
    res.json({ ok: true });
  });

  /** Whoever asks, if they look after the game (otherwise answered no). */
  const adminOf = (req: Request, res: Response) => {
    const p = playerOf(req);
    if (!isAdmin(p)) res.status(403).json({ error: "Only the game's owner can do that." });
    return isAdmin(p) ? p! : null;
  };
  /** The player named in the request. */
  const namedPlayer = (req: Request, res: Response) => {
    const p = store.playerByName(String(req.body?.username ?? '').trim());
    if (!p) res.status(404).json({ error: 'No such player.' });
    return p ?? null;
  };
  /**
   * The player a tool that changes an account is used on: never one who also looks after the game
   * (so one of them can't rename, remove or get into another's account), nor yourself (your
   * profile has your own tools).
   */
  const targetOf = (req: Request, res: Response, admin: { id: number }) => {
    const p = namedPlayer(req, res);
    if (!p) return null;
    if (p.id === admin.id) res.status(400).json({ error: 'Use your own profile for your own account.' });
    else if (isAdmin(p)) res.status(403).json({ error: 'Not on an account that looks after the game.' });
    else return p;
    return null;
  };
  /** Players' reports, by reported player (the most recently reported first). */
  app.get('/api/admin/reports', (req, res) => {
    if (!adminOf(req, res)) return;
    const players = new Map<string, ReportedPlayer>();
    for (const r of store.reports()) {
      let p = players.get(r.player);
      if (!p) players.set(r.player, (p = { username: r.player, team: r.team, reports: [] }));
      p.reports.push({ reason: r.reason, note: r.note, at: r.at, by: r.reporter });
    }
    res.json({ players: [...players.values()] });
  });
  /** Gives a player a plain new name (for an offensive one): `to`, or "player" and 4 digits. */
  app.post('/api/admin/rename', (req, res) => {
    const admin = adminOf(req, res);
    if (!admin) return;
    const target = targetOf(req, res, admin);
    if (!target) return;
    let to = String(req.body?.to ?? '').trim();
    if (to && !USERNAME_RE.test(to)) return res.status(400).json({ error: 'Use 3–20 letters, numbers, dots, dashes or underscores.' });
    for (let i = 0; !to && i < 50; i++) {
      const name = `player${1000 + Math.floor(Math.random() * 9000)}`;
      if (!store.playerByName(name)) to = name;
    }
    if (!to || !store.rename(target.id, to)) return res.status(409).json({ error: 'That name is taken.' });
    store.dismissReports(target.id);
    for (const s of io.sockets.sockets.values()) if (s.data.player?.id === target.id) s.data.player = { ...s.data.player, username: to };
    io.to(`p:${target.id}`).emit('me', { ...ownStats(target.id), account: accountOf(target.id) });
    boardCache.clear();
    teamCache.clear();
    scheduleLeaderboard();
    console.log('[admin] a player was renamed');
    res.json({ ok: true, username: to });
  });
  /** Removes a player: their account is deleted, as if they had deleted it themselves. */
  app.post('/api/admin/remove', (req, res) => {
    const admin = adminOf(req, res);
    if (!admin) return;
    const target = targetOf(req, res, admin);
    if (!target) return;
    deleteAccount(target.id);
    res.json({ ok: true });
  });
  /** Forgets the reports about a player (looked at, nothing to do): anyone's, yours included. */
  app.post('/api/admin/dismiss', (req, res) => {
    if (!adminOf(req, res)) return;
    const target = namedPlayer(req, res);
    if (!target) return;
    store.dismissReports(target.id);
    res.json({ ok: true });
  });
  /**
   * A link to set a new password, for a player who forgot theirs and got in touch: without a
   * confirmed email there is no other way back into an account. It works once, for a day, and
   * isn't sent anywhere: the owner passes it on, once sure the account is the player's.
   */
  app.post('/api/admin/reset-link', (req, res) => {
    const admin = adminOf(req, res);
    if (!admin) return;
    const target = targetOf(req, res, admin);
    if (!target) return;
    const site = siteUrl(req);
    if (!site) return res.status(503).json({ error: "This server doesn't know its own address (PUBLIC_URL)." });
    // (Tied to no address, unlike an emailed one: see /api/password/reset.)
    const token = store.createEmailLink(target.id, 'reset', '', 24 * 3600_000);
    console.log('[admin] a password reset link was made');
    res.json({ ok: true, url: `${site}/?reset=${token}` });
  });

  // ---------- email: confirming an address, and resetting a forgotten password ----------
  /**
   * Asks the player to confirm an address: a link to it, for a day. An address that is already
   * another account's gets a note saying so instead (the link is never sent, so it can't be used):
   * the player sees the same either way, so trying addresses doesn't tell who plays.
   */
  const askToConfirm = async (req: Request, p: Player, email: string) => {
    const site = siteUrl(req);
    if (!mailer || !site) throw new Error('email is off');
    const token = store.createEmailLink(p.id, 'confirm', email, 24 * 3600_000);
    // (However many accounts ask, an address gets only a few of these an hour.)
    const now = Date.now();
    const to = email.toLowerCase();
    if (mailTo.retryAfter(to, now)) return;
    mailTo.record(to, now);
    try {
      await mailer(
        store.playerByEmail(email) ? takenMail(email, site) : confirmMail(email, p.username, `${site}/?confirm=${token}`),
      );
    } catch (e) {
      console.warn(`[mail] could not send a confirmation link: ${(e as Error).message}`);
      store.cancelPendingEmail(p.id);
      throw e;
    }
  };

  /** Add or change your email (a link to confirm it is sent), or remove it (email: null). */
  app.post('/api/email', async (req, res) => {
    const player = playerOf(req);
    if (!player) return res.status(401).json({ error: 'Unknown player' });
    if (req.body?.email === null || req.body?.email === '') {
      store.removeEmail(player.id);
      accountChanged(player.id);
      return res.json({ ok: true, account: accountOf(player.id) });
    }
    if (!emailOn) return res.status(503).json({ error: 'Email is not set up on this server.' });
    const email = emailAddress(String(req.body?.email ?? ''));
    if (!email) return res.status(400).json({ error: "That email address doesn't look right." });
    const owner = store.playerByEmail(email);
    if (owner?.id === player.id) {
      store.cancelPendingEmail(player.id);
      return res.json({ ok: true, account: accountOf(player.id) });
    }
    const wait = mailByPlayer.retryAfter(String(player.id));
    if (wait) return tooMany(res, wait);
    mailByPlayer.record(String(player.id));
    try {
      await askToConfirm(req, player, email);
    } catch {
      return res.status(502).json({ error: "Couldn't send the email. Try again later." });
    }
    accountChanged(player.id);
    res.json({ ok: true, account: accountOf(player.id) });
  });

  /** Forget an address that hasn't been confirmed yet. */
  app.post('/api/email/cancel', (req, res) => {
    const player = playerOf(req);
    if (!player) return res.status(401).json({ error: 'Unknown player' });
    store.cancelPendingEmail(player.id);
    accountChanged(player.id);
    res.json({ ok: true, account: accountOf(player.id) });
  });

  /** The link in a confirmation email (it works without being signed in on this device). */
  app.post('/api/email/confirm', (req, res) => {
    const link = store.useEmailLink(String(req.body?.token ?? ''), 'confirm');
    if (!link) return res.status(400).json({ error: 'This link has expired or was already used. Ask for a new one in your profile.' });
    if (!store.setEmail(link.playerId, link.email)) return res.status(409).json({ error: 'That email is already used by another account.' });
    store.cancelPendingEmail(link.playerId);
    accountChanged(link.playerId);
    res.json({ ok: true, email: link.email });
  });

  /**
   * Forgot your password: a link to reset it goes to the account's confirmed email (by username or
   * email). The answer is the same either way, so it doesn't tell who has an account.
   */
  app.post('/api/password/forgot', async (req, res) => {
    if (!emailOn) return res.status(503).json({ error: 'Resetting a password by email is not set up on this server.' });
    const ip = visitor(req);
    const wait = mailByIp.retryAfter(ip);
    if (wait) return tooMany(res, wait);
    mailByIp.record(ip);
    const login = String(req.body?.login ?? '').trim().slice(0, 254);
    const p = login.includes('@') ? store.playerByEmail(login) : login ? store.playerByName(login) : undefined;
    const email = p && store.emailOf(p.id);
    const site = siteUrl(req);
    if (p && email && site && !mailByPlayer.retryAfter(String(p.id))) {
      mailByPlayer.record(String(p.id));
      const token = store.createEmailLink(p.id, 'reset', email, 3600_000);
      // Not waited for, so the answer takes as long whether or not the account exists.
      void mailer!(resetMail(email, p.username, `${site}/?reset=${token}`)).catch((e: Error) =>
        console.warn(`[mail] could not send a password reset link: ${e.message}`),
      );
    }
    res.json({ ok: true });
  });

  /** The link in a reset email: sets the new password, signs out every device and signs in this one. */
  app.post('/api/password/reset', async (req, res) => {
    const password = req.body?.password;
    if (!validPassword(password)) return res.status(400).json({ error: `Use a password of at least ${PASSWORD_MIN} characters.` });
    const link = store.useEmailLink(String(req.body?.token ?? ''), 'reset');
    const player = link && store.playerById(link.playerId);
    // (An emailed link only while the address it went to is still the account's. The owner's
    // links, for players who got in touch, went to no address.)
    if (!link || !player || (link.email !== '' && store.emailOf(player.id)?.toLowerCase() !== link.email.toLowerCase())) {
      return res.status(400).json({ error: 'This link has expired or was already used. Ask for a new one.' });
    }
    store.setPasswordHash(player.id, await hashPassword(password));
    store.deleteAllSessions(player.id);
    disconnectSessions(player.id);
    res.json(authResult(player, store.createSession(player.id)));
  });

  // ---------- Google and Apple ----------
  /** Google and Apple accounts signing in for the first time, waiting for a username (by ticket). */
  const newcomers = new Map<string, { id: Identity; until: number }>();
  const providerOf = (v: string): LoginProvider | null => (v === 'google' || v === 'apple' ? v : null);
  const nameFor = (id: Identity, hint: unknown) => {
    const from = (typeof hint === 'string' && hint.trim()) || id.name || id.email?.split('@')[0] || '';
    let base = from.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9_.-]+/g, '').slice(0, 15);
    if (base.length < 3) base = `player${base}`.slice(0, 15);
    if (nameProblem(base)) base = 'player';
    if (!store.playerByName(base)) return base;
    for (let i = 0; i < 50; i++) {
      const name = `${base}${1000 + Math.floor(Math.random() * 9000)}`;
      if (!store.playerByName(name)) return name;
    }
    return '';
  };
  /** An address a provider vouches for becomes the account's email, if it has none and nobody else has it. */
  const adoptEmail = (playerId: number, email: string | null) => {
    if (email && !store.emailOf(playerId) && !store.playerByEmail(email)) store.setEmail(playerId, email);
  };
  const verifyIdentity = async (req: Request, res: Response, provider: LoginProvider | null) => {
    if (!provider) {
      res.status(404).json({ error: 'Unknown sign-in.' });
      return null;
    }
    const ip = visitor(req);
    const now = Date.now();
    const wait = loginByIp.retryAfter(ip, now);
    if (wait) {
      tooMany(res, wait);
      return null;
    }
    loginByIp.record(ip, now);
    try {
      const id = await idTokens.verify(provider, req.body?.token);
      loginByIp.forgive(ip, now);
      return id;
    } catch (e) {
      res.status(e instanceof SignInError ? 401 : 500).json({ error: e instanceof SignInError ? e.message : 'Sign-in failed.' });
      return null;
    }
  };

  /** A first sign-in with Google or Apple, with the username picked: makes the account. */
  app.post('/api/signin/finish', async (req, res) => {
    const pending = newcomers.get(String(req.body?.ticket ?? ''));
    if (!pending || pending.until < Date.now()) return res.status(400).json({ error: 'That took too long. Sign in again.' });
    const username = String(req.body?.username ?? '').trim();
    if (!USERNAME_RE.test(username)) return res.status(400).json({ error: 'Use 3–20 letters, numbers, dots, dashes or underscores.' });
    const unfit = nameProblem(username);
    if (unfit) return res.status(400).json({ error: unfit });
    if (store.playerByName(username)) return res.status(409).json({ error: 'That name is taken.' });
    const local = isDirectLocal(req.socket.remoteAddress, req.headers);
    const ip = visitor(req);
    const wait = local ? 0 : signupByIp.retryAfter(ip);
    if (wait) return tooMany(res, wait);
    // (Signed in some other way meanwhile, e.g. in another tab: that account.)
    const already = store.playerByLogin(pending.id.provider, pending.id.subject);
    if (already) {
      newcomers.delete(String(req.body.ticket));
      return res.json(authResult(already, store.createSession(already.id)));
    }
    let p: ReturnType<Store['createPlayer']>;
    try {
      p = store.createPlayer(username, null);
    } catch (e) {
      if (/UNIQUE/i.test(String((e as Error).message))) return res.status(409).json({ error: 'That name is taken.' });
      console.error(`[signin] ${(e as Error).message}`);
      return res.status(500).json({ error: "Couldn't make the account just now. Try again." });
    }
    newcomers.delete(String(req.body.ticket));
    if (!local) signupByIp.record(ip);
    store.addLogin(pending.id.provider, pending.id.subject, p.id);
    adoptEmail(p.id, pending.id.email);
    res.json({ ...authResult(p, p.token), created: true });
  });

  /** Sign in with Google or Apple: the account it opens, or (the first time) a username to pick. */
  app.post('/api/signin/:provider', async (req, res) => {
    const id = await verifyIdentity(req, res, providerOf(req.params.provider));
    if (!id) return;
    let p = store.playerByLogin(id.provider, id.subject);
    // An account with that confirmed email: the same person, so it opens that one from now on.
    if (!p && id.email) {
      p = store.playerByEmail(id.email);
      if (p) store.addLogin(id.provider, id.subject, p.id);
    }
    if (p) return res.json(authResult(p, store.createSession(p.id)) satisfies SignInReply);
    const now = Date.now();
    for (const [k, v] of newcomers) if (v.until < now) newcomers.delete(k);
    if (newcomers.size > 10_000) newcomers.clear(); // memory guard
    const ticket = newToken();
    newcomers.set(ticket, { id, until: now + 15 * 60_000 });
    res.json({ needsName: true, ticket, suggestion: nameFor(id, req.body?.name), email: id.email } satisfies SignInReply);
  });

  /** Lets your Google or Apple account open this account too. */
  app.post('/api/signin/:provider/link', async (req, res) => {
    const player = playerOf(req);
    if (!player) return res.status(401).json({ error: 'Unknown player' });
    const id = await verifyIdentity(req, res, providerOf(req.params.provider));
    if (!id) return;
    const label = id.provider === 'google' ? 'Google' : 'Apple';
    if (!store.addLogin(id.provider, id.subject, player.id)) {
      return res.status(409).json({ error: `That ${label} account already opens another paper.irl account.` });
    }
    adoptEmail(player.id, id.email);
    accountChanged(player.id);
    res.json({ ok: true, account: accountOf(player.id) });
  });

  /** Stops your Google or Apple account opening this one (not the last way to sign in). */
  app.post('/api/signin/:provider/unlink', (req, res) => {
    const player = playerOf(req);
    if (!player) return res.status(401).json({ error: 'Unknown player' });
    const provider = providerOf(req.params.provider);
    if (!provider) return res.status(404).json({ error: 'Unknown sign-in.' });
    const others = store.loginsOf(player.id).filter((l) => l !== provider);
    if (!store.hasPassword(player.id) && !others.length) {
      return res.status(400).json({ error: 'Set a password first, so you can still log in.' });
    }
    store.removeLogin(player.id, provider);
    accountChanged(player.id);
    res.json({ ok: true, account: accountOf(player.id) });
  });

  app.get('/api/me', (req, res) => {
    const player = playerOf(req);
    if (!player) return res.status(401).json({ error: 'Unknown player' });
    res.json({ ...ownStats(player.id), account: accountOf(player.id) });
  });

  app.get('/api/players/:username', (req, res) => {
    const s = store.stats(req.params.username);
    if (!s) return res.status(404).json({ error: 'No such player' });
    res.json(s);
  });

  /** World, all time: the live ownership counters (also pushed to every player as they change). */
  const worldBoard = (): Leaderboard => ({ scope: 'world', period: 'all', ...store.worldLeaderboard(BOARD_TOP) });

  /** A board from all its rows (most first): the top players, team totals and the asking player's place. */
  const finishBoard = (rows: LeaderboardEntry[], me: string | undefined) => {
    const teams = noTeams();
    for (const r of rows) teams[r.team] = (teams[r.team] ?? 0) + r.value;
    const mine = me ? rows.find((r) => r.username === me) : undefined;
    const you = me
      ? mine
        ? { rank: 1 + rows.filter((r) => r.value > mine.value).length, value: mine.value }
        : { rank: null, value: 0 }
      : undefined;
    return { entries: rows.slice(0, BOARD_TOP), teams, players: rows.length, you };
  };

  /** Counting a big board is work, so its rows are reused for a few seconds. */
  const boardCache = new Map<string, { at: number; rows: LeaderboardEntry[] }>();
  const cachedRows = (key: string, count: () => LeaderboardEntry[]) => {
    const ttl = opts.boardCacheMs ?? 10_000;
    const hit = boardCache.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit.rows;
    const rows = count();
    boardCache.delete(key);
    boardCache.set(key, { at: Date.now(), rows });
    if (boardCache.size > 500) boardCache.delete(boardCache.keys().next().value!);
    return rows;
  };

  const sinceOf = (period: Period) => (period === 'all' ? 0 : Date.now() - PERIOD_MS[period]);

  /** Everyone, in a time frame (all time is the plain ownership counters). */
  function worldPeriodBoard(period: Period, me: string | undefined): Leaderboard {
    if (period === 'all') {
      const board = worldBoard();
      const s = me ? store.stats(me) : undefined;
      const you = s ? { rank: s.owned ? s.rank : null, value: s.owned } : undefined;
      return { ...board, you };
    }
    const rows = cachedRows(`world|${period}`, () => store.boardRows(sinceOf(period)));
    return { scope: 'world', period, ...finishBoard(rows, me) };
  }

  const countryCode = (key: string) => key.slice('country:'.length);

  /** A city or country board, for its area id (0: none found here). */
  function areaBoard(kind: 'city' | 'country', id: number, period: Period, me: string | undefined): Leaderboard {
    const row = store.areaById(id)!;
    const rows = cachedRows(`${kind}:${id}|${period}`, () => store.boardRows(sinceOf(period), { kind, id }));
    const shape = kind === 'city' ? store.shape(id) : undefined;
    const bbox = shape?.geometry ? ([shape.west, shape.south, shape.east, shape.north] as [number, number, number, number]) : undefined;
    return {
      scope: kind, period, ...finishBoard(rows, me),
      area: { id: kind === 'country' ? countryCode(row.key) : String(id), name: row.name, kind, ...(bbox && { bbox }) },
    };
  }

  const emptyBoard = (scope: BoardScope, period: Period, me: string | undefined, area: Leaderboard['area']): Leaderboard => ({
    scope, period, entries: [], teams: noTeams(), players: 0, you: me ? { rank: null, value: 0 } : undefined, area,
  });

  /** The city or country containing cell (x, y), in a time frame. */
  async function placeBoard(kind: 'city' | 'country', x: number, y: number, period: Period, me: string | undefined): Promise<Leaderboard> {
    const place = await places.at(x, y);
    const found = place?.[kind];
    if (!found) {
      const name = kind === 'city' ? 'Your city' : 'Your country';
      const status = place ? 'ready' : places.status(x, y);
      return emptyBoard(kind, period, me, { id: null, name, kind, status });
    }
    return areaBoard(kind, found.id, period, me);
  }

  /** Pixels per player inside a neighbourhood, drawn at or after `since`. */
  function hoodRows(hood: Hood, since: number): LeaderboardEntry[] {
    const nw = lngLatToCell(hood.west, hood.north, L);
    const se = lngLatToCell(hood.east, hood.south, L);
    return store.tally(nw.x, nw.y, se.x, se.y, since, (x, y) => {
      const [plng, plat] = gridToLngLat(x + 0.5, y + 0.5, L);
      return pointInRings(plng, plat, hood.rings);
    });
  }

  function hoodBoardOf(hood: Hood, period: Period, me: string | undefined): Leaderboard {
    const rows = cachedRows(`hood:${hood.id}|${period}`, () => hoodRows(hood, sinceOf(period)));
    return {
      scope: 'hood', period, ...finishBoard(rows, me),
      area: { id: hood.id, name: hood.name, kind: hood.kind, bbox: [hood.west, hood.south, hood.east, hood.north] },
    };
  }

  /** Leaderboard for the neighbourhood containing cell (x, y), or a fixed radius around it. */
  async function hoodBoard(x: number, y: number, period: Period, me: string | undefined): Promise<Leaderboard> {
    const [lng, lat] = gridToLngLat(x + 0.5, y + 0.5, L);
    const hood = await hoods.at(lng, lat);
    if (hood) return hoodBoardOf(hood, period, me);
    const since = sinceOf(period);
    const r = opts.nearbyRadius;
    const rows = store.tally(x - r, y - r, x + r, y + r, since);
    const km = Math.max(1, Math.round((cellSizeMeters(lat, L) * r) / 1000));
    const area = { id: null, name: `Within ~${km} km`, kind: 'radius', status: hoods.status(lng, lat) };
    return { scope: 'hood', period, ...finishBoard(rows, me), area };
  }

  /** The board of a given area (picked on the map), or null if there is no such area. */
  function pickedBoard(scope: AreaScope, id: string, period: Period, me: string | undefined): Leaderboard | null {
    if (scope === 'hood') {
      const hood = hoods.byId(id);
      return hood ? hoodBoardOf(hood, period, me) : null;
    }
    if (scope === 'city') {
      const row = /^\d{1,12}$/.test(id) ? store.areaById(Number(id)) : undefined;
      return row?.kind === 'city' ? areaBoard('city', row.id, period, me) : null;
    }
    if (!/^[a-z]{2}$/.test(id)) return null;
    const row = store.areaByKey(`country:${id}`);
    if (row) return areaBoard('country', row.id, period, me);
    // Nobody has drawn there yet: an empty board, named from the country borders.
    const name = COUNTRY_NAMES.get(id);
    return name ? emptyBoard('country', period, me, { id, name, kind: 'country' }) : null;
  }

  /**
   * GET /api/leaderboard?scope&period&x&y|area — scope hood (alias nearby), city, country or world
   * (default); period day, week, month, year or all (default). Other scopes than the world need
   * the asking player's cell, or `area`: an area picked on the map. With a sign-in token, the board
   * includes your own place.
   */
  app.get('/api/leaderboard', async (req, res) => {
    const rawScope = req.query.scope === 'nearby' ? 'hood' : (req.query.scope ?? 'world');
    if (!BOARD_SCOPES.includes(rawScope as BoardScope)) return res.status(400).json({ error: 'Bad scope' });
    const scope = rawScope as BoardScope;
    const rawPeriod = req.query.period ?? 'all';
    if (!PERIODS.includes(rawPeriod as Period)) return res.status(400).json({ error: 'Bad period' });
    const period = rawPeriod as Period;
    const me = tokenOf(req) ? playerOf(req)?.username : undefined;
    if (scope === 'world') return res.json(worldPeriodBoard(period, me));
    if (typeof req.query.area === 'string') {
      const board = req.query.area.length <= 40 ? pickedBoard(scope, req.query.area, period, me) : null;
      return board ? res.json(board) : res.status(404).json({ error: 'No such area' });
    }
    const x = Number(req.query.x);
    const y = Number(req.query.y);
    if (!isCellInt(x) || !isCellInt(y)) return res.status(400).json({ error: 'Bad location' });
    try {
      res.json(scope === 'hood' ? await hoodBoard(x, y, period, me) : await placeBoard(scope, x, y, period, me));
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: 'Could not load this leaderboard.' });
    }
  });

  // ---------- area borders on the map ----------
  /** Team totals are reused for a few seconds, like boards. */
  const teamCache = new Map<string, { at: number; value: unknown }>();
  function cached<T>(key: string, compute: () => T): T {
    const hit = teamCache.get(key);
    if (hit && Date.now() - hit.at < (opts.boardCacheMs ?? 10_000)) return hit.value as T;
    const value = compute();
    teamCache.delete(key);
    teamCache.set(key, { at: Date.now(), value });
    if (teamCache.size > 2000) teamCache.delete(teamCache.keys().next().value!);
    return value;
  }
  const teamsOf = (rows: LeaderboardEntry[]) => {
    const t = noTeams();
    for (const r of rows) t[r.team] += r.value;
    return t;
  };
  const outlines = new Map<string, GeoJSON.MultiPolygon>();
  const outlineOf = (h: Hood) => {
    let o = outlines.get(h.id);
    if (!o) {
      o = hoodOutline(h.rings);
      outlines.set(h.id, o);
      if (outlines.size > 3000) outlines.delete(outlines.keys().next().value!);
    }
    return o;
  };

  /**
   * GET /api/areas?scope&period&w&s&e&n&have — the neighbourhoods or cities in a map view
   * (lng/lat bounds), with their outlines (except those listed in `have`), and the pixels each
   * team holds in each area (countries too). Also starts lookups for the view.
   */
  app.get('/api/areas', (req, res) => {
    const scope = req.query.scope;
    const period = req.query.period ?? 'all';
    const [w, s, e, n] = ['w', 's', 'e', 'n'].map((k) => Number(req.query[k]));
    if (!['hood', 'city', 'country'].includes(scope as string) || !PERIODS.includes(period as Period)) {
      return res.status(400).json({ error: 'Bad request' });
    }
    if (![w, s, e, n].every(Number.isFinite) || w >= e || s >= n) return res.status(400).json({ error: 'Bad view' });
    const west = Math.max(-180, w), east = Math.min(180, e), south = Math.max(-85.06, s), north = Math.min(85.06, n);
    const have = new Set(String(req.query.have ?? '').split(',').filter(Boolean).slice(0, 1000));
    const since = sinceOf(period as Period);
    const out: AreaMap = { scope: scope as AreaScope, period: period as Period, areas: [], scores: {} };
    const tag = String(period);
    if (scope === 'country') {
      const teams = cached(`${tag}|countries`, () => store.teamsByArea('country', since));
      for (const [key, t] of teams) out.scores[countryCode(key)] = t;
      return res.json(out);
    }
    if (scope === 'hood') {
      if (east - west > HOOD_VIEW_MAX || north - south > HOOD_VIEW_MAX) return res.json({ ...out, zoomIn: true });
      const lookups = hoods.prefetch(west, south, east, north);
      if (lookups.pending) out.pending = true;
      if (lookups.failed) out.failed = true;
      for (const h of hoods.inView(west, south, east, north)) {
        out.areas.push({
          id: h.id, name: h.name, kind: h.kind, bbox: [h.west, h.south, h.east, h.north],
          ...(!have.has(h.id) && { geometry: outlineOf(h) }),
        });
        out.scores[h.id] = cached(`${tag}|hood:${h.id}`, () => teamsOf(hoodRows(h, since)));
      }
      return res.json(out);
    }
    if (east - west > CITY_VIEW_MAX || north - south > CITY_VIEW_MAX) return res.json({ ...out, zoomIn: true });
    if (east - west <= CITY_SAMPLE_MAX && north - south <= CITY_SAMPLE_MAX) places.sampleView(west, south, east, north);
    out.pending = places.pending > 0;
    const teams = cached(`${tag}|cities`, () => store.teamsByArea('city', since));
    for (const c of store.shapesIn(west, south, east, north)) {
      const id = String(c.id);
      out.areas.push({
        id, name: c.name, kind: 'city', bbox: [c.west!, c.south!, c.east!, c.north!],
        ...(!have.has(id) && { geometry: JSON.parse(c.geometry!) }),
      });
      const t = teams.get(id);
      if (t) out.scores[id] = t;
    }
    res.json(out);
  });

  /** Drawn pixels of one chunk (CHUNK_SIZE² cells): which team holds each, as runs (see ChunkRuns). */
  app.get('/api/chunks/:cx/:cy', (req, res) => {
    const cx = Number(req.params.cx);
    const cy = Number(req.params.cy);
    if (!Number.isInteger(cx) || !Number.isInteger(cy) || cx < 0 || cy < 0 || cx >= maxChunk || cy >= maxChunk) {
      return res.status(400).json({ error: 'Bad chunk' });
    }
    res.json({ cx, cy, runs: store.chunkRuns(cx, cy) } satisfies ChunkRuns);
  });

  /** History of a rectangle for time-lapse replay (most recent EDIT_REPLAY_LIMIT changes). */
  app.get('/api/edits', (req, res) => {
    const [x0, y0, x1, y1] = ['x0', 'y0', 'x1', 'y1'].map((k) => Number(req.query[k]));
    if (![x0, y0, x1, y1].every(isCellInt) || x1 < x0 || y1 < y0) {
      return res.status(400).json({ error: 'Bad area' });
    }
    if (x1 - x0 > MAX_REPLAY_CELLS || y1 - y0 > MAX_REPLAY_CELLS) {
      return res.status(400).json({ error: 'Zoom in further to replay this area.' });
    }
    const edits = store.edits(x0, y0, x1, y1, EDIT_REPLAY_LIMIT);
    res.json({ edits, truncated: edits.length >= EDIT_REPLAY_LIMIT });
  });

  /**
   * Heat map data: drawn pixels counted per block of cells at `level` (blocks are 2^(L-level)
   * cells wide) inside a rectangle of cells, each placed at the average position of its pixels.
   * Cached until the map changes.
   */
  const heatCache = new Map<string, { version: number; body: string }>();
  app.get('/api/heat', (req, res) => {
    const level = Number(req.query.level);
    const [x0, y0, x1, y1] = ['x0', 'y0', 'x1', 'y1'].map((k) => Number(req.query[k]));
    if (!Number.isInteger(level) || level < 2 || level > L - 2) {
      return res.status(400).json({ error: 'Bad heat request' });
    }
    if (![x0, y0, x1, y1].every(isCellInt) || x1 < x0 || y1 < y0) return res.status(400).json({ error: 'Bad area' });
    const key = `${level}:${x0}:${y0}:${x1}:${y1}`;
    let hit = heatCache.get(key);
    if (!hit || hit.version !== tiles.version) {
      const cells = store.density(L - level, x0, y0, x1, y1, HEAT_LIMIT);
      hit = { version: tiles.version, body: JSON.stringify({ level, cells }) };
      heatCache.delete(key);
      heatCache.set(key, hit);
      if (heatCache.size > 500) heatCache.delete(heatCache.keys().next().value!);
    }
    res.type('json').send(hit.body);
  });

  app.get('/tiles/:z/:x/:y.png', (req, res) => {
    const png = tiles.render(Number(req.params.z), Number(req.params.x), Number(req.params.y));
    if (!png) return res.status(404).end();
    res.set('Content-Type', 'image/png');
    res.set('Cache-Control', 'public, max-age=5');
    res.send(png);
  });

  // The privacy policy and terms of use (linked from the sign-up screen and the profile).
  app.get('/privacy', (_req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.type('html').send(privacyPage({ contact: opts.contactEmail }));
  });
  app.get('/terms', (_req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.type('html').send(termsPage({ contact: opts.contactEmail }));
  });
  // Help, and how to reach whoever runs the game: the app's Support URL in the App Store.
  app.get('/support', (_req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.type('html').send(supportPage({ contact: opts.contactEmail, email: emailOn }));
  });

  // The built game. Checked per request, so a build made while the server runs is picked up.
  if (opts.staticDir) {
    const dir = resolve(opts.staticDir);
    app.use('/assets', express.static(resolve(dir, 'assets'), { immutable: true, maxAge: '30d' }));
    app.use(express.static(dir, { index: false, maxAge: 0 }));
    app.get(/^\/(?!api\/|tiles\/|socket\.io\/).*/, (_req, res) => {
      const index = resolve(dir, 'index.html');
      if (!existsSync(index)) return res.status(503).type('text').send('paper.irl has not been built yet. Run: npm run build');
      res.set('Cache-Control', 'no-cache');
      res.sendFile(index);
    });
  }

  // ---------- Real-time ----------
  // Pushes are coalesced (a network optimisation, not a gameplay limit: drawing applies immediately).
  let lbTimer: NodeJS.Timeout | null = null;
  const scheduleLeaderboard = () => {
    lbTimer ??= setTimeout(() => {
      lbTimer = null;
      io.emit('leaderboard', worldBoard());
    }, 500);
  };
  let overviewTimer: NodeJS.Timeout | null = null;
  const scheduleOverview = () => {
    overviewTimer ??= setTimeout(() => {
      overviewTimer = null;
      io.emit('overview', { version: tiles.version });
    }, 3000);
  };

  /**
   * After pixels changed hands: live updates (as runs, to whoever watches each chunk), tiles,
   * boards, and the counters of the players who lost pixels (other than `actorId`, who drew them).
   */
  const announce = (painted: Painted[], actorId: number) => {
    const rooms = new Map<string, { cx: number; cy: number; pixels: { i: number; team: number }[] | null }>();
    for (const { pixel } of painted) {
      const { cx, cy } = chunkOf(pixel);
      const room = `c:${chunkKey(cx, cy)}`;
      let r = rooms.get(room);
      if (!r) {
        // Pixels are only gathered for chunks somebody is watching.
        r = { cx, cy, pixels: io.sockets.adapter.rooms.get(room)?.size ? [] : null };
        rooms.set(room, r);
        tiles.invalidate(pixel.x, pixel.y); // a chunk lies in one tile at every zoom, so once per chunk
      }
      r.pixels?.push({ i: (pixel.y - cy * CHUNK_SIZE) * CHUNK_SIZE + pixel.x - cx * CHUNK_SIZE, team: TEAM_CODE[pixel.team] });
    }
    for (const [room, { cx, cy, pixels }] of rooms) {
      if (pixels) io.to(room).emit('runs', { cx, cy, runs: runsOf(pixels) } satisfies ChunkRuns);
    }
    scheduleLeaderboard();
    scheduleOverview();
    for (const id of new Set(painted.map((p) => p.prevOwnerId))) {
      if (id !== null && id !== actorId) io.to(`p:${id}`).emit('me', ownStats(id));
    }
  };
  /** An account was deleted: its big loops stop filling in, and its pixels come off the map. */
  const deleteAccount = (id: number) => {
    for (let k = fills.length - 1; k >= 0; k--) {
      const job = fills[k];
      if (job.playerId !== id) continue;
      fills.splice(k, 1);
      const rooms = fillRooms(job.spans);
      if (rooms.length) io.to(rooms).emit('fillDone', { id: job.id }); // (no rooms would mean everyone)
    }
    const erased = store.deletePlayer(id);
    disconnectSessions(id);
    // Whoever watches those chunks sees them go.
    const byChunk = new Map<string, { cx: number; cy: number; at: number[] }>();
    for (const c of erased) {
      const { cx, cy } = chunkOf(c);
      const key = chunkKey(cx, cy);
      let e = byChunk.get(key);
      if (!e) {
        byChunk.set(key, (e = { cx, cy, at: [] }));
        tiles.invalidate(c.x, c.y);
      }
      e.at.push((c.y - cy * CHUNK_SIZE) * CHUNK_SIZE + c.x - cx * CHUNK_SIZE);
    }
    for (const [key, { cx, cy, at }] of byChunk) {
      io.to(`c:${key}`).emit('runs', { cx, cy, runs: [], cleared: spansOf(at) } satisfies ChunkRuns);
    }
    boardCache.clear();
    teamCache.clear();
    scheduleLeaderboard();
    scheduleOverview();
    console.log(`[account] an account was deleted (${erased.length} pixels came off the map)`);
  };

  // ---- loops flooding in on the map ----
  let fillSeq = 0;
  /** The chunk rooms someone is in that a loop's fill reaches (spans in order of rows). */
  const fillRooms = (spans: Span[]) => {
    const rooms: string[] = [];
    if (!spans.length) return rooms;
    const top = spans[0][0], bottom = spans[spans.length - 1][0];
    let left = Infinity, right = -Infinity;
    for (const [, x0, x1] of spans) {
      if (x0 < left) left = x0;
      if (x1 > right) right = x1;
    }
    for (const [room, members] of io.sockets.adapter.rooms) {
      if (!room.startsWith('c:') || !members.size) continue;
      const [cx, cy] = room.slice(2).split(':').map(Number);
      const x0 = cx * CHUNK_SIZE, y0 = cy * CHUNK_SIZE, x1 = x0 + CHUNK_SIZE - 1, y1 = y0 + CHUNK_SIZE - 1;
      if (y1 < top || y0 > bottom || x1 < left || x0 > right) continue;
      // The first row in the chunk, then along: does any run cross it?
      let lo = 0, hi = spans.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (spans[mid][0] < y0) lo = mid + 1;
        else hi = mid;
      }
      for (let k = lo; k < spans.length && spans[k][0] <= y1; k++) {
        if (spans[k][2] >= x0 && spans[k][1] <= x1) {
          rooms.push(room);
          break;
        }
      }
    }
    return rooms;
  };
  /** Tells the map a loop was filled: whoever watches it, and the player who closed it. */
  const sendFill = (playerId: number, team: Team, shape: FillShape) => {
    const first = shape.spans[0]?.[0] ?? 0;
    const rows = shape.spans.length ? shape.spans[shape.spans.length - 1][0] - first + 1 : 0;
    const step = Math.max(1, Math.ceil(rows / FILL_EVENT_ROWS));
    const spans: number[] = [];
    for (const [y, x0, x1] of shape.spans) if ((y - first) % step === 0) spans.push(y, x0, x1);
    const ev: FillEvent = { id: shape.id, team, at: [shape.at.x, shape.at.y], spans, step, count: shape.count, big: shape.big };
    const rooms = fillRooms(shape.spans);
    // (An empty list of rooms would mean everyone.)
    if (rooms.length) io.to(rooms).except(`p:${playerId}`).emit('fill', ev);
    io.to(`p:${playerId}`).emit('fill', { ...ev, mine: true } satisfies FillEvent);
  };

  // ---- big loops, filled in the background ----
  // A batch at a time, taking turns between loops, so the game stays quick for everyone however
  // big a loop is. The player gets 'loopFilled' when theirs is done.
  const fills: FillJob[] = [];
  let fillTimer: NodeJS.Immediate | null = null;
  const fillTurn = () => {
    fillTimer = null;
    const job = fills.shift();
    if (!job) return;
    try {
      if (!fillBatch(job)) fills.push(job);
    } catch (e) {
      // (That loop is dropped; the others carry on.)
      console.error(`[fill] a big loop could not be filled in: ${(e as Error)?.stack ?? e}`);
      try {
        io.to([...fillRooms(job.spans), `p:${job.playerId}`]).emit('fillDone', { id: job.id });
      } catch {}
    }
    if (fills.length && !closing) fillTimer = setImmediate(fillTurn);
  };
  /** Fills the next batch of a big loop: whether the loop is done. */
  const fillBatch = (job: FillJob) => {
    const cells: Cell[] = [];
    while (cells.length < FILL_BATCH && job.span < job.spans.length) {
      const [y, , x1] = job.spans[job.span];
      while (job.x <= x1 && cells.length < FILL_BATCH) cells.push({ x: job.x++, y });
      if (job.x > x1) {
        job.span++;
        job.x = job.spans[job.span]?.[1] ?? 0;
      }
    }
    // (The whole loop goes into the history in one piece when it is done.)
    const painted = store.paintCells(cells, job.team, job.playerId, { history: false });
    job.filled += painted.length;
    recordDrawing(job.playerId, job.team, painted, 0, 0);
    if (painted.length) announce(painted, job.playerId);
    const done = job.span >= job.spans.length;
    if (done && job.filled) {
      store.recordProgress(job.playerId, { loops: 1 }, []);
      store.recordFill(job.playerId, job.team, job.spans, job.closedAt);
    }
    if (done || Date.now() - job.lastUpdate > 2000) {
      job.lastUpdate = Date.now();
      io.to(`p:${job.playerId}`).emit('me', ownStats(job.playerId));
    }
    if (done) {
      io.to(`p:${job.playerId}`).emit('loopFilled', { filled: job.filled });
      io.to([...fillRooms(job.spans), `p:${job.playerId}`]).emit('fillDone', { id: job.id });
    }
    return done;
  };
  const fillLater = (playerId: number, team: Team, spans: Span[], id: number) => {
    if (!spans.length) return;
    fills.push({
      playerId,
      team,
      spans,
      span: 0,
      x: spans[0][1],
      filled: 0,
      lastUpdate: Date.now(),
      closedAt: Date.now(),
      rows: spanIndex(spans),
      id,
    });
    fillTimer ??= setImmediate(fillTurn);
  };

  io.use((socket, next) => {
    const token = socket.handshake.auth?.token;
    // No token: a visitor without an account, who may watch the map but not draw.
    if (token === undefined || token === null || token === '') {
      socket.data.player = null;
      return next();
    }
    const player = typeof token === 'string' ? store.playerByToken(token) : undefined;
    if (!player) return next(new Error('unauthorized'));
    socket.data.player = player;
    socket.data.tokenHash = hashToken(token);
    socket.data.perks = perksFor(socket.handshake.address, socket.handshake.headers, player);
    next();
  });

  /**
   * A handler for messages from a device that can't take the server down: an error in it is
   * logged, and the device told (otherwise it would go uncaught, and stop the server).
   */
  const guard =
    <M, R>(what: string, failed: R, handle: (msg: M, ack?: (r: R) => void) => void) =>
    (msg: M, ack?: (r: R) => void) => {
      try {
        handle(msg, ack);
      } catch (e) {
        console.error(`[${what}] ${(e as Error)?.stack ?? e}`);
        if (typeof ack === 'function') ack(failed);
      }
    };
  const SERVER_ERROR = 'Something went wrong on the server. Try again.';

  /**
   * Drawing for one of a player's devices: where it last was, whether drawing is on, and the trail
   * it is drawing. Each live connection has one, and so does the iPhone app sending a walk itself
   * while the phone is locked (see TRIP_UPLOAD_PATH). While drawing a trip, the trail is the trip's,
   * kept in `trips` and shared by all of them: the line goes on from the trip's last point whichever
   * device sends the next fix, and a fix taken before that point isn't drawn again.
   */
  const drawerFor = (player: Player, perks: ReturnType<typeof perksFor>) => {
    /** Where this device last was (never sent to other players). */
    let location: PlayerLocation | null = null;
    /**
     * Drawing is on for this device; `trail` is the last point drawn from (null: a new stretch starts),
     * when it isn't drawing a trip (a trip's is the trip's: see tripOf).
     */
    let drawing = false;
    let trail: PlayerLocation | null = null;
    /** The stretch of trail being drawn (the trip's, kept in `trips`, while drawing a trip). */
    let stretch = newStretch();
    /** The trip this device is drawing, if it is drawing one (and it hasn't been taken over since). */
    const tripOf = () => {
      const kept = trips.get(player.id);
      return kept?.stretch === stretch ? kept : null;
    };
    const keyOf = (c: Cell) => c.x * n + c.y;
    const restartTrail = () => {
      stretch.walk = [];
      stretch.walkStart = 0;
      stretch.lastWalked = new Map();
    };
    const tread = (c: Cell) => {
      const s = stretch;
      if (s.walk.length >= LOOP_PATH_MAX) {
        const drop = LOOP_PATH_MAX / 2;
        s.walk = s.walk.slice(drop);
        s.walkStart += drop;
        s.lastWalked = new Map();
        s.walk.forEach((p, k) => s.lastWalked.set(keyOf(p), s.walkStart + k));
      }
      s.lastWalked.set(keyOf(c), s.walkStart + s.walk.length);
      s.walk.push(c);
    };
    /** Takes back the last pixels trodden (only ones that were new to the trail). */
    const untread = (count: number) => {
      for (let k = 0; k < count; k++) stretch.lastWalked.delete(keyOf(stretch.walk.pop()!));
    };

    // Drawing on or off. A page drawing a trip says which (`trip`, its own id for it): turned on again
    // for the same trip, on this connection or a later one, the trip goes on where it got to.
    const draw = (msg: { on?: unknown; trip?: unknown }): DrawStatus => {
      drawing = msg?.on === true;
      trail = null;
      const trip = typeof msg?.trip === 'number' && Number.isFinite(msg.trip) && msg.trip > 0 ? msg.trip : 0;
      const kept = trips.get(player.id);
      const now = clock();
      if (drawing && trip && kept?.trip === trip && now - kept.at <= LATE_FIX_MAX_MS) {
        stretch = kept.stretch;
        kept.at = now;
      } else {
        // (Off: the trip is over. On without a trip: drawing in fixes from one that is.)
        if (kept && (kept.stretch === stretch || (drawing && trip))) trips.delete(player.id);
        stretch = newStretch();
        if (drawing && trip) {
          for (const [id, t] of trips) if (now - t.at > LATE_FIX_MAX_MS) trips.delete(id);
          trips.set(player.id, { trip, stretch, last: null, at: now });
        }
      }
      return { ok: true, drawing };
    };

    /**
     * Which cells are the player's team's during one move: the map, the pixels this move has
     * colored so far (not saved yet), and big loops still filling in.
     */
    const teamView = (team: Team) => {
      const code = TEAM_CODE[team];
      const read = store.teamReader();
      const added = new Set<number>();
      const waiting = fills.filter((j) => j.team === team).map((j) => j.rows);
      const isTeam = (x: number, y: number) => {
        if (x < 0 || y < 0 || x >= n || y >= n) return false;
        if (added.has(x * n + y)) return true;
        for (const rows of waiting) if (inSpans(rows, x, y)) return true;
        return read(x, y) === code;
      };
      return { isTeam, added, waiting };
    };
    type TeamView = ReturnType<typeof teamView>;

    /**
     * Cell `c` has just turned the team's color: fills in whatever it cuts off from the rest of the
     * map (at once if small, otherwise in the background). Whether it closed anything.
     */
    const closeLoops = (c: Cell, view: TeamView, out: Loops) => {
      const holes = holesAt(c.x, c.y, view.isTeam);
      for (const { spans, size } of holes) {
        out.count++;
        const id = ++fillSeq;
        // Big loops, and anything past FILL_NOW pixels in all for this move, fill in the background.
        if (size > FILL_NOW || out.inside.length + size > FILL_NOW) {
          out.later.push({ spans, id });
          out.shapes.push({ id, spans, at: c, count: size, big: true });
          view.waiting.push(spanIndex(spans));
          continue;
        }
        // (The runs include any of the team's pixels inside: those stay as they are.)
        let count = 0;
        for (const [y, x0, x1] of spans) {
          for (let x = x0; x <= x1; x++) {
            if (view.isTeam(x, y)) continue;
            out.inside.push({ x, y });
            view.added.add(x * n + y);
            count++;
          }
        }
        if (count) out.shapes.push({ id, spans, at: c, count, big: false });
      }
      return holes.length > 0;
    };

    /**
     * The trail moves on to pixel `c` (next to the last one), which turns the team's color. If that
     * closes a ring of the team's pixels (this trail, earlier ones, teammates' or filled land: touching,
     * corner to corner too), what it surrounds is filled in. Getting within LOOP_REACH pixels of an
     * older part of this trip's trail closes one too.
     */
    const stepOnto = (c: Cell, view: TeamView, out: Loops) => {
      const last = stretch.walk[stretch.walk.length - 1];
      if (last && last.x === c.x && last.y === c.y) return;
      if (!isCellInt(c.x) || !isCellInt(c.y)) return;
      const now = stretch.walkStart + stretch.walk.length;
      const known = view.isTeam(c.x, c.y);
      tread(c);
      if (known) return; // already the team's: nothing new can be surrounded
      view.added.add(keyOf(c));
      if (closeLoops(c, view, out)) return;
      // Close to an older part of this trip's trail (not the last few pixels, always close by): a
      // short line to it closes a loop, if that would surround anything.
      let to: Cell | null = null, toAt = 0, toDist = Infinity;
      for (let dy = -LOOP_REACH; dy <= LOOP_REACH; dy++) {
        for (let dx = -LOOP_REACH; dx <= LOOP_REACH; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) < 2) continue; // touching: handled above
          const p = { x: c.x + dx, y: c.y + dy };
          const k = stretch.lastWalked.get(keyOf(p));
          if (k === undefined || now - k <= 4 || !view.isTeam(p.x, p.y)) continue;
          const d = dx * dx + dy * dy;
          if (d < toDist || (d === toDist && k < toAt)) [to, toAt, toDist] = [p, k, d];
        }
      }
      if (!to) return;
      const link = lineCells(c, to)
        .slice(1, -1)
        .filter((l) => isCellInt(l.x) && isCellInt(l.y) && !view.isTeam(l.x, l.y));
      const before = out.count;
      for (const l of link) {
        tread(l);
        view.added.add(keyOf(l));
        closeLoops(l, view, out);
      }
      if (out.count > before) {
        for (const l of link) out.links.push(l);
        return;
      }
      for (const l of link) view.added.delete(keyOf(l));
      untread(link.length);
    };

    /**
     * Drawing: the pixels on the straight line from the last point to this one turn the player's
     * team's color, at any speed (on foot, by bike, in a car or on a train), and so does anything
     * inside a loop they close. Fixes that are too imprecise are skipped; after a long gap a new
     * stretch starts where the player is, without a line across.
     */
    const drawTo = (here: PlayerLocation, accuracy: number): DrawnStep => {
      if (!here.simulated && accuracy > perks.drawAccuracy) {
        return { painted: 0, meters: 0, note: `Waiting for a more precise location to draw (now ±${Math.round(accuracy)} m).` };
      }
      // (Drawing a trip, the line goes on from the trip's last point, whichever device sent it.)
      const kept = tripOf();
      if (kept) kept.at = clock();
      const prev = kept ? kept.last : trail;
      let walked = [here.cell];
      let meters = 0;
      let restart = !prev;
      if (prev) {
        const dist = haversine(prev.lat, prev.lng, here.lat, here.lng);
        const ms = here.at - prev.at;
        // (A move across the date line is a gap too: on the grid, its ends are a world apart.)
        if (ms <= DRAW_GAP_MS && dist <= DRAW_GAP_M && Math.abs(prev.cell.x - here.cell.x) < n / 2) {
          walked = lineCells(prev.cell, here.cell);
          meters = dist;
        } else {
          restartTrail();
          restart = true;
        }
      }
      if (kept) kept.last = here;
      else trail = here;
      const loops: Loops = { inside: [], later: [], links: [], count: 0, shapes: [] };
      const view = teamView(player.team);
      for (const c of walked) stepOnto(c, view, loops);
      const onGrid = (c: Cell) => isCellInt(c.x) && isCellInt(c.y);
      const painted = store.paintCells([...walked, ...loops.links].filter(onGrid), player.team, player.id);
      let filled = 0;
      if (loops.inside.length) {
        // The inside of each loop goes into the history whole, as a fill (the time-lapse floods it in).
        const inside = store.paintCells(loops.inside.filter(onGrid), player.team, player.id, { history: false });
        const t = Date.now();
        for (const shape of loops.shapes) if (!shape.big) store.recordFill(player.id, player.team, shape.spans, t);
        filled = inside.length;
        for (const p of inside) painted.push(p);
      }
      // Loops count toward achievements when they took something (not walks round your own land);
      // big ones when they are done.
      const small = loops.count - loops.later.length;
      recordDrawing(player.id, player.team, painted, meters, filled ? small : 0);
      // The map hears about each loop's fill first, so it can flood the new pixels in.
      for (const shape of loops.shapes) sendFill(player.id, player.team, shape);
      if (painted.length) announce(painted, player.id);
      io.to(`p:${player.id}`).emit('me', ownStats(player.id));
      let filling = 0;
      for (const { spans, id } of loops.later) {
        for (const [, x0, x1] of spans) filling += x1 - x0 + 1;
        fillLater(player.id, player.team, spans, id);
      }
      return {
        painted: painted.length,
        meters: Math.round(meters),
        ...(loops.count && { loops: loops.count, filled }),
        ...(filling && { filling, bigLoops: loops.later.length }),
        path: walked.filter(onGrid).flatMap((c) => [c.x, c.y]),
        ...(restart && { restart: true }),
      };
    };

    const locate = (loc: LocationPayload): LocationStatus => {
      const lat = Number(loc?.lat);
      const lng = Number(loc?.lng);
      const accuracy = Number(loc?.accuracy);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 85.05 || Math.abs(lng) > 180) {
        return { ok: false, reason: 'Invalid location.' };
      }
      // A fix held back while the connection was down is timed by when it was taken. (The device's
      // own clock only measures how late it is, so the two clocks needn't agree.)
      const age = loc?.age === undefined ? 0 : Number(loc.age);
      if (!Number.isFinite(age) || age < 0) return { ok: false, reason: 'Invalid location.' };
      if (age > LATE_FIX_MAX_MS + 60_000) return { ok: false, reason: 'Location too old.' };
      const at = clock() - age;
      // Taken before the last fix this connection had (a held-back one that came too late): it is
      // where the player was, not where they are, and the trail has already moved on.
      if (location && at < location.at) return { ok: true, x: location.cell.x, y: location.cell.y };
      // The same for a trip being drawn: taken before its last point, sent by another device (the
      // iPhone app while the phone was locked, say), it was drawn past already.
      const kept = drawing ? tripOf() : null;
      if (kept?.last && at < kept.last.at) return { ok: true, x: kept.last.cell.x, y: kept.last.cell.y };
      const simulated = loc?.simulated === true;
      // (A refused fix leaves the last good one in place: the next is checked against it.)
      if (simulated && !perks.simulate) return { ok: false, reason: 'Simulated locations are disabled.' };
      if (!simulated) {
        if (!Number.isFinite(accuracy) || accuracy > perks.maxAccuracy) {
          return { ok: false, reason: `Location too imprecise (±${Math.round(accuracy)} m).` };
        }
        const prev = location;
        if (prev && !prev.simulated) {
          const dt = Math.max(1, (at - prev.at) / 1000);
          const dist = haversine(prev.lat, prev.lng, lat, lng);
          // Allow jitter within the reported accuracy but reject implausible teleports.
          if (dist / dt > opts.maxSpeedMps && dist > 250 + accuracy) {
            return { ok: false, reason: 'Location jump rejected.' };
          }
        }
      }
      const cell = lngLatToCell(lng, lat, L);
      location = { lat, lng, cell, at, simulated };
      // Look up the city and country here before the player draws (once per ~1 km tile), and the
      // neighbourhoods around them before they open the map (once per ~30 km area).
      void places.ensure(cell.x, cell.y);
      hoods.warmAround(lng, lat);
      const drawn = drawing ? drawTo(location, accuracy) : undefined;
      return { ok: true, x: cell.x, y: cell.y, ...(drawn && { drawn }) };
    };

    return { draw, locate };
  };
  type Drawer = ReturnType<typeof drawerFor>;

  // ---- the walk the iPhone app sends while the phone is locked ----
  /**
   * The page is paused while the phone is locked, so the iPhone app sends the walk it records itself,
   * as it goes (TRIP_UPLOAD_PATH), and it is drawn at once, on the trip's trail, as if the page had
   * sent it: other players see it as it happens. Each player's app has a drawer here for the trip it
   * says. A trip the player has moved on from since isn't drawn (the app is told it is over); with no
   * trip kept (the server restarted), the app's carries on. The answer says what each fix drew, for
   * the page to count when it is back.
   */
  const phones = new Map<number, { trip: number; team: Team; drawer: Drawer; at: number }>();
  /** (An upload every 10 seconds or so is usual; a backlog after a dead zone comes a few at a time.) */
  const tripUploads = new Throttle(120, 60_000);
  app.post(TRIP_UPLOAD_PATH, express.json({ limit: '256kb' }), (req, res) => {
    const reply = (status: number, r: TripUploadReply) => res.status(status).json(r);
    const player = playerOf(req);
    if (!player) return reply(401, { ok: false, error: 'Unknown player' });
    const trip: unknown = req.body?.trip;
    const fixes: unknown = req.body?.fixes;
    if (typeof trip !== 'number' || !Number.isFinite(trip) || trip <= 0 || !Array.isArray(fixes) || fixes.length > TRIP_UPLOAD_MAX) {
      return reply(400, { ok: false, error: 'Bad upload.' });
    }
    const now = clock();
    const key = String(player.id);
    const wait = tripUploads.retryAfter(key, now);
    if (wait) {
      res.set('Retry-After', String(Math.ceil(wait / 1000)));
      return reply(429, { ok: false, error: 'Too many uploads.' });
    }
    tripUploads.record(key, now);
    const kept = trips.get(player.id);
    if (kept && kept.trip !== trip && now - kept.at <= LATE_FIX_MAX_MS) return reply(409, { ok: false, error: 'That trip is over.' });
    for (const [id, ph] of phones) if (now - ph.at > LATE_FIX_MAX_MS) phones.delete(id);
    let phone = phones.get(player.id);
    if (!phone || phone.trip !== trip || phone.team !== player.team) {
      phone = { trip, team: player.team, drawer: drawerFor(player, perksFor(req.socket.remoteAddress, req.headers, player)), at: now };
      phones.set(player.id, phone);
    }
    phone.at = now;
    phone.drawer.draw({ on: true, trip });
    const drawn: DrawnStep[] = [];
    try {
      for (const f of fixes) {
        const r = phone.drawer.locate(f as LocationPayload);
        // (A fix too imprecise to draw with isn't news to a page that is away.)
        if (r.ok && r.drawn && !r.drawn.note) drawn.push(r.drawn);
      }
    } catch (e) {
      console.error(`[trip] ${(e as Error)?.stack ?? e}`);
      return reply(500, { ok: false, error: SERVER_ERROR });
    }
    reply(200, { ok: true, drawn });
  });

  io.on('connection', (socket: Socket) => {
    socket.emit('leaderboard', worldBoard());

    socket.on('subscribe', guard('subscribe', undefined, (msg: { keys?: unknown }) => {
      const keys = msg?.keys;
      if (!Array.isArray(keys)) return;
      const wanted = new Set(
        keys
          .slice(0, 400)
          .filter((k): k is string => typeof k === 'string' && /^\d+:\d+$/.test(k))
          .map((k) => `c:${k}`),
      );
      for (const room of socket.rooms) {
        if (room.startsWith('c:') && !wanted.has(room)) socket.leave(room);
      }
      socket.join([...wanted]);
    }));

    const player = socket.data.player as Player | null;
    if (!player) {
      // Visitors get live pixels and boards (above); drawing needs an account.
      const signUp = 'Sign up or log in to draw.';
      socket.on('draw', (_msg: unknown, ack?: (r: DrawStatus) => void) => typeof ack === 'function' && ack({ ok: false, error: signUp }));
      socket.on('location', (_loc: unknown, ack?: (s: LocationStatus) => void) => typeof ack === 'function' && ack({ ok: false, reason: signUp }));
      return;
    }
    socket.join(`p:${player.id}`);
    socket.emit('me', { ...ownStats(player.id), account: accountOf(player.id) });
    const drawer = drawerFor(player, socket.data.perks as ReturnType<typeof perksFor>);
    socket.on('draw', guard('draw', { ok: false, error: SERVER_ERROR } as DrawStatus, (msg: { on?: unknown; trip?: unknown }, ack) => {
      const r = drawer.draw(msg);
      if (typeof ack === 'function') ack(r);
    }));
    socket.on('location', guard('location', { ok: false, reason: SERVER_ERROR } as LocationStatus, (loc: LocationPayload, ack) => {
      const r = drawer.locate(loc);
      if (typeof ack === 'function') ack(r);
    }));
  });

  return {
    http,
    io,
    store,
    /** One round of looking up borders ahead of time (see prepareBorders): how many lookups it made. */
    prepareBorders,
    listen: () =>
      new Promise<number>((res) => {
        http.listen(opts.port, () => {
          const addr = http.address();
          res(typeof addr === 'object' && addr ? addr.port : opts.port);
        });
      }),
    close: () =>
      new Promise<void>((res) => {
        closing = true;
        // Big loops still filling in are finished first (they would be lost), for up to 10 s.
        if (fillTimer) clearImmediate(fillTimer);
        const until = Date.now() + 10_000;
        while (fills.length && Date.now() < until) fillTurn();
        if (fills.length) console.warn(`[fill] ${fills.length} big loop(s) were not finished before stopping.`);
        fills.length = 0;
        for (const t of [lbTimer, overviewTimer, ...backfillTimers, ...prepareTimers, ...compactTimers]) if (t) clearTimeout(t);
        io.close();
        http.close(() => {
          store.close();
          res();
        });
      }),
  };
}
