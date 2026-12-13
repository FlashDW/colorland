import express, { type Request, type Response } from 'express';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { Server, type Socket } from 'socket.io';
import { Store, type Player } from './db.js';
import { TileRenderer } from './tiles.js';
import { hashPassword, hashToken, PASSWORD_MIN, Throttle, validPassword, verifyPassword } from './auth.js';
import { readFileSync } from 'node:fs';
import { hoodOutline, Neighbourhoods, pointInRings, TILE_LEVEL as HOOD_TILE_LEVEL, type Hood, type HoodProvider } from './neighbourhoods.js';
import { Places, PLACE_TILE_LEVEL, type PlaceProvider, type ShapeProvider } from './places.js';
import { chargesNow, formatWait, nextChargeIn, type ChargeRule, type StoredCharges } from '../shared/charges.js';
import { MAX_REACH, chargesOfLevel, levelOf, reachOf, squareSize, xpOf } from '../shared/levels.js';
import {
  CHUNK_SIZE,
  cellSizeMeters,
  chunkKey,
  chunkOf,
  gridToLngLat,
  haversine,
  isWithinReach,
  lngLatToCell,
  parseColor,
  type Cell,
} from '../shared/grid.js';
import {
  BOARD_SCOPES,
  CANVASES,
  ERASE,
  PERIODS,
  PERIOD_MS,
  TEAM_COLORS,
  isCanvasId,
  type AreaMap,
  type AreaScope,
  type AuthResult,
  type BoardScope,
  type CanvasId,
  type Charges,
  type Leaderboard,
  type LeaderboardEntry,
  type LocationPayload,
  type LocationStatus,
  type PaintManyResult,
  type PaintResult,
  type Period,
  type PixelDTO,
  type PlayerStats,
  type ServerConfig,
  type Team,
} from '../shared/protocol.js';

