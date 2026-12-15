/**
 * Imperative MapLibre wrapper that renders the Colorland map:
 *   basemap → white "wash" → overview raster tiles (zoomed out) → live vector pixels (zoomed in)
 *   → grid lines → area borders → you (your position, and the square your trail covers).
 *   (Area fills, for the open leaderboard, sit under the overview so pixels stay true to color.)
 */
import {
  setWorkerUrl,
  LngLat,
  Map as MLMap,
  type ExpressionSpecification,
  type GeoJSONSource,
  type MapSourceDataEvent,
  type RasterTileSource,
  type StyleSpecification,
} from 'maplibre-gl';
import { CHUNK_SIZE, MAX_LAT, cellRing, chunkKey, colorToHex, gridToLngLat, lngLatToCell, type Cell } from '../../shared/grid';
import { TEAMS, TEAM_CODE, TEAM_COLORS, teamOfCode, type ChunkRuns, type FillEvent, type ServerConfig, type Team } from '../../shared/protocol';
import { FILL_SETTLE_MS, type ReplayFill, type ReplayPlan } from '../../shared/replay';
import { CHUNK_PIXELS, applyRuns as writeRuns, chunkRects, clearRuns } from '../../shared/runs';
import { api } from './api';
import { buttonAt, settlePage } from './pageFix';
import { FX_FADE, FX_HOLD, FillFx, type FxRegion, type ReplayFx } from './fillFx';
// MapLibre 6 ships its worker as a separate ES module; let Vite bundle it.
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import { SERVER } from './native';
import { startupMark } from './startupLog';

setWorkerUrl(workerUrl);

/** A live update to a chunk's team codes: pixels drawn, and any no longer drawn. */
const writeUpdate = (teams: Uint8Array, u: ChunkRuns) => writeRuns(teams, u.runs) && (!u.cleared || clearRuns(teams, u.cleared));

/** The heat map shows where people draw while pixels are too small to see, fading out by this zoom. */
const HEAT_MAX_ZOOM = 11;
/** Below this map zoom the map is drawn from server-rendered overview tiles only. */
export const LIVE_MIN_ZOOM = 13.5;
const GRID_MIN_ZOOM = 16.5;
/** Your trail's square is outlined from this zoom on (MapLibre world = 512·2^z px; a level-21 cell is 2^(z-12) px). */
const BRUSH_MIN_ZOOM = 15.5;
/** The zoom the map shows you at (a city block or two across). */
const HOME_ZOOM = 17.5;
/** As far out as the map goes: a globe about 115 px across. */
const MIN_ZOOM = -0.5;
/** From here in, the globe has flattened into the flat map (MapLibre's 'globe' projection). */
const FLAT_ZOOM = 12;
/** The trail highlight shows from this zoom on. */
const TRAIL_MIN_ZOOM = 11;
/** The trail highlight's width (CSS pixels) by zoom: about a quarter of a pixel's width, within limits. */
const trailWidth = (extra: number): ExpressionSpecification => [
  'interpolate', ['exponential', 1.6], ['zoom'],
  TRAIL_MIN_ZOOM, 1.4 + extra, 14, 2.4 + extra, 16, 4 + extra, 18, 7 + extra, 21, 14 + extra,
];
const MAX_LIVE_CHUNKS = 64;
/** While flying in from far away, the live pixels (loaded up front) are drawn from this zoom on. */
const FLY_PIXELS_MIN_ZOOM = 12; // a cell is one screen pixel here

const TEAM_HEX = Object.fromEntries(TEAMS.map((t) => [t, colorToHex(TEAM_COLORS[t])])) as Record<Team, string>;

const DEFAULT_STYLE = 'https://tiles.openfreemap.org/styles/positron';
const BLANK_STYLE: StyleSpecification = {
  version: 8,
  sources: {},
  layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#eceae6' } }],
};

type FC = GeoJSON.FeatureCollection;
const fc = (features: GeoJSON.Feature[] = []): FC => ({ type: 'FeatureCollection', features });

export interface CanvasMapEvents {
  /** A click or tap on the map (not on an area of the open leaderboard). */
  onCellClick: (cell: Cell, zoom: number) => void;
  onZoom: (zoom: number) => void;
  onVisibleChunks: (keys: string[]) => void;
  /** A click or tap on an area drawn for the open leaderboard. */
  onAreaClick?: (id: string) => void;
  /** The map stopped moving (for loading what the new view needs). */
  onMoveEnd?: () => void;
  /** The player moved the map themselves (so it should stop following them). */
  onUserMove?: () => void;
}

/** Properties of an area drawn on the map (see setAreas). */
export interface AreaProps {
  id: string;
  name: string;
  /** Team color to fill it with ('' for none). */
  fill: string;
  /** Your own area / the one whose leaderboard is showing. */
  mine: boolean;
  selected: boolean;
  /** Bounding-box size, so a click picks the smallest area under it. */
  size: number;
}

/** Where you are, as shown on the map. */
export interface MePosition {
  lat: number;
  lng: number;
  /** Metres (0: exact, e.g. a simulated location). */
  accuracy: number;
  team: Team;
  drawing: boolean;
  /** Which way you are facing (the compass), in degrees clockwise from north (null: not known). */
  heading: number | null;
}

/**
 * The picture that shows which way you face, pointing up (north) before it is turned: a soft dark
 * beam, which shows on every team's color, your own included.
 */
function headingImage() {
  const size = 200, c = size / 2, r = 96;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const g = canvas.getContext('2d')!;
  const beam = g.createRadialGradient(c, c, 12, c, c, r);
  beam.addColorStop(0, 'rgba(17,17,24,0.6)');
  beam.addColorStop(0.5, 'rgba(17,17,24,0.3)');
  beam.addColorStop(1, 'rgba(17,17,24,0)');
  g.fillStyle = beam;
  g.beginPath();
  g.moveTo(c, c);
  g.arc(c, c, r, -Math.PI / 2 - 0.5, -Math.PI / 2 + 0.5);
  g.closePath();
  g.fill();
  return g.getImageData(0, 0, size, size);
}

async function loadStyle(): Promise<StyleSpecification> {
  const url = (import.meta.env.VITE_MAP_STYLE as string | undefined) ?? DEFAULT_STYLE;
  if (url === 'blank') return BLANK_STYLE;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 6000);
    const r = await fetch(url, { signal: ctrl.signal });
    clearTimeout(t);
    if (!r.ok) throw new Error(String(r.status));
    return (await r.json()) as StyleSpecification;
  } catch {
    console.warn('[colorland] basemap style unavailable, using blank map');
    return BLANK_STYLE;
  }
}

/** A circle of `meters` around a point, as a polygon (for the accuracy of your position). */
function circle(lng: number, lat: number, meters: number, steps = 40): GeoJSON.Polygon {
  const ring: [number, number][] = [];
  const dLat = meters / 111_320;
  const dLng = dLat / Math.max(0.01, Math.cos((lat * Math.PI) / 180));
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * 2 * Math.PI;
    ring.push([lng + dLng * Math.cos(a), lat + dLat * Math.sin(a)]);
  }
  return { type: 'Polygon', coordinates: [ring] };
}

/** A chunk on the map: each pixel's team code (0: not drawn), row by row. */
interface ChunkState {
  teams: Uint8Array;
  /** While it loads: the live updates that came meanwhile, applied again on top of what loads. */
  pending: ChunkRuns[] | null;
  /** Its drawn pixels as a few rectangles (see chunkRects), until it changes. */
  features: GeoJSON.Feature[] | null;
  /**
   * While a loop floods in: what its pixels show meanwhile (code + 1; 0: as they are), so they
   * appear as the flood reaches them rather than all at once. `heldCount` of them are set.
   */
  held?: Uint8Array | null;
  heldCount?: number;
}

