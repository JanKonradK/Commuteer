// Real-world bus kinematics, GPS-projected schedule deviation, empirical bias
// correction, weather slowdown, and position uncertainty radii.
// Reduces Commuteer's reliance on raw timetables whenever live GPS, probe traffic,
// weather, or empirical delay distributions tell a more accurate story.

import type { BusVehicle } from "./buses";
import { bandPeriod, type BandPeriod, type BusBands, type DelayDist, delayDist, quantile, range80 } from "./busOdds";
import { type LatLon, pointAtDistance, slicePolyline } from "./polyline";
import { activeSegments, segmentStat, type SegmentsTable } from "./segments";
import type { TripShape } from "./shapes";
import { tripStopSchedule as packTripStopSchedule } from "./packIndex";
import { midnightOf, secondsIntoDay, serviceSeconds } from "./serviceClock";
import type { WeatherHour } from "./weather";
import { segmentWindow } from "./whereBus";

export interface ScheduledTripStop {
  stopIndex: number;
  stopId: string;
  name: string;
  seq: number;
  lat: number;
  lon: number;
  arriveMin: number;
  departMin: number;
}

/** `walk`: a walking leg (#049), never live data. */
export type RealWorldSource = "gps+live" | "gps" | "live-feed" | "traffic+history" | "timetable" | "walk";

export interface RealWorldEstimate {
  /**
   * Projected delay at the caller's reference lead (`leadMin`): `currentDelayS` plus the
   * lead-scaled future penalties (crawl, traffic, weather). Use for ETAs, never for placing
   * the bus on the map.
   */
  delayS: number;
  /** Where the bus is *now* relative to the timetable (GPS-projected and/or live feed), no future penalties. */
  currentDelayS: number;
  /** Projected delay on arrival at the stop with sequence `seq` (current + penalties scaled by lead to it). */
  projectedDelayAtS: (seq: number) => number;
  /** Which real-world signals produced this estimate. */
  source: RealWorldSource;
  /** 0..1 confidence score (higher for fresh GPS + live feed, lower for pure timetable). */
  confidence: number;
  /** Measured ground speed in km/h from consecutive GPS fixes, when available. */
  speedKmh: number | null;
  /** Direct GPS-projected schedule deviation in seconds, when on-route GPS exists. */
  gpsDelayS: number | null;
  /** Radius in metres where the vehicle could plausibly be right now. */
  uncertaintyRadiusM: number;
  /** Route polyline slice covering the probable position zone along the road. */
  probableZone: [number, number][];
  /** 50%/90% corridor bands, only for a focused (ridden/selected) bus (#115). */
  zoneBands?: ZoneBands;
  /** Where the bus is now along its route (shape metres when `basis` is shape). */
  alongM?: number;
  /** Plain-language explanation of the real-world data behind this estimate. */
  reason: string;
}

export interface GpsProjection {
  segmentIndex: number;
  fraction: number; // 0..1 along segment [segmentIndex -> segmentIndex+1]
  distanceFromRouteM: number;
  interpolatedSchedMin: number;
  projectedLat: number;
  projectedLon: number;
  distanceAlongRouteM: number;
  totalRouteM: number;
  /** `shape`: projected onto road geometry (#107); `chords`: straight stop-to-stop lines. */
  basis?: "shape" | "chords";
}

/** Two along-route corridor bands for a focused bus (#115): 50% and 90% of where it could be. */
export interface ZoneBands {
  p50: [number, number][];
  p90: [number, number][];
}

const TOWN_ROUTES = new Set(["A1", "A2", "ATH1"]);
const MAX_ON_ROUTE_M = 650;
const FRESH_GPS_S = 180;

export function isTownBusRoute(route: string): boolean {
  return TOWN_ROUTES.has(route.toUpperCase());
}

/** Local flat-earth projection in metres around `lat0`. */
function toXY(lat0: number, lat: number, lon: number): [number, number] {
  const k = (Math.PI / 180) * 6_371_000;
  return [lon * k * Math.cos((lat0 * Math.PI) / 180), lat * k];
}

export function haversineM(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const rad = Math.PI / 180;
  const x = (bLon - aLon) * rad * Math.cos(((aLat + bLat) * rad) / 2);
  const y = (bLat - aLat) * rad;
  return Math.hypot(x, y) * 6_371_000;
}

/** Initial compass bearing (0 = north, clockwise) from A to B, in degrees 0..360. */
export function bearingDeg(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const rad = Math.PI / 180;
  const x = (bLon - aLon) * rad * Math.cos(((aLat + bLat) * rad) / 2);
  const y = (bLat - aLat) * rad;
  return ((Math.atan2(x, y) / rad) + 360) % 360;
}

/** Smallest absolute difference between two bearings, 0..180. */
export function bearingDiff(a: number, b: number): number {
  const d = Math.abs(((a - b) % 360) + 360) % 360;
  return d > 180 ? 360 - d : d;
}

/** Full ordered stop schedule (coordinates + scheduled minutes) for a trip; cached per pack. */
export const tripStopSchedule = packTripStopSchedule;

/** Largest forward jump (m) from the previous projection that a new fix may take (#024). */
export const MAX_PROJECTION_JUMP_M = 1500;
/** Backward slack (m) for GPS jitter when keeping projections monotonic. */
const PROJECTION_BACK_SLACK_M = 120;

export interface ProjectionHint {
  /** Feed's current stop sequence: search only ±3 stops around it. */
  seq?: number | null;
  /** Previous projection's distance along the route: search forward ≤ 1.5 km from it. */
  prevAlongM?: number | null;
}

