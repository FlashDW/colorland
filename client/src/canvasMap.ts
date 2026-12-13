/**
 * Imperative MapLibre wrapper that renders the Colorland map:
 *   basemap → white "wash" → overview raster tiles (zoomed out) → live vector pixels (zoomed in)
 *   → grid lines → area borders → you (your position, and the square your trail covers).
 *   (Area fills, for the open leaderboard, sit under the overview so pixels stay true to color.)
 */
import {
  setWorkerUrl,
  Map as MLMap,
  type GeoJSONSource,
  type RasterTileSource,
  type StyleSpecification,
} from 'maplibre-gl';
import { CHUNK_SIZE, cellRing, chunkKey, colorToHex, gridToLngLat, lngLatToCell, type Cell } from '../../shared/grid';
import { TEAMS, TEAM_COLORS, teamOfCode, type ChunkRuns, type EditTuple, type ServerConfig, type Team } from '../../shared/protocol';
import { CHUNK_PIXELS, applyRuns as writeRuns, chunkRects } from '../../shared/runs';
import { api } from './api';
// MapLibre 6 ships its worker as a separate ES module; let Vite bundle it.
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';

setWorkerUrl(workerUrl);

/** The heat map shows where people draw while pixels are too small to see, fading out by this zoom. */
const HEAT_MAX_ZOOM = 15;
/** Below this map zoom the map is drawn from server-rendered overview tiles only. */
export const LIVE_MIN_ZOOM = 13.5;
const GRID_MIN_ZOOM = 16.5;
/** Your trail's square is outlined from this zoom on (MapLibre world = 512·2^z px; a level-21 cell is 2^(z-12) px). */
const BRUSH_MIN_ZOOM = 15.5;
/** The zoom the map shows you at (a city block or two across). */
const HOME_ZOOM = 17.5;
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

async function loadStyle(): Promise<string | StyleSpecification> {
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
  pending: number[][] | null;
  /** Its drawn pixels as a few rectangles (see chunkRects), until it changes. */
  features: GeoJSON.Feature[] | null;
}

export class CanvasMap {
  map!: MLMap;
  private level: number;
  private chunks = new Map<string, ChunkState>();
  private loading = new Map<string, AbortController>();
  private visible: string[] = [];
  private renderQueued = false;
  private me: MePosition | null = null;
  private overviewVersion = Date.now();
  private pendingOverview = false;
  private ready = false;
  private destroyed = false;

  constructor(
    private container: HTMLElement,
    private cfg: ServerConfig,
    private ev: CanvasMapEvents,
  ) {
    this.level = cfg.gridLevel;
  }

