// Unified live vehicle radar: all active Athlone (A1, A2) & Midlands buses plus
// live Irish Rail trains, enriched with real-world GPS-fused delays, speeds,
// uncertainty radii ("where they could be"), and traffic probe telemetry.

import {
  BUS_LIVE_URL,
  type BusPack,
  type BusVehicle,
  delayAt,
  LIVE_BATCH_CONCURRENCY,
  LIVE_BATCH_SIZE,
  mapLimit,
  servicePackDay,
} from "./buses";
import type { BusBands } from "./busOdds";
import { api, type LiveTrain } from "./irishRail";
import {
  acceptFix,
  estimatePositionOnRoute,
  estimateRealWorldBus,
  feedClockSkew,
  haversineM,
  isTownBusRoute,
  pruneVehicleMemory,
  type RealWorldEstimate,
  type ScheduledTripStop,
  serverDateMs,
  setFeedClockSkewMs,
  tripFixWindow,
  tripStopSchedule,
  withTraffic,
} from "./realWorld";
import { LruCache } from "./lru";
import { tripById } from "./packIndex";
import { activeSegments, type SegmentsTable } from "./segments";
import { activeShapes, type ShapesFile, type TripShape, tripShape } from "./shapes";
import { addDays, compactDate, dayIndex, packDay, serviceDateOf, serviceSeconds } from "./serviceClock";
import {
  analyzeTraffic,
  analyzeTrafficWithout,
  routeShapeLines,
  stopsByIdOf,
  type TrafficContext,
  type TrafficProbe,
  type TrafficZone,
  zoneExtraMinForStops,
} from "./traffic";
import type { WeatherHour } from "./weather";
import { projectPointToPolyline } from "./polyline";
import { onItsRoad, whereBus, whereText } from "./whereBus";

export interface LiveBusOnMap {
  tripId: string;
  route: string;
  operator: string;
  headsign: string;
  serviceDate: string;
  isTownBus: boolean; // A1, A2, ATH1
  lat: number;
  lon: number;
  bearing: number | null;
  hasGps: boolean;
  gpsAgeS: number | null;
  vehicle: BusVehicle | null;
  estimate: RealWorldEstimate;
  stops: ScheduledTripStop[];
  statusText: string; // e.g. "At Athlone Stn · heading to Golden Island"
  nextStopName: string | null;
  canceled: boolean;
  /** Stop sequences the live feed says this trip will not serve (#034). */
  skippedSeqs?: number[];
  /** Road geometry for the trip when the pack and shapes file have it (#107). */
  shape?: TripShape | null;
  /** Past pack expiry: placed from the projected timetable (#096). */
  projected?: boolean;
}

export interface RadarSnapshot {
  buses: LiveBusOnMap[];
  trains: LiveTrain[];
  traffic: TrafficZone[];
  feedAt: number | null;
  fetchedAt: number;
  liveBusAvailable: boolean;
  liveTrainAvailable: boolean;
  busCountLiveGps: number;
  /** VehiclePositions feed time (ms), when the API reports it (#091). */
  vehiclesAt?: number | null;
  /** The vehicle feed is > 5 min old: every bus is placed as an estimate (#091). */
  vehiclesStale?: boolean;
}

export interface RouteOverlay {
  route: string;
  operator: string;
  color: string;
  directions: {
    tripId: string;
    headsign: string;
    stops: ScheduledTripStop[];
    /** Road-following polyline (user GPS track -> GTFS shape -> stop chords). */
    line: [number, number][];
    geometrySource: "user-gps" | "gtfs-shape" | "stops";
  }[];
}

interface RawLiveTrip {
  date: string;
  canceled: boolean;
  stops: [number | null, string, number | null, number | null, boolean][];
}

interface RawLiveVehicle {
  date: string;
  lat: number;
  lon: number;
  t: number;
  bearing: number | null;
  seq?: number | null;
  status?: number | null;
}

interface RawLiveResponse {
  feed_timestamp: number;
  /** VehiclePositions header time, seconds (#091). */
  vehicles_timestamp?: number | null;
  trips: Record<string, RawLiveTrip>;
  vehicles?: Record<string, RawLiveVehicle>;
}

