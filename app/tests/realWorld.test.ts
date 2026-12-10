// M1 estimator regression suite (#011, #015-#019, #024-#027, #079).

import { type BusBands, quantile } from "../src/lib/busOdds";
import type { BusPack, BusVehicle } from "../src/lib/buses";
import { MOVEMENTS_CACHE_MAX, movementsCache } from "../src/lib/irishRail";
import { LruCache } from "../src/lib/lru";
import { chanceWithin } from "../src/lib/model";
import { memoSize, SCHEDULE_CACHE_MAX, tripStopSchedule as packSchedule } from "../src/lib/packIndex";
import { fetchWalkRoute, WALK_CACHE_MAX, walkCache, walkLimiter } from "../src/lib/places";
import {
  acceptFix,
  clearVehicleMemory,
  estimatePositionOnRoute,
  estimateRealWorldBus,
  feedClockSkew,
  haversineM,
  observeVehicleSpeed,
  projectGpsToRoute,
  pruneVehicleMemory,
  type ScheduledTripStop,
  setFeedClockSkewMs,
  tripFixWindow,
  tripStopSchedule,
  vehicleMemorySize,
  withTraffic,
} from "../src/lib/realWorld";
import { serviceSeconds } from "../src/lib/serviceClock";
import { LATE_466_TRIP, miniPack, STOP } from "./fixtures/miniPack";

/** A straight northbound route: stop i at 10:00 + 3i min, ~556 m apart. */
function line(n = 5, startMin = 600, stepMin = 3): ScheduledTripStop[] {
  return Array.from({ length: n }, (_, i) => ({
    stopIndex: i,
    stopId: `S${i}`,
    name: `Stop ${i}`,
    seq: i + 1,
    lat: 53.4 + i * 0.005,
    lon: -7.9,
    arriveMin: startMin + i * stepMin,
    departMin: startMin + i * stepMin,
  }));
}

const DAY = "2026-10-28"; // a Wednesday inside the mini pack
const at = (h: number, m: number, s = 0, day = 28) => new Date(2026, 9, day, h, m, s);

beforeEach(() => {
  clearVehicleMemory();
  setFeedClockSkewMs(0);
});

describe("#011 current vs projected delay", () => {
  it("traffic changes downstream ETAs but not the drawn position", () => {
    const stops = line();
    const now = at(10, 4);
    const base = { tripId: "T", route: "466", stops, leadMin: 8, nowMs: now.getTime(), nowS: 0, serviceDate: DAY };
    const calm = estimateRealWorldBus({ ...base, trafficExtraMin: 0 });
    const jam = estimateRealWorldBus({ ...base, trafficExtraMin: 5 });

    expect(jam.currentDelayS).toBe(calm.currentDelayS);
    expect(jam.currentDelayS).toBe(0);
    expect(jam.delayS).toBe(300); // traffic+history, weight 1
    expect(jam.projectedDelayAtS(5)).toBeGreaterThan(calm.projectedDelayAtS(5));
    // The zone (drawn position) is centred on the current delay only.
    expect(jam.probableZone).toEqual(calm.probableZone);
    const nowS = serviceSeconds(now, DAY);
    expect(estimatePositionOnRoute(stops, nowS, jam.currentDelayS)).toEqual(
      estimatePositionOnRoute(stops, nowS, calm.currentDelayS),
    );
  });

  it("a crawl penalty lands on the ETA, not on the GPS-measured current delay", () => {
    const stops = line();
    const t0 = at(10, 3).getTime(); // on schedule at stop 2 (seq 2)
    const v0: BusVehicle = { lat: stops[1].lat, lon: -7.9, t: t0, bearing: 0, seq: 2, status: 2 };
    // 30 s later it has crept 40 m: ~4.8 km/h.
    const v1: BusVehicle = { ...v0, lat: stops[1].lat + 40 / 111_195, t: t0 + 30_000 };
    const base = { tripId: "CRAWL", route: "466", stops, leadMin: 9, serviceDate: DAY, nowS: 0 };
    estimateRealWorldBus({ ...base, vehicle: v0, nowMs: t0 });
    const est = estimateRealWorldBus({ ...base, vehicle: v1, nowMs: t0 + 30_000 });

    expect(est.source).toBe("gps");
    expect(est.speedKmh).toBeLessThan(18);
    expect(est.currentDelayS).toBe(est.gpsDelayS);
    expect(est.delayS - est.currentDelayS).toBe(Math.round(Math.min(240, Math.max(30, 9 * 8))));
    // Stops already passed get no future penalty; downstream ones do.
    expect(est.projectedDelayAtS(1)).toBe(est.currentDelayS);
    expect(est.projectedDelayAtS(5)).toBeGreaterThan(est.currentDelayS);
  });

  it("withTraffic re-applies traffic without a second estimate (#077)", () => {
    const stops = line();
    const base = { tripId: "W", route: "466", stops, leadMin: 8, nowMs: at(10, 4).getTime(), nowS: 0, serviceDate: DAY };
    const direct = estimateRealWorldBus({ ...base, trafficExtraMin: 3 });
    const later = withTraffic(estimateRealWorldBus({ ...base, trafficExtraMin: 0 }), 3);
    expect(later.delayS).toBe(direct.delayS);
    expect(later.source).toBe(direct.source);
    expect(later.currentDelayS).toBe(direct.currentDelayS);
    expect(later.projectedDelayAtS(4)).toBe(direct.projectedDelayAtS(4));
  });
});

