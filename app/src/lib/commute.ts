// Two-leg journeys: e.g. bus 466 Athlone -> Ballymahon, walk, shuttle -> West Yard.
// For each first-leg departure, find the first second-leg departure you can still
// make after walking, using live bus delays where known.

import { type BusDeparture, type BusPack, busDepartures, groupStops, type StopGroup, withLiveDelays } from "./buses";
import { type BusBands, chanceCatch, type DelayDist, delayDist, range80 } from "./busOdds";
import type { Place } from "./places";
import { estimateRealWorldBus, tripStopSchedule } from "./realWorld";
import { secondsIntoDay } from "./serviceClock";
import { load, save } from "./storage";
import { type Shuttle, shuttleStopCoords, shuttleTrips } from "./shuttles";

export type Leg =
  | { kind: "bus"; from: string; to: string } // stop group keys
  | { kind: "shuttle"; id: string; from: string; to: string }; // shuttle id + stop names

export interface Commute {
  legs: [Leg, Leg];
  walkMin: number;
}

export interface LegTrip {
  kind: "bus" | "shuttle" | "walk";
  label: string; // route number or shuttle name
  departS: number; // best estimate (live if known)
  arriveS: number;
  scheduledDepartS: number;
  scheduledArriveS: number;
  live: boolean;
  canceled: boolean;
  busInfo?: BusDeparture;
  userEstimate?: boolean;
  departRange?: [number, number]; // ~80% of buses reach the boarding stop in this window
  arriveRange?: [number, number];
}

export interface Connection {
  first: LegTrip;
  second: LegTrip | null; // null: nothing catchable today
  spareMin: number | null; // minutes to spare at the change, after walking
  changedFrom?: LegTrip; // the timetable connection that live updates replaced
  stage?: JourneyStage;
  overnight?: boolean;
  longWait?: boolean;
  positionUncertain?: boolean;
  underway?: boolean; // already departed: you may be on it
  catchChance?: number; // P(you make the change), from measured bus delay spreads
  ifMissed?: LegTrip; // what to take instead when you do not make it
}

export type JourneyStage = "start" | "first" | "transfer" | "secondStop" | "second";
export interface JourneyContext {
  stage: JourneyStage;
  first?: LegTrip; // a chosen first leg, including a user-confirmed actual departure
  locationBased?: boolean;
  walkMinOverride?: number;
  second?: LegTrip;
}

export function connectionKey(c: Connection): string {
  return `${c.first.kind === "walk" ? "current-position" : tripKey(c.first)}>${c.second ? tripKey(c.second) : "none"}`;
}

export interface CommutePlan {
  connections: Connection[];
  underway: Connection[]; // trips that have left and not yet arrived
  warnings: string[];
  walkMin: number;
  feedAt: number | null;
  fetchedAt: number;
}

function fromBus(d: BusDeparture, pack?: BusPack, now?: Date, nowS?: number): LegTrip {
  const feedLive = d.departDelayS !== null || d.arriveDelayS !== null;
  // When TFI's TripUpdate delay is missing but the bus has a fresh GPS fix,
  // derive real-world delay directly from GPS progress instead of falling back to timetable.
  let gpsFallbackDelayS: number | null = null;
  if (!feedLive && d.vehicle && pack && now && nowS !== undefined) {
    const est = estimateRealWorldBus({
      tripId: d.tripId,
      route: d.route,
      stops: tripStopSchedule(pack, d.tripId),
      vehicle: d.vehicle,
      tfiDelayS: null,
      leadMin: Math.max(0, (d.arriveS - nowS) / 60),
      nowMs: now.getTime(),
      nowS,
      serviceDate: d.serviceDate,
    });
    if (est.source === "gps") gpsFallbackDelayS = est.delayS;
  }
  const live = feedLive || gpsFallbackDelayS !== null;
  return {
    kind: "bus",
    label: d.route,
    departS: d.departS + (d.departDelayS ?? gpsFallbackDelayS ?? 0),
    arriveS: d.arriveS + (d.arriveDelayS ?? d.departDelayS ?? gpsFallbackDelayS ?? 0),
    scheduledDepartS: d.departS,
    scheduledArriveS: d.arriveS,
    live,
    canceled: d.canceled,
    busInfo: d,
  };
}

