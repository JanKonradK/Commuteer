// "I am on this bus" Active Ride Co-Pilot:
// - Auto-detects which live bus you are likely riding from phone GPS
// - Uses your own phone GPS as live tracking telemetry when TFI bus GPS lags or drops out
// - Calculates live ETAs for every upcoming stop along the route
// - Discovers all live onward connections (other buses like A1/A2/466/70/763, Irish Rail trains, shuttles)
// - Recommends the BEST stop to alight at (both hub links and "get off early & switch" shortcuts)

import { type BusPack, busDepartures, groupStops } from "./buses";
import { type BusBands, chanceCatch, delayDist, range80 } from "./busOdds";
import { type BoardTrain, MIDLANDS_STATIONS, type Movements, type StationWithCoords } from "./irishRail";
import type { LocationFix } from "./journey";
import type { LiveBusOnMap } from "./liveRadar";
import type { Place } from "./places";
import {
  bearingDeg,
  bearingDiff,
  haversineM,
  projectGpsToRoute,
  type ScheduledTripStop,
  weatherImpact,
} from "./realWorld";
import { FIX_FRESH_MS, isFixFresh } from "./resume";
import { departuresByGroup, memoTrip, packIndex } from "./packIndex";
import { boardTimeS } from "./predict";
import { type FusionState, etaTo, predict as predictFusion, type Segment } from "./rideFusion";
import { compactDate, midnightOf, serviceDateOf, serviceSeconds } from "./serviceClock";
import type { Shuttle } from "./shuttles";
import { shuttleStopCoords, shuttleTrips } from "./shuttles";
import { movementsReach } from "./trainPredict";
import { routeTrafficImpact, type TrafficZone } from "./traffic";
import type { WeatherHour } from "./weather";

export interface DetectedBusCandidate {
  bus: LiveBusOnMap;
  distanceM: number;
  confidence: "high" | "medium" | "low";
  reason: string;
}

export interface OnBoardLink {
  id: string;
  kind: "bus" | "train" | "shuttle";
  label: string;
  headsign: string;
  tripId?: string;
  boardStopName: string;
  walkM: number;
  walkMin: number;
  departS: number;
  scheduledDepartS: number;
  spareMin: number;
  catchChance: number;
  live: boolean;
  delayMin: number;
  reachesDestination: boolean;
  estDestArriveS?: number;
}

export interface OnBoardStopAdvice {
  stop: ScheduledTripStop;
  stopsAway: number; // 0 = at/immediate next stop, 1 = 1 stop after, ...
  etaS: number;
  scheduledEtaS: number;
  etaMinFromNow: number;
  etaRange: [number, number];
  links: OnBoardLink[];
  walkToDestM?: number;
  walkToDestMin?: number;
  walkDestArriveS?: number;
  isBestStop: boolean;
  bestReason?: string;
  isHub: boolean;
  trafficZone?: TrafficZone | null;
  /** The live feed says the bus will not stop here (#034). */
  skipped: boolean;
}

export interface OnBoardAnalysis {
  bus: LiveBusOnMap;
  trackingSource: "phone+bus-gps" | "phone-gps" | "bus-gps" | "estimated";
  currentLat: number;
  currentLon: number;
  currentStopName: string;
  nextStop: ScheduledTripStop | null;
  progressPct: number; // 0..100
  liveDelayMin: number;
  speedKmh: number | null;
  upcomingStops: OnBoardStopAdvice[];
  bestStop: OnBoardStopAdvice | null;
  trafficAhead: TrafficZone[];
  /** "Your stop is skipped — get off at X" when the alight stop won't be served (#034). */
  skipAdvice: string | null;
  /** The served stop to use instead of a skipped alight stop. */
  skipAlternative: ScheduledTripStop | null;
}

const LINK_WALK_RADIUS_M = 350;
const WALK_MPS = 1.25;
/** A station this close to an upcoming stop gives train links (#063). */
export const RAIL_LINK_RADIUS_M = 400;
/** A shuttle stop this close to an upcoming stop gives shuttle links (#055). */
const SHUTTLE_LINK_RADIUS_M = 400;
/** A phone fix less accurate than this is not used for tracking (#060). */
export const MAX_FIX_ACCURACY_M = 120;
/** A no-GPS bus is only a candidate this close to the phone (#061). */
export const NO_GPS_DETECT_RADIUS_M = 1500;

/** Stations within `radiusM` of any stop, nearest first (#063): which boards to fetch. */
export function railStationsNear(
  stops: Pick<ScheduledTripStop, "lat" | "lon">[],
  stations: StationWithCoords[] = MIDLANDS_STATIONS,
  radiusM = RAIL_LINK_RADIUS_M,
): StationWithCoords[] {
  return stations.filter((st) => stops.some((s) => haversineM(s.lat, s.lon, st.lat, st.lon) <= radiusM));
}

/** A phone fix good enough to track with (#060): fresh (<= 45 s) and accurate (<= 120 m). */
export function usableFix(fix: LocationFix | null | undefined, nowMs: number): fix is LocationFix {
  return !!fix && fix.accuracy <= MAX_FIX_ACCURACY_M && isFixFresh(fix, FIX_FRESH_MS, nowMs);
}

/**
 * Match phone GPS against active buses to suggest "Are you on A1 -> Athlone?"
 * A bus without GPS only qualifies (#061) when its estimated position is within 1.5 km of
 * the phone, the trip has started, and the phone moved along the route in the trip's
 * direction between `prevFix` and `userFix`; opposite-direction trips are excluded.
 */
