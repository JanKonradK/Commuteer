// Basemap (#118) and tile hygiene (#119): OpenStreetMap's standard tiles, darkened in CSS
// (`.tiles-invert`). They need no key; CARTO's dark tiles, used before, now come back stamped
// "API KEY REQUIRED". One shared factory sets `updateWhenIdle`, `keepBuffer: 4`,
// `maxNativeZoom: 18`, and turns retina off under `html.lowfx` or Save-Data. Takes `L` so
// callers can lazy-load Leaflet.
import type * as Leaflet from "leaflet";
import { createCachedTileLayer, sharedTileCache, type TileCache } from "./tileCache";

export const OSM_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
export const OSM_ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

export const TILES_INVERT_CLASS = "tiles-invert";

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

/** Shared layer options (#119). */
export function tileLayerOptions(env: TileEnv = {}): Leaflet.TileLayerOptions {
  return {
    updateWhenIdle: true,
    keepBuffer: 4,
    maxNativeZoom: 18,
    maxZoom: 19,
    crossOrigin: true,
    referrerPolicy: "strict-origin-when-cross-origin",
    attribution: OSM_ATTRIBUTION,
    detectRetina: (env.retina ?? allowRetina()) && env.denseScreen === true,
  };
}

export interface BaseLayerOptions {
  /** Viewed-tile cache (#120); `null` disables it. */
  cache?: TileCache | null;
  env?: TileEnv;
}

export interface BaseLayerHandle {
  readonly layer: Leaflet.TileLayer;
  destroy(): void;
}

export function makeTileLayer(L: typeof Leaflet, opts: BaseLayerOptions = {}): Leaflet.TileLayer {
  const options = tileLayerOptions({ denseScreen: L.Browser?.retina, ...opts.env });
  const cache = opts.cache === undefined ? sharedTileCache() : opts.cache;
  return cache ? createCachedTileLayer(L, OSM_URL, options, cache) : L.tileLayer(OSM_URL, options);
}

/** Add the basemap to `map`. */
export function createBaseLayer(L: typeof Leaflet, map: Leaflet.Map, opts: BaseLayerOptions = {}): BaseLayerHandle {
  const layer = makeTileLayer(L, opts).addTo(map);
  layer.bringToBack();
  map.getContainer().classList.add(TILES_INVERT_CLASS);
  return {
    layer,
    destroy() {
      map.removeLayer(layer);
      map.getContainer().classList.remove(TILES_INVERT_CLASS);
    },
  };
}