function legTrips(
  leg: Leg,
  pack: BusPack,
  shuttles: Shuttle[],
  now: Date,
  afterS: number,
  horizonMin: number,
): LegTrip[] {
  if (leg.kind === "shuttle") {
    const s = shuttles.find((x) => x.id === leg.id);
    if (!s) return [];
    // Tomorrow's trips too, so a morning bus finds its morning shuttle the evening before.
    const tomorrow = new Date(now.getTime() + DAY_S * 1000);
    const trips = [
      ...shuttleTrips(s, leg.from, leg.to, now, afterS - UNDERWAY_LOOKBACK_S).map((t) => [t, 0] as const),
      ...shuttleTrips(s, leg.from, leg.to, tomorrow, 0).map((t) => [t, DAY_S] as const),
    ].filter(([t, day]) => t.departS + day <= afterS + horizonMin * 60);
    return trips.map(([t, day]) => ({
      kind: "shuttle",
      label: s.name,
      departS: t.departS + day,
      arriveS: t.arriveS + day,
      scheduledDepartS: t.departS + day,
      scheduledArriveS: t.arriveS + day,
      live: false,
      canceled: false,
    }));
  }
  const groups = groupStops(pack);
  const from = groups.find((g) => g.key === leg.from);
  const to = groups.find((g) => g.key === leg.to);
  if (!from || !to) return [];
  return busDepartures(pack, from, to, now, horizonMin, 120).map((d) => fromBus(d));
}

const DAY_S = 86_400;
/** Trips are kept this long after departure so a bus you are on stays in the app. */
const UNDERWAY_LOOKBACK_S = 3 * 3600;

function tripKey(t: LegTrip): string {
  return t.busInfo ? `${t.busInfo.tripId}@${t.busInfo.serviceDate}` : `${t.label}@${t.scheduledDepartS}`;
}