export function detectLikelyBuses(
  userFix: LocationFix,
  liveBuses: LiveBusOnMap[],
  maxDistanceM = 450,
  opts: { prevFix?: LocationFix | null; now?: Date } = {},
): DetectedBusCandidate[] {
  const candidates: DetectedBusCandidate[] = [];
  const now = opts.now ?? new Date(userFix.timestamp);
  const prev = opts.prevFix && opts.prevFix.timestamp < userFix.timestamp ? opts.prevFix : null;
  const movedM = prev ? haversineM(prev.latitude, prev.longitude, userFix.latitude, userFix.longitude) : 0;
  const phoneHeading = prev && movedM >= 25 ? bearingDeg(prev.latitude, prev.longitude, userFix.latitude, userFix.longitude) : null;
  for (const bus of liveBuses) {
    if (bus.canceled) continue;
    const dBus = haversineM(userFix.latitude, userFix.longitude, bus.lat, bus.lon);
    // Also check if phone is directly on the bus's route polyline (covers stale/missing bus GPS).
    const proj = projectGpsToRoute(bus.stops, userFix.latitude, userFix.longitude);
    const onRoute = proj !== null && proj.distanceFromRouteM <= 120;

    // Direction across two fixes: along-route progress must not go backwards.
    let direction: "with" | "against" | "unknown" = "unknown";
    if (prev && movedM >= 25 && onRoute) {
      const prevProj = projectGpsToRoute(bus.stops, prev.latitude, prev.longitude);
      if (prevProj && prevProj.distanceFromRouteM <= 150) {
        const delta = proj!.distanceAlongRouteM - prevProj.distanceAlongRouteM;
        direction = delta > 10 ? "with" : delta < -10 ? "against" : "unknown";
      }
    }
    if (direction === "against") continue;
    if (bus.hasGps && phoneHeading !== null && bus.bearing !== null && bearingDiff(phoneHeading, bus.bearing) > 120) continue;

    if (!bus.hasGps) {
      const startS = (bus.stops[0]?.departMin ?? 0) * 60;
      const started = serviceSeconds(now, bus.serviceDate || compactDate(serviceDateOf(now))) >= startS - 60;
      if (!started || dBus > NO_GPS_DETECT_RADIUS_M || !onRoute || direction !== "with") continue;
    }
    const effectiveDist = bus.hasGps ? dBus : Math.min(dBus, 260);
    if (effectiveDist > maxDistanceM) continue;

    const confidence: DetectedBusCandidate["confidence"] =
      bus.hasGps && dBus <= 120
        ? "high"
        : (bus.hasGps && dBus <= 260) || onRoute
          ? "medium"
          : "low";
    const reason =
      bus.hasGps && dBus <= 120
        ? `Live GPS match (${Math.round(dBus)} m away)`
        : bus.hasGps
          ? `${Math.round(dBus)} m from bus GPS`
          : `On ${bus.route} route path`;

    candidates.push({ bus, distanceM: Math.round(effectiveDist), confidence, reason });
  }
  return candidates
    .sort((a, b) => a.distanceM - b.distanceM)
    .slice(0, 5);
}

/**
 * Full real-time co-pilot analysis while riding a bus:
 * - Tracks your live position (fusing your phone GPS with the bus's GPS!)
 * - Computes real-world stop ETAs for every upcoming stop
 * - Scans every upcoming stop for reachable onward bus/train/shuttle connections
 * - Picks the BEST stop to alight (either optimal destination shortcut or best hub transfer)
 */
