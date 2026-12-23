// All-stops layer (#121): canvas dots for every stop group at z >= 15, only hubs below.
// The ring takes the colour of the busiest route at the stop (A1 and A2 have their own,
// the rest are slate). Rebuilt only when the zoom band or pack changes.

import { escapeHtml } from "../lib/format";
import type * as Leaflet from "leaflet";
import { resolveRouteColor, ROUTE_NEUTRAL } from "../brand";
import { getTheme, onMap, paper } from "../lib/theme";
import { type BusPack, type StopGroup } from "../lib/buses";
import { packIndex } from "../lib/packIndex";
import { canvasSupported } from "./vehicleLayer";

export const ALL_STOPS_MIN_ZOOM = 15;
/** A stop group served by this many routes is a hub (shown at every zoom). */
export const HUB_MIN_ROUTES = 3;

export interface StopDot {
  group: StopGroup;
  lat: number;
  lon: number;
  routes: string[];
  hub: boolean;
  color: string;
}

const dotsCache = new WeakMap<BusPack, StopDot[]>();

/** One dot per stop group, with its routes (busiest first) and hub flag. Cached per pack. */
export function stopDots(pack: BusPack): StopDot[] {
  const hit = dotsCache.get(pack);
  if (hit) return hit;
  const idx = packIndex(pack);
  const out: StopDot[] = idx.groups.map((group) => {
    const count = new Map<string, number>();
    let lat = 0;
    let lon = 0;
    for (const s of group.stops) {
      lat += pack.stops[s][2];
      lon += pack.stops[s][3];
      for (const [ti] of idx.callsByStop.get(s) ?? []) {
        const r = pack.routes[pack.trips[ti][1]][1];
        count.set(r, (count.get(r) ?? 0) + 1);
      }
    }
    const routes = [...count.entries()].sort((a, b) => b[1] - a[1]).map(([r]) => r);
    return {
      group,
      lat: lat / group.stops.length,
      lon: lon / group.stops.length,
      routes,
      hub: routes.length >= HUB_MIN_ROUTES,
      // Only the town's own: a dot for every stop in every colour would drown the lines.
      color: /^A[12]$/.test(routes[0] ?? "") ? resolveRouteColor(routes[0]) : ROUTE_NEUTRAL,
    };
  });
  dotsCache.set(pack, out);
  return out;
}

/** Dots to draw at `zoom`: every group at z >= 15, hubs only below. */
export function stopsForZoom(pack: BusPack, zoom: number): StopDot[] {
  const all = stopDots(pack);
  return zoom >= ALL_STOPS_MIN_ZOOM ? all : all.filter((d) => d.hub);
}

export class StopsLayer {
  private readonly group: Leaflet.LayerGroup;
  private readonly renderer: Leaflet.Renderer;
  private key = "";
  count = 0;

  constructor(
    private readonly L: typeof Leaflet,
    map: Leaflet.Map,
    private readonly onSelect: (dot: StopDot) => void,
    renderer?: Leaflet.Renderer,
  ) {
    this.renderer = renderer ?? (canvasSupported() ? L.canvas({ padding: 0.5 }) : L.svg());
    this.group = L.layerGroup().addTo(map);
  }

  update(pack: BusPack | null, zoom: number, visible = true): void {
    const band = zoom >= ALL_STOPS_MIN_ZOOM ? "all" : "hubs";
    const key = `${getTheme()}|${visible}|${band}|${pack ? pack.start + pack.stops.length : ""}`;
    if (key === this.key) return;
    this.key = key;
    this.group.clearLayers();
    this.count = 0;
    if (!pack || !visible) return;
    for (const d of stopsForZoom(pack, zoom)) {
      this.L.circleMarker([d.lat, d.lon], {
        renderer: this.renderer,
        radius: d.hub ? 5 : 3.5,
        weight: 2,
        color: onMap(d.color),
        fillColor: paper(),
        fillOpacity: 1,
      })
        .bindTooltip(escapeHtml(d.group.name), { direction: "top", offset: [0, -5] })
        .on("click", (ev: Leaflet.LeafletMouseEvent) => {
          if (ev?.originalEvent) this.L.DomEvent.stopPropagation(ev);
          this.onSelect(d);
        })
        .addTo(this.group);
      this.count++;
    }
  }

  destroy(): void {
    this.group.remove();
  }
}
