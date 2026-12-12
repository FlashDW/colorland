import express from 'express';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { Server, type Socket } from 'socket.io';
import { Store, type Player } from './db.js';
import { TileRenderer } from './tiles.js';
import {
  CHUNK_SIZE,
  chunkKey,
  chunkOf,
  haversine,
  isWithinReach,
  lngLatToCell,
  parseColor,
  type Cell,
} from '../shared/grid.js';
import type {
  LocationPayload,
  LocationStatus,
  PaintResult,
  ServerConfig,
} from '../shared/protocol.js';

export interface AppOptions {
  port: number;
  dbPath: string;
  gridLevel: number;
  maxAccuracyMeters: number;
  locationTtlMs: number;
  maxSpeedMps: number;
  devLocationAllowed: boolean;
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

export function createApp(opts: AppOptions) {
  const store = new Store(opts.dbPath);
  const tiles = new TileRenderer(store, opts.gridLevel);
  const app = express();
  app.use(express.json({ limit: '16kb' }));
  const http = createServer(app);
  const io = new Server(http, { cors: { origin: true } });

  const publicConfig: ServerConfig = {
    gridLevel: opts.gridLevel,
    chunkSize: CHUNK_SIZE,
    overviewMaxZoom: tiles.maxZoom,
    devLocationAllowed: opts.devLocationAllowed,
    maxAccuracyMeters: opts.maxAccuracyMeters,
  };
  const maxChunk = 2 ** opts.gridLevel / CHUNK_SIZE;

  // ---------- HTTP API ----------
  app.get('/api/config', (_req, res) => res.json(publicConfig));

  app.post('/api/players', (req, res) => {
    const username = String(req.body?.username ?? '').trim();
    if (!USERNAME_RE.test(username)) {
      return res.status(400).json({ error: 'Use 3–20 letters, numbers, dots, dashes or underscores.' });
    }
    if (store.stats(username)) return res.status(409).json({ error: 'That name is taken.' });
    try {
      const p = store.createPlayer(username);
      res.json({ username: p.username, token: p.token });
    } catch {
      res.status(409).json({ error: 'That name is taken.' });
    }
  });

  app.get('/api/me', (req, res) => {
    const player = store.playerByToken(String(req.headers.authorization ?? '').replace(/^Bearer /, ''));
    if (!player) return res.status(401).json({ error: 'Unknown player' });
    res.json(store.statsById(player.id));
  });

  app.get('/api/players/:username', (req, res) => {
    const s = store.stats(req.params.username);
    if (!s) return res.status(404).json({ error: 'No such player' });
    res.json(s);
  });

  app.get('/api/leaderboard', (_req, res) => res.json(store.leaderboard()));

  /** Painted pixels of one chunk (CHUNK_SIZE² cells). Unlisted pixels are white. */
  app.get('/api/chunks/:cx/:cy', (req, res) => {
    const cx = Number(req.params.cx);
    const cy = Number(req.params.cy);
    if (!Number.isInteger(cx) || !Number.isInteger(cy) || cx < 0 || cy < 0 || cx >= maxChunk || cy >= maxChunk) {
      return res.status(400).json({ error: 'Bad chunk' });
    }
    const x0 = cx * CHUNK_SIZE;
    const y0 = cy * CHUNK_SIZE;
    res.json({ cx, cy, pixels: store.region(x0, y0, x0 + CHUNK_SIZE - 1, y0 + CHUNK_SIZE - 1) });
  });

  app.get('/tiles/:z/:x/:y.png', (req, res) => {
    const png = tiles.render(Number(req.params.z), Number(req.params.x), Number(req.params.y));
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

  // Leaderboard pushes are coalesced to at most one per 500 ms (a network optimisation,
  // not a gameplay limit: every edit is applied immediately).
  let lbTimer: NodeJS.Timeout | null = null;
  const scheduleLeaderboard = () => {
    if (lbTimer) return;
    lbTimer = setTimeout(() => {
      lbTimer = null;
      io.emit('leaderboard', store.leaderboard());
    }, 500);
  };
  let overviewTimer: NodeJS.Timeout | null = null;
  const scheduleOverview = () => {
    if (overviewTimer) return;
    overviewTimer = setTimeout(() => {
      overviewTimer = null;
      io.emit('overview', { version: tiles.version });
    }, 3000);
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
    socket.emit('me', store.statsById(player.id));
    socket.emit('leaderboard', store.leaderboard());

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
          const speed = haversine(prev.lat, prev.lng, lat, lng) / dt;
          // Allow jitter within the reported accuracy but reject implausible teleports.
          if (speed > opts.maxSpeedMps && haversine(prev.lat, prev.lng, lat, lng) > 250 + accuracy) {
            return reply({ ok: false, reason: 'Location jump rejected.' });
          }
        }
      }
      const cell = lngLatToCell(lng, lat, opts.gridLevel);
      locations.set(socket.id, { lat, lng, cell, at: Date.now(), simulated });
      reply({ ok: true, x: cell.x, y: cell.y });
    });

    socket.on('subscribe', (keys: unknown) => {
      if (!Array.isArray(keys)) return;
      const wanted = new Set(
        keys.slice(0, 400).filter((k): k is string => typeof k === 'string' && /^\d+:\d+$/.test(k)).map((k) => `c:${k}`),
      );
      for (const room of socket.rooms) {
        if (room.startsWith('c:') && !wanted.has(room)) socket.leave(room);
      }
      socket.join([...wanted]);
    });

    socket.on('paint', (msg: { x: unknown; y: unknown; color: unknown }, ack?: (r: PaintResult) => void) => {
      const reply = (r: PaintResult) => typeof ack === 'function' && ack(r);
      const x = Number(msg?.x);
      const y = Number(msg?.y);
      const color = parseColor(msg?.color);
      const n = 2 ** opts.gridLevel;
      if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= n || y >= n) {
        return reply({ ok: false, error: 'Invalid pixel.' });
      }
      if (color === null) return reply({ ok: false, error: 'Invalid color.' });
      const loc = locations.get(socket.id);
      if (!loc || Date.now() - loc.at > opts.locationTtlMs) {
        return reply({ ok: false, error: 'Waiting for your location.' });
      }
      if (!isWithinReach(loc.cell, { x, y })) {
        return reply({ ok: false, error: 'That pixel is out of reach.' });
      }
      const { pixel, prevOwnerId, changed } = store.paint(x, y, color, player.id);
      if (!changed) return reply({ ok: true, changed, pixel, stats: store.statsById(player.id) });
      tiles.invalidate();
      const { cx, cy } = chunkOf(pixel);
      io.to(`c:${chunkKey(cx, cy)}`).emit('pixel', pixel);
      const stats = store.statsById(player.id);
      reply({ ok: true, changed, pixel, stats });
      scheduleLeaderboard();
      scheduleOverview();
      // Keep the painter's other tabs and the previous owner's profile counters current.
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
        if (lbTimer) clearTimeout(lbTimer);
        if (overviewTimer) clearTimeout(overviewTimer);
        io.close();
        http.close(() => {
          store.close();
          res();
        });
      }),
  };
}