export interface AppOptions {
  port: number;
  dbPath: string;
  gridLevel: number;
  /** Strictest accepted location precision (metres), for ordinary players. */
  maxAccuracyMeters: number;
  /** Looser precision for players who have the testing tools. */
  relaxedAccuracyMeters: number;
  locationTtlMs: number;
  maxSpeedMps: number;
  /** Everyone gets testing tools (simulated location, relaxed accuracy): development only. */
  devLocationAllowed: boolean;
  /** Only browsers on the host computer itself (not via tunnel/proxy) get the testing tools. */
  localTools: boolean;
  /**
   * The same number of paint charges (drops) at every level, instead of each level's own (see
   * shared/levels.ts). For tests.
   */
  paintCharges?: number;
  /** One charge comes back this often (default 30 s). */
  chargeEveryMs?: number;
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
   * Look up neighbourhood borders ahead of time wherever players have been or painted, and next to
   * those: a first round soon after start, then one every `everyMs` (off when not given).
   */
  prepareBorders?: { everyMs: number; firstAfterMs?: number; pauseMs?: number };
  staticDir?: string;
  /**
   * When hosted behind a provider's proxy, the request header that carries the visitor's real IP
   * (set by that proxy, overwriting anything the visitor sent), e.g. x-real-ip on Railway.
   * Without it, every visitor would look like the proxy, and share one sign-up/log-in limit.
   */
  clientIpHeader?: string;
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
/** How often pixels painted before their area was known get their city and country filled in. */
const BACKFILL_EVERY_MS = 120_000;
/** Largest map views (degrees across) that show neighbourhood or city borders. */
const HOOD_VIEW_MAX = 0.8;
const CITY_VIEW_MAX = 8;
/** Views up to this size (degrees) also look up a few points, so nearby cities get borders. */
const CITY_SAMPLE_MAX = 1.5;

/** Country names by ISO code, from the country borders that ship with the game. */
const COUNTRY_NAMES = new Map<string, string>(
  (JSON.parse(readFileSync(new URL('../shared/countries.json', import.meta.url), 'utf8')) as GeoJSON.FeatureCollection).features.map(
    (f) => [f.properties!.id as string, f.properties!.name as string],
  ),
);

export function createApp(opts: AppOptions) {
  const store = new Store(opts.dbPath);
  const hoods = new Neighbourhoods(store, opts.hoodProvider, opts.hoodWaitMs);
  const L = opts.gridLevel;
  const places = new Places(store, opts.placeProvider ?? null, L, opts.placeWaitMs, opts.shapeProvider ?? null);

  // ---- achievements and levels (see shared/levels.ts) ----
  // A "place" is a ~1 km map tile (the same tiles as city and country lookups).
  const placeShift = Math.max(0, L - PLACE_TILE_LEVEL);
  const placeMark = (x: number, y: number) => (x >> placeShift) * 65536 + (y >> placeShift);
  if (store.countPastProgress(placeShift)) console.log('[levels] counted everyone\'s past painting toward achievements');
  const levelFor = (playerId: number) => levelOf(xpOf(store.progress(playerId)));
  /**
   * Counts newly painted pixels toward the painter's achievements (erasing does not count). A level
   * gained here also fills up the drops it adds, on both canvases.
   */
  const recordPainting = (playerId: number, team: Team, canvas: CanvasId, painted: { pixel: PixelDTO; prevOwnerId: number | null }[]) => {
    if (!painted.length) return;
    const marks = new Map<string, { kind: 'days' | 'places' | 'colors'; mark: number }>();
    const mark = (kind: 'days' | 'places' | 'colors', value: number) => marks.set(`${kind}:${value}`, { kind, mark: value });
    mark('days', Math.floor(Date.now() / 86_400_000));
    let captured = 0;
    for (const { pixel, prevOwnerId } of painted) {
      mark('places', placeMark(pixel.x, pixel.y));
      if (canvas === 'free') mark('colors', pixel.color);
      else if (prevOwnerId !== null && prevOwnerId !== playerId && store.teamOf(prevOwnerId) !== team) captured++;
    }
    const battle = canvas === 'battle' ? painted.length : 0;
    const before = levelFor(playerId);
    store.recordProgress(playerId, { painted: painted.length, battle, captured }, [...marks.values()]);
    const after = levelFor(playerId);
    if (after > before) addLevelCharges(playerId, before, after);
  };

  // ---- paint charges ("drops"): how many you hold depends on your level ----
  const everyMs = Math.max(100, opts.chargeEveryMs ?? 30_000);
  const ruleFor = (level: number): ChargeRule => ({ max: Math.max(1, opts.paintCharges ?? chargesOfLevel(level)), everyMs });
  const chargesOf = (playerId: number, canvas: CanvasId, rule: ChargeRule, now = Date.now()) =>
    chargesNow(store.charges(playerId, canvas), rule, now);
  const chargeView = (c: StoredCharges, rule: ChargeRule, now = Date.now()): Charges => ({
    count: c.count,
    max: rule.max,
    everyMs: rule.everyMs,
    nextInMs: nextChargeIn(c, rule, now),
  });
  /** A new level holds more drops: the extra ones are given straight away, on each canvas. */
  const addLevelCharges = (playerId: number, from: number, to: number) => {
    const now = Date.now();
    const old = ruleFor(from);
    const extra = ruleFor(to).max - old.max;
    if (extra <= 0) return;
    for (const canvas of CANVASES) {
      const c = chargesOf(playerId, canvas, old, now);
      store.setCharges(playerId, canvas, { count: c.count + extra, at: c.at });
    }
  };
  /** A player's own stats: with their paint charges on each canvas. */
  const ownStats = (id: number): PlayerStats => {
    const now = Date.now();
    const rule = ruleFor(levelFor(id));
    return {
      ...store.statsById(id),
      charges: {
        free: chargeView(chargesOf(id, 'free', rule, now), rule, now),
        battle: chargeView(chargesOf(id, 'battle', rule, now), rule, now),
      },
      hideName: store.hidesName(id),
      progress: store.progress(id),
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
  // ---- neighbourhood borders, looked up ahead of time ----
  // Wherever players have been located or have painted (busiest first), then the areas around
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

  const tiles = Object.fromEntries(CANVASES.map((c) => [c, new TileRenderer(store, L, c)])) as Record<CanvasId, TileRenderer>;
  const app = express();
  app.use(express.json({ limit: '16kb' }));
  const http = createServer(app);
  const io = new Server(http, { cors: { origin: true } });

  const publicConfig: ServerConfig = {
    gridLevel: L,
    chunkSize: CHUNK_SIZE,
    overviewMaxZoom: L - 8,
    devLocationAllowed: false,
    maxAccuracyMeters: opts.maxAccuracyMeters,
    nearbyRadius: opts.nearbyRadius,
  };
  const n = 2 ** L;
  const maxChunk = n / CHUNK_SIZE;
  const isCellInt = (v: number) => Number.isInteger(v) && v >= 0 && v < n;

  const tokenOf = (req: Request) => String(req.headers.authorization ?? '').replace(/^Bearer /, '');
  const playerOf = (req: Request) => store.playerByToken(tokenOf(req));
  const authResult = (p: Player, token: string): AuthResult => ({ token, username: p.username, team: p.team });

  // Slow down password guessing and mass sign-ups (account security only — painting has no limits).
  const loginByName = new Throttle(10, 15 * 60_000);
  const loginByIp = new Throttle(50, 15 * 60_000);
  const signupByIp = new Throttle(20, 60 * 60_000);
  const passwordByPlayer = new Throttle(10, 15 * 60_000);
  const tooMany = (res: Response, ms: number) =>
    res.status(429).json({ error: `Too many attempts. Try again in ${Math.max(1, Math.ceil(ms / 60_000))} min.` });

  /** Ends the live connections of signed-out devices so they stop painting immediately. */
  const disconnectSessions = (playerId: number, keep?: string) => {
    const keepHash = keep ? hashToken(keep) : null;
    for (const s of io.sockets.sockets.values()) {
      if (s.data.player?.id === playerId && s.data.tokenHash !== keepHash && !store.playerByTokenHash(s.data.tokenHash)) {
        s.disconnect(true);
      }
    }
  };

  // ---------- HTTP API ----------
  /** What a given connection may do: testing tools are for development or the host computer only. */
  const perksFor = (addr: string | undefined, headers: Parameters<typeof isDirectLocal>[1]) => {
    const tools = opts.devLocationAllowed || (opts.localTools && isDirectLocal(addr, headers));
    return { simulate: tools, maxAccuracy: tools ? opts.relaxedAccuracyMeters : opts.maxAccuracyMeters };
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
    if (!validPassword(password)) return res.status(400).json({ error: `Use a password of at least ${PASSWORD_MIN} characters.` });
    if (store.playerByName(username)) return res.status(409).json({ error: 'That name is taken.' });
    // Sign-ups from the computer running the server are never limited; visitors are.
    const local = isDirectLocal(req.socket.remoteAddress, req.headers);
    const ip = clientIp(req.socket.remoteAddress, req.headers, opts.clientIpHeader);
    const wait = local ? 0 : signupByIp.retryAfter(ip);
    if (wait) return tooMany(res, wait);
    try {
      const hash = await hashPassword(password);
      const p = store.createPlayer(username, hash);
      if (!local) signupByIp.record(ip);
      res.json(authResult(p, p.token));
    } catch {
      res.status(409).json({ error: 'That name is taken.' });
    }
  });

  app.post('/api/login', async (req, res) => {
    const username = String(req.body?.username ?? '').trim();
    const password = String(req.body?.password ?? '');
    const ip = clientIp(req.socket.remoteAddress, req.headers, opts.clientIpHeader);
    const nameKey = username.toLowerCase();
    const wait = Math.max(loginByName.retryAfter(nameKey), loginByIp.retryAfter(ip));
    if (wait) return tooMany(res, wait);
    const row = store.authRow(username);
    const ok = !!row && (await verifyPassword(password, row.password_hash));
    if (!ok || !row) {
      loginByName.record(nameKey);
      loginByIp.record(ip);
      return res.status(401).json({ error: 'Wrong username or password.' });
    }
    loginByName.reset(nameKey);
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
      const wait = passwordByPlayer.retryAfter(key);
      if (wait) return tooMany(res, wait);
      if (!(await verifyPassword(String(current ?? ''), existing))) {
        passwordByPlayer.record(key);
        return res.status(403).json({ error: 'Your current password is wrong.' });
      }
      passwordByPlayer.reset(key);
    }
    store.setPasswordHash(player.id, await hashPassword(password));
    if (existing) {
      store.deleteOtherSessions(player.id, token);
      disconnectSessions(player.id, token);
    }
    res.json({ ok: true, signedOutOthers: !!existing });
  });

  app.get('/api/me', (req, res) => {
    const player = playerOf(req);
    if (!player) return res.status(401).json({ error: 'Unknown player' });
    res.json({ ...ownStats(player.id), hasPassword: store.hasPassword(player.id) });
  });

  /** Your settings: `hideName` keeps your name off your pixels for everyone else. */
  app.post('/api/settings', (req, res) => {
    const player = playerOf(req);
    if (!player) return res.status(401).json({ error: 'Unknown player' });
    const hideName = req.body?.hideName;
    if (typeof hideName !== 'boolean') return res.status(400).json({ error: 'Nothing to change.' });
    store.setHideName(player.id, hideName);
    const stats = ownStats(player.id);
    io.to(`p:${player.id}`).emit('me', stats); // your other devices
    res.json({ ...stats, hasPassword: store.hasPassword(player.id) });
  });

  app.get('/api/players/:username', (req, res) => {
    const s = store.stats(req.params.username);
    if (!s) return res.status(404).json({ error: 'No such player' });
    res.json(s);
  });

  /** World, all time: the live ownership counters (also pushed to every player as they change). */
  const worldBoard = (canvas: CanvasId): Leaderboard => ({ canvas, scope: 'world', period: 'all', ...store.worldLeaderboard(canvas, BOARD_TOP) });

  /** A board from all its rows (most first): the top players, team totals and the asking player's place. */
  const finishBoard = (rows: LeaderboardEntry[], me: string | undefined) => {
    const teams: Record<Team, number> = { red: 0, blue: 0 };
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
  function worldPeriodBoard(canvas: CanvasId, period: Period, me: string | undefined): Leaderboard {
    if (period === 'all') {
      const board = worldBoard(canvas);
      const s = me ? store.stats(me) : undefined;
      const you = s ? { rank: s[canvas].owned ? s[canvas].rank : null, value: s[canvas].owned } : undefined;
      return { ...board, you };
    }
    const rows = cachedRows(`${canvas}|world|${period}`, () => store.boardRows(canvas, sinceOf(period)));
    return { canvas, scope: 'world', period, ...finishBoard(rows, me) };
  }

  const countryCode = (key: string) => key.slice('country:'.length);

  /** A city or country board, for its area id (0: none found here). */
  function areaBoard(canvas: CanvasId, kind: 'city' | 'country', id: number, period: Period, me: string | undefined): Leaderboard {
    const row = store.areaById(id)!;
    const rows = cachedRows(`${canvas}|${kind}:${id}|${period}`, () => store.boardRows(canvas, sinceOf(period), { kind, id }));
    const shape = kind === 'city' ? store.shape(id) : undefined;
    const bbox = shape?.geometry ? ([shape.west, shape.south, shape.east, shape.north] as [number, number, number, number]) : undefined;
    return {
      canvas, scope: kind, period, ...finishBoard(rows, me),
      area: { id: kind === 'country' ? countryCode(row.key) : String(id), name: row.name, kind, ...(bbox && { bbox }) },
    };
  }

  const emptyBoard = (canvas: CanvasId, scope: BoardScope, period: Period, me: string | undefined, area: Leaderboard['area']): Leaderboard => ({
    canvas, scope, period, entries: [], teams: { red: 0, blue: 0 }, players: 0, you: me ? { rank: null, value: 0 } : undefined, area,
  });

  /** The city or country containing cell (x, y), in a time frame. */
  async function placeBoard(
    canvas: CanvasId,
    kind: 'city' | 'country',
    x: number,
    y: number,
    period: Period,
    me: string | undefined,
  ): Promise<Leaderboard> {
    const place = await places.at(x, y);
    const found = place?.[kind];
    if (!found) {
      const name = kind === 'city' ? 'Your city' : 'Your country';
      const status = place ? 'ready' : places.status(x, y);
      return emptyBoard(canvas, kind, period, me, { id: null, name, kind, status });
    }
    return areaBoard(canvas, kind, found.id, period, me);
  }

  /** Pixels per player inside a neighbourhood, painted at or after `since`. */
  function hoodRows(canvas: CanvasId, hood: Hood, since: number): LeaderboardEntry[] {
    const nw = lngLatToCell(hood.west, hood.north, L);
    const se = lngLatToCell(hood.east, hood.south, L);
    const tally = new Map<string, LeaderboardEntry>();
    for (const p of store.region(canvas, nw.x, nw.y, se.x, se.y)) {
      if (p.t < since) continue;
      const [plng, plat] = gridToLngLat(p.x + 0.5, p.y + 0.5, L);
      if (!pointInRings(plng, plat, hood.rings)) continue;
      const e = tally.get(p.owner!) ?? { username: p.owner!, team: (p.team ?? 'red') as Team, value: 0 };
      e.value++;
      tally.set(p.owner!, e);
    }
    return [...tally.values()].sort((a, b) => b.value - a.value || a.username.localeCompare(b.username));
  }

  function hoodBoardOf(canvas: CanvasId, hood: Hood, period: Period, me: string | undefined): Leaderboard {
    const rows = cachedRows(`${canvas}|hood:${hood.id}|${period}`, () => hoodRows(canvas, hood, sinceOf(period)));
    return {
      canvas, scope: 'hood', period, ...finishBoard(rows, me),
      area: { id: hood.id, name: hood.name, kind: hood.kind, bbox: [hood.west, hood.south, hood.east, hood.north] },
    };
  }

  /** Leaderboard for the neighbourhood containing cell (x, y), or a fixed radius around it. */
  async function hoodBoard(canvas: CanvasId, x: number, y: number, period: Period, me: string | undefined): Promise<Leaderboard> {
    const [lng, lat] = gridToLngLat(x + 0.5, y + 0.5, L);
    const hood = await hoods.at(lng, lat);
    if (hood) return hoodBoardOf(canvas, hood, period, me);
    const since = sinceOf(period);
    const r = opts.nearbyRadius;
    const tally = new Map<string, LeaderboardEntry>();
    for (const p of store.region(canvas, x - r, y - r, x + r, y + r)) {
      if (p.t < since) continue;
      const e = tally.get(p.owner!) ?? { username: p.owner!, team: (p.team ?? 'red') as Team, value: 0 };
      e.value++;
      tally.set(p.owner!, e);
    }
    const rows = [...tally.values()].sort((a, b) => b.value - a.value || a.username.localeCompare(b.username));
    const km = Math.max(1, Math.round((cellSizeMeters(lat, L) * r) / 1000));
    const area = { id: null, name: `Within ~${km} km`, kind: 'radius', status: hoods.status(lng, lat) };
    return { canvas, scope: 'hood', period, ...finishBoard(rows, me), area };
  }

  /** The board of a given area (picked on the map), or null if there is no such area. */
  function pickedBoard(canvas: CanvasId, scope: AreaScope, id: string, period: Period, me: string | undefined): Leaderboard | null {
    if (scope === 'hood') {
      const hood = hoods.byId(id);
      return hood ? hoodBoardOf(canvas, hood, period, me) : null;
    }
    if (scope === 'city') {
      const row = /^\d{1,12}$/.test(id) ? store.areaById(Number(id)) : undefined;
      return row?.kind === 'city' ? areaBoard(canvas, 'city', row.id, period, me) : null;
    }
    if (!/^[a-z]{2}$/.test(id)) return null;
    const row = store.areaByKey(`country:${id}`);
    if (row) return areaBoard(canvas, 'country', row.id, period, me);
    // Nobody has painted there yet: an empty board, named from the country borders.
    const name = COUNTRY_NAMES.get(id);
    return name ? emptyBoard(canvas, 'country', period, me, { id, name, kind: 'country' }) : null;
  }

  /**
   * GET /api/leaderboard?canvas&scope&period&x&y|area — scope hood (alias nearby), city, country
   * or world (default); period day, week, month, year or all (default). Other scopes than the world
   * need the asking player's cell, or `area`: an area picked on the map. With a sign-in token, the
   * board includes your own place.
   */
  app.get('/api/leaderboard', async (req, res) => {
    const canvas = req.query.canvas ?? 'free';
    if (!isCanvasId(canvas)) return res.status(400).json({ error: 'Bad canvas' });
    const rawScope = req.query.scope === 'nearby' ? 'hood' : (req.query.scope ?? 'world');
    if (!BOARD_SCOPES.includes(rawScope as BoardScope)) return res.status(400).json({ error: 'Bad scope' });
    const scope = rawScope as BoardScope;
    const rawPeriod = req.query.period ?? 'all';
    if (!PERIODS.includes(rawPeriod as Period)) return res.status(400).json({ error: 'Bad period' });
    const period = rawPeriod as Period;
    const me = tokenOf(req) ? playerOf(req)?.username : undefined;
    if (scope === 'world') return res.json(worldPeriodBoard(canvas, period, me));
    if (typeof req.query.area === 'string') {
      const board = req.query.area.length <= 40 ? pickedBoard(canvas, scope, req.query.area, period, me) : null;
      return board ? res.json(board) : res.status(404).json({ error: 'No such area' });
    }
    const x = Number(req.query.x);
    const y = Number(req.query.y);
    if (!isCellInt(x) || !isCellInt(y)) return res.status(400).json({ error: 'Bad location' });
    try {
      res.json(scope === 'hood' ? await hoodBoard(canvas, x, y, period, me) : await placeBoard(canvas, scope, x, y, period, me));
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
    const t: Record<Team, number> = { red: 0, blue: 0 };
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
   * GET /api/areas?canvas&scope&period&w&s&e&n&have — the neighbourhoods or cities in a map view
   * (lng/lat bounds), with their outlines (except those listed in `have`), and on the competition
   * canvas, the pixels each team has in each area (countries too). Also starts lookups for the view.
   */
  app.get('/api/areas', (req, res) => {
    const canvas = req.query.canvas ?? 'free';
    const scope = req.query.scope;
    const period = req.query.period ?? 'all';
    const [w, s, e, n] = ['w', 's', 'e', 'n'].map((k) => Number(req.query[k]));
    if (!isCanvasId(canvas) || !['hood', 'city', 'country'].includes(scope as string) || !PERIODS.includes(period as Period)) {
      return res.status(400).json({ error: 'Bad request' });
    }
    if (![w, s, e, n].every(Number.isFinite) || w >= e || s >= n) return res.status(400).json({ error: 'Bad view' });
    const west = Math.max(-180, w), east = Math.min(180, e), south = Math.max(-85.06, s), north = Math.min(85.06, n);
    const have = new Set(String(req.query.have ?? '').split(',').filter(Boolean).slice(0, 1000));
    const since = sinceOf(period as Period);
    const battle = canvas === 'battle';
    const out: AreaMap = { canvas, scope: scope as AreaScope, period: period as Period, areas: [], scores: {} };
    const tag = `${canvas}|${period}`;
    if (scope === 'country') {
      if (battle) {
        const teams = cached(`${tag}|countries`, () => store.teamsByArea(canvas, 'country', since));
        for (const [key, t] of teams) out.scores[countryCode(key)] = t;
      }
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
        if (battle) out.scores[h.id] = cached(`${tag}|hood:${h.id}`, () => teamsOf(hoodRows(canvas, h, since)));
      }
      return res.json(out);
    }
    if (east - west > CITY_VIEW_MAX || north - south > CITY_VIEW_MAX) return res.json({ ...out, zoomIn: true });
    if (east - west <= CITY_SAMPLE_MAX && north - south <= CITY_SAMPLE_MAX) places.sampleView(west, south, east, north);
    out.pending = places.pending > 0;
    const teams = battle ? cached(`${tag}|cities`, () => store.teamsByArea(canvas, 'city', since)) : null;
    for (const c of store.shapesIn(west, south, east, north)) {
      const id = String(c.id);
      out.areas.push({
        id, name: c.name, kind: 'city', bbox: [c.west!, c.south!, c.east!, c.north!],
        ...(!have.has(id) && { geometry: JSON.parse(c.geometry!) }),
      });
      const t = teams?.get(id);
      if (t) out.scores[id] = t;
    }
    res.json(out);
  });

  /** Painted pixels of one chunk (CHUNK_SIZE² cells). Unlisted pixels are white. */
  app.get('/api/chunks/:canvas/:cx/:cy', (req, res) => {
    const { canvas } = req.params;
    const cx = Number(req.params.cx);
    const cy = Number(req.params.cy);
    if (!isCanvasId(canvas) || !Number.isInteger(cx) || !Number.isInteger(cy) || cx < 0 || cy < 0 || cx >= maxChunk || cy >= maxChunk) {
      return res.status(400).json({ error: 'Bad chunk' });
    }
    const x0 = cx * CHUNK_SIZE;
    const y0 = cy * CHUNK_SIZE;
    // Names of players who hide them are left out (except your own, when you are signed in).
    const viewer = playerOf(req)?.id ?? 0;
    res.json({ cx, cy, pixels: store.regionSeenBy(canvas, x0, y0, x0 + CHUNK_SIZE - 1, y0 + CHUNK_SIZE - 1, viewer) });
  });

  /** Edit history of a rectangle for time-lapse replay (most recent EDIT_REPLAY_LIMIT edits). */
  app.get('/api/edits', (req, res) => {
    const canvas = req.query.canvas;
    const [x0, y0, x1, y1] = ['x0', 'y0', 'x1', 'y1'].map((k) => Number(req.query[k]));
    if (!isCanvasId(canvas) || ![x0, y0, x1, y1].every(isCellInt) || x1 < x0 || y1 < y0) {
      return res.status(400).json({ error: 'Bad area' });
    }
    if (x1 - x0 > MAX_REPLAY_CELLS || y1 - y0 > MAX_REPLAY_CELLS) {
      return res.status(400).json({ error: 'Zoom in further to replay this area.' });
    }
    const edits = store.edits(canvas, x0, y0, x1, y1, EDIT_REPLAY_LIMIT);
    res.json({ edits, truncated: edits.length >= EDIT_REPLAY_LIMIT });
  });

  /**
   * Heat map data: painted pixels counted per block of cells at `level` (blocks are 2^(L-level)
   * cells wide) inside a rectangle of cells, each placed at the average position of its pixels.
   * Cached until the canvas changes.
   */
  const heatCache = new Map<string, { version: number; body: string }>();
  app.get('/api/heat', (req, res) => {
    const canvas = req.query.canvas;
    const level = Number(req.query.level);
    const [x0, y0, x1, y1] = ['x0', 'y0', 'x1', 'y1'].map((k) => Number(req.query[k]));
    if (!isCanvasId(canvas) || !Number.isInteger(level) || level < 2 || level > L - 2) {
      return res.status(400).json({ error: 'Bad heat request' });
    }
    if (![x0, y0, x1, y1].every(isCellInt) || x1 < x0 || y1 < y0) return res.status(400).json({ error: 'Bad area' });
    const key = `${canvas}:${level}:${x0}:${y0}:${x1}:${y1}`;
    const version = tiles[canvas].version;
    let hit = heatCache.get(key);
    if (!hit || hit.version !== version) {
      const cells = store.density(canvas, L - level, x0, y0, x1, y1, HEAT_LIMIT);
      hit = { version, body: JSON.stringify({ level, cells }) };
      heatCache.delete(key);
      heatCache.set(key, hit);
      if (heatCache.size > 500) heatCache.delete(heatCache.keys().next().value!);
    }
    res.type('json').send(hit.body);
  });

  app.get('/tiles/:canvas/:z/:x/:y.png', (req, res) => {
    const { canvas } = req.params;
    if (!isCanvasId(canvas)) return res.status(404).end();
    const png = tiles[canvas].render(Number(req.params.z), Number(req.params.x), Number(req.params.y));
    if (!png) return res.status(404).end();
    res.set('Content-Type', 'image/png');
    res.set('Cache-Control', 'public, max-age=5');
    res.send(png);
  });

  // The built game. Checked per request, so a build made while the server runs is picked up.
  if (opts.staticDir) {
    const dir = resolve(opts.staticDir);
    app.use('/assets', express.static(resolve(dir, 'assets'), { immutable: true, maxAge: '30d' }));
    app.use(express.static(dir, { index: false, maxAge: 0 }));
    app.get(/^\/(?!api\/|tiles\/|socket\.io\/).*/, (_req, res) => {
      const index = resolve(dir, 'index.html');
      if (!existsSync(index)) return res.status(503).type('text').send('Colorland has not been built yet. Run: npm run build');
      res.set('Cache-Control', 'no-cache');
      res.sendFile(index);
    });
  }

  // ---------- Real-time ----------
  const locations = new Map<string, PlayerLocation>(); // socket.id → location

  // Pushes are coalesced (a network optimisation, not a gameplay limit: edits apply immediately).
  const lbTimers = new Map<CanvasId, NodeJS.Timeout>();
  const scheduleLeaderboard = (canvas: CanvasId) => {
    if (lbTimers.has(canvas)) return;
    lbTimers.set(canvas, setTimeout(() => {
      lbTimers.delete(canvas);
      io.emit('leaderboard', worldBoard(canvas));
    }, 500));
  };
  const overviewTimers = new Map<CanvasId, NodeJS.Timeout>();
  const scheduleOverview = (canvas: CanvasId) => {
    if (overviewTimers.has(canvas)) return;
    overviewTimers.set(canvas, setTimeout(() => {
      overviewTimers.delete(canvas);
      io.emit('overview', { canvas, version: tiles[canvas].version });
    }, 3000));
  };

  io.use((socket, next) => {
    const token = socket.handshake.auth?.token;
    // No token: a visitor without an account, who may watch the map but not paint.
    if (token === undefined || token === null || token === '') {
      socket.data.player = null;
      return next();
    }
    const player = typeof token === 'string' ? store.playerByToken(token) : undefined;
    if (!player) return next(new Error('unauthorized'));
    socket.data.player = player;
    socket.data.tokenHash = hashToken(token);
    socket.data.perks = perksFor(socket.handshake.address, socket.handshake.headers);
    next();
  });

  io.on('connection', (socket: Socket) => {
    for (const c of CANVASES) socket.emit('leaderboard', worldBoard(c));

    socket.on('subscribe', (msg: { canvas?: unknown; keys?: unknown }) => {
      const canvas = msg?.canvas;
      const keys = msg?.keys;
      if (!isCanvasId(canvas) || !Array.isArray(keys)) return;
      const wanted = new Set(
        keys
          .slice(0, 400)
          .filter((k): k is string => typeof k === 'string' && /^\d+:\d+$/.test(k))
          .map((k) => `c:${canvas}:${k}`),
      );
      for (const room of socket.rooms) {
        if (room.startsWith('c:') && !wanted.has(room)) socket.leave(room);
      }
      socket.join([...wanted]);
    });

    const player = socket.data.player as Player | null;
    if (!player) {
      // Visitors get live pixels and boards (above); painting needs an account.
      const signUp = 'Sign up or log in to paint.';
      const refuse = (_msg: unknown, ack?: (r: { ok: false; error: string }) => void) => typeof ack === 'function' && ack({ ok: false, error: signUp });
      socket.on('paint', refuse);
      socket.on('paintMany', refuse);
      socket.on('location', (_loc: unknown, ack?: (s: LocationStatus) => void) => typeof ack === 'function' && ack({ ok: false, reason: signUp }));
      return;
    }
    socket.join(`p:${player.id}`);
    socket.emit('me', { ...ownStats(player.id), hasPassword: store.hasPassword(player.id) });

    socket.on('location', (loc: LocationPayload, ack?: (s: LocationStatus) => void) => {
      const reply = (s: LocationStatus) => typeof ack === 'function' && ack(s);
      const lat = Number(loc?.lat);
      const lng = Number(loc?.lng);
      const accuracy = Number(loc?.accuracy);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 85.05 || Math.abs(lng) > 180) {
        return reply({ ok: false, reason: 'Invalid location.' });
      }
      const simulated = loc?.simulated === true;
      const perks = socket.data.perks as ReturnType<typeof perksFor>;
      if (simulated && !perks.simulate) {
        locations.delete(socket.id);
        return reply({ ok: false, reason: 'Simulated locations are disabled.' });
      }
      if (!simulated) {
        if (!Number.isFinite(accuracy) || accuracy > perks.maxAccuracy) {
          locations.delete(socket.id);
          return reply({ ok: false, reason: `Location too imprecise (±${Math.round(accuracy)} m).` });
        }
        const prev = locations.get(socket.id);
        if (prev && !prev.simulated) {
          const dt = Math.max(1, (Date.now() - prev.at) / 1000);
          const dist = haversine(prev.lat, prev.lng, lat, lng);
          // Allow jitter within the reported accuracy but reject implausible teleports.
          if (dist / dt > opts.maxSpeedMps && dist > 250 + accuracy) {
            return reply({ ok: false, reason: 'Location jump rejected.' });
          }
        }
      }
      const cell = lngLatToCell(lng, lat, L);
      locations.set(socket.id, { lat, lng, cell, at: Date.now(), simulated });
      // Look up the city and country here before the player paints (once per ~1 km tile), and the
      // neighbourhoods around them before they open the map (once per ~30 km area).
      void places.ensure(cell.x, cell.y);
      hoods.warmAround(lng, lat);
      reply({ ok: true, x: cell.x, y: cell.y });
    });



    /** Why this player may not paint here right now (null: they may). `reach` comes with their level. */
    const reachError = (x: number, y: number, reach: number) => {
      const loc = locations.get(socket.id);
      if (!loc || Date.now() - loc.at > opts.locationTtlMs) return 'Waiting for your location.';
      if (!isWithinReach(loc.cell, { x, y }, reach)) return 'That pixel is out of reach.';
      return null;
    };
    /** After pixels changed: live updates, tiles, boards, and the counters of everyone involved. */
    const announce = (canvas: CanvasId, pixels: PixelDTO[], prevOwners: Iterable<number | null>, stats: PlayerStats) => {
      // A player who hides their name: everyone else gets their pixels without it, their own devices with it.
      const hidden = stats.hideName === true;
      const mine = `p:${player.id}`;
      for (const pixel of pixels) {
        tiles[canvas].invalidate(pixel.x, pixel.y);
        const { cx, cy } = chunkOf(pixel);
        const room = `c:${canvas}:${chunkKey(cx, cy)}`;
        if (!hidden || pixel.owner === null) io.to(room).emit('pixel', { canvas, pixel });
        else {
          io.to(room).except(mine).emit('pixel', { canvas, pixel: { ...pixel, owner: null } });
          io.to(mine).emit('pixel', { canvas, pixel });
        }
      }
      scheduleLeaderboard(canvas);
      scheduleOverview(canvas);
      // Keep the painter's other devices and the previous owners' counters current.
      socket.to(`p:${player.id}`).emit('me', stats);
      for (const id of new Set(prevOwners)) {
        if (id !== null && id !== player.id) io.to(`p:${id}`).emit('me', ownStats(id));
      }
    };

    socket.on('paint', (msg: { canvas?: unknown; x?: unknown; y?: unknown; color?: unknown }, ack?: (r: PaintResult) => void) => {
      const reply = (r: PaintResult) => typeof ack === 'function' && ack(r);
      const canvas = msg?.canvas ?? 'free';
      const x = Number(msg?.x);
      const y = Number(msg?.y);
      if (!isCanvasId(canvas)) return reply({ ok: false, error: 'Invalid canvas.' });
      if (!isCellInt(x) || !isCellInt(y)) return reply({ ok: false, error: 'Invalid pixel.' });
      // On the competition canvas you always paint in your team's colour.
      const color = canvas === 'battle' ? TEAM_COLORS[player.team] : parseColor(msg?.color);
      if (color === null) return reply({ ok: false, error: 'Invalid color.' });
      const level = levelFor(player.id);
      const notHere = reachError(x, y, reachOf(level));
      if (notHere) return reply({ ok: false, error: notHere });
      // Each pixel that changes uses a paint charge; they come back over time.
      const now = Date.now();
      const rule = ruleFor(level);
      const charges = chargesOf(player.id, canvas, rule, now);
      if (charges.count < 1) {
        const wait = formatWait(nextChargeIn(charges, rule, now) ?? 0);
        return reply({ ok: false, error: `Out of paint. One more in ${wait}.`, charges: chargeView(charges, rule, now) });
      }
      const { pixel, prevOwnerId, changed } = store.paint(canvas, x, y, color, player.id, places.cached(x, y));
      if (changed) {
        store.setCharges(player.id, canvas, { count: charges.count - 1, at: charges.at });
        recordPainting(player.id, player.team, canvas, [{ pixel, prevOwnerId }]);
      }
      const stats = ownStats(player.id);
      reply({ ok: true, changed, pixel, stats });
      if (changed) announce(canvas, [pixel], [prevOwnerId], stats);
    });

    // A whole draft at once (Free draw): each pixel is checked and charged like a single paint, in
    // the order given, and whatever cannot be painted yet is reported back.
    const maxBatch = squareSize(MAX_REACH) ** 2; // more than this cannot all be in reach
    socket.on('paintMany', (msg: { canvas?: unknown; pixels?: unknown }, ack?: (r: PaintManyResult) => void) => {
      const reply = (r: PaintManyResult) => typeof ack === 'function' && ack(r);
      const canvas = msg?.canvas ?? 'free';
      if (!isCanvasId(canvas)) return reply({ ok: false, error: 'Invalid canvas.' });
      const list = msg?.pixels;
      if (!Array.isArray(list) || list.length === 0) return reply({ ok: false, error: 'Nothing to paint.' });
      if (list.length > maxBatch) return reply({ ok: false, error: `At most ${maxBatch} pixels at once.` });
      // color null: erase (Free draw only). Later entries for the same pixel win.
      const wanted = new Map<string, { x: number; y: number; color: number | null }>();
      for (const item of list as { x?: unknown; y?: unknown; color?: unknown }[]) {
        const x = Number(item?.x);
        const y = Number(item?.y);
        if (!isCellInt(x) || !isCellInt(y)) return reply({ ok: false, error: 'Invalid pixel.' });
        const erase = item?.color === ERASE;
        if (erase && canvas !== 'free') return reply({ ok: false, error: 'The eraser is for Free draw.' });
        const color = erase ? null : canvas === 'battle' ? TEAM_COLORS[player.team] : parseColor(item?.color);
        if (color === null && !erase) return reply({ ok: false, error: 'Invalid color.' });
        const key = `${x}:${y}`;
        wanted.delete(key);
        wanted.set(key, { x, y, color });
      }
      const now = Date.now();
      // A level gained part-way through counts from the next paint.
      const level = levelFor(player.id);
      const rule = ruleFor(level);
      const charges = chargesOf(player.id, canvas, rule, now);
      let count = charges.count;
      const pixels: PixelDTO[] = [];
      const painted: PixelDTO[] = [];
      const prevOwners: (number | null)[] = [];
      const newPaint: { pixel: PixelDTO; prevOwnerId: number | null }[] = []; // not erased
      const failed: { x: number; y: number; error: string }[] = [];
      let outOfPaint = '';
      const reach = reachOf(level);
      for (const { x, y, color } of wanted.values()) {
        const notHere = reachError(x, y, reach);
        if (notHere) {
          failed.push({ x, y, error: notHere });
          continue;
        }
        if (count < 1) {
          outOfPaint ||= `Out of paint. One more in ${formatWait(nextChargeIn({ count, at: charges.at }, rule, now) ?? 0)}.`;
          failed.push({ x, y, error: outOfPaint });
          continue;
        }
        const { pixel, prevOwnerId, changed } =
          color === null ? store.erase(canvas, x, y, player.id) : store.paint(canvas, x, y, color, player.id, places.cached(x, y));
        pixels.push(pixel);
        if (!changed) continue;
        count--;
        painted.push(pixel);
        prevOwners.push(prevOwnerId);
        if (color !== null) newPaint.push({ pixel, prevOwnerId });
      }
      if (painted.length) store.setCharges(player.id, canvas, { count, at: charges.at });
      recordPainting(player.id, player.team, canvas, newPaint);
      const stats = ownStats(player.id);
      reply({ ok: true, pixels, changed: painted.length, failed, stats });
      if (painted.length) announce(canvas, painted, prevOwners, stats);
    });

    socket.on('disconnect', () => locations.delete(socket.id));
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
        for (const t of [...lbTimers.values(), ...overviewTimers.values(), ...backfillTimers, ...prepareTimers]) clearTimeout(t);
        io.close();
        http.close(() => {
          store.close();
          res();
        });
      }),
  };
}