describe("#015 feed clock skew", () => {
  it("measures a fast phone clock from the feed and corrects GPS ages", () => {
    const trueNow = at(10, 3).getTime();
    const phoneNow = trueNow + 120_000;
    const skew = feedClockSkew(trueNow / 1000, phoneNow);
    expect(skew).toEqual({ skewMs: 120_000, trusted: false });
    expect(feedClockSkew(trueNow / 1000, trueNow + 10_000).skewMs).toBe(0); // within 30 s
    expect(feedClockSkew(trueNow / 1000, phoneNow, trueNow)).toEqual({ skewMs: 120_000, trusted: true });

    const stops = line();
    const v: BusVehicle = { lat: stops[1].lat, lon: -7.9, t: trueNow - 150_000, bearing: 0, seq: 2 };
    const base = { tripId: "SK", route: "466", stops, leadMin: 5, vehicle: v, nowMs: phoneNow, nowS: 0, serviceDate: DAY };
    // Uncorrected, the fix looks 270 s old (> 180 s fresh limit); corrected it is 150 s.
    expect(estimateRealWorldBus({ ...base, clockSkewMs: 0 }).source).toBe("timetable");
    clearVehicleMemory();
    expect(estimateRealWorldBus({ ...base, clockSkewMs: skew.skewMs }).source).toBe("gps");
  });
});

describe("#016 chanceWithin", () => {
  it("is finite when quantiles collapse", () => {
    for (const [q, x] of [
      [[2, 2, 5], 2],
      [[2, 2, 5], 1],
      [[2, 5, 5], 5],
      [[2, 5, 5], 6],
      [[3, 3, 3], 3],
    ] as [[number, number, number], number][]) {
      const p = chanceWithin(q, x);
      expect(Number.isFinite(p)).toBe(true);
      expect(p).toBeGreaterThanOrEqual(0.05);
      expect(p).toBeLessThanOrEqual(0.95);
    }
    expect(chanceWithin([2, 2, 5], 2)).toBe(0.5);
    expect(chanceWithin([2, 2, 5], 1)).toBe(0.05);
  });
});

describe("#017 median without a 0.5 knot", () => {
  const dist = { probs: [0.1, 0.3, 0.7, 0.9], minutes: [-1, 0, 2, 4] };
  it("quantile interpolates", () => {
    expect(quantile(dist, 0.5)).toBeCloseTo(1, 9);
    expect(quantile({ probs: [0.1, 0.5, 0.9], minutes: [0, 3, 9] }, 0.5)).toBe(3);
  });
  it("the estimator uses it", () => {
    const bands: BusBands = {
      format: "t", generated: "", days: 1, rows: 1, probs: dist.probs,
      buckets: [{ maxLeadMin: null, live: [0, 0, 0, 0], timetable: dist.minutes, n: 10 }], routes: {},
    };
    const est = estimateRealWorldBus({
      tripId: "B", route: "466", stops: line(), leadMin: 5, nowMs: at(10, 0).getTime(), nowS: 0, serviceDate: DAY, bands,
    });
    expect(est.source).toBe("traffic+history");
    expect(est.currentDelayS).toBe(60);
  });
});

