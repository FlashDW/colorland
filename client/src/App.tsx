import { useCallback, useEffect, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import { cellSizeMeters, gridToLngLat, lngLatToCell, type Cell } from '../../shared/grid';
import type { Leaderboards, LocationStatus, PaintResult, PixelDTO, PlayerStats, ServerConfig } from '../../shared/protocol';
import { api, clearToken, getToken, setToken } from './api';
import { CanvasMap, PAINT_MIN_ZOOM } from './canvasMap';
import { DevPanel } from './DevPanel';
import { IconBoard, IconLocate, Logo } from './icons';
import { Onboarding } from './Onboarding';
import { Palette } from './Palette';
import { LeaderboardPanel, ProfilePanel } from './Panels';
import { useLocation } from './useLocation';

type Panel = null | { kind: 'leaderboard' } | { kind: 'profile'; username: string };
type Toast = { id: number; text: string; tone: 'ok' | 'info' | 'error' };

const DEV_TOOLS = import.meta.env.DEV;
const SIM_KEY = 'colorland.sim';
const COLOR_KEY = 'colorland.color';
const CUSTOM_KEY = 'colorland.custom';

export function App() {
  const [config, setConfig] = useState<ServerConfig | null>(null);
  const [configError, setConfigError] = useState(false);
  const [token, setTok] = useState<string | null>(getToken());
  const [me, setMe] = useState<PlayerStats | null>(null);
  const [board, setBoard] = useState<Leaderboards | null>(null);
  const [connected, setConnected] = useState(false);
  const [color, setColor] = useState(() => localStorage.getItem(COLOR_KEY) ?? '#e53935');
  const [custom, setCustom] = useState<string | null>(() => localStorage.getItem(CUSTOM_KEY));
  const [panel, setPanel] = useState<Panel>(null);
  const [toast, setToast] = useState<Toast | null>(null);
  const [zoom, setZoom] = useState(2);
  const [reach, setReach] = useState<Cell | null>(null);
  const [reachError, setReachError] = useState('');
  const [sim, setSim] = useState<{ lat: number; lng: number } | null>(() => {
    if (!DEV_TOOLS) return null;
    const raw = sessionStorage.getItem(SIM_KEY);
    return raw ? JSON.parse(raw) : null;
  });

  const devEnabled = DEV_TOOLS && !!config?.devLocationAllowed;
  const geo = useLocation(!!token, devEnabled ? sim : null);

  const mapEl = useRef<HTMLDivElement>(null);
  const cm = useRef<CanvasMap | null>(null);
  const socket = useRef<Socket | null>(null);
  const subs = useRef<string[]>([]);
  const flewHome = useRef(false);

  // Latest values for map callbacks.
  const live = useRef({ reach, color, me, geo, reachError });
  live.current = { reach, color, me, geo, reachError };

  const say = useCallback((text: string, tone: Toast['tone'] = 'info') => setToast({ id: Date.now(), text, tone }), []);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), toast.tone === 'error' ? 3200 : 2200);
    return () => clearTimeout(t);
  }, [toast]);

  // ---- bootstrap ----
  useEffect(() => {
    api.config().then(setConfig, () => setConfigError(true));
  }, []);

  useEffect(() => {
    if (!token) return;
    api.me(token).then(setMe, (e: Error) => {
      if (/Unknown player/.test(e.message)) {
        clearToken();
        setTok(null);
      }
    });
  }, [token]);

  useEffect(() => {
    localStorage.setItem(COLOR_KEY, color);
    cm.current?.setColor(color);
  }, [color]);

  // ---- map ----
  useEffect(() => {
    if (!config || !mapEl.current) return;
    const m = new CanvasMap(mapEl.current, config, {
      onZoom: setZoom,
      onVisibleChunks: (keys) => {
        subs.current = keys;
        socket.current?.emit('subscribe', keys);
      },
      onCellClick: (cell, z) => handleCellClick(cell, z),
    });
    cm.current = m;
    if (DEV_TOOLS) (window as unknown as { __colorland: CanvasMap }).__colorland = m; // for e2e tests
    m.setColor(live.current.color);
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
    s.on('connect', () => {
      setConnected(true);
      if (subs.current.length) s.emit('subscribe', subs.current);
    });
    s.on('disconnect', () => setConnected(false));
    s.on('connect_error', (e) => {
      if (e.message === 'unauthorized') {
        clearToken();
        setTok(null);
      }
    });
    s.on('pixel', (p: PixelDTO) => cm.current?.applyPixel(p));
    s.on('me', setMe);
    s.on('leaderboard', setBoard);
    s.on('overview', ({ version }: { version: number }) => cm.current?.refreshOverview(version));
    return () => {
      s.close();
      socket.current = null;
      setConnected(false);
    };
  }, [token, config]);

  // Report our position to the server, which decides which 9 pixels we may paint.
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
      setTimeout(() => cm.current?.flyToCell(reach, 18.5), 300);
    }
  }, [reach]);

  // ---- painting ----
  function handleCellClick(cell: Cell, z: number) {
    const { reach, color, me, geo, reachError } = live.current;
    const m = cm.current;
    if (!m) return;
    if (!reach) {
      if (!getToken()) return;
      if (geo.status === 'denied') say('Allow location access to paint the pixels around you.', 'error');
      else if (reachError) say(reachError, 'error');
      else say('Still finding your location…');
      return;
    }
    const inReach = Math.abs(cell.x - reach.x) <= 1 && Math.abs(cell.y - reach.y) <= 1;
    if (z < PAINT_MIN_ZOOM) {
      if (inReach || z < 12) {
        m.flyToCell(reach, 18.5);
        say('Zoomed to your pixels');
      }
      return;
    }
    if (!inReach) {
      const p = m.getPixel(cell.x, cell.y);
      say(
        p?.owner
          ? `Painted by ${p.owner}. Out of reach — you can paint the 9 squares around you.`
          : 'Out of reach — you can paint the 9 squares around you.',
      );
      return;
    }
    const s = socket.current;
    if (!s?.connected) return say('Reconnecting…', 'error');
    const value = parseInt(color.slice(1), 16);
    const prev = m.getPixel(cell.x, cell.y);
    // Optimistic: show it now (t = 0 so any real server update supersedes it).
    m.applyPixel({ x: cell.x, y: cell.y, color: value, owner: me?.username ?? null, t: 0 }, true);
    m.flash(cell);
    s.emit('paint', { x: cell.x, y: cell.y, color }, (r: PaintResult) => {
      if (r.ok) {
        m.applyPixel(r.pixel);
        setMe(r.stats);
      } else {
        m.restorePixel(cell.x, cell.y, prev);
        say(r.error, 'error');
      }
    });
  }

  const goHome = () => {
    if (reach) cm.current?.flyToCell(reach, 18.5);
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
  if (token && config) {
    if (geo.status === 'denied') status = { text: 'Location is off — allow it to paint' };
    else if (geo.status === 'unavailable') status = { text: 'Location unavailable on this device' };
    else if (!connected) status = { text: 'Connecting…' };
    else if (geo.status !== 'ok') status = { text: 'Finding your location…' };
    else if (reachError) status = { text: devEnabled ? `${reachError} Try “Simulate location”.` : reachError };
    else if (reach && zoom < PAINT_MIN_ZOOM) status = { text: 'Zoom in to paint', action: goHome };
    else if (reach && !geo.simulated && geo.accuracy > 60)
      status = { text: `Approximate location (±${Math.round(geo.accuracy)} m) — phones with GPS are more precise` };
  }

  const pixelMeters = config && geo.status === 'ok' ? Math.round(cellSizeMeters(geo.lat, config.gridLevel)) : null;

  if (configError) {
    return (
      <div className="fatal">
        <Logo size={28} />
        <p>Can't reach the Colorland server.</p>
        <button className="primary" onClick={() => location.reload()}>Retry</button>
      </div>
    );
  }

  return (
    <div className="app">
      <div ref={mapEl} className="map" />

      <header className="topbar">
        <div className="brand">
          <Logo />
          <span>Colorland</span>
        </div>
        <div className="top-actions">
          <button className="pill-btn" onClick={() => setPanel(panel?.kind === 'leaderboard' ? null : { kind: 'leaderboard' })} aria-label="Leaderboard">
            <IconBoard />
            <span className="hide-sm">Leaderboard</span>
          </button>
          {me && (
            <button
              className="pill-btn me-chip"
              onClick={() => setPanel(panel?.kind === 'profile' && panel.username === me.username ? null : { kind: 'profile', username: me.username })}
              aria-label="Your profile"
            >
              <span className="me-avatar">{me.username[0].toUpperCase()}</span>
              <span className="me-name hide-sm">{me.username}</span>
              <span className="me-count" title="Pixels owned">{me.owned.toLocaleString()}</span>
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
        <div className="bottom-row">
          {pixelMeters !== null && reach && zoom >= PAINT_MIN_ZOOM && (
            <span className="scale-note">1 pixel ≈ {pixelMeters} m</span>
          )}
          <button className="icon-btn locate" onClick={goHome} aria-label="Go to your pixels" title="Go to your pixels">
            <IconLocate />
          </button>
        </div>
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
      </div>

      {devEnabled && token && (
        <DevPanel
          active={!!sim}
          onToggle={(on) => (on ? simHere() : updateSim(null))}
          onHere={simHere}
          onStep={simStep}
          cell={reach}
        />
      )}

      {panel?.kind === 'leaderboard' && (
        <LeaderboardPanel
          data={board}
          me={me}
          onClose={() => setPanel(null)}
          onOpenPlayer={(u) => setPanel({ kind: 'profile', username: u })}
        />
      )}
      {panel?.kind === 'profile' && (
        <ProfilePanel username={panel.username} me={me} players={board?.players} onClose={() => setPanel(null)} />
      )}

      {!token && config && (
        <Onboarding
          onDone={(_u, t) => {
            setToken(t);
            setTok(t);
          }}
        />
      )}
    </div>
  );
}

