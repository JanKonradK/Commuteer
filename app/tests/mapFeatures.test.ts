import { readFileSync } from "node:fs";
import { join } from "node:path";
import rawPack from "./fixtures/pack-2026-10-28.json";
import rawBands from "../src/model/bus-bands.json";
import type { BusPack } from "../src/lib/buses";
import type { BusBands } from "../src/lib/busOdds";
import { parseCurrentTrains, parseStationsWithCoords, parseXml } from "../src/lib/irishRail";
import { activeTripsNow, type LiveBusOnMap, routeOverlay } from "../src/lib/liveRadar";
import { analyzeOnBoard, detectLikelyBuses } from "../src/lib/onBoard";
import { searchPlacesLocal } from "../src/lib/places";
import { planMultiModalJourney, scoreJourney } from "../src/lib/planner";
import {
  busUncertaintyRadiusM,
  clearVehicleMemory,
  estimateRealWorldBus,
  observeVehicleSpeed,
  tripStopSchedule,
} from "../src/lib/realWorld";
import { analyzeTraffic, routeTrafficImpact } from "../src/lib/traffic";

const pack = rawPack as unknown as BusPack;
const bands = rawBands as unknown as BusBands;

afterEach(() => {
  clearVehicleMemory();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Irish Rail live map feeds", () => {
  it("parses live running trains, delays, and uncertainty radii", () => {
    const xml = parseXml(`<?xml version="1.0" encoding="utf-8"?>
      <ArrayOfObjTrainPositions xmlns="http://api.irishrail.ie/realtime/">
        <objTrainPositions>
          <TrainStatus>R</TrainStatus>
          <TrainLatitude>53.4273</TrainLatitude>
          <TrainLongitude>-7.9368</TrainLongitude>
          <TrainCode>A705</TrainCode>
          <TrainDate>10 Dec 2026</TrainDate>
          <PublicMessage>A705\\n10:00 - Galway to Dublin Heuston (5 mins late)\\nDeparted Athlone next stop Clara</PublicMessage>
          <Direction>To Dublin Heuston</Direction>
        </objTrainPositions>
        <objTrainPositions>
          <TrainStatus>N</TrainStatus>
          <TrainLatitude>53.2736</TrainLatitude>
          <TrainLongitude>-9.0470</TrainLongitude>
          <TrainCode>A707</TrainCode>
          <TrainDate>10 Dec 2026</TrainDate>
          <PublicMessage>A707\\nGalway to Dublin Heuston\\nExpected Departure 11:05</PublicMessage>
          <Direction>To Dublin Heuston</Direction>
        </objTrainPositions>
      </ArrayOfObjTrainPositions>`);
    const trains = parseCurrentTrains(xml);
    expect(trains).toHaveLength(2);
    expect(trains[0]).toMatchObject({
      code: "A705",
      status: "R",
      lateMin: 5,
      serviceType: "InterCity",
      route: "Galway to Dublin Heuston",
    });
    expect(trains[0].uncertaintyRadiusM).toBeGreaterThan(trains[1].uncertaintyRadiusM);
  });

  it("parses station coordinates from all_stations.xml", () => {
    const doc = parseXml(readFileSync(join(__dirname, "fixtures", "all_stations.xml"), "utf8"));
    const stations = parseStationsWithCoords(doc);
    const athlone = stations.find((s) => s.code === "ATLNE");
    expect(athlone).toBeDefined();
    expect(athlone!.lat).toBeCloseTo(53.427, 2);
    expect(athlone!.lon).toBeCloseTo(-7.937, 2);
  });
});