/** Map sources a flood can wait on to be drawn (see afterDrawn). */
type DrawnSource = 'pixels' | 'replay' | 'overview';

/** A loop flooding in on the map (see fill). */
interface LiveFill {
  spans: number[];
  step: number;
  code: number;
  big: boolean;
  /** Big loops: its last pixels have been filled in ('fillDone'). */
  done: boolean;
  /** The flood has reached everywhere. */
  flooded: boolean;
  /** Some of its pixels are in loaded chunks (else the map shows it from overview tiles). */
  held: boolean;
  /** Zoomed out: overview tiles with all of it have been drawn. */
  tilesDrawn: boolean;
  /** Lets the flood fade (the map shows the pixels underneath now). */
  settle: () => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Big loops' pixels keep showing filled in at most this long while the server fills them in. */
const BIG_FILL_WAIT_MS = 60_000;
/**
 * The longest a flood stays waiting for the map to show its pixels underneath: drawn from loaded
 * pixels; zoomed out, from overview tiles (refreshed a few seconds after a change); big loops there.
 */
const FX_WAIT_PIXELS = 2500;
const FX_WAIT_TILES = 6000;
const FX_WAIT_BIG_TILES = 20_000;

/** A chunk's pixels as shown: with the held ones' looks (see ChunkState.held). */
function shown(teams: Uint8Array, held: Uint8Array) {
  const out = teams.slice();
  for (let i = 0; i < held.length; i++) if (held[i]) out[i] = held[i] - 1;
  return out;
}

const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

export class CanvasMap {
  map!: MLMap;
  private level: number;
  private chunks = new Map<string, ChunkState>();
  private loading = new Map<string, AbortController>();
  private visible: string[] = [];
  private renderQueued = false;
  private me: MePosition | null = null;
  private trail: number[][] | null = null;
  private overviewVersion = Date.now();
  private pendingOverview = false;
  private ready = false;
  private destroyed = false;
  private fx: FillFx | null = null;
  private liveFills = new Map<number, LiveFill>();

  constructor(
    private container: HTMLElement,
    private cfg: ServerConfig,
    private ev: CanvasMapEvents,
  ) {
    this.level = cfg.gridLevel;
  }

  /** Drop all loaded pixels and fetch the visible ones again (after a reconnect). */
  reload() {
    for (const f of this.liveFills.values()) clearTimeout(f.timer);
    this.liveFills.clear();
    this.fx?.clear();
    for (const c of this.loading.values()) c.abort();
    this.loading.clear();
    this.chunks.clear();
    this.heatArea = null;
    this.visible = [];
    if (!this.ready) return;
    this.bumpOverview();
    (this.map.getSource('overview') as RasterTileSource).setTiles([this.tileUrl()]);
    this.queueRender();
    this.updateViewport();
  }

  /**
   * The map's resolution when the build sets one (VITE_MAP_PIXEL_RATIO). Only the iPhone simulator
   * check on GitHub does: drawing the globe at the phone's full resolution (3 pixels per point) is
   * more than the simulator's graphics can take on GitHub's virtual Macs. Otherwise, the screen's.
   */
  private static readonly PIXEL_RATIO = Number(import.meta.env.VITE_MAP_PIXEL_RATIO) || undefined;

  async init(center?: [number, number], zoom?: number) {
    const style = await loadStyle();
    startupMark(style === BLANK_STYLE ? 'map style not reached (blank map)' : 'map style loaded');
    if (this.destroyed) return;
    this.map = new MLMap({
      container: this.container,
      // A globe zoomed out, flattening into the usual flat map by zoom 12 (MapLibre's 'globe'),
      // in space (the .map background).
      style: { ...style, projection: { type: 'globe' } },
      transformConstrain: (lngLat, zoom) => this.constrain(lngLat, zoom),
      center: center ?? [10, 30],
      zoom: zoom ?? 1.6,
      minZoom: MIN_ZOOM,
      maxZoom: this.level - 1.5, // one pixel ≈ 180 screen px at max zoom
      attributionControl: { compact: true },
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
      fadeDuration: 0,
      renderWorldCopies: false, // one world: keeps chunk maths simple at the antimeridian
      ...(CanvasMap.PIXEL_RATIO && { pixelRatio: CanvasMap.PIXEL_RATIO }),
    });
    this.map.touchZoomRotate.disableRotation();
    this.map.keyboard.disableRotation();
    await new Promise<void>((res) => this.map.once('load', () => res()));
    startupMark('map loaded');
    this.map.once('idle', () => startupMark('map drawn'));
    if (this.destroyed) return;
    this.addLayers();
    this.fx = new FillFx(this.map, this.level);
    this.fx.onTop = (g) => this.clearDot(g);
    this.ready = true;
    this.map.on('moveend', () => {
      this.updateViewport();
      this.ev.onMoveEnd?.();
    });
    // Keep the heat map's detail in step while zooming or flying (it only refetches when the block
    // size changes or the view leaves the area it already has).
    let heatTimer: ReturnType<typeof setTimeout> | null = null;
    this.map.on('move', () => {
      heatTimer ??= setTimeout(() => {
        heatTimer = null;
        if (!this.destroyed) this.updateHeat();
      }, 400);
    });
    this.map.on('zoom', () => this.ev.onZoom(this.map.getZoom()));
    // Dragging the map (not zooming it) stops it following you.
    this.map.on('dragstart', () => this.ev.onUserMove?.());
    // Moving the map yourself on the world tab: leaving it then keeps your view (see leaveWorld).
    this.map.on('movestart', (e) => {
      if (e.originalEvent) this.beforeWorld = null;
    });
    this.map.on('click', (e) => {
      // A tap meant for one of the game's buttons that reached the map instead (the page had
      // shifted on the phone; see pageFix.ts): press the button, and put the page back.
      const tap = e.originalEvent;
      const meant = tap && 'clientX' in tap ? buttonAt(tap.clientX, tap.clientY) : null;
      if (meant) {
        console.warn('[colorland] a tap meant for a button reached the map; putting the page back in place');
        settlePage();
        if (meant.tagName === 'INPUT') meant.focus();
        else meant.click();
        return;
      }
      const area = this.areaAt(e.point);
      if (area && this.ev.onAreaClick) return this.ev.onAreaClick(area);
      this.ev.onCellClick(lngLatToCell(e.lngLat.lng, e.lngLat.lat, this.level), this.map.getZoom());
    });
    this.map.on('mousemove', (e) => {
      this.map.getCanvas().style.cursor = this.hasAreas && this.areaAt(e.point) ? 'pointer' : '';
    });
    this.updateViewport();
    this.ev.onZoom(this.map.getZoom());
    this.setMe(this.me);
    this.setTrail(this.trail);
    if (this.pendingFly) this.flyTo(...this.pendingFly);
    this.pendingFly = null;
  }

  /**
   * Where the map may look. MapLibre's own rule, with one world and no copies of it, would keep
   * the globe turned to longitude 0 while the flat world is narrower than the screen: instead the
   * globe turns freely, and once flat the world never leaves a gap at its edges.
   */
  private constrain(lngLat: LngLat, zoom: number): { center: LngLat; zoom: number } {
    const max = this.map?.getMaxZoom() ?? this.level - 1.5;
    zoom = Math.max(MIN_ZOOM, Math.min(max, zoom));
    if (zoom < FLAT_ZOOM) {
      const lng = ((((lngLat.lng + 180) % 360) + 360) % 360) - 180;
      return { center: new LngLat(lng, Math.max(-MAX_LAT, Math.min(MAX_LAT, lngLat.lat))), zoom };
    }
    const { w, h } = this.screen();
    const size = 512 * 2 ** zoom;
    let [x, y] = toWorldPx(lngLat.lng, lngLat.lat, size);
    // The center is drawn mid-way between the map's padding (see fitArea), not mid screen.
    const pad = this.padding();
    const cx = pad.left + (w - pad.left - pad.right) / 2;
    const cy = pad.top + (h - pad.top - pad.bottom) / 2;
    const keep = (v: number, before: number, after: number) => Math.max(before, Math.min(size - after, v));
    x = keep(x, cx, w - cx);
    y = keep(y, cy, h - cy);
    return { center: new LngLat(...fromWorldPx(x, y, size)), zoom };
  }

