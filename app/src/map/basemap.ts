// The map itself, drawn in the app's own colours from OpenFreeMap's vector tiles (free, no key).
// It shows land, water, roads, railways and place names, and leaves everything else out so the
// route is what you see. Labels use the app's font, so nothing but tiles is downloaded, and tiles
// already seen work offline. Without WebGL, or if the tiles cannot be had, OpenStreetMap's
// ready-made pictures (tiles.ts) take over.
import type * as Leaflet from "leaflet";
import type { ExpressionSpecification, LayerSpecification, StyleSpecification } from "maplibre-gl";
import type { Theme } from "../lib/theme";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import { load, save } from "../lib/storage";
import { sharedTileCache } from "./tileCache";
import { createBaseLayer } from "./tiles";

const TILEJSON = "https://tiles.openfreemap.org/planet";
const TEMPLATE_KEY = "vector-tiles";
/** The address of a tile changes with each weekly build; old builds stay up for a while. */
const TEMPLATE_MAX_AGE = 14 * 86_400_000;
const LOAD_TIMEOUT_MS = 9_000;
const FONT = ["Sans Flex"];

/** What place names keep clear of: lines drawn on the map, and labels standing on it. */
export interface Keep {
  lines: [number, number][][];
  /** `half`: half the label's width; `dx`, `dy`: its middle, right of and below the place. In px. */
  labels: { at: [number, number]; half: number; dx?: number; dy: number }[];
  /** Places the app names itself: the map leaves them out. */
  names?: string[];
}
/** Names that would slide out from under things, cut in half, while the app moves the map. */
const PLACES = { cities: ["city"], towns: ["town"], villages: ["village"], hamlets: ["hamlet", "suburb", "neighbourhood", "quarter"] };
const SMALL_NAMES = Object.keys(PLACES) as (keyof typeof PLACES)[];
const placeFilter = (id: keyof typeof PLACES, names: readonly string[] = []) =>
  ["all", cls(...PLACES[id]), ["!", ["in", ["coalesce", ["get", "name:en"], ["get", "name"], ""], ["literal", names]]]] as unknown as ExpressionSpecification;
export const NOTHING: Keep = { lines: [], labels: [] };
/** The same whichever way round the route is. */
const namesOf = (k: Keep) => [...(k.names ?? [])].sort().join("|");
const plain = (k: Keep) => JSON.stringify([
  k.lines.map((l) => { const a = l.join(" "), b = [...l].reverse().join(" "); return a < b ? a : b; }).sort(),
  k.labels.map((l) => JSON.stringify(l)).sort(), namesOf(k)]);
/** Zooming out quickly, the wider map is not there yet. Until it is, a few large tiles kept from the
 *  start show the water and the main roads, instead of a square of map in the middle of nothing. */
const FAR_ZOOM = 8;
/** Side of the invisible squares that hold the space. */
const HOLD = 20;

function keepData(k: Keep): GeoJSON.FeatureCollection {
  const flip = ([lat, lon]: [number, number]) => [lon, lat];
  return {
    type: "FeatureCollection",
    features: [
      ...k.lines.filter((l) => l.length > 1).map((l): GeoJSON.Feature => ({ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: l.map(flip) } })),
      ...k.labels.flatMap(({ at, half, dx = 0, dy }) => {
        const n = Math.max(1, Math.ceil((half * 2) / HOLD));
        return Array.from({ length: n }, (_, i): GeoJSON.Feature => ({
          type: "Feature", properties: { o: [i - (n - 1) / 2 + dx / HOLD, dy / HOLD] }, geometry: { type: "Point", coordinates: flip(at) },
        }));
      }),
    ],
  };
}

