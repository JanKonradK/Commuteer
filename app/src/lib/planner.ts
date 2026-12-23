// Multi-modal A -> B journey planner for Athlone & the Midlands.
// Supports A1 & A2 town buses, regional buses (466, 70, 65, 72, 73, 763, Local Link...),
// live Irish Rail trains (Athlone <-> Dublin/Galway/Midlands), and custom shuttles,
// ranked by real-world travel factors (reliability, speed, walking, weather, live traffic).

import { type BusDeparture, type BusPack, busDepartures, groupStops, type StopGroup, withLiveDelays } from "./buses";
import { type BusBands, chanceCatch, type DelayDist, delayDist, quantilesToDist, range80 } from "./busOdds";
import { getFlag } from "./flags";
import { type RailPack, scheduledTrainTrips } from "./railTimetable";
import { api, type BoardTrain, MIDLANDS_STATIONS, type Movements, type StationWithCoords } from "./irishRail";
import type { LiveBusOnMap } from "./liveRadar";
import type { DelayModel, Quantiles } from "./model";
import {
  DEFAULT_WALK_MPS,
  getMaxWalkM,
  getWalkSpeedMps,
  getWalkSpeedPreset,
  MAX_WALK_OPTIONS,
  type MaxWalkOption,
  type Place,
  setMaxWalkM,
  setWalkSpeedPreset,
  WALK_SPEED_PRESETS,
  type WalkSpeedPreset,
} from "./places";
import { createPlannerClient, type PlanWhen, plannerClient } from "./plannerClient";
import { boardTimeS, predictJourney } from "./predict";
import { fmtClock, minChangeS, type MissedFallback, raptorArriveBy, type RaptorJourney, raptorPlan, type VirtualCall, type VirtualTrip } from "./raptor";
import {
  estimateRealWorldBus,
  haversineM,
  isTownBusRoute,
  type RealWorldSource,
  tripStopSchedule,
  weatherImpact,
} from "./realWorld";
import { packIndex } from "./packIndex";
import { addDays, compactDate, dublinLocal, midnightOf, serviceDateOf, serviceSeconds } from "./serviceClock";
import type { Shuttle } from "./shuttles";
import { shuttleStopCoords, shuttleTrips } from "./shuttles";
import { movementsReach, passengerStops } from "./trainPredict";
import { routeTrafficImpact, type TrafficSeverity, type TrafficZone } from "./traffic";
import type { WeatherHour } from "./weather";

export {
  getMaxWalkM,
  getWalkSpeedMps,
  getWalkSpeedPreset,
  MAX_WALK_OPTIONS,
  setMaxWalkM,
  setWalkSpeedPreset,
  WALK_SPEED_PRESETS,
  type MaxWalkOption,
  type WalkSpeedPreset,
};

export type TravelFactor = "balanced" | "fastest" | "reliable" | "least-walk" | "avoid-traffic" | "rain-smart";

/** Weights for journey scoring in minutes-equivalent (#205). */
export interface TravelWeights {
  time: number;
  walk: number;
  transfers: number;
  risk: number;
  traffic: number;
  rainExposure: number;
}

export const TRAVEL_PRESETS: Record<TravelFactor, { label: string; weights: TravelWeights }> = {
  balanced: {
    label: "Balanced",
    weights: { time: 1.0, walk: 1.15, transfers: 4.5, risk: 0.45, traffic: 1.1, rainExposure: 0.5 },
  },
  fastest: {
    label: "Fastest",
    weights: { time: 1.0, walk: 0.1, transfers: 1.5, risk: 0.12, traffic: 0.15, rainExposure: 0 },
  },
  reliable: {
    label: "Reliable",
    weights: { time: 0.6, walk: 0.5, transfers: 6.0, risk: 1.6, traffic: 1.2, rainExposure: 0.2 },
  },
  "least-walk": {
    label: "Least walk",
    weights: { time: 0.7, walk: 4.5, transfers: 3.0, risk: 0.25, traffic: 0.3, rainExposure: 0.6 },
  },
  "avoid-traffic": {
    label: "Avoid traffic",
    weights: { time: 0.75, walk: 0.6, transfers: 2.0, risk: 0.4, traffic: 4.2, rainExposure: 0.2 },
  },
  "rain-smart": {
    label: "Rain-smart",
    weights: { time: 0.85, walk: 1.6, transfers: 3.5, risk: 0.35, traffic: 0.8, rainExposure: 2.2 },
  },
};

/** Distinct Pareto winner tags (#208). */
export type JourneyTag = "Fastest" | "Fewest changes" | "Most reliable" | "Least walking";

export interface PlanLeg {
  kind: "walk" | "bus" | "train" | "shuttle";
  label: string; // e.g. "A1", "A2", "466", "Walk", "A705"
  headsign?: string;
  tripId?: string;
  serviceDate?: string;
  route?: string;
  fromName: string;
  toName: string;
  fromLat: number;
  fromLon: number;
  toLat: number;
  toLon: number;
  fromSeq?: number;
  toSeq?: number;
  departS: number;
  arriveS: number;
  scheduledDepartS: number;
  scheduledArriveS: number;
  walkM?: number;
  live: boolean;
  source: RealWorldSource;
  delayS: number;
  arriveRange?: [number, number];
  polyline: [number, number][];
  trafficSeverity?: TrafficSeverity;
  trafficDelayMin?: number;
  reason?: string;
  /** Rail model arrival delay [p10, p50, p90] in minutes (#041), when the model ran. */
  delayQuantiles?: Quantiles;
}

export interface PlannedJourney {
  id: string;
  legs: PlanLeg[];
  departS: number;
  arriveS: number;
  durationMin: number;
  totalWalkM: number;
  transfers: number;
  /** Product of `transferChances` (independent connections), null without transfers. */
  catchChance: number | null;
  /** Catch chance of each connection in order (#050). */
  transferChances: number[];
  trafficDelayMin: number;
  maxTrafficSeverity: TrafficSeverity;
  realWorldRatio: number;
  dataBadge: "Live GPS" | "Live feed" | "Historical + Traffic" | "Timetable" | "Walk" | "Planned · no live yet";
  score: number;
  highlights: string[];
  warnings: string[];
  /** Distinct Pareto winner tags (#208). */
  tags?: JourneyTag[];
  /** True when departure > now + 90 min (#204). */
  futurePlan?: boolean;
  /** True when this is the last transit connection today (#224). */
  lastToday?: boolean;
  /** Tomorrow's first departure when no transit remains today (#224). */
  nextDayLabel?: string;
  /** Missed-connection fallback from RAPTOR (#229). */
  fallback?: MissedFallback;
  /** Arrive-by margin from RAPTOR (#203). */
  marginMin?: number;
  marginLabel?: string;
}

const WALK_SPEED_MPS = DEFAULT_WALK_MPS; // ~4.5 km/h realistic street walking
const STREET_FACTOR = 1.3;
const MAX_WALK_STOP_M = 1350;
const FUTURE_PLAN_LEAD_S = 90 * 60; // #204: > 90 min ahead -> "Planned · no live yet"
const TRANSFER_RADIUS_M = 360;
/** How far ahead (or back, for arrive-by) timetabled trains are added to a plan. */
const SCHEDULED_TRAINS_H = 5;
/** A station this close to the origin can be walked to (#053). */
const RAIL_ORIGIN_RADIUS_M = 3500;
/** A station this close to the destination can be walked from. */
const RAIL_DEST_RADIUS_M = 3500;
/** A bus stop this close to a station (or shuttle stop) is a feeder stop. */
const FEEDER_RADIUS_M = 400;

/** Key Midlands & Athlone interchange hub stop names (prioritized for 1-transfer search). */
const HUB_NAMES = [
  "Athlone Stn",
  "Golden Island",
  "Northgate St",
  "Gleeson Street",
  "TUS East Campus",
  "Bellanamullia",
  "Annesfield Woods",
  "Primary Care Ctr",
  "Ballymahon",
  "Moate",
  "Mullingar",
  "Tullamore",
  "Ballinasloe",
  "Clara",
  "Roscommon",
];

function walkSeconds(distM: number, walkSpeedMps = WALK_SPEED_MPS): number {
  return Math.max(60, Math.ceil((distM * STREET_FACTOR) / walkSpeedMps));
}

function groupCoords(pack: BusPack, g: StopGroup): [number, number] {
  const s = pack.stops[g.stops[0]];
  return [s[2], s[3]];
}

function nearestStopGroups(
  pack: BusPack,
  groups: StopGroup[],
  lat: number,
  lon: number,
  maxDistM = MAX_WALK_STOP_M,
  limit = 8,
): { group: StopGroup; distM: number; lat: number; lon: number }[] {
  return groups
    .map((group) => {
      const [gLat, gLon] = groupCoords(pack, group);
      return { group, distM: haversineM(lat, lon, gLat, gLon), lat: gLat, lon: gLon };
    })
    .filter((x) => x.distM <= maxDistM)
    .sort((a, b) => a.distM - b.distM)
    .slice(0, limit);
}

