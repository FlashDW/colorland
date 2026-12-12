import { useCallback, useEffect, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import { cellSizeMeters, colorToHex, gridToLngLat, lngLatToCell, type Cell } from '../../shared/grid';
import {
  BOARD_SCOPES,
  PERIODS,
  TEAM_COLORS,
  TEAM_NAMES,
  type BoardScope,
  type CanvasId,
  type EditTuple,
  type Leaderboard,
  type LocationStatus,
  type PaintResult,
  type Period,
  type PixelDTO,
  type PlayerStats,
  type ServerConfig,
} from '../../shared/protocol';
import { api, clearToken, getToken, setToken } from './api';
import { CanvasMap, LIVE_MIN_ZOOM, PAINT_MIN_ZOOM } from './canvasMap';
import { DevPanel } from './DevPanel';
import { IconBoard, IconClose, IconLocate, IconPause, IconPlay, IconReplay, Logo } from './icons';
import { Onboarding } from './Onboarding';
import { Palette } from './Palette';
import { CANVAS_NAMES, LeaderboardPanel, ProfilePanel, TeamScore, type BoardState } from './Panels';
import { useLocation } from './useLocation';

type Panel = null | { kind: 'leaderboard' } | { kind: 'profile'; username: string };
type Toast = { id: number; text: string; tone: 'ok' | 'info' | 'error' };
type Replay = { edits: EditTuple[]; truncated: boolean; pos: number; playing: boolean };

const SIM_KEY = 'colorland.sim';
const COLOR_KEY = 'colorland.color';
const CUSTOM_KEY = 'colorland.custom';
const CANVAS_KEY = 'colorland.canvas';
const SCOPE_KEY = 'colorland.scope';
const PERIOD_KEY = 'colorland.period';
/** The leaderboard area last picked ("nearby" was the name of the neighbourhood board). */
const savedScope = (): BoardScope => {
  const s = localStorage.getItem(SCOPE_KEY);
  return s === 'nearby' ? 'hood' : BOARD_SCOPES.includes(s as BoardScope) ? (s as BoardScope) : 'hood';
};
const savedPeriod = (): Period => {
  const p = localStorage.getItem(PERIOD_KEY);
  return PERIODS.includes(p as Period) ? (p as Period) : 'all';
};
/** Replays take 0.15 s per edit, between 3 and 8 seconds in total. */
const replayMs = (edits: number) => Math.max(3000, Math.min(8000, edits * 150));

export function App() {
  const [config, setConfig] = useState<ServerConfig | null>(null);
  const [configError, setConfigError] = useState(false);
  const [token, setTok] = useState<string | null>(getToken());
  const [me, setMe] = useState<PlayerStats | null>(null);
  const [world, setWorld] = useState<Record<CanvasId, Leaderboard | null>>({ free: null, battle: null });
  const [board, setBoard] = useState<Leaderboard | null>(null);
  const [boardState, setBoardState] = useState<BoardState>('loading');
  const [scope, setScope] = useState<BoardScope>(savedScope);
  const [period, setPeriod] = useState<Period>(savedPeriod);
  const [canvas, setCanvas] = useState<CanvasId>(() => (localStorage.getItem(CANVAS_KEY) === 'battle' ? 'battle' : 'free'));
  const [connected, setConnected] = useState(false);
  const [color, setColor] = useState(() => localStorage.getItem(COLOR_KEY) ?? '#e53935');
  const [custom, setCustom] = useState<string | null>(() => localStorage.getItem(CUSTOM_KEY));
  const [panel, setPanel] = useState<Panel>(null);
  const [toast, setToast] = useState<Toast | null>(null);
  const [zoom, setZoom] = useState(2);
  const [reach, setReach] = useState<Cell | null>(null);
  const [reachError, setReachError] = useState('');
  const [replay, setReplay] = useState<Replay | null>(null);
  const [sim, setSim] = useState<{ lat: number; lng: number } | null>(() => {
    try {
      return JSON.parse(sessionStorage.getItem(SIM_KEY) ?? 'null');
    } catch {
      return null;
    }
  });

  // Testing tools: the server offers them in development, or to the browser on the host computer.
  const devEnabled = !!config?.devLocationAllowed;
  const geo = useLocation(!!token, devEnabled ? sim : null);
  const paintColor = canvas === 'battle' && me ? colorToHex(TEAM_COLORS[me.team]) : color;

  const mapEl = useRef<HTMLDivElement>(null);
  const cm = useRef<CanvasMap | null>(null);
  const socket = useRef<Socket | null>(null);
  const subs = useRef<string[]>([]);
  const flewHome = useRef(false);

  // Latest values for map callbacks.
  const live = useRef({ reach, paintColor, me, geo, reachError, canvas, replay });
  live.current = { reach, paintColor, me, geo, reachError, canvas, replay };

  const say = useCallback((text: string, tone: Toast['tone'] = 'info') => setToast({ id: Date.now(), text, tone }), []);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), toast.tone === 'error' ? 3200 : 2400);
    return () => clearTimeout(t);
  }, [toast]);

  // ---- bootstrap ----
  useEffect(() => {
    // The server may still be starting (or restarting): keep trying instead of giving up.
    let stopped = false;
    let timer = 0;
    const load = () =>
      api.config().then(
        (c) => {
          if (stopped) return;
          setConfig(c);
          setConfigError(false);
        },
        () => {
          if (stopped) return;
          setConfigError(true);
          timer = window.setTimeout(load, 2000);
        },
      );
    load();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, []);

  const signOut = useCallback(() => {
    if (token) api.logout(token);
    clearToken();
    setTok(null);
    setMe(null);
    setPanel(null);
    setReach(null);
    flewHome.current = false;
  }, [token]);

  useEffect(() => {
    if (!token) return;
    api.me(token).then(setMe, (e: Error) => {
      if (/Unknown player/.test(e.message)) signOut();
    });
  }, [token]);

  useEffect(() => localStorage.setItem(COLOR_KEY, color), [color]);
  useEffect(() => cm.current?.setColor(paintColor), [paintColor]);
  useEffect(() => localStorage.setItem(SCOPE_KEY, scope), [scope]);
  useEffect(() => localStorage.setItem(PERIOD_KEY, period), [period]);
  useEffect(() => {
    localStorage.setItem(CANVAS_KEY, canvas);
    cm.current?.setCanvas(canvas);
  }, [canvas]);

  // ---- map ----
  useEffect(() => {
    if (!config || !mapEl.current) return;
    const m = new CanvasMap(
      mapEl.current,
      config,
      {
        onZoom: setZoom,
        onVisibleChunks: (keys) => {
          subs.current = keys;
          socket.current?.emit('subscribe', { canvas: live.current.canvas, keys });
        },
        onCellClick: (cell, z) => handleCellClick(cell, z),
        onPaintCell: (cell, dragging) => paintCell(cell, dragging),
      },
      live.current.canvas,
    );
    cm.current = m;
    (window as unknown as { __colorland: CanvasMap }).__colorland = m; // for browser tests
    m.setColor(live.current.paintColor);
    m.init().then(() => {
      if (live.current.reach) m.setReach(live.current.reach);
    });
    return () => {
      m.destroy();
      cm.current = null;
    };
  }, [config]);

  // ---- realtime ----
  useEffect(() => {
    if (!token || !config) return;
    const s = io({ auth: { token }, transports: ['websocket', 'polling'] });
    socket.current = s;
    let connectedBefore = false;
    s.on('connect', () => {
      setConnected(true);
      if (connectedBefore) cm.current?.reload(); // we may have missed edits while offline
      else if (subs.current.length) s.emit('subscribe', { canvas: live.current.canvas, keys: subs.current });
      connectedBefore = true;
    });
    s.on('disconnect', (reason) => {
      setConnected(false);
      // The server only hangs up on purpose when this device was signed out elsewhere
      // (e.g. a password change). Reconnecting re-checks the session; if it is gone,
      // 'connect_error: unauthorized' below signs this device out.
      if (reason === 'io server disconnect') s.connect();
    });
    s.on('connect_error', (e) => {
      if (e.message === 'unauthorized') signOut();
    });
    s.on('pixel', ({ canvas, pixel }: { canvas: CanvasId; pixel: PixelDTO }) => {
      if (canvas === live.current.canvas) cm.current?.applyPixel(pixel);
    });
    s.on('me', (m: PlayerStats) => setMe((prev) => ({ ...m, hasPassword: m.hasPassword ?? prev?.hasPassword })));
    s.on('leaderboard', (l: Leaderboard) => setWorld((w) => ({ ...w, [l.canvas]: l })));
    s.on('overview', ({ canvas }: { canvas: CanvasId }) => cm.current?.refreshOverview(canvas));
    return () => {
      s.close();
      socket.current = null;
      setConnected(false);
    };
  }, [token, config]);

  // Resubscribe to the right rooms when switching canvas.
  useEffect(() => {
    if (subs.current.length) socket.current?.emit('subscribe', { canvas, keys: subs.current });
  }, [canvas]);

  // Report our position to the server, which decides which pixels we may paint.
  const geoKey = geo.status === 'ok' ? `${geo.lat},${geo.lng},${geo.accuracy},${geo.simulated}` : geo.status;
  useEffect(() => {
    if (!connected || geo.status !== 'ok') {
      if (geo.status !== 'ok') setReach(null);
      return;
    }
    const send = () =>
      socket.current?.emit(
        'location',
        { lat: geo.lat, lng: geo.lng, accuracy: geo.accuracy, simulated: geo.simulated || undefined },
        (r: LocationStatus) => {
          if (r.ok) {
            setReach((prev) => (prev && prev.x === r.x && prev.y === r.y ? prev : { x: r.x, y: r.y }));
            setReachError('');
          } else {
            setReach(null);
            setReachError(r.reason);
          }
        },
      );
    send();
    const t = setInterval(send, 45_000); // keep the server-side location fresh
    return () => clearInterval(t);
  }, [connected, geoKey]);

  useEffect(() => {
    cm.current?.setReach(reach);
    if (reach && !flewHome.current && cm.current) {
      flewHome.current = true;
      setTimeout(() => cm.current && cm.current.flyToCell(reach, cm.current.homeZoom()), 300);
    }
  }, [reach]);

  // ---- leaderboards (+ neighbourhood borders while the local one is open) ----
  const boardOpen = panel?.kind === 'leaderboard';
  // The world, all time, comes live over the socket; every other board is fetched and refreshed.
  const liveWorld = scope === 'world' && period === 'all';
  // Boards for an area are reloaded when you move to another ~1 km tile.
  const areaKey = scope === 'world' ? 'world' : reach ? `${reach.x >> 6}:${reach.y >> 6}` : 'none';
  useEffect(() => {
    if (!boardOpen || liveWorld || !cm.current) {
      cm.current?.setBorders(null);
      return;
    }
    if (scope !== 'hood') cm.current.setBorders(null);
    const ctrl = new AbortController();
    const load = () => {
      const at = scope === 'world' ? null : (live.current.reach ?? cm.current?.centerCell() ?? null);
      if (scope !== 'world' && !at) return;
      api.leaderboard(canvas, scope, period, at, token, ctrl.signal).then(
        (l) => {
          setBoard(l);
          setBoardState('ready');
          if (scope === 'hood') cm.current?.setBorders(l.borders ?? null);
        },
        // A failed refresh keeps the board that is already showing.
        (e: Error) => e.name !== 'AbortError' && setBoardState((st) => (st === 'ready' ? st : 'error')),
      );
    };
    setBoardState('loading');
    load();
    const t = setInterval(load, 10_000);
    return () => {
      ctrl.abort();
      clearInterval(t);
      cm.current?.setBorders(null);
    };
  }, [boardOpen, liveWorld, scope, period, canvas, areaKey, token]);
  const liveBoard = world[canvas];
  const shownBoard: Leaderboard | null = liveWorld
    ? liveBoard && {
        ...liveBoard,
        you: me ? { rank: me[canvas].owned ? me[canvas].rank : null, value: me[canvas].owned } : undefined,
      }
    : board && board.canvas === canvas && board.scope === scope && board.period === period
      ? board
      : null;
  const shownState: BoardState = liveWorld ? (liveBoard ? 'ready' : 'loading') : boardState;

  // ---- time-lapse ----
  const startReplay = async () => {
    const m = cm.current;
    if (!m) return;
    if (zoom < LIVE_MIN_ZOOM - 1.5) return say('Zoom in closer to replay an area.');
    try {
      const { edits, truncated } = await api.edits(canvas, m.visibleCells());
      if (!edits.length) return say('Nothing has been painted here yet.');
      setPanel(null);
      m.startReplay(edits);
      setReplay({ edits, truncated, pos: 0, playing: true });
    } catch (e) {
      say((e as Error).message, 'error');
    }
  };
  const stopReplay = () => {
    cm.current?.endReplay();
    setReplay(null);
  };
  useEffect(() => {
    if (!replay?.playing) return;
    let raf = 0;
    let last = performance.now();
    const perMs = replay.edits.length / replayMs(replay.edits.length);
    const tick = (now: number) => {
      const dt = now - last;
      last = now;
      setReplay((r) => {
        if (!r || !r.playing) return r;
        const pos = Math.min(r.edits.length, r.pos + dt * perMs);
        return { ...r, pos, playing: pos < r.edits.length };
      });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [replay?.playing, replay?.edits]);
  const replayCount = replay ? Math.floor(replay.pos) : 0;
  useEffect(() => {
    if (replay) cm.current?.showReplay(replayCount);
  }, [replayCount, replay?.edits]);
  useEffect(() => {
    if (replay) stopReplay();
  }, [canvas]);

  // ---- painting ----
  function handleCellClick(cell: Cell, z: number) {
    const { reach, paintColor, me, geo, reachError, canvas, replay } = live.current;
    const m = cm.current;
    if (!m || replay || !config) return;
    if (!reach) {
      if (!getToken()) return;
      if (geo.status === 'denied') say('Allow location access to paint the pixels around you.', 'error');
      else if (reachError) say(reachError, 'error');
      else say('Still finding your location…');
      return;
    }
    const r = config.reachRadius;
    const inReach = Math.abs(cell.x - reach.x) <= r && Math.abs(cell.y - reach.y) <= r;
    if (z < PAINT_MIN_ZOOM) {
      if (inReach || z < 12) {
        m.flyToCell(reach, m.homeZoom());
        say('Zoomed to your pixels');
      }
      return;
    }
    if (!inReach) {
      const p = m.getPixel(cell.x, cell.y);
      const who = p?.owner ? (canvas === 'battle' && p.team ? `Team ${TEAM_NAMES[p.team]} · ${p.owner}` : `Painted by ${p.owner}`) : '';
      say(`${who ? who + '. ' : ''}Out of reach — you can paint the squares inside the outline.`);
      return;
    }
    paintCell(cell, false);
  }

  /** Paints one cell inside your reach (the map only calls this for cells you can paint). */
  function paintCell(cell: Cell, dragging: boolean) {
    const { paintColor, me, canvas, replay } = live.current;
    const m = cm.current;
    if (!m || replay) return;
    const s = socket.current;
    if (!s?.connected) return say('Reconnecting…', 'error');
    const value = parseInt(paintColor.slice(1), 16);
    const prev = m.getPixel(cell.x, cell.y);
    // Already this colour (and yours, or your team's): nothing would change, so send nothing.
    if (prev && prev.color === value && (canvas === 'battle' || prev.owner === me?.username)) {
      if (!dragging && canvas === 'battle' && me) say(`Already Team ${TEAM_NAMES[me.team]}`);
      return;
    }
    // Optimistic: show it now (t = 0 so any real server update supersedes it).
    m.applyPixel({ x: cell.x, y: cell.y, color: value, owner: me?.username ?? null, team: me?.team, t: 0 }, true);
    m.flash(cell);
    s.emit('paint', { canvas, x: cell.x, y: cell.y, color: paintColor }, (res: PaintResult) => {
      if (res.ok) {
        // Not forced: if someone else's newer edit already arrived, theirs stays.
        m.applyPixel(res.pixel);
        setMe((prev) => ({ ...res.stats, hasPassword: prev?.hasPassword }));
        if (!res.changed && !dragging && canvas === 'battle' && me) say(`Already Team ${TEAM_NAMES[me.team]}`);
      } else {
        m.restorePixel(cell.x, cell.y, prev);
        say(res.error, 'error');
      }
    });
  }

  const goHome = () => {
    if (reach && cm.current) cm.current.flyToCell(reach, cm.current.homeZoom());
    else if (geo.status === 'denied') say('Allow location access to find your pixels.', 'error');
    else say(reachError || 'Still finding your location…');
  };

  // ---- dev: simulated location ----
  const updateSim = (v: { lat: number; lng: number } | null) => {
    setSim(v);
    if (v) sessionStorage.setItem(SIM_KEY, JSON.stringify(v));
    else sessionStorage.removeItem(SIM_KEY);
  };
  const simStep = (dx: number, dy: number) => {
    if (!config || !sim) return;
    const c = lngLatToCell(sim.lng, sim.lat, config.gridLevel);
    const [lng, lat] = gridToLngLat(c.x + dx + 0.5, c.y + dy + 0.5, config.gridLevel);
    updateSim({ lat, lng });
    setTimeout(() => cm.current?.flyToCell({ x: c.x + dx, y: c.y + dy }, cm.current.map.getZoom()), 0);
  };
  const simHere = () => {
    const c = cm.current?.center();
    if (c) updateSim(c);
  };

  // ---- status line ----
  let status: { text: string; action?: () => void } | null = null;
  if (token && config && !replay) {
    if (geo.status === 'denied') status = { text: 'Location is off — allow it to paint' };
    else if (geo.status === 'unavailable') status = { text: 'Location unavailable on this device' };
    else if (!connected) status = { text: 'Connecting…' };
    else if (geo.status !== 'ok') status = { text: 'Finding your location…' };
    else if (reachError) status = { text: devEnabled ? `${reachError} Try “Simulate location”.` : reachError };
    else if (reach && zoom < PAINT_MIN_ZOOM) status = { text: 'Zoom in to paint', action: goHome };
  }
  // A rough fix (Wi-Fi on a laptop) is worth knowing about, but not worth a banner.
  const roughFix = geo.status === 'ok' && !geo.simulated && geo.accuracy > 60 ? Math.round(geo.accuracy) : null;

  const pixelMeters = config && geo.status === 'ok' ? Math.round(cellSizeMeters(geo.lat, config.gridLevel)) : null;
  const replayEdit = replay && replayCount > 0 ? replay.edits[replayCount - 1] : replay?.edits[0];

  if (configError) {
    return (
      <div className="fatal">
        <Logo size={28} />
        <p>Connecting to the Colorland server…</p>
        <p className="small muted">It may still be starting. Keep the Colorland window open on the computer running the game.</p>
      </div>
    );
  }

  return (
    <div className={`app canvas-${canvas}`}>
      <div ref={mapEl} className="map" />

      <header className="topbar">
        <div className="brand">
          <Logo />
          <span className="hide-sm">Colorland</span>
        </div>
        <div className="canvas-toggle" role="tablist" aria-label="Canvas">
          {(['free', 'battle'] as const).map((c) => (
            <button key={c} role="tab" aria-selected={canvas === c} className={canvas === c ? 'active' : ''} onClick={() => setCanvas(c)}>
              {c === 'battle' && me && <span className={`team-dot ${me.team}`} />}
              {c === 'free' ? 'Free draw' : (
                <>
                  <span className="hide-sm">Competition</span>
                  <span className="show-sm">Compete</span>
                </>
              )}
            </button>
          ))}
        </div>
        <div className="top-actions">
          <button className="pill-btn" onClick={() => setPanel(boardOpen ? null : { kind: 'leaderboard' })} aria-label="Leaderboard">
            <IconBoard />
            <span className="hide-md">Leaderboard</span>
          </button>
          {me && (
            <button
              className="pill-btn me-chip"
              onClick={() => setPanel(panel?.kind === 'profile' && panel.username === me.username ? null : { kind: 'profile', username: me.username })}
              aria-label="Your profile"
            >
              <span className={`me-avatar ${me.team}`}>{me.username[0].toUpperCase()}</span>
              {me.hasPassword === false && <span className="nudge-dot" title="Set a password to play on your other devices" />}
              <span className="me-name hide-md">{me.username}</span>
              <span className="me-count" title={`Pixels owned · ${CANVAS_NAMES[canvas]}`}>{me[canvas].owned.toLocaleString()}</span>
            </button>
          )}
        </div>
      </header>

      {status && (
        <button className={`status${status.action ? ' actionable' : ''}`} onClick={status.action} disabled={!status.action}>
          {status.text}
        </button>
      )}

      {toast && (
        <div key={toast.id} className={`toast ${toast.tone}`} role="status">
          {toast.text}
        </div>
      )}

      <div className="bottom">
        {!replay && (
          <div className="bottom-row">
            {pixelMeters !== null && reach && zoom >= PAINT_MIN_ZOOM && (
              <span className="scale-note" title={roughFix ? 'Your location is approximate. Phones with GPS are more precise.' : undefined}>
                1 pixel ≈ {pixelMeters} m{roughFix && <> · location ±{roughFix} m</>}
              </span>
            )}
            <button className="icon-btn" onClick={startReplay} aria-label="Time-lapse" title="Time-lapse of this area">
              <IconReplay />
            </button>
            <button className="icon-btn locate" onClick={goHome} aria-label="Go to your pixels" title="Go to your pixels">
              <IconLocate />
            </button>
          </div>
        )}
        {replay ? (
          <div className="replay-bar">
            <button
              className="icon-btn ghost"
              aria-label={replay.playing ? 'Pause' : 'Play'}
              onClick={() =>
                setReplay((r) => r && { ...r, playing: !r.playing, pos: !r.playing && r.pos >= r.edits.length ? 0 : r.pos })
              }
            >
              {replay.playing ? <IconPause /> : <IconPlay />}
            </button>
            <div className="replay-track">
              <input
                type="range"
                min={0}
                max={replay.edits.length}
                value={replayCount}
                aria-label="Time-lapse position"
                onChange={(e) => setReplay((r) => r && { ...r, pos: Number(e.target.value), playing: false })}
              />
              <div className="replay-meta">
                <span>{replayEdit ? new Date(replayEdit[3]).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : ''}</span>
                <span>
                  {replayCount.toLocaleString()} / {replay.edits.length.toLocaleString()} edits{replay.truncated ? ' (latest only)' : ''}
                </span>
              </div>
            </div>
            <button className="icon-btn ghost" aria-label="Close time-lapse" onClick={stopReplay}>
              <IconClose />
            </button>
          </div>
        ) : canvas === 'battle' && me ? (
          <div className="team-bar">
            <div className="team-bar-me">
              <span className={`palette-chip team ${me.team}`} />
              <span>
                You paint for <b>Team {TEAM_NAMES[me.team]}</b>
              </span>
            </div>
            {world.battle && <TeamScore teams={world.battle.teams} />}
          </div>
        ) : (
          <Palette
            color={color}
            custom={custom}
            onPick={setColor}
            onCustom={(c) => {
              setCustom(c);
              localStorage.setItem(CUSTOM_KEY, c);
              setColor(c);
            }}
          />
        )}
      </div>

      {devEnabled && token && !replay && (
        <DevPanel active={!!sim} onToggle={(on) => (on ? simHere() : updateSim(null))} onHere={simHere} onStep={simStep} cell={reach} />
      )}

      {boardOpen && (
        <LeaderboardPanel
          canvas={canvas}
          scope={scope}
          onScope={setScope}
          period={period}
          onPeriod={setPeriod}
          board={shownBoard}
          state={shownState}
          me={me}
          onClose={() => setPanel(null)}
          onOpenPlayer={(u) => setPanel({ kind: 'profile', username: u })}
        />
      )}
      {panel?.kind === 'profile' && (
        <ProfilePanel
          username={panel.username}
          me={me}
          token={token}
          players={world.free?.players}
          onClose={() => setPanel(null)}
          onSignOut={signOut}
          onPasswordSet={() => setMe((m) => m && { ...m, hasPassword: true })}
        />
      )}

      {!token && config && (
        <Onboarding
          onDone={(r) => {
            setToken(r.token);
            setTok(r.token);
          }}
        />
      )}
    </div>
  );
}