describe("#018/#019 midnight", () => {
  const stops = tripStopSchedule(miniPack, LATE_466_TRIP); // 23:40 -> 24:30
  const now = at(0, 10, 0, 29);

  it("places yesterday's 23:40 trip at 00:10 (60% of its run time)", () => {
    const serviceNowS = serviceSeconds(now, DAY);
    expect(serviceNowS).toBe(87_000);
    const pos = estimatePositionOnRoute(stops, serviceNowS, 0)!;
    expect(pos).not.toBeNull();
    const first = stops[0].departMin;
    const last = stops[stops.length - 1].arriveMin;
    expect((serviceNowS / 60 - first) / (last - first)).toBeCloseTo(0.6, 5);
    // 24:10 is its Ballymahon call.
    const bally = miniPack.stops[STOP.ballymahon];
    expect(haversineM(pos.lat, pos.lon, bally[2], bally[3])).toBeLessThan(50);
    // The old device-day clock (600 s) dropped it.
    expect(estimatePositionOnRoute(stops, 600, 0)).toBeNull();
  });

  it("a 00:05 fix on a 23:55 point reads +10 min, with or without the service date", () => {
    const s = line(3, 1425, 10); // 23:45, 23:55, 24:05
    const fix: BusVehicle = { lat: s[1].lat, lon: -7.9, t: at(0, 5, 0, 29).getTime(), bearing: 0, seq: 2 };
    const base = { tripId: "M", route: "466", stops: s, leadMin: 10, vehicle: fix, nowMs: fix.t, nowS: 0 };
    expect(estimateRealWorldBus({ ...base, serviceDate: "20261028" }).gpsDelayS).toBe(600);
    clearVehicleMemory();
    expect(estimateRealWorldBus(base).gpsDelayS).toBe(600);
  });
});

describe("#024 loop projection", () => {
  const loop = tripStopSchedule(miniPack, "A1_420"); // Stn, Church, Irishtown, Retreat, Golden, Stn
  // A point on the Golden Island -> Athlone Stn road, ~60 m from Church St.
  const p = { lat: 53.42265, lon: -7.9406 };

  it("global search falls on the last lap", () => {
    expect(projectGpsToRoute(loop, p.lat, p.lon)!.segmentIndex).toBe(4);
  });
  it("a seq hint keeps it on the first lap", () => {
    const proj = projectGpsToRoute(loop, p.lat, p.lon, { seq: 2 })!;
    expect(proj.segmentIndex).toBeLessThanOrEqual(1);
  });
  it("the previous projection keeps it monotonic (<= 1.5 km ahead)", () => {
    const proj = projectGpsToRoute(loop, p.lat, p.lon, { prevAlongM: 100 })!;
    expect(proj.segmentIndex).toBeLessThanOrEqual(1);
    expect(proj.distanceAlongRouteM).toBeLessThan(1600);
  });
  it("the estimator remembers the lap between fixes", () => {
    const t0 = at(7, 2).getTime();
    const near = loop[1];
    const v0: BusVehicle = { lat: near.lat, lon: near.lon, t: t0, bearing: 0 };
    const base = { tripId: "A1_420", route: "A1", stops: loop, leadMin: 20, nowS: 0, serviceDate: DAY };
    estimateRealWorldBus({ ...base, vehicle: v0, nowMs: t0 });
    const est = estimateRealWorldBus({ ...base, vehicle: { ...v0, ...p, t: t0 + 20_000 }, nowMs: t0 + 20_000 });
    // First-lap schedule (~07:04), not the 07:2x return leg: within a few minutes of on time.
    expect(Math.abs(est.gpsDelayS!)).toBeLessThan(300);
  });
});

