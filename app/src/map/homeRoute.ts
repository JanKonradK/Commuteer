// The route picked in the home panel, as lines on the map: the bus along its real road from your
// stop to where you get off, the walk, then the shuttle.

import type { BusPack } from "../lib/buses";
import type { Commute, Connection, Leg, LegTrip } from "../lib/commute";
import { fetchRoadLine, fetchWalkRoute } from "../lib/places";
import { haversineM, tripStopSchedule } from "../lib/realWorld";
import { tripShape } from "../lib/shapes";
import type { PlanLeg } from "../lib/planner";
import { clock } from "../lib/predict";
import { type Shuttle, shuttleStopCoords } from "../lib/shuttles";
import { load } from "../lib/storage";

export type Pt = [number, number];
export interface HomeLine {
  kind: "ride" | "walk";
  /** Follows the road. False while (or if) only the two ends are known. */
  road: boolean;
  points: Pt[];
  /** What you ride: its colour is the line's. */
  route?: string;
}
export interface HomeRoute {
  /** Changes when a different journey is picked, not when its times move. */
  id: string;
  /** The way itself: the same for a later bus on the same road. */
  way: string;
  lines: HomeLine[];
  /** Where you get on, change and arrive. */
  stops: { at: Pt; name: string; end?: boolean; label?: boolean; /** Where you change: named plainly. */ mid?: boolean; /** When you leave or arrive. */ time?: string }[];
  /** Buses to keep on the map when it is zoomed out to the whole route. */
  tripIds: string[];
}

/** The part of a line between the points nearest `a` and `b`; empty when it runs the other way. */
export function sliceLine(line: readonly Pt[], a: Pt, b: Pt): Pt[] {
  const nearest = (p: Pt, from: number) => {
    let best = from;
    let bestM = Infinity;
    for (let i = from; i < line.length; i++) {
      const d = haversineM(p[0], p[1], line[i][0], line[i][1]);
      if (d < bestM) { bestM = d; best = i; }
    }
    return best;
  };
  const i = nearest(a, 0);
  const j = nearest(b, i);
  return j > i ? [a, ...line.slice(i, j + 1), b] : [];
}

/** Middle of Center Parcs Longford Forest (OpenStreetMap), until the phone has been there. */
const KNOWN: Record<string, Pt> = { "West Yard": [53.5581, -7.7091] };

/** The shuttle's road from Ballymahon to West Yard (OpenStreetMap), so it needs no router. */
const KNOWN_ROAD: Pt[] = [[53.56422,-7.76649],[53.56417,-7.76647],[53.564,-7.76678],[53.56446,-7.76748],[53.56514,-7.7661],[53.56421,-7.76475],[53.56223,-7.76268],[53.56084,-7.76059],[53.56067,-7.76014],[53.55967,-7.75493],[53.55718,-7.74477],[53.55509,-7.73653],[53.55354,-7.72999],[53.55695,-7.72506],[53.55806,-7.72053],[53.55538,-7.71691],[53.55579,-7.716],[53.55622,-7.71552],[53.55646,-7.71504],[53.55663,-7.7145],[53.55666,-7.71392],[53.55652,-7.71323],[53.55627,-7.71299],[53.55576,-7.71183],[53.55564,-7.71166],[53.55544,-7.71158],[53.55514,-7.71106],[53.55572,-7.7096],[53.55598,-7.70932],[53.5562,-7.70927],[53.55696,-7.70944],[53.55737,-7.70942],[53.55773,-7.70917],[53.55799,-7.70876]];
/** Further than this from its ends, it is another trip. */
const SAME_PLACE_M = 400;
/** A road the app comes with, from `a` to `b`, either way round. */
export function knownRoad(a: Pt, b: Pt): Pt[] | null {
  const [first, last] = [KNOWN_ROAD[0], KNOWN_ROAD[KNOWN_ROAD.length - 1]];
  const at = (p: Pt, q: Pt) => haversineM(...p, ...q) < SAME_PLACE_M;
  if (at(a, first) && at(b, last)) return [a, ...KNOWN_ROAD, b];
  return at(a, last) && at(b, first) ? [a, ...[...KNOWN_ROAD].reverse(), b] : null;
}