/**
 * True when a trip shape can stand in for the stop chords: a distM for every call, in
 * order, inside the shape. Otherwise callers fall back to chords.
 */
export function shapeUsable(stops: ScheduledTripStop[], shape: TripShape | null | undefined): shape is TripShape {
  if (!shape || shape.callDistM.length !== stops.length || stops.length < 2) return false;
  let prev = -Infinity;
  for (const d of shape.callDistM) {
    if (d === null || !Number.isFinite(d) || d < prev - 1 || d < -50 || d > shape.shape.lengthM + 50) return false;
    prev = d;
  }
  return true;
}

/** Scheduled minute at `alongM` shape metres, interpolated between the calls around it (#107). */
export function schedMinAtShapeDist(stops: ScheduledTripStop[], callDistM: (number | null)[], alongM: number): { segmentIndex: number; fraction: number; schedMin: number } {
  const n = stops.length;
  let i = 0;
  while (i < n - 2 && (callDistM[i + 1] as number) < alongM) i++;
  const d0 = callDistM[i] as number;
  const d1 = callDistM[i + 1] as number;
  const f = d1 > d0 ? Math.max(0, Math.min(1, (alongM - d0) / (d1 - d0))) : 0;
  return { segmentIndex: i, fraction: f, schedMin: stops[i].departMin + f * (stops[i + 1].arriveMin - stops[i].departMin) };
}

function projectOnShape(
  stops: ScheduledTripStop[],
  shape: TripShape,
  lat: number,
  lon: number,
  hint?: ProjectionHint | null,
): GpsProjection | null {
  const { line, cum, lengthM } = shape.shape;
  const dist = shape.callDistM as number[];
  // #024 window in shape metres: ±3 stops around the feed's stop, else forward from the last projection.
  let fromM = -Infinity;
  let toM = Infinity;
  const seqWin = segmentWindow(stops, hint?.seq);
  if (seqWin) {
    fromM = dist[seqWin[0]];
    toM = dist[Math.min(stops.length - 1, seqWin[1] + 1)];
  } else if (hint?.prevAlongM !== null && hint?.prevAlongM !== undefined && Number.isFinite(hint.prevAlongM)) {
    fromM = hint.prevAlongM - PROJECTION_BACK_SLACK_M;
    toM = hint.prevAlongM + MAX_PROJECTION_JUMP_M;
  }
  const [px, py] = toXY(lat, lat, lon);
  let best: { d: number; along: number; lat: number; lon: number } | null = null;
  for (let i = 0; i < line.length - 1; i++) {
    if (cum[i + 1] < fromM || cum[i] > toM) continue;
    const [ax, ay] = toXY(lat, line[i][0], line[i][1]);
    const [bx, by] = toXY(lat, line[i + 1][0], line[i + 1][1]);
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let f = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
    // Keep the projection inside the window on the boundary segments.
    const segLen = cum[i + 1] - cum[i];
    if (segLen > 0) f = Math.max((fromM - cum[i]) / segLen, Math.min((toM - cum[i]) / segLen, f));
    f = Math.max(0, Math.min(1, f));
    const d = Math.hypot(px - (ax + f * dx), py - (ay + f * dy));
    if (!best || d < best.d - 0.5) {
      best = {
        d,
        along: cum[i] + f * segLen,
        lat: line[i][0] + f * (line[i + 1][0] - line[i][0]),
        lon: line[i][1] + f * (line[i + 1][1] - line[i][1]),
      };
    }
  }
  if (!best) return null;
  const { segmentIndex, fraction, schedMin } = schedMinAtShapeDist(stops, dist, best.along);
  return {
    segmentIndex,
    fraction,
    distanceFromRouteM: best.d,
    interpolatedSchedMin: schedMin,
    projectedLat: best.lat,
    projectedLon: best.lon,
    distanceAlongRouteM: best.along,
    totalRouteM: lengthM,
    basis: "shape",
  };
}

/**
 * Project a GPS point onto a trip's stop-to-stop polyline and interpolate scheduled time.
 * With a `hint`, only a window of segments is searched (#024), so a loop route that uses
 * the same road twice is projected onto the right lap. Global search only without hints.
 */