/** A vehicle feed older than this is stale: no bus counts as live GPS (#091). */
export const VEHICLE_FEED_MAX_AGE_MS = 5 * 60_000;

// ---- Radar viewport (#094) ----------------------------------------------------------------

export const RADAR_BBOX_EXPAND = 0.35;
export const RADAR_BBOX_MIN_SPAN_DEG = 0.12;
export const RADAR_BBOX_MAX_SPAN_DEG = 1.6;

export type Bbox = [south: number, west: number, north: number, east: number];
export type BoundsLike =
  | Bbox
  | { getSouth(): number; getWest(): number; getNorth(): number; getEast(): number };

/**
 * The bbox the radar asks for: map bounds expanded 35% per side (buses just off screen are
 * already there when the user pans), each span clamped to [0.12 deg, 1.6 deg] around the
 * centre (the server rejects > 2 deg).
 */
export function radarBbox(bounds: BoundsLike): Bbox {
  const [s, w, n, e] = Array.isArray(bounds)
    ? bounds
    : [bounds.getSouth(), bounds.getWest(), bounds.getNorth(), bounds.getEast()];
  const fit = (lo: number, hi: number, min: number, max: number): [number, number] => {
    const span = Math.max(0, hi - lo);
    const c = (lo + hi) / 2;
    const want = Math.min(RADAR_BBOX_MAX_SPAN_DEG, Math.max(RADAR_BBOX_MIN_SPAN_DEG, span * (1 + 2 * RADAR_BBOX_EXPAND)));
    return [Math.max(min, c - want / 2), Math.min(max, c + want / 2)];
  };
  const [south, north] = fit(s, n, -90, 90);
  const [west, east] = fit(w, e, -180, 180);
  return [south, west, north, east];
}

// ---- Transport state (#093, #100) -------------------------------------------------------------

/** null until the first 200/400 to a bbox request tells us whether the server supports it. */
let bboxSupported: boolean | null = null;
/** Trips that had live GPS in the last snapshot: they arrive via the bbox and need no id. */
let lastGpsTrips = new Set<string>();
/** Last ETag + parsed body per URL: a 304 reuses the body without parsing (#100). */
const etagCache = new LruCache<string, { etag: string; body: RawLiveResponse }>(8);
/** Most trip ids sent with a bbox request. */
export const RADAR_MAX_PINNED_TRIPS = 50;

export function radarTransportState(): { bboxSupported: boolean | null; etags: number } {
  return { bboxSupported, etags: etagCache.size };
}

/** Test helper: forget bbox support, ETags and the GPS set. */
export function resetRadarTransport(): void {
  bboxSupported = null;
  lastGpsTrips = new Set();
  etagCache.clear();
}

interface LiveGet {
  status: number;
  body: RawLiveResponse | null;
  res: Response;
  notModified: boolean;
}

/** GET with `If-None-Match`; on 304 the previous body for the same URL is reused. */
async function getLive(url: string, signal: AbortSignal): Promise<LiveGet | null> {
  const prev = etagCache.get(url);
  const res = await fetch(url, { signal, ...(prev ? { headers: { "If-None-Match": prev.etag } } : {}) }).catch(() => null);
  if (!res) return null;
  if (res.status === 304 && prev) return { status: 200, body: prev.body, res, notModified: true };
  if (!res.ok) return { status: res.status, body: null, res, notModified: false };
  const body = (await res.json().catch(() => null)) as RawLiveResponse | null;
  const etag = res.headers?.get?.("etag");
  if (etag && body) etagCache.set(url, { etag, body });
  return { status: res.status, body, res, notModified: false };
}

const ATHLONE_CENTER: [number, number] = [53.4239, -7.9407];
const MAX_FEED_AGE_S = 10 * 60;
/** Without GPS, a town bus appears only this close to its start (#030). */
export const TOWN_NO_GPS_LEAD_MIN = 10;

