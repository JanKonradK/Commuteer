import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, render, screen } from "@testing-library/react";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  BUS_LIVE_URL,
  type BusDeparture,
  type BusPack,
  busDepartures,
  callPairs,
  groupStops,
  updateAt,
  upcomingBuses,
  withLiveDelays,
} from "../src/lib/buses";
import { loadDepartures } from "../src/lib/departures";
import { api, type BoardTrain, parseMovements, parseXml } from "../src/lib/irishRail";
import { DelayModel, type ModelJson } from "../src/lib/model";
import { expectedTimeS, type Prediction } from "../src/lib/predict";
import { fetchRadarSnapshot, metaForVehicle } from "../src/lib/liveRadar";
import { clearVehicleMemory, setFeedClockSkewMs } from "../src/lib/realWorld";
import { isFixFresh, onResume, recoverOnResume } from "../src/lib/resume";
import { save } from "../src/lib/storage";
import modelJson from "../src/model/delay-model.json";
import { BusCard, BusView, estimateBoard } from "../src/views/BusView";
import { onTimePercent, trainDepartTimes } from "../src/views/TrainView";
import { miniPack, STOP } from "./fixtures/miniPack";

// Count estimator calls (#077/#078) without changing what it computes.
const estimateCalls = vi.hoisted(() => [] as string[]);
vi.mock("../src/lib/realWorld", async (importOriginal) => {
  const m = await importOriginal<typeof import("../src/lib/realWorld")>();
  return {
    ...m,
    estimateRealWorldBus: (opts: Parameters<typeof m.estimateRealWorldBus>[0]) => {
      estimateCalls.push(opts.tripId);
      return m.estimateRealWorldBus(opts);
    },
  };
});
vi.mock("../src/lib/buses", async (importOriginal) => {
  const m = await importOriginal<typeof import("../src/lib/buses")>();
  return { ...m, loadPack: async () => (await import("./fixtures/miniPack")).miniPack };
});

const now = new Date(2026, 9, 28, 9);
const bus: BusDeparture = {
  tripId: "T1", route: "466", headsign: "Cavan", serviceDate: "20261028",
  fromSeq: 1, toSeq: 4, departS: 9 * 3600 - 600, arriveS: 10 * 3600,
  departDelayS: null, arriveDelayS: null, canceled: false,
};

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function feed(trips: object, timestamp = Date.now() / 1000) {
  vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(JSON.stringify({ feed_timestamp: timestamp, trips }))));
}