describe("Real-world data fusion & uncertainty radius", () => {
  it("derives live delay from GPS progress when TFI TripUpdate is missing", () => {
    const a1 = routeOverlay(pack, "A1", "#38bdf8");
    expect(a1).not.toBeNull();
    const stops = a1!.directions[0].stops;
    const midStop = stops[Math.floor(stops.length / 2)];
    // Suppose the bus is physically at `midStop`, 6 minutes AFTER its scheduled departure there.
    const now = new Date(2026, 11, 10, 0, 0, 0);
    now.setMinutes(midStop.departMin + 6);
    const nowS = (now.getHours() * 60 + now.getMinutes()) * 60;

    const est = estimateRealWorldBus({
      tripId: "a1-gps-test",
      route: "A1",
      stops,
      vehicle: { lat: midStop.lat, lon: midStop.lon, t: now.getTime() - 15_000, bearing: 90, status: 2 },
      tfiDelayS: null,
      leadMin: 10,
      nowMs: now.getTime(),
      nowS,
      bands,
    });

    expect(est.source).toBe("gps");
    expect(est.delayS).toBeGreaterThanOrEqual(300); // ~+6 min from GPS, NOT 0 timetable!
    expect(est.uncertaintyRadiusM).toBeGreaterThan(55);
    expect(est.uncertaintyRadiusM).toBeLessThan(600);
    expect(est.probableZone.length).toBeGreaterThanOrEqual(2);
  });

  it("tracks ground speed across consecutive GPS fixes and grows radius with GPS age", () => {
    const t0 = Date.now() - 30_000;
    expect(observeVehicleSpeed("spd-1", { lat: 53.423, lon: -7.94, t: t0, bearing: 90 })).toBeNull();
    const speed = observeVehicleSpeed("spd-1", { lat: 53.423, lon: -7.935, t: t0 + 30_000, bearing: 90 });
    expect(speed).not.toBeNull();
    expect(speed!).toBeGreaterThan(25);
    expect(speed!).toBeLessThan(55);

    const freshStopped = busUncertaintyRadiusM({ route: "A1", hasGps: true, gpsAgeS: 10, status: 1 });
    const staleMoving = busUncertaintyRadiusM({ route: "A1", hasGps: true, gpsAgeS: 150, status: 2, speedKmh: 35 });
    const noGps = busUncertaintyRadiusM({ route: "A1", hasGps: false, gpsAgeS: 999 });
    expect(freshStopped).toBeLessThan(staleMoving);
    expect(freshStopped).toBeLessThan(noGps);
  });
});

describe("Live bus-probe traffic detection", () => {
  it("flags Athlone Town Bridge as heavy/severe when live A1/A2 buses are delayed and crawling", () => {
    const zones = analyzeTraffic(
      [
        { tripId: "a1-1", route: "A1", lat: 53.4234, lon: -7.9415, delayMin: 8, speedKmh: 9, hasGps: true },
        { tripId: "a2-1", route: "A2", lat: 53.4236, lon: -7.9404, delayMin: 6, speedKmh: 11, hasGps: true },
      ],
      null,
      new Date(2026, 11, 10, 11, 0), // off-peak so congestion MUST come from live bus probes
    );
    const bridge = zones.find((z) => z.id === "athlone-town-bridge")!;
    expect(["heavy", "severe"]).toContain(bridge.severity);
    expect(bridge.source).toBe("live-probes");
    expect(bridge.affectedRoutes).toEqual(expect.arrayContaining(["A1", "A2"]));
    expect(bridge.summary).toContain("Live bus probes");
  });

  it("creates dynamic ad-hoc traffic hotspots for delayed outlier buses (#130: two or more)", () => {
    const at = new Date(2026, 11, 10, 11, 0);
    const one = { tripId: "r70", route: "70", lat: 53.48, lon: -7.65, delayMin: 9, speedKmh: 8, hasGps: true };
    const two = { ...one, tripId: "r70b", lat: 53.4825 };
    expect(analyzeTraffic([one], null, at).some((z) => z.id.startsWith("live-hotspot-"))).toBe(false);
    const zones = analyzeTraffic([one, two], null, at);
    expect(zones.some((z) => z.id.startsWith("live-hotspot-") && z.affectedRoutes.includes("70"))).toBe(true);
  });
});

describe("A1 & A2 Athlone routing, place search, and travel factors", () => {
  it("exposes both A1 and A2 overlays and searches Athlone landmarks & stops", () => {
    const a1 = routeOverlay(pack, "A1", "#38bdf8");
    const a2 = routeOverlay(pack, "A2", "#34d399");
    expect(a1!.directions.length).toBeGreaterThanOrEqual(2);
    expect(a2!.directions.length).toBeGreaterThanOrEqual(2);
    const tusHits = searchPlacesLocal("TUS", pack);
    expect(tusHits.length).toBeGreaterThan(0);
    expect(tusHits[0].name).toMatch(/TUS/i);
  });

  it("plans direct A1/A2 journeys and 1-transfer A1/A2 -> 466 connections", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const morning = new Date(2026, 11, 10, 8, 30); // Thursday 08:30
    const from = searchPlacesLocal("Bellanamullia", pack)[0];
    const toTus = searchPlacesLocal("TUS Athlone", pack)[0];
    const direct = await planMultiModalJourney({
      from,
      to: toTus,
      pack,
      liveBuses: [],
      traffic: [],
      bands,
      factor: "balanced",
      now: morning,
    });
    expect(direct.length).toBeGreaterThan(0);
    const usesTownBus = direct.some((j) => j.legs.some((l) => l.label === "A1" || l.label === "A2"));
    expect(usesTownBus).toBe(true);

    // Multi-leg connection: Monksland (A1/A2) -> Athlone Stn -> 466 -> Ballymahon!
    const toBallymahon = searchPlacesLocal("Ballymahon Town", pack)[0];
    const multi = await planMultiModalJourney({
      from,
      to: toBallymahon,
      pack,
      liveBuses: [],
      traffic: [],
      bands,
      factor: "reliable",
      now: morning,
    });
    expect(multi.length).toBeGreaterThan(0);
    expect(multi.some((j) => j.transfers >= 1)).toBe(true);
  });

  it("ranks routes differently for avoid-traffic vs least-walk travel factors", () => {
    const base = {
      id: "a",
      legs: [],
      departS: 30_000,
      arriveS: 31_800,
      durationMin: 30,
      transfers: 0,
      catchChance: 0.9,
      realWorldRatio: 1,
      dataBadge: "Live GPS" as const,
    };
    const heavyTrafficShortWalk = { ...base, totalWalkM: 120, trafficDelayMin: 10, maxTrafficSeverity: "severe" as const };
    const clearRoadsLongWalk = { ...base, id: "b", totalWalkM: 850, trafficDelayMin: 0, maxTrafficSeverity: "clear" as const };

    expect(scoreJourney(clearRoadsLongWalk, "avoid-traffic")).toBeLessThan(scoreJourney(heavyTrafficShortWalk, "avoid-traffic"));
    expect(scoreJourney(heavyTrafficShortWalk, "least-walk")).toBeLessThan(scoreJourney(clearRoadsLongWalk, "least-walk"));
  });
});

