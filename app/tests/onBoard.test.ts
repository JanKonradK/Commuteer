// M1 co-pilot regression suite (#012, #013, #020-#022, #034, #058-#063, #065/#066).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type BoardTrain, MIDLANDS_STATIONS, type Movements, parseMovements, parseXml } from "../src/lib/irishRail";
import type { LocationFix } from "../src/lib/journey";
import { fetchRadarSnapshot, type LiveBusOnMap } from "../src/lib/liveRadar";
import { analyzeOnBoard, detectLikelyBuses, railStationsNear, usableFix } from "../src/lib/onBoard";
import { trainLegFromBoard } from "../src/lib/planner";
import { boardTimeS, expectedTimeS } from "../src/lib/predict";
import {
  clearVehicleMemory,
  estimateRealWorldBus,
  type RealWorldEstimate,
  type ScheduledTripStop,
  setFeedClockSkewMs,
  tripStopSchedule,
} from "../src/lib/realWorld";
import type { TrafficZone } from "../src/lib/traffic";
import { LATE_466_TRIP, miniPack, STOP } from "./fixtures/miniPack";

const at = (h: number, m: number, s = 0, day = 28) => new Date(2026, 9, day, h, m, s);

/** A straight northbound route far from Athlone (no links): stop i at startMin + 3i. */
function line(n = 5, startMin = 600, stepMin = 3): ScheduledTripStop[] {
  return Array.from({ length: n }, (_, i) => ({
    stopIndex: 100 + i,
    stopId: `S${i}`,
    name: `Stop ${i}`,
    seq: i + 1,
    lat: 53.0 + i * 0.005,
    lon: -8.5,
    arriveMin: startMin + i * stepMin,
    departMin: startMin + i * stepMin,
  }));
}

const zeroEstimate = (): RealWorldEstimate => ({
  delayS: 0, currentDelayS: 0, projectedDelayAtS: () => 0, source: "timetable", confidence: 0.35,
  speedKmh: null, gpsDelayS: null, uncertaintyRadiusM: 300, probableZone: [], reason: "",
});

function bus(stops: ScheduledTripStop[], over: Partial<LiveBusOnMap> = {}): LiveBusOnMap {
  return {
    tripId: "RIDE", route: "TEST", operator: "x", headsign: "North", serviceDate: "20261028", isTownBus: false,
    lat: stops[0].lat, lon: stops[0].lon, bearing: null, hasGps: false, gpsAgeS: null, vehicle: null,
    estimate: zeroEstimate(), stops, statusText: "", nextStopName: null, canceled: false, ...over,
  };
}

beforeEach(() => {
  clearVehicleMemory();
  setFeedClockSkewMs(0);
});

describe("#012 stale-fix delay", () => {
  it("a 200 s-old on-schedule fix gives delay ≈ 0, not +200 s", () => {
    const stops = line();
    const now = at(10, 6, 20);
    const fixT = now.getTime() - 200_000; // 10:03:00, exactly when it is due at stop 2
    const b = bus(stops, {
      lat: stops[1].lat, lon: stops[1].lon, hasGps: true, gpsAgeS: 200,
      vehicle: { lat: stops[1].lat, lon: stops[1].lon, t: fixT, bearing: 0, seq: 2 },
    });
    const a = analyzeOnBoard({ bus: b, pack: miniPack, liveBuses: [b], traffic: [], now });
    expect(a.liveDelayMin).toBe(0);
  });

  it("uses the phone fix's own timestamp", () => {
    const stops = line();
    const now = at(10, 3, 40);
    const b = bus(stops);
    // 40 s old (still fresh, #060), taken exactly when the bus was due at stop 2.
    const userFix = { latitude: stops[1].lat, longitude: stops[1].lon, accuracy: 10, timestamp: now.getTime() - 40_000 };
    const a = analyzeOnBoard({ bus: b, pack: miniPack, liveBuses: [b], traffic: [], userFix, now });
    expect(a.trackingSource).toBe("phone-gps");
    expect(a.liveDelayMin).toBe(0);
  });
});