export function projectGpsToRoute(
  stops: ScheduledTripStop[],
  lat: number,
  lon: number,
  hint?: ProjectionHint | null,
  shape?: TripShape | null,
): GpsProjection | null {
  if (stops.length < 2) return null;
  // #107: road geometry first; the stop chords cut corners on curved roads.
  if (shapeUsable(stops, shape)) {
    const onShape = projectOnShape(stops, shape, lat, lon, hint);
    if (onShape) return onShape;
  }
  const [px, py] = toXY(lat, lat, lon);
  const segLengths: number[] = [];
  let totalRouteM = 0;
  for (let i = 0; i < stops.length - 1; i++) {
    const [ax, ay] = toXY(lat, stops[i].lat, stops[i].lon);
    const [bx, by] = toXY(lat, stops[i + 1].lat, stops[i + 1].lon);
    const len = Math.hypot(bx - ax, by - ay);
    segLengths.push(len);
    totalRouteM += len;
  }

  let lo = 0;
  let hi = stops.length - 2;
  const seqWin = segmentWindow(stops, hint?.seq);
  if (seqWin) {
    [lo, hi] = seqWin;
  } else if (hint?.prevAlongM !== null && hint?.prevAlongM !== undefined && Number.isFinite(hint.prevAlongM)) {
    const from = hint.prevAlongM - PROJECTION_BACK_SLACK_M;
    const to = hint.prevAlongM + MAX_PROJECTION_JUMP_M;
    let acc = 0;
    let wLo = -1;
    let wHi = -1;
    for (let i = 0; i < segLengths.length; i++) {
      const segEnd = acc + segLengths[i];
      if (segEnd >= from && acc <= to) {
        if (wLo < 0) wLo = i;
        wHi = i;
      }
      acc = segEnd;
    }
    if (wLo >= 0) [lo, hi] = [wLo, wHi];
  }

  let bestIdx = lo;
  let bestF = 0;
  let bestD = Infinity;
  for (let i = lo; i <= hi; i++) {
    const [ax, ay] = toXY(lat, stops[i].lat, stops[i].lon);
    const [bx, by] = toXY(lat, stops[i + 1].lat, stops[i + 1].lon);
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const f = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
    const d = Math.hypot(px - (ax + f * dx), py - (ay + f * dy));
    if (d < bestD - 1) {
      bestD = d;
      bestIdx = i;
      bestF = f;
    }
  }

  let distanceAlongRouteM = 0;
  for (let i = 0; i < bestIdx; i++) distanceAlongRouteM += segLengths[i];
  distanceAlongRouteM += segLengths[bestIdx] * bestF;

  const a = stops[bestIdx];
  const b = stops[bestIdx + 1];
  const interpolatedSchedMin = a.departMin + bestF * (b.arriveMin - a.departMin);
  return {
    segmentIndex: bestIdx,
    fraction: bestF,
    distanceFromRouteM: bestD,
    interpolatedSchedMin,
    projectedLat: a.lat + bestF * (b.lat - a.lat),
    projectedLon: a.lon + bestF * (b.lon - a.lon),
    distanceAlongRouteM,
    totalRouteM,
    basis: "chords",
  };
}

/** In-memory kinematics tracker across live refreshes to measure actual bus speeds. */
interface FixMemory {
  lat: number;
  lon: number;
  t: number;
  speedKmh: number | null;
}
const vehicleMemory = new Map<string, FixMemory>();
/** Last accepted fix per trip (#027 gate). */
const acceptedFixes = new Map<string, { lat: number; lon: number; t: number }>();
/** Last on-route projection per trip, keeps loop projections monotonic (#024). */
const projectionMemory = new Map<string, { alongM: number; t: number; basis?: "shape" | "chords" }>();

/** Entries older than this (by their fix time) are dropped on each snapshot (#026). */
export const VEHICLE_MEMORY_MAX_AGE_MS = 30 * 60_000;

export function clearVehicleMemory(): void {
  vehicleMemory.clear();
  acceptedFixes.clear();
  projectionMemory.clear();
}

/** How many trips the kinematics memory currently tracks (for tests and diagnostics). */
export function vehicleMemorySize(): number {
  return vehicleMemory.size;
}

/** Drop memory for fixes older than `maxAgeMs` at `nowMs`. Returns how many entries were removed. */
export function pruneVehicleMemory(nowMs: number, maxAgeMs = VEHICLE_MEMORY_MAX_AGE_MS): number {
  let removed = 0;
  for (const m of [vehicleMemory, acceptedFixes, projectionMemory] as Map<string, { t: number }>[]) {
    for (const [k, v] of m) {
      if (!(nowMs - v.t <= maxAgeMs)) {
        m.delete(k);
        if (m === vehicleMemory) removed++;
      }
    }
  }
  return removed;
}

export function observeVehicleSpeed(tripId: string, v: BusVehicle): number | null {
  const prev = vehicleMemory.get(tripId);
  if (!prev) {
    vehicleMemory.set(tripId, { lat: v.lat, lon: v.lon, t: v.t, speedKmh: null });
    return null;
  }
  const dtS = (v.t - prev.t) / 1000;
  if (dtS <= 4) return prev.speedKmh;
  if (dtS > 600) {
    vehicleMemory.set(tripId, { lat: v.lat, lon: v.lon, t: v.t, speedKmh: null });
    return null;
  }
  const distM = haversineM(prev.lat, prev.lon, v.lat, v.lon);
  const rawKmh = (distM / dtS) * 3.6;
  // Filter impossible GPS teleports (> 125 km/h for a bus).
  const speedKmh = rawKmh > 125 ? prev.speedKmh : prev.speedKmh !== null ? prev.speedKmh * 0.35 + rawKmh * 0.65 : rawKmh;
  vehicleMemory.set(tripId, { lat: v.lat, lon: v.lon, t: v.t, speedKmh });
  return speedKmh !== null ? Math.round(speedKmh * 10) / 10 : null;
}

/** A fix may come this long before the trip starts (layover at the first stop). */
export const FIX_BEFORE_START_MS = 10 * 60_000;
/** ...or this long after its scheduled end (late running). */
export const FIX_AFTER_END_MS = 15 * 60_000;
const MAX_BUS_KMH = 125;

/** UTC ms window in which a fix can belong to this trip: [start - 10 min, end + 15 min]. */
export function tripFixWindow(stops: ScheduledTripStop[], serviceDate: string): [number, number] | null {
  if (!stops.length) return null;
  const midnight = midnightOf(serviceDate);
  return [
    midnight + stops[0].departMin * 60_000 - FIX_BEFORE_START_MS,
    midnight + stops[stops.length - 1].arriveMin * 60_000 + FIX_AFTER_END_MS,
  ];
}

/**
 * Fix acceptance gate (#027). Rejects a fix whose time lies outside the trip's window
 * (a vehicle still reporting its previous block) and keeps the previous accepted
 * position when the jump from it is implausible (> 2 km in < 60 s, or > 125 km/h).
 * Returns the vehicle to use: the new fix, the previous accepted fix, or null.
 */