export function analyzeOnBoard(opts: {
  bus: LiveBusOnMap;
  pack: BusPack;
  liveBuses: LiveBusOnMap[];
  traffic: TrafficZone[];
  userFix?: LocationFix | null;
  destination?: Place | null;
  bands?: BusBands | null;
  trainBoard?: BoardTrain[];
  shuttles?: Shuttle[];
  weather?: WeatherHour | null;
  now?: Date;
  /** Sequence of the stop the rider plans to get off at (alert stop). */
  alightSeq?: number | null;
  /** Stations to search for train links (#063); defaults to the built-in Midlands list. */
  stations?: StationWithCoords[];
  /** Station boards by station code (#063), fetched on demand via the shared cache (#037). */
  railBoards?: Record<string, BoardTrain[]>;
  /** Train movements keyed `code|trainDate` (#062). */
  railMovements?: Map<string, Movements | null>;
}): OnBoardAnalysis {
  const {
    bus,
    pack,
    liveBuses,
    traffic,
    userFix,
    destination,
    bands,
    trainBoard = [],
    shuttles = [],
    weather,
    stations = MIDLANDS_STATIONS,
    railMovements,
  } = opts;
  // Boards per station (#063); the legacy single Athlone board still works.
  const railBoards: Record<string, BoardTrain[]> = { ...(trainBoard.length ? { ATLNE: trainBoard } : {}), ...opts.railBoards };
  /** The station nearest the destination (within 3.5 km), for "reaches destination" (#062). */
  const destStation = destination
    ? stations
        .map((st) => ({ st, d: haversineM(destination.lat, destination.lon, st.lat, st.lon) }))
        .filter((x) => x.d <= 3500)
        .sort((a, b) => a.d - b.d)[0]?.st ?? null
    : null;
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const today = serviceDateOf(now);
  const nowS = serviceSeconds(now, today);
  const wx = weatherImpact(weather);
  // The ridden trip's own service day (#020): yesterday's 24:xx trip after midnight.
  const tripDate = bus.serviceDate || compactDate(today);
  /** Add to a trip-day time (GTFS seconds) to get today's seconds (-86400 for yesterday's trip). */
  const tripOffsetS = Math.round((midnightOf(tripDate) - midnightOf(today)) / 1000);
  const skipped = new Set(bus.skippedSeqs ?? []);
  const est = bus.estimate;
  const currentDelayS = est.currentDelayS ?? est.delayS;
  /** Future penalties (crawl, traffic, weather) to reach `seq`: applied once (#013). */
  const penaltyAt = (seq: number) => (est.projectedDelayAtS ? est.projectedDelayAtS(seq) : est.delayS) - currentDelayS;

  // Check whether the user's phone GPS is cleanly on this bus's route! A stale or vague
  // fix is ignored (#060): after minutes in a pocket it is not where the bus is.
  const phoneOnRoute = usableFix(userFix, nowMs)
    ? projectGpsToRoute(bus.stops, userFix.latitude, userFix.longitude)
    : null;
  const phoneTrustworthy = phoneOnRoute !== null && phoneOnRoute.distanceFromRouteM <= 180;

  let currentLat = bus.lat;
  let currentLon = bus.lon;
  let trackingSource: OnBoardAnalysis["trackingSource"] = bus.hasGps ? "bus-gps" : "estimated";
  // When the position used below was observed (#012): never "now" for an old fix.
  const busFixMs = bus.vehicle?.t ?? nowMs;
  let observedMs = busFixMs;

  if (phoneTrustworthy && userFix) {
    // If bus GPS is missing or older than 25s, your phone inside the bus is fresher!
    if (!bus.hasGps || (bus.gpsAgeS ?? 999) > 25) {
      currentLat = userFix.latitude;
      currentLon = userFix.longitude;
      trackingSource = bus.hasGps ? "phone+bus-gps" : "phone-gps";
      observedMs = userFix.timestamp;
    } else {
      currentLat = (bus.lat + userFix.latitude) / 2;
      currentLon = (bus.lon + userFix.longitude) / 2;
      trackingSource = "phone+bus-gps";
      observedMs = (busFixMs + userFix.timestamp) / 2;
    }
  }
  if (!Number.isFinite(observedMs)) observedMs = nowMs;

  // Search around the feed's stop so a loop isn't projected onto the wrong lap (#024).
  const proj = projectGpsToRoute(bus.stops, currentLat, currentLon, { seq: bus.vehicle?.seq });
  const segIdx = proj ? proj.segmentIndex : 0;
  const progressPct = proj && proj.totalRouteM > 0 ? Math.round((proj.distanceAlongRouteM / proj.totalRouteM) * 100) : 0;

  // Live delay from phone/bus projection if trustworthy, else the bus's current delay.
  // Measured at the observation time, in the ridden trip's service-day seconds (#012/#020).
  let liveDelayS = currentDelayS;
  if (proj && proj.distanceFromRouteM <= 250 && (phoneTrustworthy || bus.hasGps)) {
    const schedAtHereS = proj.interpolatedSchedMin * 60;
    const rawDelay = serviceSeconds(observedMs, tripDate) - schedAtHereS;
    if (Math.abs(rawDelay) <= 60 * 60) {
      liveDelayS = Math.round(bus.hasGps ? rawDelay * 0.7 + currentDelayS * 0.3 : rawDelay);
    }
  }

  const currentStop = bus.stops[segIdx] ?? bus.stops[0];
  // #059: stopped at (status 1) or within 60 m of stop `segIdx` -> that stop is still ahead
  // of the rider (stopsAway 0), not behind.
  const atCurrent =
    !!currentStop &&
    ((bus.vehicle?.status === 1 && (bus.vehicle.seq == null || bus.vehicle.seq === currentStop.seq)) ||
      haversineM(currentLat, currentLon, currentStop.lat, currentStop.lon) <= 60);
  const remainingStops = bus.stops.slice(Math.min(bus.stops.length - 1, atCurrent ? segIdx : segIdx + 1));
  const nextStop = remainingStops[0] ?? null;

  // Traffic zones ahead on the remaining route.
  const aheadTraffic = routeTrafficImpact(remainingStops, traffic);

  // Pre-index live buses by tripId for quick live connection lookup.
  const liveByTrip = new Map(liveBuses.map((b) => [b.tripId, b]));
  const groups = packIndex(pack).groups;
  const destGroups = destination
    ? groups.filter((g) => {
        const s = pack.stops[g.stops[0]];
        return haversineM(destination.lat, destination.lon, s[2], s[3]) <= 750;
      })
    : [];

  const destStopSet = new Set(destGroups.flatMap((dg) => dg.stops));
  // #192: departures per stop group, built once per minute (yesterday's 24:xx trips included,
  // #021). The window reaches past the last stop's scheduled time plus the 42 min link horizon.
  const lastSchedS = remainingStops.length ? remainingStops[remainingStops.length - 1].arriveMin * 60 + tripOffsetS : nowS;
  const spanMin = Math.max(0, (lastSchedS + Math.max(0, currentDelayS) - nowS) / 60) + 50;
  const windowMin = Math.min(360, Math.max(60, Math.ceil(spanMin / 30) * 30));
  const depsByGroup = departuresByGroup(pack, nowMs, windowMin);

  // Pre-index trips departing from nearby stops in the next 55 min for fast link discovery.
  const upcomingStops: OnBoardStopAdvice[] = [];

  for (let idx = 0; idx < remainingStops.length; idx++) {
    const stop = remainingStops[idx];
    const isSkipped = skipped.has(stop.seq);
    const scheduledEtaS = stop.arriveMin * 60 + tripOffsetS;
    const stopTraffic = traffic.find(
      (z) => z.severity !== "clear" && haversineM(stop.lat, stop.lon, z.center[0], z.center[1]) <= z.radiusM + 180,
    );
    // Traffic/weather slow the road ahead exactly once, via the estimate's projected part (#013).
    const etaS = Math.max(nowS + (atCurrent ? idx : idx + 1) * 35, scheduledEtaS + liveDelayS + penaltyAt(stop.seq));
    const etaMinFromNow = Math.max(0, Math.round((etaS - nowS) / 60));

    const dist = bands
      ? delayDist(bands, { route: bus.route, leadMin: etaMinFromNow, liveDelayMin: liveDelayS / 60 })
      : null;
    const etaRange: [number, number] = dist
      ? [scheduledEtaS + range80(dist)[0] * 60, scheduledEtaS + range80(dist)[1] * 60]
      : [etaS - 90, etaS + Math.round(150 * wx.uncertaintyScale)];

    // Find nearby stop groups within walking transfer range (none where the bus won't stop).
    const nearbyGroups = isSkipped
      ? []
      : memoTrip(pack, "nearGroups", stop.stopId, () =>
          groups
            .map((g) => {
              const s = pack.stops[g.stops[0]];
              return { g, walkM: Math.round(haversineM(stop.lat, stop.lon, s[2], s[3]) * 1.25) };
            })
            .filter((x) => x.walkM <= LINK_WALK_RADIUS_M)
            .sort((a, b) => a.walkM - b.walkM)
            .slice(0, 4),
        );

    const links: OnBoardLink[] = [];

    // 1. Onward bus connections from this stop (other routes like A1/A2/466/70/65/72/73/763).
    // All candidates first, then earliest per route+headsign (#058): not whichever came first in the pack.
    const busCandidates: (OnBoardLink & { routeKey: string })[] = [];
    for (const { g, walkM } of nearbyGroups) {
      const walkMin = Math.max(1, Math.ceil(walkM / (WALK_MPS * 60)));
      const readyS = etaS + walkMin * 60;

      // Departures from `g` in the window (#192): no scan of every trip in the pack.
      for (const dep of depsByGroup.get(g.key) ?? []) {
        const { tripId, route: rName, headsign, boardIdx, schedDepS, offset, date } = dep;
        if (tripId === bus.tripId) continue;
        if (rName === bus.route) continue; // skip same route
        const calls = pack.trips[dep.tripIdx][4];
        const radarMatch = liveByTrip.get(tripId);
        const liveMatch = radarMatch && (!radarMatch.serviceDate || radarMatch.serviceDate === date) ? radarMatch : undefined;
        const depDelayS = liveMatch ? liveMatch.estimate.delayS : 0;
        const estDepS = schedDepS + depDelayS;
        const spareMin = (estDepS - readyS) / 60;
        if (spareMin < 1.5 || spareMin > 42) continue;

        // Does this onward bus reach the user's destination?
        let reachesDestination = false;
        let estDestArriveS: number | undefined;
        if (destination && destGroups.length) {
          const alightIdx = calls.findIndex((c, k) => k > boardIdx && destStopSet.has(c[0]));
          if (alightIdx > boardIdx) {
            reachesDestination = true;
            const alightStop = pack.stops[calls[alightIdx][0]];
            const finalWalkS = Math.ceil((haversineM(alightStop[2], alightStop[3], destination.lat, destination.lon) * 1.3) / WALK_MPS);
            estDestArriveS = (calls[alightIdx][2] + offset * 1440) * 60 + depDelayS + finalWalkS;
          }
        }

        const cChance =
          bands
            ? chanceCatch(
                dist,
                scheduledEtaS,
                walkMin * 60,
                delayDist(bands, { route: rName, leadMin: Math.max(0, (schedDepS - nowS) / 60), liveDelayMin: liveMatch ? depDelayS / 60 : null }),
                schedDepS,
              )
            : Math.max(0.25, Math.min(0.97, 0.55 + spareMin * 0.05));

        busCandidates.push({
          routeKey: `${rName}|${headsign}`,
          id: `bus:${tripId}:${date}@${stop.seq}`,
          kind: "bus",
          label: rName,
          headsign,
          tripId,
          boardStopName: g.name,
          walkM,
          walkMin,
          departS: estDepS,
          scheduledDepartS: schedDepS,
          spareMin: Math.round(spareMin),
          catchChance: cChance,
          live: !!liveMatch,
          delayMin: Math.round(depDelayS / 60),
          reachesDestination,
          estDestArriveS,
        });
      }
    }
    busCandidates.sort((a, b) => a.departS - b.departS);
    const seenRouteKey = new Set<string>();
    for (const { routeKey, ...link } of busCandidates) {
      if (seenRouteKey.has(routeKey)) continue;
      seenRouteKey.add(routeKey);
      links.push(link);
    }

    // 2. Live Irish Rail train links at any station near this stop (#063).
    const nearStations = isSkipped ? [] : railStationsNear([stop], stations);
    for (const st of nearStations) {
      const board = railBoards[st.code];
      if (!board?.length) continue;
      const distToRail = haversineM(stop.lat, stop.lon, st.lat, st.lon);
      const walkMin = Math.max(1, Math.ceil((distToRail * 1.25) / (WALK_MPS * 60)));
      const readyS = etaS + walkMin * 60;
      for (const tr of board) {
        if (tr.locationType === "D") continue; // terminates here
        // Closest-day rule (#022): "23:58" read at 00:02 is 4 min ago, not tomorrow night.
        const schDepS = boardTimeS(tr.schDepart, nowS, nowS + tr.dueInMin * 60);
        const expDepS = boardTimeS(tr.expDepart, schDepS, schDepS + tr.lateMin * 60);
        const spareMin = (expDepS - readyS) / 60;
        if (spareMin < 2 || spareMin > 55) continue;
        // #062: from the train's calling pattern, never from destination-name substrings.
        const movements = railMovements?.get(`${tr.code}|${tr.trainDate}`) ?? null;
        const reachesDestination = !!destStation && movementsReach(movements, st.codes, destStation.codes);
        links.push({
          id: `train:${tr.code}:${st.code}@${stop.seq}`,
          kind: "train",
          label: tr.code,
          headsign: tr.destination,
          boardStopName: `${st.name} Railway Station`,
          walkM: Math.round(distToRail * 1.25),
          walkMin,
          departS: expDepS,
          scheduledDepartS: schDepS,
          spareMin: Math.round(spareMin),
          catchChance: Math.max(0.3, Math.min(0.97, 0.55 + spareMin * 0.05)),
          live: !!tr.status && tr.status.toLowerCase() !== "no information",
          delayMin: tr.lateMin,
          reachesDestination,
        });
      }
    }

    // 3. Saved shuttle links: a located shuttle stop near this stop (#055).
    if (!isSkipped && shuttles.length) {
      for (const sh of shuttles) {
        const coords = shuttleStopCoords(sh);
        for (const [boardName, c] of coords) {
          const walkRaw = haversineM(stop.lat, stop.lon, c.lat, c.lon);
          if (walkRaw > SHUTTLE_LINK_RADIUS_M) continue;
          const walkM = Math.round(walkRaw * 1.25);
          const walkMin = Math.max(1, Math.ceil(walkM / (WALK_MPS * 60)));
          // Where to: the located stop nearest the destination, else the last stop.
          const targets = [...coords].filter(([n]) => n !== boardName);
          const alight = destination
            ? targets.sort(
                (a, b) =>
                  haversineM(a[1].lat, a[1].lon, destination.lat, destination.lon) -
                  haversineM(b[1].lat, b[1].lon, destination.lat, destination.lon),
              )[0]
            : targets[targets.length - 1];
          if (!alight) continue;
          const trip = shuttleTrips(sh, boardName, alight[0], now, etaS + walkMin * 60)[0];
          if (!trip) continue;
          const spareMin = (trip.departS - (etaS + walkMin * 60)) / 60;
          if (spareMin < 1 || spareMin > 50) continue;
          links.push({
            id: `shuttle:${sh.id}:${boardName}@${stop.seq}`,
            kind: "shuttle",
            label: sh.name,
            headsign: alight[0],
            boardStopName: boardName,
            walkM,
            walkMin,
            departS: trip.departS,
            scheduledDepartS: trip.departS,
            spareMin: Math.round(spareMin),
            catchChance: Math.max(0.35, Math.min(0.96, 0.6 + spareMin * 0.04)),
            live: false,
            delayMin: 0,
            reachesDestination:
              !!destination && haversineM(alight[1].lat, alight[1].lon, destination.lat, destination.lon) <= SHUTTLE_LINK_RADIUS_M,
            estDestArriveS: trip.arriveS,
          });
        }
      }
    }

    // Sort links: destination-reaching first, then live & highest catch chance / earliest departure.
    links.sort(
      (a, b) =>
        Number(b.reachesDestination) - Number(a.reachesDestination) ||
        a.departS - b.departS || Number(b.live) - Number(a.live),
    );

    const walkToDestM = destination ? Math.round(haversineM(stop.lat, stop.lon, destination.lat, destination.lon) * 1.3) : undefined;
    const walkToDestMin = walkToDestM !== undefined ? Math.max(1, Math.ceil(walkToDestM / (WALK_MPS * 60))) : undefined;
    const walkDestArriveS = walkToDestMin !== undefined ? etaS + walkToDestMin * 60 : undefined;
    const isHub = /athlone stn|golden island|northgate|tus east|bellanamullia|ballymahon/i.test(stop.name) || links.length >= 3;

    upcomingStops.push({
      stop,
      stopsAway: idx, // 0 = the stop the bus is at (#059) or the next one
      etaS,
      scheduledEtaS,
      etaMinFromNow,
      etaRange,
      links: links.slice(0, 6),
      walkToDestM,
      walkToDestMin,
      walkDestArriveS,
      isBestStop: false,
      isHub,
      trafficZone: stopTraffic ?? null,
      skipped: isSkipped,
    });
  }

  // #034: the rider's stop (alert stop, else the one nearest the destination) won't be served.
  let skipAdvice: string | null = null;
  let skipAlternative: ScheduledTripStop | null = null;
  const alightTarget =
    opts.alightSeq !== null && opts.alightSeq !== undefined
      ? (remainingStops.find((s) => s.seq === opts.alightSeq) ?? null)
      : destination && remainingStops.length
        ? remainingStops.reduce((best, s) =>
            haversineM(s.lat, s.lon, destination.lat, destination.lon) <
            haversineM(best.lat, best.lon, destination.lat, destination.lon)
              ? s
              : best,
          )
        : null;
  if (alightTarget && skipped.has(alightTarget.seq)) {
    const served = remainingStops.filter((s) => !skipped.has(s.seq));
    skipAlternative = served.length
      ? served.reduce((best, s) =>
          haversineM(s.lat, s.lon, alightTarget.lat, alightTarget.lon) <
          haversineM(best.lat, best.lon, alightTarget.lat, alightTarget.lon)
            ? s
            : best,
        )
      : null;
    skipAdvice = skipAlternative
      ? `Your stop is skipped — get off at ${skipAlternative.name}`
      : "Your stop is skipped — no later stop on this bus is served";
  }

  // Pick the BEST upcoming stop to get off at!
  let bestStop: OnBoardStopAdvice | null = null;
  const servedStops = upcomingStops.filter((s) => !s.skipped);
  if (destination && servedStops.length > 0) {
    let bestScore = Infinity;
    for (const s of servedStops) {
      // Option A: Get off here and walk to destination.
      if (s.walkDestArriveS !== undefined && (s.walkToDestM ?? Infinity) <= 1800) {
        const walkPenalty = (s.walkToDestM ?? 0) * (wx.extraDelayMin > 0 ? 0.25 : 0.08);
        const score = s.walkDestArriveS + walkPenalty;
        if (score < bestScore) {
          bestScore = score;
          bestStop = s;
          s.bestReason =
            s.walkToDestM! <= 250
              ? `Right at ${destination.name} (${s.walkToDestM} m walk)`
              : `Closest stop to ${destination.name} (${s.walkToDestMin} min walk)`;
        }
      }
      // Option B: Get off here and switch to a live connection that reaches the destination!
      const destLink = s.links.find((l) => l.reachesDestination && l.estDestArriveS !== undefined && l.catchChance >= 0.6);
      if (destLink && destLink.estDestArriveS !== undefined) {
        const score = destLink.estDestArriveS + (1 - destLink.catchChance) * 600;
        if (score < bestScore) {
          bestScore = score;
          bestStop = s;
          s.bestReason = `Best switch: catch ${destLink.label} in ${destLink.spareMin} min (${Math.round(destLink.catchChance * 100)}% chance)`;
        }
      }
    }
  } else if (servedStops.length > 0) {
    // No destination set: recommend the richest interchange hub with live links!
    const scored = [...servedStops].sort((a, b) => {
      const score = (s: OnBoardStopAdvice) =>
        s.links.length * 10 +
        s.links.filter((l) => l.kind === "train").length * 15 +
        s.links.filter((l) => l.live).length * 5 +
        (s.isHub ? 8 : 0) -
        s.stopsAway * 0.6;
      return score(b) - score(a);
    });
    if (scored[0] && (scored[0].links.length > 0 || scored[0].isHub)) {
      bestStop = scored[0];
      const trainCount = bestStop.links.filter((l) => l.kind === "train").length;
      bestStop.bestReason =
        trainCount > 0
          ? `${bestStop.links.length} connection${bestStop.links.length === 1 ? "" : "s"}, trains too`
          : bestStop.links.length ? `${bestStop.links.length} connection${bestStop.links.length === 1 ? "" : "s"} from here` : "";
    }
  }

  if (bestStop) bestStop.isBestStop = true;

  return {
    bus,
    trackingSource,
    currentLat,
    currentLon,
    currentStopName: currentStop?.name ?? bus.stops[0]?.name ?? "Route start",
    nextStop,
    progressPct,
    liveDelayMin: Math.round(liveDelayS / 60),
    speedKmh: bus.estimate.speedKmh,
    upcomingStops,
    bestStop,
    trafficAhead: aheadTraffic.hitZones,
    skipAdvice,
    skipAlternative,
  };
}

