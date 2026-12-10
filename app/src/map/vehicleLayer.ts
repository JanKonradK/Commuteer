// Keyed vehicle layer (#110–#115, #139, #140, #149).
//
// - `Map<tripId, {marker, halo, zone}>`, diffed per snapshot: markers are created once and
//   then only `setLatLng` / `setIcon` when something visible changed (#110), so an open
//   tooltip or keyboard focus survives a refresh.
// - 60 fps glide (#111): between polls a live bus dead-reckons along its shape at its fused
//   speed (0 when dwelling); on a new fix the shown position blends predicted -> observed
//   with the shared `gentle` spring; errors > 400 m snap. One subscription on the shared
//   frame loop moves only DOM markers and <= 3 SVG halos; canvas vectors redraw per poll.
// - Heading (#112): `--hdg` on the pill, shortest-arc so 350 -> 10 turns 20 deg, not 340.
// - Vectors on `L.canvas({padding: 0.5})`; <= 3 halos on a dedicated SVG `halo` pane so CSS
//   keyframes can pulse them (#113/#114). Corridor bands only for the ridden/selected bus (#115).
// - Ghost pill for no-GPS estimates, struck pill for cancellations (#139); z-order rider >
//   selected > A1/A2 > regional and regional estimates hidden below z13 (#140); markers are
//   keyboard-focusable buttons with a spoken label (#149).

import type * as Leaflet from "leaflet";
import { subscribeFrame } from "../motion/frameLoop";
import { atRest, SPRINGS, type SpringState, substep, SUBSTEP_S } from "../motion/spring";
import { isReducedMotion } from "../motion/useReducedMotion";
import type { LiveBusOnMap } from "../lib/liveRadar";
import railLinesJson from "../data/rail-lines.json";
import type { LiveTrain } from "../lib/irishRail";
import { haversineM, type LatLon, pointAtDistance, projectPointToPolyline } from "../lib/polyline";
import type { ZoneBands } from "../lib/realWorld";

export const GLIDE_SNAP_M = 400;
/** Dead reckoning never runs further than this past the last fix (polls are 20 s). */
export const MAX_RECKON_S = 60;
export const MAX_HALOS = 3;
export const REGIONAL_ESTIMATE_MIN_ZOOM = 13;
export const HALO_PANE = "halo";

export interface VehicleItem {
  tripId: string;
  route: string;
  headsign: string;
  lat: number;
  lon: number;
  /** Route identity / status colour for the pill outline. */
  color: string;
  hasGps: boolean;
  canceled: boolean;
  isTown: boolean;
  gpsAgeS: number | null;
  delayMin: number;
  radiusM: number;
  /** Compass heading in degrees (shape tangent, else GPS bearing), null if unknown. */
  headingDeg: number | null;
  /** Fused ground speed (m/s) for dead reckoning; 0 when dwelling. */
  speedMps: number;
  /** Road line and current distance along it, for gliding along the road. */
  shapeLine?: LatLon[] | null;
  alongM?: number | null;
  zoneBands?: ZoneBands | null;
}

export interface VehicleLayerContext {
  zoom: number;
  riderTripId?: string | null;
  selectedTripId?: string | null;
  hoverTripId?: string | null;
  /** Show uncertainty rings for every bus (canvas). */
  showRadius?: boolean;
  reducedMotion?: boolean;
  nowMs?: number;
}

// ---- Pure helpers ----------------------------------------------------------------------------

/** rider > selected > A1/A2 > regional (#140). */
export function vehicleZ(item: Pick<VehicleItem, "tripId" | "isTown">, ctx: VehicleLayerContext): number {
  if (item.tripId === ctx.riderTripId) return 1400;
  if (item.tripId === ctx.selectedTripId) return 1200;
  return item.isTown ? 900 : 700;
}

/** Regional estimates are hidden below z13 unless ridden or selected (#140). */
export function vehicleVisible(item: Pick<VehicleItem, "tripId" | "isTown" | "hasGps">, ctx: VehicleLayerContext): boolean {
  if (item.tripId === ctx.riderTripId || item.tripId === ctx.selectedTripId) return true;
  return item.isTown || item.hasGps || ctx.zoom >= REGIONAL_ESTIMATE_MIN_ZOOM;
}

function lateText(delayMin: number): string {
  const m = Math.round(delayMin);
  if (m > 0) return `${m} min late`;
  if (m < 0) return `${-m} min early`;
  return "on time";
}

