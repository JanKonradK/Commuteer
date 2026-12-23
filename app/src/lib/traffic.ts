// High-traffic & congestion zone detection for Athlone and the Midlands.
// Primary signal: live bus GPS probes (real buses moving slowly or running late on a corridor).
// Secondary signal: known Athlone/Midlands pinch points modulated by live weather & peak periods.

import { dublinLocal } from "./serviceClock";
import type { BusPack } from "./buses";
import { BAND_PERIODS, bandPeriod, type BandPeriod } from "./busOdds";
import { isHoliday, publicHolidayName, schoolHolidayName } from "./irishCalendar";
import { type LatLon, slicePolyline } from "./polyline";
import { haversineM, type ScheduledTripStop, weatherImpact } from "./realWorld";
import { segmentStat, type SegmentsTable } from "./segments";
import { decodedShape, type ShapesFile } from "./shapes";
import type { WeatherHour } from "./weather";

export type TrafficSeverity = "clear" | "moderate" | "heavy" | "severe";

export interface TrafficProbe {
  tripId: string;
  route: string;
  lat: number;
  lon: number;
  delayMin: number;
  speedKmh: number | null;
  hasGps: boolean;
  stoppedAtTerminus?: boolean;
  /** GTFS-RT vehicle status: 1 = stopped at a stop (#131). */
  status?: number | null;
  /** Distance to the nearest stop of the trip, metres (#131). */
  stopDistM?: number | null;
}

/** A probe this close to a stop is dwelling, not moving with traffic (#131). */
export const DWELL_STOP_M = 40;

/** Dwelling buses (status 1, or within 40 m of a stop) say nothing about road speed (#131). */
export function isDwelling(p: Pick<TrafficProbe, "status" | "stopDistM">): boolean {
  return p.status === 1 || (p.stopDistM !== null && p.stopDistM !== undefined && p.stopDistM <= DWELL_STOP_M);
}

export interface TrafficZone {
  id: string;
  name: string;
  corridor: string;
  severity: TrafficSeverity;
  center: [number, number];
  radiusM: number;
  polyline: [number, number][];
  extraDelayMin: number;
  avgSpeedKmh: number | null;
  affectedRoutes: string[];
  probeCount: number;
  /**
   * `typical`: no live probe on this corridor, so it's the usual pattern for the time of
   * day (#048); its colour is capped at moderate. Only live probes produce heavy/severe.
   */
  source: "live-probes" | "live+peak" | "typical" | "clear";
  summary: string;
  /** Typical p50 bus speed on this corridor now, from server segment history (#085/#048). */
  typicalSpeedKmh?: number | null;
  /** Where `polyline` came from: route shapes (#129) or the hand-typed fallback. */
  geometry?: "shape" | "manual";
}

/** Shapes, segment history and stop coordinates that refine zones (#128/#129). */
export interface TrafficContext {
  /** One road line per route (see `routeShapeLines`). */
  shapeLines?: { route: string; line: LatLon[] }[];
  segments?: SegmentsTable | null;
  /** stop id -> [lat, lon], to place segment pairs. */
  stopsById?: Map<string, [number, number]>;
}

interface CorridorDef {
  id: string;
  name: string;
  corridor: string;
  center: [number, number];
  radiusM: number;
  polyline: [number, number][];
  typicalRoutes: string[];
  peakSensitivity: number; // 0.6..1.5
}