describe("live buses", () => {
  it("applies stop delays and keeps a late bus after its scheduled departure", async () => {
    feed({ T1: { date: bus.serviceDate, canceled: false, stops: [[1, "A", null, 900, false], [4, "B", 1200, null, false]] } });
    const result = await withLiveDelays([bus]);
    expect(result[0]).toMatchObject({ departDelayS: 900, arriveDelayS: 1200 });
    expect(result[0].departureUpdate).toMatchObject({ source: "stop", stopId: "A", delayS: 900 });
    expect(result[0].arrivalUpdate).toMatchObject({ source: "stop", stopId: "B", delayS: 1200 });
    expect(result[0].feedAt).toBeGreaterThan(0);
    expect(upcomingBuses(result, now)).toHaveLength(1);
    expect(upcomingBuses([bus], now)).toHaveLength(0);
  });

  it("does not apply another service day's update", async () => {
    feed({ T1: { date: "20261027", canceled: true, stops: [[1, "A", 900, 900, false]] } });
    expect(await withLiveDelays([bus])).toEqual([bus]);
  });

  it("preserves cancellations and skipped boarding stops", async () => {
    feed({ T1: { date: bus.serviceDate, canceled: true, stops: [[1, "A", null, null, true]] } });
    expect((await withLiveDelays([bus]))[0]).toMatchObject({ canceled: true, skipped: true });
  });

  it("marks stale feeds instead of presenting old estimates as live (#031)", async () => {
    feed({ T1: { date: bus.serviceDate, canceled: false, stops: [[1, "A", null, 900, false]] } }, Date.now() / 1000 - 301);
    const [d] = await withLiveDelays([bus]);
    expect(d).toMatchObject({ feedStale: true, departDelayS: null, arriveDelayS: null });
  });

  it("marks feeds without a timestamp stale and still throws on HTTP errors", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response('{"trips":{}}')));
    expect((await withLiveDelays([bus]))[0].feedStale).toBe(true);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 503 })));
    await expect(withLiveDelays([bus])).rejects.toThrow("503");
  });

  it("requests every trip in batches of at most 50", async () => {
    feed({ T50: { date: bus.serviceDate, canceled: false, stops: [[1, "A", null, 120, false]] } });
    const result = await withLiveDelays(Array.from({ length: 51 }, (_, i) => ({ ...bus, tripId: `T${i}` })));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(result[50].departDelayS).toBe(120);
  });

  it("uses departure delay after a stop recovers time", () => {
    const live = { date: bus.serviceDate, canceled: false,
      stops: [[8, "LONGFORD", 971, 701, false], [9, "KEENAGH", 671, 671, false]] as [number, string, number | null, number | null, boolean][] };
    expect(updateAt(live, 8, "arrival")).toMatchObject({ delayS: 971, source: "stop" });
    expect(updateAt(live, 8, "departure")).toMatchObject({ delayS: 701, source: "stop" });
    expect(updateAt(live, 10, "arrival")).toEqual({ delayS: 671, source: "carried", stopId: "KEENAGH", sequence: 9 });
    expect(updateAt({ ...live, stops: live.stops.slice(0, 1) }, 10, "arrival")?.delayS).toBe(701);
  });

  it("finds updates by stop sequence, ignoring missing sequences and skipped calls", () => {
    const live = { date: bus.serviceDate, canceled: false,
      stops: [[3, "C", 180, 120, false], [null, "UNKNOWN", 999, 999, false], [2, "B", 500, 500, false], [4, "D", 900, 900, true]] as [number | null, string, number | null, number | null, boolean][] };
    expect(updateAt(live, 5, "arrival")).toMatchObject({ delayS: 120, stopId: "C", source: "carried" });
    expect(updateAt(live, 1, "arrival")).toBeNull();
  });

  it("labels zero-delay upstream predictions as estimates, not confirmed on-time arrivals", async () => {
    feed({ T1: { date: bus.serviceDate, canceled: false, stops: [[1, "A", null, 0, false]] } });
    const [d] = await withLiveDelays([bus]);
    expect(d.departureUpdate?.source).toBe("stop");
    expect(d.arrivalUpdate?.source).toBe("carried");
  });
});

describe("live train times", () => {
  const train: BoardTrain = {
    code: "A701", trainDate: "27 Oct 2026", origin: "Athlone", destination: "Dublin Heuston",
    schDepart: "05:15", expDepart: "05:18", lateMin: 3, dueInMin: 10,
    lastLocation: "", locationType: "O", status: "En Route",
  };
  const from = { code: "ATLNE", name: "Athlone", codes: ["ATLNE"] };
  const to = { code: "HSTON", name: "Dublin Heuston", codes: ["HSTON"] };
  const model = new DelayModel(modelJson as ModelJson);

  beforeEach(() => {
    const movements = parseMovements(parseXml(readFileSync(join(__dirname, "fixtures/movements_A701.xml"), "utf8")))!;
    vi.spyOn(api, "movements").mockResolvedValue({
      ...movements, stops: movements.stops.map((s) => ({ ...s, depDelayMin: null, arrDelayMin: null })),
    });
  });

  it("keeps the operator arrival separate from the model", async () => {
    vi.spyOn(api, "board").mockImplementation(async (code) => code === "ATLNE" ? [train] : [{ ...train, expArrival: "07:03" }]);
    const result = await loadDepartures(model, from, to);
    expect(result.predictions[0].liveArrivalS).toBe(7 * 3600 + 180);
    expect(result.predictions[0].arrivalDelay).toHaveLength(3);
  });

  it("falls back to the model if the destination board fails", async () => {
    vi.spyOn(api, "board").mockImplementation(async (code) => {
      if (code === "ATLNE") return [train];
      throw new Error("Offline");
    });
    const result = await loadDepartures(model, from, to);
    expect(result.predictions).toHaveLength(1);
    expect(result.predictions[0].liveArrivalS).toBeNull();
    expect(result.arrivalBoardUnavailable).toBe(true);
  });

  it("does not call a timetable-only arrival live", async () => {
    vi.spyOn(api, "board").mockImplementation(async (code) => code === "ATLNE" ? [train] : [{ ...train, status: "No Information", expArrival: "06:53" }]);
    expect((await loadDepartures(model, from, to)).predictions[0].liveArrivalS).toBeNull();
  });

  it("matches the service date, not just the train code", async () => {
    vi.spyOn(api, "board").mockImplementation(async (code) => code === "ATLNE" ? [train] : [{ ...train, trainDate: "26 Oct 2026", expArrival: "07:03" }]);
    expect((await loadDepartures(model, from, to)).predictions[0].liveArrivalS).toBeNull();
  });

  it("aligns expected times at midnight and rejects absent clock values", () => {
    expect(expectedTimeS("00:05", 23 * 3600 + 58 * 60)).toBe(86400 + 300);
    expect(expectedTimeS("23:58", 86400 + 300)).toBe(23 * 3600 + 58 * 60);
    expect(expectedTimeS("00:00", 3600)).toBeNull();
    expect(expectedTimeS("25:10", 3600)).toBeNull();
  });
});