function makeWalkLeg(
  fromName: string,
  fromLat: number,
  fromLon: number,
  toName: string,
  toLat: number,
  toLon: number,
  startS: number,
  walkSpeedMps = WALK_SPEED_MPS,
): PlanLeg {
  const straightM = haversineM(fromLat, fromLon, toLat, toLon);
  const walkM = Math.round(straightM * STREET_FACTOR);
  const durS = walkSeconds(straightM, walkSpeedMps);
  return {
    kind: "walk",
    label: "Walk",
    fromName,
    toName,
    fromLat,
    fromLon,
    toLat,
    toLon,
    departS: startS,
    arriveS: startS + durS,
    scheduledDepartS: startS,
    scheduledArriveS: startS + durS,
    walkM,
    // Walking isn't live data (#049): no "Live GPS" badge, no live bonus.
    live: false,
    source: "walk",
    delayS: 0,
    polyline: [
      [fromLat, fromLon],
      [toLat, toLon],
    ],
  };
}

function busLegFromDeparture(opts: {
  d: BusDeparture;
  pack: BusPack;
  bands?: BusBands | null;
  traffic: TrafficZone[];
  weather?: WeatherHour | null;
  liveRadarMap: Map<string, LiveBusOnMap>;
  nowMs: number;
  nowS: number;
}): PlanLeg {
  const { d, pack, bands, traffic, weather, liveRadarMap, nowMs, nowS } = opts;
  const fullStops = tripStopSchedule(pack, d.tripId);
  const segStops = fullStops.filter((s) => s.seq >= d.fromSeq && s.seq <= d.toSeq);
  const fromStop = segStops[0] ?? fullStops[0];
  const toStop = segStops[segStops.length - 1] ?? fullStops[fullStops.length - 1];
  const radarBus = liveRadarMap.get(d.tripId);
  const vehicle = d.vehicle ?? radarBus?.vehicle ?? null;
  const trafficImpact = routeTrafficImpact(segStops, traffic);

  const depEst = estimateRealWorldBus({
    tripId: d.tripId,
    route: d.route,
    stops: fullStops,
    vehicle,
    tfiDelayS: d.departDelayS,
    leadMin: Math.max(0, (d.departS - nowS) / 60),
    nowMs,
    nowS,
    serviceDate: d.serviceDate,
    bands,
    trafficExtraMin: trafficImpact.extraDelayMin * 0.45,
    weather,
  });

  const arrEst = estimateRealWorldBus({
    tripId: d.tripId,
    route: d.route,
    stops: fullStops,
    vehicle,
    tfiDelayS: d.arriveDelayS ?? d.departDelayS,
    leadMin: Math.max(0, (d.arriveS - nowS) / 60),
    nowMs,
    nowS,
    serviceDate: d.serviceDate,
    bands,
    trafficExtraMin: trafficImpact.extraDelayMin,
    weather,
  });

  const dist = bands
    ? delayDist(bands, {
        route: d.route,
        leadMin: Math.max(0, (d.arriveS - nowS) / 60),
        liveDelayMin: arrEst.source !== "timetable" ? arrEst.delayS / 60 : null,
      })
    : null;
  const arriveRange: [number, number] | undefined = dist
    ? (range80(dist).map((m) => d.arriveS + m * 60) as [number, number])
    : undefined;

  const departS = d.departS + depEst.delayS;
  const arriveS = Math.max(departS + 60, d.arriveS + arrEst.delayS);

  return {
    kind: "bus",
    label: d.route,
    route: d.route,
    headsign: d.headsign,
    tripId: d.tripId,
    serviceDate: d.serviceDate,
    fromName: fromStop?.name ?? "Stop",
    toName: toStop?.name ?? "Stop",
    fromLat: fromStop?.lat ?? 0,
    fromLon: fromStop?.lon ?? 0,
    toLat: toStop?.lat ?? 0,
    toLon: toStop?.lon ?? 0,
    fromSeq: d.fromSeq,
    toSeq: d.toSeq,
    departS,
    arriveS,
    scheduledDepartS: d.departS,
    scheduledArriveS: d.arriveS,
    live: arrEst.source === "gps+live" || arrEst.source === "gps" || arrEst.source === "live-feed",
    source: arrEst.source,
    delayS: arrEst.delayS,
    arriveRange,
    polyline: segStops.map((s) => [s.lat, s.lon]),
    trafficSeverity: trafficImpact.maxSeverity,
    trafficDelayMin: trafficImpact.extraDelayMin,
    reason: arrEst.reason,
  };
}

/**
 * A train leg from a station board row; board clock times use the closest-day rule (#022).
 * With the train's movements the run time is the timetable's; else it's estimated by
 * distance. Model quantiles (#041), when given, set the expected arrival and its range.
 */
export function trainLegFromBoard(
  t: BoardTrain,
  fromSt: StationWithCoords,
  toSt: StationWithCoords,
  nowS: number,
  movements?: Movements | null,
  quantiles?: Quantiles | null,
): PlanLeg {
  const schDepS = boardTimeS(t.schDepart, nowS, nowS + t.dueInMin * 60);
  const expDepS = boardTimeS(t.expDepart, schDepS, schDepS + t.lateMin * 60);
  let runS: number | null = null;
  if (movements) {
    const stops = passengerStops(movements);
    const fromIdx = stops.findIndex((s) => fromSt.codes.includes(s.station));
    const to = stops.find((s, i) => i > fromIdx && toSt.codes.includes(s.station));
    const dep = fromIdx >= 0 ? stops[fromIdx].schDepS : null;
    if (to?.schArrS != null && dep !== null && to.schArrS > dep) runS = to.schArrS - dep;
  }
  if (runS === null) {
    // ~82 km/h average InterCity speed when the timetable isn't known.
    const km = haversineM(fromSt.lat, fromSt.lon, toSt.lat, toSt.lon) / 1000;
    runS = Math.max(8 * 60, Math.round((km / 82) * 3600));
  }
  const live = !!t.status && t.status.toLowerCase() !== "no information";
  const schArrS = schDepS + runS;
  const arriveS = quantiles ? Math.max(expDepS + 60, schArrS + quantiles[1] * 60) : expDepS + runS;
  return {
    kind: "train",
    label: t.code,
    route: `${t.origin} → ${t.destination}`,
    headsign: t.destination,
    fromName: fromSt.name,
    toName: toSt.name,
    fromLat: fromSt.lat,
    fromLon: fromSt.lon,
    toLat: toSt.lat,
    toLon: toSt.lon,
    departS: expDepS,
    arriveS,
    scheduledDepartS: schDepS,
    scheduledArriveS: schArrS,
    live,
    source: live ? "live-feed" : "timetable",
    delayS: quantiles ? Math.round(quantiles[1] * 60) : t.lateMin * 60,
    arriveRange: quantiles ? [schArrS + quantiles[0] * 60, schArrS + quantiles[2] * 60] : undefined,
    delayQuantiles: quantiles ?? undefined,
    polyline: [
      [fromSt.lat, fromSt.lon],
      [toSt.lat, toSt.lon],
    ],
    reason: live ? `Irish Rail live (${t.lateMin > 0 ? `+${t.lateMin}m` : "on time"})` : "Irish Rail schedule",
  };
}

/** Rain exposure multiplier: `1 + 2 * rainProb * min(1, mm/h)` (#205). */
export function rainExposureMultiplier(weather?: WeatherHour | null): number {
  if (!weather) return 1;
  const rainProb = Math.max(0, Math.min(1, (weather.rainChance ?? 0) / 100));
  const mm = Math.max(0, weather.rainMm ?? 0);
  return 1 + 2 * rainProb * Math.min(1, mm);
}

/** True when a transfer happens at a sheltered rail/bus station rather than an open roadside stop. */
function isShelteredTransfer(first: PlanLeg, second: PlanLeg): boolean {
  if (first.kind === "train" || second.kind === "train") return true;
  return /\b(stn|station)\b/i.test(first.toName) || /\b(stn|station)\b/i.test(second.fromName);
}

/** Minutes of outdoor walk + outdoor wait exposure (station waits count at 15%, preferring shelter, #205). */
export function outdoorExposureMin(legs: PlanLeg[], walkSpeedMps = WALK_SPEED_MPS): number {
  let walkMin = 0;
  for (const l of legs) {
    if (l.kind === "walk") walkMin += (l.walkM ?? 0) / (walkSpeedMps * 60);
  }
  const transitIdx = legs.flatMap((l, i) => (l.kind === "walk" ? [] : [i]));
  let waitMin = 0;
  for (let k = 0; k + 1 < transitIdx.length; k++) {
    const first = legs[transitIdx[k]];
    const second = legs[transitIdx[k + 1]];
    const walkBetweenS = legs
      .slice(transitIdx[k] + 1, transitIdx[k + 1])
      .reduce((s, l) => s + (l.arriveS - l.departS), 0);
    const wait = Math.max(0, (second.departS - first.arriveS - walkBetweenS) / 60);
    waitMin += isShelteredTransfer(first, second) ? wait * 0.15 : wait;
  }
  return walkMin + waitMin;
}