export function acceptFix(
  tripId: string,
  v: BusVehicle,
  window?: [number, number] | null,
): BusVehicle | null {
  if (!Number.isFinite(v.lat) || !Number.isFinite(v.lon) || !Number.isFinite(v.t)) return null;
  if (window && (v.t < window[0] || v.t > window[1])) return null;
  const prev = acceptedFixes.get(tripId);
  if (prev && v.t > prev.t) {
    const dtS = (v.t - prev.t) / 1000;
    const distM = haversineM(prev.lat, prev.lon, v.lat, v.lon);
    const kmh = (distM / dtS) * 3.6;
    if ((distM > 2000 && dtS < 60) || kmh > MAX_BUS_KMH) {
      return { ...v, lat: prev.lat, lon: prev.lon, t: prev.t };
    }
  } else if (prev && v.t < prev.t) {
    // An older fix than one already accepted: keep the newer one.
    return { ...v, lat: prev.lat, lon: prev.lon, t: prev.t };
  }
  acceptedFixes.set(tripId, { lat: v.lat, lon: v.lon, t: v.t });
  return v;
}

/** Skew beyond which ages are corrected (#015). */
export const CLOCK_SKEW_THRESHOLD_MS = 30_000;

/**
 * Device clock minus the feed's clock, in ms (0 when within ±30 s).
 * `trusted` when it comes from the server's HTTP `Date` header (a true clock); otherwise it
 * is derived from `feed_timestamp`, which also contains the feed's own lag, so callers use
 * it to correct GPS ages only.
 */
export function feedClockSkew(
  feedTimestampS: number,
  deviceNowMs: number,
  serverDateMs?: number | null,
): { skewMs: number; trusted: boolean } {
  if (serverDateMs !== null && serverDateMs !== undefined && Number.isFinite(serverDateMs)) {
    const skew = deviceNowMs - serverDateMs;
    return { skewMs: Math.abs(skew) > CLOCK_SKEW_THRESHOLD_MS ? skew : 0, trusted: true };
  }
  if (!Number.isFinite(feedTimestampS)) return { skewMs: 0, trusted: false };
  const skew = deviceNowMs - feedTimestampS * 1000;
  return { skewMs: Math.abs(skew) > CLOCK_SKEW_THRESHOLD_MS ? skew : 0, trusted: false };
}

/** Server `Date` header in ms, when the response exposes it. */
export function serverDateMs(res: Response | null | undefined): number | null {
  const h = res?.headers?.get?.("date");
  const ms = h ? Date.parse(h) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

let lastSkewMs = 0;
/** Remember the latest feed skew so estimates outside the radar (boards, planner) correct ages too. */
export function setFeedClockSkewMs(ms: number): void {
  lastSkewMs = Number.isFinite(ms) ? ms : 0;
}
export function feedClockSkewMs(): number {
  return lastSkewMs;
}

/** Real-world weather slowdown multiplier and extra uncertainty (Open-Meteo data). */
export function weatherImpact(hour?: WeatherHour | null): {
  speedMultiplier: number;
  extraDelayMin: number;
  uncertaintyScale: number;
  label: string | null;
} {
  if (!hour) return { speedMultiplier: 1, extraDelayMin: 0, uncertaintyScale: 1, label: null };
  const rain = hour.rainMm;
  const prob = hour.rainChance;
  const wind = hour.windKmh;
  const fogOrStorm = hour.code === 45 || hour.code === 48 || hour.code >= 95;
  if (hour.code >= 95 || rain >= 3.0 || wind >= 45) {
    return { speedMultiplier: 1.18, extraDelayMin: 3, uncertaintyScale: 1.35, label: "Heavy weather slowdown" };
  }
  if (fogOrStorm || rain >= 0.8 || (prob >= 70 && rain >= 0.3) || wind >= 32) {
    return { speedMultiplier: 1.1, extraDelayMin: 1.5, uncertaintyScale: 1.18, label: "Wet roads slowdown" };
  }
  if (rain >= 0.1 || prob >= 55) {
    return { speedMultiplier: 1.04, extraDelayMin: 0.5, uncertaintyScale: 1.06, label: "Light rain" };
  }
  return { speedMultiplier: 1, extraDelayMin: 0, uncertaintyScale: 1, label: null };
}

/**
 * Extract the slice of a route polyline within ±radiusM of `distanceAlongRouteM`,
 * showing where along the actual road the bus could currently be.
 */
export function routeSliceAround(
  stops: ScheduledTripStop[],
  centerDistM: number,
  radiusM: number,
  shape?: TripShape | null,
): [number, number][] {
  if (stops.length < 2) return [];
  const startM = Math.max(0, centerDistM - radiusM * 0.45);
  const endM = centerDistM + radiusM;
  // #108: follow the road between [s - 0.45r, s + r] instead of stop chords.
  if (shapeUsable(stops, shape)) {
    const first = shape.callDistM[0] as number;
    const last = shape.callDistM[stops.length - 1] as number;
    return slicePolyline(shape.shape.line, Math.max(first, startM), Math.min(last, endM)) as [number, number][];
  }
  const out: [number, number][] = [];
  let acc = 0;

  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    const len = haversineM(a.lat, a.lon, b.lat, b.lon);
    const segStart = acc;
    const segEnd = acc + len;
    if (len > 0 && segEnd >= startM && segStart <= endM) {
      const f0 = Math.max(0, (startM - segStart) / len);
      const f1 = Math.min(1, (endM - segStart) / len);
      const p0: [number, number] = [a.lat + f0 * (b.lat - a.lat), a.lon + f0 * (b.lon - a.lon)];
      const p1: [number, number] = [a.lat + f1 * (b.lat - a.lat), a.lon + f1 * (b.lon - a.lon)];
      if (!out.length) out.push(p0);
      out.push(p1);
    }
    acc = segEnd;
  }
  return out;
}