  /** Drop all loaded pixels and fetch the visible ones again (after a reconnect). */
  reload() {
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

  async init(center?: [number, number], zoom?: number) {
    const style = await loadStyle();
    if (this.destroyed) return;
    this.map = new MLMap({
      container: this.container,
      style,
      center: center ?? [10, 30],
      zoom: zoom ?? 1.6,
      maxZoom: this.level - 1.5, // one pixel ≈ 180 screen px at max zoom
      attributionControl: { compact: true },
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
      fadeDuration: 0,
      renderWorldCopies: false, // one world: keeps chunk maths simple at the antimeridian
    });
    this.map.touchZoomRotate.disableRotation();
    this.map.keyboard.disableRotation();
    await new Promise<void>((res) => this.map.once('load', () => res()));
    if (this.destroyed) return;
    this.addLayers();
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
    this.map.on('click', (e) => {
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
    if (this.pendingFly) this.flyTo(...this.pendingFly);
    this.pendingFly = null;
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
        'heatmap-intensity': ['interpolate', ['linear'], ['zoom'], 0, 1, 9, 1.3, 14, 1.8],
        'heatmap-radius': ['interpolate', ['linear'], ['zoom'], 0, 14, 9, 24, 14, 34],
        'heatmap-opacity': ['interpolate', ['linear'], ['zoom'], 12, 0.85, HEAT_MAX_ZOOM, 0],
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
    return `${location.origin}/tiles/{z}/{x}/{y}.png?v=${this.overviewVersion}`;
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
      for (const r of state.pending ?? []) writeRuns(teams, r);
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
    if (!state || !writeRuns(state.teams, update.runs)) return;
    state.pending?.push(update.runs);
    state.features = null;
    this.queueRender();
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
        state.features ??= this.chunkFeatures(k, state.teams);
        for (const f of state.features) features.push(f);
      }
      (this.map.getSource('pixels') as GeoJSONSource).setData(fc(features));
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

  /** Shows a whole area, leaving room for the panel that covers part of the map. */
  fitArea([w, s, e, n]: [number, number, number, number], maxZoom: number) {
    if (!this.ready) return;
    const phone = window.innerWidth <= 720;
    const padding = phone
      ? { top: 80, bottom: Math.round(window.innerHeight * 0.56) + 16, left: 24, right: 24 }
      : { top: 90, bottom: 150, left: 60, right: 400 };
    this.map.fitBounds([[w, s], [e, n]], { padding, maxZoom, duration: 900 });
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
  private replayState = new Map<number, GeoJSON.Feature>();
  private replayShown = 0;
  private replayEdits: EditTuple[] = [];
  private replayTarget = 0;
  private replayTimer = 0;
  private replayDrawnAt = 0;

  startReplay(edits: EditTuple[]) {
    if (!this.ready) return;
    this.replayEdits = edits;
    this.replayState.clear();
    this.replayShown = 0;
    for (const id of ['pixels', 'overview', 'heat']) this.map.setLayoutProperty(id, 'visibility', 'none');
    this.map.setLayoutProperty('replay', 'visibility', 'visible');
    this.drawReplay(0);
  }

  /**
   * Show the map as it was after the first `count` changes. Redraws are spaced out (about 20 a
   * second, fewer for very busy areas) so long replays stay smooth on phones.
   */
  showReplay(count: number) {
    if (!this.ready) return;
    this.replayTarget = count;
    if (this.replayTimer) return;
    const interval = Math.min(400, Math.max(50, this.replayState.size / 40));
    const wait = Math.max(0, this.replayDrawnAt + interval - performance.now());
    this.replayTimer = window.setTimeout(() => {
      this.replayTimer = 0;
      this.drawReplay(this.replayTarget);
    }, wait);
  }

  private drawReplay(count: number) {
    if (count < this.replayShown) {
      this.replayState.clear();
      this.replayShown = 0;
    }
    for (let i = this.replayShown; i < count; i++) {
      const [x, y, color] = this.replayEdits[i];
      this.replayState.set(y * 2 ** this.level + x, {
        type: 'Feature',
        properties: { c: colorToHex(color) },
        geometry: { type: 'Polygon', coordinates: [cellRing(x, y, this.level)] },
      });
    }
    this.replayShown = count;
    this.replayDrawnAt = performance.now();
    (this.map.getSource('replay') as GeoJSONSource).setData(fc([...this.replayState.values()]));
  }

  endReplay() {
    if (!this.ready) return;
    clearTimeout(this.replayTimer);
    this.replayTimer = 0;
    for (const id of ['pixels', 'overview', 'heat']) this.map.setLayoutProperty(id, 'visibility', 'visible');
    this.map.setLayoutProperty('replay', 'visibility', 'none');
    (this.map.getSource('replay') as GeoJSONSource).setData(fc());
    this.replayEdits = [];
    this.replayState.clear();
  }

  center(): { lat: number; lng: number } {
    const c = this.map.getCenter();
    return { lat: c.lat, lng: c.lng };
  }

  destroy() {
    this.destroyed = true;
    for (const c of this.loading.values()) c.abort();
    this.map?.remove();
  }
}