/** Quick helper to check if any A1/A2 bus serves two stops directly (used for tests & badges). */
export function hasAthloneTownConnection(pack: BusPack, fromKey: string, toKey: string, now: Date): string[] {
  const groups = groupStops(pack);
  const f = groups.find((g) => g.key === fromKey);
  const t = groups.find((g) => g.key === toKey);
  if (!f || !t) return [];
  return [...new Set(busDepartures(pack, f, t, now, 180, 10).map((d) => d.route))];
}

// ---- #160 local ETA engine --------------------------------------------------------------

/** A remaining stop for the local ETA engine: its along-route position and schedule. */
export interface EtaStop {
  seq: number;
  /** Along-route metres. */
  s: number;
  /** Scheduled arrival (epoch ms). */
  schedMs: number;
}

export interface LocalEta {
  seq: number;
  etaMs: number;
  p10Ms: number;
  p90Ms: number;
}

/**
 * Segments between consecutive stops from empirical running times (#085) where known, else
 * the timetable. `empiricalS(i)` returns the p50 run time from stop i to i+1, or null.
 */
export function segmentsForStops(stops: readonly EtaStop[], empiricalS?: (i: number) => number | null): Segment[] {
  const out: Segment[] = [];
  for (let i = 0; i + 1 < stops.length; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (!(b.s > a.s)) continue;
    const emp = empiricalS?.(i) ?? null;
    const sched = Math.max(0, (b.schedMs - a.schedMs) / 1000);
    const durationS = emp !== null && emp > 0 ? emp : sched > 0 ? sched : (b.s - a.s) / 8;
    out.push({ fromS: a.s, toS: b.s, durationS });
  }
  return out;
}

