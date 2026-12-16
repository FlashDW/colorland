import { useCallback, useEffect, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import { cellSizeMeters, colorToHex, gridToLngLat, lngLatToCell, type Cell } from '../../shared/grid';
import {
  BOARD_SCOPES,
  PERIODS,
  TEAMS,
  TEAM_COLORS,
  TEAM_NAMES,
  type AreaMap,
  type AreaScope,
  type BoardScope,
  type ChunkRuns,
  type DrawStatus,
  type DrawnStep,
  type FillEvent,
  type Leaderboard,
  type LocationStatus,
  type Period,
  type PlayerStats,
  type ServerConfig,
  type Team,
  versionBefore,
} from '../../shared/protocol';
import { api, clearToken, getToken, setToken } from './api';
import { CanvasMap, LIVE_MIN_ZOOM, type AreaProps } from './canvasMap';
import countriesUrl from '../../shared/countries.json?url';
import { DevPanel } from './DevPanel';
import { ACHIEVEMENTS, earned, formatDistance } from '../../shared/levels';
import { planReplay, type ReplayPlan } from '../../shared/replay';
import { celebrationText } from './Levels';
import { IconAlert, IconBoard, IconClose, IconLocate, IconPause, IconPlay, IconRefresh, IconReplay, IconStop, IconWalk, Logo } from './icons';
import { Onboarding } from './Onboarding';
import { confirmEmailOnce, ResetPassword, takeEmailLink } from './EmailLinks';
import { Tutorial, type SavedView } from './Tutorial';
import { LeaderboardPanel, ProfilePanel, TeamScore, type BoardState } from './Panels';
import { useLocation, type GeoState } from './useLocation';
import { askForCompass, useHeading } from './useHeading';
import { LocationHelp } from './LocationHelp';
import {
  addSteps,
  afterRecorded,
  clearTrip,
  extendTrail,
  holdFix,
  lateFixes,
  loadTrip,
  RESUME_MAX_MS,
  saveTrip,
  stoppedText,
  type Fix,
  type Recorded,
  type SavedTrip,
  type Walk,
} from './trip';
import { canDrawInBackground, handOver, startRecording, stopRecording, takeRecorded } from './backgroundTrip';
import { APP_VERSION, appReady, buzz, isApp, keepScreenOn, SERVER } from './native';
import { startupMark } from './startupLog';

type Panel = null | { kind: 'leaderboard' } | { kind: 'profile'; username: string } | { kind: 'location' };
type Toast = { id: number; text: string; tone: 'ok' | 'info' | 'error' };
/** Achievements just earned, or a new level. */
type Celebration = { id: number; title: string; text: string };
/** A time-lapse playing: `pos` is how far into it (ms; see shared/replay.ts). */
type Replay = { plan: ReplayPlan; truncated: boolean; pos: number; playing: boolean };
const NO_WALK: Walk = { painted: 0, meters: 0, loops: 0 };
/** Held-back fixes are sent this many at a time, each lot drawn before the next goes. */
const HELD_BATCH = 200;
const BACKGROUND_WALK = 'Drawing in where you walked while Colorland was in the background.';
/** A link from one of the game's emails that opened this page (taken out of the address). */
const EMAIL_LINK = takeEmailLink();

/** Played from a server on someone's own computer (Play on computer / Play on phone), not the live site or the app. */
const playedAtHome =
  !SERVER && /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)|\.trycloudflare\.com$/.test(location.hostname);

const SIM_KEY = 'colorland.sim';
const SCOPE_KEY = 'colorland.scope';
const PERIOD_KEY = 'colorland.period';
/** Set (for this visit) once a visitor closes the sign-up pop-up to look around first. */
const BROWSING_KEY = 'colorland.browsing';
/** The scale ("1 pixel ≈ 15 m") shows from this zoom on. */
const SCALE_MIN_ZOOM = 15.5;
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
const TEAM_FILL = Object.fromEntries(TEAMS.map((t) => [t, colorToHex(TEAM_COLORS[t])])) as Record<Team, string>;
/** The color of the team holding the most pixels in an area ('' for none, or a tie at the top). */
function leaderFill(scores: Record<Team, number> | undefined): string {
  if (!scores) return '';
  const top = Math.max(...TEAMS.map((t) => scores[t]));
  const leaders = TEAMS.filter((t) => scores[t] === top);
  return top > 0 && leaders.length === 1 ? TEAM_FILL[leaders[0]] : '';
}
const plural = (n: number, word: string) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;
/** What the app drew while it was in the background (`more`: and the rest of the walk is being drawn in now). */
const lockedWalkText = (w: Walk, more: boolean) =>
  `While Colorland was in the background: ${plural(w.painted, 'pixel')} · ${formatDistance(w.meters)}${w.loops ? ` · ${plural(w.loops, 'loop')}` : ''}.` +
  (more ? ' Drawing in the rest of your walk.' : '');
/** "40 seconds", "3 minutes", "1 hour 5 minutes" */
function awayText(seconds: number) {
  if (seconds < 60) return plural(seconds, 'second');
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return plural(minutes, 'minute');
  return `${plural(Math.floor(minutes / 60), 'hour')}${minutes % 60 ? ` ${plural(minutes % 60, 'minute')}` : ''}`;
}

/** The update screen's details if this app is older than the server works with (ServerConfig.app), else null. */
function updateNeeded(c: ServerConfig): { storeUrl: string | null } | null {
  const min = c.app?.minVersion;
  return APP_VERSION && min && versionBefore(APP_VERSION, min) ? { storeUrl: c.app?.storeUrl ?? null } : null;
}