/** "A1 to TUS, 2 min late, live GPS 20 s ago" (#149). */
export function vehicleAriaLabel(item: Pick<VehicleItem, "route" | "headsign" | "canceled" | "hasGps" | "gpsAgeS" | "delayMin">): string {
  const head = `${item.route} to ${item.headsign}`;
  if (item.canceled) return `${head}, cancelled`;
  const gps = item.hasGps
    ? `live GPS ${item.gpsAgeS !== null && item.gpsAgeS < 60 ? `${Math.max(0, Math.round(item.gpsAgeS))} s` : `${Math.round((item.gpsAgeS ?? 0) / 60)} min`} ago`
    : "estimated position, no GPS";
  return `${head}, ${lateText(item.delayMin)}, ${gps}`;
}

/** The angle to animate to so the turn from `from` is the short way (continuous degrees). */
export function shortestArc(from: number, to: number): number {
  const d = ((((to - from) % 360) + 540) % 360) - 180;
  return from + d;
}

/** Compass bearing of the line at `alongM` (#112). */
export function tangentHeading(line: readonly LatLon[], alongM: number): number | null {
  if (line.length < 2) return null;
  const a = pointAtDistance(line, Math.max(0, alongM - 15));
  const b = pointAtDistance(line, alongM + 15);
  if (!a || !b || (a[0] === b[0] && a[1] === b[1])) return null;
  const rad = Math.PI / 180;
  const x = (b[1] - a[1]) * Math.cos(((a[0] + b[0]) / 2) * rad);
  const y = b[0] - a[0];
  return ((Math.atan2(x, y) / rad) + 360) % 360;
}

/** Up to 3 halo trips: rider, selected, hover; live GPS only (#114). */
export function haloTrips(items: readonly VehicleItem[], ctx: VehicleLayerContext): string[] {
  const live = new Set(items.filter((i) => i.hasGps && !i.canceled).map((i) => i.tripId));
  const out: string[] = [];
  for (const t of [ctx.riderTripId, ctx.selectedTripId, ctx.hoverTripId]) {
    if (t && live.has(t) && !out.includes(t)) out.push(t);
  }
  return out.slice(0, MAX_HALOS);
}

/** The bus whose 2-band corridor is drawn: the ridden one, else the selected one (#115). */
export function corridorTrip(items: readonly VehicleItem[], ctx: VehicleLayerContext): VehicleItem | null {
  for (const t of [ctx.riderTripId, ctx.selectedTripId]) {
    const it = t ? items.find((i) => i.tripId === t) : undefined;
    if (it?.zoneBands && it.zoneBands.p90.length >= 2) return it;
  }
  return null;
}