/** Real-world Athlone & Midlands traffic pinch points crossed by A1, A2, 466, 70, 72, 73, 763. */
export const ATHLONE_TRAFFIC_CORRIDORS: CorridorDef[] = [
  {
    id: "athlone-town-bridge",
    name: "Athlone Town Bridge & Custume Place",
    corridor: "River Shannon crossing · Church St / Pearse St / Connaught St",
    center: [53.4234, -7.9415],
    radiusM: 420,
    polyline: [
      [53.4227, -7.9472],
      [53.4234, -7.9428],
      [53.4235, -7.9401],
      [53.4241, -7.9372],
      [53.4268, -7.9367],
    ],
    typicalRoutes: ["A1", "A2", "466", "70", "65", "72", "73", "763"],
    peakSensitivity: 1.45,
  },
  {
    id: "golden-island-dublin-rd",
    name: "Golden Island & Dublin Rd Junction",
    corridor: "R446 / Gleeson St / Crescent Junction",
    center: [53.4216, -7.9318],
    radiusM: 380,
    polyline: [
      [53.4244, -7.9359],
      [53.4221, -7.9345],
      [53.4212, -7.9315],
      [53.4207, -7.9265],
    ],
    typicalRoutes: ["A1", "A2", "70", "72", "73"],
    peakSensitivity: 1.25,
  },
  {
    id: "tus-east-campus",
    name: "TUS East Campus & Dublin Rd",
    corridor: "Old Dublin Rd / Athlone Business Park / Kilmartin",
    center: [53.4189, -7.9052],
    radiusM: 460,
    polyline: [
      [53.4198, -7.9125],
      [53.4189, -7.9052],
      [53.4185, -7.8965],
    ],
    typicalRoutes: ["A1", "A2", "70"],
    peakSensitivity: 1.2,
  },
  {
    id: "arcadia-coosan-rd",
    name: "Arcadia, Regional Sports Ctr & Coosan Rd",
    corridor: "Coosan Rd / Primary Care Ctr / Clonbrusk",
    center: [53.4316, -7.9278],
    radiusM: 420,
    polyline: [
      [53.4268, -7.9288],
      [53.4299, -7.9284],
      [53.4328, -7.9276],
      [53.4352, -7.9239],
    ],
    typicalRoutes: ["A2", "466"],
    peakSensitivity: 1.1,
  },
  {
    id: "monksland-m6-j10",
    name: "Monksland / Bellanamullia & M6 J10",
    corridor: "Tuam Rd / Roscommon Rd / Monksland Business Park",
    center: [53.4235, -7.9815],
    radiusM: 520,
    polyline: [
      [53.4214, -7.9912],
      [53.4232, -7.9825],
      [53.4241, -7.9722],
      [53.4229, -7.9625],
    ],
    typicalRoutes: ["A1", "A2", "763"],
    peakSensitivity: 1.15,
  },
  {
    id: "n55-ballymahon-rd",
    name: "N55 Ballymahon Rd & Cornamaddy",
    corridor: "N55 Northbound / Cornamaddy Roundabout",
    center: [53.4435, -7.9162],
    radiusM: 550,
    polyline: [
      [53.4322, -7.9245],
      [53.4385, -7.9195],
      [53.4465, -7.9135],
    ],
    typicalRoutes: ["466", "65"],
    peakSensitivity: 1.05,
  },
  {
    id: "ballymahon-main-st",
    name: "Ballymahon Main St & N55 Bridge",
    corridor: "N55 / Main St / Center Parcs approach",
    center: [53.5625, -7.7642],
    radiusM: 480,
    polyline: [
      [53.5582, -7.7681],
      [53.5625, -7.7642],
      [53.5665, -7.7598],
    ],
    typicalRoutes: ["466"],
    peakSensitivity: 0.9,
  },
];

/** Peak-hour congestion factor for Irish Midlands towns (0 = off-peak, up to 1.0 = peak rush). */
/**
 * Public holidays and the Christmas period are off-peak all day; school holidays have no
 * school run and a lighter morning (#047).
 */
export function peakCongestionFactor(now: Date): { factor: number; label: string | null } {
  const local = dublinLocal(now);
  const day = local.getDay(); // 0 Sun .. 6 Sat
  const h = local.getHours() + local.getMinutes() / 60;
  const weekday = day >= 1 && day <= 5;
  if (isHoliday(now)) return { factor: 0.08, label: publicHolidayName(now) };
  const school = schoolHolidayName(now);

  if (weekday) {
    if (h >= 8.0 && h <= 9.3) return { factor: school ? 0.6 : 0.95, label: school ? `Morning rush (${school})` : "Morning rush" };
    if (h >= 7.4 && h < 8.0) return { factor: school ? 0.35 : 0.5, label: "Early morning build-up" };
    if (h >= 12.75 && h <= 14.1) return { factor: 0.55, label: "Lunchtime town traffic" };
    if (h >= 15.0 && h <= 16.0) return school ? { factor: 0.08, label: null } : { factor: 0.65, label: "School-run peak" };
    if (h >= 16.5 && h <= 18.35) return { factor: 1.0, label: "Evening rush" };
    if (h >= 18.35 && h <= 19.2) return { factor: 0.4, label: "Easing evening traffic" };
    return { factor: 0.08, label: null };
  }
  if (day === 6 && h >= 11.5 && h <= 16.5) {
    return { factor: 0.62, label: "Saturday town centre peak" };
  }
  return { factor: 0.08, label: null };
}

// ---- DBSCAN (#130) ---------------------------------------------------------------------------

