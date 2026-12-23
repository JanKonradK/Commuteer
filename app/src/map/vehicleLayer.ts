// Keyed vehicle layer (#110–#115, #139, #140, #149).
//
// - `Map<tripId, {marker, halo, zone}>`, diffed per snapshot: markers are created once and
//   then only `setLatLng` / `setIcon` when something visible changed (#110), so an open
//   tooltip or keyboard focus survives a refresh.
// - 60 fps glide (#111): between polls a live bus dead-reckons along its shape at its fused
//   speed (0 when dwelling); on a new fix the shown position blends predicted -> observed
//   with the shared `gentle` spring; errors > 400 m snap. One subscription on the shared
//   frame loop moves only DOM markers and <= 3 SVG halos; canvas vectors redraw per poll.
// - Vehicles standing together share one label with a colour-coded part each; tapping a part
//   picks that vehicle. Regrouped on every poll, zoom, and once a second while gliding.
// - Heading (#112): `--hdg` on the pill, shortest-arc so 350 -> 10 turns 20 deg, not 340.
// - Vectors on `L.canvas({padding: 0.5})`; <= 3 halos on a dedicated SVG `halo` pane so CSS
//   keyframes can pulse them (#113/#114). Corridor bands only for the ridden/selected bus (#115).
// - Ghost pill for no-GPS estimates, struck pill for cancellations (#139); z-order rider >
//   selected > A1/A2 > regional and regional estimates hidden below z13 (#140); markers are
//   keyboard-focusable buttons with a spoken label (#149).

import type * as Leaflet from "leaflet";
import { BADGE_TEXT } from "../components/RouteBadge";
import { subscribeFrame } from "../motion/frameLoop";
import { atRest, SPRINGS, type SpringState, substep, SUBSTEP_S } from "../motion/spring";
import { isReducedMotion } from "../motion/useReducedMotion";
import { TRAIN_BODY, TRAIN_RAILS } from "../icons";
import { escapeHtml, fmtDuration } from "../lib/format";
import type { LiveBusOnMap } from "../lib/liveRadar";
import railLinesJson from "../data/rail-lines.json";
import type { LiveTrain } from "../lib/irishRail";
import { haversineM, type LatLon, pointAtDistance, projectPointToPolyline } from "../lib/polyline";
import type { ZoneBands } from "../lib/realWorld";

export const GLIDE_SNAP_M = 400;
/** Dead reckoning never runs further than this past the last fix (polls are 20 s). */
export const MAX_RECKON_S = 60;
/** This close past a stop still counts as standing at it. */
const AT_STOP_M = 25;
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
  /** Away from its road: how late it is means nothing there. */
  offRoute?: boolean;
  radiusM: number;
  /** Compass heading in degrees (shape tangent, else GPS bearing), null if unknown. */
  headingDeg: number | null;
  /** Fused ground speed (m/s) for dead reckoning; 0 when dwelling. */
  speedMps: number;
  /** Road line and current distance along it, for gliding along the road. */
  shapeLine?: LatLon[] | null;
  alongM?: number | null;
  /** Metres along the shape to the next stop: gliding between fixes never goes past it. */
  stopM?: number | null;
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
export function vehicleAriaLabel(item: Pick<VehicleItem, "route" | "headsign" | "canceled" | "hasGps" | "gpsAgeS" | "delayMin" | "offRoute">): string {
  const head = `${item.route} to ${item.headsign}`;
  if (item.canceled) return `${head}, cancelled`;
  const gps = item.hasGps
    ? `live GPS ${fmtDuration(item.gpsAgeS ?? 0)} ago`
    : "estimated position, no GPS";
  return `${head}, ${item.offRoute ? "off its usual route" : lateText(item.delayMin)}, ${gps}`;
}

/** The angle to animate to so the turn from `from` is the short way (continuous degrees). */
export function shortestArc(from: number, to: number): number {
  const d = ((((to - from) % 360) + 540) % 360) - 180;
  return from + d;
}

/** How much of the road ahead the heading is taken over: about 24 px of it as you see it, at least 60 m. */
export const headingReach = (zoom: number): number => Math.max(60, (24 * 93_300) / 2 ** zoom);

/** Compass bearing of the line around `alongM`, over enough road to ignore a kink at a stop (#112). */
export function tangentHeading(line: readonly LatLon[], alongM: number, reach = 60): number | null {
  if (line.length < 2) return null;
  let a: LatLon | null = null, b: LatLon | null = null;
  // Into a stop and out again the road doubles back: then the way it goes on counts.
  for (const span of [reach, reach * 2, reach * 4, reach * 8]) {
    // Mostly the road ahead: at a bend it points the way it goes, not the way it came.
    a = pointAtDistance(line, Math.max(0, alongM - span / 4));
    b = pointAtDistance(line, alongM + span);
    if (a && b && haversineM(a, b) > 0.7 * (span + Math.min(span / 4, alongM))) break;
  }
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
  // A1 and A2 keep their own colour when picked, so they need a ring to show it.
  if (/^A[12]$/.test(item.route) && (item.tripId === ctx.riderTripId || item.tripId === ctx.selectedTripId)) cls.push("ringed");
  return cls.join(" ");
}