  /** The map's padding (see fitArea), every side a number. */
  private padding(): Pad {
    const p = this.map?.getPadding();
    return { top: p?.top ?? 0, bottom: p?.bottom ?? 0, left: p?.left ?? 0, right: p?.right ?? 0 };
  }

  private screen() {
    return { w: this.container.clientWidth || 512, h: this.container.clientHeight || 512 };
  }

  /** The part of the screen the leaderboard panel and the bars leave free. */
  private panelPadding() {
    return window.innerWidth <= 720
      ? { top: 80, bottom: Math.round(window.innerHeight * 0.56) + 16, left: 24, right: 24 }
      : { top: 90, bottom: 150, left: 60, right: 400 };
  }

  private addLayers() {
    const m = this.map;
    const world = cellRing(0, 0, this.level, 2 ** this.level, 2 ** this.level);
    m.addSource('wash', { type: 'geojson', data: fc([{ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [world] } }]) });
    m.addLayer({
      id: 'wash',
      type: 'fill',
      source: 'wash',
      paint: {
        'fill-color': '#ffffff',
        'fill-antialias': false,
        'fill-opacity': ['interpolate', ['linear'], ['zoom'], 3, 0.05, 12, 0.3, 16, 0.45, 19, 0.5],
      },
    });
    // The whole world in the color of the team winning it (the world leaderboard: setWorldTint).
    m.addSource('world-tint', { type: 'geojson', data: fc([{ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [world] } }]) });
    m.addLayer({
      id: 'world-tint',
      type: 'fill',
      source: 'world-tint',
      paint: {
        'fill-color': '#ffffff',
        'fill-opacity': 0,
        'fill-opacity-transition': { duration: 700, delay: 0 },
        'fill-color-transition': { duration: 700, delay: 0 },
        'fill-antialias': false,
      },
    });
    // Under the overview tiles: where the pixels are big enough to see, they draw over the glow.
    m.addSource('heat', { type: 'geojson', data: fc() });
    m.addLayer({
      id: 'heat',
      type: 'heatmap',
      source: 'heat',
      maxzoom: HEAT_MAX_ZOOM,
      paint: {
        // n = drawn pixels in the block (blocks are ~10 screen px, so they hold more when zoomed
        // out). Weighted by log n: a lone pixel is a soft yellow glow, a few dozen go orange-red,
        // only hundreds go purple.
        'heatmap-weight': ['interpolate', ['linear'], ['ln', ['get', 'n']], 0, 0.3, Math.log(1000), 1.35],
        // Wide and strong on the globe, where a whole city is a few screen pixels, so play shows from
        // across the world; faded out by HEAT_MAX_ZOOM, where the pixels themselves show.
        'heatmap-intensity': ['interpolate', ['linear'], ['zoom'], 0, 1.7, 6, 1.4, 9, 1.3],
        'heatmap-radius': ['interpolate', ['linear'], ['zoom'], 0, 22, 4, 30, 9, 28, HEAT_MAX_ZOOM, 32],
        'heatmap-opacity': ['interpolate', ['linear'], ['zoom'], 7.5, 0.9, HEAT_MAX_ZOOM, 0],
        'heatmap-color': [
          'interpolate', ['linear'], ['heatmap-density'],
          0, 'rgba(255, 214, 53, 0)',
          0.12, 'rgba(255, 214, 53, 0.55)',
          0.35, 'rgba(255, 143, 0, 0.75)',
          0.65, 'rgba(229, 57, 53, 0.85)',
          1, 'rgba(142, 36, 170, 0.85)',
        ],
      },
    });
    // Areas of the open leaderboard, filled with the color of the team holding the most there.
    m.addSource('areas', { type: 'geojson', data: fc() });
    m.addLayer({
      id: 'areas-fill',
      type: 'fill',
      source: 'areas',
      layout: { 'fill-sort-key': ['-', 0, ['get', 'size']] }, // smaller areas on top of bigger ones
      paint: {
        'fill-color': ['case', ['!=', ['get', 'fill'], ''], ['get', 'fill'], '#111111'],
        'fill-opacity': ['case', ['!=', ['get', 'fill'], ''], ['case', ['get', 'selected'], 0.42, 0.26], ['get', 'selected'], 0.06, 0.01],
        'fill-antialias': false,
      },
    });
    m.addSource('overview', {
      type: 'raster',
      tiles: [this.tileUrl()],
      tileSize: 256,
      minzoom: 0,
      maxzoom: this.cfg.overviewMaxZoom,
    });
    m.addLayer({
      id: 'overview',
      type: 'raster',
      source: 'overview',
      paint: { 'raster-resampling': 'nearest', 'raster-fade-duration': 0 },
    });
    m.addSource('pixels', { type: 'geojson', data: fc(), buffer: 0, tolerance: 0 });
    m.addLayer({
      id: 'pixels',
      type: 'fill',
      source: 'pixels',
      minzoom: LIVE_MIN_ZOOM,
      paint: { 'fill-color': ['get', 'c'], 'fill-antialias': false },
    });
    m.addSource('grid', { type: 'geojson', data: fc() });
    m.addLayer({
      id: 'grid',
      type: 'line',
      source: 'grid',
      minzoom: GRID_MIN_ZOOM,
      paint: {
        'line-color': '#000000',
        'line-opacity': ['interpolate', ['linear'], ['zoom'], GRID_MIN_ZOOM, 0, 18, 0.07, 20, 0.1],
        'line-width': 1,
      },
    });
    // Their borders: the area whose leaderboard is showing stands out.
    m.addLayer({
      id: 'areas-line',
      type: 'line',
      source: 'areas',
      layout: { 'line-join': 'round' },
      paint: {
        'line-color': '#111111',
        'line-opacity': ['case', ['get', 'selected'], 0.85, ['get', 'mine'], 0.55, 0.32],
        'line-width': ['case', ['get', 'selected'], 2.5, ['get', 'mine'], 1.8, 1],
      },
    });
    m.addSource('replay', { type: 'geojson', data: fc(), buffer: 0, tolerance: 0 });
    m.addLayer({
      id: 'replay',
      type: 'fill',
      source: 'replay',
      layout: { visibility: 'none' },
      paint: { 'fill-color': ['get', 'c'], 'fill-antialias': false },
    });
    // This trip's trail since the last loop closed, through the middle of its pixels: a white line
    // with a dark edge, so the loop you are making shows on your team's own color too.
    m.addSource('trail', { type: 'geojson', data: fc() });
    m.addLayer({
      id: 'trail-edge',
      type: 'line',
      source: 'trail',
      minzoom: TRAIL_MIN_ZOOM,
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: { 'line-color': '#111111', 'line-opacity': 0.45, 'line-width': trailWidth(2.5) },
    });
    m.addLayer({
      id: 'trail',
      type: 'line',
      source: 'trail',
      minzoom: TRAIL_MIN_ZOOM,
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: { 'line-color': '#ffffff', 'line-opacity': 0.95, 'line-width': trailWidth(0) },
    });
    // You: how precise your location is, the pixel you are on, which way you face, and a dot.
    m.addSource('me', { type: 'geojson', data: fc() });
    if (!m.hasImage('heading')) m.addImage('heading', headingImage(), { pixelRatio: 2 });
    m.addLayer({
      id: 'me-accuracy',
      type: 'fill',
      source: 'me',
      filter: ['==', ['get', 'k'], 'accuracy'],
      paint: { 'fill-color': ['get', 'c'], 'fill-opacity': 0.12 },
    });
    m.addLayer({
      id: 'me-brush-halo',
      type: 'line',
      source: 'me',
      filter: ['==', ['get', 'k'], 'brush'],
      minzoom: BRUSH_MIN_ZOOM,
      paint: { 'line-color': '#ffffff', 'line-width': 5 },
    });
    m.addLayer({
      id: 'me-brush',
      type: 'line',
      source: 'me',
      filter: ['==', ['get', 'k'], 'brush'],
      minzoom: BRUSH_MIN_ZOOM,
      paint: { 'line-color': '#111111', 'line-width': 2, 'line-dasharray': ['case', ['get', 'drawing'], ['literal', [1, 0]], ['literal', [2, 1.5]]] },
    });
    m.addLayer({
      id: 'me-heading',
      type: 'symbol',
      source: 'me',
      filter: ['==', ['get', 'k'], 'heading'],
      // Only once the globe has flattened into the map (on a tilted globe it looks wrong), fading in.
      minzoom: FLAT_ZOOM,
      paint: { 'icon-opacity': ['interpolate', ['linear'], ['zoom'], FLAT_ZOOM, 0, FLAT_ZOOM + 1, 1] },
      layout: {
        'icon-image': 'heading',
        'icon-rotate': ['get', 'heading'],
        'icon-rotation-alignment': 'map',
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
      },
    });
    // A dark ring around the dot, so it stands out on your own team's color too.
    m.addLayer({
      id: 'me-dot-halo',
      type: 'circle',
      source: 'me',
      filter: ['==', ['get', 'k'], 'dot'],
      paint: { 'circle-radius': ['case', ['get', 'drawing'], 13.5, 11.5], 'circle-color': '#111111', 'circle-opacity': 0.55, 'circle-blur': 0.15 },
    });
    m.addLayer({
      id: 'me-dot',
      type: 'circle',
      source: 'me',
      filter: ['==', ['get', 'k'], 'dot'],
      paint: {
        'circle-radius': ['case', ['get', 'drawing'], 9, 7],
        'circle-color': ['get', 'c'],
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 3,
      },
    });
  }

  private tileUrl() {
    return `${SERVER || location.origin}/tiles/{z}/{x}/{y}.png?v=${this.overviewVersion}`;
  }

  /** A fresh cache-busting value: never reused, even across server restarts or page loads. */
  private bumpOverview() {
    this.overviewVersion = Math.max(this.overviewVersion + 1, Date.now());
  }

  /** The server tells us when overview tiles changed; reload only while they're on screen. */
  refreshOverview() {
    if (this.ready && this.map.getZoom() < HEAT_MAX_ZOOM) this.updateHeat(true);
    else this.heatArea = null; // reload when zooming back out
    this.pendingOverview = true;
    this.maybeReloadOverview();
  }

  private maybeReloadOverview() {
    if (!this.ready || !this.pendingOverview || this.map.getZoom() >= LIVE_MIN_ZOOM) return;
    this.pendingOverview = false;
    this.bumpOverview();
    (this.map.getSource('overview') as RasterTileSource).setTiles([this.tileUrl()]);
    this.drawnSoon('overview');
  }

  // ---------- heat map ----------
  private heatArea: { level: number; x0: number; y0: number; x1: number; y1: number } | null = null;
  private heatCtrl: AbortController | null = null;

  /** Loads pixel counts for the view (plus a screen of margin) at a block size that suits the zoom. */
  private updateHeat(force = false) {
    if (!this.ready) return;
    const z = this.map.getZoom();
    if (z >= HEAT_MAX_ZOOM) return; // invisible up here; refreshed when zooming back out
    // Blocks of roughly 10 screen pixels: a level-k block is 512·2^(z-k) px wide.
    const level = Math.max(4, Math.min(this.level - 3, Math.round(z + 5.5)));
    const max = 2 ** this.level - 1;
    const clamp = (v: number) => Math.max(0, Math.min(max, v));
    const b = this.map.getBounds();
    const nw = lngLatToCell(b.getWest(), b.getNorth(), this.level);
    const se = lngLatToCell(b.getEast(), b.getSouth(), this.level);
    // A globe turned to show the antimeridian: all the way round.
    const lngs = b.getEast() - b.getWest();
    if (lngs >= 360 || lngs < 0 || b.getWest() < -180 || b.getEast() > 180) [nw.x, se.x] = [0, max];
    const a = this.heatArea;
    if (!force && a && a.level === level && clamp(nw.x) >= a.x0 && clamp(nw.y) >= a.y0 && clamp(se.x) <= a.x1 && clamp(se.y) <= a.y1) {
      return;
    }
    const w = se.x - nw.x;
    const h = se.y - nw.y;
    const area = { level, x0: clamp(nw.x - w), y0: clamp(nw.y - h), x1: clamp(se.x + w), y1: clamp(se.y + h) };
    this.heatArea = area;
    this.heatCtrl?.abort();
    const ctrl = new AbortController();
    this.heatCtrl = ctrl;
    api.heat(level, area, ctrl.signal).then(
      ({ cells }) => {
        if (ctrl.signal.aborted || !this.ready) return;
        const features: GeoJSON.Feature[] = [];
        for (let i = 0; i < cells.length; i += 3) {
          features.push({
            type: 'Feature',
            properties: { n: cells[i + 2] },
            // (x, y) is the middle of the block's pixels, so the spot is right at any zoom.
            geometry: { type: 'Point', coordinates: gridToLngLat(cells[i] + 0.5, cells[i + 1] + 0.5, this.level) },
          });
        }
        (this.map.getSource('heat') as GeoJSONSource).setData(fc(features));
      },
      () => {
        if (this.heatArea === area) this.heatArea = null; // try again on the next move
      },
    );
  }

  // ---------- live pixel chunks ----------
  private updateViewport() {
    if (!this.ready) return;
    const z = this.map.getZoom();
    this.maybeReloadOverview();
    this.updateHeat();
    this.updateGrid(z);
    if (z < LIVE_MIN_ZOOM) {
      this.setVisible(this.flyChunks ?? []);
      return;
    }
    const b = this.map.getBounds();
    const nw = lngLatToCell(b.getWest(), b.getNorth(), this.level);
    const se = lngLatToCell(b.getEast(), b.getSouth(), this.level);
    const keys: string[] = [];
    for (let cy = Math.floor(nw.y / CHUNK_SIZE); cy <= Math.floor(se.y / CHUNK_SIZE); cy++) {
      for (let cx = Math.floor(nw.x / CHUNK_SIZE); cx <= Math.floor(se.x / CHUNK_SIZE); cx++) {
        keys.push(chunkKey(cx, cy));
      }
    }
    this.setVisible(keys.length > MAX_LIVE_CHUNKS ? [] : keys);
  }

  private setVisible(keys: string[]) {
    const wanted = new Set(keys);
    for (const [k, ctrl] of this.loading) {
      if (!wanted.has(k)) {
        ctrl.abort();
        this.loading.delete(k);
        this.chunks.delete(k);
      }
    }
    // Drop chunks that scrolled away: we unsubscribe from them, so they would go stale.
    for (const k of this.chunks.keys()) if (!wanted.has(k)) this.chunks.delete(k);
    this.visible = keys;
    this.ev.onVisibleChunks(keys);
    for (const k of keys) if (!this.chunks.has(k)) this.loadChunk(k);
    this.queueRender();
  }

  private async loadChunk(key: string) {
    const [cx, cy] = key.split(':').map(Number);
    const ctrl = new AbortController();
    this.loading.set(key, ctrl);
    const state: ChunkState = { teams: new Uint8Array(CHUNK_PIXELS), pending: [], features: null };
    this.chunks.set(key, state); // live updates arriving meanwhile are kept
    try {
      const { runs } = await api.chunk(cx, cy, ctrl.signal);
      if (this.loading.get(key) !== ctrl) return;
      // What loaded, then the changes since (they come in order, so the newest wins).
      const teams = new Uint8Array(CHUNK_PIXELS);
      writeRuns(teams, runs);
      for (const u of state.pending ?? []) writeUpdate(teams, u);
      state.teams = teams;
      state.pending = null;
      state.features = null;
      this.queueRender();
    } catch {
      if (this.loading.get(key) === ctrl) this.chunks.delete(key); // retried on next move
    } finally {
      if (this.loading.get(key) === ctrl) this.loading.delete(key);
    }
  }

  private localIndex(x: number, y: number) {
    return (y % CHUNK_SIZE) * CHUNK_SIZE + (x % CHUNK_SIZE);
  }

  private chunkFor(x: number, y: number) {
    return this.chunks.get(chunkKey(Math.floor(x / CHUNK_SIZE), Math.floor(y / CHUNK_SIZE)));
  }

  /** Pixels that changed, live from the server (for chunks on screen). */
  applyRuns(update: ChunkRuns) {
    const state = this.chunks.get(chunkKey(update.cx, update.cy));
    if (!state || !writeUpdate(state.teams, update)) return;
    state.pending?.push(update);
    state.features = null;
    this.queueRender();
  }

  // ---------- loops flooding in ----------
  /**
   * A loop was filled (this comes just before its pixels): flood it in, from where it closed.
   * Its pixels keep their old look until the flood reaches them; a big loop's show filled in
   * meanwhile, while the server fills them in for real ('fillDone').
   */
  fill(ev: FillEvent) {
    if (!this.ready || !this.fx || this.replayPlan || document.hidden || reducedMotion()) return;
    const fx = this.fx;
    const f: LiveFill = {
      spans: ev.spans,
      step: ev.step,
      code: TEAM_CODE[ev.team],
      big: ev.big,
      done: !ev.big,
      flooded: false,
      held: false,
      tilesDrawn: false,
      settle: () => {},
      timer: 0 as never,
    };
    f.held = this.hold(f, 'old');
    const played = fx.play(
      { spans: ev.spans, step: ev.step, origin: [ev.at[0] + 0.5, ev.at[1] + 0.5], color: TEAM_HEX[ev.team] },
      ev.mine && ev.count ? `+${ev.count.toLocaleString()}` : undefined,
      f.held ? FX_WAIT_PIXELS : ev.big ? FX_WAIT_BIG_TILES : FX_WAIT_TILES,
    );
    if (!played) {
      if (f.held) this.hold(f, 'release');
      return;
    }
    f.settle = () => fx.settle(played.handle);
    this.liveFills.set(ev.id, f);
    if (!f.held && f.done) this.waitForTiles(f);
    f.timer = setTimeout(() => {
      f.flooded = true;
      if (!f.held) {
        // Zoomed out: it fades once overview tiles with all of it are on screen.
        if (f.done && f.tilesDrawn) f.settle();
        if (f.done) this.liveFills.delete(ev.id);
        else f.timer = setTimeout(() => this.endFill(ev.id), BIG_FILL_WAIT_MS);
        return;
      }
      // Its pixels show as they really are (a huge loop is only roughly known here: never held),
      // or filled in for now; the flood fades once the map has drawn them.
      const changed = f.done || f.step > 1 ? this.endFill(ev.id) : this.hold(f, 'filled');
      if (changed) this.afterDrawn('pixels', f.settle);
      else f.settle();
      if (!f.done && f.step === 1) f.timer = setTimeout(() => this.endFill(ev.id), BIG_FILL_WAIT_MS);
    }, played.ms);
  }

  /** Zoomed out: lets a flood fade once the next overview tiles (made after it) are drawn. */
  private waitForTiles(f: LiveFill) {
    this.afterDrawn('overview', () => {
      f.tilesDrawn = true;
      if (f.flooded) f.settle();
    });
  }

  /**
   * Calls back once a source's latest data is on screen: loaded, then drawn (or after a while, so
   * a busy or hidden map never keeps a flood waiting).
   */
  private afterDrawn(source: DrawnSource, cb: () => void) {
    const list = this.drawWaiters.get(source);
    if (list) list.push(cb);
    else this.drawWaiters.set(source, [cb]);
    if (source === 'pixels') this.queueRender();
  }
  private drawWaiters = new Map<DrawnSource, (() => void)[]>();

  /** After a source's setData: calls back what was waiting for it to be drawn. */
  private drawnSoon(source: DrawnSource) {
    const waiters = this.drawWaiters.get(source);
    if (!waiters?.length) return;
    this.drawWaiters.delete(source);
    const m = this.map;
    let fired = false;
    const fire = () => {
      if (fired) return;
      fired = true;
      m.off('sourcedata', loaded);
      clearTimeout(timer);
      for (const w of waiters) w();
    };
    const loaded = (e: MapSourceDataEvent) => {
      if (e.sourceId !== source || !m.isSourceLoaded(source)) return;
      m.off('sourcedata', loaded);
      m.once('render', fire);
      m.triggerRepaint();
    };
    m.on('sourcedata', loaded);
    const timer = setTimeout(fire, 1500);
  }

  /** A big loop has been filled in all the way. */
  fillDone(id: number) {
    const f = this.liveFills.get(id);
    if (!f) return;
    f.done = true;
    if (!f.held) {
      this.liveFills.delete(id);
      clearTimeout(f.timer);
      this.waitForTiles(f);
    } else if (f.flooded) this.endFill(id);
  }

  private endFill(id: number) {
    const f = this.liveFills.get(id);
    if (!f) return false;
    clearTimeout(f.timer);
    this.liveFills.delete(id);
    return this.hold(f, 'release');
  }

  /**
   * Holds a fill's pixels (in loaded chunks) at their old look, shows them filled, or lets go.
   * Whether any loaded pixels were affected.
   */
  private hold(f: LiveFill, how: 'old' | 'filled' | 'release') {
    const { spans, step } = f;
    const touched = new Set<ChunkState>();
    for (let k = 0; k < spans.length; k += 3) {
      const x0 = spans[k + 1], x1 = spans[k + 2];
      for (let y = spans[k]; y < spans[k] + step; y++) {
        for (let cx = Math.floor(x0 / CHUNK_SIZE); cx <= Math.floor(x1 / CHUNK_SIZE); cx++) {
          const state = this.chunks.get(chunkKey(cx, Math.floor(y / CHUNK_SIZE)));
          if (!state || state.pending) continue; // not loaded (yet)
          if (how === 'release' && !state.held) continue;
          const held = (state.held ??= new Uint8Array(CHUNK_PIXELS));
          let count = state.heldCount ?? 0;
          const row = (y % CHUNK_SIZE) * CHUNK_SIZE;
          const from = Math.max(x0, cx * CHUNK_SIZE) - cx * CHUNK_SIZE;
          const to = Math.min(x1, cx * CHUNK_SIZE + CHUNK_SIZE - 1) - cx * CHUNK_SIZE;
          for (let i = row + from; i <= row + to; i++) {
            if (how === 'release') {
              if (held[i]) count--;
              held[i] = 0;
            } else if (how === 'filled') {
              if (!held[i]) count++;
              held[i] = f.code + 1;
            } else if (!held[i]) {
              held[i] = state.teams[i] + 1;
              count++;
            }
          }
          state.heldCount = count;
          touched.add(state);
        }
      }
    }
    for (const state of touched) {
      if (!state.heldCount) state.held = null;
      state.features = null;
    }
    if (touched.size) this.queueRender();
    return touched.size > 0;
  }

  /** The team holding a cell, if anyone has drawn it (and it is loaded). */
  getPixel(x: number, y: number): { team: Team } | undefined {
    const code = this.chunkFor(x, y)?.teams[this.localIndex(x, y)];
    const team = code ? teamOfCode(code) : undefined;
    return team ? { team } : undefined;
  }

  /** A chunk's pixels as GeoJSON: one rectangle per stretch of alike pixels, not one square each. */
  private chunkFeatures(key: string, teams: Uint8Array): GeoJSON.Feature[] {
    const [cx, cy] = key.split(':').map(Number);
    return chunkRects(teams).map(([x, y, w, h, code]) => ({
      type: 'Feature',
      properties: { c: TEAM_HEX[teamOfCode(code)!] ?? '#888888' },
      geometry: { type: 'Polygon', coordinates: [cellRing(cx * CHUNK_SIZE + x, cy * CHUNK_SIZE + y, this.level, w, h)] },
    }));
  }

  private queueRender() {
    if (this.renderQueued) return;
    this.renderQueued = true;
    requestAnimationFrame(() => {
      this.renderQueued = false;
      if (!this.ready) return;
      const features: GeoJSON.Feature[] = [];
      for (const k of this.visible) {
        const state = this.chunks.get(k);
        if (!state) continue;
        state.features ??= this.chunkFeatures(k, state.held ? shown(state.teams, state.held) : state.teams);
        for (const f of state.features) features.push(f);
      }
      (this.map.getSource('pixels') as GeoJSONSource).setData(fc(features));
      this.drawnSoon('pixels');
    });
  }

  // ---------- grid, you ----------
  private updateGrid(z: number) {
    const src = this.map.getSource('grid') as GeoJSONSource;
    if (z < GRID_MIN_ZOOM) return src.setData(fc());
    const b = this.map.getBounds();
    const nw = lngLatToCell(b.getWest(), b.getNorth(), this.level);
    const se = lngLatToCell(b.getEast(), b.getSouth(), this.level);
    if ((se.x - nw.x) + (se.y - nw.y) > 1200) return src.setData(fc());
    const [west, north] = gridToLngLat(nw.x, nw.y, this.level);
    const [east, south] = gridToLngLat(se.x + 1, se.y + 1, this.level);
    const lines: GeoJSON.Position[][] = [];
    for (let x = nw.x; x <= se.x + 1; x++) {
      const lng = gridToLngLat(x, 0, this.level)[0];
      lines.push([[lng, north], [lng, south]]);
    }
    for (let y = nw.y; y <= se.y + 1; y++) {
      const lat = gridToLngLat(0, y, this.level)[1];
      lines.push([[west, lat], [east, lat]]);
    }
    src.setData(fc([{ type: 'Feature', properties: {}, geometry: { type: 'MultiLineString', coordinates: lines } }]));
  }

  /**
   * Highlights the trail you are drawing (null: none): its stretches, each the pixels it went through
   * in order, as x, y, x, y…
   */
  setTrail(stretches: number[][] | null) {
    this.trail = stretches;
    if (!this.ready) return;
    const lines: [number, number][][] = [];
    for (const s of stretches ?? []) {
      if (s.length < 4) continue; // a single pixel: you are standing on it
      const line: [number, number][] = [];
      for (let i = 0; i < s.length; i += 2) line.push(this.cellToLngLat(s[i] + 0.5, s[i + 1] + 0.5));
      lines.push(line);
    }
    (this.map.getSource('trail') as GeoJSONSource).setData(
      fc(lines.length ? [{ type: 'Feature', properties: {}, geometry: { type: 'MultiLineString', coordinates: lines } }] : []),
    );
  }

  /** Shows where you are (null: hidden). */
  setMe(me: MePosition | null) {
    this.me = me;
    if (!this.ready) return;
    const features: GeoJSON.Feature[] = [];
    if (me) {
      const c = TEAM_HEX[me.team];
      const props = { c, drawing: me.drawing };
      if (me.accuracy > 8) features.push({ type: 'Feature', properties: { ...props, k: 'accuracy' }, geometry: circle(me.lng, me.lat, me.accuracy) });
      const cell = lngLatToCell(me.lng, me.lat, this.level);
      features.push({ type: 'Feature', properties: { ...props, k: 'brush' }, geometry: { type: 'Polygon', coordinates: [cellRing(cell.x, cell.y, this.level)] } });
      const at: GeoJSON.Point = { type: 'Point', coordinates: [me.lng, me.lat] };
      if (me.heading !== null) features.push({ type: 'Feature', properties: { ...props, k: 'heading', heading: me.heading }, geometry: at });
      features.push({ type: 'Feature', properties: { ...props, k: 'dot' }, geometry: at });
    }
    (this.map.getSource('me') as GeoJSONSource).setData(fc(features));
  }

  /**
   * Floods never hide your dot: they leave a hole just its size (its dark ring included), where
   * the map's own dot shows.
   */
  private clearDot(g: CanvasRenderingContext2D) {
    const me = this.me;
    if (!me) return;
    const { x, y } = this.map.project([me.lng, me.lat]);
    g.globalCompositeOperation = 'destination-out';
    g.beginPath();
    g.arc(x, y, (me.drawing ? 13.5 : 11.5) + 1, 0, Math.PI * 2);
    g.fill();
    g.globalCompositeOperation = 'source-over';
  }

  /** Keeps you in the middle of the map (while drawing), without changing the zoom. */
  follow(lng: number, lat: number) {
    if (!this.ready) return;
    this.map.easeTo({ center: [lng, lat], duration: 600 });
  }

  private pendingFly: [number, number, number] | null = null;

  /** The zoom the map shows you at. */
  homeZoom() {
    return Math.min(this.level - 2.5, HOME_ZOOM);
  }

  flyTo(lng: number, lat: number, zoom = this.homeZoom()) {
    if (!this.ready) {
      this.pendingFly = [lng, lat, zoom]; // performed once the map has loaded
      return;
    }
    const target = Math.max(zoom, Math.min(this.map.getZoom(), this.level - 1.5));
    if (target - this.map.getZoom() > 1.5) this.prepareFlyIn(lngLatToCell(lng, lat, this.level));
    this.map.flyTo({ center: [lng, lat], zoom: target, speed: 1.6, essential: true });
  }

  /** Chunks around the destination of a fly-in, shown while flying (null otherwise). */
  private flyChunks: string[] | null = null;

  /**
   * While flying in, the map stretches zoomed-out overview tiles until sharper ones load, so one
   * drawn pixel can briefly look kilometres wide. So the overview is hidden during the flight,
   * and instead the real pixels around the destination are loaded up front and drawn at their true
   * size as soon as they are big enough to see.
   */
  private prepareFlyIn(cell: Cell) {
    const m = this.map;
    const last = 2 ** this.level / CHUNK_SIZE - 1;
    const cx = Math.floor(cell.x / CHUNK_SIZE), cy = Math.floor(cell.y / CHUNK_SIZE);
    const keys: string[] = [];
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        const x = cx + dx, y = cy + dy;
        if (x >= 0 && y >= 0 && x <= last && y <= last) keys.push(chunkKey(x, y));
      }
    this.flyChunks = keys;
    this.setVisible(keys);
    m.setLayerZoomRange('pixels', FLY_PIXELS_MIN_ZOOM, 24);
    m.setPaintProperty('overview', 'raster-opacity', 0);
    let shown = false;
    const show = () => {
      if (shown || this.destroyed) return;
      shown = true;
      m.setPaintProperty('overview', 'raster-opacity', 1);
    };
    m.once('moveend', () => {
      if (this.destroyed) return;
      this.flyChunks = null;
      m.setLayerZoomRange('pixels', LIVE_MIN_ZOOM, 24);
      this.updateViewport(); // drops the fly-in chunks if the flight stopped while zoomed out
      m.once('idle', show); // the sharp overview tiles have loaded
      setTimeout(show, 2500);
    });
  }

  private hasAreas = false;

  /** Draws the areas of the open leaderboard (null: none). */
  setAreas(areas: GeoJSON.Feature<GeoJSON.Polygon | GeoJSON.MultiPolygon, AreaProps>[] | null) {
    if (!this.ready) return;
    this.hasAreas = !!areas?.length;
    (this.map.getSource('areas') as GeoJSONSource).setData(fc(areas ?? []));
    if (!this.hasAreas) this.map.getCanvas().style.cursor = '';
  }

  /** The id of the smallest area drawn at a screen point. */
  private areaAt(point: { x: number; y: number }): string | null {
    if (!this.hasAreas) return null;
    const hits = this.map.queryRenderedFeatures([point.x, point.y], { layers: ['areas-fill'] });
    const best = hits.sort((a, b) => (a.properties.size as number) - (b.properties.size as number))[0];
    return best ? String(best.properties.id) : null;
  }

  /** The map's view as [west, south, east, north]. */
  viewBounds(): [number, number, number, number] {
    const b = this.map.getBounds();
    return [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
  }

  /**
   * Fits an area into the part of the screen the leaderboard panel leaves free. The map keeps that
   * padding (its center drawn mid free area) until unpad, so the globe on the world tab can sit
   * wholly above the panel on a phone.
   */
  fitArea([w, s, e, n]: [number, number, number, number], maxZoom: number) {
    if (!this.ready) return;
    this.map.fitBounds([[w, s], [e, n]], { padding: this.panelPadding(), absolutePadding: true, maxZoom, duration: 900 });
  }

  /** The view before the world tab zoomed out, to go back to (until you move the map yourself). */
  private beforeWorld: { center: [number, number]; zoom: number; padding: Pad } | null = null;

  /**
   * Zooms out to the whole globe, turned toward `toward` (where you are), in the part of the screen
   * the leaderboard panel leaves free.
   */
  fitWorld(toward: [number, number] | null) {
    if (!this.ready) return;
    this.beforeWorld ??= { center: this.map.getCenter().toArray(), zoom: this.map.getZoom(), padding: this.padding() };
    const [lng, lat] = toward ?? this.map.getCenter().toArray();
    const { w, h } = this.screen();
    const padding = this.panelPadding();
    const free = Math.min(w - padding.left - padding.right, h - padding.top - padding.bottom);
    // Seen from the camera, `c` px from the globe's near side, a globe of radius R looks only
    // r = c·R / √(c² + 2cR) wide: so R for the r that fills the free part.
    const r = Math.max(30, free * 0.47);
    const c = (0.5 * h) / Math.tan((this.map.getVerticalFieldOfView() * Math.PI) / 360);
    const radius = (r * r + r * Math.sqrt(r * r + c * c)) / c;
    // MapLibre's globe is 512·2^zoom / (π·cos lat) px across, lat being the latitude in the middle.
    const cos = Math.cos((Math.min(85, Math.abs(lat)) * Math.PI) / 180);
    const zoom = Math.max(MIN_ZOOM, Math.log2((2 * radius * Math.PI * cos) / 512));
    this.map.flyTo({ center: [lng, lat], zoom, bearing: 0, padding, duration: 1200, essential: true });
  }

  /**
   * Leaving the world tab: flies back to the view from before it (without the panel's room once the
   * panel is closed). False if there is none to go back to (you moved the map yourself).
   */
  leaveWorld(panelOpen: boolean) {
    const back = this.beforeWorld;
    this.beforeWorld = null;
    if (!this.ready || !back) return false;
    let { center, padding } = back;
    if (!panelOpen && back.zoom >= FLAT_ZOOM) {
      // The same view without the panel's room: centered on what was mid screen.
      const { w, h } = this.screen();
      const size = 512 * 2 ** back.zoom;
      const [x, y] = toWorldPx(center[0], center[1], size);
      const p = back.padding;
      center = fromWorldPx(x + w / 2 - (p.left + (w - p.left - p.right) / 2), y + h / 2 - (p.top + (h - p.top - p.bottom) / 2), size);
    }
    // (Zoomed out to the globe, the view just comes back to the middle of the screen.)
    if (!panelOpen) padding = NO_PAD;
    const [lng, lat] = center;
    if (back.zoom - this.map.getZoom() > 1.5) this.prepareFlyIn(lngLatToCell(lng, lat, this.level));
    this.map.flyTo({ center, zoom: back.zoom, padding, duration: 1200, essential: true });
    return true;
  }

  /** Back to the map's center mid screen once the panel is gone, keeping the view where it can. */
  unpad() {
    if (!this.ready) return;
    const p = this.padding();
    if (!p.top && !p.bottom && !p.left && !p.right) return;
    const { w, h } = this.screen();
    const mid = this.map.unproject([w / 2, h / 2]);
    const back = this.map.project(mid);
    // The middle of the screen is on the map: center it there, which keeps the view (all but a
    // few pixels of perspective on the globe). Off the globe (the world tab on a phone), the globe
    // slides to the middle instead.
    if (Math.hypot(back.x - w / 2, back.y - h / 2) < 2) this.map.jumpTo({ center: mid, padding: NO_PAD });
    else this.map.easeTo({ padding: NO_PAD, duration: 450 });
  }

  private worldTint: string | null = null;

  /** Tints the whole world in a team's color (null: none), fading in and out. */
  setWorldTint(color: string | null) {
    if (!this.ready || color === this.worldTint) return;
    const m = this.map;
    if (color) m.setPaintProperty('world-tint', 'fill-color', color);
    m.setPaintProperty('world-tint', 'fill-opacity', color ? 0.32 : 0);
    this.worldTint = color;
  }

  /** Cell rectangle currently on screen (for time-lapse requests). */
  visibleCells() {
    const b = this.map.getBounds();
    const nw = lngLatToCell(b.getWest(), b.getNorth(), this.level);
    const se = lngLatToCell(b.getEast(), b.getSouth(), this.level);
    return { x0: nw.x, y0: nw.y, x1: se.x, y1: se.y };
  }

  centerCell(): Cell {
    const c = this.map.getCenter();
    return lngLatToCell(c.lng, c.lat, this.level);
  }

  // ---------- time-lapse replay ----------
  private replayPlan: ReplayPlan | null = null;
  /** Each replay chunk's pixels as palette codes (see replayColors), and its rectangles. */
  private replayChunks = new Map<string, { codes: Uint8Array; features: GeoJSON.Feature[] | null }>();
  /** Colors in the replay: palette code - 1 → hex (up to 7, which chunkRects can tell apart). */
  private replayColors: string[] = [];
  private replayCodes = new Map<number, number>();
  private replayRegions = new Map<ReplayFill, FxRegion>();
  private replayShown = 0;
  private replayTarget = 0;
  private replayTimer = 0;
  private replayDrawnAt = 0;
  private replayClock = 0;
  /** Fills whose pixels the replay layer has drawn, with the time-lapse's clock then. */
  private replayDrawn = new Map<ReplayFill, number>();

  startReplay(plan: ReplayPlan) {
    if (!this.ready) return;
    for (const id of [...this.liveFills.keys()]) this.endFill(id);
    this.fx?.clear();
    this.replayPlan = plan;
    this.replayChunks.clear();
    this.replayColors = [];
    this.replayCodes.clear();
    this.replayRegions.clear();
    for (const f of plan.fills) {
      this.replayRegions.set(f, { spans: f.spans.flat(), step: 1, origin: f.origin, color: colorToHex(f.color) });
    }
    this.replayShown = 0;
    this.replayClock = 0;
    this.replayDrawn.clear();
    for (const id of ['pixels', 'overview', 'heat', 'trail', 'trail-edge']) this.map.setLayoutProperty(id, 'visibility', 'none');
    this.map.setLayoutProperty('replay', 'visibility', 'visible');
    this.drawReplay(0);
  }

  /**
   * The fills flooding in (or settling) at a moment of the time-lapse: each stays until the replay
   * layer has drawn its pixels underneath.
   */
  private replayFx(ms: number): ReplayFx[] {
    const out: ReplayFx[] = [];
    for (const f of this.replayPlan?.fills ?? []) {
      if (f.at > ms) break;
      const drawn = this.replayDrawn.get(f);
      const fadeAt = drawn === undefined ? Infinity : Math.max(f.ms + FX_HOLD, Math.min(f.ms + FILL_SETTLE_MS, drawn - f.at));
      if (ms - f.at < fadeAt + FX_FADE) out.push({ region: this.replayRegions.get(f)!, t: ms - f.at, ms: f.ms, fadeAt });
    }
    return out;
  }

  /**
   * Show the map as it was `ms` into the time-lapse. Trail pixels are redrawn every so often
   * (about 20 times a second, fewer for very busy areas) so long replays stay smooth on phones;
   * fills flood in every frame, and their pixels are drawn as soon as they have.
   */
  showReplay(ms: number) {
    const plan = this.replayPlan;
    if (!this.ready || !plan) return;
    const forward = ms > this.replayClock && ms - this.replayClock < 250;
    this.replayClock = ms;
    this.fx?.setReplay(this.replayFx(ms), forward);
    const count = plan.countAt(ms);
    this.replayTarget = count;
    const filled = plan.fills.some((f) => f.end > this.replayShown && f.end <= count);
    if (filled || count < this.replayShown) {
      clearTimeout(this.replayTimer);
      this.replayTimer = 0;
      return this.drawReplay(count);
    }
    if (this.replayTimer || count === this.replayShown) return;
    let features = 0;
    for (const c of this.replayChunks.values()) features += c.features?.length ?? 0;
    const interval = Math.min(400, Math.max(50, features / 40));
    const wait = Math.max(0, this.replayDrawnAt + interval - performance.now());
    this.replayTimer = window.setTimeout(() => {
      this.replayTimer = 0;
      this.drawReplay(this.replayTarget);
    }, wait);
  }

  private replayCode(color: number) {
    let code = this.replayCodes.get(color);
    if (code === undefined) {
      code = Math.min(7, this.replayColors.length + 1);
      if (code > this.replayColors.length) this.replayColors.push(colorToHex(color));
      this.replayCodes.set(color, code);
    }
    return code;
  }

  private drawReplay(count: number) {
    const plan = this.replayPlan;
    const edits = plan?.edits ?? [];
    if (count < this.replayShown) {
      this.replayChunks.clear();
      this.replayShown = 0;
      for (const f of this.replayDrawn.keys()) if (f.end > count) this.replayDrawn.delete(f);
    }
    for (let i = this.replayShown; i < count; i++) {
      const [x, y, color] = edits[i];
      const key = chunkKey(Math.floor(x / CHUNK_SIZE), Math.floor(y / CHUNK_SIZE));
      let chunk = this.replayChunks.get(key);
      if (!chunk) this.replayChunks.set(key, (chunk = { codes: new Uint8Array(CHUNK_PIXELS), features: null }));
      chunk.codes[this.localIndex(x, y)] = this.replayCode(color);
      chunk.features = null;
    }
    this.replayShown = count;
    this.replayDrawnAt = performance.now();
    const features: GeoJSON.Feature[] = [];
    for (const [key, chunk] of this.replayChunks) {
      if (!chunk.features) {
        const [cx, cy] = key.split(':').map(Number);
        chunk.features = chunkRects(chunk.codes).map(([x, y, w, h, code]) => ({
          type: 'Feature',
          properties: { c: this.replayColors[code - 1] ?? '#888888' },
          geometry: { type: 'Polygon', coordinates: [cellRing(cx * CHUNK_SIZE + x, cy * CHUNK_SIZE + y, this.level, w, h)] },
        }));
      }
      for (const f of chunk.features) features.push(f);
    }
    (this.map.getSource('replay') as GeoJSONSource).setData(fc(features));
    // Fills now drawn can fade once they are on screen.
    const fills = plan?.fills.filter((f) => f.end <= count && !this.replayDrawn.has(f)) ?? [];
    if (fills.length) {
      this.afterDrawn('replay', () => {
        if (this.replayPlan !== plan) return;
        for (const f of fills) if (f.end <= this.replayShown) this.replayDrawn.set(f, this.replayClock);
        this.fx?.setReplay(this.replayFx(this.replayClock), false);
      });
      this.drawnSoon('replay');
    }
  }

  endReplay() {
    if (!this.ready) return;
    clearTimeout(this.replayTimer);
    this.replayTimer = 0;
    this.fx?.clear();
    for (const id of ['pixels', 'overview', 'heat', 'trail', 'trail-edge']) this.map.setLayoutProperty(id, 'visibility', 'visible');
    this.map.setLayoutProperty('replay', 'visibility', 'none');
    (this.map.getSource('replay') as GeoJSONSource).setData(fc());
    this.replayPlan = null;
    this.replayChunks.clear();
    this.replayRegions.clear();
    this.replayDrawn.clear();
  }

  center(): { lat: number; lng: number } {
    const c = this.map.getCenter();
    return { lat: c.lat, lng: c.lng };
  }

  // ---------- the tutorial's demo (see Tutorial.tsx) ----------
  /** Whether the map has loaded and can show things. */
  isReady() {
    return this.ready;
  }

  /** A grid position (in pixels; + 0.5 is a pixel's middle) as [lng, lat]. */
  cellToLngLat(x: number, y: number): [number, number] {
    return gridToLngLat(x, y, this.level) as [number, number];
  }

  /** Where a grid position is on screen (CSS pixels from the map's top left). */
  cellToScreen(x: number, y: number) {
    const p = this.map.project(this.cellToLngLat(x, y));
    return { x: p.x, y: p.y };
  }

  /** Turns the map to show a box of pixels inside the screen less `pad`, north up. */
  showCells(box: { x0: number; y0: number; x1: number; y1: number }, pad: Pad, duration: number) {
    if (!this.ready) return;
    const [w, n] = this.cellToLngLat(box.x0, box.y0);
    const [e, s] = this.cellToLngLat(box.x1 + 1, box.y1 + 1);
    this.map.fitBounds([[w, s], [e, n]], { padding: pad, maxZoom: Math.min(18, this.level - 3), bearing: 0, pitch: 0, duration, essential: true });
  }

  /** The view now, to come back to (see restoreView). */
  view() {
    const c = this.map.getCenter();
    return { center: [c.lng, c.lat] as [number, number], zoom: this.map.getZoom() };
  }

  restoreView(v: { center: [number, number]; zoom: number }) {
    if (this.ready) this.map.flyTo({ center: v.center, zoom: v.zoom, bearing: 0, duration: 1400, essential: true });
  }

  destroy() {
    this.destroyed = true;
    for (const f of this.liveFills.values()) clearTimeout(f.timer);
    this.fx?.destroy();
    for (const c of this.loading.values()) c.abort();
    this.map?.remove();
  }
}

/** Web-mercator pixel position of a place on a world `size` pixels across. */
function toWorldPx(lng: number, lat: number, size: number): [number, number] {
  const sin = Math.sin((Math.max(-MAX_LAT, Math.min(MAX_LAT, lat)) * Math.PI) / 180);
  return [((lng + 180) / 360) * size, (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * size];
}

function fromWorldPx(x: number, y: number, size: number): [number, number] {
  return [(x / size) * 360 - 180, (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / size))) * 180) / Math.PI];
}

export type Pad = { top: number; bottom: number; left: number; right: number };
const NO_PAD: Pad = { top: 0, bottom: 0, left: 0, right: 0 };