/** Pill classes + label: part of the icon key, so an unchanged bus never gets `setIcon`. */
export function pillClasses(item: VehicleItem, ctx: VehicleLayerContext): string {
  const cls = ["map-vehicle-pill", item.hasGps ? "live" : "est"];
  if (!item.hasGps) cls.push("ghost");
  if (item.canceled) cls.push("struck");
  if (item.tripId === ctx.riderTripId) cls.push("riding");
  if (item.tripId === ctx.selectedTripId) cls.push("selected");
  return cls.join(" ");
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function pillHtml(item: VehicleItem, ctx: VehicleLayerContext, hdg: number | null): string {
  const chevron = item.headingDeg === null ? "" : `<span class="v-hdg" aria-hidden="true"></span>`;
  const style = `--vc:${esc(item.color)}${hdg === null ? "" : `;--hdg:${Math.round(hdg)}deg`}`;
  return `<div class="${pillClasses(item, ctx)}" style="${style}"><span class="v-dot"></span><span>${esc(item.route)}</span>${chevron}</div>`;
}

/** Position after `elapsedS` of dead reckoning along the shape (#111); null without a shape. */
export function deadReckon(item: Pick<VehicleItem, "shapeLine" | "alongM" | "speedMps">, elapsedS: number): LatLon | null {
  if (!item.shapeLine || item.shapeLine.length < 2 || item.alongM === null || item.alongM === undefined) return null;
  const s = Math.max(0, Math.min(MAX_RECKON_S, elapsedS));
  return pointAtDistance(item.shapeLine, item.alongM + Math.max(0, item.speedMps) * s);
}

/** Map a radar bus to a layer item (colour from the caller: route identity or delay status). */
export function busToVehicleItem(b: LiveBusOnMap, color: string): VehicleItem {
  const line = b.shape?.shape.line ?? null;
  const alongM = b.estimate.alongM ?? null;
  const tangent = line && alongM !== null ? tangentHeading(line, alongM) : null;
  const dwelling = b.vehicle?.status === 1;
  return {
    tripId: b.tripId,
    route: b.route,
    headsign: b.headsign,
    lat: b.lat,
    lon: b.lon,
    color,
    hasGps: b.hasGps,
    canceled: b.canceled,
    isTown: b.isTownBus,
    gpsAgeS: b.gpsAgeS,
    delayMin: b.estimate.delayS / 60,
    radiusM: b.estimate.uncertaintyRadiusM,
    headingDeg: tangent ?? b.bearing ?? null,
    speedMps: b.hasGps && !dwelling && b.estimate.speedKmh !== null ? b.estimate.speedKmh / 3.6 : 0,
    // Glide along the road only for live GPS buses projected onto the shape.
    shapeLine: b.hasGps && line ? line : null,
    alongM: b.hasGps ? alongM : null,
    zoneBands: b.estimate.zoneBands ?? null,
  };
}

export function canvasSupported(): boolean {
  try {
    return typeof document !== "undefined" && !!document.createElement("canvas").getContext?.("2d");
  } catch {
    return false;
  }
}

// ---- The layer ---------------------------------------------------------------------------------

interface Motion {
  /** Where the latest fix says the bus is, and when we learnt it (frame-loop clock). */
  base: VehicleItem;
  baseAt: number;
  /** Shown position when the fix arrived; blended away by the spring. */
  from: LatLon;
  blend: SpringState;
  blending: boolean;
}

interface Entry {
  item: VehicleItem;
  marker: Leaflet.Marker;
  halo: Leaflet.Circle | null;
  ring: Leaflet.Circle | null;
  iconKey: string;
  label: string;
  hdg: number | null;
  shown: LatLon;
  motion: Motion | null;
}

export interface VehicleLayerStats {
  created: number;
  removed: number;
  setLatLng: number;
  setIcon: number;
  /** Frames that moved at least one marker. */
  frames: number;
}

export interface VehicleLayerOptions {
  onSelect?: (tripId: string) => void;
  onHover?: (tripId: string | null) => void;
  /** Vector renderer; defaults to `L.canvas({padding: 0.5})` (SVG when canvas is unavailable). */
  renderer?: Leaflet.Renderer;
  now?: () => number;
}

const nowMs = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

export class VehicleLayer {
  readonly entries = new Map<string, Entry>();
  readonly stats: VehicleLayerStats = { created: 0, removed: 0, setLatLng: 0, setIcon: 0, frames: 0 };
  private readonly group: Leaflet.LayerGroup;
  private readonly vectors: Leaflet.LayerGroup;
  private readonly vectorRenderer: Leaflet.Renderer;
  private readonly haloRenderer: Leaflet.Renderer;
  private corridor: Leaflet.Polyline[] = [];
  /** The context of the last update (for tests and diagnostics). */
  context: VehicleLayerContext = { zoom: 13 };
  private unsubscribe: (() => void) | null = null;
  private readonly now: () => number;

  constructor(
    private readonly L: typeof Leaflet,
    private readonly map: Leaflet.Map,
    private readonly opts: VehicleLayerOptions = {},
  ) {
    this.now = opts.now ?? nowMs;
    if (!map.getPane(HALO_PANE)) {
      const pane = map.createPane(HALO_PANE);
      pane.style.zIndex = "590"; // above overlays (400), below markers (600)
      pane.style.pointerEvents = "none";
    }
    this.haloRenderer = L.svg({ pane: HALO_PANE });
    this.vectorRenderer = opts.renderer ?? (canvasSupported() ? L.canvas({ padding: 0.5 }) : L.svg());
    this.vectors = L.layerGroup().addTo(map);
    this.group = L.layerGroup().addTo(map);
  }

  get size(): number {
    return this.entries.size;
  }

  /** Halo paths currently on the SVG pane (<= 3). */
  get haloCount(): number {
    let n = 0;
    for (const e of this.entries.values()) if (e.halo) n++;
    return n;
  }

  get corridorCount(): number {
    return this.corridor.length;
  }

  /** Apply one snapshot: add, update and remove markers without recreating survivors. */
  update(items: readonly VehicleItem[], ctx: VehicleLayerContext): void {
    const { L } = this;
    this.context = ctx;
    const reduced = ctx.reducedMotion ?? isReducedMotion();
    const t = this.now();
    const visible = items.filter((i) => vehicleVisible(i, ctx) && Number.isFinite(i.lat) && Number.isFinite(i.lon));
    const keep = new Set(visible.map((i) => i.tripId));

    for (const [id, e] of this.entries) {
      if (keep.has(id)) continue;
      this.group.removeLayer(e.marker);
      if (e.halo) this.halo(e, false);
      if (e.ring) this.vectors.removeLayer(e.ring);
      this.entries.delete(id);
      this.stats.removed++;
    }

    const halos = new Set(haloTrips(visible, ctx));
    for (const item of visible) {
      let e = this.entries.get(item.tripId);
      const hdgTarget = item.headingDeg;
      if (!e) {
        const hdg = hdgTarget;
        const marker = L.marker([item.lat, item.lon], {
          icon: this.icon(item, ctx, hdg),
          zIndexOffset: vehicleZ(item, ctx),
          keyboard: true, // Leaflet makes the icon focusable and turns Enter into a click
        });
        marker.on("click", (ev: Leaflet.LeafletMouseEvent) => {
          if (ev?.originalEvent) L.DomEvent.stopPropagation(ev);
          this.opts.onSelect?.(item.tripId);
        });
        marker.on("mouseover", () => this.opts.onHover?.(item.tripId));
        marker.on("mouseout", () => this.opts.onHover?.(null));
        marker.addTo(this.group);
        e = {
          item,
          marker,
          halo: null,
          ring: null,
          iconKey: this.iconKey(item, ctx),
          label: "",
          hdg,
          shown: [item.lat, item.lon],
          motion: null,
        };
        this.entries.set(item.tripId, e);
        this.stats.created++;
        this.a11y(e);
        if (!reduced) this.startMotion(e, item, t, true);
      } else {
        const prev = e.item;
        e.item = item;
        // Heading: shortest arc, written as a CSS variable (no icon rebuild).
        if (hdgTarget !== null) {
          const next = e.hdg === null ? hdgTarget : shortestArc(e.hdg, hdgTarget);
          if (next !== e.hdg) {
            e.hdg = next;
            const el = e.marker.getElement()?.querySelector<HTMLElement>(".map-vehicle-pill");
            el?.style.setProperty("--hdg", `${Math.round(next)}deg`);
          }
        }
        const key = this.iconKey(item, ctx);
        if (key !== e.iconKey) {
          e.iconKey = key;
          e.marker.setIcon(this.icon(item, ctx, e.hdg));
          this.stats.setIcon++;
        }
        e.marker.setZIndexOffset(vehicleZ(item, ctx));
        this.a11y(e);
        const moved = prev.lat !== item.lat || prev.lon !== item.lon || prev.alongM !== item.alongM || prev.speedMps !== item.speedMps;
        if (moved) {
          const errM = haversineM(e.shown, [item.lat, item.lon]);
          if (reduced || errM > GLIDE_SNAP_M) {
            e.motion = null;
            this.place(e, [item.lat, item.lon]);
          } else {
            this.startMotion(e, item, t, false);
          }
        }
      }
      // Halo (SVG pane, CSS pulse) for <= 3 focused live buses.
      this.halo(e, halos.has(item.tripId), reduced);
      // Uncertainty ring on the canvas, redrawn per poll only.
      if (ctx.showRadius && !halos.has(item.tripId)) {
        const style = {
          color: item.color,
          weight: 1.25,
          opacity: item.hasGps ? 0.55 : 0.4,
          dashArray: item.hasGps ? undefined : "5 5",
          fillColor: item.color,
          fillOpacity: item.hasGps ? 0.08 : 0.05,
          interactive: false,
          renderer: this.vectorRenderer,
        };
        if (!e.ring) e.ring = L.circle([item.lat, item.lon], { ...style, radius: item.radiusM }).addTo(this.vectors);
        else {
          e.ring.setLatLng([item.lat, item.lon]);
          e.ring.setRadius(item.radiusM);
          e.ring.setStyle(style);
        }
      } else if (e.ring) {
        this.vectors.removeLayer(e.ring);
        e.ring = null;
      }
    }

    this.drawCorridor(visible, ctx);
    this.ensureLoop();
  }

  /** Clear everything (layer removed from the map). */
  destroy(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const e of this.entries.values()) if (e.halo) e.halo.remove();
    this.entries.clear();
    this.corridor = [];
    this.group.remove();
    this.vectors.remove();
  }

  /** Advance glides by one frame at frame-loop time `t` (exported for tests). Returns whether anything still moves. */
  step(dtMs: number, t: number): boolean {
    let moving = false;
    let wrote = false;
    for (const e of this.entries.values()) {
      const m = e.motion;
      if (!m) continue;
      const reckon = deadReckon(m.base, (t - m.baseAt) / 1000);
      const target: LatLon = reckon ?? [m.base.lat, m.base.lon];
      let pos = target;
      if (m.blending) {
        let carry = dtMs / 1000;
        while (carry >= SUBSTEP_S) {
          m.blend = substep(m.blend, 1, SPRINGS.gentle);
          carry -= SUBSTEP_S;
        }
        if (atRest(m.blend, 1)) {
          m.blend = { x: 1, v: 0 };
          m.blending = false;
        }
        const k = m.blend.x;
        pos = [m.from[0] + (target[0] - m.from[0]) * k, m.from[1] + (target[1] - m.from[1]) * k];
      }
      if (pos[0] !== e.shown[0] || pos[1] !== e.shown[1]) {
        this.place(e, pos);
        wrote = true;
      }
      const reckoning = !!reckon && m.base.speedMps > 0 && (t - m.baseAt) / 1000 < MAX_RECKON_S;
      if (m.blending || reckoning) moving = true;
      else e.motion = null;
    }
    if (wrote) this.stats.frames++;
    return moving;
  }

  // ---- internals ----

  private iconKey(item: VehicleItem, ctx: VehicleLayerContext): string {
    return `${pillClasses(item, ctx)}|${item.route}|${item.color}|${item.headingDeg === null ? 0 : 1}`;
  }

  private icon(item: VehicleItem, ctx: VehicleLayerContext, hdg: number | null): Leaflet.DivIcon {
    const w = Math.max(44, 26 + item.route.length * 8 + (item.headingDeg === null ? 0 : 8));
    return this.L.divIcon({ className: "map-vehicle-wrap", html: pillHtml(item, ctx, hdg), iconSize: [w, 24], iconAnchor: [w / 2, 12] });
  }

  private a11y(e: Entry): void {
    const label = vehicleAriaLabel(e.item);
    const el = e.marker.getElement();
    if (!el) return;
    if (e.label === label && el.getAttribute("role") === "button") return;
    e.label = label;
    el.setAttribute("role", "button");
    el.setAttribute("aria-label", label);
    el.setAttribute("tabindex", "0");
  }

  private place(e: Entry, pos: LatLon): void {
    e.shown = pos;
    e.marker.setLatLng(pos);
    e.halo?.setLatLng(pos);
    this.stats.setLatLng++;
  }

  private startMotion(e: Entry, item: VehicleItem, t: number, fresh: boolean): void {
    const canReckon = item.hasGps && item.speedMps > 0 && !!item.shapeLine && item.alongM !== null && item.alongM !== undefined;
    if (fresh) {
      e.motion = canReckon ? { base: item, baseAt: t, from: [item.lat, item.lon], blend: { x: 1, v: 0 }, blending: false } : null;
      return;
    }
    e.motion = { base: item, baseAt: t, from: e.shown, blend: { x: 0, v: 0 }, blending: true };
  }

  private halo(e: Entry, on: boolean, reduced = false): void {
    if (!on) {
      if (e.halo) {
        e.halo.remove();
        e.halo = null;
      }
      return;
    }
    const cls = `halo${reduced ? "" : " live"}`;
    if (!e.halo) {
      e.halo = this.L.circle(e.shown, {
        radius: e.item.radiusM,
        renderer: this.haloRenderer,
        pane: HALO_PANE,
        className: cls,
        color: e.item.color,
        weight: 2,
        fillColor: e.item.color,
        fillOpacity: 0.08,
        interactive: false,
      }).addTo(this.map);
    } else {
      e.halo.setRadius(e.item.radiusM);
      e.halo.setStyle({ color: e.item.color, fillColor: e.item.color });
    }
  }

  private drawCorridor(items: readonly VehicleItem[], ctx: VehicleLayerContext): void {
    for (const p of this.corridor) this.vectors.removeLayer(p);
    this.corridor = [];
    const it = corridorTrip(items, ctx);
    if (!it?.zoneBands) return;
    const base = { color: it.color, interactive: false, renderer: this.vectorRenderer, lineCap: "round" as const };
    this.corridor.push(this.L.polyline(it.zoneBands.p90, { ...base, weight: 14, opacity: 0.15 }).addTo(this.vectors));
    if (it.zoneBands.p50.length >= 2) {
      this.corridor.push(this.L.polyline(it.zoneBands.p50, { ...base, weight: 8, opacity: 0.5 }).addTo(this.vectors));
    }
  }

  private ensureLoop(): void {
    if (this.unsubscribe) return;
    let any = false;
    for (const e of this.entries.values()) if (e.motion) any = true;
    if (!any) return;
    this.unsubscribe = subscribeFrame((dt, t) => {
      const keep = this.step(dt, t);
      if (!keep) this.unsubscribe = null;
      return keep;
    });
  }
}