describe("#026 vehicle memory", () => {
  it("prunes 1,000 stale entries to 0", () => {
    const now = at(12, 0).getTime();
    for (let i = 0; i < 1000; i++) {
      observeVehicleSpeed(`T${i}`, { lat: 53.4, lon: -7.9, t: now - 31 * 60_000, bearing: null });
    }
    observeVehicleSpeed("fresh", { lat: 53.4, lon: -7.9, t: now - 60_000, bearing: null });
    expect(vehicleMemorySize()).toBe(1001);
    expect(pruneVehicleMemory(now)).toBe(1000);
    expect(vehicleMemorySize()).toBe(1);
  });
});

describe("#027 fix acceptance gate", () => {
  const stops = line();
  const window = tripFixWindow(stops, DAY)!;

  it("rejects a fix from the vehicle's previous block", () => {
    const early: BusVehicle = { lat: 53.4, lon: -7.9, t: at(9, 40).getTime(), bearing: null }; // trip starts 10:00
    expect(acceptFix("G1", early, window)).toBeNull();
    const late: BusVehicle = { ...early, t: at(10, 28).getTime() }; // ends 10:12, +15 = 10:27
    expect(acceptFix("G1", late, window)).toBeNull();
    expect(acceptFix("G1", { ...early, t: at(9, 51).getTime() }, window)).not.toBeNull();
  });

  it("keeps the previous position after a 3 km jump in 20 s", () => {
    const t0 = at(10, 2).getTime();
    const a: BusVehicle = { lat: 53.4, lon: -7.9, t: t0, bearing: null };
    expect(acceptFix("G2", a, window)).toEqual(a);
    const jump: BusVehicle = { lat: 53.4 + 3000 / 111_195, lon: -7.9, t: t0 + 20_000, bearing: null };
    const kept = acceptFix("G2", jump, window)!;
    expect([kept.lat, kept.lon, kept.t]).toEqual([a.lat, a.lon, a.t]);
    // A plausible move is accepted.
    const ok: BusVehicle = { lat: 53.4 + 200 / 111_195, lon: -7.9, t: t0 + 40_000, bearing: null };
    expect(acceptFix("G2", ok, window)).toEqual(ok);
  });
});

describe("#079 bounded caches", () => {
  it("LRU evicts the least recently used", () => {
    const c = new LruCache<string, number>(2);
    c.set("a", 1).set("b", 2);
    c.get("a");
    c.set("c", 3);
    expect([c.has("a"), c.has("b"), c.has("c")]).toEqual([true, false, true]);
    let t = 0;
    const ttl = new LruCache<string, number>(5, 100, () => t);
    ttl.set("x", 1);
    t = 101;
    expect(ttl.get("x")).toBeUndefined();
  });

  it("keeps at most 500 trip schedules per pack", () => {
    const trips = Array.from({ length: 600 }, (_, i) => [`X${i}`, 0, 1, "Loop", [[0, 1, 0, 0], [2, 2, 5, 5]]]);
    const pack = { ...miniPack, trips } as unknown as BusPack;
    for (let i = 0; i < 600; i++) packSchedule(pack, `X${i}`);
    expect(memoSize(pack, "schedule")).toBe(SCHEDULE_CACHE_MAX);
    expect(packSchedule(pack, "X0")).toHaveLength(2); // evicted entries are rebuilt
  });

  it("keeps at most 200 walk routes", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(JSON.stringify({
      routes: [{ distance: 500, duration: 400, geometry: { coordinates: [[-7.9, 53.4], [-7.89, 53.41]] } }],
    }))));
    walkCache.clear();
    walkLimiter.minGapMs = 0; // the 1 req/s limiter (#073) is tested separately
    for (let i = 0; i < 250; i++) {
      await fetchWalkRoute({ lat: 53.4 + i * 0.001, lon: -7.9 }, { lat: 53.41, lon: -7.95 });
    }
    expect(walkCache.size).toBe(WALK_CACHE_MAX);
    walkLimiter.minGapMs = 1000;
    vi.unstubAllGlobals();
  });

  it("keeps at most 50 train movements", () => {
    movementsCache.clear();
    for (let i = 0; i < 80; i++) movementsCache.set(`A${i}|28 Oct 2026`, Promise.resolve(null));
    expect(movementsCache.size).toBe(MOVEMENTS_CACHE_MAX);
    expect(MOVEMENTS_CACHE_MAX).toBe(50);
  });
});