interface Palette {
  land: string; town: string; green: string; water: string; building: string;
  minor: string; minorEdge: string; major: string; majorEdge: string; rail: string;
  /** Main roads from far away: one thin line, no edges. */
  far: string;
  name: string; small: string; street: string; waterName: string;
}
export const MAP_COLORS: Record<Theme, Palette> = {
  light: {
    land: "#F6F8FB", town: "#EAF0F8", green: "#DCECDD", water: "#BCD8F3", building: "#E3E6EC",
    minor: "#FFFFFF", minorEdge: "#E3E7ED", major: "#FFFFFF", majorEdge: "#C3D0E2", rail: "#C6CFDC", far: "#D3DCE9",
    name: "#3E4A61", small: "#5C697F", street: "#596780", waterName: "#3E5F83",
  },
  dark: {
    land: "#10151E", town: "#151C29", green: "#172620", water: "#213A5E", building: "#1C2534",
    minor: "#263143", minorEdge: "#10151E", major: "#3A4963", majorEdge: "#10151E", rail: "#36445B", far: "#2B374B",
    name: "#B3BED0", small: "#8492A8", street: "#94A2B8", waterName: "#86A9D6",
  },
};

const cls = (...names: string[]): ExpressionSpecification => ["match", ["get", "class"], names, true, false];
/** Line width by zoom (MapLibre zooms, one less than Leaflet's). */
const wide = (...stops: number[]): ExpressionSpecification => ["interpolate", ["exponential", 1.5], ["zoom"], ...stops] as unknown as ExpressionSpecification;
const size = (...stops: (number | string)[]): ExpressionSpecification => ["interpolate", ["linear"], ["zoom"], ...stops] as unknown as ExpressionSpecification;