export const HOTSPOT_EPS_M = 500;
export const HOTSPOT_MIN_PTS = 2;

/**
 * Density clustering: a point with >= `minPts` neighbours within `eps` (itself included) is
 * a core point; clusters are the connected core points plus their border points. Noise is
 * dropped, so the result never depends on input order and a lone probe is never a cluster.
 */
export function dbscan<T>(points: readonly T[], eps: number, minPts: number, dist: (a: T, b: T) => number): T[][] {
  const n = points.length;
  const label = new Array<number>(n).fill(-2); // -2 unvisited, -1 noise, >= 0 cluster
  const neighbours = (i: number) => {
    const out: number[] = [];
    for (let j = 0; j < n; j++) if (dist(points[i], points[j]) <= eps) out.push(j);
    return out;
  };
  let c = 0;
  for (let i = 0; i < n; i++) {
    if (label[i] !== -2) continue;
    const nb = neighbours(i);
    if (nb.length < minPts) {
      label[i] = -1;
      continue;
    }
    label[i] = c;
    const queue = nb.filter((j) => j !== i);
    while (queue.length) {
      const j = queue.shift()!;
      if (label[j] === -1) label[j] = c; // border point
      if (label[j] !== -2) continue;
      label[j] = c;
      const nb2 = neighbours(j);
      if (nb2.length >= minPts) queue.push(...nb2);
    }
    c++;
  }
  const clusters: T[][] = Array.from({ length: c }, () => []);
  label.forEach((l, i) => {
    if (l >= 0) clusters[l].push(points[i]);
  });
  return clusters;
}

// ---- Corridors on real roads (#129) and typical speeds (#128) ----------------------------------

const shapeLinesCache = new WeakMap<BusPack, WeakMap<ShapesFile, { route: string; line: LatLon[] }[]>>();

/** The longest shape of each route (decoded once per pack + shapes file). */
export function routeShapeLines(pack: BusPack, file: ShapesFile | null | undefined): { route: string; line: LatLon[] }[] {
  if (!file) return [];
  let byFile = shapeLinesCache.get(pack);
  if (!byFile) shapeLinesCache.set(pack, (byFile = new WeakMap()));
  const hit = byFile.get(file);
  if (hit) return hit;
  const best = new Map<number, number>(); // route idx -> shape idx with the most calls
  const calls = new Map<number, number>();
  for (const t of pack.trips) {
    if (t[5] === undefined) continue;
    if (t[4].length > (calls.get(t[1]) ?? 0)) {
      calls.set(t[1], t[4].length);
      best.set(t[1], t[5]);
    }
  }
  const out: { route: string; line: LatLon[] }[] = [];
  for (const [ri, si] of best) {
    const sh = decodedShape(file, si);
    if (sh) out.push({ route: pack.routes[ri][1], line: sh.line });
  }
  byFile.set(file, out);
  return out;
}

/** Longest stretch of any passing route's road line inside the corridor circle, if any. */
export function corridorPolylineFromShapes(
  c: Pick<CorridorDef, "center" | "radiusM" | "typicalRoutes">,
  shapeLines: { route: string; line: LatLon[] }[],
): [number, number][] | null {
  let best: LatLon[] | null = null;
  let bestLen = 0;
  for (const { route, line } of shapeLines) {
    if (!c.typicalRoutes.includes(route) || line.length < 2) continue;
    // Contiguous runs of vertices inside the circle.
    let cum = 0;
    let runStart: number | null = null;
    let runFrom = 0;
    for (let i = 0; i < line.length; i++) {
      if (i > 0) cum += haversineM(line[i - 1][0], line[i - 1][1], line[i][0], line[i][1]);
      const inside = haversineM(line[i][0], line[i][1], c.center[0], c.center[1]) <= c.radiusM;
      if (inside && runStart === null) {
        runStart = i;
        runFrom = cum;
      }
      if ((!inside || i === line.length - 1) && runStart !== null) {
        const len = cum - runFrom;
        if (len > bestLen && i - runStart >= 1) {
          bestLen = len;
          best = slicePolyline(line, runFrom, cum);
        }
        runStart = null;
      }
    }
  }
  return best && best.length >= 2 ? (best as [number, number][]) : null;
}

