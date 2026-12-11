// Progressive on-device GPS road-track recorder and route-geometry refiner.
//
// Lets the rider record high-accuracy GPS trips (e.g. a full loop of Athlone A1 or A2)
// and progressively refines the stored road polyline over repeated trips using
// accuracy-weighted lateral averaging + Douglas-Peucker simplification.
//
// Precedence across the map and estimator:
//   1. User-refined GPS road track (this module)
//   2. Official GTFS road shape (bus-shapes.json)
//   3. Stop-to-stop fallback

import {
  cumulativeDistances,
  decodePolyline,
  encodePolyline,
  type LatLon,
  projectPointToPolyline,
} from "./polyline";
import { haversineM } from "./realWorld";
import { load, save } from "./storage";

export interface StoredRouteTrack {
  key: string;
  route: string;
  headsign: string;
  /** Google-encoded precision-5 polyline of the refined road geometry. */
  polyline: string;
  /** Number of trips merged into this track. */
  tripsRecorded: number;
  pointCount: number;
  lengthM: number;
  avgAccuracyM: number;
  updatedAt: string;
}

export interface GpsFixSample {
  lat: number;
  lon: number;
  accuracy: number;
  t: number;
}

export interface ActiveRecordingState {
  route: string;
  headsign: string;
  startedAt: number;
  points: GpsFixSample[];
  lengthM: number;
  lastAccuracyM: number | null;
  rejectedCount: number;
}

const STORAGE_KEY = "route-tracks-v1";
const MAX_ACCURACY_M = 35;
const MIN_STEP_M = 6;
const MAX_SPEED_MPS = 35; // ~126 km/h
const MIN_TRIP_POINTS = 8;
const MIN_TRIP_LENGTH_M = 200;
const DP_TOLERANCE_M = 4;
const MERGE_CORRIDOR_M = 45;

const listeners = new Set<() => void>();
const decodedCache = new Map<string, { poly: string; line: LatLon[] }>();
let activeRec: ActiveRecordingState | null = null;

function notify(): void {
  for (const fn of listeners) fn();
}

