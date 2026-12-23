// M1 §4 planner regression suite (#049-#057).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { BusBands } from "../src/lib/busOdds";
import { commuteToPlanQuery } from "../src/lib/commute";
import { resetFlags, setFlag } from "../src/lib/flags";
import { api, type BoardTrain, MIDLANDS_STATIONS, type Movements, parseMovements, parseXml } from "../src/lib/irishRail";
import type { Place } from "../src/lib/places";
import {
  buildShuttleVirtualTrips,
  finalizeJourney,
  findFirstBusTomorrow,
  journeySignature,
  type PlanLeg,
  type PlannedJourney,
  planMultiModalJourney,
  rainExposureMultiplier,
  scoreJourney,
  setMaxWalkM,
  setWalkSpeedPreset,
  tagParetoWinners,
  transferChances,
} from "../src/lib/planner";
import { clearVehicleMemory } from "../src/lib/realWorld";
import { parseRows, type Shuttle } from "../src/lib/shuttles";
import type { WeatherHour } from "../src/lib/weather";
import { miniPack, STOP } from "./fixtures/miniPack";

const station = (code: string) => MIDLANDS_STATIONS.find((s) => s.code === code)!;
const place = (name: string, lat: number, lon: number): Place => ({ id: `t:${name}`, name, subtitle: "", kind: "poi", lat, lon });
const stopPlace = (idx: number): Place => {
  const s = miniPack.stops[idx];
  return place(s[1], s[2], s[3]);
};

const bands: BusBands = {
  format: "test", generated: "", days: 1, rows: 1, probs: [0.1, 0.5, 0.9], routes: {},
  buckets: [
    { maxLeadMin: 20, live: [-1, 0, 1], timetable: [-1, 0, 1], n: 10 },
    { maxLeadMin: null, live: [-6, 0, 9], timetable: [-6, 0, 9], n: 10 },
  ],
};

function leg(over: Partial<PlanLeg>): PlanLeg {
  return {
    kind: "bus", label: "X", route: "X", fromName: "a", toName: "b", fromLat: 53, fromLon: -8, toLat: 53, toLon: -8,
    departS: 0, arriveS: 0, scheduledDepartS: 0, scheduledArriveS: 0, live: false, source: "timetable", delayS: 0,
    polyline: [], ...over,
  };
}

/** A701 before it starts: no actual times yet. */
function plannedA701(): Movements {
  const m = parseMovements(parseXml(readFileSync(join(__dirname, "fixtures", "movements_A701.xml"), "utf8")))!;
  return { ...m, stops: m.stops.map((s) => ({ ...s, arrDelayMin: null, depDelayMin: null })) };
}

const a701Row: BoardTrain = {
  code: "A701", trainDate: "27 Oct 2026", origin: "Athlone", destination: "Dublin Heuston", schDepart: "05:15",
  expDepart: "05:15", lateMin: 0, dueInMin: 15, lastLocation: "", locationType: "O", status: "",
};

