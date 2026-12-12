/**
 * Imperative MapLibre wrapper that renders the Colorland canvas:
 *   basemap → white "canvas wash" → overview raster tiles (zoomed out) →
 *   live vector pixels (zoomed in) → grid lines → area borders → your reach area → feedback.
 *   (Area fills, for the open leaderboard, sit under the overview so pixels stay true to colour.)
 */
import {
  setWorkerUrl,
  Map as MLMap,
  type ExpressionSpecification,
  type GeoJSONSource,
  type RasterTileSource,
  type StyleSpecification,
} from 'maplibre-gl';
import { CHUNK_SIZE, cellRing, chunkKey, colorToHex, gridToLngLat, lngLatToCell, type Cell } from '../../shared/grid';
import { ERASE, ERASED, type CanvasId, type EditTuple, type PixelDTO, type ServerConfig } from '../../shared/protocol';
import { LEVELS } from '../../shared/levels';
import { api } from './api';
// MapLibre 6 ships its worker as a separate ES module; let Vite bundle it.
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';

setWorkerUrl(workerUrl);

/** The heat map shows where people paint while pixels are too small to see, fading out by this zoom. */
const HEAT_MAX_ZOOM = 15;
/** Below this map zoom the canvas is drawn from server-rendered overview tiles only. */
export const LIVE_MIN_ZOOM = 13.5;
/** Painting needs at least this zoom so that taps land on the intended pixel. */
export const PAINT_MIN_ZOOM = 16; // MapLibre world = 512·2^z px, so a level-21 cell is 2^(z-12) px (16 px here)
const GRID_MIN_ZOOM = 16.5;
const MAX_LIVE_CHUNKS = 64;
/** While flying in from far away, the live pixels (loaded up front) are drawn from this zoom on. */
const FLY_PIXELS_MIN_ZOOM = 12; // a cell is one screen pixel here

const DEFAULT_STYLE = 'https://tiles.openfreemap.org/styles/positron';
const BLANK_STYLE: StyleSpecification = {
  version: 8,
  sources: {},
  layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#eceae6' } }],
};

type FC = GeoJSON.FeatureCollection;
const fc = (features: GeoJSON.Feature[] = []): FC => ({ type: 'FeatureCollection', features });

export interface CanvasMapEvents {
  /** A click or tap on a cell you cannot paint right now (out of reach, zoomed out, no location). */
  onCellClick: (cell: Cell, zoom: number) => void;
  /**
   * Paint this cell: a press inside your reach, or a cell crossed while dragging (`dragging`).
   * `stroke` numbers the press or drag it belongs to (one tap or drag is one undo step in a draft).
   */
  onPaintCell: (cell: Cell, dragging: boolean, stroke: number) => void;
  onZoom: (zoom: number) => void;
  onVisibleChunks: (keys: string[]) => void;
  /** With the eyedropper: a click or tap on this cell (anywhere on the map). */
  onPickCell?: (cell: Cell) => void;
  /** A click or tap on an area drawn for the open leaderboard (not on a pixel you can paint). */
  onAreaClick?: (id: string) => void;
  /** The map stopped moving (for loading what the new view needs). */
  onMoveEnd?: () => void;
}

/** Properties of an area drawn on the map (see setAreas). */
/** Free draw's tools: paint with a colour, erase, or pick a colour from the map (eyedropper). */
export type Tool = 'paint' | 'erase' | 'pick';

export interface AreaProps {
  id: string;
  name: string;
  /** Team colour to fill it with ('' for none). */
  fill: string;
  /** Your own area / the one whose leaderboard is showing. */
  mine: boolean;
  selected: boolean;
  /** Bounding-box size, so a click picks the smallest area under it. */
  size: number;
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
    console.warn('[colorland] basemap style unavailable, using blank canvas');
    return BLANK_STYLE;
  }
}

