// M1 §3 rail regression suite (#036-#043).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chanceAtMost, quantilesToDist } from "../src/lib/busOdds";
import {
  api,
  boardCache,
  clearTrainHistory,
  MIDLANDS_STATIONS,
  type Movements,
  MOVEMENTS_TTL_MS,
  movementsCache,
  observeTrainPosition,
  parseCurrentTrains,
  parseMovements,
  parseXml,
  STATIONS_KEY,
  stationsCached,
  trainServiceType,
  trainUncertaintyRadiusM,
} from "../src/lib/irishRail";
import { DelayModel, loadModel } from "../src/lib/model";
import { movementsReach, predictAllStops, predictTrainTo } from "../src/lib/trainPredict";

const text = (name: string) => readFileSync(join(__dirname, "fixtures", name), "utf8");

/** The A701 fixture as if it were still running: departed Athlone .. Clara, nothing after. */
function runningA701(): Movements {
  const m = parseMovements(parseXml(text("movements_A701.xml")))!;
  const claraOrder = m.stops.find((s) => s.station === "CLARA")!.order;
  return {
    ...m,
    stops: m.stops.map((s) => (s.order > claraOrder ? { ...s, arrDelayMin: null, depDelayMin: null } : s)),
  };
}

beforeEach(() => {
  localStorage.clear();
  boardCache.clear();
  movementsCache.clear();
  clearTrainHistory();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("#036 station list cache", () => {
  it("fetches the station list at most once a week, with coordinates", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response(text("all_stations.xml")));
    vi.stubGlobal("fetch", fetchMock);
    const a = await stationsCached();
    const b = await stationsCached();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(b).toEqual(a); // second read comes from storage
    const athlone = a.find((s) => s.code === "ATLNE")!;
    expect(athlone.lat).toBeCloseTo(53.42, 1);
    expect(JSON.parse(localStorage.getItem(STATIONS_KEY)!).list.length).toBe(a.length);
    await stationsCached(Date.now() + 8 * 24 * 3_600_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("falls back to the built-in Midlands list offline", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
    vi.useFakeTimers();
    const p = stationsCached();
    await vi.runAllTimersAsync(); // fetchXml retries with back-off
    expect(await p).toBe(MIDLANDS_STATIONS);
    vi.useRealTimers();
  });
});

describe("#037 request de-dup", () => {
  it("two concurrent board(ATLNE) calls share one fetch", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response(text("station_ATLNE.xml")));
    vi.stubGlobal("fetch", fetchMock);
    const [a, b] = await Promise.all([api.board("ATLNE"), api.board("ATLNE")]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
    await api.board("ATLNE"); // still inside the 20 s TTL
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("movements are shared for 60 s", async () => {
    expect(MOVEMENTS_TTL_MS).toBe(60_000);
    const fetchMock = vi.fn().mockImplementation(async () => new Response(text("movements_A701.xml")));
    vi.stubGlobal("fetch", fetchMock);
    await Promise.all([api.movements("A701", "27 Oct 2026"), api.movements("A701", "27 Oct 2026")]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("#038 train kinematics", () => {
  it("two positions 1 km apart in 60 s -> 60 km/h, heading north", () => {
    const t0 = Date.UTC(2026, 9, 27, 8);
    observeTrainPosition("A1", 53.0, -8.0, t0);
    const k = observeTrainPosition("A1", 53.0 + 1 / 111.195, -8.0, t0 + 60_000);
    expect(k.speedKmh!).toBeCloseTo(60, 0);
    expect(k.headingDeg).toBe(0);
    expect(k.unchangedForS).toBe(0);
  });

  it("marks an unchanged position and keeps the last speed", () => {
    const t0 = Date.UTC(2026, 9, 27, 8);
    observeTrainPosition("A2", 53.0, -8.0, t0);
    observeTrainPosition("A2", 53.009, -8.0, t0 + 60_000);
    const k = observeTrainPosition("A2", 53.009, -8.0, t0 + 150_000);
    expect(k.unchangedForS).toBe(90);
    expect(k.speedKmh).toBeGreaterThan(50);
  });

  it("parseCurrentTrains fills speed from consecutive fetches", () => {
    const xml = (lat: number) =>
      parseXml(`<ArrayOfObjTrainPositions><objTrainPositions><TrainStatus>R</TrainStatus>
        <TrainLatitude>${lat}</TrainLatitude><TrainLongitude>-7.9</TrainLongitude><TrainCode>A9</TrainCode>
        <TrainDate>27 Oct 2026</TrainDate><PublicMessage>A9\\n10:00 - Galway to Dublin Heuston (2 mins late)\\nDeparted Athlone next stop Clara</PublicMessage>
        </objTrainPositions></ArrayOfObjTrainPositions>`);
    parseCurrentTrains(xml(53.4), 0);
    const [t] = parseCurrentTrains(xml(53.4 + 2 / 111.195), 120_000);
    expect(t.speedKmh!).toBeCloseTo(60, 0);
  });
});

describe("#039 train uncertainty from status text", () => {
  const cases: [string, number | null, number, (r: number) => boolean][] = [
    ["Arrived Athlone", null, 0, (r) => r === 150],
    ["Departed Athlone next stop Clara", 60, 120, (r) => Math.abs(r - 2000) < 1], // 16.7 m/s x 120 s
    ["Departed Athlone next stop Clara", 100, 3600, (r) => r > 20_000 && r < 25_000], // capped at Athlone -> Clara
    ["Departed Athlone next stop Clara", null, 0, (r) => r === 1800], // >= 1 min at InterCity speed
    ["", null, 0, (r) => r === 1100],
    ["Departed Nowhere next stop Somewhere", null, 0, (r) => r === 1100],
  ];
  it.each(cases)("%s (speed %s, age %s)", (lastLocation, speedKmh, ageS, ok) => {
    expect(ok(trainUncertaintyRadiusM("R", "InterCity", null, { lastLocation, speedKmh, ageS }))).toBe(true);
  });
});

describe("#040 service type from route text", () => {
  it("prefers DART/Commuter in the message over the code prefix", () => {
    expect(trainServiceType("A123", "08:00 - DART to Greystones")).toBe("DART");
    expect(trainServiceType("A123", "Commuter service to Portlaoise")).toBe("Commuter");
    expect(trainServiceType("P123", "")).toBe("Commuter");
    expect(trainServiceType("A123", "")).toBe("InterCity");
    expect(trainServiceType("X1", "")).toBe("Train");
  });
});

describe("#041 train prediction service", () => {
  it("predicts a running train to a later station from its movements", async () => {
    const m = runningA701();
    vi.spyOn(api, "movements").mockResolvedValue(m);
    const model = await loadModel();
    const r = await predictTrainTo("A701", "27 Oct 2026", ["HSTON"], { model });
    expect(r.reaches).toBe(true);
    expect(r.quantiles).not.toBeNull();
    const [lo, mid, hi] = r.quantiles!;
    expect(lo).toBeLessThanOrEqual(mid);
    expect(mid).toBeLessThanOrEqual(hi);
    expect(chanceAtMost(r.dist!, mid)).toBeCloseTo(0.5, 1);
  });

  it("does not reach a station behind it or off its route", async () => {
    vi.spyOn(api, "movements").mockResolvedValue(runningA701());
    const model = await loadModel();
    expect((await predictTrainTo("A701", "27 Oct 2026", ["ATLNE"], { model })).reaches).toBe(false);
    expect((await predictTrainTo("A701", "27 Oct 2026", ["GALWY"], { model })).reaches).toBe(false);
  });

  it("predictAllStops covers every stop still ahead", async () => {
    const m = runningA701();
    vi.spyOn(api, "movements").mockResolvedValue(m);
    const all = await predictAllStops("A701", "27 Oct 2026", { model: await loadModel() });
    expect(all.length).toBeGreaterThan(3);
    expect(all.at(-1)!.stop.station).toBe("HSTON");
    expect(all.some((p) => p.stop.station === "ATLNE")).toBe(false);
  });

  it("movementsReach needs the destination after the boarding station", () => {
    const m = runningA701();
    expect(movementsReach(m, ["ATLNE"], ["TMORE"])).toBe(true);
    expect(movementsReach(m, ["TMORE"], ["ATLNE"])).toBe(false);
    expect(movementsReach(null, ["ATLNE"], ["TMORE"])).toBe(false);
  });
});

describe("#042 lazy rail model", () => {
  it("loads once on demand", async () => {
    const a = await loadModel();
    expect(a).toBeInstanceOf(DelayModel);
    expect(await loadModel()).toBe(a);
  });

  it("TrainView no longer imports the model statically", () => {
    const src = readFileSync(join(__dirname, "..", "src", "views", "TrainView.tsx"), "utf8");
    expect(src).not.toMatch(/import\s+\w+\s+from\s+["'][^"']*delay-model\.json["']/);
    expect(readFileSync(join(__dirname, "..", "vite.config.ts"), "utf8")).toMatch(/chunkSizeWarningLimit:\s*500/);
  });
});

describe("#043 quantiles -> DelayDist", () => {
  it("median maps to 50% and tails extend the end slopes", () => {
    const d = quantilesToDist([-2, 3, 10]);
    expect(d.probs).toEqual([0.02, 0.1, 0.5, 0.9, 0.98]);
    expect(chanceAtMost(d, 3)).toBeCloseTo(0.5, 5);
    expect(d.minutes[0]).toBeCloseTo(-3); // -2 - 12.5 x 0.08
    expect(d.minutes[4]).toBeCloseTo(11.4); // 10 + 17.5 x 0.08
    expect(chanceAtMost(d, 10)).toBeCloseTo(0.9, 5);
  });
});