/** YYYYMMDD or YYYY-MM-DD -> YYYY-MM-DD. */
const dashed = (d: string) => (d.includes("-") ? d : `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`);

export interface ActiveTripMeta {
  tripId: string;
  route: string;
  operator: string;
  headsign: string;
  serviceDate: string;
  startMin: number;
  endMin: number;
  dayOffset: number;
  stops: ScheduledTripStop[];
  priority: number;
  /** Past pack expiry: timetable projected from the last valid week (#096). */
  projected?: boolean;
}

/** Find all trips in `pack` currently running or departing soon, prioritizing A1, A2, and nearby buses. */
export function activeTripsNow(
  pack: BusPack,
  now: Date,
  center: [number, number] = ATHLONE_CENTER,
  lookbackMin = 15,
  lookaheadMin = 35,
): ActiveTripMeta[] {
  const today = serviceDateOf(now);
  const nowMin = serviceSeconds(now, today) / 60;
  const out: ActiveTripMeta[] = [];

  for (const offset of [-1, 0]) {
    const day = addDays(today, offset);
    const pd = servicePackDay(pack, packDay(pack.start, day));
    if (!pd) continue;
    const idx = pd.idx;
    const serviceDate = compactDate(day);

    for (const [tripId, routeIdx, serviceIdx, headsign, calls] of pack.trips) {
      if (pack.services[serviceIdx][idx] !== "1" || calls.length < 2) continue;
      const startMin = calls[0][3] + offset * 1440;
      const endMin = calls[calls.length - 1][2] + offset * 1440;
      if (endMin < nowMin - lookbackMin || startMin > nowMin + lookaheadMin) continue;

      const [, route, operator] = pack.routes[routeIdx];
      const stops = tripStopSchedule(pack, tripId);
      const mid = stops[Math.floor(stops.length / 2)];
      const distKm = mid ? haversineM(center[0], center[1], mid.lat, mid.lon) / 1000 : 99;
      const runningNow = startMin <= nowMin + 2 && endMin >= nowMin - 5;
      const townBoost = isTownBusRoute(route) ? 1000 : 0;
      const runningBoost = runningNow ? 500 : 0;
      const priority = townBoost + runningBoost - distKm * 4;

      out.push({
        tripId,
        route,
        operator,
        headsign,
        serviceDate,
        startMin,
        endMin,
        dayOffset: offset,
        stops,
        priority,
        ...(pd.projected ? { projected: true } : {}),
      });
    }
  }
  return out.sort((a, b) => b.priority - a.priority);
}

/** Extract canonical polylines and stops for a route (e.g. A1 or A2) in each direction. */
export function routeOverlay(pack: BusPack, routeName: string, color: string): RouteOverlay | null {
  const routeIdx = pack.routes.findIndex((r) => r[1].toUpperCase() === routeName.toUpperCase());
  if (routeIdx < 0) return null;
  const [, route, operator] = pack.routes[routeIdx];

  const longestByHeadsign = new Map<string, string>();
  const lenByHeadsign = new Map<string, number>();
  for (const [tripId, rIdx, , headsign, calls] of pack.trips) {
    if (rIdx !== routeIdx) continue;
    const key = headsign || "Route";
    if (calls.length > (lenByHeadsign.get(key) ?? 0)) {
      lenByHeadsign.set(key, calls.length);
      longestByHeadsign.set(key, tripId);
    }
  }

  const directions = [...longestByHeadsign.entries()].map(([headsign, tripId]) => {
    const stops = tripStopSchedule(pack, tripId);
    const ts = tripShape(pack, tripId);
    const line: [number, number][] =
      ts && ts.shape.line.length >= 2
        ? ts.shape.line
        : stops.map((s) => [s.lat, s.lon] as [number, number]);
    const geometrySource: "user-gps" | "gtfs-shape" | "stops" =
      ts && ts.shape.line.length >= 2
        ? ts.shape.id.startsWith("user:")
          ? "user-gps"
          : "gtfs-shape"
        : "stops";
    return { tripId, headsign, stops, line, geometrySource };
  });

  return { route, operator, color, directions };
}