// ---------------------------------------------------------------------------------
// M1 radar / feed regression suite (#014, #015, #023, #027-#035, #077, #078)

const at = (h: number, m: number, s = 0, day = 28) => new Date(2026, 9, day, h, m, s);
const EMPTY_RAIL_XML = '<?xml version="1.0" encoding="utf-8"?><ArrayOfObjTrainPositions xmlns="http://api.irishrail.ie/realtime/"/>';

interface FeedBody { feed_timestamp?: number; trips?: object; vehicles?: object }
/** Serve `body()` to live-bus requests and an empty rail board to Irish Rail requests. */
function radarFeed(body: () => FeedBody | null) {
  vi.stubGlobal("fetch", vi.fn().mockImplementation(async (input: string) => {
    if (!String(input).startsWith(BUS_LIVE_URL)) return new Response(EMPTY_RAIL_XML, { status: 200 });
    const b = body();
    return b ? new Response(JSON.stringify({ trips: {}, vehicles: {}, ...b })) : new Response("", { status: 503 });
  }));
}
const stopAt = (i: number) => ({ lat: miniPack.stops[i][2], lon: miniPack.stops[i][3] });
const between = (a: number, b: number, f: number) => ({
  lat: stopAt(a).lat + f * (stopAt(b).lat - stopAt(a).lat),
  lon: stopAt(a).lon + f * (stopAt(b).lon - stopAt(a).lon),
});

