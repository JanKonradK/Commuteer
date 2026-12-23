// Moves the map with every frame drawn for real. Leaflet's own zoom animation stretches the last
// picture of the map, which leaves bare edges and thins the lines on the way out.
//
// Two ways to move: `glide` travels to a view that may itself be moving (the panel is still on its
// way), and `hold` puts the map at a view right now, for as long as something else drives it.
import type * as Leaflet from "leaflet";

/** The panel's spring (see useSheetDrag), so the map and the panel arrive together. */
const RATE = 19.5;
const END_MS = 520;
export const glideAt = (ms: number) => (ms >= END_MS ? 1 : 1 - (1 + (RATE * ms) / 1000) * Math.exp((-RATE * ms) / 1000));

export interface View { center: Leaflet.LatLng; zoom: number }

type Renderer = { _onZoomEnd?(): void; _update?(): void };
type Inner = Leaflet.Map & {
  _stop(): void;
  _move(center: Leaflet.LatLng, zoom: number, data?: object): void;
  _moveStart(zoomChanged: boolean, noMoveStart?: boolean): void;
  _moveEnd(zoomChanged: boolean): void;
  _getBoundsCenterZoom(b: Leaflet.LatLngBounds, o: Leaflet.FitBoundsOptions): View;
  _renderer?: Renderer;
  _paneRenderers?: Record<string, Renderer>;
  /** What moves it now; undefined at rest. */
  _by?: "glide" | "hold";
};

/** Ends a move where it is, with the events the layers wait for. */
export function stopMove(map: Leaflet.Map): void {
  (map as Inner)._stop?.();
}
export const moving = (map: Leaflet.Map) => (map as Inner)._by;

/** The view that fits `bounds` into the part of the map that `options` leaves. */
export const fitView = (map: Leaflet.Map, bounds: Leaflet.LatLngBounds, options: Leaflet.FitBoundsOptions): View =>
  (map as Inner)._getBoundsCenterZoom(bounds, options);

function begin(m: Inner, by: "glide" | "hold", ended?: () => void): () => void {
  m._stop();
  const done = () => {
    ended?.();
    delete (m as { _stop?: unknown })._stop;
    m._by = undefined;
    m._moveEnd(true);
  };
  m._by = by;
  // A finger on the map (or the next move) takes over from here.
  m._stop = () => { done(); m._stop(); };
  m._moveStart(true, false);
  return done;
}

function put(m: Inner, v: View): void {
  // "pinch" tells the layers to place themselves again even when only the centre changed.
  m._move(v.center, v.zoom, { flyTo: true, pinch: true });
  // Lines keep their width: they are drawn again at this zoom, not scaled.
  for (const r of new Set([m._renderer, ...Object.values(m._paneRenderers ?? {})])) { r?._onZoomEnd?.(); r?._update?.(); }
}

/** Travels to `aim()`, asked again every frame. `anchor` crosses the screen in a straight line while the zoom changes around it. */
export function glide(map: Leaflet.Map, aim: () => View, anchor: Leaflet.LatLng, animate: boolean): void {
  const m = map as Inner;
  const size = map.getSize();
  const v0: View = { center: map.getCenter(), zoom: map.getZoom() }, v1 = aim();
  const spot = (v: View) => map.project(anchor, v.zoom).subtract(map.project(v.center, v.zoom));
  const way = spot(v1).distanceTo(spot(v0));
  const far = way > Math.max(size.x, size.y) * 1.5 || Math.abs(v1.zoom - v0.zoom) > 5;
  if (!animate || far || !size.x) { m._stop(); map.setView(v1.center, v1.zoom, { animate: false }); return; }
  // Between two scales it turns on the one point that both views show in the same place, so
  // nothing swings across the screen on the way.
  const s0 = 2 ** v0.zoom, s1 = 2 ** v1.zoom;
  if (Math.abs(v1.zoom - v0.zoom) > 1) anchor = map.unproject(map.project(v0.center, 0).multiplyBy(s0).subtract(map.project(v1.center, 0).multiplyBy(s1)).divideBy(s0 - s1), 0);
  const from = spot(v0);
  let raf = 0;
  const done = begin(m, "glide", () => cancelAnimationFrame(raf));
  const start = performance.now();
  const frame = () => {
    const v = aim(), p = glideAt(performance.now() - start);
    if (p >= 1) { put(m, v); done(); return; }
    // Asked for first: a listener may stop the glide from inside `put`.
    raf = requestAnimationFrame(frame);
    const zoom = v0.zoom + (v.zoom - v0.zoom) * p;
    put(m, { zoom, center: map.unproject(map.project(anchor, zoom).subtract(from.add(spot(v).subtract(from).multiplyBy(p))), zoom) });
  };
  frame();
}

const holds = new WeakMap<Leaflet.Map, () => void>();

/** Puts the map at `v` now. Something else decides where it goes next, until `release`. */
export function hold(map: Leaflet.Map, v: View): void {
  const m = map as Inner;
  if (!map.getSize().x) return;
  // Where it is already: starting a move for nothing would blink the names.
  if (m._by !== "hold" && Math.abs(map.getZoom() - v.zoom) < 0.01 && map.latLngToContainerPoint(v.center).distanceTo(map.getSize().divideBy(2)) < 2) return;
  if (m._by !== "hold") holds.set(map, begin(m, "hold"));
  put(m, v);
}

export function release(map: Leaflet.Map): void {
  if ((map as Inner)._by === "hold") holds.get(map)?.();
}