export interface PositionOptions {
  /** Route short name: keys the empirical segment table (#090). */
  route?: string;
  /** Segment running times; defaults to the table the data bundle activated. */
  segments?: SegmentsTable | null;
  /** Period for segment lookup; defaults to the period of `atMs` (or "all"). */
  period?: BandPeriod | null;
  atMs?: number;
  /** Road geometry: positions follow the shape instead of stop chords. */
  shape?: TripShape | null;
}

export interface RoutePosition {
  lat: number;
  lon: number;
  distanceAlongRouteM: number;
  segmentIndex: number;
  progress: number;
}

/**
 * Empirical timeline (#090): seconds (service-day) at which the bus leaves each stop and
 * reaches the next, built from median running and dwell times and anchored at the first
 * stop's departure plus the current delay. Null unless every segment has a stat.
 */
export function empiricalTimeline(
  stops: ScheduledTripStop[],
  delayS: number,
  route: string,
  segments: SegmentsTable,
  period?: BandPeriod | null,
): { departS: number[]; arriveS: number[] } | null {
  const departS: number[] = new Array(stops.length);
  const arriveS: number[] = new Array(stops.length);
  let t = stops[0].departMin * 60 + delayS;
  arriveS[0] = t;
  departS[0] = t;
  let hits = 0;
  for (let i = 0; i < stops.length - 1; i++) {
    const st = segmentStat(segments, route, stops[i].stopId, stops[i + 1].stopId, period);
    const schedRun = Math.max(30, (stops[i + 1].arriveMin - stops[i].departMin) * 60);
    if (st) hits++;
    t += st ? st.runP50S : schedRun;
    arriveS[i + 1] = t;
    const next = i + 2 < stops.length ? segmentStat(segments, route, stops[i + 1].stopId, stops[i + 2].stopId, period) : null;
    const dwellS = next?.dwellP50S ?? (stops[i + 1].departMin - stops[i + 1].arriveMin) * 60;
    t += Math.max(0, dwellS);
    departS[i + 1] = t;
  }
  // Mostly-missing tables would just reproduce the timetable with noise.
  return hits >= Math.ceil((stops.length - 1) / 2) ? { departS, arriveS } : null;
}

/** Chord or shape geometry for stop i -> i+1 at fraction f. */
function pointOnRoute(
  stops: ScheduledTripStop[],
  i: number,
  f: number,
  shape: TripShape | null,
  chordStartM: number,
): { lat: number; lon: number; alongM: number } {
  const a = stops[i];
  const b = stops[i + 1];
  if (shape) {
    const d0 = shape.callDistM[i] as number;
    const d1 = shape.callDistM[i + 1] as number;
    const along = d0 + f * (d1 - d0);
    const p = pointAtDistance(shape.shape.line, along) as LatLon;
    return { lat: p[0], lon: p[1], alongM: along };
  }
  return {
    lat: a.lat + f * (b.lat - a.lat),
    lon: a.lon + f * (b.lon - a.lon),
    alongM: chordStartM + f * haversineM(a.lat, a.lon, b.lat, b.lon),
  };
}

/**
 * Interpolate where a bus is likely located along its stop sequence given its fused
 * real-world delay when no fresh GPS fix is available. With an empirical segment table
 * (#090) the bus advances on median running/dwell times from `delayS` instead of linear
 * timetable interpolation, so it passes padded stops when real buses do.
 */
export function estimatePositionOnRoute(
  stops: ScheduledTripStop[],
  nowS: number,
  delayS: number,
  opts: PositionOptions = {},
): RoutePosition | null {
  if (stops.length < 2) return null;
  const effectiveMin = (nowS - delayS) / 60;
  const firstMin = stops[0].departMin;
  const lastMin = stops[stops.length - 1].arriveMin;
  if (effectiveMin < firstMin - 15 || effectiveMin > lastMin + 20) return null;
  const shape = shapeUsable(stops, opts.shape) ? opts.shape : null;
  const n = stops.length;

  if (effectiveMin <= firstMin) {
    const p = pointOnRoute(stops, 0, 0, shape, 0);
    return { lat: p.lat, lon: p.lon, distanceAlongRouteM: p.alongM, segmentIndex: 0, progress: 0 };
  }

  const segments = opts.segments === undefined ? activeSegments() : opts.segments;
  const period = opts.period ?? (opts.atMs !== undefined ? bandPeriod(opts.atMs) : null);
  const tl = segments && opts.route ? empiricalTimeline(stops, delayS, opts.route, segments, period) : null;

  let accM = 0;
  for (let i = 0; i < n - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    let f: number;
    let inSegment: boolean;
    if (tl) {
      // Dwelling at stop i (before it departs) counts as f = 0 on segment i.
      inSegment = nowS <= tl.arriveS[i + 1] || i === n - 2;
      const span = Math.max(1, tl.arriveS[i + 1] - tl.departS[i]);
      f = Math.max(0, Math.min(1, (nowS - tl.departS[i]) / span));
    } else {
      inSegment = effectiveMin <= b.arriveMin || i === n - 2;
      const span = Math.max(0.5, b.arriveMin - a.departMin);
      f = Math.max(0, Math.min(1, (effectiveMin - a.departMin) / span));
    }
    if (inSegment) {
      const p = pointOnRoute(stops, i, f, shape, accM);
      return { lat: p.lat, lon: p.lon, distanceAlongRouteM: p.alongM, segmentIndex: i, progress: (i + f) / (n - 1) };
    }
    accM += haversineM(a.lat, a.lon, b.lat, b.lon);
  }
  const last = stops[n - 1];
  return { lat: last.lat, lon: last.lon, distanceAlongRouteM: accM, segmentIndex: n - 2, progress: 1 };
}