describe('"I am on this bus" Active Ride Co-Pilot', () => {
  it("detects the bus near phone GPS and finds best alighting stops & live onward links", () => {
    const morning = new Date(2026, 11, 10, 8, 45);
    const active = activeTripsNow(pack, morning);
    const a1Meta = active.find((t) => t.route === "A1" && t.stops.some((s) => s.name === "Athlone Stn"));
    expect(a1Meta).toBeDefined();

    const stops = tripStopSchedule(pack, a1Meta!.tripId);
    const stnIdx = stops.findIndex((s) => s.name === "Athlone Stn");
    const beforeStn = stops[Math.max(0, stnIdx - 3)];

    const ridingBus: LiveBusOnMap = {
      tripId: a1Meta!.tripId,
      route: "A1",
      operator: "Bus Éireann",
      headsign: a1Meta!.headsign,
      serviceDate: a1Meta!.serviceDate,
      isTownBus: true,
      lat: beforeStn.lat,
      lon: beforeStn.lon,
      bearing: 90,
      hasGps: true,
      gpsAgeS: 40, // slightly stale bus GPS so phone GPS should fuse in!
      vehicle: { lat: beforeStn.lat, lon: beforeStn.lon, t: morning.getTime() - 40_000, bearing: 90 },
      estimate: {
        delayS: 120,
        currentDelayS: 120,
        projectedDelayAtS: () => 120,
        source: "gps+live",
        confidence: 0.9,
        speedKmh: 22,
        gpsDelayS: 120,
        uncertaintyRadiusM: 180,
        probableZone: [],
        reason: "Live GPS + feed",
      },
      stops,
      statusText: `Heading to ${stops[stnIdx].name}`,
      nextStopName: stops[Math.min(stops.length - 1, Math.max(0, stnIdx - 2))].name,
      canceled: false,
    };

    const userFix = { latitude: beforeStn.lat + 0.0002, longitude: beforeStn.lon, accuracy: 18, timestamp: morning.getTime() };
    const detected = detectLikelyBuses(userFix, [ridingBus]);
    expect(detected).toHaveLength(1);
    expect(detected[0].bus.route).toBe("A1");
    expect(detected[0].confidence).toBe("high");

    const traffic = analyzeTraffic(
      [{ tripId: ridingBus.tripId, route: "A1", lat: 53.4234, lon: -7.9415, delayMin: 5, speedKmh: 12, hasGps: true }],
      null,
      morning,
    );
    expect(routeTrafficImpact(stops, traffic).hitZones.length).toBeGreaterThan(0);

    const analysis = analyzeOnBoard({
      bus: ridingBus,
      pack,
      liveBuses: [ridingBus],
      traffic,
      userFix,
      bands,
      trainBoard: [
        {
          code: "A705",
          trainDate: "10 Dec 2026",
          origin: "Galway",
          destination: "Dublin Heuston",
          schDepart: "09:15",
          expDepart: "09:17",
          lateMin: 2,
          dueInMin: 30,
          lastLocation: "Ballinasloe",
          locationType: "S",
          status: "En Route",
        },
      ],
      now: morning,
    });

    expect(analysis.trackingSource).toBe("phone+bus-gps");
    expect(analysis.upcomingStops.length).toBeGreaterThan(0);
    const athloneStnStop = analysis.upcomingStops.find((s) => s.stop.name === "Athlone Stn");
    expect(athloneStnStop).toBeDefined();
    expect(athloneStnStop!.links.length).toBeGreaterThan(0);
    expect(analysis.bestStop).not.toBeNull();
  });
});