/**
 * Compute travel-factor score (lower is better) using weighted features in minutes-equivalent
 * (#205): arrival time, walking, transfers, reliability/catch risk, live traffic, and rain exposure.
 */
export function scoreJourney(
  j: Omit<PlannedJourney, "score" | "highlights" | "warnings" | "transferChances">,
  factor: TravelFactor,
  weather?: WeatherHour | null,
  walkSpeedMps = WALK_SPEED_MPS,
): number {
  const w = TRAVEL_PRESETS[factor]?.weights ?? TRAVEL_PRESETS.balanced.weights;
  const wx = weatherImpact(weather);
  const rainMult = rainExposureMultiplier(weather);
  const rainWalkPenalty = wx.extraDelayMin > 0 ? Math.max(1.5, rainMult) : rainMult;
  const arrivalMin = j.arriveS / 60;
  const walkMin = j.totalWalkM / (walkSpeedMps * 60);
  const missRisk = j.catchChance !== null ? (1 - j.catchChance) * 100 : 0; // 0..98
  const trafficPen =
    j.trafficDelayMin *
    (j.maxTrafficSeverity === "severe" ? 2.2 : j.maxTrafficSeverity === "heavy" ? 1.5 : 0.8);
  const exposedMin = outdoorExposureMin(j.legs, walkSpeedMps);
  const rainPen = exposedMin * (rainMult - 1);
  const liveBonus = j.realWorldRatio * (factor === "reliable" ? 4.5 : factor === "balanced" ? 2.5 : 1.25);

  return (
    w.time * arrivalMin +
    w.walk * walkMin * (factor === "rain-smart" ? 1 : rainWalkPenalty) +
    w.transfers * j.transfers +
    w.risk * missRisk +
    w.traffic * trafficPen +
    w.rainExposure * rainPen -
    liveBonus
  );
}

/** Arrival delay distribution of a leg (minutes vs timetable), when one is known. */
function arriveDist(leg: PlanLeg, bands: BusBands | null | undefined, nowS: number): DelayDist | null {
  if (leg.kind === "bus" && leg.route && bands) {
    // Real lead time to the scheduled arrival (#051), not a fixed 15 min.
    const leadMin = Math.max(0, (leg.scheduledArriveS - nowS) / 60);
    return delayDist(bands, { route: leg.route, leadMin, liveDelayMin: leg.live ? leg.delayS / 60 : null });
  }
  if (leg.kind === "train") {
    if (leg.delayQuantiles) return quantilesToDist(leg.delayQuantiles);
    if (leg.live) {
      const d = leg.delayS / 60;
      return quantilesToDist([d - 1, d, d + 3]);
    }
  }
  return null;
}

/** Departure delay distribution of a leg, when one is known. */
function departDist(leg: PlanLeg, bands: BusBands | null | undefined, nowS: number): DelayDist | null {
  if (leg.kind === "bus" && leg.route && bands) {
    const leadMin = Math.max(0, (leg.scheduledDepartS - nowS) / 60);
    return delayDist(bands, { route: leg.route, leadMin, liveDelayMin: leg.live ? leg.delayS / 60 : null });
  }
  if (leg.kind === "train") {
    if (leg.delayQuantiles) return quantilesToDist(leg.delayQuantiles);
    if (leg.live) {
      const d = (leg.departS - leg.scheduledDepartS) / 60;
      return quantilesToDist([d - 0.5, d, d + 2]);
    }
  }
  return null;
}

/**
 * Catch chance of every connection (#050): for transit legs i -> i+1, the walk between them
 * and each side's delay distribution (bands for buses, model/live for rail). Connections are
 * treated as independent, so the journey's chance is their product.
 */
export function transferChances(legs: PlanLeg[], bands: BusBands | null | undefined, nowS: number): number[] {
  const transitIdx = legs.flatMap((l, i) => (l.kind === "walk" ? [] : [i]));
  const out: number[] = [];
  for (let k = 0; k + 1 < transitIdx.length; k++) {
    const first = legs[transitIdx[k]];
    const second = legs[transitIdx[k + 1]];
    const walkBetween = legs
      .slice(transitIdx[k] + 1, transitIdx[k + 1])
      .reduce((s, l) => s + (l.arriveS - l.departS), 0);
    const a = arriveDist(first, bands, nowS);
    const b = departDist(second, bands, nowS);
    if (a || b) {
      out.push(chanceCatch(a, first.scheduledArriveS, Math.max(60, walkBetween), b, second.scheduledDepartS));
    } else {
      const spareMin = (second.departS - first.arriveS - walkBetween) / 60;
      out.push(Math.max(0.15, Math.min(0.98, 0.5 + spareMin * 0.06)));
    }
  }
  return out;
}

export function finalizeJourney(
  legs: PlanLeg[],
  factor: TravelFactor,
  bands: BusBands | null | undefined,
  weather: WeatherHour | null | undefined,
  nowS: number,
  walkSpeedMps = WALK_SPEED_MPS,
): PlannedJourney {
  const transitLegs = legs.filter((l) => l.kind !== "walk");
  const departS = legs[0].departS;
  const arriveS = legs[legs.length - 1].arriveS;
  const durationMin = Math.max(1, Math.round((arriveS - departS) / 60));
  const totalWalkM = legs.reduce((s, l) => s + (l.walkM ?? 0), 0);
  const transfers = Math.max(0, transitLegs.length - 1);
  // #204: departure > now + 90 min -> timetable + period bands + typical traffic; labelled clearly.
  const futurePlan = transitLegs.length > 0 && departS > nowS + FUTURE_PLAN_LEAD_S;

  const chances = transferChances(legs, bands, nowS);
  const catchChance = chances.length ? chances.reduce((p, c) => p * c, 1) : null;

  const trafficDelayMin =
    Math.round(transitLegs.reduce((s, l) => s + (l.trafficDelayMin ?? 0), 0) * 10) / 10;
  const sevRank: Record<TrafficSeverity, number> = { clear: 0, moderate: 1, heavy: 2, severe: 3 };
  const maxTrafficSeverity = transitLegs.reduce<TrafficSeverity>(
    (best, l) => (sevRank[l.trafficSeverity ?? "clear"] > sevRank[best] ? (l.trafficSeverity ?? "clear") : best),
    "clear",
  );

  const realWorldCount = transitLegs.filter((l) => l.source !== "timetable").length;
  // A walk has no live data to reward (#049): no free live bonus.
  const realWorldRatio = transitLegs.length && !futurePlan ? realWorldCount / transitLegs.length : 0;

  let dataBadge: PlannedJourney["dataBadge"] = "Timetable";
  if (transitLegs.length === 0) dataBadge = "Walk";
  else if (futurePlan) dataBadge = "Planned · no live yet";
  else if (transitLegs.some((l) => l.source === "gps+live" || l.source === "gps")) dataBadge = "Live GPS";
  else if (transitLegs.some((l) => l.source === "live-feed")) dataBadge = "Live feed";
  else if (transitLegs.some((l) => l.source === "traffic+history")) dataBadge = "Historical + Traffic";

  const highlights: string[] = [];
  const warnings: string[] = [];
  const routes = transitLegs.map((l) => l.label);
  if (routes.some((r) => r === "A1" || r === "A2")) {
    highlights.push(`Athlone ${routes.filter((r) => r === "A1" || r === "A2").join(" + ")}`);
  }
  if (transitLegs.some((l) => l.kind === "train")) highlights.push("Rail link (traffic-free)");
  if (catchChance !== null) {
    const label = chances.length > 1 ? "connections" : "connection";
    if (catchChance >= 0.85) highlights.push(`${Math.round(catchChance * 100)}% ${label}`);
    else if (catchChance < 0.7) warnings.push(`Tight change (${Math.round(catchChance * 100)}% chance)`);
  }
  if (totalWalkM <= 350 && transitLegs.length > 0) highlights.push(`Short walk (${totalWalkM} m)`);
  if (maxTrafficSeverity === "heavy" || maxTrafficSeverity === "severe") {
    warnings.push(`High traffic on route (+${Math.round(trafficDelayMin)} min)`);
  } else if (trafficDelayMin === 0 && transitLegs.length > 0) {
    highlights.push("Clear roads");
  }

  // Stable across live re-timing (#067): scheduled times and trip ids only.
  const id = legs
    .map((l) => (l.kind === "walk" ? "walk" : `${l.kind}:${l.tripId ?? l.label}:${Math.round(l.scheduledDepartS / 60)}`))
    .join("|");
  const base = {
    id,
    legs,
    departS,
    arriveS,
    durationMin,
    totalWalkM,
    transfers,
    catchChance,
    transferChances: chances,
    trafficDelayMin,
    maxTrafficSeverity,
    realWorldRatio,
    dataBadge,
    ...(futurePlan ? { futurePlan: true } : {}),
  };
  const score = scoreJourney(base, factor, weather, walkSpeedMps);
  return { ...base, score, highlights: highlights.slice(0, 3), warnings: warnings.slice(0, 2) };
}