describe("M1 live radar", () => {
  beforeEach(() => {
    clearVehicleMemory();
    setFeedClockSkewMs(0);
    estimateCalls.length = 0;
  });

  it("#015 corrects GPS ages for a phone clock 2 min fast", async () => {
    const trueNow = at(7, 10).getTime();
    radarFeed(() => ({
      feed_timestamp: trueNow / 1000,
      vehicles: { A1_420: { date: "20261028", ...stopAt(STOP.irishtown), t: trueNow / 1000 - 20, bearing: 0, seq: 3 } },
    }));
    const radar = await fetchRadarSnapshot({ pack: miniPack, now: new Date(trueNow + 120_000) });
    const b = radar.buses.find((x) => x.tripId === "A1_420")!;
    expect(b.hasGps).toBe(true);
    expect(b.gpsAgeS).toBe(20);
  });

  it("#027 rejects a fix from the previous block and keeps the old position after a teleport", async () => {
    let now = at(7, 12);
    let vehicles: object = {
      A1_450: { date: "20261028", ...stopAt(STOP.churchSt), t: now.getTime() / 1000 - 10, bearing: 0 }, // starts 07:30
      A1_420: { date: "20261028", ...stopAt(STOP.irishtown), t: now.getTime() / 1000 - 5, bearing: 0, seq: 3 },
    };
    radarFeed(() => ({ feed_timestamp: now.getTime() / 1000, vehicles }));
    const first = await fetchRadarSnapshot({ pack: miniPack, now });
    expect(first.buses.find((b) => b.tripId === "A1_450")?.hasGps ?? false).toBe(false);
    const before = first.buses.find((b) => b.tripId === "A1_420")!;
    expect(before.hasGps).toBe(true);

    now = new Date(now.getTime() + 20_000);
    vehicles = { A1_420: { date: "20261028", lat: stopAt(STOP.irishtown).lat + 3000 / 111_195, lon: stopAt(STOP.irishtown).lon, t: now.getTime() / 1000 - 5, bearing: 0, seq: 3 } };
    const second = await fetchRadarSnapshot({ pack: miniPack, now });
    const after = second.buses.find((b) => b.tripId === "A1_420")!;
    expect([after.lat, after.lon]).toEqual([before.lat, before.lon]);
  });

  it("#028 keeps a cancelled A1 with the flag; drops a cancelled regional bus", async () => {
    radarFeed(() => ({
      feed_timestamp: at(7, 45).getTime() / 1000,
      trips: {
        A1_450: { date: "20261028", canceled: true, stops: [] },
        "466_460": { date: "20261028", canceled: true, stops: [] },
      },
    }));
    const radar = await fetchRadarSnapshot({ pack: miniPack, now: at(7, 45) });
    expect(radar.buses.find((b) => b.tripId === "A1_450")).toMatchObject({ canceled: true, hasGps: false });
    expect(radar.buses.find((b) => b.tripId === "466_460")).toBeUndefined();
  });

  it("#029 a yesterday-dated bbox vehicle gets day offset -1", () => {
    const meta = metaForVehicle(miniPack, "466_1060", "20261027", "2026-10-28")!;
    expect(meta).toMatchObject({ dayOffset: -1, serviceDate: "20261027", startMin: 1060 - 1440 });
    expect(metaForVehicle(miniPack, "466_1060", null, "2026-10-28")!.dayOffset).toBe(0);
  });

  it("#030 shows a town bus without GPS only from 10 min before its start", async () => {
    radarFeed(() => null);
    const early = await fetchRadarSnapshot({ pack: miniPack, now: at(6, 45) });
    expect(early.buses.find((b) => b.tripId === "A1_420")).toBeUndefined();
    const soon = await fetchRadarSnapshot({ pack: miniPack, now: at(6, 52) });
    expect(soon.buses.find((b) => b.tripId === "A1_420")).toBeDefined();
  });

  it("#018 places yesterday's 23:40 trip at 00:10", async () => {
    radarFeed(() => null);
    const radar = await fetchRadarSnapshot({ pack: miniPack, now: at(0, 10, 0, 29) });
    const b = radar.buses.find((x) => x.tripId === "466_1420")!;
    expect(b).toBeDefined();
    expect(b.serviceDate).toBe("20261028");
    const bally = stopAt(STOP.ballymahon);
    expect(Math.abs(b.lat - bally.lat)).toBeLessThan(0.001);
  });

  it("#014/#077 a single slow bus does not grow its own delay; one estimate per bus", async () => {
    let now = at(11, 10);
    let f = 0.3;
    radarFeed(() => ({
      feed_timestamp: now.getTime() / 1000,
      vehicles: { A1_660: { date: "20261028", ...between(STOP.churchSt, STOP.irishtown, f), t: now.getTime() / 1000, bearing: 0, seq: 3, status: 2 } },
    }));
    const penalties: number[] = [];
    for (let i = 0; i < 3; i++) {
      estimateCalls.length = 0;
      const radar = await fetchRadarSnapshot({ pack: miniPack, now });
      const b = radar.buses.find((x) => x.tripId === "A1_660")!;
      expect(b.hasGps).toBe(true);
      penalties.push(b.estimate.delayS - b.estimate.currentDelayS);
      // #077: exactly one estimate per bus considered in this snapshot.
      expect(new Set(estimateCalls).size).toBe(estimateCalls.length);
      for (const bb of radar.buses) expect(estimateCalls.filter((t) => t === bb.tripId)).toHaveLength(1);
      now = new Date(now.getTime() + 30_000);
      f += 0.04; // ~3 km/h: crawling
    }
    // Only the (lead-shrinking) crawl penalty: no self-made traffic zone on top.
    expect(penalties[2]).toBeLessThanOrEqual(penalties[1]);
    expect(penalties[2]).toBeLessThanOrEqual(240);
  });

  it("#034 carries skipped stops and skips them for the next stop", async () => {
    radarFeed(() => ({
      feed_timestamp: at(7, 1).getTime() / 1000,
      trips: { A1_420: { date: "20261028", canceled: false, stops: [[2, "MP0004", null, null, true]] } },
    }));
    const radar = await fetchRadarSnapshot({ pack: miniPack, now: at(7, 1) });
    const b = radar.buses.find((x) => x.tripId === "A1_420")!;
    expect(b.skippedSeqs).toEqual([2]);
    expect(b.nextStopName).toBe("Irishtown");
  });
});