// ---- #125 trains glide on rail geometry ---------------------------------------------------------

/** A train further than this from every rail line is drawn where reported, without gliding. */
export const RAIL_SNAP_MAX_M = 1500;

export interface RailLine {
  id: string;
  name: string;
  coords: LatLon[];
}

export const RAIL_LINES: readonly RailLine[] = (railLinesJson as unknown as { lines: { id: string; name: string; coords: [number, number][] }[] }).lines.map(
  (l) => ({ id: l.id, name: l.name, coords: l.coords.map(([a, b]) => [a, b] as LatLon) }),
);

/** The nearest rail line and the position along it, or null when off every line. */
export function snapToRail(
  lat: number,
  lon: number,
  lines: readonly RailLine[] = RAIL_LINES,
  maxM = RAIL_SNAP_MAX_M,
): { line: RailLine; alongM: number; offsetM: number; point: LatLon } | null {
  let best: { line: RailLine; alongM: number; offsetM: number; point: LatLon } | null = null;
  for (const line of lines) {
    const p = projectPointToPolyline([lat, lon], line.coords);
    if (p && p.offsetM <= maxM && (!best || p.offsetM < best.offsetM)) best = { line, alongM: p.alongM, offsetM: p.offsetM, point: p.point };
  }
  return best;
}