/**
 * Tag distinct Pareto winners across the result list (#208):
 * "Fastest", "Fewest changes", "Most reliable", "Least walking".
 */
export function tagParetoWinners(journeys: PlannedJourney[]): PlannedJourney[] {
  if (!journeys.length) return journeys;
  const tagged = journeys.map((j) => ({ ...j, tags: [] as JourneyTag[] }));
  if (tagged.length === 1) {
    tagged[0].tags.push("Fastest");
    return tagged;
  }

  const fastest = [...tagged].sort((a, b) => a.arriveS - b.arriveS || a.durationMin - b.durationMin)[0];
  fastest.tags.push("Fastest");

  const minTransfers = Math.min(...tagged.map((j) => j.transfers));
  const maxTransfers = Math.max(...tagged.map((j) => j.transfers));
  if (maxTransfers > minTransfers) {
    const fewest = [...tagged]
      .filter((j) => j.transfers === minTransfers)
      .sort((a, b) => a.arriveS - b.arriveS)[0];
    if (fewest) fewest.tags.push("Fewest changes");
  }

  const relScore = (j: PlannedJourney) =>
    (j.catchChance ?? 1) * 100 - j.trafficDelayMin * 2 - j.transfers * 5 + j.realWorldRatio * 4;
  const relScores = tagged.map(relScore);
  if (Math.max(...relScores) - Math.min(...relScores) > 0.5) {
    const reliable = [...tagged].sort((a, b) => relScore(b) - relScore(a) || a.arriveS - b.arriveS)[0];
    if (reliable) reliable.tags.push("Most reliable");
  }

  const minWalk = Math.min(...tagged.map((j) => j.totalWalkM));
  const maxWalk = Math.max(...tagged.map((j) => j.totalWalkM));
  if (maxWalk - minWalk >= 50) {
    const leastWalk = [...tagged]
      .filter((j) => j.totalWalkM === minWalk)
      .sort((a, b) => a.arriveS - b.arriveS)[0];
    if (leastWalk) leastWalk.tags.push("Least walking");
  }

  return tagged;
}

export interface NextDayBusInfo {
  departS: number;
  route: string;
  label: string;
  walkMin: number;
}

/**
 * Last-bus awareness (#224): find the first bus tomorrow between `from` and `to` (direct or via
 * RAPTOR), plus direct walk duration in minutes.
 */
export function findFirstBusTomorrow(
  pack: BusPack,
  from: Pick<Place, "lat" | "lon" | "name">,
  to: Pick<Place, "lat" | "lon" | "name">,
  now: Date,
  walkSpeedMps = WALK_SPEED_MPS,
  maxWalkM: number = getMaxWalkM(),
): NextDayBusInfo | null {
  const straightM = haversineM(from.lat, from.lon, to.lat, to.lon);
  const walkMin = Math.max(1, Math.round(walkSeconds(straightM, walkSpeedMps) / 60));
  const tomorrowStart = new Date(midnightOf(addDays(serviceDateOf(now), 1)) + 60_000); // 00:01
  const tomorrowRes = raptorPlan(pack, {
    from,
    to,
    at: tomorrowStart,
    walkSpeedMps,
    maxWalkM,
    alternatives: 0,
  });
  const firstTransit = tomorrowRes
    .filter((j) => j.legs.some((l) => l.kind !== "walk"))
    .sort((a, b) => a.departS - b.departS)[0];
  if (!firstTransit) return null;
  const firstLeg = firstTransit.legs.find((l) => l.kind !== "walk")!;
  const hhmm = fmtClock(firstLeg.scheduledDepartS);
  return {
    departS: firstLeg.scheduledDepartS,
    route: firstLeg.label,
    label: `First bus tomorrow ${hhmm}`,
    walkMin,
  };
}

/** Annotate journeys with #224 last-bus awareness ("Last connection today" or "First bus tomorrow HH:MM"). */
export function applyLastBusAwareness(
  journeys: PlannedJourney[],
  pack: BusPack,
  from: Place,
  to: Place,
  now: Date,
  walkSpeedMps: number,
  maxWalkM: number,
): PlannedJourney[] {
  const todayStr = serviceDateOf(now);
  const nowS = serviceSeconds(now, todayStr);
  const transit = journeys.filter((j) => j.legs.some((l) => l.kind !== "walk"));

  if (transit.length === 0) {
    const tomorrow = findFirstBusTomorrow(pack, from, to, now, walkSpeedMps, maxWalkM);
    if (!tomorrow) return journeys;
    if (journeys.length > 0) {
      return journeys.map((j) => ({
        ...j,
        nextDayLabel: tomorrow.label,
        highlights: [...j.highlights.filter((h) => h !== tomorrow.label), tomorrow.label].slice(0, 3),
      }));
    }
    return journeys;
  }

  // Check if any transit journey departs later today after the latest returned transit journey.
  const latestTransit = transit.reduce((a, b) => (b.departS > a.departS ? b : a));
  const afterMs = now.getTime() + Math.max(60, latestTransit.departS - nowS + 60) * 1000;
  const laterToday = raptorPlan(pack, {
    from,
    to,
    at: afterMs,
    walkSpeedMps,
    maxWalkM,
    alternatives: 0,
  }).filter((j) => j.legs.some((l) => l.kind !== "walk") && j.departS < 24 * 3600);

  if (laterToday.length === 0) {
    return journeys.map((j) =>
      j.id === latestTransit.id
        ? {
            ...j,
            lastToday: true,
            warnings: [...j.warnings, "Last connection today"].slice(0, 2),
          }
        : j,
    );
  }
  return journeys;
}

/**
 * Which vehicles a journey uses (#057): trip ids (train code + scheduled minute for rail),
 * never a rounded departure time, so two A1s 4 min apart stay separate options.
 */
export function journeySignature(j: Pick<PlannedJourney, "legs">): string {
  return (
    j.legs
      .filter((l) => l.kind !== "walk")
      .map((l) => `${l.kind}:${l.tripId ?? `${l.label}@${Math.round(l.scheduledDepartS / 60)}`}`)
      .join(">") || "walk"
  );
}

/** Stations sorted by distance from a point. */
function stationsByDistance(stations: StationWithCoords[], lat: number, lon: number) {
  return stations
    .map((st) => ({ st, distM: haversineM(lat, lon, st.lat, st.lon) }))
    .sort((a, b) => a.distM - b.distM);
}

/** Convert user shuttles into RAPTOR VirtualTrips (#201): stop coords from #055, else name-matched to stop groups. */
export function buildShuttleVirtualTrips(shuttles: Shuttle[], pack: BusPack, now: Date): VirtualTrip[] {
  if (!shuttles.length) return [];
  const day = (dublinLocal(now).getDay() + 6) % 7; // 0 = Monday ... 6 = Sunday
  const groups = packIndex(pack).groups;
  const groupByName = new Map(groups.map((g) => [g.name.toLowerCase(), g]));
  const out: VirtualTrip[] = [];

  const toSeconds = (hhmm: string) => {
    const [h, m] = hhmm.split(":").map(Number);
    return (h * 60 + m) * 60;
  };

  for (const sh of shuttles) {
    if (!sh.days.includes(day)) continue;
    const coords = shuttleStopCoords(sh);
    const locate = (stopName: string): { lat: number; lon: number; stopGroupKey?: string } | null => {
      const c = coords.get(stopName);
      if (c) return { lat: c.lat, lon: c.lon };
      const g = groupByName.get(stopName.toLowerCase());
      if (g) {
        const s = pack.stops[g.stops[0]];
        return { lat: s[2], lon: s[3], stopGroupKey: g.key };
      }
      return null;
    };

    const runs: VirtualCall[][] = [];
    let current: VirtualCall[] = [];
    let prevTimeS = -Infinity;
    for (const row of sh.rows) {
      const loc = locate(row.stop);
      if (!loc) continue;
      const t = toSeconds(row.time);
      if (current.length > 0 && (t - prevTimeS > 45 * 60 || t < prevTimeS || current[current.length - 1].name === row.stop)) {
        if (current.length >= 2) runs.push(current);
        current = [];
      }
      if (current.length === 0 && row.dropOffOnly) continue;
      const arrS = current.length === 0 ? t : Math.max(prevTimeS + 60, t - sh.waitMin * 60);
      current.push({
        name: row.stop,
        lat: loc.lat,
        lon: loc.lon,
        ...(loc.stopGroupKey ? { stopGroupKey: loc.stopGroupKey } : {}),
        arriveS: arrS,
        departS: t,
      });
      prevTimeS = t;
    }
    if (current.length >= 2) runs.push(current);

    runs.forEach((calls, idx) => {
      out.push({
        id: `shuttle:${sh.id}:${idx}`,
        kind: "shuttle",
        label: sh.name,
        headsign: calls[calls.length - 1].name,
        calls,
      });
    });
  }
  return out;
}

