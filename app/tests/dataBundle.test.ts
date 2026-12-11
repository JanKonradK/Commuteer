// M2 client: data bundle (#087/#089), period bands (#083), segment placement (#090), vehicle
// feed time (#091), one request per poll (#093), bbox (#094), pack expiry grace (#096),
// conditional requests (#100) and pack format /2 types (#106).
import { BUS_LIVE_URL, busDepartures, type BusPack, groupStops, loadPack, packDaysLeft, packExpiryStatus, routeColor, servicePackDay } from "../src/lib/buses";
import { bandPeriod, type BandBucket, type BusBands, delayDist, quantile } from "../src/lib/busOdds";
import {
  checkDataBundleUpdate,
  type DataManifest,
  loadActivePack,
  loadBands,
  loadSegments,
  memoryBundleStore,
  resetDataBundle,
  setBundleStore,
} from "../src/lib/dataBundle";
import { resetFlags, setFlag } from "../src/lib/flags";
import { fetchRadarSnapshot, radarBbox, radarTransportState, resetRadarTransport } from "../src/lib/liveRadar";
import { packIndex } from "../src/lib/packIndex";
import { clearVehicleMemory, estimatePositionOnRoute, type ScheduledTripStop, setFeedClockSkewMs } from "../src/lib/realWorld";
import type { SegmentsTable } from "../src/lib/segments";
import { miniPack, STOP } from "./fixtures/miniPack";

const at = (h: number, m: number, day = 28) => new Date(2026, 9, day, h, m);
const EMPTY_RAIL_XML = '<?xml version="1.0" encoding="utf-8"?><ArrayOfObjTrainPositions xmlns="http://api.irishrail.ie/realtime/"/>';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  resetFlags();
});

// ---- #083 period bands ---------------------------------------------------------------------

const bucket = (shift: number): BandBucket[] => [{ maxLeadMin: null, live: [-1, 0, 1].map((x) => x + shift), timetable: [0, 1, 2].map((x) => x + shift), n: 500 }];

const bandsV2: BusBands = {
  format: "commuteer-bus-bands/2", generated: "2026-12-01T00:00:00Z", days: 28, rows: 10_000,
  probs: [0.1, 0.5, 0.9],
  buckets: bucket(0),
  periods: { pm_peak: bucket(3), midday: bucket(0.5) },
  routes: { A1: { all: bucket(1), pm_peak: bucket(6), midday: bucket(1) }, "466": { all: bucket(2) } },
};

describe("#083 time-of-day bands", () => {
  it("maps Dublin wall-clock time to the five periods", () => {
    expect(bandPeriod(at(8, 0))).toBe("am_peak");
    expect(bandPeriod(at(12, 0))).toBe("midday");
    expect(bandPeriod(at(17, 0))).toBe("pm_peak");
    expect(bandPeriod(at(21, 0))).toBe("evening");
    expect(bandPeriod(new Date(2026, 9, 31, 12))).toBe("weekend"); // Saturday
  });

  it("same route and lead differ between pm_peak and midday", () => {
    const pm = delayDist(bandsV2, { route: "A1", leadMin: 5, liveDelayMin: null, scheduledAt: at(17, 30) });
    const mid = delayDist(bandsV2, { route: "A1", leadMin: 5, liveDelayMin: null, scheduledAt: at(12, 0) });
    expect(quantile(pm, 0.5)).toBe(7);
    expect(quantile(mid, 0.5)).toBe(2);
  });

  it("falls back route[period] -> route.all -> global[period] -> global", () => {
    expect(quantile(delayDist(bandsV2, { route: "466", leadMin: 5, liveDelayMin: null, period: "pm_peak" }), 0.5)).toBe(3); // 466.all
    expect(quantile(delayDist(bandsV2, { route: "999", leadMin: 5, liveDelayMin: null, period: "pm_peak" }), 0.5)).toBe(4); // global pm_peak
    expect(quantile(delayDist(bandsV2, { route: "999", leadMin: 5, liveDelayMin: null, period: "evening" }), 0.5)).toBe(1); // global
    expect(quantile(delayDist(bandsV2, { route: "A1", leadMin: 5, liveDelayMin: null }), 0.5)).toBe(2); // no period -> A1.all
  });

  it("still reads format /1 (route -> BandBucket[])", () => {
    const v1: BusBands = { ...bandsV2, format: "commuteer-bus-bands/1", periods: undefined, routes: { A1: bucket(5) } };
    expect(quantile(delayDist(v1, { route: "A1", leadMin: 5, liveDelayMin: null, period: "pm_peak" }), 0.5)).toBe(6);
  });
});