describe("#013 traffic counted once", () => {
  it("one traffic zone ahead adds its minutes exactly once", () => {
    const stops = line();
    const now = at(10, 0, 30);
    const estimate = estimateRealWorldBus({
      tripId: "RIDE", route: "TEST", stops, leadMin: 11.5, nowMs: now.getTime(), nowS: 0,
      serviceDate: "20261028", trafficExtraMin: 4,
    });
    expect(estimate.currentDelayS).toBe(0);
    expect(estimate.projectedDelayAtS(5)).toBe(240);
    const zone: TrafficZone = {
      id: "z", name: "Jam", corridor: "", severity: "heavy", center: [stops[4].lat, stops[4].lon], radiusM: 400,
      polyline: [], extraDelayMin: 8, avgSpeedKmh: 8, affectedRoutes: ["TEST"], probeCount: 2, source: "live-probes", summary: "",
    };
    const b = bus(stops, { estimate });
    const a = analyzeOnBoard({ bus: b, pack: miniPack, liveBuses: [b], traffic: [zone], now });
    const last = a.upcomingStops.at(-1)!;
    expect(last.stop.seq).toBe(5);
    expect(last.etaS - last.scheduledEtaS).toBe(240);
    expect(a.trafficAhead).toHaveLength(1); // still reported, just not added twice
  });
});

describe("#020/#021 after midnight", () => {
  it("an after-midnight ride yields its delay within ±60 s", () => {
    const stops = tripStopSchedule(miniPack, LATE_466_TRIP); // 23:40 -> 24:12 Ballymahon -> 24:30
    const now = at(0, 12, 0, 29); // 2 min after its 24:10 Ballymahon arrival
    const bally = stops[1];
    const b = bus(stops, { tripId: LATE_466_TRIP, route: "466", serviceDate: "20261028" });
    const userFix = { latitude: bally.lat, longitude: bally.lon, accuracy: 10, timestamp: now.getTime() };
    const a = analyzeOnBoard({ bus: b, pack: miniPack, liveBuses: [b], traffic: [], userFix, now });
    expect(Math.abs(a.liveDelayMin * 60 - 120)).toBeLessThanOrEqual(60);
    // ETAs are on today's clock: Longford 24:30 is 00:30 (+2 min late), not 24 h away.
    const longford = a.upcomingStops.find((s) => s.stop.name === "Longford")!;
    expect(longford.scheduledEtaS).toBe(30 * 60);
    expect(longford.etaS).toBeGreaterThanOrEqual(30 * 60);
    expect(longford.etaS).toBeLessThan(40 * 60);
  });

  it("finds a 00:12 onward link from a trip with GTFS time 24:12", () => {
    const athlone = miniPack.stops[STOP.athloneStnS];
    const bally = miniPack.stops[STOP.ballymahon];
    const stops: ScheduledTripStop[] = [
      { stopIndex: 1, stopId: athlone[0], name: "Start", seq: 1, lat: 53.3, lon: -7.7, arriveMin: 0, departMin: 0 },
      { stopIndex: 9, stopId: bally[0], name: "Ballymahon", seq: 2, lat: bally[2], lon: bally[3], arriveMin: 5, departMin: 5 },
    ];
    const now = at(0, 0, 30, 29);
    const b = bus(stops, { serviceDate: "20261029" });
    const a = analyzeOnBoard({ bus: b, pack: miniPack, liveBuses: [b], traffic: [], now });
    // The bus is at "Start" (#059: stopsAway 0); Ballymahon is next.
    const link = a.upcomingStops.find((s) => s.stop.seq === 2)!.links.find((l) => l.tripId === LATE_466_TRIP);
    expect(link).toBeDefined();
    expect(link!.scheduledDepartS).toBe(12 * 60); // GTFS 24:12 on yesterday's service
  });
});

