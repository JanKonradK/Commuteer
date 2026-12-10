// Golden replay runner: serves a recorded weekday (tests/replay/*.json.gz, written by
// `python -m commuteer.buses.replay_export`) through a stubbed `fetch`, then runs the
// radar, on-board co-pilot and planner at fixed timestamps and reduces their output to
// a stable, rounded summary for snapshotting.
//
// Live-bus Lambda requests (`?bbox=` / `?trips=`) get the latest recorded snapshot at
// or before the (faked) clock. Irish Rail requests get empty, valid XML so the run is
// offline and deterministic (trains are out of scope for this fixture).

import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { BUS_LIVE_URL, type BusPack } from "../../src/lib/buses";
import type { LocationFix } from "../../src/lib/journey";
import { fetchRadarSnapshot, type LiveBusOnMap, type RadarSnapshot } from "../../src/lib/liveRadar";
import { analyzeOnBoard, type OnBoardAnalysis } from "../../src/lib/onBoard";
import type { Place } from "../../src/lib/places";
import { planMultiModalJourney, type PlannedJourney } from "../../src/lib/planner";

export interface ReplayTrip {
  date: string;
  canceled: boolean;
  stops: [number | null, string, number | null, number | null, boolean][];
}
export interface ReplayVehicle {
  date: string;
  lat: number;
  lon: number;
  t: number;
  bearing: number | null;
  seq: number | null;
  status: number | null;
}
export interface ReplaySnapshot {
  t: number; // unix seconds; also the feed_timestamp served
  trips: Record<string, ReplayTrip>;
  vehicles: Record<string, ReplayVehicle>;
}
export interface Replay {
  schema: "commuteer-replay/1";
  service_date: string;
  tz: string;
  interval_s: number;
  trip_count: number;
  snapshots: ReplaySnapshot[];
}

export function loadReplay(path: string): Replay {
  const replay = JSON.parse(gunzipSync(readFileSync(path)).toString("utf8")) as Replay;
  if (replay.schema !== "commuteer-replay/1") throw new Error(`unknown replay schema ${replay.schema}`);
  return replay;
}

