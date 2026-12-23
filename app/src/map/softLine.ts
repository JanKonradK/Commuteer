// A road seen from far away: its small zigzags go, and its bends are round. Close up it is the
// road as it is. Worked out in pixels every time Leaflet draws the line, so it holds while zooming.
import type * as Leaflet from "leaflet";

type P = { x: number; y: number };

/** How round the bends are and how much of the zigzag goes, in pixels, at a Leaflet zoom. */
export function softness(zoom: number): { radius: number; tolerance: number } {
  const far = Math.min(1, Math.max(0, 14 - zoom)); // all of it up to 13, nothing from 14
  return { radius: 8 * far, tolerance: 0.6 + 1.4 * far };
}

/** An SVG path through `parts` with its corners rounded by up to `radius`. */
export function softPath(parts: readonly (readonly P[])[], radius: number): string {
  const n = (v: number) => Math.round(v * 10) / 10;
  let d = "";
  for (const pts of parts) {
    if (!pts.length) continue;
    d += `M${n(pts[0].x)} ${n(pts[0].y)}`;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i], c = pts[i + 1];
      const before = Math.hypot(b.x - a.x, b.y - a.y), after = c ? Math.hypot(c.x - b.x, c.y - b.y) : 0;
      const r = Math.min(radius, before / 2, after / 2);
      if (!c || r < 0.5) { d += `L${n(b.x)} ${n(b.y)}`; continue; }
      const from = { x: b.x + ((a.x - b.x) * r) / before, y: b.y + ((a.y - b.y) * r) / before };
      const to = { x: b.x + ((c.x - b.x) * r) / after, y: b.y + ((c.y - b.y) * r) / after };
      d += `L${n(from.x)} ${n(from.y)}Q${n(b.x)} ${n(b.y)} ${n(to.x)} ${n(to.y)}`;
    }
  }
  return d || "M0 0";
}

interface Inner {
  _map?: Leaflet.Map; _parts: P[][]; options: Leaflet.PolylineOptions;
  _renderer: { _setPath?(layer: unknown, d: string): void; _updatePoly(layer: unknown): void };
  _simplifyPoints(): void; _updatePath(): void;
}
/** `line`, drawn that way. Call it before the line is on the map. */
export function soft<T extends Leaflet.Polyline>(line: T): T {
  const l = line as unknown as Inner;
  const simplify = l._simplifyPoints;
  if (!simplify) return line;
  l._simplifyPoints = function () {
    if (this._map) this.options.smoothFactor = softness(this._map.getZoom()).tolerance;
    simplify.call(this);
  };
  l._updatePath = function () {
    const radius = this._map ? softness(this._map.getZoom()).radius : 0;
    if (radius < 0.5 || !this._renderer._setPath) this._renderer._updatePoly(this);
    else this._renderer._setPath(this, softPath(this._parts, radius));
  };
  return line;
}