describe("#022 train clock times", () => {
  it('"23:58" read at 00:02 is -120 s', () => {
    expect(expectedTimeS("23:58", 120)).toBe(-120);
    expect(boardTimeS("23:58", 120, 999)).toBe(-120);
    expect(boardTimeS("", 120, 999)).toBe(999);
  });

  it("planner train legs use the closest day", () => {
    const t: BoardTrain = {
      code: "A1", trainDate: "29 Oct 2026", origin: "Athlone", destination: "Dublin", schDepart: "23:58",
      expDepart: "00:05", lateMin: 7, dueInMin: 3, lastLocation: "", locationType: "O", status: "En Route",
    };
    const st = { code: "ATLNE", name: "Athlone", codes: ["ATLNE"], lat: 53.42, lon: -7.94 };
    const to = { code: "HSTON", name: "Dublin", codes: ["HSTON"], lat: 53.35, lon: -6.29 };
    const leg = trainLegFromBoard(t, st, to, 120);
    expect(leg.scheduledDepartS).toBe(-120);
    expect(leg.departS).toBe(300);
  });

  it("co-pilot train links use the closest day", () => {
    // Ride into Athlone Stn, arriving 00:01; the 23:58 runs 7 min late (00:05 -> wait, 00:15).
    const stn = MIDLANDS_STATIONS[0];
    const stops: ScheduledTripStop[] = [
      { stopIndex: 7, stopId: "a", name: "Before", seq: 1, lat: 53.43, lon: -7.93, arriveMin: 0, departMin: 0 },
      { stopIndex: 11, stopId: "b", name: "Athlone Rail", seq: 2, lat: stn.lat, lon: stn.lon, arriveMin: 1, departMin: 1 },
    ];
    const now = at(0, 0, 10, 29);
    const train: BoardTrain = {
      code: "P9", trainDate: "29 Oct 2026", origin: "Galway", destination: "Dublin", schDepart: "23:58",
      expDepart: "00:15", lateMin: 17, dueInMin: 15, lastLocation: "", locationType: "S", status: "En Route",
    };
    const b = bus(stops, { serviceDate: "20261029" });
    const a = analyzeOnBoard({ bus: b, pack: miniPack, liveBuses: [b], traffic: [], trainBoard: [train], now });
    const link = a.upcomingStops.find((s) => s.stop.seq === 2)!.links.find((l) => l.kind === "train");
    expect(link).toBeDefined();
    expect(link!.scheduledDepartS).toBe(-120);
    expect(link!.departS).toBe(15 * 60);
  });
});

describe("#034 skipped stops", () => {
  it("a skipped alight stop names the nearest served stop", () => {
    const stops = line(5);
    const now = at(10, 0, 30);
    const b = bus(stops, { skippedSeqs: [4] });
    const a = analyzeOnBoard({ bus: b, pack: miniPack, liveBuses: [b], traffic: [], now, alightSeq: 4 });
    expect(a.skipAdvice).toMatch(/^Your stop is skipped — get off at Stop (2|4)$/);
    expect(a.skipAlternative?.seq).not.toBe(4);
    expect(a.upcomingStops.find((s) => s.stop.seq === 4)!.skipped).toBe(true);
  });

  it("never recommends a skipped stop", () => {
    const stops = line(5);
    const now = at(10, 0, 30);
    const dest = { id: "d", name: "Dest", subtitle: "", kind: "poi" as const, lat: stops[3].lat, lon: stops[3].lon };
    const b = bus(stops, { skippedSeqs: [4] });
    const a = analyzeOnBoard({ bus: b, pack: miniPack, liveBuses: [b], traffic: [], now, destination: dest });
    expect(a.bestStop?.stop.seq).not.toBe(4);
    expect(a.skipAdvice).toContain("Your stop is skipped — get off at");
  });

  it("no advice when the stop is served", () => {
    const stops = line(5);
    const b = bus(stops);
    const a = analyzeOnBoard({ bus: b, pack: miniPack, liveBuses: [b], traffic: [], now: at(10, 0, 30), alightSeq: 4 });
    expect(a.skipAdvice).toBeNull();
  });
});

// ---- #058-#063: onward links, current stop, phone fixes, detection, rail links ----------

/** A701 before it starts: no actual times yet. */
function plannedA701(): Movements {
  const m = parseMovements(parseXml(readFileSync(join(__dirname, "fixtures", "movements_A701.xml"), "utf8")))!;
  return { ...m, stops: m.stops.map((s) => ({ ...s, arrDelayMin: null, depDelayMin: null })) };
}

const day27 = (h: number, m: number, s = 0) => new Date(2026, 9, 27, h, m, s);
const fixAt = (lat: number, lon: number, timestamp: number, accuracy = 10): LocationFix => ({
  latitude: lat, longitude: lon, accuracy, timestamp,
});

describe("#058 earliest onward link", () => {
  it("keeps the earliest A1 even when a later one comes first in the pack", () => {
    const stn = miniPack.stops[STOP.athloneStnN];
    const reversed = { ...miniPack, trips: [...miniPack.trips].reverse() };
    const stops: ScheduledTripStop[] = [
      { stopIndex: 900, stopId: "R1", name: "Before", seq: 1, lat: 53.432, lon: -7.95, arriveMin: 470, departMin: 470 },
      { stopIndex: 901, stopId: "R2", name: "At Athlone Stn", seq: 2, lat: stn[2], lon: stn[3], arriveMin: 472, departMin: 472 },
      { stopIndex: 902, stopId: "R3", name: "After", seq: 3, lat: 53.41, lon: -7.95, arriveMin: 480, departMin: 480 },
    ];
    const b = bus(stops, { serviceDate: "20261027" });
    const a = analyzeOnBoard({ bus: b, pack: reversed, liveBuses: [b], traffic: [], now: day27(7, 45) });
    const links = a.upcomingStops.find((s) => s.stop.seq === 2)!.links.filter((l) => l.label === "A1");
    expect(links).toHaveLength(1);
    expect(links[0].scheduledDepartS).toBe(8 * 3600); // 08:00, not 08:30
  });
});