/** Build both legs from one feed request, then calculate catchable connections. */
export async function planCommute(
  commute: Commute,
  pack: BusPack,
  shuttles: Shuttle[],
  now: Date,
  count = 4,
  context: JourneyContext = { stage: "start" },
  bands?: BusBands,
): Promise<CommutePlan> {
  const nowS = secondsIntoDay(now);
  const requestedWalk = context.walkMinOverride ?? commute.walkMin;
  const walkMin = context.stage === "secondStop" || context.stage === "second" ? 0 : Number.isFinite(requestedWalk) ? Math.min(60, Math.max(0, requestedWalk)) : 5;
  const warnings: string[] = [];
  if (context.stage === "first" && !context.first) {
    return { connections: [], underway: [], warnings: ["Waiting for phone location to update the remaining journey."], walkMin, feedAt: null, fetchedAt: Date.now() };
  }
  let firstLegs = legTrips(commute.legs[0], pack, shuttles, now, nowS, 960);
  if (context.stage === "first" && context.first) firstLegs = [context.first];
  if (context.stage === "transfer" || context.stage === "secondStop" || context.stage === "second") {
    firstLegs = [{ kind: "walk", label: "Your current position", departS: nowS, arriveS: nowS,
      scheduledDepartS: nowS, scheduledArriveS: nowS, live: false, canceled: false }];
  }
  const legs = [
    firstLegs,
    context.stage === "second" && context.second ? [context.second] : legTrips(commute.legs[1], pack, shuttles, now, nowS, 1080),
  ];
  const buses = legs.flat().flatMap((t) => t.busInfo ? [t.busInfo] : []);
  let updated = buses;
  try {
    updated = await withLiveDelays(buses, 8000, { pack });
    if (updated.some((d) => d.feedStale)) warnings.push("Live times delayed, using the timetable.");
  } catch {
    warnings.push("Live bus times unavailable, using the timetable.");
  }
  let i = 0;
  const [allFirsts, allSeconds] = legs.map((trips) => trips.map((t) => t.busInfo ? fromBus(updated[i++], pack, now, nowS) : t)
    .map((t) => withRanges(t, bands, nowS)).filter((t) => !t.canceled && !t.busInfo?.skipped));
  const [firsts, seconds] = [allFirsts, allSeconds].map((trips, legIndex) => trips
    .filter((t) => (t.departS >= nowS
      || (legIndex === 0 && context.stage === "first" && context.first && tripKey(t) === tripKey(context.first))
      || (legIndex === 1 && context.stage === "second" && context.second && tripKey(t) === tripKey(context.second))))
    .sort((a, b) => a.departS - b.departS));
  const connect = (first: LegTrip): Connection => {
    const ready = Math.max(nowS, first.arriveS) + walkMin * 60;
    // A later express bus can arrive before an earlier slow service.
    const second = seconds.filter((t) => context.stage === "second" || t.departS >= ready)
      .sort((a, b) => a.arriveS - b.arriveS || b.departS - a.departS)[0] ?? null;
    const ifMissed = second && context.stage !== "second" ? seconds.filter((t) => t.departS > second.departS).sort((a, b) => a.arriveS - b.arriveS)[0] : undefined;
    const scheduledReady = first.scheduledArriveS + walkMin * 60;
    const scheduledSecond = seconds.filter((t) => t.scheduledDepartS >= scheduledReady)
      .sort((a, b) => a.scheduledArriveS - b.scheduledArriveS || b.scheduledDepartS - a.scheduledDepartS)[0];
    return {
      first, second, spareMin: second ? (second.departS - ready) / 60 : null,
      changedFrom: scheduledSecond && (!second || tripKey(scheduledSecond) !== tripKey(second)) ? scheduledSecond : undefined,
      stage: context.stage,
      overnight: !!second && second.departS >= 86400 && first.arriveS < 86400,
      longWait: !!second && second.departS - ready > 120 * 60,
      positionUncertain: context.stage === "first" && first.arriveS < nowS,
      catchChance: second && bands ? catchOdds(first, second, walkMin, bands, nowS) : undefined,
      ifMissed,
    };
  };
  const all = firsts.map(connect);
  // Departed but not arrived: the user may be on board without having tapped Follow.
  const moving = (t: LegTrip) => t.kind !== "walk" && t.departS < nowS && t.arriveS > nowS - 60;
  const underway = context.stage === "start" || context.stage === "transfer" || context.stage === "secondStop" ? [
    ...(context.stage === "start" ? allFirsts.filter(moving).map((t): Connection => ({ ...connect(t), stage: "first", underway: true })) : []),
    ...allSeconds.filter(moving).map((second): Connection => ({
      first: { kind: "walk", label: "Your current position", departS: nowS, arriveS: nowS,
        scheduledDepartS: nowS, scheduledArriveS: nowS, live: false, canceled: false },
      second, spareMin: 0, stage: "second", underway: true,
    })),
  ].sort((a, b) => b.first.departS - a.first.departS).slice(0, 3) : [];
  // Several first legs often feed the same second leg (e.g. three shuttles, one bus home).
  // Only the latest of them is worth showing: same arrival, least waiting around.
  const best = new Map<string, Connection>();
  for (const c of all) {
    const key = c.second ? tripKey(c.second) : `none@${tripKey(c.first)}`;
    const seen = best.get(key);
    if (!seen || c.first.departS > seen.first.departS) best.set(key, c);
  }
  const options = [...best.values()];
  const complete = options.filter((c) => c.second);
  // Nobody leaves tonight to wait at the change until morning when they can leave in the morning.
  const sane = complete.filter((c) => !c.overnight);
  const results = sane.length ? sane : complete.length ? complete : options;
  const feedTimes = updated.flatMap((d) => d.feedAt ? [d.feedAt] : []);
  return {
    connections: results.sort((a, b) =>
      (a.second?.arriveS ?? Infinity) - (b.second?.arriveS ?? Infinity) || a.first.departS - b.first.departS,
    ).slice(0, count),
    underway, warnings, walkMin, feedAt: feedTimes.length ? Math.min(...feedTimes) : null, fetchedAt: Date.now(),
  };
}

const busDist = (t: LegTrip, end: "departure" | "arrival", bands: BusBands, nowS: number): DelayDist | null => {
  if (t.kind !== "bus" || !t.busInfo) return null;
  const d = t.busInfo;
  const schedS = end === "departure" ? d.departS : d.arriveS;
  const update = end === "departure" ? d.departureUpdate : d.arrivalUpdate;
  return delayDist(bands, {
    route: d.route,
    leadMin: Math.max(0, (schedS - nowS) / 60),
    liveDelayMin: update ? update.delayS / 60 : null,
    scheduledAt: Date.now() + (schedS - nowS) * 1000, // period-stratified bands (#083)
  });
};