describe("M1 live boards", () => {
  beforeEach(() => {
    clearVehicleMemory();
    setFeedClockSkewMs(0);
    estimateCalls.length = 0;
  });

  it("#031 a stale feed keeps a fresh vehicle", async () => {
    const nowS = Date.now() / 1000;
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(JSON.stringify({
      feed_timestamp: nowS - 400,
      trips: { T1: { date: bus.serviceDate, canceled: false, stops: [[1, "A", 600, 600, false]] } },
      vehicles: {
        T1: { date: bus.serviceDate, lat: 53.4, lon: -7.9, t: nowS - 10, bearing: null },
        T2: { date: bus.serviceDate, lat: 53.4, lon: -7.9, t: nowS - 900, bearing: null },
      },
    }))));
    const [d1, d2] = await withLiveDelays([bus, { ...bus, tripId: "T2" }]);
    expect(d1).toMatchObject({ feedStale: true, departDelayS: null });
    expect(d1.vehicle?.lat).toBe(53.4);
    expect(d2.feedStale).toBe(true);
    expect(d2.vehicle).toBeUndefined();
  });

  it("#032 runs batches of 50 with at most 3 in flight", async () => {
    let inFlight = 0;
    let peak = 0;
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight--;
      return new Response(JSON.stringify({ feed_timestamp: Date.now() / 1000, trips: {} }));
    }));
    const t0 = performance.now();
    await withLiveDelays(Array.from({ length: 320 }, (_, i) => ({ ...bus, tripId: `T${i}` })));
    expect(fetch).toHaveBeenCalledTimes(7);
    expect(peak).toBe(3);
    // 7 batches at 3 wide = 3 waves, not 7 sequential round trips.
    expect(performance.now() - t0).toBeLessThan(7 * 15);
  });

  it("#033 lists boarding at a loop terminus on its second pass", () => {
    const pack: BusPack = {
      ...miniPack,
      trips: [
        ...miniPack.trips,
        ["A1X", 0, 0, "TUS Athlone", [
          [STOP.athloneStnN, 1, 600, 600], [STOP.churchSt, 2, 604, 604], [STOP.goldenIsland, 3, 610, 610],
          [STOP.athloneStnN, 4, 620, 621], [STOP.tus, 5, 630, 630],
        ]],
      ],
    };
    const groups = groupStops(pack);
    const stn = groups.find((g) => g.name === "Athlone Stn")!;
    const tus = groups.find((g) => g.name === "TUS Athlone")!;
    const deps = busDepartures(pack, stn, tus, at(10, 15), 60, 2).filter((d) => d.tripId === "A1X");
    expect(deps).toHaveLength(1);
    expect(deps[0]).toMatchObject({ fromSeq: 4, toSeq: 5, departS: 621 * 60 });
    expect(callPairs(pack.trips.at(-1)![4], new Set(stn.stops), new Set(tus.stops))).toEqual([[3, 4]]);
  });

  it("#078 BusCard never estimates during render or on a clock tick", () => {
    vi.useFakeTimers({ now: at(7, 30) });
    try {
      const d = busDepartures(miniPack, groupStops(miniPack).find((g) => g.name === "Athlone Stn")!,
        groupStops(miniPack).find((g) => g.name === "Ballymahon")!, new Date(), 60, 2)[0];
      const [row] = estimateBoard(miniPack, [d], new Date());
      expect(estimateCalls).toHaveLength(1);
      estimateCalls.length = 0;
      renderToStaticMarkup(h(BusCard, { d: row.d, est: row.est, pack: miniPack }));
      render(h("ul", null, h(BusCard, { d: row.d, est: row.est, pack: miniPack })));
      act(() => { vi.advanceTimersByTime(65_000); });
      expect(estimateCalls).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("#031 BusView says live times are delayed, keeping the board", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: at(7, 30) });
    try {
      save("busCommute", { from: "MP0001", to: "MP0010" });
      vi.stubGlobal("fetch", vi.fn().mockImplementation(async () =>
        new Response(JSON.stringify({ feed_timestamp: Date.now() / 1000 - 400, trips: {} }))));
      render(h(BusView));
      expect(await screen.findByText("Live times delayed")).toBeInTheDocument();
      expect(screen.queryByText(/showing timetable/)).toBeNull();
      expect(screen.getAllByText("466").length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("#023 trains after midnight", () => {
  const p = (schDepart: string, expDepart: string, lateMin = 0) => ({
    train: { code: "A1", trainDate: "", origin: "", destination: "", schDepart, expDepart, lateMin, dueInMin: 0, lastLocation: "", locationType: "O" },
  }) as unknown as Prediction;

  it("a 00:05 train viewed at 23:55 is 10 min away", () => {
    const nowS = 23 * 3600 + 55 * 60;
    const t = trainDepartTimes(p("00:05", "00:07"), nowS);
    expect(t.scheduledS).toBe(86_400 + 300);
    expect(t.departS).toBe(86_400 + 420);
    expect(t.departS - nowS).toBeGreaterThan(0);
  });
  it("a 23:58 train viewed at 00:02 is 4 min ago, expected later", () => {
    const t = trainDepartTimes(p("23:58", "00:10"), 120);
    expect(t.scheduledS).toBe(-120);
    expect(t.departS).toBe(600);
  });
});

describe("train on-time chance shown", () => {
  it("never reads 100% or 0%: the model caps its odds at 5–95%", () => {
    expect(onTimePercent(0.95)).toBe(90);
    expect(onTimePercent(0.84)).toBe(80);
    expect(onTimePercent(0.5)).toBe(50);
    expect(onTimePercent(0.05)).toBe(10);
    expect(onTimePercent(0)).toBe(10);
    expect(onTimePercent(1)).toBe(90);
  });
});

describe("#035 resume", () => {
  const fix = (ageMs: number, now: number) => ({ latitude: 53.4, longitude: -7.9, accuracy: 10, timestamp: now - ageMs });

  it("isFixFresh uses a 45 s limit", () => {
    const now = Date.now();
    expect(isFixFresh(fix(44_000, now), 45_000, now)).toBe(true);
    expect(isFixFresh(fix(46_000, now), 45_000, now)).toBe(false);
    expect(isFixFresh(null)).toBe(false);
  });

  it("resume after 10 min: stale dot hidden, immediate refresh and one high-accuracy fix", async () => {
    vi.useFakeTimers({ now: at(9, 0) });
    try {
      const vis = (v: "hidden" | "visible") => {
        Object.defineProperty(document, "visibilityState", { value: v, configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
      };
      let shown: ReturnType<typeof fix> | null = fix(0, Date.now());
      const locating: boolean[] = [];
      const refresh = vi.fn();
      const locate = vi.fn(async (o: { timeout: number; maximumAge: number; enableHighAccuracy: boolean }) => {
        expect(o).toEqual({ timeout: 10_000, maximumAge: 0, enableHighAccuracy: true });
        expect(shown).toBeNull(); // the old dot is gone while locating
        return fix(0, Date.now());
      });
      const hiddenFor: number[] = [];
      const stop = onResume((ms) => {
        hiddenFor.push(ms);
        void recoverOnResume({ getFix: () => shown, setFix: (f) => { shown = f; }, setLocating: (on) => locating.push(on), locate, refresh });
      });
      vis("hidden");
      vi.advanceTimersByTime(10 * 60_000);
      vis("visible");
      expect(hiddenFor).toEqual([10 * 60_000]);
      expect(refresh).toHaveBeenCalledTimes(1); // immediately, not after the next poll
      await vi.runAllTimersAsync();
      expect(locate).toHaveBeenCalledTimes(1);
      expect(locating).toEqual([true, false]);
      expect(isFixFresh(shown)).toBe(true);
      stop();
    } finally {
      vi.useRealTimers();
      Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    }
  });
});