describe("#059 current stop", () => {
  it("a bus stopped at stop 2 lists it as stopsAway 0", () => {
    const stops = line();
    const b = bus(stops, {
      lat: stops[1].lat, lon: stops[1].lon, hasGps: true, gpsAgeS: 5,
      vehicle: { lat: stops[1].lat, lon: stops[1].lon, t: at(10, 3).getTime(), bearing: 0, seq: 2, status: 1 },
    });
    const a = analyzeOnBoard({ bus: b, pack: miniPack, liveBuses: [b], traffic: [], now: at(10, 3, 5) });
    expect(a.upcomingStops[0].stop.seq).toBe(2);
    expect(a.upcomingStops[0].stopsAway).toBe(0);
  });

  it("a bus 200 m past stop 2 and moving starts at stop 3", () => {
    const stops = line();
    const lat = stops[1].lat + 0.0018;
    const b = bus(stops, {
      lat, lon: stops[1].lon, hasGps: true, gpsAgeS: 5,
      vehicle: { lat, lon: stops[1].lon, t: at(10, 4).getTime(), bearing: 0, seq: 3, status: 2 },
    });
    const a = analyzeOnBoard({ bus: b, pack: miniPack, liveBuses: [b], traffic: [], now: at(10, 4, 5) });
    expect(a.upcomingStops[0].stop.seq).toBe(3);
  });
});

describe("#060 stale or vague phone fixes", () => {
  const stops = line();
  const now = at(10, 3, 40);
  it("ignores a fix older than 45 s or less accurate than 120 m", () => {
    const b = bus(stops);
    const old = fixAt(stops[1].lat, stops[1].lon, now.getTime() - 100_000);
    expect(analyzeOnBoard({ bus: b, pack: miniPack, liveBuses: [b], traffic: [], userFix: old, now }).trackingSource).toBe("estimated");
    const vague = fixAt(stops[1].lat, stops[1].lon, now.getTime() - 5_000, 200);
    expect(analyzeOnBoard({ bus: b, pack: miniPack, liveBuses: [b], traffic: [], userFix: vague, now }).trackingSource).toBe("estimated");
    const good = fixAt(stops[1].lat, stops[1].lon, now.getTime() - 5_000);
    expect(analyzeOnBoard({ bus: b, pack: miniPack, liveBuses: [b], traffic: [], userFix: good, now }).trackingSource).toBe("phone-gps");
    expect(usableFix(good, now.getTime())).toBe(true);
  });
});

describe("#061 bus detection", () => {
  const stops = line(); // northbound, 10:00 .. 10:12
  const now = at(10, 6);
  const t = now.getTime();
  const noGps = bus(stops, { lat: stops[2].lat, lon: stops[2].lon });
  const north = [fixAt(stops[1].lat, stops[1].lon, t - 20_000), fixAt(stops[1].lat + 0.001, stops[1].lon, t)] as const;

  it("accepts a no-GPS bus when the phone moves with it", () => {
    expect(detectLikelyBuses(north[1], [noGps], 450, { prevFix: north[0], now })).toHaveLength(1);
  });

  it("rejects the opposite direction", () => {
    const south = [fixAt(stops[1].lat + 0.001, stops[1].lon, t - 20_000), fixAt(stops[1].lat, stops[1].lon, t)] as const;
    expect(detectLikelyBuses(south[1], [noGps], 450, { prevFix: south[0], now })).toHaveLength(0);
  });

  it("rejects a no-GPS bus without a direction, not yet started, or far away", () => {
    expect(detectLikelyBuses(north[1], [noGps], 450, { now })).toHaveLength(0);
    expect(detectLikelyBuses(north[1], [noGps], 450, { prevFix: north[0], now: at(9, 40) })).toHaveLength(0);
    const far = { ...noGps, lat: stops[0].lat + 0.03 };
    expect(detectLikelyBuses(north[1], [far], 450, { prevFix: north[0], now })).toHaveLength(0);
  });

  it("rejects a GPS bus heading the other way", () => {
    const gps = bus(stops, { lat: stops[1].lat + 0.0005, lon: stops[1].lon, hasGps: true, gpsAgeS: 5, bearing: 180 });
    expect(detectLikelyBuses(north[1], [gps], 450, { prevFix: north[0], now })).toHaveLength(0);
    expect(detectLikelyBuses(north[1], [{ ...gps, bearing: 0 }], 450, { prevFix: north[0], now })).toHaveLength(1);
  });
});