export class CanvasMap {
  map!: MLMap;
  private level: number;
  private chunks = new Map<string, Map<number, PixelDTO>>(); // chunk → (local index → pixel)
  private loading = new Map<string, AbortController>();
  private visible: string[] = [];
  private renderQueued = false;
  private reach: Cell | null = null;
  private color = '#111111';
  private overviewVersion = Date.now();
  private pendingOverview = false;
  private ready = false;
  private destroyed = false;
  private flashTimer = 0;
  /** Your reach (cells either side of yours), which grows with your level. */
  private radius = LEVELS[0].reach;
  private draft: { x: number; y: number; color: string }[] = [];
  private tool: Tool = 'paint';

  constructor(
    private container: HTMLElement,
    private cfg: ServerConfig,
    private ev: CanvasMapEvents,
    private canvas: CanvasId,
  ) {
    this.level = cfg.gridLevel;
  }

  /** Your reach changed (a new level): the square around you is redrawn at its new size. */
  setRadius(radius: number) {
    if (radius === this.radius) return;
    this.radius = radius;
    this.setReach(this.reach);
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

  /** Switch between the free-draw and competition canvases. */
  setCanvas(canvas: CanvasId) {
    if (canvas === this.canvas) return;
    this.canvas = canvas;
    for (const c of this.loading.values()) c.abort();
    this.loading.clear();
    this.chunks.clear();
    this.heatArea = null;
    this.visible = [];
    if (!this.ready) return;
    (this.map.getSource('heat') as GeoJSONSource).setData(fc());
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
    this.bindGestures();
    this.updateViewport();
    this.ev.onZoom(this.map.getZoom());
    this.setReach(this.reach);
    this.setDraft(this.draft);
    if (this.pendingFly) this.flyToCell(...this.pendingFly);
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
        'fill-opacity': ['interpolate', ['linear'], ['zoom'], 3, 0.05, 12, 0.3, 16, 0.5, 19, 0.58],
      },
    });
    // Under the overview tiles: where the pixel art is big enough to see, it draws over the glow.
    m.addSource('heat', { type: 'geojson', data: fc() });
    m.addLayer({
      id: 'heat',
      type: 'heatmap',
      source: 'heat',
      maxzoom: HEAT_MAX_ZOOM,
      paint: {
        // n = painted pixels in the block (blocks are ~10 screen px, so they hold more when zoomed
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
    // Areas of the open leaderboard: filled with the winning team's colour on the competition
    // canvas (nearly invisible otherwise, but still there to be clicked).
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
    // Your draft (Free draw): pixels not painted yet, each with a dashed outline.
    m.addSource('draft', { type: 'geojson', data: fc(), buffer: 0, tolerance: 0 });
    // Pixels to be erased: a white veil with a cross over them.
    m.addLayer({
      id: 'draft-fill',
      type: 'fill',
      source: 'draft',
      paint: { 'fill-color': ['get', 'c'], 'fill-opacity': ['case', ['get', 'erase'], 0.72, 1], 'fill-antialias': false },
    });
    m.addLayer({
      id: 'draft-erase-x',
      type: 'line',
      source: 'draft',
      filter: ['==', ['get', 'k'], 'x'],
      minzoom: PAINT_MIN_ZOOM,
      layout: { 'line-cap': 'round' },
      paint: {
        'line-color': '#111111',
        'line-opacity': 0.6,
        'line-width': ['interpolate', ['linear'], ['zoom'], PAINT_MIN_ZOOM, 1.5, 18, 2, 20, 3],
      },
    });
    // Black dashes over a solid white line: bold, and visible on any colour (light or dark).
    const draftLineWidth = ['interpolate', ['linear'], ['zoom'], PAINT_MIN_ZOOM, 2, 18, 3, 20, 4] as ExpressionSpecification;
    m.addLayer({
      id: 'draft-line-under',
      type: 'line',
      source: 'draft',
      filter: ['!=', ['get', 'k'], 'x'],
      minzoom: PAINT_MIN_ZOOM,
      paint: { 'line-color': '#ffffff', 'line-width': draftLineWidth },
    });
    m.addLayer({
      id: 'draft-line',
      type: 'line',
      source: 'draft',
      filter: ['!=', ['get', 'k'], 'x'],
      minzoom: PAINT_MIN_ZOOM,
      paint: { 'line-color': '#111111', 'line-width': draftLineWidth, 'line-dasharray': [1.6, 1.6] },
    });
    m.addSource('reach', { type: 'geojson', data: fc() });
    m.addLayer({
      id: 'reach-inner',
      type: 'line',
      source: 'reach',
      filter: ['==', ['get', 'k'], 'cell'],
      minzoom: 15,
      paint: { 'line-color': '#111111', 'line-opacity': 0.25, 'line-width': 1 },
    });
    m.addSource('hover', { type: 'geojson', data: fc() });
    m.addLayer({
      id: 'hover-fill',
      type: 'fill',
      source: 'hover',
      paint: { 'fill-color': ['get', 'c'], 'fill-opacity': 0.55, 'fill-antialias': false },
    });
    m.addLayer({
      id: 'reach-outline-halo',
      type: 'line',
      source: 'reach',
      filter: ['==', ['get', 'k'], 'area'],
      paint: { 'line-color': '#ffffff', 'line-width': 6 },
    });
    m.addLayer({
      id: 'reach-outline',
      type: 'line',
      source: 'reach',
      filter: ['==', ['get', 'k'], 'area'],
      paint: { 'line-color': '#111111', 'line-width': 2.5 },
    });
    m.addLayer({
      id: 'hover-line',
      type: 'line',
      source: 'hover',
      paint: { 'line-color': '#111111', 'line-width': 2 },
    });
    m.addSource('flash', { type: 'geojson', data: fc() });
    m.addLayer({
      id: 'flash',
      type: 'line',
      source: 'flash',
      paint: { 'line-color': '#ffffff', 'line-width': 4, 'line-opacity': 0 },
    });
    // Marker for your area when zoomed out (the 3×3 block is too small to see).
    m.addLayer({
      id: 'reach-marker',
      type: 'circle',
      source: 'reach',
      filter: ['==', ['get', 'k'], 'center'],
      maxzoom: 15,
      paint: {
        'circle-radius': 7,
        'circle-color': '#111111',
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 3,
      },
    });
  }

  private tileUrl() {
    return `${location.origin}/tiles/${this.canvas}/{z}/{x}/{y}.png?v=${this.overviewVersion}`;
  }

  /** A fresh cache-busting value: never reused, even across server restarts or page loads. */
  private bumpOverview() {
    this.overviewVersion = Math.max(this.overviewVersion + 1, Date.now());
  }

  /** The server tells us when overview tiles changed; reload only while they're on screen. */
  refreshOverview(canvas: CanvasId) {
    if (canvas !== this.canvas) return;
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
  private heatArea: { canvas: CanvasId; level: number; x0: number; y0: number; x1: number; y1: number } | null = null;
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
    if (
      !force && a && a.canvas === this.canvas && a.level === level &&
      clamp(nw.x) >= a.x0 && clamp(nw.y) >= a.y0 && clamp(se.x) <= a.x1 && clamp(se.y) <= a.y1
    ) {
      return;
    }
    const w = se.x - nw.x;
    const h = se.y - nw.y;
    const area = { canvas: this.canvas, level, x0: clamp(nw.x - w), y0: clamp(nw.y - h), x1: clamp(se.x + w), y1: clamp(se.y + h) };
    this.heatArea = area;
    this.heatCtrl?.abort();
    const ctrl = new AbortController();
    this.heatCtrl = ctrl;
    api.heat(area.canvas, level, area, ctrl.signal).then(
      ({ cells }) => {
        if (ctrl.signal.aborted || area.canvas !== this.canvas || !this.ready) return;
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
    const canvas = this.canvas;
    this.loading.set(key, ctrl);
    const store = new Map<number, PixelDTO>();
    this.chunks.set(key, store); // live updates arriving meanwhile are kept
    try {
      const { pixels } = await api.chunk(canvas, cx, cy, ctrl.signal);
      if (this.loading.get(key) !== ctrl || canvas !== this.canvas) return;
      for (const p of pixels) {
        const i = this.localIndex(p.x, p.y);
        const cur = store.get(i);
        if (!cur || cur.t <= p.t) store.set(i, p);
      }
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

  /** Apply a pixel from the server (or an optimistic local edit). Newest timestamp wins. */
  applyPixel(p: PixelDTO, force = false) {
    const store = this.chunkFor(p.x, p.y);
    if (!store) return;
    const i = this.localIndex(p.x, p.y);
    const cur = store.get(i);
    if (!force && cur && cur.t > p.t) return;
    store.set(i, p);
    this.queueRender();
  }

  /** Revert an optimistic edit. */
  restorePixel(x: number, y: number, prev: PixelDTO | undefined) {
    const store = this.chunkFor(x, y);
    if (!store) return;
    const i = this.localIndex(x, y);
    if (prev) store.set(i, prev);
    else store.delete(i);
    this.queueRender();
  }

  /** The pixel at a cell, if painted (an erased one is kept only to order updates, as ERASED). */
  getPixel(x: number, y: number): PixelDTO | undefined {
    const p = this.chunkFor(x, y)?.get(this.localIndex(x, y));
    return p && p.color !== ERASED ? p : undefined;
  }

  private queueRender() {
    if (this.renderQueued) return;
    this.renderQueued = true;
    requestAnimationFrame(() => {
      this.renderQueued = false;
      if (!this.ready) return;
      const features: GeoJSON.Feature[] = [];
      for (const k of this.visible) {
        const store = this.chunks.get(k);
        if (!store) continue;
        for (const p of store.values()) {
          if (p.color === ERASED) continue;
          features.push({
            type: 'Feature',
            properties: { c: colorToHex(p.color) },
            geometry: { type: 'Polygon', coordinates: [cellRing(p.x, p.y, this.level)] },
          });
        }
      }
      (this.map.getSource('pixels') as GeoJSONSource).setData(fc(features));
    });
  }

  // ---------- grid, reach, hover, feedback ----------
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

  setReach(cell: Cell | null) {
    this.reach = cell;
    if (!this.ready) return;
    const features: GeoJSON.Feature[] = [];
    if (cell) {
      features.push({
        type: 'Feature',
        properties: { k: 'area' },
        geometry: {
          type: 'Polygon',
          coordinates: [cellRing(cell.x - this.radius, cell.y - this.radius, this.level, 2 * this.radius + 1, 2 * this.radius + 1)],
        },
      });
      for (let dy = -this.radius; dy <= this.radius; dy++)
        for (let dx = -this.radius; dx <= this.radius; dx++)
          features.push({
            type: 'Feature',
            properties: { k: 'cell' },
            geometry: { type: 'Polygon', coordinates: [cellRing(cell.x + dx, cell.y + dy, this.level)] },
          });
      features.push({
        type: 'Feature',
        properties: { k: 'center' },
        geometry: { type: 'Point', coordinates: gridToLngLat(cell.x + 0.5, cell.y + 0.5, this.level) },
      });
    }
    (this.map.getSource('reach') as GeoJSONSource).setData(fc(features));
  }

  /** Shows a draft over the canvas (an empty list hides it). */
  setDraft(pixels: { x: number; y: number; color: string }[]) {
    this.draft = pixels;
    if (!this.ready) return;
    const features: GeoJSON.Feature[] = [];
    for (const p of pixels) {
      const erase = p.color === ERASE;
      features.push({
        type: 'Feature',
        properties: { c: erase ? '#ffffff' : p.color, erase, k: 'cell' },
        geometry: { type: 'Polygon', coordinates: [cellRing(p.x, p.y, this.level)] },
      });
      if (!erase) continue;
      const at = (fx: number, fy: number) => gridToLngLat(p.x + fx, p.y + fy, this.level);
      for (const line of [[at(0.28, 0.28), at(0.72, 0.72)], [at(0.72, 0.28), at(0.28, 0.72)]]) {
        features.push({ type: 'Feature', properties: { k: 'x', erase }, geometry: { type: 'LineString', coordinates: line } });
      }
    }
    (this.map.getSource('draft') as GeoJSONSource).setData(fc(features));
  }

  setColor(hex: string) {
    this.color = hex;
  }

  /** Free draw's tool (Competition always paints). The eyedropper picks instead of painting. */
  setTool(tool: Tool) {
    this.tool = tool;
    this.gesture = null;
    this.hoverKey = '';
    if (this.ready) (this.map.getSource('hover') as GeoJSONSource).setData(fc());
  }

  private hoverKey = '';
  private updateHover(cell: Cell | null) {
    if (!this.ready) return;
    // The eyedropper outlines any pixel close enough to see; painting and erasing, those you can reach.
    const picking = this.tool === 'pick';
    const ok = picking ? !!cell && this.map.getZoom() >= LIVE_MIN_ZOOM : this.paintable(cell);
    const fill = picking ? 'rgba(0,0,0,0)' : this.tool === 'erase' ? '#ffffff' : this.color;
    const key = ok ? `${cell!.x}:${cell!.y}:${fill}` : '';
    this.map.getCanvas().style.cursor = picking ? 'crosshair' : ok ? 'pointer' : '';
    if (key === this.hoverKey) return;
    this.hoverKey = key;
    (this.map.getSource('hover') as GeoJSONSource).setData(
      ok
        ? fc([{ type: 'Feature', properties: { c: fill }, geometry: { type: 'Polygon', coordinates: [cellRing(cell!.x, cell!.y, this.level)] } }])
        : fc(),
    );
  }

  /** Brief white outline pulse confirming a successful edit. */
  flash(cell: Cell) {
    if (!this.ready) return;
    (this.map.getSource('flash') as GeoJSONSource).setData(
      fc([{ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [cellRing(cell.x, cell.y, this.level)] } }]),
    );
    this.hoverKey = '';
    (this.map.getSource('hover') as GeoJSONSource).setData(fc());
    cancelAnimationFrame(this.flashTimer);
    const start = performance.now();
    const tick = (now: number) => {
      const k = Math.max(0, Math.min(1, (now - start) / 450));
      this.map.setPaintProperty('flash', 'line-opacity', 1 - k);
      this.map.setPaintProperty('flash', 'line-width', 2 + 6 * k);
      if (k < 1) this.flashTimer = requestAnimationFrame(tick);
    };
    this.flashTimer = requestAnimationFrame(tick);
  }

  // ---------- painting gestures and zoom taps ----------
  //
  // A press inside your reach paints, and dragging from there paints every cell it crosses (the map
  // does not move). Pressing anywhere else moves the map as usual; two fingers always pinch/move.
  // Double-click / double-tap zooms in only until your square fills most of the screen, and never
  // when the taps land on pixels you can paint (tapping fast to paint used to zoom in).
  private gesture: { last: Cell; pending: Cell | null } | null = null;
  private stroke = 0;
  private touchStart: { t: number; x: number; y: number; moved: boolean } | null = null;
  private lastTap: { t: number; x: number; y: number } | null = null;
  private lastTouchAt = 0;
  private replaying = false;

  private cellAt(ll: { lng: number; lat: number }) {
    return lngLatToCell(ll.lng, ll.lat, this.level);
  }

  private paintable(cell: Cell | null): cell is Cell {
    return (
      !!cell && !!this.reach && !this.replaying && this.tool !== 'pick' && this.map.getZoom() >= PAINT_MIN_ZOOM &&
      Math.abs(cell.x - this.reach.x) <= this.radius && Math.abs(cell.y - this.reach.y) <= this.radius
    );
  }

  private endGesture = () => {
    this.gesture = null;
  };

  private bindGestures() {
    const m = this.map;
    m.doubleClickZoom.disable(); // replaced by zoomStep(), which stops at "square fills the screen"

    m.on('click', (e) => {
      const cell = this.cellAt(e.lngLat);
      if (this.tool === 'pick' && !this.replaying && this.ev.onPickCell) return this.ev.onPickCell(cell);
      if (this.paintable(cell)) return; // already painted when pressed
      const area = this.areaAt(e.point);
      if (area && this.ev.onAreaClick) return this.ev.onAreaClick(area);
      this.ev.onCellClick(cell, m.getZoom());
    });

    // Mouse
    m.on('mousedown', (e) => {
      // Phones follow a tap with emulated mouse events; the touch handlers below already dealt with it.
      if (e.originalEvent.button !== 0 || Date.now() - this.lastTouchAt < 800) return;
      const cell = this.cellAt(e.lngLat);
      if (!this.paintable(cell)) return;
      e.preventDefault(); // this drag paints instead of moving the map
      this.gesture = { last: cell, pending: null };
      this.ev.onPaintCell(cell, false, ++this.stroke);
    });
    m.on('mousemove', (e) => {
      const cell = this.cellAt(e.lngLat);
      if (this.gesture) this.dragTo(cell);
      this.updateHover(cell);
      // Areas can be clicked (outside your square, where a click paints).
      const pointer = this.hasAreas && this.tool !== 'pick' && !this.paintable(cell) && !!this.areaAt(e.point);
      if (pointer) m.getCanvas().style.cursor = 'pointer';
    });
    m.on('mouseout', () => this.updateHover(null));
    window.addEventListener('mouseup', this.endGesture);
    m.on('dblclick', (e) => {
      if (Date.now() - this.lastTouchAt < 1000) return; // touch double-taps are handled below
      if (this.paintable(this.cellAt(e.lngLat))) return;
      this.zoomStep(e.lngLat);
    });

    // Touch
    m.on('touchstart', (e) => {
      this.lastTouchAt = Date.now();
      if (e.points.length !== 1) {
        // A second finger: this is a pinch, not painting (nothing was painted yet on touch-down).
        this.gesture = null;
        this.touchStart = null;
        return;
      }
      this.touchStart = { t: Date.now(), x: e.point.x, y: e.point.y, moved: false };
      const cell = this.cellAt(e.lngLat);
      if (!this.paintable(cell)) return;
      e.preventDefault(); // no panning, no double-tap zoom: this touch paints
      this.gesture = { last: cell, pending: cell };
      this.stroke++;
    });
    m.on('touchmove', (e) => {
      if (e.points.length !== 1) return;
      const s = this.touchStart;
      if (s && Math.hypot(e.point.x - s.x, e.point.y - s.y) > 10) s.moved = true;
      if (this.gesture) this.dragTo(this.cellAt(e.lngLat));
    });
    m.on('touchend', (e) => {
      this.lastTouchAt = Date.now();
      const g = this.gesture;
      this.gesture = null;
      // No emulated mouse events or click afterwards: the touch already painted. (After a drag the
      // browser sends none anyway, and marks the event uncancelable.)
      if (g && e.originalEvent.cancelable) e.originalEvent.preventDefault();
      if (g?.pending) this.ev.onPaintCell(g.pending, false, this.stroke); // a tap on a pixel
      const s = this.touchStart;
      this.touchStart = null;
      if (g || !s || s.moved || Date.now() - s.t > 300 || e.originalEvent.touches.length > 0) {
        this.lastTap = null;
        return;
      }
      // A quick tap somewhere you cannot paint: two in a row zoom in.
      const now = Date.now();
      const last = this.lastTap;
      if (last && now - last.t < 350 && Math.hypot(s.x - last.x, s.y - last.y) < 40) {
        this.lastTap = null;
        // Skip the emulated mouse events (they would stop the zoom), and start it once the map has
        // finished handling this touch.
        if (e.originalEvent.cancelable) e.originalEvent.preventDefault();
        const around = m.unproject([s.x, s.y]);
        setTimeout(() => this.zoomStep(around), 0);
      } else {
        this.lastTap = { t: now, x: s.x, y: s.y };
      }
    });
    m.on('touchcancel', () => {
      this.gesture = null;
      this.touchStart = null;
    });
  }

  /** Paints every cell on the straight line from the last painted cell to this one. */
  private dragTo(cell: Cell) {
    const g = this.gesture!;
    if (cell.x === g.last.x && cell.y === g.last.y) return;
    if (g.pending) {
      this.ev.onPaintCell(g.pending, true, this.stroke);
      g.pending = null;
    }
    const dx = cell.x - g.last.x;
    const dy = cell.y - g.last.y;
    const steps = Math.max(Math.abs(dx), Math.abs(dy));
    for (let i = 1; i <= steps; i++) {
      const c = { x: g.last.x + Math.round((dx * i) / steps), y: g.last.y + Math.round((dy * i) / steps) };
      if (this.paintable(c)) this.ev.onPaintCell(c, true, this.stroke);
    }
    g.last = cell;
  }

  /** Zoom at which your painting square fills most of the screen. */
  fillZoom() {
    const rect = this.container.getBoundingClientRect();
    const fit = (0.85 * Math.min(rect.width, rect.height - 200)) / (2 * this.radius + 1); // px per cell
    return Math.min(this.level - 1.5, this.level - 9 + Math.log2(Math.max(1, fit)));
  }

  /** One double-click/double-tap zoom step, stopping once your square fills most of the screen. */
  private zoomStep(around: { lng: number; lat: number }) {
    const z = this.map.getZoom();
    const limit = this.reach ? this.fillZoom() : this.map.getMaxZoom();
    const target = Math.min(z + 1, limit);
    if (target <= z + 0.05) return;
    this.map.easeTo({ zoom: target, around: [around.lng, around.lat], duration: 300 });
  }

  private pendingFly: [Cell, number] | null = null;

  /** Zoom at which your whole reach area fits comfortably on screen. */
  homeZoom() {
    const rect = this.container.getBoundingClientRect();
    const fit = (0.62 * Math.min(rect.width, rect.height - 200)) / (2 * this.radius + 1); // px per cell
    // MapLibre: a level-L cell is 512·2^(z-L) px wide.
    return Math.max(PAINT_MIN_ZOOM + 0.5, Math.min(this.level - 2.5, this.level - 9 + Math.log2(fit)));
  }

  flyToCell(cell: Cell, zoom = 19) {
    if (!this.ready) {
      this.pendingFly = [cell, zoom]; // performed once the map has loaded
      return;
    }
    const target = Math.max(zoom, Math.min(this.map.getZoom(), this.level - 1.5));
    if (target - this.map.getZoom() > 1.5) this.prepareFlyIn(cell);
    this.map.flyTo({
      center: gridToLngLat(cell.x + 0.5, cell.y + 0.5, this.level),
      zoom: target,
      speed: 1.6,
      essential: true,
    });
  }

  /** Chunks around the destination of a fly-in, shown while flying (null otherwise). */
  private flyChunks: string[] | null = null;

  /**
   * While flying in, the map stretches zoomed-out overview tiles until sharper ones load, so one
   * painted pixel can briefly look kilometres wide. So the overview is hidden during the flight,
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
    this.replaying = true;
    this.replayState.clear();
    this.replayShown = 0;
    for (const id of ['pixels', 'overview', 'heat']) this.map.setLayoutProperty(id, 'visibility', 'none');
    this.map.setLayoutProperty('replay', 'visibility', 'visible');
    this.drawReplay(0);
  }

  /**
   * Show the canvas as it was after the first `count` edits. Redraws are spaced out (about 20 a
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
      if (color === ERASED) {
        this.replayState.delete(y * 2 ** this.level + x);
        continue;
      }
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
    this.replaying = false;
    this.replayState.clear();
  }

  center(): { lat: number; lng: number } {
    const c = this.map.getCenter();
    return { lat: c.lat, lng: c.lng };
  }

  destroy() {
    this.destroyed = true;
    window.removeEventListener('mouseup', this.endGesture);
    for (const c of this.loading.values()) c.abort();
    this.map?.remove();
  }
}