/** Median of segment p50 speeds whose both stops lie in the corridor, for one period. */
export function corridorTypicalSpeed(
  c: Pick<CorridorDef, "center" | "radiusM">,
  segments: SegmentsTable | null | undefined,
  stopsById: Map<string, [number, number]> | undefined,
  period: BandPeriod | null,
): number | null {
  if (!segments || !stopsById) return null;
  const speeds: number[] = [];
  const within = (id: string) => {
    const p = stopsById.get(id);
    return !!p && haversineM(p[0], p[1], c.center[0], c.center[1]) <= c.radiusM + 200;
  };
  for (const [route, pairs] of Object.entries(segments.routes)) {
    for (const key of Object.keys(pairs)) {
      const [a, b] = key.split(">");
      if (!within(a) || !within(b)) continue;
      const st = segmentStat(segments, route, a, b, period);
      if (st?.speedP50Kmh) speeds.push(st.speedP50Kmh);
    }
  }
  if (!speeds.length) return null;
  speeds.sort((x, y) => x - y);
  const mid = speeds.length >> 1;
  return Math.round((speeds.length % 2 ? speeds[mid] : (speeds[mid - 1] + speeds[mid]) / 2) * 10) / 10;
}

/**
 * Corridor speed sparkline (#128): typical p50 speed for each of today's periods (weekdays:
 * am_peak, midday, pm_peak, evening; weekends: one weekend point).
 */
export function corridorSpeedSeries(
  zoneOrCorridor: Pick<CorridorDef, "center" | "radiusM">,
  segments: SegmentsTable | null | undefined,
  stopsById: Map<string, [number, number]> | undefined,
  now: Date | number = Date.now(),
): { period: BandPeriod; speedKmh: number | null }[] {
  const today = bandPeriod(now) === "weekend" ? (["weekend"] as BandPeriod[]) : BAND_PERIODS.filter((p) => p !== "weekend");
  return today.map((period) => ({ period, speedKmh: corridorTypicalSpeed(zoneOrCorridor, segments, stopsById, period) }));
}

/** stop id -> [lat, lon] for a pack, cached. */
const stopsCache = new WeakMap<BusPack, Map<string, [number, number]>>();
export function stopsByIdOf(pack: BusPack): Map<string, [number, number]> {
  let m = stopsCache.get(pack);
  if (!m) {
    m = new Map(pack.stops.map((s) => [s[0], [s[2], s[3]] as [number, number]]));
    stopsCache.set(pack, m);
  }
  return m;
}

function severityFromScore(score: number): TrafficSeverity {
  if (score >= 7.0) return "severe";
  if (score >= 4.2) return "heavy";
  if (score >= 2.0) return "moderate";
  return "clear";
}

/**
 * Analyze live bus probes + weather + known Athlone/Midlands bottlenecks
 * to produce live congestion zones and corridor delay estimates.
 */
