/**
 * Imperative MapLibre wrapper that renders the Colorland canvas:
 *   basemap → white "canvas wash" → overview raster tiles (zoomed out) →
 *   live vector pixels (zoomed in) → grid lines → neighbourhood borders → your reach area → feedback.
 */
import {
  setWorkerUrl,
  Map as MLMap,
  type GeoJSONSource,
  type RasterTileSource,
  type StyleSpecification,
} from 'maplibre-gl';
import { CHUNK_SIZE, cellRing, chunkKey, colorToHex, gridToLngLat, lngLatToCell, type Cell } from '../../shared/grid';
import type { CanvasId, EditTuple, PixelDTO, ServerConfig } from '../../shared/protocol';
import { api } from './api';
// MapLibre 6 ships its worker as a separate ES module; let Vite bundle it.
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';

setWorkerUrl(workerUrl);

/** Below this map zoom the canvas is drawn from server-rendered overview tiles only. */
export const LIVE_MIN_ZOOM = 13.5;
/** Painting needs at least this zoom so that taps land on the intended pixel. */
export const PAINT_MIN_ZOOM = 16; // MapLibre world = 512·2^z px, so a level-21 cell is 2^(z-12) px (16 px here)
const GRID_MIN_ZOOM = 16.5;
const MAX_LIVE_CHUNKS = 64;

const DEFAULT_STYLE = 'https://tiles.openfreemap.org/styles/positron';
const BLANK_STYLE: StyleSpecification = {
  version: 8,
  sources: {},
  layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#eceae6' } }],
};

type FC = GeoJSON.FeatureCollection;
const fc = (features: GeoJSON.Feature[] = []): FC => ({ type: 'FeatureCollection', features });

export interface CanvasMapEvents {
  onCellClick: (cell: Cell, zoom: number) => void;
  onZoom: (zoom: number) => void;
  onVisibleChunks: (keys: string[]) => void;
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
  private radius: number;

  constructor(
    private container: HTMLElement,
    private cfg: ServerConfig,
    private ev: CanvasMapEvents,
    private canvas: CanvasId,
  ) {
    this.level = cfg.gridLevel;
    this.radius = cfg.reachRadius;
  }

  /** Drop all loaded pixels and fetch the visible ones again (after a reconnect). */
  reload() {
    for (const c of this.loading.values()) c.abort();
    this.loading.clear();
    this.chunks.clear();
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
    this.map.on('moveend', () => this.updateViewport());
    this.map.on('zoom', () => this.ev.onZoom(this.map.getZoom()));
    this.map.on('click', (e) => {
      this.ev.onCellClick(lngLatToCell(e.lngLat.lng, e.lngLat.lat, this.level), this.map.getZoom());
    });
    this.map.on('mousemove', (e) => this.updateHover(lngLatToCell(e.lngLat.lng, e.lngLat.lat, this.level)));
    this.map.on('mouseout', () => this.updateHover(null));
    this.updateViewport();
    this.ev.onZoom(this.map.getZoom());
    this.setReach(this.reach);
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
    // Neighbourhood borders: only shown while the local leaderboard is open.
    m.addSource('hoods', { type: 'geojson', data: fc() });
    m.addLayer({
      id: 'hoods',
      type: 'line',
      source: 'hoods',
      paint: {
        'line-color': '#111111',
        'line-opacity': ['case', ['get', 'current'], 0.45, 0.18],
        'line-width': ['case', ['get', 'current'], 2, 1],
        'line-dasharray': [3, 2],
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
    this.pendingOverview = true;
    this.maybeReloadOverview();
  }

  private maybeReloadOverview() {
    if (!this.ready || !this.pendingOverview || this.map.getZoom() >= LIVE_MIN_ZOOM) return;
    this.pendingOverview = false;
    this.bumpOverview();
    (this.map.getSource('overview') as RasterTileSource).setTiles([this.tileUrl()]);
  }

  // ---------- live pixel chunks ----------
  private updateViewport() {
    if (!this.ready) return;
    const z = this.map.getZoom();
    this.maybeReloadOverview();
    this.updateGrid(z);
    if (z < LIVE_MIN_ZOOM) {
      this.setVisible([]);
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

  getPixel(x: number, y: number): PixelDTO | undefined {
    return this.chunkFor(x, y)?.get(this.localIndex(x, y));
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

  setColor(hex: string) {
    this.color = hex;
  }

  private hoverKey = '';
  private updateHover(cell: Cell | null) {
    if (!this.ready) return;
    const ok =
      cell && this.reach && this.map.getZoom() >= PAINT_MIN_ZOOM &&
      Math.abs(cell.x - this.reach.x) <= this.radius && Math.abs(cell.y - this.reach.y) <= this.radius;
    const key = ok ? `${cell!.x}:${cell!.y}:${this.color}` : '';
    this.map.getCanvas().style.cursor = ok ? 'pointer' : '';
    if (key === this.hoverKey) return;
    this.hoverKey = key;
    (this.map.getSource('hover') as GeoJSONSource).setData(
      ok
        ? fc([{ type: 'Feature', properties: { c: this.color }, geometry: { type: 'Polygon', coordinates: [cellRing(cell!.x, cell!.y, this.level)] } }])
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
    this.map.flyTo({
      center: gridToLngLat(cell.x + 0.5, cell.y + 0.5, this.level),
      zoom: Math.max(zoom, Math.min(this.map.getZoom(), this.level - 1.5)),
      speed: 1.6,
      essential: true,
    });
  }

  setBorders(borders: GeoJSON.FeatureCollection | null) {
    if (!this.ready) return;
    (this.map.getSource('hoods') as GeoJSONSource).setData(borders ?? fc());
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
    for (const id of ['pixels', 'overview']) this.map.setLayoutProperty(id, 'visibility', 'none');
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
    for (const id of ['pixels', 'overview']) this.map.setLayoutProperty(id, 'visibility', 'visible');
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