/**
 * #160: ETA per remaining stop from the fused position/speed (#159), empirical segment times
 * (#085) and the projected traffic penalty (#011, applied once, #013). Purely local: called
 * every 5 s without the network. ETAs never decrease along the route.
 */
export function localEtas(opts: {
  fusion: FusionState;
  nowMs: number;
  stops: readonly EtaStop[];
  segments: readonly Segment[];
  /** Extra seconds of projected traffic to reach `seq` (cumulative, from #011). */
  penaltyS?: (seq: number) => number;
}): LocalEta[] {
  const st = predictFusion(opts.fusion, Math.max(opts.fusion.t, opts.nowMs));
  const out: LocalEta[] = [];
  let floor = opts.nowMs;
  for (const stop of opts.stops) {
    if (stop.s < st.s - 30) continue; // already passed
    const e = etaTo(st, stop.s, opts.segments);
    const pen = Math.max(0, opts.penaltyS?.(stop.seq) ?? 0);
    const etaMs = Math.max(floor, opts.nowMs + (e.etaS + pen) * 1000);
    floor = etaMs;
    out.push({
      seq: stop.seq,
      etaMs: Math.round(etaMs),
      p10Ms: Math.round(Math.min(etaMs, opts.nowMs + (e.p10S + pen) * 1000)),
      p90Ms: Math.round(Math.max(etaMs, opts.nowMs + (e.p90S + pen) * 1000)),
    });
  }
  return out;
}