export function analyzeTraffic(
  probes: TrafficProbe[],
  weather?: WeatherHour | null,
  now = new Date(),
  ctx: TrafficContext = {},
): TrafficZone[] {
  const period = bandPeriod(now);
  const peak = peakCongestionFactor(now);
  const wx = weatherImpact(weather);
  const matchedProbeTrips = new Set<string>();

  const zones: TrafficZone[] = ATHLONE_TRAFFIC_CORRIDORS.map((c) => {
    const near = probes.filter(
      (p) => !p.stoppedAtTerminus && haversineM(p.lat, p.lon, c.center[0], c.center[1]) <= c.radiusM + 450,
    );
    for (const p of near) matchedProbeTrips.add(p.tripId);

    const delays = near.map((p) => Math.max(0, p.delayMin));
    // #131: a bus dwelling at a stop is not a slow car.
    const speeds = near.filter((p) => !isDwelling(p)).map((p) => p.speedKmh).filter((s): s is number => s !== null && s > 0.5);
    const avgDelay = delays.length ? delays.reduce((a, b) => a + b, 0) / delays.length : 0;
    const maxDelay = delays.length ? Math.max(...delays) : 0;
    const avgSpeedKmh = speeds.length ? Math.round((speeds.reduce((a, b) => a + b, 0) / speeds.length) * 10) / 10 : null;

    // Live bus probe score: delayed or crawling vehicles directly prove congestion.
    let probeScore = 0;
    if (near.length > 0) {
      const slowBoost = avgSpeedKmh !== null && avgSpeedKmh < 16 ? (16 - avgSpeedKmh) * 0.28 : 0;
      probeScore = avgDelay * 0.7 + maxDelay * 0.35 + slowBoost;
    }

    // Baseline peak + weather score when no live probe is currently on that exact segment.
    const peakWeatherScore = (peak.factor * 3.1 * c.peakSensitivity + wx.extraDelayMin * 0.9);
    const combinedScore =
      near.length > 0
        ? Math.max(probeScore, probeScore * 0.8 + peakWeatherScore * 0.25)
        : peakWeatherScore;

    // Minutes follow the full score, so planner time costs keep typical slowdowns (#048).
    const rawSeverity = severityFromScore(combinedScore);
    const extraDelayMin =
      rawSeverity === "clear"
        ? 0
        : Math.round(Math.min(18, Math.max(1, combinedScore * 0.85)) * 10) / 10;
    // Without a live probe it is only "typical for this time": never heavy or severe.
    const severity: TrafficSeverity = near.length === 0 && rawSeverity !== "clear" ? "moderate" : rawSeverity;

    const liveRoutes = [...new Set(near.map((p) => p.route))];
    const affectedRoutes = liveRoutes.length ? liveRoutes : c.typicalRoutes;

    let source: TrafficZone["source"] = "clear";
    let summary = "Flowing freely";

    if (near.length > 0 && probeScore >= 2.0) {
      source = peak.factor >= 0.5 ? "live+peak" : "live-probes";
      const speedPart = avgSpeedKmh !== null ? ` · ~${Math.round(avgSpeedKmh)} km/h` : "";
      summary = `Live bus probes (${liveRoutes.slice(0, 3).join(", ")}): +${Math.round(avgDelay)} min delay${speedPart}`;
    } else if (near.length > 0 && severity === "clear") {
      source = "live-probes";
      const speedPart = avgSpeedKmh !== null ? ` (~${Math.round(avgSpeedKmh)} km/h)` : "";
      summary = `Clear · live ${liveRoutes[0]} moving normally${speedPart}`;
    } else if (severity !== "clear") {
      source = near.length === 0 ? "typical" : "live-probes";
      const reasons = [peak.label, wx.label].filter(Boolean).join(" + ");
      summary = `Typical for this time${reasons ? ` (${reasons})` : ""} · est. +${Math.round(extraDelayMin)} min`;
    }

    const shaped = ctx.shapeLines?.length ? corridorPolylineFromShapes(c, ctx.shapeLines) : null;
    return {
      id: c.id,
      name: c.name,
      corridor: c.corridor,
      severity,
      center: c.center,
      radiusM: c.radiusM,
      polyline: shaped ?? c.polyline,
      geometry: shaped ? "shape" : "manual",
      typicalSpeedKmh: corridorTypicalSpeed(c, ctx.segments, ctx.stopsById, period),
      extraDelayMin,
      avgSpeedKmh,
      affectedRoutes,
      probeCount: near.length,
      source,
      summary,
    };
  });

  // Dynamically detect ad-hoc live congestion hotspots anywhere outside the fixed corridors!
  // Dwelling buses only count when they are late, never for being slow (#131).
  const delayedOutliers = probes.filter(
    (p) =>
      p.hasGps &&
      !p.stoppedAtTerminus &&
      !matchedProbeTrips.has(p.tripId) &&
      (p.delayMin >= 4.5 || (!isDwelling(p) && p.speedKmh !== null && p.speedKmh > 1 && p.speedKmh < 11)),
  );

  // #130: DBSCAN (eps 500 m, minPts 2): order-independent, and one bus at a light is noise.
  const clusters = dbscan(delayedOutliers, HOTSPOT_EPS_M, HOTSPOT_MIN_PTS, (a, b) => haversineM(a.lat, a.lon, b.lat, b.lon));

  clusters.forEach((cl, idx) => {
    const avgLat = cl.reduce((s, p) => s + p.lat, 0) / cl.length;
    const avgLon = cl.reduce((s, p) => s + p.lon, 0) / cl.length;
    const avgDelay = cl.reduce((s, p) => s + Math.max(0, p.delayMin), 0) / cl.length;
    const speeds = cl.filter((p) => !isDwelling(p)).map((p) => p.speedKmh).filter((s): s is number => s !== null && s > 0.5);
    const avgSpeed = speeds.length ? Math.round(speeds.reduce((a, b) => a + b, 0) / speeds.length) : null;
    const routes = [...new Set(cl.map((p) => p.route))];
    const score = avgDelay * 0.9 + (avgSpeed !== null && avgSpeed < 12 ? 2.5 : 0);
    const severity = severityFromScore(Math.max(2.5, score));
    zones.push({
      id: `live-hotspot-${idx}`,
      name: `Live slowdown (${routes.join(", ")})`,
      corridor: "Detected from live vehicle telemetry",
      severity,
      center: [avgLat, avgLon],
      radiusM: 400,
      polyline: [],
      extraDelayMin: Math.round(Math.max(2, avgDelay * 0.7)),
      avgSpeedKmh: avgSpeed,
      affectedRoutes: routes,
      probeCount: cl.length,
      source: "live-probes",
      summary: `Live vehicle slowdown: ${routes.join(", ")} running +${Math.round(avgDelay)} min${avgSpeed !== null ? ` at ${avgSpeed} km/h` : ""}`,
    });
  });

  return zones;
}