beforeEach(() => {
  localStorage.clear();
  resetFlags();
  clearVehicleMemory();
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("#049 walk-only journeys", () => {
  it('show "Walk", have no live legs and get no live bonus', async () => {
    const list = await planMultiModalJourney({
      from: stopPlace(STOP.churchSt), to: stopPlace(STOP.irishtown), pack: miniPack, liveBuses: [], traffic: [],
      now: new Date(2026, 9, 27, 6, 0), // before any bus
    });
    const walk = list.find((j) => j.legs.every((l) => l.kind === "walk"))!;
    expect(walk.dataBadge).toBe("Walk");
    expect(walk.legs.some((l) => l.live)).toBe(false);
    expect(walk.legs[0].source).toBe("walk");
    expect(walk.realWorldRatio).toBe(0);
    expect(walk.score).toBe(scoreJourney({ ...walk, realWorldRatio: 0 }, "balanced"));
  });
});

describe("#050 catch chance for every transfer", () => {
  it("2 transfers: one chance each, multiplied", () => {
    const nowS = 8 * 3600;
    const legs = [
      leg({ route: "A", scheduledDepartS: nowS + 300, departS: nowS + 300, scheduledArriveS: nowS + 900, arriveS: nowS + 900 }),
      leg({ kind: "walk", label: "Walk", route: undefined, departS: nowS + 900, arriveS: nowS + 1020, walkM: 100, source: "walk" }),
      leg({ route: "B", scheduledDepartS: nowS + 1200, departS: nowS + 1200, scheduledArriveS: nowS + 1800, arriveS: nowS + 1800 }),
      leg({ route: "C", scheduledDepartS: nowS + 1980, departS: nowS + 1980, scheduledArriveS: nowS + 2400, arriveS: nowS + 2400 }),
    ];
    const chances = transferChances(legs, bands, nowS);
    expect(chances).toHaveLength(2);
    const j = finalizeJourney(legs, "balanced", bands, null, nowS);
    expect(j.transferChances).toEqual(chances);
    expect(j.catchChance).toBeCloseTo(chances[0] * chances[1], 10);
    expect(j.transfers).toBe(2);
  });
});

describe("#051 real lead times", () => {
  it("a far-future connection uses the wider band", () => {
    const nowS = 8 * 3600;
    const pair = (leadS: number) => [
      leg({ route: "A", scheduledArriveS: nowS + leadS, arriveS: nowS + leadS }),
      leg({ route: "B", scheduledDepartS: nowS + leadS + 240, departS: nowS + leadS + 240 }),
    ];
    const near = transferChances(pair(10 * 60), bands, nowS)[0];
    const far = transferChances(pair(120 * 60), bands, nowS)[0];
    expect(far).toBeLessThan(near);
  });
});

describe("#052 rail destination from movements", () => {
  const from = place("Near Athlone station", station("ATLNE").lat + 0.002, station("ATLNE").lon);
  const now = new Date(2026, 9, 27, 5, 0);

  it("boards a train whose movements call at the destination", async () => {
    vi.spyOn(api, "board").mockResolvedValue([a701Row]);
    vi.spyOn(api, "movements").mockResolvedValue(plannedA701());
    const tullamore = station("TMORE");
    const list = await planMultiModalJourney({
      from, to: place("Tullamore", tullamore.lat, tullamore.lon), pack: miniPack, liveBuses: [], traffic: [], now,
    });
    const train = list.flatMap((j) => j.legs).find((l) => l.kind === "train")!;
    expect(train.label).toBe("A701");
    expect(train.toName).toBe("Tullamore");
    expect(train.scheduledArriveS - train.scheduledDepartS).toBe(1410); // 05:15 -> 05:38:30 from movements
  });

  it("ignores a train to 'Dublin Heuston' that doesn't stop at Clara", async () => {
    const m = plannedA701();
    vi.spyOn(api, "board").mockResolvedValue([a701Row]);
    vi.spyOn(api, "movements").mockResolvedValue({ ...m, stops: m.stops.filter((s) => s.station !== "CLARA") });
    const clara = station("CLARA");
    const list = await planMultiModalJourney({
      from, to: place("Clara", clara.lat, clara.lon), pack: miniPack, liveBuses: [], traffic: [], now,
    });
    expect(list.some((j) => j.legs.some((l) => l.kind === "train"))).toBe(false);
  });
});

describe("#053 rail from other stations and into Athlone", () => {
  it("Mullingar -> Athlone returns a rail option", async () => {
    const mullingar = station("MLGAR");
    const athlone = station("ATLNE");
    const m: Movements = {
      code: "X100", trainDate: "27 Oct 2026", route: "Mullingar > Athlone",
      stops: [
        { station: "MLGAR", name: "Mullingar", order: 1, type: "O", schArrS: null, schDepS: 5 * 3600 + 900, arrDelayMin: null, depDelayMin: null },
        { station: "ATLNE", name: "Athlone", order: 2, type: "D", schArrS: 5 * 3600 + 3300, schDepS: null, arrDelayMin: null, depDelayMin: null },
      ],
    };
    const board = vi.spyOn(api, "board").mockResolvedValue([{ ...a701Row, code: "X100", origin: "Mullingar", destination: "Athlone" }]);
    vi.spyOn(api, "movements").mockResolvedValue(m);
    const list = await planMultiModalJourney({
      from: place("Mullingar", mullingar.lat + 0.001, mullingar.lon),
      to: place("Athlone", athlone.lat, athlone.lon),
      pack: miniPack, liveBuses: [], traffic: [], now: new Date(2026, 9, 27, 5, 0), useRaptor: false,
    });
    expect(board).toHaveBeenCalledWith("MLGAR", 90);
    const train = list.flatMap((j) => j.legs).find((l) => l.kind === "train")!;
    expect(train.fromName).toBe("Mullingar");
    expect(train.toName).toBe("Athlone");
  });
});

describe("#054/#055 shuttles by proximity", () => {
  const shuttle: Shuttle = {
    id: "lake", name: "Lakeside shuttle", days: [0, 1, 2, 3, 4, 5, 6], waitMin: 0,
    rows: parseRows("08:25 Ballymahon Square @53.5657,-7.7630\n08:45 Forest Lodge @53.6,-7.7"),
  };
  const opts = () => ({
    from: stopPlace(STOP.athloneStnS), to: place("Forest Lodge", 53.6, -7.7), pack: miniPack, liveBuses: [], traffic: [],
    shuttles: [shuttle], now: new Date(2026, 9, 27, 7, 30),
  });

  it("matches a non-Center-Parcs shuttle by location, with the walk to its stop", async () => {
    const list = await planMultiModalJourney(opts());
    const j = list.find((x) => x.legs.some((l) => l.kind === "shuttle"))!;
    expect(j).toBeDefined();
    const kinds = j.legs.map((l) => l.kind);
    expect(kinds).toEqual(["bus", "walk", "shuttle"]);
    const sh = j.legs[2];
    expect(sh.fromName).toBe("Ballymahon Square");
    expect(sh.departS).toBe((8 * 60 + 25) * 60);
    expect(j.legs[1].toName).toBe("Ballymahon Square");
  });

  it("skips a cancelled feeder bus", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(JSON.stringify({
      feed_timestamp: Date.now() / 1000,
      trips: { "466_460": { date: "20261027", canceled: true, stops: [] } },
    }))));
    const list = await planMultiModalJourney(opts());
    expect(list.some((x) => x.legs.some((l) => l.kind === "shuttle"))).toBe(false);
  });

  it("shuttle stops keep their coordinates through text editing", () => {
    expect(shuttle.rows[0]).toMatchObject({ stop: "Ballymahon Square", lat: 53.5657, lon: -7.763 });
  });
});