// ---- #166 get off early & switch: hysteresis --------------------------------------------

export const SWITCH_MIN_GAIN_MIN = 2;
export const SWITCH_MIN_CATCH = 0.75;
export const SWITCH_PERSIST = 2;

export interface SwitchCandidate {
  /** Stop to get off at. */
  seq: number;
  /** Arrival at the destination via this option (seconds or ms, same unit as `baselineArrive`). */
  arrive: number;
  catchChance: number;
  label?: string;
}

export interface SwitchState {
  /** The suggestion currently shown, if any. */
  shown: SwitchCandidate | null;
  /** The candidate seen in the latest update(s) and how many consecutive times. */
  pending: SwitchCandidate | null;
  streak: number;
}

export const NO_SWITCH: SwitchState = { shown: null, pending: null, streak: 0 };

/**
 * #166: recompute the best switch each update; show it only after it has been worth it
 * (gain ≥ 2 min, catch ≥ 0.75) on 2 consecutive updates, and drop it the same way, so an
 * oscillating input never flaps. `unitMs` is 60_000 for ms timestamps, 60 for seconds.
 */
export function stepSwitch(
  prev: SwitchState,
  baselineArrive: number,
  candidates: readonly SwitchCandidate[],
  unit: 60 | 60_000 = 60,
): SwitchState {
  const minGain = SWITCH_MIN_GAIN_MIN * unit;
  const best =
    candidates
      .filter((c) => c.catchChance >= SWITCH_MIN_CATCH && baselineArrive - c.arrive >= minGain)
      .sort((a, b) => a.arrive - b.arrive)[0] ?? null;
  const same = (a: SwitchCandidate | null, b: SwitchCandidate | null) => (a?.seq ?? null) === (b?.seq ?? null) && (a?.label ?? "") === (b?.label ?? "");
  const streak = same(best, prev.pending) ? prev.streak + 1 : 1;
  let shown = prev.shown;
  if (streak >= SWITCH_PERSIST && !same(best, shown)) shown = best;
  else if (shown && best && same(best, shown)) shown = best; // refresh times in place
  return { shown, pending: best, streak };
}