/**
 * A live train as a layer item (key `train:CODE`): snapped onto its rail line, gliding along it
 * at the #038 ground speed in the direction of travel between Irish Rail polls.
 */
export function trainToVehicleItem(tr: LiveTrain, color: string, lines: readonly RailLine[] = RAIL_LINES): VehicleItem {
  const snap = snapToRail(tr.lat, tr.lon, lines);
  const speedMps = tr.status === "R" && (tr.unchangedForS ?? 0) < 120 && tr.speedKmh ? tr.speedKmh / 3.6 : 0;
  let shapeLine: LatLon[] | null = null;
  let alongM: number | null = null;
  let headingDeg = tr.headingDeg ?? null;
  if (snap) {
    // Orient the line so "forward" matches the reported heading (#038).
    const fwd = tangentHeading(snap.line.coords, snap.alongM);
    const reversed = headingDeg !== null && fwd !== null && Math.abs(shortestArc(fwd, headingDeg)) > 90;
    if (reversed) {
      const rev = [...snap.line.coords].reverse();
      const total = rev.reduce((acc, p, i) => (i ? acc + haversineM(rev[i - 1], p) : 0), 0);
      shapeLine = rev;
      alongM = total - snap.alongM;
    } else {
      shapeLine = snap.line.coords;
      alongM = snap.alongM;
    }
    headingDeg = tangentHeading(shapeLine, alongM) ?? headingDeg;
  }
  return {
    tripId: `train:${tr.code}`,
    route: tr.code,
    headsign: tr.direction || tr.route,
    lat: snap ? snap.point[0] : tr.lat,
    lon: snap ? snap.point[1] : tr.lon,
    color,
    hasGps: true,
    canceled: false,
    isTown: false,
    gpsAgeS: null,
    delayMin: tr.lateMin ?? 0,
    radiusM: tr.uncertaintyRadiusM,
    headingDeg,
    speedMps,
    shapeLine,
    alongM,
    zoneBands: null,
  };
}