export function subscribeRouteTracks(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function trackKey(route: string, headsign: string): string {
  return `${route.trim().toUpperCase()}::${headsign.trim().toLowerCase()}`;
}

export function listRouteTracks(): StoredRouteTrack[] {
  const raw = load<StoredRouteTrack[]>(STORAGE_KEY, []);
  return Array.isArray(raw) ? raw.filter((t) => t && typeof t.polyline === "string" && t.polyline.length > 0) : [];
}

function saveRouteTracks(list: StoredRouteTrack[]): void {
  save(STORAGE_KEY, list);
  notify();
}

export function deleteRouteTrack(key: string): void {
  const next = listRouteTracks().filter((t) => t.key !== key);
  decodedCache.delete(key);
  saveRouteTracks(next);
}

export function clearRouteTracks(): void {
  decodedCache.clear();
  saveRouteTracks([]);
}

/** Returns the decoded user-refined road polyline for a route+headsign (or route fallback). */
export function getRefinedRouteLine(route: string, headsign?: string): LatLon[] | null {
  const list = listRouteTracks();
  if (list.length === 0) return null;
  const r = route.trim().toUpperCase();
  const exact = headsign ? list.find((t) => t.key === trackKey(r, headsign)) : undefined;
  const match = exact ?? list.find((t) => t.route.toUpperCase() === r);
  if (!match) return null;
  const cached = decodedCache.get(match.key);
  if (cached && cached.poly === match.polyline) return cached.line;
  const line = decodePolyline(match.polyline);
  if (line.length < 2) return null;
  decodedCache.set(match.key, { poly: match.polyline, line });
  return line;
}

/** Perpendicular distance from point p to segment a->b in metres (local equirectangular). */
function pointToSegmentM(p: LatLon, a: LatLon, b: LatLon): number {
  const cosLat = Math.cos(((a[0] + b[0]) * 0.5 * Math.PI) / 180);
  const mPerDegLat = 111_320;
  const mPerDegLon = 111_320 * cosLat;
  const ax = a[1] * mPerDegLon;
  const ay = a[0] * mPerDegLat;
  const bx = b[1] * mPerDegLon;
  const by = b[0] * mPerDegLat;
  const px = p[1] * mPerDegLon;
  const py = p[0] * mPerDegLat;
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** Douglas-Peucker simplification in metres. */
export function simplifyPolyline(pts: readonly LatLon[], toleranceM = DP_TOLERANCE_M): LatLon[] {
  if (pts.length <= 2) return pts.map((p) => [p[0], p[1]]);
  let maxDist = -1;
  let maxIdx = 0;
  const first = pts[0];
  const last = pts[pts.length - 1];
  for (let i = 1; i < pts.length - 1; i++) {
    const d = pointToSegmentM(pts[i], first, last);
    if (d > maxDist) {
      maxDist = d;
      maxIdx = i;
    }
  }
  if (maxDist > toleranceM) {
    const left = simplifyPolyline(pts.slice(0, maxIdx + 1), toleranceM);
    const right = simplifyPolyline(pts.slice(maxIdx), toleranceM);
    return [...left.slice(0, -1), ...right];
  }
  return [
    [first[0], first[1]],
    [last[0], last[1]],
  ];
}

/**
 * Progressively merges a new GPS trace into an existing road polyline.
 * Each existing vertex within MERGE_CORRIDOR_M of the new trace is pulled toward
 * the new trace's projected point with weight `1 / (tripsRecorded + 1)` scaled by accuracy.
 */
export function mergeRoadGeometry(
  existing: readonly LatLon[],
  incoming: readonly LatLon[],
  tripsRecorded: number,
  incomingAccuracyM = 10,
): LatLon[] {
  if (existing.length < 2) return simplifyPolyline(incoming, DP_TOLERANCE_M);
  if (incoming.length < 2) return [...existing];

  // Higher accuracy (smaller metres) gets slightly stronger pull; bounded to [0.1, 0.5].
  const accFactor = Math.max(0.4, Math.min(1.2, 12 / Math.max(5, incomingAccuracyM)));
  const w = Math.max(0.08, Math.min(0.5, (1 / (tripsRecorded + 1)) * accFactor));

  const refined: LatLon[] = existing.map((pt) => {
    const proj = projectPointToPolyline(pt, incoming);
    if (proj && proj.offsetM <= MERGE_CORRIDOR_M) {
      return [
        pt[0] * (1 - w) + proj.point[0] * w,
        pt[1] * (1 - w) + proj.point[1] * w,
      ];
    }
    return [pt[0], pt[1]];
  });

  // If incoming extends noticeably beyond the existing ends, append/prepend the extension.
  const exCum = cumulativeDistances(refined);
  const headProj = projectPointToPolyline(incoming[0], refined);
  const tailProj = projectPointToPolyline(incoming[incoming.length - 1], refined);
  if (headProj && headProj.alongM < 30 && headProj.offsetM > MERGE_CORRIDOR_M) {
    refined.unshift([incoming[0][0], incoming[0][1]]);
  }
  if (tailProj && tailProj.alongM > exCum[exCum.length - 1] - 30 && tailProj.offsetM > MERGE_CORRIDOR_M) {
    refined.push([incoming[incoming.length - 1][0], incoming[incoming.length - 1][1]]);
  }

  return simplifyPolyline(refined, DP_TOLERANCE_M);
}

// ---- Live GPS Track Recorder --------------------------------------------------------------

export function getActiveRecording(): ActiveRecordingState | null {
  return activeRec;
}

export function startTrackRecording(route: string, headsign: string): ActiveRecordingState {
  activeRec = {
    route: route.trim().toUpperCase(),
    headsign: headsign.trim() || "Loop",
    startedAt: Date.now(),
    points: [],
    lengthM: 0,
    lastAccuracyM: null,
    rejectedCount: 0,
  };
  notify();
  return activeRec;
}

export function pushTrackFix(fix: GpsFixSample): boolean {
  if (!activeRec) return false;
  activeRec.lastAccuracyM = fix.accuracy;
  if (!Number.isFinite(fix.lat) || !Number.isFinite(fix.lon) || fix.accuracy > MAX_ACCURACY_M) {
    activeRec.rejectedCount++;
    notify();
    return false;
  }
  const prev = activeRec.points[activeRec.points.length - 1];
  if (prev) {
    const dist = haversineM(prev.lat, prev.lon, fix.lat, fix.lon);
    if (dist < MIN_STEP_M) return false;
    const dtS = Math.max(0.5, (fix.t - prev.t) / 1000);
    if (dist / dtS > MAX_SPEED_MPS || (dist > 400 && dtS < 10)) {
      activeRec.rejectedCount++;
      notify();
      return false;
    }
    activeRec.lengthM += dist;
  }
  activeRec.points.push({ lat: fix.lat, lon: fix.lon, accuracy: fix.accuracy, t: fix.t });
  notify();
  return true;
}

export function cancelTrackRecording(): void {
  activeRec = null;
  notify();
}

/**
 * Finishes the active recording, simplifies and merges it into the stored route track.
 * Returns the saved track, or null if too short to be useful.
 */
export function finishTrackRecording(): StoredRouteTrack | null {
  const rec = activeRec;
  activeRec = null;
  if (!rec || rec.points.length < MIN_TRIP_POINTS || rec.lengthM < MIN_TRIP_LENGTH_M) {
    notify();
    return null;
  }
  const rawLine: LatLon[] = rec.points.map((p) => [p.lat, p.lon]);
  const avgAcc = rec.points.reduce((s, p) => s + p.accuracy, 0) / rec.points.length;
  return commitRouteTrace(rec.route, rec.headsign, rawLine, avgAcc);
}

/** Merges a raw GPS trace directly into storage (used by recorder and imports). */
export function commitRouteTrace(
  route: string,
  headsign: string,
  rawLine: readonly LatLon[],
  avgAccuracyM = 10,
): StoredRouteTrack | null {
  if (rawLine.length < 2) return null;
  const key = trackKey(route, headsign);
  const list = listRouteTracks();
  const idx = list.findIndex((t) => t.key === key);
  const prev = idx >= 0 ? list[idx] : null;

  const merged = prev
    ? mergeRoadGeometry(decodePolyline(prev.polyline), rawLine, prev.tripsRecorded, avgAccuracyM)
    : simplifyPolyline(rawLine, DP_TOLERANCE_M);

  const cum = cumulativeDistances(merged);
  const lengthM = Math.round(cum[cum.length - 1] ?? 0);
  const tripsRecorded = (prev?.tripsRecorded ?? 0) + 1;
  const blendedAcc = prev
    ? Math.round(((prev.avgAccuracyM * prev.tripsRecorded + avgAccuracyM) / tripsRecorded) * 10) / 10
    : Math.round(avgAccuracyM * 10) / 10;

  const next: StoredRouteTrack = {
    key,
    route: route.trim().toUpperCase(),
    headsign: headsign.trim() || "Loop",
    polyline: encodePolyline(merged),
    tripsRecorded,
    pointCount: merged.length,
    lengthM,
    avgAccuracyM: blendedAcc,
    updatedAt: new Date().toISOString(),
  };

  const out = idx >= 0 ? list.map((t, i) => (i === idx ? next : t)) : [...list, next];
  decodedCache.set(key, { poly: next.polyline, line: merged });
  saveRouteTracks(out);
  return next;
}

export function exportRouteTracksJson(): string {
  return JSON.stringify(
    {
      format: "commuteer-route-tracks/1",
      exportedAt: new Date().toISOString(),
      tracks: listRouteTracks(),
    },
    null,
    2,
  );
}

export function importRouteTracksJson(json: string): number {
  const parsed = JSON.parse(json) as { tracks?: StoredRouteTrack[] };
  if (!parsed || !Array.isArray(parsed.tracks)) return 0;
  let imported = 0;
  for (const t of parsed.tracks) {
    if (!t || typeof t.route !== "string" || typeof t.polyline !== "string") continue;
    const line = decodePolyline(t.polyline);
    if (line.length >= 2) {
      commitRouteTrace(t.route, t.headsign || "Loop", line, t.avgAccuracyM || 10);
      imported++;
    }
  }
  return imported;
}