const RAIL_GLYPH =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path fill="currentColor" stroke="none" fill-rule="evenodd" d="' + TRAIN_BODY + '"/><path d="' + TRAIN_RAILS + '"/></svg>';

const isTrain = (item: Pick<VehicleItem, "tripId">) => item.tripId.startsWith("train:");

/** "+5m" beside the route once it is 2 minutes off, early or late; nothing for estimates. */
export function lateBadge(item: Pick<VehicleItem, "delayMin" | "hasGps" | "canceled" | "offRoute">): string {
  const m = Math.round(item.delayMin);
  if (!item.hasGps || item.canceled || item.offRoute || Math.abs(m) < 2) return "";
  return m > 0 ? `+${m}m` : `\u2212${-m}m`;
}

function pillInner(item: VehicleItem): string {
  const chevron = item.headingDeg === null || isTrain(item) ? "" : `<span class="v-hdg" aria-hidden="true"></span>`;
  const late = lateBadge(item);
  const how = item.delayMin >= 5 ? " bad" : item.delayMin >= 2 ? " slow" : "";
  return `${chevron}${isTrain(item) ? RAIL_GLYPH : `<span>${escapeHtml(item.route)}</span>`}${late ? `<span class="v-late${how}">${late}</span>` : ""}`;
}

/** One vehicle's part of a label. `button` makes it separately tappable inside a shared label. */
export function pillHtml(item: VehicleItem, ctx: VehicleLayerContext, hdg: number | null, button = false): string {
  const style = `--vc:${escapeHtml(item.color)};--vt:${BADGE_TEXT};--vl:${escapeHtml(item.color)}${hdg === null ? "" : `;--hdg:${Math.round(hdg)}deg`}`;
  const attrs = `class="${pillClasses(item, ctx)}" data-trip="${escapeHtml(item.tripId)}" style="${style}"`;
  return button
    ? `<button type="button" ${attrs} aria-label="${escapeHtml(vehicleAriaLabel(item))}">${pillInner(item)}</button>`
    : `<div ${attrs}>${pillInner(item)}</div>`;
}

/** Rough label width in px, for deciding which labels touch. */
export function labelWidth(item: VehicleItem): number {
  const text = isTrain(item) ? 13 : item.route.length * 8;
  return Math.max(34, 14 + text + (item.headingDeg === null || isTrain(item) ? 0 : 12) + lateBadge(item).length * 7) + 2;
}

export const LABEL_H = 28;
/** More than this in one place: the rest become "3 more", which zooms in. */
export const MAX_IN_LABEL = 3;
const MORE_W = 62;

type Box = { left: number; top: number; right: number; bottom: number };

export interface LabelBox {
  id: string;
  x: number;
  y: number;
  w: number;
}

/** Labels that would touch, joined into groups. `boxes` in priority order: the first leads. */
export function groupLabels(boxes: readonly LabelBox[]): string[][] {
  const groups = boxes.map((b) => ({ x: b.x, y: b.y, ids: [b.id], ws: [b.w] }));
  const width = (g: { ws: number[] }) => g.ws.slice(0, MAX_IN_LABEL).reduce((a, w) => a + w, 0) + (g.ws.length > MAX_IN_LABEL ? MORE_W : 0);
  for (let merged = true; merged; ) {
    merged = false;
    for (let i = 0; i < groups.length; i++) {
      for (let j = groups.length - 1; j > i; j--) {
        const [a, b] = [groups[i], groups[j]];
        if (Math.abs(a.x - b.x) >= (width(a) + width(b)) / 2 || Math.abs(a.y - b.y) >= LABEL_H) continue;
        a.ids.push(...b.ids);
        a.ws.push(...b.ws);
        groups.splice(j, 1);
        merged = true;
      }
    }
  }
  return groups.map((g) => g.ids);
}

/** Position after `elapsedS` of dead reckoning along the shape (#111), no further than its next stop; null without a shape. */
export function deadReckon(item: Pick<VehicleItem, "shapeLine" | "alongM" | "speedMps" | "stopM">, elapsedS: number): LatLon | null {
  if (!item.shapeLine || item.shapeLine.length < 2 || item.alongM === null || item.alongM === undefined) return null;
  const s = Math.max(0, Math.min(MAX_RECKON_S, elapsedS));
  return pointAtDistance(item.shapeLine, Math.min(item.alongM + Math.max(0, item.speedMps) * s, Math.max(item.alongM, item.stopM ?? Infinity)));
}