/**
 * Inject Irish Rail trains from boards (next 3 h, #198) as RAPTOR VirtualTrips,
 * resolving destinations lazily by fetching movements for only the top-3 candidate trains
 * and computing real arrival times + model quantiles (#199).
 */
async function buildRailVirtualTrips(opts: {
  from: Place;
  to: Place;
  pack: BusPack;
  stations: StationWithCoords[];
  nowS: number;
  model: DelayModel | null;
}): Promise<{ trips: VirtualTrip[]; meta: Map<string, PlanLeg> }> {
  const { from, to, pack, stations, nowS, model } = opts;
  const trips: VirtualTrip[] = [];
  const meta = new Map<string, PlanLeg>();

  const destStation = stationsByDistance(stations, to.lat, to.lon)[0];
  if (!destStation || destStation.distM > RAIL_DEST_RADIUS_M) return { trips, meta };

  const byOriginDist = stationsByDistance(stations, from.lat, from.lon).filter((s) => s.st.code !== destStation.st.code);
  const groups = packIndex(pack).groups;
  const boardStations: StationWithCoords[] = [];
  for (const cand of byOriginDist) {
    if (boardStations.length >= 3) break;
    if (cand.distM <= RAIL_ORIGIN_RADIUS_M) {
      boardStations.push(cand.st);
      continue;
    }
    // Include stations reachable by a feeder bus stop within FEEDER_RADIUS_M (within 15 km of origin).
    if (cand.distM <= 15_000 && nearestStopGroups(pack, groups, cand.st.lat, cand.st.lon, FEEDER_RADIUS_M, 1).length > 0) {
      boardStations.push(cand.st);
    }
  }

  for (const boardSt of boardStations) {
    const board = await api.board(boardSt.code, 180).catch(() => [] as BoardTrain[]);
    const upcoming = board
      .filter((t) => t.locationType !== "D" && t.dueInMin >= 0)
      .sort((a, b) => a.dueInMin - b.dueInMin)
      .slice(0, 3); // #198: lazy movements only for top-3 candidate trains
    const withMovements = await Promise.all(
      upcoming.map(async (t) => ({ t, m: await api.movements(t.code, t.trainDate).catch(() => null) })),
    );
    for (const { t: tr, m } of withMovements) {
      if (!movementsReach(m, boardSt.codes, destStation.st.codes)) continue;
      let quantiles: Quantiles | null = null;
      if (model && m) {
        const outcome = predictJourney(model, tr, m, boardSt.codes, destStation.st.codes);
        if (outcome.ok) quantiles = outcome.prediction.arrivalDelay;
      }
      const leg = trainLegFromBoard(tr, boardSt, destStation.st, nowS, m, quantiles);
      const id = `rail:${tr.code}:${Math.round(leg.scheduledDepartS)}`;
      leg.tripId = id;
      meta.set(id, leg);
      trips.push({
        id,
        kind: "train",
        label: tr.code,
        route: leg.route,
        headsign: tr.destination,
        calls: [
          {
            name: boardSt.name,
            lat: boardSt.lat,
            lon: boardSt.lon,
            arriveS: leg.departS,
            departS: leg.departS,
          },
          {
            name: destStation.st.name,
            lat: destStation.st.lat,
            lon: destStation.st.lon,
            arriveS: leg.arriveS,
            departS: leg.arriveS,
          },
        ],
      });
    }
  }
  return { trips, meta };
}

/** Re-time a RAPTOR bus leg using live delays + `projectedDelayAtS` (#197). */
function retimeRaptorBusLeg(opts: {
  leg: PlanLeg;
  dep: BusDeparture;
  pack: BusPack;
  bands?: BusBands | null;
  traffic: TrafficZone[];
  weather?: WeatherHour | null;
  liveRadarMap: Map<string, LiveBusOnMap>;
  nowMs: number;
  nowS: number;
}): PlanLeg {
  const { leg, dep, pack, bands, traffic, weather, liveRadarMap, nowMs, nowS } = opts;
  const fullStops = tripStopSchedule(pack, dep.tripId);
  const segStops = fullStops.filter((s) => s.seq >= dep.fromSeq && s.seq <= dep.toSeq);
  const radarBus = liveRadarMap.get(dep.tripId);
  const vehicle = dep.vehicle ?? radarBus?.vehicle ?? null;
  const trafficImpact = routeTrafficImpact(segStops, traffic);

  const est = estimateRealWorldBus({
    tripId: dep.tripId,
    route: dep.route,
    stops: fullStops,
    vehicle,
    tfiDelayS: dep.departDelayS ?? dep.arriveDelayS,
    leadMin: Math.max(0, (leg.scheduledArriveS - nowS) / 60),
    nowMs,
    nowS,
    serviceDate: dep.serviceDate,
    bands,
    trafficExtraMin: trafficImpact.extraDelayMin,
    weather,
  });

  const depDelayS = dep.departDelayS !== null ? dep.departDelayS : est.projectedDelayAtS(dep.fromSeq);
  const arrDelayS = dep.arriveDelayS !== null ? dep.arriveDelayS : est.projectedDelayAtS(dep.toSeq);
  const departS = leg.scheduledDepartS + depDelayS;
  const arriveS = Math.max(departS + 60, leg.scheduledArriveS + arrDelayS);

  const dist = bands
    ? delayDist(bands, {
        route: dep.route,
        leadMin: Math.max(0, (leg.scheduledArriveS - nowS) / 60),
        liveDelayMin: est.source !== "timetable" ? arrDelayS / 60 : null,
      })
    : null;
  const arriveRange: [number, number] | undefined = dist
    ? (range80(dist).map((m) => leg.scheduledArriveS + m * 60) as [number, number])
    : undefined;

  return {
    ...leg,
    departS,
    arriveS,
    live: est.source === "gps+live" || est.source === "gps" || est.source === "live-feed" || dep.departDelayS !== null || dep.arriveDelayS !== null,
    source: dep.departDelayS !== null || dep.arriveDelayS !== null ? (est.source === "timetable" ? "live-feed" : est.source) : est.source,
    delayS: arrDelayS,
    arriveRange,
    trafficSeverity: trafficImpact.maxSeverity,
    trafficDelayMin: trafficImpact.extraDelayMin,
    reason: est.reason,
  };
}

/**
 * Plan multi-modal A -> B journeys across Athlone & the Midlands using real-world live data:
 * - Behind `getFlag("raptor")` (#195/#197): RAPTOR over `packIndex` + rail & shuttle virtual trips + live re-timing pass
 * - Legacy hub path otherwise: Walk only, direct buses, 1-transfer via hubs, rail, and shuttles.
 */