export function mapStyle(theme: Theme, keep: Keep = NOTHING): StyleSpecification {
  const c = MAP_COLORS[theme];
  const fill = (id: string, layer: string, color: string, filter?: ExpressionSpecification, minzoom = 0): LayerSpecification =>
    ({ id, type: "fill", source: "map", "source-layer": layer, minzoom, ...(filter ? { filter } : {}), paint: { "fill-color": color } });
  const road = (id: string, color: string | ExpressionSpecification, width: ExpressionSpecification, filter: ExpressionSpecification, minzoom = 0, opacity: ExpressionSpecification | number = 1): LayerSpecification =>
    ({ id, type: "line", source: "map", "source-layer": "transportation", minzoom, filter, layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": color, "line-width": width, "line-opacity": opacity } });
  // Edges and white fill come in together, once a road is wide enough to have both.
  const near = size(10, 0, 11, 1), main = size(10, c.far, 11, c.major);
  const label = (id: string, layer: string, color: string, textSize: ExpressionSpecification | number, filter: ExpressionSpecification | undefined, minzoom: number, more: object = {}): LayerSpecification =>
    ({
      id, type: "symbol", source: "map", "source-layer": layer, minzoom, ...(filter ? { filter } : {}),
      layout: { "text-field": ["coalesce", ["get", "name:en"], ["get", "name"]], "text-font": FONT, "text-size": textSize, "text-max-width": 8, "text-padding": 6, ...more },
      paint: { "text-color": color, "text-halo-color": layer === "water_name" ? c.water : c.land, "text-halo-width": 1.5 },
    } as LayerSpecification);
  // A name in the way of the route steps aside, and only goes when there is no room around it.
  const aside = { "text-variable-anchor": ["center", "top", "bottom", "left", "right", "top-left", "top-right", "bottom-left", "bottom-right"], "text-radial-offset": 1.3, "text-justify": "auto", "text-padding": 2 };
  const hold = (id: string, type: "LineString" | "Point", layout: object): LayerSpecification =>
    ({ id, type: "symbol", source: "keep", filter: ["==", ["geometry-type"], type], layout: { "icon-image": "hold", "icon-size": HOLD, "icon-allow-overlap": true, "icon-padding": 0, ...layout } } as LayerSpecification);
  const along = { "symbol-placement": "line", "text-max-angle": 40, "text-padding": 3, "symbol-spacing": size(12, 280, 14, 140) };
  const big = cls("motorway", "trunk", "primary");
  const middle = cls("secondary", "tertiary");
  const small = cls("minor", "service", "track");
  return {
    version: 8,
    sources: { map: { type: "vector", tiles: ["ofm://{z}/{x}/{y}"], minzoom: 0, maxzoom: 14, attribution: "© OpenStreetMap" },
      far: { type: "vector", tiles: ["ofm://{z}/{x}/{y}"], minzoom: 0, maxzoom: FAR_ZOOM }, keep: { type: "geojson", data: keepData(keep) } },
    layers: [
      { id: "land", type: "background", paint: { "background-color": c.land } },
      // The same map from far away, under it: see FAR_ZOOM.
      { id: "far-water", type: "fill", source: "far", "source-layer": "water", paint: { "fill-color": c.water, "fill-opacity": 0, "fill-opacity-transition": { duration: 0, delay: 0 } } },
      { id: "far-road", type: "line", source: "far", "source-layer": "transportation", filter: big, paint: { "line-color": c.far, "line-width": wide(6, 0.8, 9, 1.2, 12, 3.4), "line-opacity": 0, "line-opacity-transition": { duration: 0, delay: 0 } } },
      fill("town", "landuse", c.town, cls("residential", "suburb", "neighbourhood", "commercial", "industrial", "retail")),
      // Small woods seen from far away are specks: they come in with the zoom.
      { ...fill("wood", "landcover", c.green, cls("wood", "wetland"), 7), paint: { "fill-color": c.green, "fill-opacity": size(9, 0, 11, 1) } } as LayerSpecification,
      fill("park", "park", c.green, undefined, 9),
      fill("pitch", "landuse", c.green, cls("pitch", "cemetery"), 13),
      fill("water", "water", c.water, ["!=", ["get", "brunnel"], "tunnel"]),
      { id: "river", type: "line", source: "map", "source-layer": "waterway", filter: ["!=", ["get", "brunnel"], "tunnel"], paint: { "line-color": c.water, "line-width": wide(8, 0.6, 12, 1.4, 16, 5) } },
      { id: "building", type: "fill", source: "map", "source-layer": "building", minzoom: 14, paint: { "fill-color": c.building, "fill-opacity": size(14, 0, 14.8, 1) } },
      { id: "rail", type: "line", source: "map", "source-layer": "transportation", minzoom: 7, filter: ["all", ["==", ["get", "class"], "rail"], ["!", ["has", "service"]]], paint: { "line-color": c.rail, "line-width": wide(7, 0.7, 12, 1.2, 16, 3) } },
      road("small-edge", c.minorEdge, wide(12, 1, 14, 3.6, 16, 11, 18, 26), small, 12),
      road("middle-edge", c.majorEdge, wide(9, 1, 12, 3, 14, 6.4, 16, 15, 18, 34), middle, 9, near),
      road("big-edge", c.majorEdge, wide(6, 1.4, 9, 2.4, 12, 5, 14, 8.6, 16, 19, 18, 40), big, 0, near),
      road("path", c.minorEdge, wide(14, 0.8, 17, 2.4), cls("path"), 14),
      road("small", c.minor, wide(12, 0.6, 14, 2.4, 16, 9, 18, 23), small, 12),
      road("middle", main, wide(9, 0.7, 12, 1.8, 14, 4.8, 16, 12.6, 18, 31), middle, 9),
      road("big", main, wide(6, 0.8, 9, 1.2, 12, 3.4, 14, 6.6, 16, 16, 18, 36), big),
      label("street-names", "transportation_name", c.street, size(13, 10.5, 17, 13), cls("minor", "service", "tertiary"), 13, along),
      // The streets you know a town by come in first.
      label("main-streets", "transportation_name", c.street, size(12.5, 11.5, 17, 13), cls("secondary", "primary", "trunk"), 12, along),
      label("river-names", "waterway", c.waterName, 11, undefined, 11.5, { ...along, "symbol-spacing": size(12, 220, 14, 100) }),
      label("lake-names", "water_name", c.waterName, size(8, 11, 14, 13), undefined, 8),
      label("hamlets", "place", c.small, 11.5, placeFilter("hamlets", keep.names), 12.5, aside),
      label("villages", "place", c.small, size(9, 11.5, 14, 14), placeFilter("villages", keep.names), 7.9, aside),
      label("towns", "place", c.name, size(6, 12, 12, 16), placeFilter("towns", keep.names), 6, aside),
      label("cities", "place", c.name, size(5, 13, 12, 18), placeFilter("cities", keep.names), 3, aside),
      // The last layers are placed first, so these get their space before any name does.
      hold("hold-lines", "LineString", { "symbol-placement": "line", "symbol-spacing": HOLD - 2, "icon-rotation-alignment": "viewport" }),
      hold("hold-labels", "Point", { "icon-offset": ["array", "number", 2, ["get", "o"]] }),
    ],
  };
}

async function tileTemplate(fresh = false): Promise<string> {
  const saved = load<{ url: string; at: number } | null>(TEMPLATE_KEY, null);
  if (saved && !fresh && Date.now() - saved.at < TEMPLATE_MAX_AGE) return saved.url;
  try {
    const res = await fetch(TILEJSON);
    if (!res.ok) throw new Error(`Map tiles HTTP ${res.status}`);
    const url = ((await res.json()) as { tiles: string[] }).tiles[0];
    if (!url?.startsWith("https://tiles.openfreemap.org/")) throw new Error("Unexpected tile address");
    save(TEMPLATE_KEY, { url, at: Date.now() });
    return url;
  } catch (e) {
    if (saved) return saved.url; // offline: the tiles we have belong to this one
    throw e;
  }
}

async function fetchTile(path: string): Promise<ArrayBuffer> {
  const [z, x, y] = path.split("/");
  const at = (t: string) => t.replace("{z}", z).replace("{x}", x).replace("{y}", y);
  const t = await tileTemplate();
  try {
    return await (await sharedTileCache().get(at(t))).arrayBuffer();
  } catch (e) {
    const next = navigator.onLine === false ? t : await tileTemplate(true); // that build may be gone
    if (next === t) throw e;
    return (await sharedTileCache().get(at(next))).arrayBuffer();
  }
}

export function canDrawVectors(): boolean {
  try {
    return !!document.createElement("canvas").getContext?.("webgl2");
  } catch {
    return false;
  }
}

export interface Basemap {
  setTheme(theme: Theme): void;
  /** Place names step aside for these. */
  keepClear(keep: Keep): void;
  /** While the map is being moved, the small names go: they would come and go on the way. */
  hush(on: boolean): void;
  /** The town or village nearest to a point, from the map on screen. */
  placeNear(lat: number, lon: number): string | null;
  destroy(): void;
}

/** Puts the basemap under everything else on `map`. */
export function addBasemap(L: typeof Leaflet, map: Leaflet.Map, theme: Theme): Basemap {
  let gone = false;
  let hushTurn = 0;
  const setNames = (gl: import("maplibre-gl").Map, shown: boolean) => {
    if (gone) return;
    for (const id of SMALL_NAMES) if (gl.getLayer(id)) {
      gl.setPaintProperty(id, "text-opacity-transition", { duration: shown ? 160 : 0, delay: 0 });
      gl.setPaintProperty(id, "text-opacity", shown ? 1 : 0);
    }
  };
  const setFar = (gl: import("maplibre-gl").Map, on: boolean) => {
    if (gone || !gl.getLayer("far-water")) return;
    gl.setPaintProperty("far-water", "fill-opacity", on ? 1 : 0);
    gl.setPaintProperty("far-road", "line-opacity", on ? 1 : 0);
  };
  let zooming = false;
  const farOn = () => { zooming = true; if (vector) setFar(vector.gl, true); };
  const farOff = () => { zooming = false; const gl = vector?.gl; gl?.once("idle", () => { if (!zooming) setFar(gl, false); }); };
  map.on("zoomstart", farOn);
  map.on("zoomend", farOff);
  let now = theme;
  let keep = NOTHING;
  let raster: ReturnType<typeof createBaseLayer> | null = null;
  let vector: { layer: Leaflet.Layer; gl: import("maplibre-gl").Map } | null = null;
  const usePictures = () => {
    if (gone || raster) return;
    if (vector) map.removeLayer(vector.layer);
    vector = null;
    raster = createBaseLayer(L, map);
  };
  if (!canDrawVectors()) usePictures();
  else void (async () => {
    // The tiles' address is asked for alongside the drawing code, so neither waits for the other.
    const [gl, { maplibreGL }] = await Promise.all([import("maplibre-gl"), import("@maplibre/maplibre-gl-leaflet"), tileTemplate(), document.fonts?.load?.("600 14px 'Sans Flex'")]);
    if (gone) return;
    gl.setWorkerUrl(workerUrl);
    gl.addProtocol("ofm", async ({ url }) => ({ data: await fetchTile(url.slice("ofm://".length)) }));
    const layer = maplibreGL({ style: mapStyle(now, keep), interactive: false, fadeDuration: 150, pixelRatio: Math.min(window.devicePixelRatio || 1, 2) } as never);
    layer.addTo(map);
    const m = layer.getMaplibreMap() as unknown as import("maplibre-gl").Map;
    vector = { layer, gl: m };
    m.on("styleimagemissing", (e) => { if (e.id === "hold" && !m.hasImage("hold")) m.addImage("hold", { width: 1, height: 1, data: new Uint8Array(4) }); });
    const slow = setTimeout(usePictures, LOAD_TIMEOUT_MS);
    m.once("load", () => clearTimeout(slow));
    m.getCanvas().addEventListener("webglcontextlost", () => setTimeout(() => { if (m.getCanvas().getContext("webgl2")?.isContextLost()) usePictures(); }, 2_000));
  })().catch(usePictures);
  return {
    setTheme(t) {
      if (t === now) return;
      now = t;
      vector?.gl.setStyle(mapStyle(t, keep));
    },
    keepClear(k) {
      // The same again would make every name fade out and in.
      if (plain(k) === plain(keep)) return;
      const renamed = namesOf(k) !== namesOf(keep);
      keep = k;
      if (renamed) for (const id of SMALL_NAMES) if (vector?.gl.getLayer(id)) vector.gl.setFilter(id, placeFilter(id, k.names) as never);
      const s = vector?.gl.getSource("keep") as import("maplibre-gl").GeoJSONSource | undefined;
      s?.setData(keepData(k));
    },
    hush(on) {
      const gl = vector?.gl;
      const turn = ++hushTurn;
      // Back once the map has laid them out around what is new.
      if (!on && gl) {
        let done = false;
        const show = () => { if (!done && turn === hushTurn) { done = true; setNames(gl, true); } };
        gl.once("idle", show);
        setTimeout(show, 250);
        gl.triggerRepaint();
        return;
      }
      if (gl) setNames(gl, false);
    },
    placeNear(lat, lon) {
      let best: string | null = null, far = 6_000;
      try {
        for (const f of vector?.gl.querySourceFeatures("map", { sourceLayer: "place", filter: cls("city", "town", "village", "hamlet", "suburb") as never }) ?? []) {
          if (f.geometry.type !== "Point") continue;
          const [x, y] = f.geometry.coordinates;
          const m = L.latLng(lat, lon).distanceTo([y, x]);
          if (m < far) { far = m; best = String(f.properties["name:en"] ?? f.properties.name ?? "") || best; }
        }
      } catch { /* the style is still loading */ }
      return best;
    },
    destroy() {
      gone = true;
      map.off("zoomstart", farOn);
      map.off("zoomend", farOff);
      if (vector) map.removeLayer(vector.layer);
      raster?.destroy();
    },
  };
}