// ---- #087 / #089 data bundle ----------------------------------------------------------------

const newPack: BusPack = { ...miniPack, format: "commuteer-bus-pack/2", start: "2027-01-01", days: 200 };
const segments: SegmentsTable = { format: "commuteer-bus-segments/1", generated: "2026-12-01", routes: { A1: { "MP0001>MP0004": { all: [120, 150, 20, 30, 40] } } } };
const manifest = (v: string): DataManifest => ({ pack: { version: `p${v}` }, bands: { version: `b${v}` }, segments: { version: `s${v}` } });

function bundleFetch(v = "1") {
  const calls: string[] = [];
  const f = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    const u = new URL(url);
    const part = u.searchParams.get("data");
    const body =
      part === "manifest" ? manifest(v) : part === "pack" ? newPack : part === "bands" ? { ...bandsV2, generated: v } : part === "segments" ? segments : null;
    return body ? new Response(JSON.stringify(body), { status: 200, headers: { etag: `"${part}-${v}"` } }) : new Response("", { status: 404 });
  });
  return { f: f as unknown as typeof fetch, calls };
}

describe("#087/#089 versioned data bundle", () => {
  beforeEach(async () => {
    await resetDataBundle();
    setBundleStore(memoryBundleStore());
  });
  afterAll(async () => {
    await resetDataBundle();
    setBundleStore(null);
  });

  it("does nothing while flag dataBundle is off", async () => {
    const { f, calls } = bundleFetch();
    expect(await checkDataBundleUpdate({ fetchImpl: f })).toMatchObject({ checked: false, reason: "flag-off" });
    expect(calls).toHaveLength(0);
  });

  it("offline -> bundled pack, bands and no segments", async () => {
    setFlag("dataBundle", true);
    const f = vi.fn().mockRejectedValue(new Error("offline")) as unknown as typeof fetch;
    expect(await checkDataBundleUpdate({ fetchImpl: f })).toMatchObject({ checked: false, reason: "offline" });
    const pack = await loadActivePack();
    expect(pack.format).toMatch(/^commuteer-bus-pack\/[12]$/);
    expect((await loadBands()).format).toMatch(/^commuteer-bus-bands\//);
    expect(await loadSegments()).toBeNull();
  });

  it("downloads changed parts, swaps the pack atomically and packIndex invalidates", async () => {
    setFlag("dataBundle", true);
    const bundled = await loadPack();
    const oldIndex = packIndex(bundled);
    const { f, calls } = bundleFetch("1");
    const res = await checkDataBundleUpdate({ fetchImpl: f, now: 1_000 });
    expect(res).toEqual({ checked: true, updated: ["pack", "bands", "segments"] });
    expect(calls.filter((u) => u.includes("data=pack&v=p1"))).toHaveLength(1);
    const swapped = await loadPack();
    expect(swapped).not.toBe(bundled);
    expect(swapped.start).toBe("2027-01-01");
    expect(packIndex(swapped)).not.toBe(oldIndex);
    expect((await loadBands()).generated).toBe("1");
    expect(await loadSegments()).toEqual(segments);
  });

  it("checks at most once a day, then only downloads parts whose version changed", async () => {
    setFlag("dataBundle", true);
    const first = bundleFetch("1");
    await checkDataBundleUpdate({ fetchImpl: first.f, now: 1_000 });
    const again = bundleFetch("1");
    expect(await checkDataBundleUpdate({ fetchImpl: again.f, now: 2_000 })).toMatchObject({ checked: false, reason: "recent" });
    expect(again.calls).toHaveLength(0);
    // Next day, same versions: manifest only.
    const sameNextDay = bundleFetch("1");
    expect(await checkDataBundleUpdate({ fetchImpl: sameNextDay.f, now: 1_000 + 25 * 3_600_000 })).toEqual({ checked: true, updated: [] });
    expect(sameNextDay.calls.every((u) => u.includes("data=manifest"))).toBe(true);
  });

  it("stores downloads so a later offline launch uses them", async () => {
    setFlag("dataBundle", true);
    const store = memoryBundleStore();
    setBundleStore(store);
    await checkDataBundleUpdate({ fetchImpl: bundleFetch("7").f, now: 1_000 });
    expect((await store.get("segments"))?.version).toBe("s7");
    await resetDataBundle(); // a fresh launch: memory gone, store kept
    expect((await loadActivePack()).start).toBe("2027-01-01");
    expect((await loadBands()).generated).toBe("7");
  });

  it("rejects an invalid part and keeps the bundled copy", async () => {
    setFlag("dataBundle", true);
    const f = vi.fn(async (input: RequestInfo | URL) => {
      const part = new URL(String(input)).searchParams.get("data");
      return new Response(JSON.stringify(part === "manifest" ? { pack: { version: "bad" } } : { format: "nope" }));
    }) as unknown as typeof fetch;
    expect((await checkDataBundleUpdate({ fetchImpl: f, now: 1 })).updated).toEqual([]);
    expect((await loadActivePack()).format).toMatch(/^commuteer-bus-pack\/[12]$/);
  });
});

// ---- #090 segment times for no-GPS placement ------------------------------------------------

describe("#090 empirical segment placement", () => {
  // A -> B is timetabled 10 min but really takes 4 (padding); B -> C 10 min, really 10.
  const stops: ScheduledTripStop[] = [
    { stopIndex: 0, stopId: "A", name: "A", seq: 1, lat: 53.42, lon: -7.95, arriveMin: 600, departMin: 600 },
    { stopIndex: 1, stopId: "B", name: "B", seq: 2, lat: 53.43, lon: -7.95, arriveMin: 610, departMin: 610 },
    { stopIndex: 2, stopId: "C", name: "C", seq: 3, lat: 53.44, lon: -7.95, arriveMin: 620, departMin: 620 },
  ];
  const table: SegmentsTable = {
    format: "commuteer-bus-segments/1", generated: "",
    routes: { X: { "A>B": { all: [240, 300, null, 25, 50] }, "B>C": { all: [600, 660, 30, 12, 50] } } },
  };

  it("passes the padded stop earlier than linear interpolation", () => {
    const nowS = 600 * 60 + 5 * 60; // 5 min after departure, on time
    const linear = estimatePositionOnRoute(stops, nowS, 0, { segments: null })!;
    const empirical = estimatePositionOnRoute(stops, nowS, 0, { route: "X", segments: table })!;
    expect(linear.segmentIndex).toBe(0);
    expect(linear.progress).toBeCloseTo(0.25, 2);
    expect(empirical.segmentIndex).toBe(1); // already beyond B
    expect(empirical.distanceAlongRouteM).toBeGreaterThan(linear.distanceAlongRouteM);
  });

  it("is unchanged without a table or a route", () => {
    const nowS = 605 * 60;
    expect(estimatePositionOnRoute(stops, nowS, 0, { segments: table })).toEqual(estimatePositionOnRoute(stops, nowS, 0, { segments: null }));
  });
});

// ---- Radar transport: #091, #093, #094, #100 ------------------------------------------------

const stopAt = (i: number) => ({ lat: miniPack.stops[i][2], lon: miniPack.stops[i][3] });

describe("radar transport", () => {
  beforeEach(() => {
    resetRadarTransport();
    clearVehicleMemory();
    setFeedClockSkewMs(0);
  });

  function serve(handler: (url: URL, init?: RequestInit) => Response) {
    const urls: string[] = [];
    const inits: (RequestInit | undefined)[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.startsWith(BUS_LIVE_URL)) return new Response(EMPTY_RAIL_XML);
      urls.push(url);
      inits.push(init);
      return handler(new URL(url), init);
    }));
    return { urls, inits };
  }

  it("#094 radarBbox expands 35% per side and clamps the span", () => {
    const [s, w, n, e] = radarBbox([53.4, -8.0, 53.5, -7.9]);
    expect(n - s).toBeCloseTo(0.17, 6);
    expect(e - w).toBeCloseTo(0.17, 6);
    expect((s + n) / 2).toBeCloseTo(53.45, 6);
    const tiny = radarBbox([53.42, -7.94, 53.421, -7.939]);
    expect(tiny[2] - tiny[0]).toBeCloseTo(0.12, 6);
    const huge = radarBbox({ getSouth: () => 52, getWest: () => -10, getNorth: () => 55, getEast: () => -6 });
    expect(huge[2] - huge[0]).toBeCloseTo(1.6, 6);
    expect(huge[3] - huge[1]).toBeCloseTo(1.6, 6);
  });

  it("#091 a VehiclePositions feed > 5 min old means no live GPS", async () => {
    const now = at(7, 10);
    const t = now.getTime() / 1000;
    const vehicle = { date: "20261028", ...stopAt(STOP.irishtown), t: t - 10, bearing: 0, seq: 3 };
    serve(() => new Response(JSON.stringify({ feed_timestamp: t, vehicles_timestamp: t - 6 * 60, trips: {}, vehicles: { A1_420: vehicle } })));
    const stale = await fetchRadarSnapshot({ pack: miniPack, now });
    expect(stale.vehiclesStale).toBe(true);
    expect(stale.buses.find((b) => b.tripId === "A1_420")?.hasGps ?? false).toBe(false);
    expect(stale.busCountLiveGps).toBe(0);

    resetRadarTransport();
    clearVehicleMemory();
    serve(() => new Response(JSON.stringify({ feed_timestamp: t, vehicles_timestamp: t - 30, trips: {}, vehicles: { A1_420: vehicle } })));
    const fresh = await fetchRadarSnapshot({ pack: miniPack, now });
    expect(fresh.vehiclesStale).toBe(false);
    expect(fresh.buses.find((b) => b.tripId === "A1_420")!.hasGps).toBe(true);
  });

  it("#093 exactly one request per poll: bbox + pinned + A1/A2 without GPS", async () => {
    const now = at(7, 10);
    const { urls } = serve(() => new Response(JSON.stringify({ feed_timestamp: now.getTime() / 1000, trips: {}, vehicles: {} })));
    await fetchRadarSnapshot({ pack: miniPack, now, trips: ["466_460"] });
    await fetchRadarSnapshot({ pack: miniPack, now, trips: ["466_460"] });
    expect(urls).toHaveLength(2);
    const u = new URL(urls[0]);
    expect(u.searchParams.get("bbox")).toBeTruthy();
    const trips = u.searchParams.get("trips")!.split(",");
    expect(trips[0]).toBe("466_460");
    expect(trips).toContain("A1_420"); // running A1 with no GPS yet
    expect(radarTransportState().bboxSupported).toBe(true);
  });

  it("#093 a 400 to bbox switches to ?trips= from the next poll, never both in one poll", async () => {
    const now = at(7, 10);
    const { urls } = serve((u) =>
      u.searchParams.has("bbox")
        ? new Response("{}", { status: 400 })
        : new Response(JSON.stringify({ feed_timestamp: now.getTime() / 1000, trips: {}, vehicles: {} })),
    );
    const first = await fetchRadarSnapshot({ pack: miniPack, now });
    expect(urls).toHaveLength(1);
    expect(first.liveBusAvailable).toBe(false);
    expect(radarTransportState().bboxSupported).toBe(false);
    await fetchRadarSnapshot({ pack: miniPack, now });
    expect(urls.slice(1).every((x) => !x.includes("bbox=") && x.includes("trips="))).toBe(true);
  });

  it("#100 sends If-None-Match and reuses the previous payload on 304", async () => {
    const now = at(7, 10);
    const t = now.getTime() / 1000;
    const body = { feed_timestamp: t, trips: {}, vehicles: { A1_420: { date: "20261028", ...stopAt(STOP.irishtown), t: t - 5, bearing: 0, seq: 3 } } };
    let jsonParses = 0;
    const { inits } = serve((_u, init) => {
      const h = new Headers(init?.headers);
      if (h.get("If-None-Match") === '"v1"') return new Response(null, { status: 304, headers: { etag: '"v1"' } });
      const res = new Response(JSON.stringify(body), { status: 200, headers: { etag: '"v1"' } });
      const orig = res.json.bind(res);
      res.json = () => {
        jsonParses++;
        return orig();
      };
      return res;
    });
    // Poll 1 names A1_420 (no GPS yet); from poll 2 on it arrives via the bbox, so polls 2
    // and 3 are the same URL and the third revalidates.
    await fetchRadarSnapshot({ pack: miniPack, now, bbox: [53.3, -8.1, 53.5, -7.8] });
    const a = await fetchRadarSnapshot({ pack: miniPack, now, bbox: [53.3, -8.1, 53.5, -7.8] });
    const b = await fetchRadarSnapshot({ pack: miniPack, now, bbox: [53.3, -8.1, 53.5, -7.8] });
    expect(new Headers(inits[1]?.headers).get("If-None-Match")).toBeNull();
    expect(new Headers(inits[2]?.headers).get("If-None-Match")).toBe('"v1"');
    expect(jsonParses).toBe(2);
    expect(a.buses.find((x) => x.tripId === "A1_420")!.hasGps).toBe(true);
    expect(b.buses.find((x) => x.tripId === "A1_420")!.hasGps).toBe(true);
    expect(b.feedAt).toBe(a.feedAt);
  });
});