export async function planMultiModalJourney(opts: {
  from: Place;
  to: Place;
  pack: BusPack;
  liveBuses: LiveBusOnMap[];
  traffic: TrafficZone[];
  bands?: BusBands | null;
  weather?: WeatherHour | null;
  shuttles?: Shuttle[];
  stations?: StationWithCoords[];
  factor?: TravelFactor;
  now?: Date;
  maxResults?: number;
  /** Rail delay model (#041/#042): when loaded, rail legs get predicted arrival ranges. */
  model?: DelayModel | null;
  /** The full train timetable: later trains, changes of train, and every train when offline. */
  rail?: RailPack | null;
  /** Filled with the key of every bus leg built (tests: each built once per run, #056). */
  stats?: { busLegsBuilt: string[] };
  /** User walking speed m/s (#206); defaults to saved setting. */
  walkSpeedMps?: number;
  /** Max walk distance metres (#207); defaults to saved setting. */
  maxWalkM?: number;
  /** Time intent (#202/#203): leave now, depart at, or arrive by. */
  when?: PlanWhen;
  /** Explicit override for RAPTOR engine (defaults to `getFlag("raptor")`). */
  useRaptor?: boolean;
}): Promise<PlannedJourney[]> {
  const {
    from,
    to,
    pack,
    liveBuses,
    traffic,
    bands,
    weather,
    shuttles = [],
    stations = MIDLANDS_STATIONS,
    factor = "balanced",
    maxResults = 6,
    model = null,
    rail = null,
    when,
  } = opts;
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  // Times count from midnight of the day the trip is on, which may not be today. What is on the
  // road now says nothing about another day, when the same trips run again.
  const planDay = serviceDateOf(when && when.mode !== "now" ? when.atMs : nowMs);
  const today = planDay === serviceDateOf(nowMs);
  const nowS = serviceSeconds(now, planDay);
  const walkSpeedMps = opts.walkSpeedMps ?? getWalkSpeedMps();
  const maxWalkM = opts.maxWalkM ?? getMaxWalkM();
  const liveRadarMap = new Map(today ? liveBuses.map((b) => [b.tripId, b]) : []);
  const finalize = (legs: PlanLeg[]) => finalizeJourney(legs, factor, bands, weather, nowS, walkSpeedMps);

  // ---- RAPTOR path behind flag `raptor` (#195/#197/#198-#201) ------------------------------
  if (opts.useRaptor ?? getFlag("raptor")) {
    const queryWhen: PlanWhen = when ?? { mode: "now", atMs: nowMs };
    const planAtMs = queryWhen.mode === "now" ? nowMs : queryWhen.atMs;
    const planDate = new Date(planAtMs);
    const shuttleVirtual = buildShuttleVirtualTrips(shuttles, pack, planDate);
    const railVirtual = today ? await buildRailVirtualTrips({ from, to, pack, stations, nowS, model }) : { trips: [], meta: new Map<string, PlanLeg>() };
    const windowMs = SCHEDULED_TRAINS_H * 3_600_000;
    const [trainsFrom, trainsTo] = queryWhen.mode === "arrive" ? [planAtMs - windowMs, planAtMs] : [planAtMs, planAtMs + windowMs];
    const scheduledTrains = rail
      ? scheduledTrainTrips(rail, trainsFrom, trainsTo, new Set(railVirtual.trips.map((t) => t.label)))
      : [];
    const virtualTrips = [...shuttleVirtual, ...railVirtual.trips, ...scheduledTrains];

    // Use a per-pack client backed by raptorPlan / raptorArriveBy (#195).
    const client = opts.pack === undefined
      ? plannerClient
      : createPlannerClient({ getPack: () => pack, engine: { plan: raptorPlan, arriveBy: raptorArriveBy }, now: () => nowMs });

    const runRaptor = async (excludeTripIds: string[]) => {
      const res = await client.plan({
        from,
        to,
        when: queryWhen,
        walkSpeedMps,
        maxWalkM,
        virtualTrips,
        excludeTripIds,
        bands,
      });
      return res.journeys;
    };

    const retimeCandidates = async (candidates: RaptorJourney[]) => {
      const depKey = (tripId: string, fromSeq: number, toSeq: number) => `${tripId}@${fromSeq}-${toSeq}`;
      const busDepMap = new Map<string, BusDeparture>();
      const fallbackDate = compactDate(serviceDateOf(planDate));
      for (const j of candidates) {
        for (const l of j.legs) {
          if (l.kind === "bus" && l.tripId && l.fromSeq !== undefined && l.toSeq !== undefined) {
            const k = depKey(l.tripId, l.fromSeq, l.toSeq);
            if (!busDepMap.has(k)) {
              busDepMap.set(k, {
                tripId: l.tripId,
                route: l.route ?? l.label,
                headsign: l.headsign ?? "",
                serviceDate: l.serviceDate ?? fallbackDate,
                fromSeq: l.fromSeq,
                toSeq: l.toSeq,
                departS: l.scheduledDepartS,
                arriveS: l.scheduledArriveS,
                departDelayS: null,
                arriveDelayS: null,
                canceled: false,
              });
            }
          }
        }
      }

      let liveUpdatedMap = new Map<string, BusDeparture>(busDepMap);
      if (today && busDepMap.size > 0) {
        try {
          const updated = await withLiveDelays([...busDepMap.values()].slice(0, 100), 5000, { pack });
          liveUpdatedMap = new Map(updated.map((u) => [depKey(u.tripId, u.fromSeq, u.toSeq), u]));
        } catch {
          // Offline: keep radar/history estimates.
        }
      }

      const feasible: PlannedJourney[] = [];
      const infeasibleTrips = new Set<string>();

      for (const cand of candidates) {
        let ok = true;
        const retimedLegs: PlanLeg[] = [];
        for (const l of cand.legs) {
          if (l.kind === "bus" && l.tripId && l.fromSeq !== undefined && l.toSeq !== undefined) {
            const k = depKey(l.tripId, l.fromSeq, l.toSeq);
            const resolved = liveUpdatedMap.get(k) ?? busDepMap.get(k)!;
            if (resolved.canceled || resolved.skipped) {
              infeasibleTrips.add(l.tripId);
              ok = false;
              break;
            }
            opts.stats?.busLegsBuilt.push(k);
            retimedLegs.push(
              retimeRaptorBusLeg({ leg: l, dep: resolved, pack, bands, traffic, weather, liveRadarMap, nowMs, nowS }),
            );
          } else if (l.kind === "train" && l.tripId && railVirtual.meta.has(l.tripId)) {
            retimedLegs.push({ ...railVirtual.meta.get(l.tripId)! });
          } else {
            retimedLegs.push({ ...l });
          }
        }
        if (!ok) continue;

        // Re-align walk legs around re-timed transit legs and verify transfer feasibility (#197).
        const transitIdx = retimedLegs.flatMap((l, i) => (l.kind === "walk" ? [] : [i]));
        if (transitIdx.length > 0) {
          const firstIdx = transitIdx[0];
          const originWalkS = retimedLegs.slice(0, firstIdx).reduce((s, l) => s + (l.arriveS - l.departS), 0);
          if (queryWhen.mode === "now" && retimedLegs[firstIdx].departS < nowS + originWalkS - 90) {
            const tid = retimedLegs[firstIdx].tripId;
            if (tid) infeasibleTrips.add(tid);
            continue;
          }
          // Align leading walk leg(s).
          let cursor = retimedLegs[firstIdx].departS;
          for (let i = firstIdx - 1; i >= 0; i--) {
            const dur = retimedLegs[i].arriveS - retimedLegs[i].departS;
            retimedLegs[i] = { ...retimedLegs[i], departS: Math.max(nowS, cursor - dur), arriveS: cursor };
            cursor = retimedLegs[i].departS;
          }
          // Verify each transfer.
          for (let k = 0; k + 1 < transitIdx.length; k++) {
            const aIdx = transitIdx[k];
            const bIdx = transitIdx[k + 1];
            const a = retimedLegs[aIdx];
            const b = retimedLegs[bIdx];
            let walkCursor = a.arriveS;
            for (let i = aIdx + 1; i < bIdx; i++) {
              const dur = retimedLegs[i].arriveS - retimedLegs[i].departS;
              retimedLegs[i] = { ...retimedLegs[i], departS: walkCursor, arriveS: walkCursor + dur };
              walkCursor += dur;
            }
            const reqChange = minChangeS(a.kind as "bus" | "train" | "shuttle", b.kind as "bus" | "train" | "shuttle");
            if (walkCursor + reqChange > b.departS) {
              if (a.tripId) infeasibleTrips.add(a.tripId);
              ok = false;
              break;
            }
          }
          if (!ok) continue;
          // Align trailing egress walk leg(s).
          const lastIdx = transitIdx[transitIdx.length - 1];
          let egrCursor = retimedLegs[lastIdx].arriveS;
          for (let i = lastIdx + 1; i < retimedLegs.length; i++) {
            const dur = retimedLegs[i].arriveS - retimedLegs[i].departS;
            retimedLegs[i] = { ...retimedLegs[i], departS: egrCursor, arriveS: egrCursor + dur };
            egrCursor += dur;
          }
        }

        const fj = finalize(retimedLegs);
        if (cand.fallback) fj.fallback = cand.fallback;
        if (cand.marginMin !== undefined) fj.marginMin = cand.marginMin;
        if (cand.marginLabel) fj.marginLabel = cand.marginLabel;
        feasible.push(fj);
      }
      return { feasible, infeasibleTrips };
    };

    const firstPass = await runRaptor([]);
    const pass1 = await retimeCandidates(firstPass);
    let combined = [...pass1.feasible];

    // #197: if any candidate became infeasible due to live delays/cancellations, re-run excluding those trips.
    if (pass1.infeasibleTrips.size > 0) {
      const secondPass = await runRaptor([...pass1.infeasibleTrips]);
      const pass2 = await retimeCandidates(secondPass);
      combined = [...combined, ...pass2.feasible];
    }

    const bestByPattern = new Map<string, PlannedJourney>();
    for (const j of combined.sort((a, b) => a.score - b.score)) {
      const sig = journeySignature(j);
      if (!bestByPattern.has(sig)) bestByPattern.set(sig, j);
    }
    const top = [...bestByPattern.values()].sort((a, b) => a.score - b.score).slice(0, maxResults);
    const tagged = tagParetoWinners(top);
    return !today ? tagged : applyLastBusAwareness(tagged, pack, from, to, now, walkSpeedMps, maxWalkM);
  }

  // ---- Legacy hub path (when flag `raptor` is off) -----------------------------------------
  const groups = groupStops(pack);
  const originStops = nearestStopGroups(pack, groups, from.lat, from.lon, Math.max(maxWalkM, MAX_WALK_STOP_M), 7)
    .filter((s) => s.distM <= maxWalkM);
  const destStops = nearestStopGroups(pack, groups, to.lat, to.lon, Math.max(maxWalkM, MAX_WALK_STOP_M), 7)
    .filter((s) => s.distM <= maxWalkM);
  const hubs = groups.filter((g) => HUB_NAMES.some((h) => g.name.toLowerCase().includes(h.toLowerCase())));

  // Collect candidate bus departures (direct + 2-leg via hubs) so we can batch-refresh live delays once!
  const directCandidates: { o: (typeof originStops)[number]; d: (typeof destStops)[number]; dep: BusDeparture }[] = [];
  for (const o of originStops.slice(0, 5)) {
    for (const d of destStops.slice(0, 5)) {
      if (o.group.key === d.group.key) continue;
      const deps = busDepartures(pack, o.group, d.group, now, 180, 15).slice(0, 3);
      for (const dep of deps) directCandidates.push({ o, d, dep });
    }
  }

  // Hub transfer candidates (e.g. A1/A2 -> Athlone Stn -> 466/70/72/73/763, or A1 -> A2).
  const leg1Candidates: { o: (typeof originStops)[number]; hub: StopGroup; dep: BusDeparture }[] = [];
  const leg2Candidates: { hub: StopGroup; d: (typeof destStops)[number]; dep: BusDeparture }[] = [];

  // Select top 6 closest hubs to origin/destination plus Athlone Stn & Golden Island always.
  const rankedHubs = [...hubs]
    .sort((a, b) => {
      const aAth = /athlone stn|golden island|northgate/i.test(a.name) ? -2000 : 0;
      const bAth = /athlone stn|golden island|northgate/i.test(b.name) ? -2000 : 0;
      const [aLat, aLon] = groupCoords(pack, a);
      const [bLat, bLon] = groupCoords(pack, b);
      const aD = Math.min(haversineM(from.lat, from.lon, aLat, aLon), haversineM(to.lat, to.lon, aLat, aLon));
      const bD = Math.min(haversineM(from.lat, from.lon, bLat, bLon), haversineM(to.lat, to.lon, bLat, bLon));
      return aAth + aD - (bAth + bD);
    })
    .slice(0, 7);

  for (const hub of rankedHubs) {
    for (const o of originStops.slice(0, 4)) {
      if (o.group.key === hub.key) continue;
      for (const dep of busDepartures(pack, o.group, hub, now, 150, 10).slice(0, 2)) {
        leg1Candidates.push({ o, hub, dep });
      }
    }
    for (const d of destStops.slice(0, 4)) {
      if (d.group.key === hub.key) continue;
      for (const dep of busDepartures(pack, hub, d.group, now, 210, 5).slice(0, 3)) {
        leg2Candidates.push({ hub, d, dep });
      }
    }
  }

  // Rail (#052, #053): the station nearest the destination, boarded at the station nearest the
  // origin (walk) or at any station a feeder bus reaches.
  const destStation = stationsByDistance(stations, to.lat, to.lon)[0];
  const railDest = destStation && destStation.distM <= RAIL_DEST_RADIUS_M ? destStation : null;
  const originStation = stationsByDistance(stations, from.lat, from.lon)[0];
  const railFeeders: { o: (typeof originStops)[number]; group: StopGroup; st: StationWithCoords; dep: BusDeparture }[] = [];
  if (railDest) {
    for (const st of stations) {
      if (st.code === railDest.st.code) continue;
      const near = nearestStopGroups(pack, groups, st.lat, st.lon, FEEDER_RADIUS_M, 2);
      for (const n of near) {
        for (const o of originStops.slice(0, 4)) {
          if (o.group.key === n.group.key) continue;
          for (const dep of busDepartures(pack, o.group, n.group, now, 150, 10).slice(0, 2)) {
            railFeeders.push({ o, group: n.group, st, dep });
          }
        }
      }
    }
  }

  // Shuttles (#055): matched by proximity of their located stops, not by name.
  interface ShuttlePlan {
    sh: Shuttle;
    boardStop: string;
    board: { lat: number; lon: number };
    alightStop: string;
    alight: { lat: number; lon: number };
    feeders: { o: (typeof originStops)[number]; group: StopGroup; dep: BusDeparture }[];
  }
  const shuttlePlans: ShuttlePlan[] = [];
  for (const sh of shuttles) {
    const coords = shuttleStopCoords(sh);
    const alights = [...coords].filter(([, c]) => haversineM(c.lat, c.lon, to.lat, to.lon) <= FEEDER_RADIUS_M);
    for (const [alightStop, alight] of alights) {
      for (const [boardStop, board] of coords) {
        if (boardStop === alightStop) continue;
        const feeders: ShuttlePlan["feeders"] = [];
        for (const n of nearestStopGroups(pack, groups, board.lat, board.lon, FEEDER_RADIUS_M, 2)) {
          for (const o of originStops.slice(0, 4)) {
            if (o.group.key === n.group.key) continue;
            for (const dep of busDepartures(pack, o.group, n.group, now, 180, 5).slice(0, 2)) {
              feeders.push({ o, group: n.group, dep });
            }
          }
        }
        if (feeders.length) shuttlePlans.push({ sh, boardStop, board, alightStop, alight, feeders });
      }
    }
  }

  // Batch fetch live delays for all unique candidate trips (gracefully degrades to radar/history if offline).
  const allBusDeps = [
    ...directCandidates.map((x) => x.dep),
    ...leg1Candidates.map((x) => x.dep),
    ...leg2Candidates.map((x) => x.dep),
    ...railFeeders.map((x) => x.dep),
    ...shuttlePlans.flatMap((p) => p.feeders.map((f) => f.dep)),
  ];
  const depKey = (dep: BusDeparture) => `${dep.tripId}@${dep.fromSeq}-${dep.toSeq}`;
  const uniqueByKey = new Map<string, BusDeparture>();
  for (const dep of allBusDeps) {
    const k = depKey(dep);
    if (!uniqueByKey.has(k)) uniqueByKey.set(k, dep);
  }
  let liveUpdatedMap = new Map<string, BusDeparture>(uniqueByKey);
  if (uniqueByKey.size > 0) {
    try {
      const updated = await withLiveDelays([...uniqueByKey.values()].slice(0, 100), 5000, { pack });
      liveUpdatedMap = new Map(updated.map((u) => [depKey(u), u]));
    } catch {
      // Keep radar vehicles + historical/traffic real-world estimates.
    }
  }
  const resolveDep = (dep: BusDeparture) => liveUpdatedMap.get(depKey(dep)) ?? dep;

  // One leg per trip segment per plan run (#056): leg 2 is reused for every leg 1.
  const legMemo = new Map<string, PlanLeg>();
  const busLeg = (dep: BusDeparture): PlanLeg => {
    const k = depKey(dep);
    let leg = legMemo.get(k);
    if (!leg) {
      leg = busLegFromDeparture({ d: dep, pack, bands, traffic, weather, liveRadarMap, nowMs, nowS });
      legMemo.set(k, leg);
      opts.stats?.busLegsBuilt.push(k);
    }
    return leg;
  };

  const journeys: PlannedJourney[] = [];

  // 1. Walk-only journey if within 2.8 km.
  const straightDist = haversineM(from.lat, from.lon, to.lat, to.lon);
  if (straightDist <= 2800 && straightDist >= 20) {
    const walkLeg = makeWalkLeg(from.name, from.lat, from.lon, to.name, to.lat, to.lon, nowS, walkSpeedMps);
    journeys.push(finalize([walkLeg]));
  }

  // 2. Direct bus journeys.
  for (const { o, d, dep } of directCandidates) {
    const resolved = resolveDep(dep);
    if (resolved.canceled || resolved.skipped) continue;
    const leg = busLeg(resolved);
    const walk1S = o.distM > 40 ? walkSeconds(o.distM, walkSpeedMps) : 0;
    if (leg.departS < nowS + walk1S - 90) continue;
    const legs: PlanLeg[] = [];
    if (o.distM > 40) legs.push(makeWalkLeg(from.name, from.lat, from.lon, leg.fromName, leg.fromLat, leg.fromLon, Math.max(nowS, leg.departS - walk1S), walkSpeedMps));
    legs.push(leg);
    if (d.distM > 40) legs.push(makeWalkLeg(leg.toName, leg.toLat, leg.toLon, to.name, to.lat, to.lon, leg.arriveS, walkSpeedMps));
    journeys.push(finalize(legs));
  }

  // 3. 1-transfer Bus <-> Bus journeys (including A1 <-> A2 and A1/A2 <-> regional buses).
  for (const l1 of leg1Candidates) {
    const dep1 = resolveDep(l1.dep);
    if (dep1.canceled || dep1.skipped) continue;
    const leg1 = busLeg(dep1);
    const walk1S = l1.o.distM > 40 ? walkSeconds(l1.o.distM, walkSpeedMps) : 0;
    if (leg1.departS < nowS + walk1S - 60) continue;

    for (const l2 of leg2Candidates) {
      if (l1.dep.route === l2.dep.route && !isTownBusRoute(l1.dep.route)) continue;
      if (l1.dep.tripId === l2.dep.tripId) continue;
      const [h1Lat, h1Lon] = groupCoords(pack, l1.hub);
      const [h2Lat, h2Lon] = groupCoords(pack, l2.hub);
      const xferDist = haversineM(h1Lat, h1Lon, h2Lat, h2Lon);
      if (xferDist > TRANSFER_RADIUS_M) continue;

      const dep2 = resolveDep(l2.dep);
      if (dep2.canceled || dep2.skipped) continue;
      const leg2 = busLeg(dep2);
      const xferWalkS = xferDist > 35 ? walkSeconds(xferDist, walkSpeedMps) : 90;
      const waitMin = (leg2.departS - (leg1.arriveS + xferWalkS)) / 60;
      if (waitMin < 1 || waitMin > 55) continue;

      const legs: PlanLeg[] = [];
      if (l1.o.distM > 40) {
        legs.push(makeWalkLeg(from.name, from.lat, from.lon, leg1.fromName, leg1.fromLat, leg1.fromLon, Math.max(nowS, leg1.departS - walk1S), walkSpeedMps));
      }
      legs.push(leg1);
      if (xferDist > 35) {
        legs.push(makeWalkLeg(leg1.toName, leg1.toLat, leg1.toLon, leg2.fromName, leg2.fromLat, leg2.fromLon, leg1.arriveS, walkSpeedMps));
      }
      legs.push(leg2);
      if (l2.d.distM > 40) {
        legs.push(makeWalkLeg(leg2.toName, leg2.toLat, leg2.toLon, to.name, to.lat, to.lon, leg2.arriveS, walkSpeedMps));
      }
      journeys.push(finalize(legs));
    }
  }

  // 4. Irish Rail: walk or feeder bus -> any boarding station -> train that (per its movements)
  // calls at the destination station after the boarding station (#052, #053).
  if (railDest) {
    const boardStations = new Map<string, StationWithCoords>();
    if (originStation && originStation.distM <= RAIL_ORIGIN_RADIUS_M && originStation.st.code !== railDest.st.code) {
      boardStations.set(originStation.st.code, originStation.st);
    }
    for (const f of railFeeders) if (boardStations.size < 4) boardStations.set(f.st.code, f.st);

    for (const boardSt of boardStations.values()) {
      const board = await api.board(boardSt.code, 90).catch(() => [] as BoardTrain[]);
      const upcoming = board
        .filter((t) => t.locationType !== "D" && t.dueInMin >= 0)
        .sort((a, b) => a.dueInMin - b.dueInMin)
        .slice(0, 6);
      const withMovements = await Promise.all(
        upcoming.map(async (t) => ({ t, m: await api.movements(t.code, t.trainDate).catch(() => null) })),
      );
      const matching = withMovements.filter(({ m }) => movementsReach(m, boardSt.codes, railDest.st.codes)).slice(0, 3);

      for (const { t: tr, m } of matching) {
        let quantiles: Quantiles | null = null;
        if (model && m) {
          const outcome = predictJourney(model, tr, m, boardSt.codes, railDest.st.codes);
          if (outcome.ok) quantiles = outcome.prediction.arrivalDelay;
        }
        const trainLeg = trainLegFromBoard(tr, boardSt, railDest.st, nowS, m, quantiles);
        const finalWalk = () =>
          railDest.distM > 40
            ? [makeWalkLeg(railDest.st.name, railDest.st.lat, railDest.st.lon, to.name, to.lat, to.lon, trainLeg.arriveS)]
            : [];

        // Walk to the station.
        const distToBoard = haversineM(from.lat, from.lon, boardSt.lat, boardSt.lon);
        if (distToBoard <= RAIL_ORIGIN_RADIUS_M && trainLeg.departS >= nowS + walkSeconds(distToBoard) - 60) {
          const legs: PlanLeg[] = [];
          if (distToBoard > 40) {
            legs.push(makeWalkLeg(from.name, from.lat, from.lon, boardSt.name, boardSt.lat, boardSt.lon, Math.max(nowS, trainLeg.departS - walkSeconds(distToBoard))));
          }
          legs.push(trainLeg, ...finalWalk());
          journeys.push(finalize(legs));
        }

        // Feeder bus -> station -> train.
        for (const feeder of railFeeders.filter((f) => f.st.code === boardSt.code).slice(0, 4)) {
          const dep1 = resolveDep(feeder.dep);
          if (dep1.canceled || dep1.skipped) continue;
          const leg1 = busLeg(dep1);
          const walk1S = feeder.o.distM > 40 ? walkSeconds(feeder.o.distM) : 0;
          const toStation = makeWalkLeg(leg1.toName, leg1.toLat, leg1.toLon, boardSt.name, boardSt.lat, boardSt.lon, leg1.arriveS);
          const waitMin = (trainLeg.departS - toStation.arriveS) / 60;
          if (leg1.departS < nowS + walk1S - 60 || waitMin < 2 || waitMin > 55) continue;
          const legs: PlanLeg[] = [];
          if (feeder.o.distM > 40) {
            legs.push(makeWalkLeg(from.name, from.lat, from.lon, leg1.fromName, leg1.fromLat, leg1.fromLon, Math.max(nowS, leg1.departS - walk1S)));
          }
          legs.push(leg1, toStation, trainLeg, ...finalWalk());
          journeys.push(finalize(legs));
        }
      }
    }
  }

  // 5. Saved shuttles: feeder bus -> walk to the shuttle stop -> shuttle -> walk (#054, #055).
  for (const plan of shuttlePlans) {
    for (const f of plan.feeders.slice(0, 3)) {
      const dep1 = resolveDep(f.dep);
      if (dep1.canceled || dep1.skipped) continue; // #054: never a cancelled feeder
      const leg1 = busLeg(dep1);
      const walk1S = f.o.distM > 40 ? walkSeconds(f.o.distM) : 0;
      if (leg1.departS < nowS + walk1S - 60) continue;
      const toShuttle = makeWalkLeg(leg1.toName, leg1.toLat, leg1.toLon, plan.boardStop, plan.board.lat, plan.board.lon, leg1.arriveS);
      const nextSh = shuttleTrips(plan.sh, plan.boardStop, plan.alightStop, now, toShuttle.arriveS + 60)[0];
      if (!nextSh || (nextSh.departS - toShuttle.arriveS) / 60 > 55) continue;
      const shLeg: PlanLeg = {
        kind: "shuttle",
        label: plan.sh.name,
        fromName: plan.boardStop,
        toName: plan.alightStop,
        fromLat: plan.board.lat,
        fromLon: plan.board.lon,
        toLat: plan.alight.lat,
        toLon: plan.alight.lon,
        departS: nextSh.departS,
        arriveS: nextSh.arriveS,
        scheduledDepartS: nextSh.departS,
        scheduledArriveS: nextSh.arriveS,
        live: false,
        source: "timetable",
        delayS: 0,
        polyline: [
          [plan.board.lat, plan.board.lon],
          [plan.alight.lat, plan.alight.lon],
        ],
        reason: "Saved shuttle timetable",
      };
      const legs: PlanLeg[] = [];
      if (f.o.distM > 40) {
        legs.push(makeWalkLeg(from.name, from.lat, from.lon, leg1.fromName, leg1.fromLat, leg1.fromLon, Math.max(nowS, leg1.departS - walk1S)));
      }
      legs.push(leg1);
      if (toShuttle.walkM && toShuttle.walkM > 40) legs.push(toShuttle);
      legs.push(shLeg);
      if (haversineM(plan.alight.lat, plan.alight.lon, to.lat, to.lon) > 40) {
        legs.push(makeWalkLeg(plan.alightStop, plan.alight.lat, plan.alight.lon, to.name, to.lat, to.lon, shLeg.arriveS));
      }
      journeys.push(finalize(legs));
    }
  }

  // Deduplicate by the trips used (#057): two A1s 4 min apart are different journeys.
  const bestByPattern = new Map<string, PlannedJourney>();
  for (const j of journeys.sort((a, b) => a.score - b.score)) {
    const sig = journeySignature(j);
    if (!bestByPattern.has(sig)) bestByPattern.set(sig, j);
  }
  const top = [...bestByPattern.values()].sort((a, b) => a.score - b.score).slice(0, maxResults);
  const tagged = tagParetoWinners(top);
  return applyLastBusAwareness(tagged, pack, from, to, now, walkSpeedMps, maxWalkM);
}