/** Map a radar bus to a layer item (colour from the caller: route identity or delay status). */
export function busToVehicleItem(b: LiveBusOnMap, color: string, reach = 60): VehicleItem {
  const line = b.shape?.shape.line ?? null;
  const alongM = b.estimate.alongM ?? null;
  // Without GPS it is drawn on its road, so it points along the road there.
  const on = line && !b.hasGps ? projectPointToPolyline([b.lat, b.lon], line) : null;
  const headingAt = on && on.offsetM < 250 ? on.alongM : alongM;
  const tangent = line && headingAt !== null ? tangentHeading(line, headingAt, reach) : null;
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
    offRoute: /off the usual/i.test(b.statusText),
    radiusM: b.estimate.uncertaintyRadiusM,
    // Off its road, the road says nothing about where it is heading.
    headingDeg: /off the usual/i.test(b.statusText) ? b.bearing ?? null : tangent ?? b.bearing ?? null,
    speedMps: b.hasGps && !dwelling && b.estimate.speedKmh !== null ? b.estimate.speedKmh / 3.6 : 0,
    // Glide along the road only for live GPS buses projected onto the shape.
    shapeLine: b.hasGps && line ? line : null,
    alongM: b.hasGps ? alongM : null,
    stopM: alongM === null ? null : b.shape?.callDistM.find((m) => m !== null && m >= alongM - AT_STOP_M) ?? null,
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
  /** Time not yet stepped, so frames of any length blend evenly. */
  carry?: number;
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
  /** The trip whose marker shows this vehicle's label (itself unless merged). */
  lead: string;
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
  private groupedAt = 0;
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
          const part = (ev?.originalEvent?.target as Element | null | undefined)?.closest?.<HTMLElement>("[data-trip]");
          if (part?.classList.contains("more")) {
            this.map.setView(marker.getLatLng(), Math.min(this.map.getMaxZoom() || 18, this.map.getZoom() + 2));
            return;
          }
          this.opts.onSelect?.(part?.dataset.trip || item.tripId);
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
          lead: item.tripId,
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
            const el = this.pillElement(e);
            el?.style.setProperty("--hdg", `${Math.round(next)}deg`);
          }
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
      // How far off it may be: only worth a circle when that is far, or when asked for.
      this.halo(e, halos.has(item.tripId) && (!!ctx.showRadius || (item.gpsAgeS ?? 0) > 60), reduced);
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

    this.groupLabels(t);
    this.drawCorridor(visible, ctx);
    this.ensureLoop();
  }

  /** Badges under `rects` (the controls over the map) fade out; one on top of `you` or of a stop's name steps aside. */
  giveWay(rects: readonly Box[], names: readonly Box[], you: LatLon | null): void {
    const me = you ? this.map.latLngToContainerPoint(you) : null;
    for (const e of this.entries.values()) {
      const el = e.marker.getElement();
      if (!el || el.classList.contains("v-merged")) continue;
      const p = this.map.latLngToContainerPoint(e.shown);
      const w = el.offsetWidth / 2 - 2;
      // In place, above or below: the first that covers neither a name nor you.
      const nameAt = (y: number) => names.find((r) => p.x + w > r.left && p.x - w < r.right && y + 14 > r.top && y - 14 < r.bottom);
      const onYou = (y: number) => !!me && Math.abs(p.x - me.x) < w + 12 && Math.abs(y - me.y) < 24;
      const name = nameAt(p.y);
      const first = name && !onYou(p.y) && p.y >= (name.top + name.bottom) / 2 ? 28 : -28;
      const dy = !name && !onYou(p.y) ? 0 : [first, -first].find((d) => !nameAt(p.y + d) && !onYou(p.y + d)) ?? first;
      const lift = dy < 0, y = p.y + dy;
      el.classList.toggle("v-drop", dy > 0);
      const focus = e.item.tripId === this.context.selectedTripId || e.item.tripId === this.context.riderTripId;
      el.classList.toggle("v-lift", lift);
      el.classList.toggle("v-under", !focus && rects.some((r) => p.x + w > r.left - 4 && p.x - w < r.right + 4 && y + 14 > r.top - 4 && y - 14 < r.bottom + 4));
    }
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
        let carry = dtMs / 1000 + (m.carry ?? 0);
        while (carry >= SUBSTEP_S) {
          m.blend = substep(m.blend, 1, SPRINGS.gentle);
          carry -= SUBSTEP_S;
        }
        m.carry = carry;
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
    if (wrote && t - this.groupedAt > 1000) this.groupLabels(t);
    return moving;
  }

  // ---- internals ----

  private iconKey(item: VehicleItem, ctx: VehicleLayerContext): string {
    return `${pillClasses(item, ctx)}|${item.route}|${item.color}|${item.headingDeg === null ? 0 : 1}|${lateBadge(item)}`;
  }

  private icon(item: VehicleItem, ctx: VehicleLayerContext, hdg: number | null): Leaflet.DivIcon {
    return this.labelIcon(`<div class="map-vehicle-group">${pillHtml(item, ctx, hdg)}</div>`, labelWidth(item));
  }

  /** The tap target is 44 px high; the label itself is 28. */
  private labelIcon(html: string, w: number): Leaflet.DivIcon {
    const width = Math.max(44, w + 4);
    return this.L.divIcon({ className: "map-vehicle-wrap", html, iconSize: [width, 44], iconAnchor: [width / 2, 22] });
  }

  private pillElement(e: Entry): HTMLElement | null {
    const root = (this.entries.get(e.lead) ?? e).marker.getElement();
    return [...(root?.querySelectorAll<HTMLElement>("[data-trip]") ?? [])].find((el) => el.dataset.trip === e.item.tripId) ?? null;
  }

  /** Join labels that touch: the most important vehicle carries the label, the others hide theirs. */
  private groupLabels(t: number): void {
    this.groupedAt = t;
    const ctx = this.context;
    const order = [...this.entries.values()].sort(
      (a, b) => vehicleZ(b.item, ctx) - vehicleZ(a.item, ctx) || (a.item.tripId < b.item.tripId ? -1 : 1),
    );
    const boxes = order.map((e) => {
      const p = this.map.latLngToLayerPoint(e.shown);
      return { id: e.item.tripId, x: p.x, y: p.y, w: labelWidth(e.item) };
    });
    // The bus you are on never shares its label: what stands on it waits until there is room.
    const mine = boxes.find((b) => b.id === ctx.riderTripId);
    const hidden = new Set(mine ? boxes.filter((b) => b !== mine && Math.abs(b.x - mine.x) < (b.w + mine.w) / 2 && Math.abs(b.y - mine.y) < LABEL_H).map((b) => b.id) : []);
    for (const id of hidden) {
      const e = this.entries.get(id)!;
      e.lead = id;
      e.marker.getElement()?.classList.add("v-merged");
    }
    const groups = groupLabels(boxes.filter((b) => !hidden.has(b.id)));
    for (const ids of groups) {
      const members = ids.map((id) => this.entries.get(id)!);
      const lead = members[0];
      for (const m of members) m.lead = lead.item.tripId;
      const single = members.length === 1;
      const key = single ? this.iconKey(lead.item, ctx) : members.map((m) => `${m.item.tripId}:${this.iconKey(m.item, ctx)}`).join("&");
      if (key !== lead.iconKey) {
        lead.iconKey = key;
        if (single) lead.marker.setIcon(this.icon(lead.item, ctx, lead.hdg));
        else {
          // The leader always stays in view; the shown ones read in route order.
          const shown = members.slice(0, MAX_IN_LABEL).sort((a, b) => a.item.route.localeCompare(b.item.route, "en", { numeric: true }));
          const rest = members.length - shown.length;
          const more = rest ? `<button type="button" class="map-vehicle-pill more" data-trip="" aria-label="${rest} more here, zoom in">${rest} more</button>` : "";
          const w = shown.reduce((a, m) => a + labelWidth(m.item), rest ? MORE_W : 0);
          lead.marker.setIcon(this.labelIcon(`<div class="map-vehicle-group shared">${shown.map((m) => pillHtml(m.item, ctx, m.hdg, true)).join("")}${more}</div>`, w));
        }
        this.stats.setIcon++;
      }
      for (const m of members) {
        m.marker.getElement()?.classList.toggle("v-merged", m !== lead);
        this.a11y(m, m === lead && !single ? members.length : 0);
      }
    }
  }

  private a11y(e: Entry, together = 0): void {
    const label = together ? `${together} vehicles together` : vehicleAriaLabel(e.item);
    const role = together ? "group" : "button";
    const el = e.marker.getElement();
    if (!el) return;
    if (e.label === label && el.getAttribute("role") === role) return;
    e.label = label;
    el.setAttribute("role", role);
    el.setAttribute("aria-label", label);
    el.setAttribute("tabindex", together ? "-1" : "0");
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
        weight: 1.5,
        opacity: 0.4,
        fillColor: e.item.color,
        fillOpacity: 0.05,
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
    // Said in words on the panel ("Estimated"); drawn only when asked for.
    const it = ctx.showRadius ? corridorTrip(items, ctx) : null;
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