describe("#056 each bus leg built once per plan", () => {
  it("no leg is rebuilt", async () => {
    const stats = { busLegsBuilt: [] as string[] };
    await planMultiModalJourney({
      from: stopPlace(STOP.monksland), to: stopPlace(STOP.ballymahon), pack: miniPack, liveBuses: [], traffic: [],
      now: new Date(2026, 9, 27, 7, 0), stats, useRaptor: false,
    });
    expect(stats.busLegsBuilt.length).toBeGreaterThan(0);
    expect(new Set(stats.busLegsBuilt).size).toBe(stats.busLegsBuilt.length);
  });
});

describe("#057 dedupe by trip", () => {
  it("two A1s 4 min apart stay distinct", () => {
    const j = (tripId: string, departS: number) =>
      ({ legs: [leg({ label: "A1", tripId, departS, scheduledDepartS: departS })] }) as Pick<PlannedJourney, "legs">;
    expect(journeySignature(j("A1_480", 8 * 3600))).not.toBe(journeySignature(j("A1_484", 8 * 3600 + 240)));
    expect(journeySignature(j("A1_480", 8 * 3600))).toBe(journeySignature(j("A1_480", 8 * 3600 + 60)));
  });
});

describe("#195/#197/#198-#201 RAPTOR wiring, live re-timing, rail & shuttles", () => {
  it("plans another day by the timetable, whatever is on the road now", async () => {
    setFlag("raptor", true);
    const fetched = vi.fn().mockRejectedValue(new Error("not for another day"));
    vi.stubGlobal("fetch", fetched);
    const list = await planMultiModalJourney({
      from: stopPlace(STOP.monksland), to: stopPlace(STOP.ballymahon), pack: miniPack, liveBuses: [], traffic: [], stations: [],
      now: new Date(2026, 9, 27, 20), when: { mode: "arrive", atMs: new Date(2026, 9, 28, 9).getTime() },
    });
    const bus = list.find((j) => j.legs.some((l) => l.kind === "bus"))!;
    // Not from tonight's clock: it leaves in the morning and takes a while.
    expect(bus.departS).toBeLessThan(9 * 3600);
    expect(bus.arriveS - bus.departS).toBeGreaterThan(10 * 60);
    expect(bus.legs.every((l) => !l.live)).toBe(true);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("runs RAPTOR behind flag 'raptor' and re-runs excluding a late feeder that breaks a transfer (#197)", async () => {
    setFlag("raptor", true);
    // Monksland -> Ballymahon via Athlone Stn: A1_420 arrives Athlone Stn at 07:35, 466_460 leaves at 07:40.
    // Make A1_420 20 min late so the 07:40 transfer is missed; RAPTOR re-runs excluding A1_420.
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () =>
        new Response(
          JSON.stringify({
            feed_timestamp: Date.now() / 1000,
            trips: {
              A1_420: {
                date: "20261027",
                canceled: false,
                stops: [
                  { seq: 1, dep: 1200, arr: 1200 },
                  { seq: 2, dep: 1200, arr: 1200 },
                  { seq: 3, dep: 1200, arr: 1200 },
                  { seq: 4, dep: 1200, arr: 1200 },
                ],
              },
            },
          }),
        ),
      ),
    );
    const list = await planMultiModalJourney({
      from: stopPlace(STOP.monksland),
      to: stopPlace(STOP.ballymahon),
      pack: miniPack,
      liveBuses: [],
      traffic: [],
      now: new Date(2026, 9, 27, 6, 55),
    });
    // No journey should still pair the 20-min-late A1_420 with 466_460.
    expect(list.some((j) => j.legs.some((l) => l.tripId === "A1_420") && j.legs.some((l) => l.tripId === "466_460"))).toBe(false);
    expect(list.length).toBeGreaterThan(0);
  });

  it("injects rail into RAPTOR with <= 3 lazy movements calls (#198/#199)", async () => {
    setFlag("raptor", true);
    const rows: BoardTrain[] = [0, 1, 2, 3, 4].map((i) => ({
      ...a701Row,
      code: i === 0 ? "A701" : `A70${i + 2}`,
      dueInMin: 15 + i * 20,
    }));
    vi.spyOn(api, "board").mockResolvedValue(rows);
    const movSpy = vi.spyOn(api, "movements").mockResolvedValue(plannedA701());
    const tullamore = station("TMORE");
    const list = await planMultiModalJourney({
      from: place("Near Athlone station", station("ATLNE").lat + 0.002, station("ATLNE").lon),
      to: place("Tullamore", tullamore.lat, tullamore.lon),
      pack: miniPack,
      liveBuses: [],
      traffic: [],
      now: new Date(2026, 9, 27, 5, 0),
    });
    expect(movSpy.mock.calls.length).toBeLessThanOrEqual(3);
    const train = list.flatMap((j) => j.legs).find((l) => l.kind === "train");
    expect(train?.label).toBe("A701");
    expect(train?.scheduledArriveS! - train?.scheduledDepartS!).toBe(1410);
  });

  it("computes rail transfer catch odds with wide train quantiles (#200)", () => {
    const nowS = 8 * 3600;
    const train = leg({
      kind: "train",
      label: "A701",
      scheduledDepartS: nowS + 600,
      departS: nowS + 600,
      scheduledArriveS: nowS + 1800,
      arriveS: nowS + 1800,
      delayQuantiles: [-1, 2, 10],
    });
    const bus = leg({
      kind: "bus",
      route: "A1",
      scheduledDepartS: nowS + 1800 + 240, // 4 min slack
      departS: nowS + 1800 + 240,
      scheduledArriveS: nowS + 2400,
      arriveS: nowS + 2400,
    });
    const [p] = transferChances([train, bus], bands, nowS);
    expect(p).toBeLessThan(0.9);
  });

  it("converts user shuttles to RAPTOR virtual trips (#201)", () => {
    const shuttle: Shuttle = {
      id: "cp",
      name: "Center Parcs Shuttle",
      days: [0, 1, 2, 3, 4, 5, 6],
      waitMin: 0,
      rows: parseRows("08:25 Ballymahon @53.5657,-7.7630\n08:45 West Yard @53.5535,-7.7176"),
    };
    const vt = buildShuttleVirtualTrips([shuttle], miniPack, new Date(2026, 9, 27, 8, 0));
    expect(vt).toHaveLength(1);
    expect(vt[0].kind).toBe("shuttle");
    expect(vt[0].calls).toHaveLength(2);
    expect(vt[0].calls[0].name).toBe("Ballymahon");
  });
});

