import express, { type Request } from 'express';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { Server, type Socket } from 'socket.io';
import { Store, type Player } from './db.js';
import { TileRenderer } from './tiles.js';
import { validPassword, verifyPassword, PASSWORD_MIN } from './auth.js';
import { Neighbourhoods, pointInRings, type HoodProvider } from './neighbourhoods.js';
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
  CANVASES,
  TEAM_COLORS,
  isCanvasId,
  type AuthResult,
  type CanvasId,
  type Leaderboard,
  type LocationPayload,
  type LocationStatus,
  type PaintResult,
  type PixelDTO,
  type ServerConfig,
  type Team,
} from '../shared/protocol.js';

export interface AppOptions {
  port: number;
  dbPath: string;
  gridLevel: number;
  maxAccuracyMeters: number;
  locationTtlMs: number;
  maxSpeedMps: number;
  devLocationAllowed: boolean;
  reachRadius: number;
  nearbyRadius: number;
  /** Where neighbourhood boundaries come from; null disables lookups (radius fallback only). */
  hoodProvider: HoodProvider | null;
  staticDir?: string;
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
const EDIT_REPLAY_LIMIT = 50_000;
const MAX_REPLAY_CELLS = 4096;

export function createApp(opts: AppOptions) {
  const store = new Store(opts.dbPath);
  const hoods = new Neighbourhoods(store, opts.hoodProvider);
  const L = opts.gridLevel;
  const tiles = Object.fromEntries(CANVASES.map((c) => [c, new TileRenderer(store, L, c)])) as Record<CanvasId, TileRenderer>;
  const app = express();
  app.use(express.json({ limit: '16kb' }));
  const http = createServer(app);
  const io = new Server(http, { cors: { origin: true } });

  const publicConfig: ServerConfig = {
    gridLevel: L,
    chunkSize: CHUNK_SIZE,
    overviewMaxZoom: L - 8,
    devLocationAllowed: opts.devLocationAllowed,
    maxAccuracyMeters: opts.maxAccuracyMeters,
    reachRadius: opts.reachRadius,
    nearbyRadius: opts.nearbyRadius,
  };
  const n = 2 ** L;
  const maxChunk = n / CHUNK_SIZE;
  const isCellInt = (v: number) => Number.isInteger(v) && v >= 0 && v < n;

  const tokenOf = (req: Request) => String(req.headers.authorization ?? '').replace(/^Bearer /, '');
  const playerOf = (req: Request) => store.playerByToken(tokenOf(req));
  const authResult = (p: Player, token: string): AuthResult => ({ token, username: p.username, team: p.team });

  // ---------- HTTP API ----------
  app.get('/api/config', (_req, res) => res.json(publicConfig));

  app.post('/api/register', (req, res) => {
    const username = String(req.body?.username ?? '').trim();
    const password = req.body?.password;
    if (!USERNAME_RE.test(username)) {
      return res.status(400).json({ error: 'Use 3–20 letters, numbers, dots, dashes or underscores.' });
    }
    if (!validPassword(password)) return res.status(400).json({ error: `Use a password of at least ${PASSWORD_MIN} characters.` });
    if (store.playerByName(username)) return res.status(409).json({ error: 'That name is taken.' });
    try {
      const p = store.createPlayer(username, password);
      res.json(authResult(p, p.token));
    } catch {
      res.status(409).json({ error: 'That name is taken.' });
    }
  });

  app.post('/api/login', (req, res) => {
    const row = store.authRow(String(req.body?.username ?? '').trim());
    const password = String(req.body?.password ?? '');
    if (!row || !verifyPassword(password, row.password_hash)) {
      return res.status(401).json({ error: 'Wrong username or password.' });
    }
    res.json(authResult(row, store.createSession(row.id)));
  });

  app.post('/api/logout', (req, res) => {
    store.deleteSession(tokenOf(req));
    res.json({ ok: true });
  });

  /** Set a password (accounts made before passwords existed) or change it (needs the current one). */
  app.post('/api/password', (req, res) => {
    const player = playerOf(req);
    if (!player) return res.status(401).json({ error: 'Unknown player' });
    const { password, current } = req.body ?? {};
    const existing = store.passwordHash(player.id);
    if (existing && !verifyPassword(String(current ?? ''), existing)) {
      return res.status(403).json({ error: 'Your current password is wrong.' });
    }
    if (!validPassword(password)) return res.status(400).json({ error: `Use a password of at least ${PASSWORD_MIN} characters.` });
    store.setPassword(player.id, password);
    res.json({ ok: true });
  });

  app.get('/api/me', (req, res) => {
    const player = playerOf(req);
    if (!player) return res.status(401).json({ error: 'Unknown player' });
    res.json({ ...store.statsById(player.id), hasPassword: store.hasPassword(player.id) });
  });

  app.get('/api/players/:username', (req, res) => {
    const s = store.stats(req.params.username);
    if (!s) return res.status(404).json({ error: 'No such player' });
    res.json(s);
  });

  const worldBoard = (canvas: CanvasId): Leaderboard => ({ canvas, scope: 'world', ...store.worldLeaderboard(canvas) });

  /** Leaderboard for the neighbourhood containing cell (x, y), or a fixed radius around it. */
  async function nearbyBoard(canvas: CanvasId, x: number, y: number): Promise<Leaderboard> {
    const [lng, lat] = gridToLngLat(x + 0.5, y + 0.5, L);
    const hood = await hoods.at(lng, lat);
    let pixels: PixelDTO[];
    let area: Leaderboard['area'];
    if (hood) {
      const nw = lngLatToCell(hood.west, hood.north, L);
      const se = lngLatToCell(hood.east, hood.south, L);
      pixels = store.region(canvas, nw.x, nw.y, se.x, se.y).filter((p) => {
        const [plng, plat] = gridToLngLat(p.x + 0.5, p.y + 0.5, L);
        return pointInRings(plng, plat, hood.rings);
      });
      area = { id: hood.id, name: hood.name, kind: hood.kind };
    } else {
      const r = opts.nearbyRadius;
      pixels = store.region(canvas, x - r, y - r, x + r, y + r);
      const km = Math.max(1, Math.round((cellSizeMeters(lat, L) * r) / 1000));
      area = { id: null, name: `Within ~${km} km of you`, kind: 'radius' };
    }
    const tally = new Map<string, { username: string; team: Team; value: number }>();
    const teams: Record<Team, number> = { red: 0, blue: 0 };
    for (const p of pixels) {
      const team = (p.team ?? 'red') as Team;
      const e = tally.get(p.owner!) ?? { username: p.owner!, team, value: 0 };
      e.value++;
      tally.set(p.owner!, e);
      teams[team]++;
    }
    const entries = [...tally.values()].sort((a, b) => b.value - a.value || a.username.localeCompare(b.username));
    const dLat = 0.05;
    const dLng = dLat / Math.max(0.2, Math.cos((lat * Math.PI) / 180));
    const near = hoods.near(lng - dLng, lat - dLat, lng + dLng, lat + dLat);
    if (hood && !near.some((h) => h.id === hood.id)) near.push(hood);
    const borders: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: near.map((h) => ({
        type: 'Feature',
        properties: { id: h.id, name: h.name, current: h.id === hood?.id },
        geometry: { type: 'MultiLineString', coordinates: h.rings },
      })),
    };
    return { canvas, scope: 'nearby', entries: entries.slice(0, 20), teams, players: tally.size, area, borders };
  }

