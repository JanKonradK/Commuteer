// Where is my bus? Places a GPS fix on the trip's stops: the stop it is at, or the
// stop it is heading for, and how many stops before yours.

import type { BusPack, BusVehicle } from "./buses";
import { memoTrip, tripStopSchedule } from "./packIndex";
import { type LatLon, projectPointToPolyline } from "./polyline";

export interface TripStop { name: string; seq: number; lat: number; lon: number }

export interface BusWhere {
  atStop: TripStop | null; // within AT_STOP_M of a stop
  next: TripStop | null; // the next stop it will reach (null at the end of the line)
  /** Stops until the target, counting it: 0 = at it, 1 = next stop. Negative = passed it. */
  stopsTo: number;
  ageS: number; // how old the GPS fix is
  offRoute: boolean; // the fix is far from every part of the route
  segment: number; // segment index the fix projected onto (feed back as `prevSegment`)
}

const AT_STOP_M = 60;
const OFF_ROUTE_M = 1500;

/** The stops of a trip, in order, with their positions. Cached per pack. */
export function tripStops(pack: BusPack, tripId: string): TripStop[] {
  return memoTrip(pack, "whereStops", tripId, () =>
    tripStopSchedule(pack, tripId).map(({ name, seq, lat, lon }) => ({ name, seq, lat, lon })));
}

/** Local flat projection in metres (fine for a few tens of km). */
function xy(lat0: number, p: { lat: number; lon: number }): [number, number] {
  const k = Math.PI / 180 * 6371000;
  return [(p.lon) * k * Math.cos(lat0 * Math.PI / 180), p.lat * k];
}

/** Stops either side of the feed's current stop that a fix may project onto (#024/#025). */
export const SEQ_WINDOW_STOPS = 3;

/**
 * Candidate segment range [lo, hi] (inclusive segment indices) around the stop with
 * sequence `seq`, so a loop route that passes the same road twice can't project a fix
 * onto the wrong lap. Null when `seq` is unknown or not on this trip (search everything).
 */
export function segmentWindow(stops: { seq: number }[], seq: number | null | undefined): [number, number] | null {
  if (seq === null || seq === undefined || stops.length < 2) return null;
  const k = stops.findIndex((s) => s.seq === seq);
  if (k < 0) return null;
  // Segment i joins stops i and i+1: the bus heading to stop k is on segment k-1.
  return [Math.max(0, k - 1 - SEQ_WINDOW_STOPS), Math.min(stops.length - 2, k + SEQ_WINDOW_STOPS - 1)];
}

/** Where the bus is relative to the stop with sequence `targetSeq`.
 * `prevSegment` (the segment of the previous fix) keeps loop projections monotonic. */
export function whereBus(
  stops: TripStop[],
  v: BusVehicle,
  targetSeq: number,
  now: number,
  prevSegment?: number | null,
): BusWhere | null {
  if (stops.length < 2) return null;
  const lat0 = v.lat;
  const [px, py] = xy(lat0, v);
  const win =
    segmentWindow(stops, v.seq) ??
    (prevSegment !== null && prevSegment !== undefined && prevSegment >= 0
      ? ([Math.max(0, prevSegment - 1), Math.min(stops.length - 2, prevSegment + 2 * SEQ_WINDOW_STOPS)] as [number, number])
      : null);
  const [lo, hi] = win ?? [0, stops.length - 2];
  // Closest segment between consecutive stops; ties go to the earlier one.
  let best = { i: lo, d: Infinity, f: 0 };
  for (let i = lo; i <= hi; i++) {
    const [ax, ay] = xy(lat0, stops[i]);
    const [bx, by] = xy(lat0, stops[i + 1]);
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const f = len2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
    const d = Math.hypot(px - (ax + f * dx), py - (ay + f * dy));
    if (d < best.d - 1) best = { i, d, f };
  }
  const dist = (s: TripStop) => { const [x, y] = xy(lat0, s); return Math.hypot(px - x, py - y); };
  const a = stops[best.i], b = stops[best.i + 1];
  const atStop = dist(a) <= AT_STOP_M ? a : dist(b) <= AT_STOP_M ? b : null;
  // Index by position in the window, not `indexOf`: a loop calls its terminus twice.
  const atIdx = atStop ? (atStop === a ? best.i : best.i + 1) : -1;
  const nextIdx = atStop ? atIdx + 1 : best.i + 1;
  const targetIdx = stops.findIndex((s) => s.seq === targetSeq);
  // (seq is unique per trip, so a loop's two terminus calls are told apart.)
  // Stops until the target, counting the target: 0 = at it, 1 = it is the next stop.
  const lastIdx = atStop ? atIdx : best.i;
  const stopsTo = targetIdx < 0 ? 0 : targetIdx - lastIdx;
  return {
    atStop,
    next: stops[nextIdx] ?? null,
    stopsTo,
    ageS: Math.max(0, Math.round((now - v.t) / 1000)),
    offRoute: best.d > OFF_ROUTE_M,
    segment: best.i,
  };
}

/** Further from its road than this, it is not on it. */
const OFF_ROAD_M = 250;
/** Measured from the road it takes, when that is known: roads bend far from the straight line between two stops. */
export function onItsRoad(w: BusWhere, at: { lat: number; lon: number }, road: readonly LatLon[] | null | undefined): BusWhere {
  const near = road && road.length > 1 ? projectPointToPolyline([at.lat, at.lon], road) : null;
  return near ? { ...w, offRoute: near.offsetM > OFF_ROAD_M } : w;
}

/** "At Moate · 3 stops away", "Heading to Ballymahon · your stop is next". */
export function whereText(w: BusWhere, target: "board" | "alight" | "end"): string {
  if (w.offRoute) return "Off the usual route";
  const here = w.atStop ? `At ${w.atStop.name}` : w.next ? `Heading to ${w.next.name}` : "At the last stop";
  const n = w.stopsTo;
  // A bus you only look at: its last stop is not yours.
  if (target === "end" && n <= 0) return "At the last stop";
  if (target === "end" && n === 1 && !w.atStop) return `${here}, the last stop`;
  if (n < 0) return target === "board" ? `${here} · passed your stop` : `${here} · past your stop`;
  if (n === 0) return target === "board" ? "At your stop now" : "At your stop";
  if (n === 1 && !w.atStop) return `${here} · your stop is next`;
  if (target === "board") return `${here} · ${n === 1 ? "1 stop away" : `${n} stops away`}`;
  return `${here} · ${n === 1 ? "1 stop to go" : `${n} stops to go`}`;
}