/**
 * Corridor bands for a focused bus (#115): along-route slices covering the central 50% and
 * 90% of where it could be, from band quantiles x segment speed. p90 always contains p50.
 */
export function computeZoneBands(opts: {
  stops: ScheduledTripStop[];
  centerDistM: number;
  radiusM: number;
  dist: DelayDist | null;
  hasGps: boolean;
  speedMps: number;
  shape?: TripShape | null;
}): ZoneBands {
  const { dist, radiusM } = opts;
  const iqrMin = dist ? Math.max(0, quantile(dist, 0.75) - quantile(dist, 0.25)) : 2.5;
  const span90Min = dist ? Math.max(iqrMin, quantile(dist, 0.95) - quantile(dist, 0.05)) : 6;
  const r90 = opts.hasGps
    ? radiusM
    : Math.max(radiusM, Math.min(2500, (span90Min / 2) * 60 * opts.speedMps));
  const ratio = span90Min > 0 ? Math.max(0.2, Math.min(0.9, iqrMin / span90Min)) : 0.45;
  const r50 = Math.max(30, Math.min(r90, r90 * ratio));
  return {
    p50: routeSliceAround(opts.stops, opts.centerDistM, r50, opts.shape),
    p90: routeSliceAround(opts.stops, opts.centerDistM, r90, opts.shape),
  };
}

/**
 * Compute real-world position uncertainty radius ("where the bus could more or less be")
 * from GPS age, vehicle status, measured/typical speed, empirical delay spread, and weather.
 */
export function busUncertaintyRadiusM(opts: {
  route: string;
  hasGps: boolean;
  gpsAgeS: number;
  status?: number | null;
  speedKmh?: number | null;
  spreadMin?: number;
  weatherScale?: number;
}): number {
  const town = isTownBusRoute(opts.route);
  const weatherScale = opts.weatherScale ?? 1;
  const spreadM = Math.min(450, Math.max(0, (opts.spreadMin ?? 3) * (town ? 28 : 48)));

  if (!opts.hasGps) {
    // No GPS fix yet: wider uncertainty zone derived from schedule/feed spread.
    const raw = (town ? 260 : 480) + spreadM * 1.15;
    return Math.round(Math.min(town ? 1100 : 1900, Math.max(220, raw * weatherScale)));
  }

  const ageS = Math.max(0, opts.gpsAgeS);
  const stopped = opts.status === 1 || (opts.speedKmh !== null && opts.speedKmh !== undefined && opts.speedKmh < 2.5);
  const expectedMps =
    opts.speedKmh !== null && opts.speedKmh !== undefined
      ? Math.max(2.5, Math.min(26, opts.speedKmh / 3.6))
      : town
        ? 8.0
        : 15.0;

  if (stopped && ageS <= 75) {
    return Math.round(Math.max(55, (50 + ageS * 0.9) * weatherScale));
  }
  const driftM = Math.min(ageS, 300) * expectedMps * 1.1; // #341: refit 0.62 -> 1.10 (80.3% coverage, reports/radius_calibration.md)
  const baseM = town ? 55 : 75;
  const raw = (baseM + driftM + spreadM * 0.25) * weatherScale;
  return Math.round(Math.min(town ? 1050 : 1850, Math.max(55, raw)));
}

type Branch = "gps+live" | "gps" | "live-feed" | "history" | "none";

/** Everything about an estimate except the traffic/weather penalty, so traffic can be applied later (#077). */
interface EstimateBase {
  route: string;
  stops: ScheduledTripStop[];
  leadMin: number;
  serviceNowS: number;
  branch: Branch;
  currentDelayS: number;
  crawling: boolean;
  hasDist: boolean;
  hasLiveFeed: boolean;
  wx: ReturnType<typeof weatherImpact>;
  confidence: number;
  speedKmh: number | null;
  gpsDelayS: number | null;
  uncertaintyRadiusM: number;
  probableZone: [number, number][];
  zoneBands?: ZoneBands;
  alongM?: number;
}

const bases = new WeakMap<RealWorldEstimate, EstimateBase>();

/** Share of the traffic/weather surcharge each source takes (GPS already "sees" some of it). */
const TRAFFIC_WEIGHT: Record<Branch, number> = { "gps+live": 0.45, gps: 0.6, "live-feed": 0.5, history: 1, none: 1 };

const crawlPenalty = (leadMin: number) => Math.round(Math.min(240, Math.max(30, leadMin * 8)));