describe("#204-#208, #224, #218 future badge, presets, walk settings, Pareto tags, last bus & commute adapter", () => {
  it('labels departures > now + 90 min as "Planned · no live yet" (#204)', () => {
    const nowS = 8 * 3600;
    const futureLeg = leg({
      scheduledDepartS: nowS + 120 * 60,
      departS: nowS + 120 * 60,
      scheduledArriveS: nowS + 150 * 60,
      arriveS: nowS + 150 * 60,
    });
    const j = finalizeJourney([futureLeg], "balanced", bands, null, nowS);
    expect(j.dataBadge).toBe("Planned · no live yet");
    expect(j.futurePlan).toBe(true);
  });

  it("rain-smart preset applies 1 + 2*rainProb*min(1, mm/h) and prefers station waits (#205)", () => {
    const rainy: WeatherHour = {
      at: 0, tempC: 9, feelsC: 7, rainChance: 80, rainMm: 2.0, windKmh: 20, gustKmh: 30, code: 63, isDay: true,
    };
    expect(rainExposureMultiplier(rainy)).toBeCloseTo(2.6, 5);
    const nowS = 8 * 3600;
    const stationTransfer = finalizeJourney(
      [
        leg({ toName: "Athlone Stn", scheduledDepartS: nowS, departS: nowS, scheduledArriveS: nowS + 600, arriveS: nowS + 600 }),
        leg({ fromName: "Athlone Stn", scheduledDepartS: nowS + 1200, departS: nowS + 1200, scheduledArriveS: nowS + 1800, arriveS: nowS + 1800 }),
      ],
      "rain-smart",
      bands,
      rainy,
      nowS,
    );
    const roadsideTransfer = finalizeJourney(
      [
        leg({ toName: "Dublin Road", scheduledDepartS: nowS, departS: nowS, scheduledArriveS: nowS + 600, arriveS: nowS + 600 }),
        leg({ fromName: "Dublin Road", scheduledDepartS: nowS + 1200, departS: nowS + 1200, scheduledArriveS: nowS + 1800, arriveS: nowS + 1800 }),
      ],
      "rain-smart",
      bands,
      rainy,
      nowS,
    );
    expect(stationTransfer.score).toBeLessThan(roadsideTransfer.score);
  });

  it("respects user walking speed and max walk distance settings (#206/#207)", async () => {
    setWalkSpeedPreset("slow");
    const slow = await planMultiModalJourney({
      from: stopPlace(STOP.churchSt), to: stopPlace(STOP.irishtown), pack: miniPack, liveBuses: [], traffic: [],
      now: new Date(2026, 9, 27, 6, 0),
    });
    setWalkSpeedPreset("fast");
    const fast = await planMultiModalJourney({
      from: stopPlace(STOP.churchSt), to: stopPlace(STOP.irishtown), pack: miniPack, liveBuses: [], traffic: [],
      now: new Date(2026, 9, 27, 6, 0),
    });
    const slowWalk = slow.find((j) => j.dataBadge === "Walk")!;
    const fastWalk = fast.find((j) => j.dataBadge === "Walk")!;
    expect(slowWalk.legs[0].arriveS - slowWalk.legs[0].departS).toBeGreaterThanOrEqual(fastWalk.legs[0].arriveS - fastWalk.legs[0].departS);
    setMaxWalkM(400);
    expect(localStorage.getItem("max-walk-m-v1")).toBe("400");
  });

  it("assigns distinct Pareto winner tags (#208)", () => {
    const nowS = 8 * 3600;
    const fastHighWalk = finalizeJourney(
      [
        leg({ kind: "walk", label: "Walk", walkM: 600, departS: nowS, arriveS: nowS + 300, scheduledDepartS: nowS, scheduledArriveS: nowS + 300 }),
        leg({ departS: nowS + 300, arriveS: nowS + 900, scheduledDepartS: nowS + 300, scheduledArriveS: nowS + 900 }),
        leg({ departS: nowS + 1000, arriveS: nowS + 1300, scheduledDepartS: nowS + 1000, scheduledArriveS: nowS + 1300 }),
      ],
      "balanced",
      bands,
      null,
      nowS,
    );
    const directLowWalk = finalizeJourney(
      [
        leg({ kind: "walk", label: "Walk", walkM: 100, departS: nowS, arriveS: nowS + 60, scheduledDepartS: nowS, scheduledArriveS: nowS + 60 }),
        leg({ departS: nowS + 120, arriveS: nowS + 1800, scheduledDepartS: nowS + 120, scheduledArriveS: nowS + 1800 }),
      ],
      "balanced",
      bands,
      null,
      nowS,
    );
    const tagged = tagParetoWinners([fastHighWalk, directLowWalk]);
    expect(tagged[0].tags).toContain("Fastest");
    expect(tagged[1].tags).toContain("Fewest changes");
    expect(tagged[1].tags).toContain("Least walking");
  });

  it("finds first bus tomorrow when no buses remain today (#224)", () => {
    const info = findFirstBusTomorrow(miniPack, stopPlace(STOP.monksland), stopPlace(STOP.athloneStnN), new Date(2026, 9, 27, 23, 55));
    expect(info).not.toBeNull();
    expect(info!.label).toMatch(/^First bus tomorrow \d{2}:\d{2}$/);
    expect(info!.walkMin).toBeGreaterThan(0);
  });

  it("commuteToPlanQuery resolves a 2-leg commute to planner endpoints (#218)", () => {
    const shuttle: Shuttle = {
      id: "cp",
      name: "CP Shuttle",
      days: [0, 1, 2, 3, 4, 5, 6],
      waitMin: 0,
      rows: parseRows("08:25 Ballymahon @53.5657,-7.7630\n08:45 West Yard @53.5535,-7.7176"),
    };
    const athloneKey = miniPack.stops[STOP.athloneStnS][0];
    const ballymahonKey = miniPack.stops[STOP.ballymahon][0];
    const q = commuteToPlanQuery(
      {
        walkMin: 5,
        legs: [
          { kind: "bus", from: athloneKey, to: ballymahonKey },
          { kind: "shuttle", id: "cp", from: "Ballymahon", to: "West Yard" },
        ],
      },
      miniPack,
      [shuttle],
    );
    expect(q).not.toBeNull();
    expect(q!.from.name).toBe("Athlone Stn");
    expect(q!.to.name).toBe("West Yard");
  });
});