// ---- #182 destination suggestions -------------------------------------------------------

export const DEST_SUGGEST_RADIUS_M = 800;

export interface SuggestablePlace {
  id?: string;
  name: string;
  label?: string;
  lat: number;
  lon: number;
}

/**
 * #182: no destination yet → saved places (#213) within 800 m of a remaining stop, nearest
 * first, as "Going to Work?". Returns [] when there are no saved places (pre-M5).
 */
export function destinationSuggestions<P extends SuggestablePlace>(
  remaining: readonly Pick<ScheduledTripStop, "seq" | "lat" | "lon" | "name">[],
  saved: readonly P[] | null | undefined,
  radiusM = DEST_SUGGEST_RADIUS_M,
): { place: P; stop: Pick<ScheduledTripStop, "seq" | "lat" | "lon" | "name">; distM: number; prompt: string }[] {
  if (!saved?.length || !remaining.length) return [];
  const out = [];
  for (const place of saved) {
    let best: { stop: (typeof remaining)[number]; d: number } | null = null;
    for (const stop of remaining) {
      const d = haversineM(stop.lat, stop.lon, place.lat, place.lon);
      if (!best || d < best.d) best = { stop, d };
    }
    if (best && best.d <= radiusM) {
      out.push({ place, stop: best.stop, distM: Math.round(best.d), prompt: `Going to ${place.label ?? place.name}?` });
    }
  }
  return out.sort((a, b) => a.distM - b.distM);
}

// ---- #184 off-route detection -----------------------------------------------------------

export const OFF_ROUTE_M = 300;
export const OFF_ROUTE_FIXES = 2;
export const LEFT_BUS_PROMPT = "Left the bus?";

export interface OffRouteState {
  strikes: number;
  prompt: boolean;
}

export const ON_ROUTE: OffRouteState = { strikes: 0, prompt: false };

/**
 * #184: phone more than 300 m from the shape on 2 consecutive usable fixes → "Left the bus?".
 * A vague or stale fix is ignored (neither a strike nor a reset).
 */
export function stepOffRoute(
  prev: OffRouteState,
  stops: ScheduledTripStop[],
  fix: LocationFix | null | undefined,
  nowMs: number,
  shape?: Parameters<typeof projectGpsToRoute>[4],
): OffRouteState {
  if (!usableFix(fix, nowMs)) return prev;
  const proj = projectGpsToRoute(stops, fix.latitude, fix.longitude, null, shape);
  const off = !proj || proj.distanceFromRouteM > OFF_ROUTE_M;
  if (!off) return ON_ROUTE;
  const strikes = prev.strikes + 1;
  return { strikes, prompt: strikes >= OFF_ROUTE_FIXES };
}

// ---- #185 missed alight -----------------------------------------------------------------

export interface MissedAlight {
  /** Stops passed beyond the alight stop (≥ 1). */
  stopsPast: number;
  walkBackM: number;
  walkBackMin: number;
  /** Alight stop to walk back to. */
  alight: ScheduledTripStop;
  /** The next stop to get off at, to walk or ride back from. */
  getOffAt: ScheduledTripStop | null;
  message: string;
}