function finalize(b: EstimateBase, trafficExtraMin: number): RealWorldEstimate {
  const { wx, branch: initial } = b;
  // Timetable-only buses become "traffic+history" once traffic or weather has something to say.
  const branch: Branch =
    initial === "none" && (trafficExtraMin > 0 || wx.extraDelayMin > 0) ? "history" : initial;
  const weight = TRAFFIC_WEIGHT[branch];
  const trafficWeatherS = Math.round((trafficExtraMin + wx.extraDelayMin) * 60);
  const crawlRefS = b.crawling ? crawlPenalty(b.leadMin) : 0;
  const delayS = branch === "none" ? 0 : Math.round(b.currentDelayS + crawlRefS + trafficWeatherS * weight);

  let source: RealWorldSource = "timetable";
  let confidence = 0.35;
  let reason = "Timetable only";
  if (branch === "gps+live") {
    source = "gps+live";
    confidence = b.confidence;
    reason = b.speedKmh !== null ? `Live GPS + feed · ${Math.round(b.speedKmh)} km/h` : "Live GPS + TFI feed fused";
  } else if (branch === "gps") {
    source = "gps";
    confidence = b.confidence;
    const min = Math.round(delayS / 60);
    reason =
      min > 0 ? `GPS-tracked (+${min} min vs timetable)` : min < 0 ? `GPS-tracked (${Math.abs(min)} min early)` : "GPS-tracked · on schedule";
  } else if (branch === "live-feed") {
    source = "live-feed";
    confidence = 0.72;
    reason = b.hasDist ? "Live feed (GPS-calibrated)" : "Live TFI feed";
  } else if (branch === "history") {
    source = "traffic+history";
    confidence = 0.54;
    reason =
      trafficExtraMin >= 2
        ? `Historical GPS + live traffic (+${Math.round(trafficExtraMin)}m)`
        : wx.label
          ? `Historical GPS + ${wx.label.toLowerCase()}`
          : "Historical GPS reliability estimate";
  }

  const currentDelayS = branch === "none" ? 0 : Math.round(b.currentDelayS);
  const projectedDelayAtS = (seq: number): number => {
    if (branch === "none") return 0;
    const stop = b.stops.find((s) => s.seq === seq);
    if (!stop) return delayS;
    const leadS = stop.arriveMin * 60 + currentDelayS - b.serviceNowS;
    if (leadS <= 0) return currentDelayS; // already there: nothing left to lose
    const leadMin = leadS / 60;
    const crawlS = b.crawling ? crawlPenalty(leadMin) : 0;
    const frac = b.leadMin > 0 ? Math.min(1, leadMin / b.leadMin) : 1;
    return Math.round(currentDelayS + crawlS + trafficWeatherS * weight * frac);
  };

  const est: RealWorldEstimate = {
    delayS,
    currentDelayS,
    projectedDelayAtS,
    source,
    confidence,
    speedKmh: b.speedKmh,
    gpsDelayS: b.gpsDelayS,
    uncertaintyRadiusM: b.uncertaintyRadiusM,
    probableZone: b.probableZone,
    ...(b.zoneBands ? { zoneBands: b.zoneBands } : {}),
    ...(b.alongM !== undefined ? { alongM: b.alongM } : {}),
    reason,
  };
  bases.set(est, b);
  return est;
}

/**
 * Re-apply a (corrected) traffic surcharge to an estimate without recomputing it (#077):
 * GPS projection, speed memory and the uncertainty zone are reused.
 */
export function withTraffic(est: RealWorldEstimate, trafficExtraMin: number): RealWorldEstimate {
  const b = bases.get(est);
  return b ? finalize(b, trafficExtraMin) : est;
}

/**
 * Fuse all available real-world signals for a bus trip:
 * 1. Direct GPS projection onto stop sequence (most authoritative when fresh & on-route)
 * 2. TFI GTFS-RT live TripUpdate delay (bias-corrected via empirical bus-bands)
 * 3. Empirical historical delay distribution (bus-bands.json median, not blind 0)
 * 4. Live traffic corridor penalty + weather slowdown
 *
 * `currentDelayS` places the bus; `delayS` / `projectedDelayAtS` add future penalties (#011).
 * Pass the trip's `serviceDate` so after-midnight trips and fixes use service-day seconds (#018/#019).
 */