export function App() {
  const [config, setConfig] = useState<ServerConfig | null>(null);
  const [configError, setConfigError] = useState(false);
  /** This app is older than the server works with (see ServerConfig.app): its App Store page, if given. */
  const [outdated, setOutdated] = useState<{ storeUrl: string | null } | null>(null);
  const [token, setTok] = useState<string | null>(getToken());
  /** Visitors (no account on this device): which sign-up screen is open, if any. */
  const [join, setJoin] = useState<null | 'create' | 'login'>(() => (sessionStorage.getItem(BROWSING_KEY) ? null : 'create'));
  const closeJoin = useCallback(() => {
    setJoin(null);
    sessionStorage.setItem(BROWSING_KEY, '1');
  }, []);
  const [me, setMe] = useState<PlayerStats | null>(null);
  /** A password reset link this page was opened with, until it's used or put away. */
  const [resetLink, setResetLink] = useState(EMAIL_LINK?.kind === 'reset' ? EMAIL_LINK.link : null);
  const [world, setWorld] = useState<Leaderboard | null>(null);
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
  const [connected, setConnected] = useState(false);
  const [panel, setPanel] = useState<Panel>(null);
  const [toast, setToast] = useState<Toast | null>(null);
  const [zoom, setZoom] = useState(2);
  /** The cell you are in, as the server last confirmed it (null: not known, or refused: see hereError). */
  const [here, setHere] = useState<Cell | null>(null);
  const [hereError, setHereError] = useState('');
  /** Drawing is on: every move you make colors your trail. */
  const [drawing, setDrawing] = useState(false);
  const [walk, setWalk] = useState<Walk>(NO_WALK);
  /** The trip that was being drawn when the page went away (phones reload pages they put away), if any. */
  const [savedTrip] = useState(loadTrip);
  /**
   * A trip that can be carried on (a card offers it), up to RESUME_MAX_MS after it was last drawing.
   * In the app, that's known once what it recorded meanwhile is in (see the effect for it below).
   */
  const [resumable, setResumable] = useState<SavedTrip | null>(() =>
    !canDrawInBackground && savedTrip && Date.now() - savedTrip.at <= RESUME_MAX_MS ? savedTrip : null,
  );
  /** In the app, a trip it went on recording while the page was closed: that carries on by itself. */
  const [autoResume, setAutoResume] = useState<SavedTrip | null>(null);
  // Fixes taken while drawing that the server hasn't had (the connection was down, or the app was in
  // the background), and the last one it did have: they are sent as soon as it can have them, so the
  // whole route is drawn (see trip.ts).
  const trip = useRef(savedTrip?.trip ?? 0);
  const held = useRef<Fix[]>(savedTrip?.held ?? []);
  const lastSent = useRef<Fix | null>(savedTrip?.last ?? null);
  /**
   * While set, fixes are held back, not sent: what the app recorded in the background is being taken,
   * and goes first (the server draws fixes in the order they come, and skips ones older than the last).
   */
  const holdBack = useRef(canDrawInBackground);
  /** The app is recording this trip for while it's in the background (backgroundTrip.ts). */
  const [inBackground, setInBackground] = useState(false);
  /** When a walk recorded in the background was last drawn in (then no "back online" message). */
  const drainedAt = useRef(0);
  /** The trail being drawn since the last loop closed, highlighted on the map (see extendTrail). */
  const trail = useRef<number[][]>([]);
  const [trailVersion, setTrailVersion] = useState(0);
  const setTrail = (t: number[][]) => {
    trail.current = t;
    setTrailVersion((v) => v + 1);
  };
  /** Set when you come back to Colorland after it was in the background while drawing. */
  const [paused, setPaused] = useState<{ id: number; seconds: number } | null>(null);
  /** Why the last move drew nothing (location too rough), while drawing. */
  const [note, setNote] = useState('');
  /** While drawing, the map keeps you in the middle (until you move the map yourself). */
  const [follow, setFollow] = useState(true);
  const [replay, setReplay] = useState<Replay | null>(null);
  /** How to play, running (for this team): right after making an account, or from your profile. */
  const [tour, setTour] = useState<Team | null>(null);
  /** Whether the game's buttons show while it runs (they make way for its demo). */
  const [tourChrome, setTourChrome] = useState(true);
  const [sim, setSim] = useState<{ lat: number; lng: number } | null>(() => {
    try {
      return JSON.parse(sessionStorage.getItem(SIM_KEY) ?? 'null');
    } catch {
      return null;
    }
  });

  // Testing tools: the server offers them in development, or to the browser on the host computer,
  // and setting your location by hand to the accounts it names (`canSetLocation`).
  const devEnabled = !!config?.devLocationAllowed || !!me?.canSetLocation;
  // (Not behind the update screen of an app too old to play.)
  const [geo, refreshGeo] = useLocation(!!token && !outdated, devEnabled ? sim : null);
  const heading = useHeading(!!token && !outdated);

  const mapEl = useRef<HTMLDivElement>(null);
  const cm = useRef<CanvasMap | null>(null);
  const socket = useRef<Socket | null>(null);
  const subs = useRef<string[]>([]);
  const flewHome = useRef(false);

  // Latest values for map and socket callbacks.
  const live = useRef({ here, me, geo, replay, drawing, zoom, walk, resumable, autoResume });
  live.current = { here, me, geo, replay, drawing, zoom, walk, resumable, autoResume };

  const say = useCallback((text: string, tone: Toast['tone'] = 'info') => setToast({ id: Date.now(), text, tone }), []);
  useEffect(appReady, []);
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
          startupMark('server answered');
          setConfigError(false);
          // An app too old for this server asks to be updated, and the game doesn't start.
          const old = updateNeeded(c);
          if (old) return setOutdated(old);
          // The Google and Apple buttons are for web pages: the app offers the other ways in.
          setConfig(isApp ? { ...c, signIn: { ...c.signIn, google: null, apple: null } } : c);
        },
        () => {
          if (stopped) return;
          startupMark('server not reached; trying again');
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
    setDrawing(false);
    stopRecording();
    setInBackground(false);
    clearTrip();
    setResumable(null);
    setAutoResume(null);
    holdBack.current = false;
    held.current = [];
    lastSent.current = null;
    setPanel(null);
    setHere(null);
    setHereError('');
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

  // A link to confirm an email: it works whoever is logged in here (or nobody). The account's new
  // email comes over the socket if it's this one.
  useEffect(() => {
    if (EMAIL_LINK?.kind !== 'confirm') return;
    let gone = false;
    confirmEmailOnce(EMAIL_LINK.link).then(
      (r) => !gone && say(`Email confirmed: ${r.email}`, 'ok'),
      (e: Error) => !gone && say(e.message, 'error'),
    );
    return () => {
      gone = true;
    };
  }, [say]);

  useEffect(() => localStorage.setItem(SCOPE_KEY, scope), [scope]);
  useEffect(() => localStorage.setItem(PERIOD_KEY, period), [period]);

  // ---- map ----
  useEffect(() => {
    if (!config || !mapEl.current) return;
    const m = new CanvasMap(mapEl.current, config, {
      onZoom: setZoom,
      onVisibleChunks: (keys) => {
        subs.current = keys;
        socket.current?.emit('subscribe', { keys });
      },
      onCellClick: (cell, z) => handleCellClick(cell, z),
      onAreaClick: (id) => handleAreaClick(id),
      onMoveEnd: () => setMapMoves((n) => n + 1),
      onUserMove: () => setFollow(false),
    });
    cm.current = m;
    (window as unknown as { __colorland: CanvasMap }).__colorland = m; // for browser tests
    void m.init();
    return () => {
      m.destroy();
      cm.current = null;
    };
  }, [config]);

  // ---- realtime ----
  useEffect(() => {
    if (!config) return;
    // Visitors connect without a token: they see live pixels and boards, but cannot draw.
    const opts = { auth: token ? { token } : {}, transports: ['websocket', 'polling'] };
    const s = SERVER ? io(SERVER, opts) : io(opts);
    socket.current = s;
    let connectedBefore = false;
    s.on('connect', () => {
      setConnected(true);
      if (connectedBefore) {
        cm.current?.reload(); // we may have missed changes while offline
        // The server may have been updated meanwhile (it restarts to update), past what this app
        // works with: then the update screen takes over. A walk being drawn is kept, to carry on
        // with once the app is updated.
        if (APP_VERSION) {
          api.config().then((c) => {
            const old = updateNeeded(c);
            if (!old) return;
            persistTrip();
            setDrawing(false);
            setOutdated(old);
            setConfig(null);
          }, () => {});
        }
      } else if (subs.current.length) s.emit('subscribe', { keys: subs.current });
      connectedBefore = true;
      // A new connection: turn drawing back on for the trip, and send what the server missed (the
      // location effect then sends where you are, as soon as `connected` is set).
      if (live.current.drawing) s.emit('draw', { on: true, trip: trip.current });
      void sendHeld(s).then((sent) => {
        if (sent > 1 && live.current.drawing && Date.now() - drainedAt.current > 60_000) say('Back online. Drawing the path you took while offline.', 'ok');
      });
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
    s.on('runs', (update: ChunkRuns) => cm.current?.applyRuns(update));
    // A loop was filled in (just before its pixels come): it floods in on the map.
    s.on('fill', (ev: FillEvent) => {
      cm.current?.fill(ev);
      if (ev.mine && !document.hidden) buzz([18, 40, 28]);
    });
    s.on('fillDone', ({ id }: { id: number }) => cm.current?.fillDone(id));
    s.on('me', (m: PlayerStats) => {
      // Renamed by whoever looks after the game (an offensive name): say so, and follow it.
      const before = live.current.me?.username;
      if (before && before !== m.username) {
        say(`Your username was changed to ${m.username}.`, 'info');
        setPanel((p) => (p?.kind === 'profile' && p.username === before ? { ...p, username: m.username } : p));
      }
      setMe((prev) => ({ ...m, account: m.account ?? prev?.account }));
    });
    s.on('leaderboard', (l: Leaderboard) => setWorld(l));
    s.on('overview', () => cm.current?.refreshOverview());
    s.on('loopFilled', ({ filled }: { filled: number }) => {
      if (!filled) return say('Your big loop is filled in. Everything inside was already your team’s.');
      setWalk((w) => ({ ...w, painted: w.painted + filled, loops: w.loops + 1 }));
      say(`Your big loop is filled in: ${plural(filled, 'pixel')}!`, 'ok');
    });
    return () => {
      s.close();
      socket.current = null;
      setConnected(false);
    };
  }, [token, config]);

  /**
   * Saves the trip in progress on this device, so it can carry on after a reload (see trip.ts). Not
   * drawing: the trip that can be carried on, with what it has still to send.
   */
  const persistTimer = useRef(0);
  const persistTrip = useCallback(() => {
    clearTimeout(persistTimer.current);
    persistTimer.current = 0;
    const { me, drawing, walk, resumable, autoResume } = live.current;
    const waiting = resumable ?? autoResume;
    if (drawing && me) saveTrip({ user: me.username, at: Date.now(), trip: trip.current, walk, held: held.current, last: lastSent.current, trail: trail.current });
    else if (waiting) saveTrip({ ...waiting, held: held.current, last: lastSent.current });
  }, []);
  /** persistTrip within a second (fixes can come back by the hundred). */
  const persistSoon = useCallback(() => {
    if (!persistTimer.current) persistTimer.current = window.setTimeout(persistTrip, 1000);
  }, []);

  // Report our position to the server. While drawing is on, it colors the trail from the last one.
  // `late`: a fix held back while offline (see trip.ts), sent now with how long ago it was taken.
  const sendFix = useCallback(
    (fix: Fix, late: boolean) =>
      new Promise<LocationStatus | null>((resolve) => {
        const s = socket.current;
        // A fix from the trip being drawn that the server didn't get is held, for when it's back.
        const keep = () => {
          if (!fix.trip || fix.trip !== trip.current) return;
          held.current = holdFix(held.current, fix, lastSent.current?.t ?? 0);
          persistSoon();
        };
        // (While held-back fixes are being sent, a new one waits its turn after them.)
        if (!s?.connected || (!late && sendingHeld.current)) {
          keep();
          return resolve(null);
        }
        s.timeout(15_000).emit(
          'location',
          { lat: fix.lat, lng: fix.lng, accuracy: fix.accuracy, simulated: fix.simulated || undefined, ...(late && { age: Math.max(0, Date.now() - fix.t) }) },
          (err: Error | null, r: LocationStatus) => {
            if (err) {
              keep();
              return resolve(null);
            }
            if (r.ok && fix.trip && fix.trip === trip.current && fix.t > (lastSent.current?.t ?? 0)) {
              lastSent.current = fix;
              let sent = 0;
              while (sent < held.current.length && held.current[sent].t <= fix.t) sent++;
              if (sent) held.current = held.current.slice(sent);
              persistSoon();
            }
            // (Where you were a while ago is not news: only what it drew is, counted by sendHeld.)
            if (late) return resolve(r);
            if (r.ok) {
              setHere((prev) => (prev && prev.x === r.x && prev.y === r.y ? prev : { x: r.x, y: r.y }));
              setHereError('');
              if (r.drawn) countDrawn([r.drawn], true);
            } else {
              setHere(null);
              setHereError(r.reason);
            }
            resolve(r);
          },
        );
      }),
    [],
  );
  /**
   * Adds what fixes drew to this trip, and says so when they closed a loop (`now`: just walked, not
   * sent late; `quiet`: not saying so, as what the app drew in the background is summed up instead).
   */
  const countDrawn = (steps: DrawnStep[], now: boolean, quiet = false) => {
    if (!steps.length) return;
    if (live.current.drawing) {
      const path = steps.reduce(extendTrail, trail.current);
      if (path !== trail.current) setTrail(path);
    }
    const add = addSteps(NO_WALK, steps);
    if (add.painted || add.meters) setWalk((w) => addSteps(w, steps));
    if (now) setNote(steps[steps.length - 1].note ?? '');
    if (quiet) return;
    let loops = 0, filled = 0, filling = 0;
    for (const d of steps) {
      loops += d.loops ?? 0;
      filled += d.filled ?? 0;
      filling += d.filling ?? 0;
    }
    if (filling) say(`Big loop closed! Filling in about ${plural(filling, 'pixel')}…`, 'ok');
    else if (filled) say(`Loop closed! ${plural(filled, 'pixel')} filled in.`, 'ok');
    else if (loops) say('Loop closed. Everything inside was already your team’s.');
  };
  const sendLocation = useCallback(
    (g: GeoState) =>
      g.status !== 'ok' || g.stale || holdBack.current
        ? Promise.resolve(null)
        : sendFix({ lat: g.lat, lng: g.lng, accuracy: g.accuracy, simulated: g.simulated, t: Date.now(), trip: live.current.drawing ? trip.current : 0 }, false),
    [],
  );
  /**
   * Sends the fixes held back (while offline, or recorded by the app in the background), in order,
   * from the last one the server had: what was walked meanwhile is drawn. (If you stopped drawing
   * meanwhile, drawing is on just for them.) A lot at a time, each drawn before the next goes; a fix
   * that doesn't get an answer is held again, for the next time. How many it sent.
   */
  const sendingHeld = useRef(false);
  const sendHeld = async (s: Socket): Promise<number> => {
    if (sendingHeld.current || holdBack.current) return 0;
    sendingHeld.current = true;
    let sent = 0;
    try {
      for (let first = true; s.connected && !holdBack.current; first = false) {
        const drawingNow = live.current.drawing;
        // (Each lot starts with the last fix the server had, so the line goes on from it.)
        const late = lateFixes(held.current, lastSent.current, Date.now(), drawingNow);
        if (!late.length || (!first && late.length === 1 && late[0] === lastSent.current)) break;
        const lot = late.slice(0, HELD_BATCH);
        const upTo = lot[lot.length - 1].t;
        held.current = held.current.filter((h) => h.t > upTo);
        persistSoon();
        if (!drawingNow) s.emit('draw', { on: true });
        const answers = await Promise.all(lot.map((f) => sendFix(f, true)));
        if (!drawingNow && !live.current.drawing) s.emit('draw', { on: false });
        countDrawn(answers.flatMap((r) => (r?.ok && r.drawn ? [r.drawn] : [])), false);
        sent += lot.length;
        if (answers.includes(null)) break;
      }
    } finally {
      sendingHeld.current = false;
    }
    return sent;
  };
  /** Sends what is held back, then where you are now (held back meanwhile). */
  const catchUp = () => {
    const s = socket.current;
    if (!s?.connected) return;
    void sendHeld(s).then(() => {
      const g = live.current.geo;
      if (g.status === 'ok') void sendLocation(g);
    });
  };
  const geoKey = geo.status === 'ok' ? `${geo.lat},${geo.lng},${geo.accuracy},${geo.simulated},${!!geo.stale}` : geo.status;
  useEffect(() => {
    if (geo.status !== 'ok') {
      setHere(null);
      return;
    }
    // (Offline, a fix taken while drawing is held for when the connection is back.)
    const send = () => void sendLocation(geo);
    send();
    // Keep the server's idea of where you are fresh (and, while drawing, the trail joined up when
    // standing still, so it doesn't start a new stretch).
    const t = setInterval(send, 45_000);
    return () => clearInterval(t);
  }, [connected, geoKey]);

  /** The refresh button: a fresh fix from the device, sent to the server, and the map follows. */
  const [refreshing, setRefreshing] = useState(false);
  const refreshLocation = async () => {
    if (refreshing) return;
    setRefreshing(true);
    const g = await refreshGeo();
    if (g.status !== 'ok') {
      setRefreshing(false);
      if (g.status === 'denied') setPanel({ kind: 'location' });
      else if (g.status === 'locating') say("Couldn't get a fresh location yet. Try again in a moment (it is quicker outdoors).", 'error');
      else say('Location is unavailable on this device.', 'error');
      return;
    }
    const r = await sendLocation(g);
    setRefreshing(false);
    if (!r) return say('Reconnecting… try again in a moment.', 'error');
    if (!r.ok) return say(r.reason, 'error');
    setFollow(true);
    cm.current?.flyTo(g.lng, g.lat);
    say('Location updated.', 'ok');
  };

  /** Location help's Try again: a fresh fix (which also asks again, where the browser still may). */
  const retryLocation = async () => {
    const g = await refreshGeo();
    if (g.status !== 'ok') return false;
    void sendLocation(g);
    return true;
  };
  // Once location works (from the help, or turned on in the settings meanwhile), the help goes.
  const helpOpen = panel?.kind === 'location';
  useEffect(() => {
    if (!helpOpen || geo.status !== 'ok') return;
    setPanel(null);
    setFollow(true);
    cm.current?.flyTo(geo.lng, geo.lat);
    say(live.current.drawing ? 'Location is on. Drawing where you go.' : 'Location is on. Tap Start drawing to draw where you go.', 'ok');
  }, [helpOpen, geo.status]);
  // Coming back from the phone's settings with the help open, look again.
  useEffect(() => {
    if (!helpOpen) return;
    const back = () => document.visibilityState === 'visible' && void refreshGeo();
    document.addEventListener('visibilitychange', back);
    return () => document.removeEventListener('visibilitychange', back);
  }, [helpOpen]);

  // The first time we know where you are, the map flies there.
  // (Not while the tutorial plays on the map: it flies there when it ends.)
  useEffect(() => {
    if (here && !flewHome.current && cm.current && geo.status === 'ok' && !tour) {
      flewHome.current = true;
      const { lng, lat } = geo;
      setTimeout(() => cm.current?.flyTo(lng, lat), 300);
    }
  }, [here, tour]);

  // You, on the map: your position, the pixel you are on, and which way you are facing.
  // (The tutorial moves the dot itself while it runs.)
  useEffect(() => {
    if (tour) return;
    cm.current?.setMe(
      token && me && geo.status === 'ok' && !replay
        ? { lat: geo.lat, lng: geo.lng, accuracy: geo.accuracy, team: me.team, drawing, heading }
        : null,
    );
  }, [geoKey, me?.team, drawing, heading, token, !!replay, config, tour]);

  // The trail you are drawing, highlighted (not during a time-lapse or the tour, which use the map).
  useEffect(() => {
    cm.current?.setTrail(drawing && !replay && !tour ? trail.current : null);
  }, [trailVersion, drawing, !!replay, tour, config]);

  // While drawing, the map keeps you in the middle.
  useEffect(() => {
    if (drawing && follow && geo.status === 'ok' && !replay && !tour) cm.current?.follow(geo.lng, geo.lat);
  }, [drawing, follow, geoKey, !!replay, tour]);

  // Keep the screen on while drawing: phones stop sending your location once it goes dark. (Not while
  // the app records the trip in the background: it goes on drawing with the screen locked.)
  useEffect(() => (drawing && !inBackground ? keepScreenOn() : undefined), [drawing, inBackground]);

  // Phones stop running a page that is in the background (another app, or the screen locked), so on
  // the website drawing pauses there: coming back, say so, and how long it was away. The app records
  // the walk meanwhile, and draws it in when the page is back.
  useEffect(() => {
    if (!drawing) return;
    let hiddenAt = 0;
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now();
        if (inBackground) {
          // The app sends the walk from here on, starting with what the server hasn't had yet.
          holdBack.current = true;
          handOver(trip.current, held.current, lastSent.current);
        }
        persistTrip(); // the phone may close the page while it is away
      } else if (hiddenAt) {
        const seconds = Math.round((Date.now() - hiddenAt) / 1000);
        hiddenAt = 0;
        if (inBackground) void takeBackground();
        else if (seconds >= 3) setPaused({ id: Date.now(), seconds });
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    // Closing or leaving the page while drawing asks first (where the browser allows it).
    const onLeave = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onLeave);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('beforeunload', onLeave);
    };
  }, [drawing, inBackground]);
  /**
   * Back from the background, in the app: what it drew meanwhile counts toward the trip, and what it
   * recorded and couldn't send is drawn in now, before anything newer.
   */
  const takeBackground = async () => {
    const r = await takeRecorded();
    // (Gone again meanwhile: it goes on holding back.)
    holdBack.current = document.visibilityState === 'hidden';
    if (r && r.trip === trip.current && live.current.drawing) {
      ({ held: held.current, last: lastSent.current } = afterRecorded(held.current, lastSent.current, r));
      countDrawn(r.drawn, false, true);
      persistTrip();
      sayRecorded(r);
      if (r.stopped) stopDrawing(stoppedText(r.stopped));
    }
    catchUp();
  };
  /** Says what the app drew in the background, and whether the rest of the walk is being drawn in now. */
  const sayRecorded = (r: Recorded) => {
    const more = r.fixes.length > 2;
    if (more || r.drawn.length) drainedAt.current = Date.now();
    const w = addSteps(NO_WALK, r.drawn);
    if (w.painted || w.meters) say(lockedWalkText(w, more), 'ok');
    else if (more) say(BACKGROUND_WALK, 'ok');
  };
  useEffect(() => {
    if (!paused) return;
    const t = setTimeout(() => setPaused(null), 15_000);
    return () => clearTimeout(t);
  }, [paused]);

  // ---- drawing ----
  // The trip in progress is saved on this device as it goes (see trip.ts).
  useEffect(() => {
    if (drawing) persistTrip();
  }, [drawing, walk]);
  // On opening: a trip that was being drawn when the page went away. Too long ago to carry on, what it
  // held back is still sent, and then it's done with. In the app, what it recorded meanwhile joins it
  // first; if it is still recording (iOS closed only the page), the trip carries on by itself.
  useEffect(() => {
    if (!canDrawInBackground) {
      if (savedTrip && !resumable) clearTrip();
      return;
    }
    void takeRecorded().then((r) => {
      const saved = savedTrip;
      if (saved && r?.trip === saved.trip) {
        ({ held: held.current, last: lastSent.current } = afterRecorded(held.current, lastSent.current, r));
        const at = Math.max(saved.at, r.fixes[r.fixes.length - 1]?.t ?? 0, r.sent?.t ?? 0);
        // (What the app drew meanwhile counts toward the trip, and its trail.)
        const going = {
          ...saved,
          at,
          held: held.current,
          last: lastSent.current,
          walk: addSteps(saved.walk, r.drawn),
          trail: r.drawn.reduce(extendTrail, saved.trail),
        };
        if (r.recording) {
          saveTrip(going);
          setAutoResume(going); // (it stays held back till then: see below)
        } else {
          holdBack.current = false;
          if (Date.now() - at <= RESUME_MAX_MS) {
            saveTrip(going);
            setResumable(going);
          } else clearTrip();
          if (r.stopped) say(stoppedText(r.stopped));
        }
        if (!r.stopped) sayRecorded(r);
        else if (r.fixes.length > 2 || r.drawn.length) drainedAt.current = Date.now();
      } else {
        // (Recording, or recorded, with no trip here to go with it.)
        if (r?.trip) stopRecording();
        holdBack.current = false;
        if (saved && Date.now() - saved.at <= RESUME_MAX_MS) setResumable(saved);
        else if (saved) clearTrip();
      }
      catchUp();
    });
  }, []);
  // The trip the app went on recording carries on, once the server is there.
  useEffect(() => {
    if (!autoResume || !connected || !me) return;
    setAutoResume(null);
    holdBack.current = false;
    if (autoResume.user !== me.username) {
      stopRecording();
      clearTrip();
      return catchUp();
    }
    // (If it can't carry on just now, the card offers it.)
    setResumable(autoResume);
    startDrawing(autoResume, true);
  }, [autoResume, connected, me?.username]);
  // A trip cut off by a reload can be carried on for a while, then the offer goes.
  useEffect(() => {
    if (!resumable) return;
    const t = setTimeout(() => {
      setResumable(null);
      clearTrip();
      stopRecording();
    }, Math.max(0, resumable.at + RESUME_MAX_MS - Date.now()));
    return () => clearTimeout(t);
  }, [resumable]);
  // (Only for the account that was drawing it.)
  useEffect(() => {
    if (me && resumable && resumable.user !== me.username) {
      setResumable(null);
      clearTrip();
      stopRecording();
    }
  }, [me?.username]);

  /** Starts drawing: a new trip, or (`resume`) carrying on one a reload cut off (`auto`: not from a tap). */
  const startDrawing = (resume?: SavedTrip, auto = false) => {
    if (!auto) askForCompass(); // iPhones ask first, and only from a tap
    if (!token) return setJoin('create');
    const s = socket.current;
    if (!s?.connected) return say('Reconnecting… try again in a moment.', 'error');
    if (geo.status === 'denied' || geo.status === 'unavailable') return setPanel({ kind: 'location' });
    if (!resume) {
      trip.current = Date.now();
      held.current = [];
      lastSent.current = null;
    }
    setTrail(resume?.trail ?? []);
    setResumable(null);
    setDrawing(true);
    live.current.drawing = true; // (for what runs before the next render)
    // (Carrying on, what was held back and drawn in on opening the page counts too.)
    setWalk((w) => (resume ? { painted: resume.walk.painted + w.painted, meters: resume.walk.meters + w.meters, loops: resume.walk.loops + w.loops } : NO_WALK));
    setPaused(null);
    setNote('');
    setFollow(true);
    s.timeout(10_000).emit('draw', { on: true, trip: trip.current }, (err: Error | null, r: DrawStatus) => {
      if (err || !r.ok) {
        setDrawing(false);
        live.current.drawing = false;
        if (resume) setResumable(resume);
        return say(err ? 'No answer from the server. Try again.' : r.ok ? '' : r.error, 'error');
      }
      if (!live.current.drawing) return; // (stopped meanwhile)
      // In the app, drawing goes on while it's in the background (the phone locked, say).
      const id = trip.current;
      void startRecording(id, token).then((ok) => live.current.drawing && trip.current === id && setInBackground(ok));
      // Carry on from where the trip got to (drawing in anything held back), then start the trail
      // where you are now (pixels under you turn your color straight away).
      if (resume) catchUp();
      const g = live.current.geo;
      if (g.status === 'ok') {
        if (!resume) void sendLocation(g);
        const m = cm.current;
        if (m && live.current.zoom < LIVE_MIN_ZOOM + 2) m.flyTo(g.lng, g.lat);
      }
    });
  };
  /** Stops drawing (`message`: why, when it wasn't you). */
  const stopDrawing = (message?: string) => {
    setDrawing(false);
    live.current.drawing = false; // (what is held back is then sent with drawing on just for it)
    setNote('');
    setPaused(null);
    stopRecording();
    setInBackground(false);
    clearTrip();
    setTrail([]);
    socket.current?.emit('draw', { on: false });
    say(
      message ??
        (walk.painted || walk.meters
          ? `Stopped drawing. This trip: ${plural(walk.painted, 'pixel')} · ${formatDistance(walk.meters)}${walk.loops ? ` · ${plural(walk.loops, 'loop')}` : ''}.`
          : 'Stopped drawing.'),
      message ? 'info' : 'ok',
    );
  };

  // ---- how to play ----
  const startTour = (team: Team) => {
    setPanel(null);
    if (replay) stopReplay();
    setTourChrome(false);
    setTour(team);
  };
  const finishTour = (start: boolean, back: SavedView | null) => {
    setTour(null);
    setTourChrome(true);
    const g = live.current.geo;
    const m = cm.current;
    if (m && g.status === 'ok') {
      flewHome.current = true;
      setFollow(true);
      m.flyTo(g.lng, g.lat);
    } else if (m && back) m.restoreView(back);
    // (Already drawing, e.g. a trip carried on meanwhile: that trip goes on.)
    if (start && !live.current.drawing) startDrawing();
  };

  // ---- leaderboards, and the areas they rank drawn on the map ----
  const boardOpen = panel?.kind === 'leaderboard';
  // The world, all time, comes live over the socket; every other board is fetched and refreshed.
  const liveWorld = scope === 'world' && period === 'all';
  const areaScope: AreaScope | null = boardOpen && scope !== 'world' ? scope : null;
  const pickedId = picked && picked.scope === scope ? picked.id : null;
  const boardKey = `${scope}|${period}|${pickedId ?? ''}`;
  // Boards for where you are reload when you move to another ~1 km tile.
  const areaKey = scope === 'world' || pickedId ? 'fixed' : here ? `${here.x >> 6}:${here.y >> 6}` : 'none';
  /** Set when a tab is chosen: once its board arrives, the map shows that whole area. */
  const fitNext = useRef<AreaScope | null>(null);
  const hereLngLat = (): [number, number] | null => {
    const at = live.current.here ?? cm.current?.centerCell();
    return at && config ? (gridToLngLat(at.x + 0.5, at.y + 0.5, config.gridLevel) as [number, number]) : null;
  };
  const showArea = async (s: AreaScope, area: Leaderboard['area']) => {
    if (!area?.id) return;
    setFollow(false);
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
        const at = live.current.here ?? cm.current?.centerCell();
        if (!at) return;
        where = at;
      }
      api.leaderboard(scope, period, where, token, ctrl.signal).then(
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
  }, [boardOpen, liveWorld, scope, period, areaKey, token, pickedId]);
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
      api.areas(areaScope, period, view, have, ctrl.signal).then(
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
  }, [areaScope, period, areaScope === 'country' ? 0 : mapMoves]);
  // Draw them: the one showing on the board stands out, and each is filled with the color of the
  // team holding the most pixels there.
  useEffect(() => {
    const m = cm.current;
    if (!m) return;
    if (!areaScope) return m.setAreas(null);
    const data = areaData?.scope === areaScope ? areaData : null;
    const scores = data?.scores ?? {};
    const mine = myArea[areaScope]?.id;
    const selected = pickedId ?? mine;
    const props = (id: string, name: string, size: number): AreaProps => ({
      id,
      name,
      fill: leaderFill(scores[id]),
      mine: id === mine,
      selected: id === selected,
      size,
    });
    const features: AreaFeature[] =
      areaScope === 'country'
        ? (countries ?? []).map((c) => ({ type: 'Feature', geometry: c.geometry, properties: props(c.properties.id, c.properties.name, c.properties.size) }))
        : (data?.areas ?? []).flatMap((a) => {
            const o = outlines.current.get(`${areaScope}:${a.id}`);
            const [w, s, e, n] = a.bbox;
            return o ? [{ type: 'Feature' as const, geometry: o.outline, properties: props(a.id, a.name, (e - w) * (n - s)) }] : [];
          });
    m.setAreas(features);
  }, [areaScope, areaData, countries, pickedId, myArea]);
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

  const shownBoard: Leaderboard | null = liveWorld
    ? world && { ...world, you: me ? { rank: me.owned ? me.rank : null, value: me.owned } : undefined }
    : board?.key === boardKey
      ? board.board
      : null;
  const shownState: BoardState = liveWorld ? (world ? 'ready' : 'loading') : boardState;
  // The world tab: the map shows the whole world, in the color of the team winning it.
  const worldOpen = boardOpen && scope === 'world';
  const worldTint = worldOpen && shownBoard?.scope === 'world' ? leaderFill(shownBoard.teams) || null : null;
  const wasWorld = useRef(false);
  useEffect(() => {
    const m = cm.current;
    if (worldOpen) {
      setFollow(false);
      m?.fitWorld(hereLngLat());
    } else if (!(wasWorld.current && m?.leaveWorld(boardOpen)) && !boardOpen) {
      // The panel's gone: the map's center back mid screen (see CanvasMap.fitArea).
      m?.unpad();
    }
    wasWorld.current = worldOpen;
  }, [worldOpen, boardOpen]);
  useEffect(() => {
    cm.current?.setWorldTint(worldTint);
  }, [worldTint]);

  // ---- time-lapse ----
  const startReplay = async () => {
    const m = cm.current;
    if (!m) return;
    if (zoom < LIVE_MIN_ZOOM - 1.5) return say('Zoom in closer to replay an area.');
    try {
      const { edits, truncated } = await api.edits(m.visibleCells());
      if (!edits.length) return say('Nothing has been drawn here yet.');
      setPanel(null);
      setFollow(false);
      const plan = planReplay(edits);
      m.startReplay(plan);
      setReplay({ plan, truncated, pos: 0, playing: true });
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
    const tick = (now: number) => {
      const dt = now - last;
      last = now;
      setReplay((r) => {
        if (!r || !r.playing) return r;
        const pos = Math.min(r.plan.total, r.pos + dt);
        return { ...r, pos, playing: pos < r.plan.total };
      });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [replay?.playing, replay?.plan]);
  const replayCount = replay ? replay.plan.countAt(replay.pos) : 0;
  useEffect(() => {
    if (replay) cm.current?.showReplay(replay.pos);
  }, [replay?.pos, replay?.plan]);

  // ---- tapping the map: which team holds a pixel (never who drew it) ----
  function handleCellClick(cell: Cell, z: number) {
    const { me, replay } = live.current;
    const m = cm.current;
    if (!m || replay || z < LIVE_MIN_ZOOM) return;
    const p = m.getPixel(cell.x, cell.y);
    if (!getToken()) return say(p ? `Team ${TEAM_NAMES[p.team]}` : 'Not drawn yet. Sign up to draw it by going there.');
    if (!p) return say('Not drawn yet. Go here while drawing to make it yours.');
    say(p.team === me?.team ? `Team ${TEAM_NAMES[p.team]} (your team)` : `Team ${TEAM_NAMES[p.team]}`);
  }

  const goHome = () => {
    askForCompass();
    if (geo.status === 'ok' && cm.current) {
      setFollow(true);
      cm.current.flyTo(geo.lng, geo.lat);
    } else if (geo.status === 'denied' || geo.status === 'unavailable') setPanel({ kind: 'location' });
    else say(hereError || 'Still finding your location…');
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
    if (!drawing || !follow) cm.current?.follow(lng, lat);
  };
  const simHere = () => {
    const c = cm.current?.center();
    if (c) updateSim(c);
  };

  // ---- status line ----
  let status: { text: string; action?: () => void } | null = null;
  if (token && config && !replay) {
    const help = () => setPanel({ kind: 'location' });
    if (geo.status === 'denied') status = { text: 'Location is off. Tap to turn it on', action: help };
    else if (geo.status === 'unavailable') status = { text: 'Can’t find your location. Tap for help', action: help };
    else if (!connected && drawing) status = { text: 'No connection. Keep going: your route is saved and drawn in when you’re back online' };
    else if (!connected) status = { text: 'Connecting…' };
    else if (geo.status !== 'ok') status = { text: 'Finding your location…' };
    else if (hereError) status = { text: devEnabled ? `${hereError} Try “Simulate location”.` : hereError };
    else if (drawing && note) status = { text: note };
    else if (drawing && !follow) status = { text: 'Back to you', action: goHome };
  }
  // A rough fix (Wi-Fi on a laptop) is worth knowing about, but not worth a banner.
  const roughFix = geo.status === 'ok' && !geo.simulated && geo.accuracy > 60 ? Math.round(geo.accuracy) : null;
  const pixelMeters = config && geo.status === 'ok' ? Math.round(cellSizeMeters(geo.lat, config.gridLevel)) : null;
  const replayEdit = replay && replayCount > 0 ? replay.plan.edits[replayCount - 1] : replay?.plan.edits[0];

  if (outdated) {
    return (
      <div className="fatal">
        <Logo size={28} />
        <p>This version of Colorland is out of date.</p>
        <p className="small muted">
          Update it from the App Store to keep playing. Your account and everything you’ve drawn stay as they are.
        </p>
        {outdated.storeUrl && (
          <a className="primary update-link" href={outdated.storeUrl} target="_blank" rel="noopener">
            Open the App Store
          </a>
        )}
      </div>
    );
  }

  if (configError) {
    return (
      <div className="fatal">
        <Logo size={28} />
        <p>Connecting to the Colorland server…</p>
        <p className="small muted">
          {playedAtHome
            ? 'It may still be starting. Keep the Colorland window open on the computer running the game.'
            : 'Check that you’re online. Trying again…'}
        </p>
      </div>
    );
  }

  return (
    <div className={`app${drawing ? ' is-drawing' : ''}${tour && !tourChrome ? ' touring' : ''}`}>
      <div ref={mapEl} className="map" />

      <header className="topbar">
        <div className="brand">
          <Logo />
          <span>Colorland</span>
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
              {me.account && !me.account.hasPassword && !me.account.logins.length && (
                <span className="nudge-dot" title="Set a password to play on your other devices" />
              )}
              <span className="me-name hide-md">{me.username}</span>
              <span className="me-count" title="Pixels you hold">{me.owned.toLocaleString()}</span>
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
            {pixelMeters !== null && zoom >= SCALE_MIN_ZOOM && (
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
              <button className={`icon-btn locate${drawing && follow ? ' following' : ''}`} onClick={goHome} aria-label="Go to where you are" title="Go to where you are">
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
                setReplay((r) => r && { ...r, playing: !r.playing, pos: !r.playing && r.pos >= r.plan.total ? 0 : r.pos })
              }
            >
              {replay.playing ? <IconPause /> : <IconPlay />}
            </button>
            <div className="replay-track">
              <input
                type="range"
                min={0}
                max={Math.ceil(replay.plan.total)}
                value={Math.round(replay.pos)}
                aria-label="Time-lapse position"
                onChange={(e) => setReplay((r) => r && { ...r, pos: Number(e.target.value), playing: false })}
              />
              <div className="replay-meta">
                <span>{replayEdit ? new Date(replayEdit[3]).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : ''}</span>
                <span>
                  {replayCount.toLocaleString()} / {replay.plan.edits.length.toLocaleString()} edits{replay.truncated ? ' (latest only)' : ''}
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
              <span className="muted">Make a free account to join a team and color the map wherever you go.</span>
              {world && <TeamScore teams={world.teams} />}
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
        ) : (
          <>
            {!drawing && resumable && (
              <div className="keep-open resume" role="status">
                <IconWalk />
                <span>
                  <b>Drawing stopped</b> when Colorland closed {awayText(Math.max(1, Math.round((Date.now() - resumable.at) / 1000)))} ago
                  {resumable.walk.painted || resumable.walk.meters
                    ? ` (${plural(resumable.walk.painted, 'pixel')} · ${formatDistance(resumable.walk.meters)} so far)`
                    : ''}
                  . Carry on with this trip?
                </span>
                <button className="resume-btn" onClick={() => startDrawing(resumable)}>
                  Resume
                </button>
                <button
                  className="keep-open-close"
                  onClick={() => {
                    setResumable(null);
                    clearTrip();
                    stopRecording();
                  }}
                  aria-label="Dismiss"
                >
                  <IconClose />
                </button>
              </div>
            )}
            {drawing &&
              (paused ? (
                <div key={paused.id} className="keep-open paused" role="alert">
                  <IconAlert />
                  <span>
                    <b>Drawing paused</b> for {awayText(paused.seconds)} while Colorland was in the background. Keep it
                    open to draw your whole route.
                  </span>
                  <button className="keep-open-close" onClick={() => setPaused(null)} aria-label="Dismiss">
                    <IconClose />
                  </button>
                </div>
              ) : (
                <div className="keep-open" role="note">
                  {inBackground ? <IconWalk /> : <IconAlert />}
                  {inBackground ? (
                    <span>
                      <b>Put your phone away</b> if you like: Colorland keeps drawing with the screen locked, until you tap Stop.
                    </span>
                  ) : (
                    <span>
                      <b>Keep Colorland open</b> with the screen on. Drawing pauses if you switch apps or lock your phone.
                    </span>
                  )}
                </div>
              ))}
            <div className={`draw-bar${drawing ? ' on' : ''}`}>
              <div className="draw-info">
                {me ? (
                  <span className="draw-team">
                    <span className={`team-chip ${me.team}`} aria-hidden />
                    {drawing ? (
                      <span>
                        <b>Drawing</b> · Team {TEAM_NAMES[me.team]}
                      </span>
                    ) : (
                      <b>Team {TEAM_NAMES[me.team]}</b>
                    )}
                  </span>
                ) : (
                  <span className="muted">Loading…</span>
                )}
                {drawing ? (
                  <span className="draw-stats" aria-live="polite">
                    <b>{plural(walk.painted, 'pixel')}</b> · <b>{formatDistance(walk.meters)}</b>
                    {walk.loops > 0 && (
                      <>
                        {' '}
                        · <b>{plural(walk.loops, 'loop')}</b>
                      </>
                    )}
                  </span>
                ) : (
                  world && <TeamScore teams={world.teams} />
                )}
              </div>
              {drawing ? (
                <button className="draw-btn stop" onClick={() => stopDrawing()}>
                  <IconStop />
                  Stop
                </button>
              ) : (
                <button className={`draw-btn start ${me?.team ?? ''}`} onClick={() => startDrawing()} disabled={!me}>
                  <IconWalk />
                  Start drawing
                </button>
              )}
            </div>
          </>
        )}
      </div>

      {devEnabled && token && !replay && (
        <DevPanel
          active={!!sim}
          onToggle={(on) => (on ? simHere() : updateSim(null))}
          onHere={simHere}
          onStep={simStep}
          cell={here}
          hint={config?.devLocationAllowed ? 'Testing tool: only on the computer running the game' : 'Testing tool: only for your account'}
        />
      )}

      {boardOpen && (
        <LeaderboardPanel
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
      {panel?.kind === 'location' && (
        <LocationHelp
          status={geo.status === 'unavailable' ? 'unavailable' : 'denied'}
          onRetry={retryLocation}
          onClose={() => setPanel(null)}
        />
      )}
      {panel?.kind === 'profile' && (
        <ProfilePanel
          username={panel.username}
          me={me}
          token={token}
          players={world?.players}
          onClose={() => setPanel(null)}
          onSignOut={signOut}
          onDeleted={() => {
            signOut();
            say('Your account was deleted.', 'ok');
          }}
          signIn={config?.signIn ?? null}
          onAccount={(account) => setMe((m) => m && { ...m, account })}
          onTutorial={() => me && startTour(me.team)}
          onOpenPlayer={(u) => setPanel({ kind: 'profile', username: u })}
          say={say}
        />
      )}

      {tour && config && (
        <Tutorial
          team={tour}
          map={cm.current}
          level={config.gridLevel}
          where={() => {
            const g = live.current.geo;
            return g.status === 'ok' ? { lng: g.lng, lat: g.lat } : null;
          }}
          onChrome={setTourChrome}
          onFinish={finishTour}
        />
      )}

      {resetLink && (
        <ResetPassword
          link={resetLink}
          onClose={() => setResetLink(null)}
          onDone={(r) => {
            if (token) signOut(); // this device's session ended with the reset, or was someone else's
            setResetLink(null);
            setToken(r.token);
            setTok(r.token);
            setJoin(null);
            say(`Password changed. You're logged in as ${r.username}.`, 'ok');
          }}
        />
      )}

      {!token && config && join && !resetLink && (
        <Onboarding
          key={join}
          initialMode={join}
          signIn={config.signIn}
          onClose={closeJoin}
          onDone={(r, created) => {
            setToken(r.token);
            setTok(r.token);
            setJoin(null);
            if (created) startTour(r.team);
          }}
        />
      )}
    </div>
  );
}