/** Where a shuttle stop is: measured by this phone, then the timetable's own, then a known place. */
export function placeAt(name: string, shuttle: Shuttle | undefined): Pt | null {
  const saved = load<Record<string, { latitude: number; longitude: number }>>("place-locations", {})[name];
  if (saved) return [saved.latitude, saved.longitude];
  const c = shuttle && shuttleStopCoords(shuttle).get(name);
  return c ? [c.lat, c.lon] : KNOWN[name] ?? null;
}

/** `near` stands in for a shuttle stop nobody has measured: the bus stop you walk to or from. */
function rideLine(trip: LegTrip, leg: Leg, pack: BusPack, shuttles: Shuttle[], near?: { from?: Pt; to?: Pt }): HomeLine | null {
  if (trip.kind === "shuttle" && leg.kind === "shuttle") {
    const s = shuttles.find((x) => x.id === leg.id);
    const a = placeAt(leg.from, s) ?? near?.from;
    const b = placeAt(leg.to, s) ?? near?.to;
    if (!a || !b) return null;
    const known = knownRoad(a, b);
    return { kind: "ride", road: !!known, points: known ?? [a, b], route: "shuttle" };
  }
  const d = trip.busInfo;
  if (!d) return null;
  const calls = tripStopSchedule(pack, d.tripId).filter((s) => s.seq >= d.fromSeq && s.seq <= d.toSeq);
  if (calls.length < 2) return null;
  const pts = calls.map((s) => [s.lat, s.lon] as Pt);
  const line = sliceLine((tripShape(pack, d.tripId)?.shape.line ?? []) as Pt[], pts[0], pts[pts.length - 1]);
  return { kind: "ride", road: line.length > 1, points: line.length > 1 ? line : pts, route: trip.label };
}

/** Lines known at once, without the network. Null when there is nothing to draw. */
export function homeRoute(c: Connection, commute: Commute, places: readonly string[], pack: BusPack, shuttles: Shuttle[]): HomeRoute | null {
  const onFirst = c.stage !== "second" && c.first.kind !== "walk";
  let first = onFirst && c.first.kind === "bus" ? rideLine(c.first, commute.legs[0], pack, shuttles) : null;
  const second = c.second && rideLine(c.second, commute.legs[1], pack, shuttles, { from: first?.points[first.points.length - 1] });
  if (onFirst && !first) first = rideLine(c.first, commute.legs[0], pack, shuttles, { to: second?.points[0] });
  if (!first && !second) return null;
  const lines: HomeLine[] = [];
  if (first) lines.push(first);
  if (first && second) {
    const ends: [Pt, Pt] = [first.points[first.points.length - 1], second.points[0]];
    if (haversineM(...ends[0], ...ends[1]) > 30) lines.push({ kind: "walk", road: false, points: ends });
  }
  if (second) lines.push(second);
  const stops: HomeRoute["stops"] = [];
  // The change goes by its bus stop, whichever way round the trip is.
  const busFirst = c.first.kind === "bus";
  if (first) stops.push({ at: first.points[0], name: places[0] }, { at: first.points[first.points.length - 1], name: places[1], end: !second, mid: !!second && busFirst });
  if (second) stops.push({ at: second.points[0], name: places[2], mid: !!first && !busFirst }, { at: second.points[second.points.length - 1], name: places[3], end: true });
  const trips = [c.first, c.second].flatMap((t) => (t?.busInfo ? [t.busInfo.tripId] : []));
  stops[0].label = true;
  stops[0].time = clock((first ? c.first : c.second!).departS);
  stops[stops.length - 1].time = clock((second ? c.second! : c.first).arriveS);
  return settle({ id: trips.join("+") || `${c.first.label}-${c.first.scheduledDepartS}`, lines, stops, tripIds: trips });
}

/** Lines already laid along roads, so picking the same way again draws it right the first time. */
const laid = new Map<string, HomeLine[]>();
function settle(r: Omit<HomeRoute, "way">): HomeRoute {
  const way = r.lines.map((l) => `${l.kind}${l.route ?? ""} ${l.points.length}:${l.points[0].join()}>${l.points[l.points.length - 1].join()}`).join("|");
  return { ...r, way, lines: laid.get(way) ?? r.lines };
}