export interface LiveMapFeeds {
  feedAt: number;
  trips: Record<string, RawLiveTrip>;
  vehicles: Record<string, RawLiveVehicle>;
  /** Device clock minus feed clock (#015), 0 within ±30 s. */
  skewMs: number;
  /** Skew from the server's `Date` header (true clock) rather than `feed_timestamp`. */
  skewTrusted: boolean;
  /** VehiclePositions time in ms (#091), null when the API doesn't send it. */
  vehiclesAt: number | null;
}

/** Ids sent with the bbox (#093): pinned (ridden/followed) first, then running A1/A2 without GPS. */
export function radarTripIds(activeTrips: ActiveTripMeta[], pinnedTrips: string[], nowMin: number, gpsTrips: Set<string> = lastGpsTrips): string[] {
  const town = activeTrips
    .filter((t) => isTownBusRoute(t.route) && t.startMin <= nowMin + TOWN_NO_GPS_LEAD_MIN && t.endMin >= nowMin - 10 && !gpsTrips.has(t.tripId))
    .map((t) => t.tripId);
  return [...new Set([...pinnedTrips, ...town])].slice(0, RADAR_MAX_PINNED_TRIPS);
}

async function fetchLiveMapFeeds(
  activeTrips: ActiveTripMeta[],
  bbox: [number, number, number, number],
  deviceNowMs: number,
  timeoutMs = 8000,
  pinnedTrips: string[] = [],
  nowMin = 0,
): Promise<LiveMapFeeds | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const trips: Record<string, RawLiveTrip> = {};
  const vehicles: Record<string, RawLiveVehicle> = {};
  let feedAt = 0;
  let vehiclesAt: number | null = null;
  let skewMs = 0;
  let skewTrusted = false;

  /** Accept a body when it isn't stale once the clock skew is taken out. */
  const accept = (body: RawLiveResponse, res: Response): boolean => {
    const skew = feedClockSkew(body.feed_timestamp, deviceNowMs, serverDateMs(res));
    // A feed-derived skew contains the feed's own lag: only a future feed (slow phone) or a
    // trusted server clock may move the staleness check.
    const staleSkew = skew.trusted || skew.skewMs < 0 ? skew.skewMs : 0;
    const age = (deviceNowMs - staleSkew) / 1000 - body.feed_timestamp;
    if (!Number.isFinite(age) || age > MAX_FEED_AGE_S || age < -60) return false;
    if (body.feed_timestamp * 1000 >= feedAt) {
      skewMs = skew.skewMs;
      skewTrusted = skew.trusted;
    }
    const vts = body.vehicles_timestamp;
    if (typeof vts === "number" && Number.isFinite(vts)) vehiclesAt = Math.max(vehiclesAt ?? 0, vts * 1000);
    return true;
  };

  try {
    // #093: one request per poll. The server unions bbox vehicles with the trips we name
    // (pinned rides + A1/A2 that had no GPS last time), so no second request is needed.
    if (bboxSupported !== false) {
      const bboxParam = bbox.map((n) => n.toFixed(4)).join(",");
      const ids = radarTripIds(activeTrips, pinnedTrips, nowMin);
      const url = `${BUS_LIVE_URL}?bbox=${encodeURIComponent(bboxParam)}${ids.length ? `&trips=${ids.map(encodeURIComponent).join(",")}` : ""}`;
      const r = await getLive(url, controller.signal);
      if (r?.status === 400) bboxSupported = false; // an old Lambda: trips-only from the next poll
      if (r?.status === 200) bboxSupported = true;
      if (!r || r.status !== 200 || !r.body || !accept(r.body, r.res)) return null; // never a fallback in the same poll
      Object.assign(trips, r.body.trips ?? {});
      Object.assign(vehicles, r.body.vehicles ?? {});
      feedAt = r.body.feed_timestamp * 1000;
      return { feedAt, trips, vehicles, skewMs, skewTrusted, vehiclesAt };
    }

    // A server without bbox support: ?trips= batches (up to 150 trips), at most 3 in flight
    // (#032). Pinned (ridden) trips go first.
    const ids = [...new Set([...pinnedTrips, ...activeTrips.slice(0, 150).map((t) => t.tripId)])].slice(0, 150);
    if (!ids.length) return null;
    const batches: string[][] = [];
    for (let i = 0; i < ids.length; i += LIVE_BATCH_SIZE) batches.push(ids.slice(i, i + LIVE_BATCH_SIZE));

    const results = await mapLimit(batches, LIVE_BATCH_CONCURRENCY, (batch) =>
      getLive(`${BUS_LIVE_URL}?trips=${batch.map(encodeURIComponent).join(",")}`, controller.signal),
    );

    for (const r of results) {
      if (!r || r.status !== 200 || !r.body || !accept(r.body, r.res)) continue;
      Object.assign(trips, r.body.trips ?? {});
      Object.assign(vehicles, r.body.vehicles ?? {});
      feedAt = Math.max(feedAt, r.body.feed_timestamp * 1000);
    }

    return feedAt > 0 ? { feedAt, trips, vehicles, skewMs, skewTrusted, vehiclesAt } : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Trip meta for a bbox vehicle outside the active window (#029): its own service date
 * (YYYYMMDD) decides the day offset, so a yesterday-dated vehicle gets offset -1.
 */
export function metaForVehicle(
  pack: BusPack,
  tid: string,
  vehicleDate: string | null | undefined,
  today: string,
): ActiveTripMeta | null {
  const trip = tripById(pack, tid);
  if (!trip) return null;
  const [, routeIdx, , headsign, calls] = trip;
  const [, route, operator] = pack.routes[routeIdx];
  const vDate = vehicleDate ? dashed(vehicleDate) : today;
  const dayOffset = dayIndex(vDate) - dayIndex(today);
  return {
    tripId: tid,
    route,
    operator,
    headsign,
    serviceDate: compactDate(vDate),
    startMin: calls[0][3] + dayOffset * 1440,
    endMin: calls[calls.length - 1][2] + dayOffset * 1440,
    dayOffset,
    stops: tripStopSchedule(pack, tid),
    priority: 100,
  };
}

/**
 * Fetch a full live radar snapshot: all active Midlands & Athlone (A1/A2) buses,
 * live Irish Rail trains, real-world fused ETAs, uncertainty radii, and live traffic zones.
 */
export async function fetchRadarSnapshot(opts: {
  pack: BusPack;
  bands?: BusBands | null;
  weather?: WeatherHour | null;
  center?: [number, number];
  bbox?: [number, number, number, number];
  now?: Date;
  /**
   * Trips always included (#065, #066): the ridden bus stays in the snapshot even outside
   * the bbox, before its start or without GPS, so the co-pilot never loses it.
   */
  trips?: string[];
  /** Selected / followed trips: also get the 2-band corridor (#115). */
  focusTrips?: string[];
  /** Road geometry (#107); defaults to the active shapes file. */
  shapes?: ShapesFile | null;
  /** Segment running times (#090); defaults to the active table. */
  segments?: SegmentsTable | null;
}): Promise<RadarSnapshot> {
  const deviceNow = opts.now ?? new Date();
  const deviceNowMs = deviceNow.getTime();
  const center = opts.center ?? ATHLONE_CENTER;
  const bbox: [number, number, number, number] = opts.bbox ?? [
    center[0] - 0.38,
    center[1] - 0.55,
    center[0] + 0.38,
    center[1] + 0.55,
  ];

  const active = activeTripsNow(opts.pack, deviceNow, center);
  const deviceToday = serviceDateOf(deviceNowMs);
  const deviceNowMin = serviceSeconds(deviceNowMs, deviceToday) / 60;

  const [liveFeed, liveTrains] = await Promise.all([
    fetchLiveMapFeeds(active, bbox, deviceNowMs, 8000, opts.trips ?? [], deviceNowMin),
    api.currentTrains().catch(() => null),
  ]);

  // #015: a trusted skew (server clock) corrects the whole clock; a feed-derived one only ages.
  const skewMs = liveFeed?.skewMs ?? 0;
  const nowMs = liveFeed?.skewTrusted ? deviceNowMs - skewMs : deviceNowMs;
  const ageSkewMs = liveFeed?.skewTrusted ? 0 : skewMs;
  if (liveFeed) setFeedClockSkewMs(skewMs);
  const now = new Date(nowMs);
  const today = serviceDateOf(nowMs);
  const nowMin = serviceSeconds(nowMs, today) / 60;
  // #026: forget vehicles not seen for 30 min.
  pruneVehicleMemory(nowMs - ageSkewMs);

  const rawTrips = liveFeed?.trips ?? {};
  // #091: a VehiclePositions feed older than 5 min places every bus as an estimate.
  const vehiclesAt = liveFeed?.vehiclesAt ?? null;
  const vehiclesStale = vehiclesAt !== null && nowMs - ageSkewMs - vehiclesAt > VEHICLE_FEED_MAX_AGE_MS;
  const rawVehicles = vehiclesStale ? {} : (liveFeed?.vehicles ?? {});
  const shapesFile = opts.shapes === undefined ? activeShapes() : opts.shapes;
  const segments = opts.segments === undefined ? activeSegments() : opts.segments;
  const focus = new Set([...(opts.trips ?? []), ...(opts.focusTrips ?? [])]);

  // Index trips in the pack so any extra bbox vehicles not in `active` still resolve cleanly.
  const activeMap = new Map(active.map((t) => [t.tripId, t]));
  const extraVehicleIds = Object.keys(rawVehicles).filter((tid) => !activeMap.has(tid));
  for (const tid of extraVehicleIds) {
    const meta = metaForVehicle(opts.pack, tid, rawVehicles[tid].date, today);
    if (meta) activeMap.set(tid, meta);
  }
  const pinned = new Set(opts.trips ?? []);
  for (const tid of pinned) {
    if (activeMap.has(tid)) continue;
    const meta = metaForVehicle(opts.pack, tid, rawVehicles[tid]?.date ?? rawTrips[tid]?.date, today);
    if (meta) activeMap.set(tid, meta);
  }

  // First pass: one estimate per bus (#077), without traffic, plus raw-GPS traffic probes (#014).
  const prelim: {
    meta: ActiveTripMeta;
    vehicle: BusVehicle | null;
    canceled: boolean;
    skippedSeqs: number[];
    serviceNowS: number;
    estimate: RealWorldEstimate;
    shape: TripShape | null;
  }[] = [];
  const probes: TrafficProbe[] = [];

  for (const meta of activeMap.values()) {
    const serviceNowS = serviceSeconds(nowMs, meta.serviceDate);
    const rawV = rawVehicles[meta.tripId];
    const candidate: BusVehicle | null =
      rawV && (!rawV.date || rawV.date === meta.serviceDate)
        ? {
            lat: rawV.lat,
            lon: rawV.lon,
            t: rawV.t * 1000,
            bearing: rawV.bearing,
            seq: rawV.seq ?? null,
            status: rawV.status ?? null,
          }
        : null;

    const rawT = rawTrips[meta.tripId];
    const validT = rawT && rawT.date === meta.serviceDate ? rawT : null;
    const canceled = validT?.canceled ?? false;
    // #028: cancelled town buses stay on the map as ghosts; others drop out.
    if (canceled && !isTownBusRoute(meta.route) && !pinned.has(meta.tripId)) continue;
    const skippedSeqs = validT
      ? validT.stops.flatMap(([seq, , , , skipped]) => (skipped && seq !== null ? [seq] : []))
      : [];

    // #027: only fixes inside the trip's window, without teleports.
    const vehicle =
      candidate && !canceled ? acceptFix(meta.tripId, candidate, tripFixWindow(meta.stops, meta.serviceDate)) : null;

    // Find the most relevant stop delay (next upcoming served stop or latest update).
    let tfiDelayS: number | null = null;
    if (validT && !canceled) {
      const nextCall =
        meta.stops.find((s) => s.arriveMin * 60 >= serviceNowS && !skippedSeqs.includes(s.seq)) ?? meta.stops.at(-1);
      if (nextCall) tfiDelayS = delayAt(validT, nextCall.seq, "arrival");
    }

    const shape = shapesFile ? tripShape(opts.pack, meta.tripId, shapesFile) : null;
    const estimate = estimateRealWorldBus({
      tripId: meta.tripId,
      route: meta.route,
      stops: meta.stops,
      vehicle,
      tfiDelayS,
      leadMin: Math.max(0, meta.endMin - nowMin),
      nowMs,
      nowS: serviceNowS,
      serviceDate: meta.serviceDate,
      clockSkewMs: ageSkewMs,
      bands: canceled ? null : opts.bands,
      weather: canceled ? null : opts.weather,
      shape,
      segments,
      focused: focus.has(meta.tripId),
    });
    prelim.push({ meta, vehicle, canceled, skippedSeqs, serviceNowS, estimate, shape });

    // Every bus with live GPS contributes to real-world traffic detection, with its *raw*
    // GPS delay and observed speed: never the penalised estimate (#014).
    if (vehicle) {
      const firstStop = meta.stops[0];
      const lastStop = meta.stops.at(-1);
      const nearTerminus =
        (firstStop && haversineM(vehicle.lat, vehicle.lon, firstStop.lat, firstStop.lon) < 90 && meta.startMin > nowMin - 2) ||
        (lastStop && haversineM(vehicle.lat, vehicle.lon, lastStop.lat, lastStop.lon) < 90 && meta.endMin < nowMin + 2);
      probes.push({
        tripId: meta.tripId,
        route: meta.route,
        lat: vehicle.lat,
        lon: vehicle.lon,
        delayMin: (estimate.gpsDelayS ?? estimate.currentDelayS) / 60,
        speedKmh: estimate.speedKmh,
        hasGps: true,
        stoppedAtTerminus: !!nearTerminus,
        status: vehicle.status ?? null,
        stopDistM: meta.stops.reduce((m, st) => Math.min(m, haversineM(vehicle.lat, vehicle.lon, st.lat, st.lon)), Infinity),
      });
    }
  }

  // Analyze live traffic corridors from all bus probes + weather + peak patterns.
  const trafficCtx: TrafficContext = {
    shapeLines: routeShapeLines(opts.pack, shapesFile),
    segments,
    stopsById: segments ? stopsByIdOf(opts.pack) : undefined,
  };
  const traffic = analyzeTraffic(probes, opts.weather, now, trafficCtx);
  const probeTrips = new Set(probes.map((p) => p.tripId));

  // Second pass: produce final map vehicles (live GPS first, then live-estimated active buses).
  const buses: LiveBusOnMap[] = [];
  let busCountLiveGps = 0;

  for (const { meta, vehicle, canceled, skippedSeqs, serviceNowS, estimate: base, shape } of prelim) {
    const isRunningNow = meta.startMin <= nowMin + 8 && meta.endMin >= nowMin - 10;
    if (!vehicle) {
      // #030: without GPS a town bus shows only from 10 min before its start.
      const show = isTownBusRoute(meta.route)
        ? meta.startMin <= nowMin + TOWN_NO_GPS_LEAD_MIN && meta.endMin >= nowMin - 10
        : isRunningNow;
      if (!show && !pinned.has(meta.tripId)) continue;
    }

    let estimate = base;
    if (!canceled) {
      // Zones touching this bus's remaining stops, its own probe excluded (#014).
      const zones = probeTrips.has(meta.tripId)
        ? analyzeTrafficWithout(probes, meta.tripId, opts.weather, now, trafficCtx)
        : traffic;
      const nextStops = meta.stops.filter((s) => s.arriveMin * 60 >= serviceNowS - 120);
      estimate = withTraffic(base, zoneExtraMinForStops(nextStops, zones));
    }

    const gpsAgeS = vehicle ? Math.max(0, Math.round((nowMs - ageSkewMs - vehicle.t) / 1000)) : null;
    const hasGps = !!vehicle && gpsAgeS !== null && gpsAgeS <= 300;
    if (hasGps) busCountLiveGps++;

    let lat: number;
    let lon: number;
    let statusText: string;
    let nextStopName: string | null = null;
    const served = (s: ScheduledTripStop | undefined) => !!s && !skippedSeqs.includes(s.seq);

    if (hasGps && vehicle) {
      lat = vehicle.lat;
      lon = vehicle.lon;
      const seen = whereBus(meta.stops, vehicle, meta.stops[meta.stops.length - 1].seq, nowMs - ageSkewMs);
      const w = seen && onItsRoad(seen, vehicle, shape?.shape.line);
      statusText = w ? whereText(w, "end") : `Heading to ${meta.headsign}`;
      const nextIdx = w?.next ? meta.stops.findIndex((s) => s.seq === w.next!.seq) : -1;
      const nextServed = nextIdx >= 0 ? meta.stops.slice(nextIdx).find(served) : undefined;
      nextStopName = nextServed?.name ?? w?.atStop?.name ?? meta.headsign;
    } else {
      // Place the bus where it is *now*: current delay only, never future penalties (#011).
      let pos = estimatePositionOnRoute(meta.stops, serviceNowS, canceled ? 0 : estimate.currentDelayS, {
        route: meta.route,
        segments,
        atMs: nowMs,
        shape,
      });
      if (!pos && pinned.has(meta.tripId) && meta.stops.length) {
        // A pinned trip outside its running window: hold it at its first or last stop.
        const before = meta.startMin > nowMin;
        const s = before ? meta.stops[0] : meta.stops[meta.stops.length - 1];
        pos = { lat: s.lat, lon: s.lon, distanceAlongRouteM: 0, segmentIndex: before ? 0 : Math.max(0, meta.stops.length - 2), progress: before ? 0 : 1 };
      }
      if (!pos) continue;
      // On its road, also where the timetable only gives straight lines between stops.
      const road = shape && shape.shape.line.length > 1 ? projectPointToPolyline([pos.lat, pos.lon], shape.shape.line) : null;
      [lat, lon] = road && road.offsetM < 5000 ? road.point : [pos.lat, pos.lon];
      const upcoming = meta.stops.slice(Math.min(meta.stops.length - 1, pos.segmentIndex + 1)).find(served);
      nextStopName = upcoming?.name ?? meta.headsign;
      statusText = canceled
        ? `Cancelled · ${meta.route} to ${meta.headsign}`
        : meta.startMin > nowMin
          ? `Starts from ${meta.stops[0].name} in ${Math.max(1, Math.round(meta.startMin - nowMin))} min`
          : `Next stop ${nextStopName} (no live GPS yet)`;
    }

    buses.push({
      tripId: meta.tripId,
      route: meta.route,
      operator: meta.operator,
      headsign: meta.headsign,
      serviceDate: meta.serviceDate,
      isTownBus: isTownBusRoute(meta.route),
      lat,
      lon,
      bearing: vehicle?.bearing ?? null,
      hasGps,
      gpsAgeS,
      vehicle,
      estimate,
      stops: meta.stops,
      statusText,
      nextStopName,
      canceled,
      skippedSeqs,
      ...(shape ? { shape } : {}),
      ...(meta.projected ? { projected: true } : {}),
    });
  }
  lastGpsTrips = new Set(buses.filter((b) => b.hasGps).map((b) => b.tripId));

  // Sort: live GPS buses first, then A1/A2, then regional buses; cancelled ghosts last.
  buses.sort(
    (a, b) =>
      Number(a.canceled) - Number(b.canceled) ||
      Number(b.hasGps) - Number(a.hasGps) ||
      Number(b.isTownBus) - Number(a.isTownBus),
  );

  return {
    buses,
    trains: liveTrains ?? [],
    traffic,
    feedAt: liveFeed?.feedAt ?? null,
    fetchedAt: deviceNowMs,
    liveBusAvailable: liveFeed !== null,
    liveTrainAvailable: liveTrains !== null,
    busCountLiveGps,
    vehiclesAt,
    vehiclesStale,
  };
}