/** 80% windows for when the bus reaches each stop, from measured error of TFI estimates. */
function withRanges(t: LegTrip, bands: BusBands | undefined, nowS: number): LegTrip {
  if (!bands || t.kind !== "bus" || !t.busInfo) return t;
  const window = (end: "departure" | "arrival", schedS: number): [number, number] => {
    const [lo, hi] = range80(busDist(t, end, bands, nowS)!);
    return [schedS + lo * 60, schedS + hi * 60];
  };
  return { ...t, departRange: window("departure", t.scheduledDepartS), arriveRange: window("arrival", t.scheduledArriveS) };
}

function catchOdds(first: LegTrip, second: LegTrip, walkMin: number, bands: BusBands, nowS: number): number | undefined {
  const a = first.kind === "walk" || first.arriveS <= nowS - 60 ? null : busDist(first, "arrival", bands, nowS);
  const b = busDist(second, "departure", bands, nowS);
  if (!a && !b) return undefined; // timetable and shuttle legs: no spread to report
  const arriveS = a ? first.scheduledArriveS : Math.max(nowS, first.arriveS);
  return chanceCatch(a, arriveS, walkMin * 60, b, b ? second.scheduledDepartS : second.departS);
}

export async function connections(commute: Commute, pack: BusPack, shuttles: Shuttle[], now: Date, count = 4): Promise<Connection[]> {
  return (await planCommute(commute, pack, shuttles, now, count)).connections;
}

export function reverse(c: Commute): Commute {
  const flip = (l: Leg): Leg => ({ ...l, from: l.to, to: l.from });
  return { walkMin: c.walkMin, legs: [flip(c.legs[1]), flip(c.legs[0])] };
}

export interface CommutePlanQuery {
  from: Place;
  to: Place;
  pinnedLegs: [Leg, Leg];
  walkMin: number;
  shuttles: Shuttle[];
}

function resolveLegEndpoint(
  leg: Leg,
  end: "from" | "to",
  pack: BusPack,
  groups: StopGroup[],
  shuttles: Shuttle[],
): Place | null {
  if (leg.kind === "bus") {
    const target = leg[end];
    const g = groups.find((x) => x.key === target || x.stops.some((idx) => pack.stops[idx]?.[0] === target));
    if (!g) return null;
    const s = pack.stops[g.stops[0]];
    return {
      id: `stop:${g.key}`,
      name: g.name,
      subtitle: "Bus stop",
      kind: "stop",
      lat: s[2],
      lon: s[3],
      stopGroupKey: g.key,
    };
  }
  const sh = shuttles.find((x) => x.id === leg.id);
  const stopName = leg[end];
  if (sh) {
    const coord = shuttleStopCoords(sh).get(stopName);
    if (coord) {
      return {
        id: `shuttle:${sh.id}:${stopName}`,
        name: stopName,
        subtitle: sh.name,
        kind: "poi",
        lat: coord.lat,
        lon: coord.lon,
      };
    }
  }
  const byName = groups.find((g) => g.name.toLowerCase() === stopName.toLowerCase());
  if (byName) {
    const s = pack.stops[byName.stops[0]];
    return {
      id: `stop:${byName.key}`,
      name: byName.name,
      subtitle: "Bus stop",
      kind: "stop",
      lat: s[2],
      lon: s[3],
      stopGroupKey: byName.key,
    };
  }
  return null;
}

/**
 * Adapter (#218): turns a saved 2-leg Commute into a planner query (`from`, `to`,
 * `pinnedLegs`) so CommuteView can fetch multi-modal alternatives when the pinned
 * connection fails. Returns null if either endpoint lacks coordinates.
 */
export function commuteToPlanQuery(
  commute: Commute,
  pack: BusPack,
  shuttles: Shuttle[] = [],
): CommutePlanQuery | null {
  const groups = groupStops(pack);
  const from = resolveLegEndpoint(commute.legs[0], "from", pack, groups, shuttles);
  const to = resolveLegEndpoint(commute.legs[1], "to", pack, groups, shuttles);
  if (!from || !to) return null;
  return {
    from,
    to,
    pinnedLegs: commute.legs,
    walkMin: commute.walkMin,
    shuttles,
  };
}

const DEFAULT: Commute = {
  walkMin: 5,
  legs: [
    { kind: "bus", from: "8330B455691", to: "8290B1520801" }, // Athlone Stn -> Ballymahon (466)
    { kind: "shuttle", id: "centerparcs", from: "Inny Kayak Club", to: "West Yard" },
  ],
};

export const commuteStore = {
  get: () => load<Commute>("commute2", DEFAULT),
  set: (c: Commute) => save("commute2", c),
};