/**
 * Zones as seen by one bus (#014): its own probe is left out, so a single slow bus can't
 * build a zone and then be delayed by that zone, growing its own delay every snapshot.
 */
export function analyzeTrafficWithout(
  probes: TrafficProbe[],
  tripId: string,
  weather?: WeatherHour | null,
  now = new Date(),
  ctx: TrafficContext = {},
): TrafficZone[] {
  return analyzeTraffic(probes.filter((p) => p.tripId !== tripId), weather, now, ctx);
}

/** Extra minutes the worst zone touching `stops` adds to a bus (half the zone's figure). */
export function zoneExtraMinForStops(stops: Pick<ScheduledTripStop, "lat" | "lon">[], zones: TrafficZone[]): number {
  let extra = 0;
  for (const z of zones) {
    if (z.severity === "clear") continue;
    if (stops.some((s) => haversineM(s.lat, s.lon, z.center[0], z.center[1]) <= z.radiusM + 200)) {
      extra = Math.max(extra, z.extraDelayMin * 0.5);
    }
  }
  return extra;
}

/** Check how much congestion affects a list of stops (used by the planner & On-Board co-pilot). */
export function routeTrafficImpact(
  stops: Pick<ScheduledTripStop, "lat" | "lon">[],
  zones: TrafficZone[],
): { extraDelayMin: number; maxSeverity: TrafficSeverity; hitZones: TrafficZone[] } {
  const rank: Record<TrafficSeverity, number> = { clear: 0, moderate: 1, heavy: 2, severe: 3 };
  const hitZones: TrafficZone[] = [];
  for (const z of zones) {
    if (z.severity === "clear") continue;
    const touches = stops.some((s) => haversineM(s.lat, s.lon, z.center[0], z.center[1]) <= z.radiusM + 260);
    if (touches) hitZones.push(z);
  }
  if (!hitZones.length) return { extraDelayMin: 0, maxSeverity: "clear", hitZones: [] };
  const extraDelayMin = Math.min(
    18,
    Math.round(hitZones.reduce((sum, z) => sum + z.extraDelayMin * 0.65, 0) * 10) / 10,
  );
  const maxSeverity = hitZones.reduce<TrafficSeverity>(
    (best, z) => (rank[z.severity] > rank[best] ? z.severity : best),
    "clear",
  );
  return { extraDelayMin, maxSeverity, hitZones };
}

/** How a zone is drawn (#127): evidence decides the stroke, never the colour alone. */
export interface TrafficRenderStyle {
  evidence: "live" | "typical";
  /** Severity colour for live probes; neutral for typical patterns. */
  color: string;
  dashArray?: string;
  opacity: number;
  tooltip: string;
  /** "+4 min" badge: only on live-probe heavy/severe zones. */
  badge: string | null;
}

export const TYPICAL_TRAFFIC_COLOR = "#9A9AA4";

export function trafficRenderStyle(z: TrafficZone, severityColor: (s: TrafficSeverity) => string): TrafficRenderStyle {
  const live = z.source === "live-probes" || z.source === "live+peak";
  if (!live) {
    return {
      evidence: "typical",
      color: TYPICAL_TRAFFIC_COLOR,
      dashArray: "6 6",
      opacity: 0.4,
      tooltip: `${z.name} · typical for this time · +${Math.round(z.extraDelayMin)} min`,
      badge: null,
    };
  }
  const heavy = z.severity === "heavy" || z.severity === "severe";
  return {
    evidence: "live",
    color: severityColor(z.severity),
    opacity: 0.75,
    tooltip: `${z.name} · Based on ${z.probeCount} bus${z.probeCount === 1 ? "" : "es"} in last 5 min`,
    badge: heavy && z.extraDelayMin >= 1 ? `+${Math.round(z.extraDelayMin)} min` : null,
  };
}