export function estimateRealWorldBus(opts: {
  tripId: string;
  route: string;
  stops: ScheduledTripStop[];
  vehicle?: BusVehicle | null;
  tfiDelayS?: number | null;
  leadMin: number;
  nowMs: number;
  /** Seconds since midnight of the trip's service day (ignored when `serviceDate` is given). */
  nowS: number;
  /** Trip service date (YYYYMMDD or YYYY-MM-DD). */
  serviceDate?: string | null;
  /** Device clock minus feed clock (#015); defaults to the last feed's skew. */
  clockSkewMs?: number;
  bands?: BusBands | null;
  trafficExtraMin?: number;
  weather?: WeatherHour | null;
  /** Road geometry for this trip (#107/#108). */
  shape?: TripShape | null;
  /** Segment running times (#090); defaults to the active table. */
  segments?: SegmentsTable | null;
  /** Ridden or selected: also compute the 2-band corridor (#115). */
  focused?: boolean;
}): RealWorldEstimate {
  const { stops, vehicle, tfiDelayS, route, leadMin, nowMs, bands, trafficExtraMin = 0, weather, serviceDate } = opts;
  const wx = weatherImpact(weather);
  const serviceNowS = serviceDate ? serviceSeconds(nowMs, serviceDate) : opts.nowS;
  const skewMs = opts.clockSkewMs ?? feedClockSkewMs();

  // Empirical quantile distribution from historical GPS ground truth.
  const dist = bands
    ? delayDist(bands, {
        route,
        leadMin: Math.max(0, leadMin),
        liveDelayMin: tfiDelayS !== null && tfiDelayS !== undefined ? tfiDelayS / 60 : null,
        scheduledAt: nowMs + Math.max(0, leadMin) * 60_000, // period-stratified bands (#083)
      })
    : null;
  const [rLo, rHi] = dist ? range80(dist) : [-1.5, 4.5];
  const spreadMin = Math.max(1.5, rHi - rLo);
  const empiricalMedianMin = dist ? quantile(dist, 0.5) : 0;

  const hasLiveFeed = tfiDelayS !== null && tfiDelayS !== undefined && Number.isFinite(tfiDelayS);
  const gpsAgeS = vehicle ? Math.max(0, Math.round((nowMs - skewMs - vehicle.t) / 1000)) : Infinity;
  const freshGps = !!vehicle && gpsAgeS <= FRESH_GPS_S;
  const speedKmh = vehicle ? observeVehicleSpeed(opts.tripId, vehicle) : null;

  // Compute direct GPS-projected schedule deviation when the bus has a GPS fix on-route.
  let gpsDelayS: number | null = null;
  let projection: GpsProjection | null = null;
  if (vehicle && stops.length >= 2) {
    const prev = projectionMemory.get(opts.tripId);
    const basis = shapeUsable(stops, opts.shape) ? "shape" : "chords";
    const prevAlongM =
      prev && vehicle.t >= prev.t && vehicle.t - prev.t <= 10 * 60_000 && (prev.basis ?? "chords") === basis ? prev.alongM : null;
    projection = projectGpsToRoute(stops, vehicle.lat, vehicle.lon, { seq: vehicle.seq, prevAlongM }, opts.shape);
    if (projection && projection.distanceFromRouteM <= MAX_ON_ROUTE_M) {
      projectionMemory.set(opts.tripId, { alongM: projection.distanceAlongRouteM, t: vehicle.t, basis: projection.basis });
      const schedS = projection.interpolatedSchedMin * 60;
      // Service-day seconds of the fix (#019): a 00:05 fix on yesterday's 23:55 point is +10 min.
      let fixS: number;
      if (serviceDate) {
        fixS = serviceSeconds(vehicle.t, serviceDate);
      } else {
        // Unknown service day: put the fix on whichever day is closest to the schedule.
        const today = secondsIntoDay(vehicle.t);
        fixS = Math.abs(today + 86_400 - schedS) < Math.abs(today - schedS) ? today + 86_400 : today;
      }
      const rawDelay = fixS - schedS;
      // Ignore extreme mismatches (> 75 min) that usually indicate wrong trip assignment.
      if (Math.abs(rawDelay) <= 75 * 60) {
        gpsDelayS = Math.round(rawDelay);
      }
    }
  }

  // Crawling between stops in traffic: a future slowdown, not where the bus is now.
  const crawling =
    speedKmh !== null && speedKmh > 1.5 && speedKmh < (isTownBusRoute(route) ? 10 : 18) && vehicle?.status !== 1;

  let branch: Branch = "none";
  let currentDelayS = 0;
  let confidence = 0.35;
  if (freshGps && gpsDelayS !== null && hasLiveFeed) {
    // Fuse GPS-measured progress (65%) with bias-corrected TFI prediction (35%).
    const correctedLiveS = dist ? empiricalMedianMin * 60 : tfiDelayS!;
    currentDelayS = gpsDelayS * 0.65 + correctedLiveS * 0.35;
    branch = "gps+live";
    confidence = Math.max(0.75, Math.min(0.96, 0.94 - gpsAgeS / 900));
  } else if (freshGps && gpsDelayS !== null) {
    // GPS exists even though TFI TripUpdate is missing! Never fall back blindly to timetable.
    currentDelayS = gpsDelayS;
    branch = "gps";
    confidence = Math.max(0.7, Math.min(0.9, 0.88 - gpsAgeS / 800));
  } else if (hasLiveFeed) {
    // Bias-correct TFI feed using empirical bus-bands median residual.
    currentDelayS = dist ? empiricalMedianMin * 60 : tfiDelayS!;
    branch = "live-feed";
  } else if (dist) {
    // No live telemetry yet: use empirical historical GPS median.
    currentDelayS = empiricalMedianMin * 60;
    branch = "history";
  }
  const crawlApplies = crawling && (branch === "gps+live" || branch === "gps");

  const radius = busUncertaintyRadiusM({
    route,
    hasGps: freshGps,
    gpsAgeS,
    status: vehicle?.status,
    speedKmh,
    spreadMin,
    weatherScale: wx.uncertaintyScale,
  });

  // The zone is centred on where the bus is now: current delay only (#011).
  const centerDistM =
    projection && freshGps
      ? projection.distanceAlongRouteM
      : (estimatePositionOnRoute(stops, serviceNowS, Math.round(currentDelayS), {
          route,
          segments: opts.segments,
          atMs: nowMs,
          shape: opts.shape,
        })?.distanceAlongRouteM ?? 0);
  const probableZone = stops.length >= 2 ? routeSliceAround(stops, centerDistM, radius, opts.shape) : [];
  let zoneBands: ZoneBands | undefined;
  if (opts.focused && stops.length >= 2) {
    const segs = opts.segments === undefined ? activeSegments() : opts.segments;
    const segIdx = projection?.segmentIndex ?? 0;
    const st = segs ? segmentStat(segs, route, stops[segIdx].stopId, stops[Math.min(stops.length - 1, segIdx + 1)].stopId, bandPeriod(nowMs)) : null;
    const speedMps =
      st?.speedP50Kmh ? st.speedP50Kmh / 3.6 : speedKmh !== null && speedKmh > 2 ? speedKmh / 3.6 : isTownBusRoute(route) ? 8 : 15;
    zoneBands = computeZoneBands({ stops, centerDistM, radiusM: radius, dist, hasGps: freshGps, speedMps, shape: opts.shape });
  }

  return finalize(
    {
      route,
      stops,
      leadMin,
      serviceNowS,
      branch,
      currentDelayS,
      crawling: crawlApplies,
      hasDist: !!dist,
      hasLiveFeed,
      wx,
      confidence,
      speedKmh,
      gpsDelayS,
      uncertaintyRadiusM: radius,
      probableZone,
      zoneBands,
      alongM: stops.length >= 2 ? centerDistM : undefined,
    },
    trafficExtraMin,
  );
}
