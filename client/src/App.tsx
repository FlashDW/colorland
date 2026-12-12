import { useCallback, useEffect, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import { cellSizeMeters, colorToHex, gridToLngLat, lngLatToCell, type Cell } from '../../shared/grid';
import {
  BOARD_SCOPES,
  CANVASES,
  ERASE,
  ERASED,
  PERIODS,
  type AreaMap,
  type AreaScope,
  TEAM_COLORS,
  TEAM_NAMES,
  type BoardScope,
  type CanvasId,
  type Charges,
  type EditTuple,
  type Leaderboard,
  type LocationStatus,
  type PaintManyResult,
  type PaintResult,
  type Period,
  type PixelDTO,
  type PlayerStats,
  type ServerConfig,
} from '../../shared/protocol';
import { api, clearToken, getToken, setToken } from './api';
import { CanvasMap, LIVE_MIN_ZOOM, PAINT_MIN_ZOOM, type AreaProps, type Tool } from './canvasMap';
import countriesUrl from '../../shared/countries.json?url';
import { chargesNow, formatWait, nextChargeIn } from '../../shared/charges';
import { ChargeMeter, toLocalCharges, type LocalCharges } from './Charges';
import { DevPanel } from './DevPanel';
import { Draft, draftKey } from './draft';
import { ACHIEVEMENTS, earned, reachOf } from '../../shared/levels';
import { celebrationText } from './Levels';
import { DraftBar } from './DraftBar';
import { IconBoard, IconClose, IconLocate, IconPause, IconPlay, IconRefresh, IconReplay, Logo } from './icons';
import { Onboarding } from './Onboarding';
import { Palette, PALETTE } from './Palette';
import { CANVAS_NAMES, LeaderboardPanel, ProfilePanel, TeamScore, type BoardState } from './Panels';
import { useLocation, type GeoState } from './useLocation';

type Panel = null | { kind: 'leaderboard' } | { kind: 'profile'; username: string };
type Toast = { id: number; text: string; tone: 'ok' | 'info' | 'error' };
/** Achievements just earned, or a new level. */
type Celebration = { id: number; title: string; text: string };
type Replay = { edits: EditTuple[]; truncated: boolean; pos: number; playing: boolean };

const SIM_KEY = 'colorland.sim';
const COLOR_KEY = 'colorland.color';
const CUSTOM_KEY = 'colorland.custom';
const CANVAS_KEY = 'colorland.canvas';
const SCOPE_KEY = 'colorland.scope';
const PERIOD_KEY = 'colorland.period';
const DRAFT_HINT_KEY = 'colorland.draftHint';
/** Set (for this visit) once a visitor closes the sign-up pop-up to look around first. */
const BROWSING_KEY = 'colorland.browsing';
/** The leaderboard area last picked ("nearby" was the name of the neighbourhood board). */
const savedScope = (): BoardScope => {
  const s = localStorage.getItem(SCOPE_KEY);
  return s === 'nearby' ? 'hood' : BOARD_SCOPES.includes(s as BoardScope) ? (s as BoardScope) : 'hood';
};
const savedPeriod = (): Period => {
  const p = localStorage.getItem(PERIOD_KEY);
  return PERIODS.includes(p as Period) ? (p as Period) : 'all';
};
type BBox = [number, number, number, number];
type Outline = GeoJSON.Polygon | GeoJSON.MultiPolygon;
type AreaFeature = GeoJSON.Feature<Outline, AreaProps>;
type Country = GeoJSON.Feature<GeoJSON.MultiPolygon, { id: string; name: string; size: number }>;

const bboxOf = (polys: number[][][][]): BBox => {
  let w = 180, s = 90, e = -180, n = -90;
  for (const p of polys) for (const [x, y] of p[0]) (w = Math.min(w, x)), (e = Math.max(e, x)), (s = Math.min(s, y)), (n = Math.max(n, y));
  return [w, s, e, n];
};
const overlaps = (a: BBox, b: number[]) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
const inRing = (x: number, y: number, ring: number[][]) => {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};

/** Country borders (shipped with the game), loaded the first time the Country tab is opened. */
let countriesLoad: Promise<Country[]> | null = null;
const loadCountries = () =>
  (countriesLoad ??= fetch(countriesUrl)
    .then((r) => r.json() as Promise<GeoJSON.FeatureCollection<GeoJSON.MultiPolygon, { id: string; name: string }>>)
    .then((fc) =>
      fc.features.map((f) => {
        const [w, s, e, n] = bboxOf(f.geometry.coordinates);
        return { ...f, properties: { ...f.properties, size: (e - w) * (n - s) } };
      }),
    )
    .catch((e) => {
      countriesLoad = null;
      throw e;
    }));

/** The part of a country to show: the piece you are in, or else its biggest piece (not every island). */
function countryBox(countries: Country[], id: string, near: [number, number] | null): BBox | undefined {
  const parts = countries.filter((c) => c.properties.id === id).flatMap((c) => c.geometry.coordinates);
  if (!parts.length) return undefined;
  const here = near && parts.find((p) => inRing(near[0], near[1], p[0]));
  if (here) return bboxOf([here]);
  return parts.map((p) => bboxOf([p])).sort((a, b) => (b[2] - b[0]) * (b[3] - b[1]) - (a[2] - a[0]) * (a[3] - a[1]))[0];
}
const FIT_MAX_ZOOM: Record<AreaScope, number> = { hood: 16, city: 13, country: 9 };
const TEAM_FILL = { red: colorToHex(TEAM_COLORS.red), blue: colorToHex(TEAM_COLORS.blue) };

/** Replays take 0.15 s per edit, between 3 and 8 seconds in total. */
const replayMs = (edits: number) => Math.max(3000, Math.min(8000, edits * 150));

export function App() {
  const [config, setConfig] = useState<ServerConfig | null>(null);
  const [configError, setConfigError] = useState(false);
  const [token, setTok] = useState<string | null>(getToken());
  /** Visitors (no account on this device): which sign-up screen is open, if any. */
  const [join, setJoin] = useState<null | 'create' | 'login'>(() => (sessionStorage.getItem(BROWSING_KEY) ? null : 'create'));
  const closeJoin = useCallback(() => {
    setJoin(null);
    sessionStorage.setItem(BROWSING_KEY, '1');
  }, []);
  const [me, setMe] = useState<PlayerStats | null>(null);
  /** Your paint charges per canvas (kept on this device's clock; the server has the final say). */
  const [charges, setCharges] = useState<Partial<Record<CanvasId, LocalCharges>>>({});
  const [now, setNow] = useState(() => Date.now());
  const [world, setWorld] = useState<Record<CanvasId, Leaderboard | null>>({ free: null, battle: null });
  const [board, setBoard] = useState<{ key: string; board: Leaderboard } | null>(null);
  /** An area picked on the map (its board shows instead of the one for where you are). */
  const [picked, setPicked] = useState<{ scope: AreaScope; id: string } | null>(null);
  /** The areas you are in, from the boards for where you are. */
  const [myArea, setMyArea] = useState<Partial<Record<AreaScope, { id: string; bbox?: BBox }>>>({});
  const [areaData, setAreaData] = useState<(Omit<AreaMap, 'areas'> & { areas: Omit<AreaMap['areas'][number], 'geometry'>[] }) | null>(null);
  const [countries, setCountries] = useState<Country[] | null>(null);
  const [mapMoves, setMapMoves] = useState(0);
  const [boardState, setBoardState] = useState<BoardState>('loading');
  const [scope, setScope] = useState<BoardScope>(savedScope);
  const [period, setPeriod] = useState<Period>(savedPeriod);
  const [canvas, setCanvas] = useState<CanvasId>(() => (localStorage.getItem(CANVAS_KEY) === 'battle' ? 'battle' : 'free'));
  const [connected, setConnected] = useState(false);
  const [color, setColor] = useState(() => localStorage.getItem(COLOR_KEY) ?? '#e53935');
  const [custom, setCustom] = useState<string | null>(() => localStorage.getItem(CUSTOM_KEY));
  /** Free draw's tool: paint, erase, or pick a colour off the map. */
  const [tool, setTool] = useState<Tool>('paint');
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
  const [geo, refreshGeo] = useLocation(!!token, devEnabled ? sim : null);
  const paintColor = canvas === 'battle' && me ? colorToHex(TEAM_COLORS[me.team]) : color;
  /** How many cells either side of yours you can paint: it grows with your level. */
  const myReach = reachOf(me?.level ?? 1);

  const mapEl = useRef<HTMLDivElement>(null);
  const cm = useRef<CanvasMap | null>(null);
  const socket = useRef<Socket | null>(null);
  const subs = useRef<string[]>([]);
  const flewHome = useRef(false);

  // Latest values for map callbacks.
  const live = useRef({ reach, paintColor, me, geo, reachError, canvas, replay, tool, myReach });
  live.current = { reach, paintColor, me, geo, reachError, canvas, replay, tool, myReach };

  const say = useCallback((text: string, tone: Toast['tone'] = 'info') => setToast({ id: Date.now(), text, tone }), []);

  // ---- Free-draw draft ----
  // In Free draw, taps and drags go into a draft saved on this device; Paint puts it on the map.
  const draft = useRef<Draft>(null as unknown as Draft);
  draft.current ??= Draft.load();
  const [draftVersion, setDraftVersion] = useState(0);
  const bumpDraft = useCallback(() => setDraftVersion((v) => v + 1), []);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  sendingRef.current = sending;
  const lastStroke = useRef(-1);

  // ---- paint charges ----
  // Paints are counted here as they are sent, so a quick drag stops when the paint runs out;
  // each answer from the server (with paints still on their way taken off) puts it right.
  const chargesRef = useRef(charges);
  const inFlight = useRef<Record<CanvasId, number>>({ free: 0, battle: 0 });
  const takeCharges = useCallback((server: Partial<Record<CanvasId, Charges>> | undefined) => {
    if (!server) return;
    const t = Date.now();
    const next = { ...chargesRef.current };
    for (const c of CANVASES) {
      const s = server[c];
      if (!s) continue;
      const local = toLocalCharges(s, t);
      const pending = inFlight.current[c];
      next[c] = pending ? { ...local, count: Math.max(0, local.count - pending), at: local.count >= local.max ? t : local.at } : local;
    }
    chargesRef.current = next;
    setCharges(next);
    setNow(t);
  }, []);
  const outOfPaintSaid = useRef(0);
  /** Uses one charge for a paint about to be sent; false (and says so) when there is none left. */
  const spendCharge = (c: CanvasId): boolean => {
    const local = chargesRef.current[c];
    if (!local) return true; // not known yet: the server decides
    const t = Date.now();
    const cur = chargesNow(local, local, t);
    if (cur.count < 1) {
      if (t - outOfPaintSaid.current > 2500) {
        outOfPaintSaid.current = t;
        say(`Out of paint. One more in ${formatWait(nextChargeIn(cur, local, t) ?? 0)}.`, 'error');
      }
      return false;
    }
    chargesRef.current = { ...chargesRef.current, [c]: { ...local, count: cur.count - 1, at: cur.at } };
    setCharges(chargesRef.current);
    return true;
  };
  // Tick once a second while a charge is on its way back, for the countdown.
  const shownCharges = charges[canvas];
  const refilling = !!shownCharges && chargesNow(shownCharges, shownCharges, now).count < shownCharges.max;
  useEffect(() => {
    if (!refilling) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [refilling]);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), toast.tone === 'error' ? 3200 : 2400);
    return () => clearTimeout(t);
  }, [toast]);

  // ---- achievements and levels ----
  // Whenever your counts come back from the server, anything newly earned is celebrated.
  const [celebration, setCelebration] = useState<Celebration | null>(null);
  const seen = useRef<{ user: string; ids: Set<string>; level: number } | null>(null);
  useEffect(() => {
    if (!me?.progress) return;
    const ids = new Set(earned(me.progress).map((a) => a.id));
    const prev = seen.current;
    seen.current = { user: me.username, ids, level: me.level };
    if (!prev || prev.user !== me.username) return; // what you had when you arrived is not news
    const fresh = ACHIEVEMENTS.filter((a) => ids.has(a.id) && !prev.ids.has(a.id));
    const newLevel = me.level > prev.level ? me.level : null;
    if (fresh.length || newLevel) setCelebration({ id: Date.now(), ...celebrationText(fresh, newLevel) });
  }, [me]);
  useEffect(() => {
    if (!celebration) return;
    const t = setTimeout(() => setCelebration(null), 6000);
    return () => clearTimeout(t);
  }, [celebration]);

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
    chargesRef.current = {};
    setCharges({});
    draft.current.clear(); // it belongs to this player
    draft.current.save();
    bumpDraft();
    setPanel(null);
    setReach(null);
    flewHome.current = false;
    setJoin('create');
    sessionStorage.removeItem(BROWSING_KEY);
  }, [token]);

  useEffect(() => {
    if (!token) return;
    api.me(token).then(setMe, (e: Error) => {
      if (/Unknown player/.test(e.message)) signOut();
    });
  }, [token]);

  useEffect(() => localStorage.setItem(COLOR_KEY, color), [color]);
  useEffect(() => cm.current?.setColor(paintColor), [paintColor]);
  // The eraser and eyedropper are Free draw's (Competition always paints in your team colour).
  useEffect(() => cm.current?.setTool(canvas === 'free' ? tool : 'paint'), [tool, canvas, config]);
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
        onAreaClick: (id) => handleAreaClick(id),
        onPickCell: (cell) => pickCell(cell),
        onMoveEnd: () => setMapMoves((n) => n + 1),
        onPaintCell: (cell, dragging, stroke) => paintCell(cell, dragging, stroke),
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
  useEffect(() => cm.current?.setRadius(myReach), [myReach, config]);

  // ---- realtime ----
  useEffect(() => {
    if (!config) return;
    // Visitors connect without a token: they see live pixels and boards, but cannot paint.
    const s = io({ auth: token ? { token } : {}, transports: ['websocket', 'polling'] });
    socket.current = s;
    let connectedBefore = false;
    s.on('connect', () => {
      setConnected(true);
      inFlight.current = { free: 0, battle: 0 }; // paints lost with the old connection get no answer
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
      if (token && e.message === 'unauthorized') signOut();
    });
    s.on('pixel', ({ canvas, pixel }: { canvas: CanvasId; pixel: PixelDTO }) => {
      if (canvas === live.current.canvas) cm.current?.applyPixel(pixel);
    });
    s.on('me', (m: PlayerStats) => {
      setMe((prev) => ({ ...m, hasPassword: m.hasPassword ?? prev?.hasPassword }));
      takeCharges(m.charges);
    });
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
  const sendLocation = useCallback(
    (g: GeoState) =>
      new Promise<LocationStatus | null>((resolve) => {
        const s = socket.current;
        if (!s?.connected || g.status !== 'ok') return resolve(null);
        s.timeout(15_000).emit(
          'location',
          { lat: g.lat, lng: g.lng, accuracy: g.accuracy, simulated: g.simulated || undefined },
          (err: Error | null, r: LocationStatus) => {
            if (err) return resolve(null);
            if (r.ok) {
              setReach((prev) => (prev && prev.x === r.x && prev.y === r.y ? prev : { x: r.x, y: r.y }));
              setReachError('');
            } else {
              setReach(null);
              setReachError(r.reason);
            }
            resolve(r);
          },
        );
      }),
    [],
  );
  const geoKey = geo.status === 'ok' ? `${geo.lat},${geo.lng},${geo.accuracy},${geo.simulated}` : geo.status;
  useEffect(() => {
    if (!connected || geo.status !== 'ok') {
      if (geo.status !== 'ok') setReach(null);
      return;
    }
    const send = () => void sendLocation(geo);
    send();
    const t = setInterval(send, 45_000); // keep the server-side location fresh
    return () => clearInterval(t);
  }, [connected, geoKey]);

  /** The refresh button: a fresh fix from the device, sent to the server, and the map follows. */
  const [refreshing, setRefreshing] = useState(false);
  const refreshLocation = async () => {
    if (refreshing) return;
    setRefreshing(true);
    const before = live.current.reach;
    const g = await refreshGeo();
    if (g.status !== 'ok') {
      setRefreshing(false);
      if (g.status === 'denied') say('Allow location access to paint the pixels around you.', 'error');
      else if (g.status === 'locating') say("Couldn't get a fresh location yet. Try again in a moment (it is quicker outdoors).", 'error');
      else say('Location is unavailable on this device.', 'error');
      return;
    }
    const r = await sendLocation(g);
    setRefreshing(false);
    if (!r) return say('Reconnecting… try again in a moment.', 'error');
    if (!r.ok) return say(r.reason, 'error');
    const moved = !before || before.x !== r.x || before.y !== r.y;
    if (cm.current) cm.current.flyToCell({ x: r.x, y: r.y }, cm.current.homeZoom());
    say(moved ? 'Location updated: your square has moved here.' : 'Location updated: you are in the same spot.', 'ok');
  };

  useEffect(() => {
    cm.current?.setReach(reach);
    if (reach && !flewHome.current && cm.current) {
      flewHome.current = true;
      setTimeout(() => cm.current && cm.current.flyToCell(reach, cm.current.homeZoom()), 300);
    }
  }, [reach]);

  // The draft is drawn in Free draw only (and not during a time-lapse), and saved as it changes.
  const draftShown = canvas === 'free' && !replay && !!token;
  useEffect(() => {
    cm.current?.setDraft(draftShown ? draft.current.list() : []);
  }, [draftVersion, draftShown, config]);
  useEffect(() => {
    const t = setTimeout(() => draft.current.save(), 300);
    return () => clearTimeout(t);
  }, [draftVersion]);
  useEffect(() => {
    // Also when the page is closed or put away before that.
    const save = () => draft.current.save();
    window.addEventListener('pagehide', save);
    document.addEventListener('visibilitychange', save);
    return () => {
      window.removeEventListener('pagehide', save);
      document.removeEventListener('visibilitychange', save);
    };
  }, []);
  // Ctrl+Z (⌘Z) takes back the last change to the draft.
  useEffect(() => {
    // And single keys pick a tool: B brush, E eraser, I eyedropper; Esc stops picking.
    const onKey = (e: KeyboardEvent) => {
      if (live.current.canvas !== 'free' || live.current.replay) return;
      if ((e.target as HTMLElement | null)?.closest?.('input, textarea, select, [contenteditable]')) return;
      const k = e.key.toLowerCase();
      if (!e.ctrlKey && !e.metaKey && !e.altKey) {
        const next = ({ b: 'paint', e: 'erase', i: 'pick' } as Record<string, Tool | undefined>)[k];
        if (next) setTool(next);
        else if (k === 'escape' && live.current.tool === 'pick') setTool('paint');
        return;
      }
      if (e.shiftKey || e.altKey || k !== 'z' || sendingRef.current) return;
      e.preventDefault();
      if (draft.current.undo()) bumpDraft();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // ---- leaderboards, and the areas they rank drawn on the map ----
  const boardOpen = panel?.kind === 'leaderboard';
  // The world, all time, comes live over the socket; every other board is fetched and refreshed.
  const liveWorld = scope === 'world' && period === 'all';
  const areaScope: AreaScope | null = boardOpen && scope !== 'world' ? scope : null;
  const pickedId = picked && picked.scope === scope ? picked.id : null;
  const boardKey = `${canvas}|${scope}|${period}|${pickedId ?? ''}`;
  // Boards for where you are reload when you move to another ~1 km tile.
  const areaKey = scope === 'world' || pickedId ? 'fixed' : reach ? `${reach.x >> 6}:${reach.y >> 6}` : 'none';
  /** Set when a tab is chosen: once its board arrives, the map shows that whole area. */
  const fitNext = useRef<AreaScope | null>(null);
  const hereLngLat = (): [number, number] | null => {
    const at = live.current.reach ?? cm.current?.centerCell();
    return at && config ? (gridToLngLat(at.x + 0.5, at.y + 0.5, config.gridLevel) as [number, number]) : null;
  };
  const showArea = async (s: AreaScope, area: Leaderboard['area']) => {
    if (!area?.id) return;
    const bbox = s === 'country' ? countryBox(await loadCountries(), area.id, hereLngLat()) : area.bbox;
    if (bbox) cm.current?.fitArea(bbox, FIT_MAX_ZOOM[s]);
  };
  useEffect(() => {
    if (!boardOpen || liveWorld || !cm.current) return;
    const ctrl = new AbortController();
    const load = () => {
      let where: { x: number; y: number } | { area: string } | null = null;
      if (pickedId) where = { area: pickedId };
      else if (scope !== 'world') {
        const at = live.current.reach ?? cm.current?.centerCell();
        if (!at) return;
        where = at;
      }
      api.leaderboard(canvas, scope, period, where, token, ctrl.signal).then(
        (l) => {
          setBoard({ key: boardKey, board: l });
          setBoardState('ready');
          if (scope === 'world' || pickedId) return;
          const id = l.area?.id ?? null;
          setMyArea((m) =>
            m[scope]?.id === id && m[scope]?.bbox?.join() === l.area?.bbox?.join()
              ? m
              : { ...m, [scope]: id ? { id, bbox: l.area?.bbox } : undefined },
          );
          if (fitNext.current === scope) {
            fitNext.current = null;
            void showArea(scope, l.area);
          }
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
    };
  }, [boardOpen, liveWorld, scope, period, canvas, areaKey, token, pickedId]);
  useEffect(() => {
    if (!boardOpen) setPicked(null);
  }, [boardOpen]);

  // Outlines already downloaded, by "scope:id" (they rarely change).
  const outlines = useRef(new Map<string, { outline: Outline; bbox: BBox }>());
  useEffect(() => {
    if (areaScope === 'country' && !countries) loadCountries().then(setCountries, () => say("Couldn't load the country borders.", 'error'));
  }, [areaScope, countries]);
  // The areas in view (and their team totals), reloaded when the map moves and every 15 s.
  useEffect(() => {
    if (!areaScope || !cm.current) {
      setAreaData(null);
      return;
    }
    const ctrl = new AbortController();
    let again: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      const m = cm.current;
      if (!m) return;
      const view = m.viewBounds();
      const prefix = `${areaScope}:`;
      const have = [...outlines.current]
        .filter(([k, v]) => k.startsWith(prefix) && overlaps(v.bbox, view))
        .map(([k]) => k.slice(prefix.length))
        .slice(0, 400);
      api.areas(canvas, areaScope, period, view, have, ctrl.signal).then(
        (r) => {
          for (const a of r.areas) if (a.geometry) outlines.current.set(prefix + a.id, { outline: a.geometry, bbox: a.bbox });
          setAreaData({ ...r, areas: r.areas.map(({ geometry: _, ...a }) => a) });
          clearTimeout(again);
          if (r.pending) again = setTimeout(load, 4000); // lookups for this view are still running
        },
        () => {},
      );
    };
    const soon = setTimeout(load, areaScope === 'country' ? 0 : 300);
    const every = setInterval(load, 15_000);
    return () => {
      ctrl.abort();
      clearTimeout(soon);
      clearTimeout(again);
      clearInterval(every);
    };
  }, [areaScope, canvas, period, areaScope === 'country' ? 0 : mapMoves]);
  // Draw them: the one showing on the board stands out; on the competition canvas each is
  // filled with the colour of the team that has more pixels there.
  useEffect(() => {
    const m = cm.current;
    if (!m) return;
    if (!areaScope) return m.setAreas(null);
    const data = areaData?.scope === areaScope && areaData.canvas === canvas ? areaData : null;
    const scores = canvas === 'battle' ? (data?.scores ?? {}) : {};
    const mine = myArea[areaScope]?.id;
    const selected = pickedId ?? mine;
    const props = (id: string, name: string, size: number): AreaProps => {
      const t = scores[id];
      const fill = !t || t.red === t.blue ? '' : t.red > t.blue ? TEAM_FILL.red : TEAM_FILL.blue;
      return { id, name, fill, mine: id === mine, selected: id === selected, size };
    };
    const features: AreaFeature[] =
      areaScope === 'country'
        ? (countries ?? []).map((c) => ({ type: 'Feature', geometry: c.geometry, properties: props(c.properties.id, c.properties.name, c.properties.size) }))
        : (data?.areas ?? []).flatMap((a) => {
            const o = outlines.current.get(`${areaScope}:${a.id}`);
            const [w, s, e, n] = a.bbox;
            return o ? [{ type: 'Feature' as const, geometry: o.outline, properties: props(a.id, a.name, (e - w) * (n - s)) }] : [];
          });
    m.setAreas(features);
  }, [areaScope, areaData, countries, canvas, pickedId, myArea]);
  useEffect(() => () => cm.current?.setAreas(null), []);

  const boardLive = useRef({ boardOpen, scope, myArea });
  boardLive.current = { boardOpen, scope, myArea };
  /** An area tapped on the map: show its leaderboard (or yours again, if it is yours). */
  function handleAreaClick(id: string) {
    const { boardOpen, scope, myArea } = boardLive.current;
    if (!boardOpen || scope === 'world') return;
    setPicked(id === myArea[scope]?.id ? null : { scope, id });
  }
  const chooseScope = (s: BoardScope) => {
    setScope(s);
    setPicked(null);
    fitNext.current = s === 'world' ? null : s;
  };

  const liveBoard = world[canvas];
  const shownBoard: Leaderboard | null = liveWorld
    ? liveBoard && {
        ...liveBoard,
        you: me ? { rank: me[canvas].owned ? me[canvas].rank : null, value: me[canvas].owned } : undefined,
      }
    : board?.key === boardKey
      ? board.board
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
    if (!getToken()) {
      // A visitor: who painted it, and how to paint yourself.
      if (z < LIVE_MIN_ZOOM) return;
      const p = m.getPixel(cell.x, cell.y);
      const name = p?.owner ?? 'name hidden';
      if (!p) return say('Not painted yet. Sign up to paint the pixels where you are.');
      return say(canvas === 'battle' && p.team ? `Team ${TEAM_NAMES[p.team]} · ${name}` : p.owner ? `Painted by ${p.owner}` : 'Painter’s name hidden');
    }
    if (!reach) {
      if (geo.status === 'denied') say('Allow location access to paint the pixels around you.', 'error');
      else if (reachError) say(reachError, 'error');
      else say('Still finding your location…');
      return;
    }
    const r = live.current.myReach;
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
      // A painted pixel without a name: its painter hides it.
      const name = p ? p.owner ?? 'name hidden' : '';
      const who = p ? (canvas === 'battle' && p.team ? `Team ${TEAM_NAMES[p.team]} · ${name}` : p.owner ? `Painted by ${name}` : 'Painter’s name hidden') : '';
      say(`${who ? who + '. ' : ''}Out of reach — you can paint the squares inside the outline.`);
      return;
    }
    paintCell(cell, false);
  }

  /**
   * A cell inside your reach was tapped or dragged over (the map only calls this for cells you can
   * paint). Free draw: it goes into your draft. Competition: it is painted straight away.
   */
  function paintCell(cell: Cell, dragging: boolean, stroke = -1) {
    const { paintColor, me, canvas, replay } = live.current;
    const m = cm.current;
    if (!m || replay) return;
    if (canvas === 'free') return draftCell(cell, stroke);
    const s = socket.current;
    if (!s?.connected) return say('Reconnecting…', 'error');
    const value = parseInt(paintColor.slice(1), 16);
    const prev = m.getPixel(cell.x, cell.y);
    // Already this colour (and yours, or your team's): nothing would change, so send nothing.
    if (prev && prev.color === value && (canvas === 'battle' || prev.owner === me?.username)) {
      if (!dragging && canvas === 'battle' && me) say(`Already Team ${TEAM_NAMES[me.team]}`);
      return;
    }
    if (!spendCharge(canvas)) return;
    inFlight.current[canvas]++;
    // Optimistic: show it now (t = 0 so any real server update supersedes it).
    m.applyPixel({ x: cell.x, y: cell.y, color: value, owner: me?.username ?? null, team: me?.team, t: 0 }, true);
    m.flash(cell);
    setNow(Date.now());
    s.emit('paint', { canvas, x: cell.x, y: cell.y, color: paintColor }, (res: PaintResult) => {
      inFlight.current[canvas] = Math.max(0, inFlight.current[canvas] - 1);
      takeCharges(res.ok ? res.stats.charges : res.charges && { [canvas]: res.charges });
      const shown = live.current.canvas === canvas; // not if the map has switched canvas since
      if (res.ok) {
        // Not forced: if someone else's newer edit already arrived, theirs stays.
        if (shown) m.applyPixel(res.pixel);
        setMe((prev) => ({ ...res.stats, hasPassword: prev?.hasPassword }));
        if (!res.changed && !dragging && canvas === 'battle' && me) say(`Already Team ${TEAM_NAMES[me.team]}`);
      } else {
        if (shown) m.restorePixel(cell.x, cell.y, prev);
        say(res.error, 'error');
      }
    });
  }

  /** Puts a cell into the Free-draw draft, in the current colour. */
  function draftCell(cell: Cell, stroke: number) {
    const { paintColor, me } = live.current;
    const m = cm.current;
    const d = draft.current;
    if (!m || sendingRef.current) return;
    const newStroke = stroke < 0 || stroke !== lastStroke.current;
    if (newStroke) {
      d.begin();
      lastStroke.current = stroke;
    }
    // Nothing would change (already yours in this colour, or nothing there to erase): it leaves the draft.
    const real = m.getPixel(cell.x, cell.y);
    const erasing = live.current.tool === 'erase';
    const same = erasing ? !real : !!real && real.color === parseInt(paintColor.slice(1), 16) && real.owner === me?.username;
    const r = d.set(cell.x, cell.y, same ? null : erasing ? ERASE : paintColor);
    if (r === 'full') {
      if (newStroke || stroke < 0) say(`Your draft is full (${d.size.toLocaleString()} pixels). Paint it or delete some first.`, 'error');
      return;
    }
    if (r !== 'changed') return;
    if (!same) m.flash(cell);
    bumpDraft();
    if (!localStorage.getItem(DRAFT_HINT_KEY)) {
      localStorage.setItem(DRAFT_HINT_KEY, '1');
      say('Drafted. Add as many pixels as you like, then press Paint to put them on the map.');
    }
  }

  /** The eyedropper: paint in the colour of this pixel (your draft's, else the painted one). */
  function pickCell(cell: Cell) {
    const m = cm.current;
    if (!m) return;
    const drafted = draft.current.list().find((p) => p.x === cell.x && p.y === cell.y && p.color !== ERASE);
    const real = m.getPixel(cell.x, cell.y);
    const hex = drafted?.color ?? (real ? colorToHex(real.color) : null);
    if (!hex) {
      return say(m.map.getZoom() < LIVE_MIN_ZOOM ? 'Zoom in to pick a colour from a pixel.' : 'That pixel isn’t painted. Tap a painted one.');
    }
    chooseColor(hex.toLowerCase());
    m.flash(cell);
    say(`Picked ${hex.toUpperCase()}.`, 'ok');
  }

  /** Paint in this colour (a colour not in the palette becomes your custom colour). */
  function chooseColor(c: string) {
    if (!PALETTE.includes(c) && c !== custom) {
      setCustom(c);
      localStorage.setItem(CUSTOM_KEY, c);
    }
    setColor(c);
    setTool('paint');
  }

  const undoDraft = () => {
    if (!sending && draft.current.undo()) bumpDraft();
  };
  const deleteDraft = () => {
    if (sending) return;
    draft.current.clear();
    bumpDraft();
    say('Draft deleted.');
  };

  /** Paints the draft: the pixels inside your square, as far as your paint goes. */
  function paintDraft() {
    const d = draft.current;
    const m = cm.current;
    const s = socket.current;
    const { reach, reachError, geo, me } = live.current;
    if (!m || !config || sendingRef.current || !d.size) return;
    if (!s?.connected) return say('Reconnecting…', 'error');
    if (!reach) {
      if (geo.status === 'denied') return say('Allow location access to paint the pixels around you.', 'error');
      return say(reachError || 'Still finding your location…', 'error');
    }
    const r = live.current.myReach;
    const here = d.list().filter((p) => Math.abs(p.x - reach.x) <= r && Math.abs(p.y - reach.y) <= r);
    if (!here.length) return say('Your draft is outside your square. Go back there to paint it.', 'error');
    const t = Date.now();
    const local = chargesRef.current.free;
    const cur = local ? chargesNow(local, local, t) : null;
    if (local && cur && cur.count < 1) {
      return say(`Out of paint. One more in ${formatWait(nextChargeIn(cur, local, t) ?? 0)}.`, 'error');
    }
    // Count the paint as used now (the server has the final say), and show the pixels right away
    // so nothing flickers when the draft lifts off them.
    const spend = cur ? Math.min(cur.count, here.length) : here.length;
    if (local && cur) {
      chargesRef.current = { ...chargesRef.current, free: { ...local, count: cur.count - spend, at: cur.at } };
      setCharges(chargesRef.current);
    }
    inFlight.current.free += spend;
    const before = new Map<string, PixelDTO | undefined>();
    for (const p of here) {
      before.set(draftKey(p.x, p.y), m.getPixel(p.x, p.y));
      const color = p.color === ERASE ? ERASED : parseInt(p.color.slice(1), 16);
      m.applyPixel({ x: p.x, y: p.y, color, owner: color === ERASED ? null : me?.username ?? null, t: 0 }, true);
    }
    const undoShown = (keys: Iterable<string>) => {
      if (live.current.canvas !== 'free') return; // the map shows the other canvas now
      for (const k of keys) {
        const [x, y] = k.split(':').map(Number);
        m.restorePixel(x, y, before.get(k));
      }
    };
    const away = d.size - here.length;
    setSending(true);
    sendingRef.current = true;
    s.timeout(20_000).emit('paintMany', { canvas: 'free', pixels: here }, (err: Error | null, res: PaintManyResult) => {
      setSending(false);
      sendingRef.current = false;
      inFlight.current.free = Math.max(0, inFlight.current.free - spend);
      if (err || !res.ok) {
        undoShown(before.keys());
        if (local && chargesRef.current.free) {
          const c = chargesRef.current.free;
          chargesRef.current = { ...chargesRef.current, free: { ...c, count: Math.min(c.max, c.count + spend) } };
          setCharges(chargesRef.current);
        }
        return say(!err && !res.ok ? res.error : 'No answer from the server. Your draft is kept: try again.', 'error');
      }
      takeCharges(res.stats.charges);
      setMe((prev) => ({ ...res.stats, hasPassword: prev?.hasPassword }));
      if (live.current.canvas === 'free') for (const p of res.pixels) m.applyPixel(p);
      undoShown(res.failed.map((f) => draftKey(f.x, f.y)));
      d.remove(res.pixels.map((p) => draftKey(p.x, p.y)));
      bumpDraft();
      const n = res.changed;
      // Erased: pixels that were painted before and are gone now.
      const erased = res.pixels.filter((p) => p.color === ERASED && before.get(draftKey(p.x, p.y))).length;
      const painted = n - erased;
      const plural = (k: number) => `${k.toLocaleString()} pixel${k === 1 ? '' : 's'}`;
      const head = !n
        ? 'Nothing new to paint.'
        : painted && erased
          ? `Painted ${plural(painted)} and erased ${erased.toLocaleString()}.`
          : painted
            ? `Painted ${plural(painted)}.`
            : `Erased ${plural(erased)}.`;
      if (!d.size) return say(head, 'ok');
      const wait = res.failed.map((f) => /Out of paint\. One more in (\d+:\d\d)/.exec(f.error)?.[1]).find(Boolean);
      const outside = away > 0 || res.failed.some((f) => !/Out of paint/.test(f.error));
      const why = [wait && `more paint in ${wait}`, outside && 'some are outside your square'].filter(Boolean).join('; ');
      say(`${head} ${d.size.toLocaleString()} still in your draft${why ? ` (${why})` : ''}.`, n ? 'ok' : 'info');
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

  // The draft bar: how much of the draft is inside your square, and how much paint there is for it.
  const showDraftBar = draftShown && (draft.current.size > 0 || draft.current.canUndo);
  let draftHere = 0;
  if (showDraftBar && reach && config) {
    const r = myReach;
    for (const p of draft.current.list()) if (Math.abs(p.x - reach.x) <= r && Math.abs(p.y - reach.y) <= r) draftHere++;
  }
  const freePaint = charges.free ? chargesNow(charges.free, charges.free, now).count : null;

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
    <div className={`app canvas-${canvas}${showDraftBar ? ' has-draft' : ''}`}>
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
          {!token && (
            <button className="pill-btn join-btn" onClick={() => setJoin('create')}>
              Sign up
            </button>
          )}
          {me && (
            <button
              className="pill-btn me-chip"
              onClick={() => setPanel(panel?.kind === 'profile' && panel.username === me.username ? null : { kind: 'profile', username: me.username })}
              aria-label="Your profile"
            >
              <span className="me-avatar-wrap">
                <span className={`me-avatar ${me.team}`}>{me.username[0].toUpperCase()}</span>
                <span className="me-level" title={`Level ${me.level}`} aria-label={`Level ${me.level}`}>{me.level}</span>
              </span>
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

      {celebration && (
        <button
          key={celebration.id}
          className="celebrate"
          role="status"
          onClick={() => {
            setCelebration(null);
            if (me) setPanel({ kind: 'profile', username: me.username });
          }}
        >
          <b>{celebration.title}</b>
          <span>{celebration.text}</span>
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
            {token && shownCharges && <ChargeMeter charges={shownCharges} now={now} tint={paintColor} />}
            {pixelMeters !== null && reach && zoom >= PAINT_MIN_ZOOM && (
              <span className="scale-note" title={roughFix ? 'Your location is approximate. Phones with GPS are more precise.' : undefined}>
                1 pixel ≈ {pixelMeters} m{roughFix && <> · location ±{roughFix} m</>}
              </span>
            )}
            <button className="icon-btn" onClick={startReplay} aria-label="Time-lapse" title="Time-lapse of this area">
              <IconReplay />
            </button>
            {token && (
              <button
                className={`icon-btn${refreshing ? ' spinning' : ''}`}
                onClick={refreshLocation}
                aria-label="Refresh your location"
                title="Refresh your location"
                aria-busy={refreshing}
              >
                <IconRefresh />
              </button>
            )}
            {token && (
              <button className="icon-btn locate" onClick={goHome} aria-label="Go to your pixels" title="Go to your pixels">
                <IconLocate />
              </button>
            )}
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
        ) : !token ? (
          <div className="guest-bar">
            <div className="guest-text">
              <b>You're looking around</b>
              <span className="muted">Make a free account to paint the pixels where you are.</span>
              {canvas === 'battle' && world.battle && <TeamScore teams={world.battle.teams} />}
            </div>
            <div className="guest-actions">
              <button className="primary" onClick={() => setJoin('create')}>
                Sign up
              </button>
              <button className="secondary" onClick={() => setJoin('login')}>
                Log in
              </button>
            </div>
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
          <>
            {showDraftBar && (
              <DraftBar
                count={draft.current.size}
                here={draftHere}
                paint={freePaint}
                sending={sending}
                canUndo={draft.current.canUndo}
                onUndo={undoDraft}
                onDelete={deleteDraft}
                onPaint={paintDraft}
              />
            )}
            <Palette
              color={color}
              custom={custom}
              tool={tool}
              onTool={setTool}
              onPick={chooseColor}
              onCustom={(c) => {
                setCustom(c);
                localStorage.setItem(CUSTOM_KEY, c);
                setColor(c);
                setTool('paint');
              }}
            />
          </>
        )}
      </div>

      {devEnabled && token && !replay && (
        <DevPanel active={!!sim} onToggle={(on) => (on ? simHere() : updateSim(null))} onHere={simHere} onStep={simStep} cell={reach} />
      )}

      {boardOpen && (
        <LeaderboardPanel
          canvas={canvas}
          scope={scope}
          onScope={chooseScope}
          period={period}
          onPeriod={setPeriod}
          board={shownBoard}
          state={shownState}
          picked={!!pickedId}
          onBackToMine={() => setPicked(null)}
          onShowOnMap={() => scope !== 'world' && void showArea(scope, shownBoard?.area)}
          mapNote={areaData?.scope === scope && areaData.zoomIn ? `Zoom in to see ${scope === 'hood' ? 'neighbourhood' : 'city'} borders.` : null}
          mapStatus={
            scope !== 'hood' || areaData?.scope !== 'hood' || areaData.zoomIn
              ? null
              : areaData.pending
                ? 'Loading the neighbourhoods here… The first look at a new place can take a minute or two.'
                : areaData.failed
                  ? "Some neighbourhoods here couldn't be loaded yet: the free map server is busy. Trying again soon."
                  : null
          }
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
          onSettings={(m) => {
            setMe((prev) => ({ ...m, hasPassword: m.hasPassword ?? prev?.hasPassword }));
            say(m.hideName ? 'Your name is now hidden on your pixels.' : 'Your name shows on your pixels again.', 'ok');
          }}
        />
      )}

      {!token && config && join && (
        <Onboarding
          key={join}
          initialMode={join}
          onClose={closeJoin}
          onDone={(r) => {
            setToken(r.token);
            setTok(r.token);
            setJoin(null);
          }}
        />
      )}
    </div>
  );
}