describe("#062/#063 rail links", () => {
  const atlne = MIDLANDS_STATIONS.find((s) => s.code === "ATLNE")!;
  const tmore = MIDLANDS_STATIONS.find((s) => s.code === "TMORE")!;
  const mlgar = MIDLANDS_STATIONS.find((s) => s.code === "MLGAR")!;
  const row: BoardTrain = {
    code: "A701", trainDate: "27 Oct 2026", origin: "Athlone", destination: "Dublin Heuston", schDepart: "05:15",
    expDepart: "05:15", lateMin: 0, dueInMin: 15, lastLocation: "", locationType: "O", status: "En Route",
  };
  const rideTo = (lat: number, lon: number) =>
    bus([
      { stopIndex: 1, stopId: "a", name: "Before", seq: 1, lat: lat + 0.01, lon, arriveMin: 298, departMin: 298 },
      { stopIndex: 2, stopId: "b", name: "Station stop", seq: 2, lat, lon, arriveMin: 303, departMin: 303 },
    ], { serviceDate: "20261027" });

  it("#062: reaches the destination only per the movements stop list", () => {
    const b = rideTo(atlne.lat, atlne.lon);
    const destination = { id: "t", name: "Tullamore", subtitle: "", kind: "poi" as const, lat: tmore.lat, lon: tmore.lon };
    const run = (movements: Map<string, Movements | null>) =>
      analyzeOnBoard({
        bus: b, pack: miniPack, liveBuses: [b], traffic: [], now: day27(5, 0), destination,
        railBoards: { ATLNE: [row] }, railMovements: movements,
      }).upcomingStops.find((s) => s.stop.seq === 2)!.links.find((l) => l.kind === "train")!;
    expect(run(new Map([["A701|27 Oct 2026", plannedA701()]])).reachesDestination).toBe(true);
    expect(run(new Map()).reachesDestination).toBe(false); // no substring guess on "Dublin Heuston"
  });

  it("#063: a Mullingar stop yields a train link", () => {
    expect(railStationsNear([{ lat: mlgar.lat, lon: mlgar.lon }]).map((s) => s.code)).toEqual(["MLGAR"]);
    const b = rideTo(mlgar.lat, mlgar.lon);
    const a = analyzeOnBoard({
      bus: b, pack: miniPack, liveBuses: [b], traffic: [], now: day27(5, 0),
      railBoards: { MLGAR: [{ ...row, code: "A900", origin: "Sligo", destination: "Dublin Connolly" }] },
    });
    const link = a.upcomingStops.find((s) => s.stop.seq === 2)!.links.find((l) => l.kind === "train")!;
    expect(link.label).toBe("A900");
    expect(link.boardStopName).toBe("Mullingar Railway Station");
  });
});

describe("#065/#066 the ridden trip stays in the radar", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("a pinned trip outside the active window is still placed", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const now = day27(12, 0); // 466_460 ran 07:40-08:30
    const plain = await fetchRadarSnapshot({ pack: miniPack, now });
    expect(plain.buses.some((b) => b.tripId === "466_460")).toBe(false);
    const pinned = await fetchRadarSnapshot({ pack: miniPack, now, trips: ["466_460"] });
    const ridden = pinned.buses.find((b) => b.tripId === "466_460")!;
    expect(ridden).toBeDefined();
    expect(ridden.stops.at(-1)!.name).toBe("Longford");
  });

  it("asks for the pinned trip by id when the bbox answer lacks it", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: string) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ feed_timestamp: Date.now() / 1000, trips: {}, vehicles: {} }));
    }));
    await fetchRadarSnapshot({ pack: miniPack, now: new Date(), trips: ["466_460"] });
    expect(urls.some((u) => u.includes("bbox="))).toBe(true);
    expect(urls.some((u) => u.includes("trips=466_460"))).toBe(true);
  });
});
