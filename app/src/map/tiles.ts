// Basemap (#118) and tile hygiene (#119). Default = CARTO `dark_all` raster; after 5
// consecutive tile errors it falls back to OSM standard tiles with the CSS invert filter.
// One shared factory sets `updateWhenIdle`, `keepBuffer: 4`, `maxNativeZoom: 18`, and turns
// `@2x`/retina off under `html.lowfx` or Save-Data. Takes `L` so callers can lazy-load Leaflet.
//
// The map container gets `tiles-carto` or `tiles-invert`; the invert filter in styles.css must
// be scoped to `.tiles-invert` (CARTO tiles are already dark and must not be inverted).
import type * as Leaflet from "leaflet";
import { createCachedTileLayer, sharedTileCache, type TileCache } from "./tileCache";

export const CARTO_DARK_URL = "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png";
export const CARTO_ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; <a href="https://carto.com/attributions">CARTO</a>';
export const OSM_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
export const OSM_ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

export const TILE_ERROR_LIMIT = 5;
export const TILES_CARTO_CLASS = "tiles-carto";
export const TILES_INVERT_CLASS = "tiles-invert";

export type BaseMode = "carto" | "osm-invert";

export function isLowFx(): boolean {
  return typeof document !== "undefined" && document.documentElement.classList.contains("lowfx");
}

export function isSaveData(): boolean {
  const nav = typeof navigator !== "undefined" ? (navigator as Navigator & { connection?: { saveData?: boolean } }) : null;
  return nav?.connection?.saveData === true;
}

/** High-density tiles only when the device is not in low-effects mode or Save-Data. */
export function allowRetina(): boolean {
  return !isLowFx() && !isSaveData();
}

export interface TileEnv {
  retina?: boolean;
  /** `L.Browser.retina` (screen density); `@2x` is only worth fetching on a dense screen. */
  denseScreen?: boolean;
}

/** Shared layer options (#119). CARTO serves `@2x` tiles itself, so it never uses `detectRetina`. */
export function tileLayerOptions(mode: BaseMode, env: TileEnv = {}): Leaflet.TileLayerOptions & { r?: string } {
  const retina = env.retina ?? allowRetina();
  const common: Leaflet.TileLayerOptions = {
    updateWhenIdle: true,
    keepBuffer: 4,
    maxNativeZoom: 18,
    maxZoom: 19,
    crossOrigin: true,
    referrerPolicy: "strict-origin-when-cross-origin",
  };
  if (mode === "carto") {
    return {
      ...common,
      subdomains: "abcd",
      attribution: CARTO_ATTRIBUTION,
      detectRetina: false,
      // Overrides Leaflet's own `{r}` (which only looks at screen density).
      r: retina && env.denseScreen !== false ? "@2x" : "",
    };
  }
  return { ...common, attribution: OSM_ATTRIBUTION, detectRetina: retina && env.denseScreen === true };
}

/** Counts consecutive tile errors; any successful load resets it. Trips once. */
export class TileErrorCounter {
  private count = 0;
  tripped = false;
  constructor(
    readonly limit: number,
    private readonly onTrip: () => void,
  ) {}
  error(): void {
    if (this.tripped) return;
    if (++this.count >= this.limit) {
      this.tripped = true;
      this.onTrip();
    }
  }
  load(): void {
    this.count = 0;
  }
  get consecutive(): number {
    return this.count;
  }
}

export interface BaseLayerOptions {
  /** Flag `cartoTiles` (#005). Off → OSM + invert straight away. */
  carto?: boolean;
  /** Viewed-tile cache (#120); `null` disables it. */
  cache?: TileCache | null;
  onModeChange?: (mode: BaseMode) => void;
  env?: TileEnv;
}

export interface BaseLayerHandle {
  readonly mode: BaseMode;
  readonly layer: Leaflet.TileLayer;
  destroy(): void;
}

export function makeTileLayer(L: typeof Leaflet, mode: BaseMode, opts: BaseLayerOptions = {}): Leaflet.TileLayer {
  const env = { denseScreen: L.Browser?.retina, ...opts.env };
  const url = mode === "carto" ? CARTO_DARK_URL : OSM_URL;
  const options = tileLayerOptions(mode, env);
  const cache = opts.cache === undefined ? sharedTileCache() : opts.cache;
  return cache ? createCachedTileLayer(L, url, options, cache) : L.tileLayer(url, options);
}

function setModeClass(map: Leaflet.Map, mode: BaseMode): void {
  const el = map.getContainer();
  el.classList.toggle(TILES_CARTO_CLASS, mode === "carto");
  el.classList.toggle(TILES_INVERT_CLASS, mode === "osm-invert");
}

/** Add the basemap to `map`, switching to OSM + invert after 5 consecutive tile errors. */
export function createBaseLayer(L: typeof Leaflet, map: Leaflet.Map, opts: BaseLayerOptions = {}): BaseLayerHandle {
  let mode: BaseMode = opts.carto === false ? "osm-invert" : "carto";
  let layer = makeTileLayer(L, mode, opts);
  const counter = new TileErrorCounter(TILE_ERROR_LIMIT, () => {
    layer.off("tileerror", onError).off("tileload", onLoad);
    map.removeLayer(layer);
    mode = "osm-invert";
    layer = makeTileLayer(L, mode, opts).addTo(map);
    layer.bringToBack();
    setModeClass(map, mode);
    opts.onModeChange?.(mode);
  });
  const onError = () => counter.error();
  const onLoad = () => counter.load();
  if (mode === "carto") layer.on("tileerror", onError).on("tileload", onLoad);
  layer.addTo(map);
  layer.bringToBack();
  setModeClass(map, mode);
  return {
    get mode() {
      return mode;
    },
    get layer() {
      return layer;
    },
    destroy() {
      layer.off("tileerror", onError).off("tileload", onLoad);
      map.removeLayer(layer);
      const el = map.getContainer();
      el.classList.remove(TILES_CARTO_CLASS, TILES_INVERT_CLASS);
    },
  };
}