/** Closer to the end than this, a change is not worth its own dot. */
const NEAR_END_M = 60;

/** A planned journey, drawn the same way. */
export function plannedRoute(j: { id: string; legs: PlanLeg[] }, pack?: BusPack | null): HomeRoute | null {
  const lines = j.legs.filter((l) => l.polyline.length > 1).map((l): HomeLine => {
    const points = l.polyline as Pt[];
    if (l.kind === "walk") return { kind: "walk", road: points.length > 2, points };
    const road = l.kind === "bus" && l.tripId && pack ? sliceLine((tripShape(pack, l.tripId)?.shape.line ?? []) as Pt[], points[0], points[points.length - 1]) : [];
    return { kind: "ride", road: road.length > 1 || l.kind === "train", points: road.length > 1 ? road : points, route: l.kind === "train" ? "rail" : l.label };
  });
  if (!lines.length) return null;
  const last = j.legs[j.legs.length - 1];
  const end: Pt = [last.toLat, last.toLon];
  const board = j.legs.find((l) => l.kind !== "walk");
  const stops: HomeRoute["stops"] = j.legs
    .filter((l) => l !== j.legs[0] || l.kind !== "walk") // you are there: the location dot shows it
    .map((l) => ({ at: [l.fromLat, l.fromLon] as Pt, name: l.fromName, label: l === board, time: l === board ? clock(l.departS) : undefined }))
    .filter((s) => s.label || haversineM(...s.at, ...end) > NEAR_END_M);
  return settle({
    id: j.id, lines, stops: [...stops, { at: end, name: last.toName.replace(/\s*\(.*\)$/, ""), end: true, time: clock(last.arriveS) }],
    tripIds: j.legs.flatMap((l) => (l.tripId ? [l.tripId] : [])),
  });
}

/** Asked for from west to east whichever way you go: a shuttle goes and comes back the same way. */
async function sameRoad(points: Pt[]): Promise<Pt[] | null> {
  if (points.length !== 2 || points[0][1] <= points[1][1]) return fetchRoadLine(points);
  const back = await fetchRoadLine([points[1], points[0]]);
  return back && [...back].reverse();
}

/** Further along than this it is another part of the way, not a turn at its end. */
const HOOK_M = 1500;
/** A router may drive past a stop, turn and come back. The line then starts, and ends, where it last or first meets the stop. */
export function trimHooks(line: readonly Pt[]): Pt[] {
  const end = (l: readonly Pt[]) => { // cuts what comes before the last time it is back at its start
    let along = 0, cut = 0;
    for (let i = 1; i < l.length; i++) {
      along += haversineM(...l[i - 1], ...l[i]);
      if (along > HOOK_M) break;
      if (haversineM(...l[i], ...l[0]) < 40 && along > 80) cut = i;
    }
    return cut && cut < l.length - 1 ? [l[0], ...l.slice(cut + 1)] : [...l];
  };
  return end(end(line).reverse()).reverse();
}

/** The same route with its straight parts laid along roads and paths, once the router answers. */
export async function onRoads(r: HomeRoute): Promise<HomeRoute> {
  if (r.lines.every((l) => l.road)) return r;
  const lines = await Promise.all(r.lines.map(async (l) => {
    if (l.road) return l;
    if (l.kind === "ride") {
      const points = await sameRoad(l.points);
      return points ? { ...l, road: true, points: trimHooks(points) } : l;
    }
    const [a, b] = [l.points[0], l.points[l.points.length - 1]];
    const w = await fetchWalkRoute({ lat: a[0], lon: a[1] }, { lat: b[0], lon: b[1] });
    return w.roadRouted ? { ...l, road: true, points: w.polyline as Pt[] } : l;
  }));
  if (lines.every((l) => l.road)) {
    if (laid.size > 40) laid.clear();
    laid.set(r.way, lines);
  }
  return { ...r, lines };
}