/**
 * #185: the bus passed the alight stop by ≥ 1 stop → walk-back time from where you are (or
 * from the next stop) and a "get off at X and go back" option.
 */
export function missedAlight(
  stops: readonly ScheduledTripStop[],
  alightSeq: number | null | undefined,
  passedSeq: number | null | undefined,
  here?: { lat: number; lon: number } | null,
): MissedAlight | null {
  if (alightSeq == null || passedSeq == null) return null;
  const ai = stops.findIndex((s) => s.seq === alightSeq);
  const pi = stops.findIndex((s) => s.seq === passedSeq);
  if (ai < 0 || pi < 0 || pi - ai < 1) return null;
  const alight = stops[ai];
  const getOffAt = stops[pi + 1] ?? null;
  const from = here ?? getOffAt ?? stops[pi];
  const walkBackM = Math.round(haversineM(from.lat, from.lon, alight.lat, alight.lon) * 1.3);
  const walkBackMin = Math.max(1, Math.ceil(walkBackM / (WALK_MPS * 60)));
  const message = getOffAt
    ? `Missed ${alight.name} — get off at ${getOffAt.name}, ${walkBackMin} min walk back`
    : `Missed ${alight.name} — ${walkBackMin} min walk back`;
  return { stopsPast: pi - ai, walkBackM, walkBackMin, alight, getOffAt, message };
}

// ---- #155 ride prompt / #156 direction confirmation ---------------------------------------

export const PROMPT_SPEED_KMH = 12;
export const PROMPT_MIN_P = 0.6;
const CONFIDENCE_P: Record<DetectedBusCandidate["confidence"], number> = { high: 0.85, medium: 0.65, low: 0.35 };

/** Probability-like score of a detection candidate (#155). */
export const candidateP = (c: Pick<DetectedBusCandidate, "confidence">) => CONFIDENCE_P[c.confidence];

/** Phone ground speed between two fixes, km/h (null when not computable). */
export function fixSpeedKmh(prev: LocationFix | null | undefined, fix: LocationFix | null | undefined): number | null {
  if (!prev || !fix || fix.timestamp <= prev.timestamp) return null;
  const dt = (fix.timestamp - prev.timestamp) / 1000;
  return (haversineM(prev.latitude, prev.longitude, fix.latitude, fix.longitude) / dt) * 3.6;
}

export interface RidePromptState {
  fastFixes: number;
  lastFixAt: number;
  /** Trips already prompted (once per trip). */
  prompted: readonly string[];
}

export const NO_PROMPT: RidePromptState = { fastFixes: 0, lastFixAt: 0, prompted: [] };

/**
 * #155: after 2 consecutive fixes faster than 12 km/h with a top candidate of P > 0.6, offer
 * "On the A1 to TUS? Tap to ride" once per trip; `dismissed` trips are never offered again.
 */
export function stepRidePrompt(
  prev: RidePromptState,
  prevFix: LocationFix | null | undefined,
  fix: LocationFix | null | undefined,
  top: DetectedBusCandidate | null | undefined,
  dismissed: readonly string[] = [],
): { state: RidePromptState; offer: DetectedBusCandidate | null } {
  if (!fix || fix.timestamp === prev.lastFixAt) return { state: prev, offer: null };
  const v = fixSpeedKmh(prevFix, fix);
  const fastFixes = v !== null && v > PROMPT_SPEED_KMH ? prev.fastFixes + 1 : 0;
  const ok = fastFixes >= 2 && !!top && candidateP(top) > PROMPT_MIN_P && !dismissed.includes(top.bus.tripId) && !prev.prompted.includes(top.bus.tripId);
  return {
    state: { fastFixes, lastFixAt: fix.timestamp, prompted: ok ? [...prev.prompted, top!.bus.tripId] : prev.prompted },
    offer: ok ? top! : null,
  };
}

/** #156: does the phone move along `bus`'s route in its direction between two fixes? */
export function rideDirection(
  bus: Pick<LiveBusOnMap, "stops">,
  prevFix: LocationFix | null | undefined,
  fix: LocationFix | null | undefined,
): "with" | "against" | "unknown" {
  if (!prevFix || !fix || fix.timestamp <= prevFix.timestamp) return "unknown";
  const a = projectGpsToRoute(bus.stops, prevFix.latitude, prevFix.longitude);
  const b = projectGpsToRoute(bus.stops, fix.latitude, fix.longitude);
  if (!a || !b || a.distanceFromRouteM > 150 || b.distanceFromRouteM > 150) return "unknown";
  const d = b.distanceAlongRouteM - a.distanceAlongRouteM;
  return d > 10 ? "with" : d < -10 ? "against" : "unknown";
}

/**
 * #156: A1/A2 share roads, so after 2 fixes check the started ride's direction. When it is
 * reversed, the same route's live trip that the phone moves with (nearest first), if any.
 */
export function oppositeDirectionTrip(
  ridden: LiveBusOnMap,
  buses: readonly LiveBusOnMap[],
  prevFix: LocationFix | null | undefined,
  fix: LocationFix | null | undefined,
): LiveBusOnMap | null {
  if (rideDirection(ridden, prevFix, fix) !== "against" || !fix) return null;
  return (
    buses
      .filter((b) => b.tripId !== ridden.tripId && b.route === ridden.route && !b.canceled && rideDirection(b, prevFix, fix) === "with")
      .sort((x, y) => haversineM(fix.latitude, fix.longitude, x.lat, x.lon) - haversineM(fix.latitude, fix.longitude, y.lat, y.lon))[0] ?? null
  );
}