// ---- #096 pack expiry grace ----------------------------------------------------------------

describe("#096 pack expiry grace", () => {
  const end = new Date(2026, 10, 8, 12); // Sun 8 Nov: the last pack day (14 days from Mon 26 Oct)

  it("counts days left and warns within 14 days", () => {
    expect(packDaysLeft(miniPack, new Date(2026, 9, 26, 12))).toBe(14);
    expect(packDaysLeft(miniPack, end)).toBe(1);
    expect(packExpiryStatus(miniPack, end)).toEqual({ daysLeft: 1, warn: true, expired: false });
    expect(packExpiryStatus(miniPack, new Date(2026, 10, 9, 12)).expired).toBe(true);
  });

  it("maps past-expiry days to the same weekday of the last valid week", () => {
    expect(servicePackDay(miniPack, 13)).toEqual({ idx: 13, projected: false });
    expect(servicePackDay(miniPack, 14)).toEqual({ idx: 7, projected: true }); // Mon 9 Nov -> Mon 2 Nov
    expect(servicePackDay(miniPack, 20)).toEqual({ idx: 13, projected: true });
    expect(servicePackDay(miniPack, -1)).toBeNull();
  });

  it("the day after expiry returns departures marked projected", () => {
    const groups = groupStops(miniPack);
    const from = groups.find((g) => g.name === "Monksland")!;
    const to = groups.find((g) => g.name === "TUS Athlone")!;
    const after = busDepartures(miniPack, from, to, new Date(2026, 10, 9, 7, 0), 120);
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((d) => d.projected === true)).toBe(true);
    const before = busDepartures(miniPack, from, to, new Date(2026, 10, 2, 7, 0), 120);
    expect(before.some((d) => d.projected)).toBe(false);
  });
});

// ---- #106 / #109 pack format /2 -------------------------------------------------------------

describe("#106/#109 pack /2 fields", () => {
  it("a /2 pack with route colours, shapeIdx and distM still runs through /1 code paths", () => {
    const v2: BusPack = {
      ...miniPack,
      format: "commuteer-bus-pack/2",
      routes: miniPack.routes.map((r, i) => (i === 2 ? [r[0], r[1], r[2], "2E7D32", "FFFFFF"] : [r[0], r[1], r[2], "", ""])),
      trips: miniPack.trips.map((t) => [t[0], t[1], t[2], t[3], t[4].map((c, k) => [c[0], c[1], c[2], c[3], k * 500]), 0]),
    };
    const groups = groupStops(v2);
    const from = groups.find((g) => g.name === "Monksland")!;
    const to = groups.find((g) => g.name === "TUS Athlone")!;
    expect(busDepartures(v2, from, to, at(7, 0), 120).length).toBe(busDepartures(miniPack, from, to, at(7, 0), 120).length);
    expect(routeColor(v2, "A1")).toBe("#38D6F5");
    expect(routeColor(v2, "A2")).toBe("#8FA2FF");
  });
});