  app.get('/api/leaderboard', async (req, res) => {
    const canvas = req.query.canvas ?? 'free';
    if (!isCanvasId(canvas)) return res.status(400).json({ error: 'Bad canvas' });
    if (req.query.scope !== 'nearby') return res.json(worldBoard(canvas));
    const x = Number(req.query.x);
    const y = Number(req.query.y);
    if (!isCellInt(x) || !isCellInt(y)) return res.status(400).json({ error: 'Bad location' });
    try {
      res.json(await nearbyBoard(canvas, x, y));
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: 'Could not load the local leaderboard.' });
    }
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
    res.json({ cx, cy, pixels: store.region(canvas, x0, y0, x0 + CHUNK_SIZE - 1, y0 + CHUNK_SIZE - 1) });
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

  app.get('/tiles/:canvas/:z/:x/:y.png', (req, res) => {
    const { canvas } = req.params;
    if (!isCanvasId(canvas)) return res.status(404).end();
    const png = tiles[canvas].render(Number(req.params.z), Number(req.params.x), Number(req.params.y));
    if (!png) return res.status(404).end();
    res.set('Content-Type', 'image/png');
    res.set('Cache-Control', 'public, max-age=5');
    res.send(png);
  });

  if (opts.staticDir && existsSync(opts.staticDir)) {
    const dir = resolve(opts.staticDir);
    app.use(express.static(dir, { index: false, maxAge: '1h' }));
    app.get(/^\/(?!api|tiles|socket\.io).*/, (_req, res) => res.sendFile(resolve(dir, 'index.html')));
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
    const player = typeof token === 'string' ? store.playerByToken(token) : undefined;
    if (!player) return next(new Error('unauthorized'));
    socket.data.player = player;
    next();
  });

  io.on('connection', (socket: Socket) => {
    const player = socket.data.player as Player;
    socket.join(`p:${player.id}`);
    socket.emit('me', { ...store.statsById(player.id), hasPassword: store.hasPassword(player.id) });
    for (const c of CANVASES) socket.emit('leaderboard', worldBoard(c));

    socket.on('location', (loc: LocationPayload, ack?: (s: LocationStatus) => void) => {
      const reply = (s: LocationStatus) => typeof ack === 'function' && ack(s);
      const lat = Number(loc?.lat);
      const lng = Number(loc?.lng);
      const accuracy = Number(loc?.accuracy);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 85.05 || Math.abs(lng) > 180) {
        return reply({ ok: false, reason: 'Invalid location.' });
      }
      const simulated = loc?.simulated === true;
      if (simulated && !opts.devLocationAllowed) {
        locations.delete(socket.id);
        return reply({ ok: false, reason: 'Simulated locations are disabled.' });
      }
      if (!simulated) {
        if (!Number.isFinite(accuracy) || accuracy > opts.maxAccuracyMeters) {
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
      reply({ ok: true, x: cell.x, y: cell.y });
    });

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
      const loc = locations.get(socket.id);
      if (!loc || Date.now() - loc.at > opts.locationTtlMs) {
        return reply({ ok: false, error: 'Waiting for your location.' });
      }
      if (!isWithinReach(loc.cell, { x, y }, opts.reachRadius)) {
        return reply({ ok: false, error: 'That pixel is out of reach.' });
      }
      const { pixel, prevOwnerId, changed } = store.paint(canvas, x, y, color, player.id);
      const stats = store.statsById(player.id);
      if (!changed) return reply({ ok: true, changed, pixel, stats });
      tiles[canvas].invalidate();
      const { cx, cy } = chunkOf(pixel);
      io.to(`c:${canvas}:${chunkKey(cx, cy)}`).emit('pixel', { canvas, pixel });
      reply({ ok: true, changed, pixel, stats });
      scheduleLeaderboard(canvas);
      scheduleOverview(canvas);
      // Keep the painter's other devices and the previous owner's counters current.
      socket.to(`p:${player.id}`).emit('me', stats);
      if (prevOwnerId !== null && prevOwnerId !== player.id) {
        io.to(`p:${prevOwnerId}`).emit('me', store.statsById(prevOwnerId));
      }
    });

    socket.on('disconnect', () => locations.delete(socket.id));
  });

  return {
    http,
    io,
    store,
    listen: () =>
      new Promise<number>((res) => {
        http.listen(opts.port, () => {
          const addr = http.address();
          res(typeof addr === 'object' && addr ? addr.port : opts.port);
        });
      }),
    close: () =>
      new Promise<void>((res) => {
        for (const t of [...lbTimers.values(), ...overviewTimers.values()]) clearTimeout(t);
        io.close();
        http.close(() => {
          store.close();
          res();
        });
      }),
  };
}