/** Latest snapshot at or before `unixS`, or null before the first one. */
export function snapshotAt(replay: Replay, unixS: number): ReplaySnapshot | null {
  let lo = 0;
  let hi = replay.snapshots.length - 1;
  let found: ReplaySnapshot | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (replay.snapshots[mid].t <= unixS) {
      found = replay.snapshots[mid];
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

const EMPTY_RAIL_XML = '<?xml version="1.0" encoding="utf-8"?><ArrayOfObjTrainPositions xmlns="http://api.irishrail.ie/realtime/"/>';

/** A `fetch` that answers from the replay at the current (faked) `Date.now()`. */
export function replayFetch(replay: Replay): typeof fetch {
  return async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, "http://local/");
    if (!url.href.startsWith(BUS_LIVE_URL)) {
      return new Response(EMPTY_RAIL_XML, { status: 200, headers: { "content-type": "text/xml" } });
    }
    const snap = snapshotAt(replay, Date.now() / 1000);
    if (!snap) return new Response("no feed yet", { status: 503 });
    let trips = snap.trips;
    let vehicles = snap.vehicles;
    const bbox = url.searchParams.get("bbox");
    const ids = url.searchParams.get("trips");
    if (bbox) {
      // Like the server: bbox vehicles unioned with the named trips (#093).
      const [s, w, n, e] = bbox.split(",").map(Number);
      const want = new Set(ids ? ids.split(",") : []);
      vehicles = Object.fromEntries(
        Object.entries(vehicles).filter(([k, v]) => want.has(k) || (v.lat >= s && v.lat <= n && v.lon >= w && v.lon <= e)),
      );
    } else if (ids) {
      const want = new Set(ids.split(","));
      trips = Object.fromEntries(Object.entries(trips).filter(([k]) => want.has(k)));
      vehicles = Object.fromEntries(Object.entries(vehicles).filter(([k]) => want.has(k)));
    }
    return new Response(JSON.stringify({ feed_timestamp: snap.t, trips, vehicles }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

const r = (n: number, dp = 0) => Math.round(n * 10 ** dp) / 10 ** dp;
const hhmm = (s: number) =>
  `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}`;

export function placeFromStop(pack: BusPack, stopId: string, kind: Place["kind"] = "stop"): Place {
  const stop = pack.stops.find((s) => s[0] === stopId);
  if (!stop) throw new Error(`stop ${stopId} not in pack`);
  return { id: stopId, name: stop[1], subtitle: "replay", kind, lat: stop[2], lon: stop[3] };
}

function summarizeRadar(radar: RadarSnapshot) {
  return {
    liveBusAvailable: radar.liveBusAvailable,
    buses: radar.buses.length,
    liveGps: radar.busCountLiveGps,
    traffic: radar.traffic.map((z) => `${z.id}:${z.severity}:${r(z.extraDelayMin, 1)}`),
    top: radar.buses.slice(0, 12).map((b) => ({
      trip: b.tripId,
      route: b.route,
      gps: b.hasGps,
      at: [r(b.lat, 4), r(b.lon, 4)],
      delayS: r(b.estimate.delayS),
      source: b.estimate.source,
      radiusM: r(b.estimate.uncertaintyRadiusM, -1),
      next: b.nextStopName,
      status: b.statusText,
    })),
  };
}

function summarizeOnBoard(a: OnBoardAnalysis | null) {
  if (!a) return null;
  return {
    trip: a.bus.tripId,
    route: a.bus.route,
    tracking: a.trackingSource,
    current: a.currentStopName,
    next: a.nextStop?.name ?? null,
    progressPct: a.progressPct,
    liveDelayMin: r(a.liveDelayMin, 1),
    best: a.bestStop ? `${a.bestStop.stop.name}: ${a.bestStop.bestReason ?? ""}` : null,
    upcoming: a.upcomingStops.slice(0, 6).map((s) => `${s.stop.name} ${hhmm(s.etaS)} +${r(s.etaMinFromNow, 1)}m links=${s.links.length}`),
  };
}

function summarizePlan(js: PlannedJourney[]) {
  return js.slice(0, 4).map((j) => ({
    legs: j.legs.map((l) => `${l.kind}:${l.label}${l.tripId ? `(${l.tripId})` : ""} ${hhmm(l.departS)}-${hhmm(l.arriveS)}`),
    durationMin: r(j.durationMin),
    transfers: j.transfers,
    walkM: r(j.totalWalkM, -1),
    badge: j.dataBadge,
    catch: j.catchChance === null ? null : r(j.catchChance, 2),
  }));
}

/** The bus the co-pilot rides: the first live-GPS bus by trip id (deterministic). */
function rideBus(buses: LiveBusOnMap[]): LiveBusOnMap | null {
  return [...buses].filter((b) => b.hasGps).sort((a, b) => a.tripId.localeCompare(b.tripId))[0] ?? null;
}

export async function runAt(opts: { pack: BusPack; at: Date; from: Place; to: Place }) {
  const { pack, at: now, from, to } = opts;
  vi.setSystemTime(now);
  const radar = await fetchRadarSnapshot({ pack, now, bands: null, weather: null });
  const bus = rideBus(radar.buses);
  const userFix: LocationFix | null = bus
    ? { latitude: bus.lat, longitude: bus.lon, accuracy: 15, timestamp: now.getTime() }
    : null;
  const onBoard = bus
    ? analyzeOnBoard({
        bus,
        pack,
        liveBuses: radar.buses,
        traffic: radar.traffic,
        userFix,
        destination: placeFromStop(pack, bus.stops[bus.stops.length - 1].stopId),
        now,
      })
    : null;
  const plan = await planMultiModalJourney({ from, to, pack, liveBuses: radar.buses, traffic: radar.traffic, now });
  return {
    at: now.toISOString(),
    radar: summarizeRadar(radar),
    onBoard: summarizeOnBoard(onBoard),
    plan: summarizePlan(plan),
  };
}
