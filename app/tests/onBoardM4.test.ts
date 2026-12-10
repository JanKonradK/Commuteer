// M4 co-pilot engine: #160 local ETAs, #166 switch hysteresis, #182 destination suggestions,
// #184 off-route, #185 missed alight, #192 departures-by-group index + analyzeOnBoard bench.
import { describe, expect, it } from "vitest";
import type { BusPack } from "../src/lib/buses";
import type { LocationFix } from "../src/lib/journey";
import type { LiveBusOnMap } from "../src/lib/liveRadar";
import {
  analyzeOnBoard,
  destinationSuggestions,
  type EtaStop,
  LEFT_BUS_PROMPT,
  localEtas,
  missedAlight,
  NO_SWITCH,
  ON_ROUTE,
  segmentsForStops,
  stepOffRoute,
  stepSwitch,
  type SwitchState,
} from "../src/lib/onBoard";
import { departuresByGroup, packIndex } from "../src/lib/packIndex";
import type { RealWorldEstimate, ScheduledTripStop } from "../src/lib/realWorld";
import { initFusion } from "../src/lib/rideFusion";
import { miniPack, STOP } from "./fixtures/miniPack";

const T0 = new Date(2026, 9, 28, 10, 0).getTime();

function line(n = 6, startMin = 600, stepMin = 3): ScheduledTripStop[] {
  return Array.from({ length: n }, (_, i) => ({
    stopIndex: 100 + i, stopId: `S${i}`, name: `Stop ${i}`, seq: i + 1,
    lat: 53.0 + i * 0.005, lon: -8.5, arriveMin: startMin + i * stepMin, departMin: startMin + i * stepMin,
  }));
}

const fix = (lat: number, lon: number, t: number): LocationFix => ({ latitude: lat, longitude: lon, accuracy: 15, timestamp: t });

describe("#160 local ETA engine", () => {
  const stops: EtaStop[] = Array.from({ length: 6 }, (_, i) => ({ seq: i + 1, s: i * 550, schedMs: T0 + i * 180_000 }));
  const segments = segmentsForStops(stops);

  it("ETAs are monotonic along the route", () => {
    const etas = localEtas({ fusion: { ...initFusion(100, T0, 6), varS: 400 }, nowMs: T0, stops, segments });
    expect(etas.map((e) => e.seq)).toEqual([2, 3, 4, 5, 6]);
    for (let i = 1; i < etas.length; i++) expect(etas[i].etaMs).toBeGreaterThanOrEqual(etas[i - 1].etaMs);
    for (const e of etas) {
      expect(e.p10Ms).toBeLessThanOrEqual(e.etaMs);
      expect(e.p90Ms).toBeGreaterThanOrEqual(e.etaMs);
    }
  });

  it("recomputes from the fused state alone (no fetch) and moves forward with time", () => {
    const fetchSpy = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (() => { calls++; return Promise.reject(new Error("offline")); }) as typeof fetch;
    try {
      const f = { ...initFusion(100, T0, 6), varS: 400 };
      const a = localEtas({ fusion: f, nowMs: T0, stops, segments });
      const b = localEtas({ fusion: f, nowMs: T0 + 5000, stops, segments });
      expect(calls).toBe(0);
      // 5 s later the bus is ~30 m further: the remaining time to each stop shrinks.
      expect(b[1].etaMs - (T0 + 5000)).toBeLessThan(a[1].etaMs - T0);
    } finally {
      globalThis.fetch = fetchSpy;
    }
  });

  it("applies the projected traffic penalty once and prefers empirical segment times", () => {
    const f = { ...initFusion(0, T0, 6), varS: 400 };
    const base = localEtas({ fusion: f, nowMs: T0, stops, segments });
    const slow = localEtas({ fusion: f, nowMs: T0, stops, segments, penaltyS: (seq) => (seq >= 4 ? 120 : 0) });
    expect(slow.find((e) => e.seq === 4)!.etaMs - base.find((e) => e.seq === 4)!.etaMs).toBe(120_000);
    const emp = segmentsForStops(stops, () => 60);
    expect(emp[0].durationS).toBe(60);
  });
});

describe("#166 switch hysteresis", () => {
  const good = { seq: 3, arrive: 1000, catchChance: 0.8, label: "A2" };
  it("shows a switch only after 2 consecutive worthwhile updates", () => {
    let s: SwitchState = NO_SWITCH;
    s = stepSwitch(s, 1200, [good]);
    expect(s.shown).toBeNull();
    s = stepSwitch(s, 1200, [good]);
    expect(s.shown?.seq).toBe(3);
  });

  it("ignores gains under 2 min or catch under 0.75", () => {
    let s: SwitchState = NO_SWITCH;
    for (let i = 0; i < 4; i++) s = stepSwitch(s, 1100, [good, { ...good, seq: 4, arrive: 900, catchChance: 0.7 }]);
    expect(s.shown).toBeNull();
  });

  it("does not flap on oscillating inputs", () => {
    let s: SwitchState = NO_SWITCH;
    const shown: (number | null)[] = [];
    for (let i = 0; i < 10; i++) {
      s = stepSwitch(s, 1200, i % 2 ? [] : [good]);
      shown.push(s.shown?.seq ?? null);
    }
    expect(shown.every((x) => x === null)).toBe(true);
    // Once shown, a single bad update does not hide it.
    s = stepSwitch(stepSwitch(NO_SWITCH, 1200, [good]), 1200, [good]);
    s = stepSwitch(s, 1200, []);
    expect(s.shown?.seq).toBe(3);
    s = stepSwitch(s, 1200, []);
    expect(s.shown).toBeNull();
  });
});

describe("#182 destination suggestions", () => {
  const stops = line();
  it("offers saved places within 800 m of the remaining route", () => {
    const work = { id: "w", name: "Work", lat: 53.0101, lon: -8.502 };
    const far = { id: "f", name: "Far", lat: 53.2, lon: -8.5 };
    const out = destinationSuggestions(stops, [far, work]);
    expect(out.map((x) => x.place.id)).toEqual(["w"]);
    expect(out[0].prompt).toBe("Going to Work?");
    expect(out[0].stop.seq).toBe(3);
  });
  it("is empty without saved places", () => {
    expect(destinationSuggestions(stops, undefined)).toEqual([]);
    expect(destinationSuggestions(stops, [])).toEqual([]);
  });
});

describe("#184 off-route detection", () => {
  const stops = line();
  it("prompts after 2 fixes more than 300 m from the shape", () => {
    let s = stepOffRoute(ON_ROUTE, stops, fix(53.01, -8.498, T0), T0);
    expect(s.prompt).toBe(false);
    s = stepOffRoute(s, stops, fix(53.01, -8.49, T0 + 10_000), T0 + 10_000);
    expect(s.strikes).toBe(1);
    expect(s.prompt).toBe(false);
    s = stepOffRoute(s, stops, fix(53.012, -8.49, T0 + 20_000), T0 + 20_000);
    expect(s.prompt).toBe(true);
    expect(LEFT_BUS_PROMPT).toBe("Left the bus?");
  });
  it("a fix back on the route resets; a vague fix is ignored", () => {
    let s = stepOffRoute(ON_ROUTE, stops, fix(53.01, -8.49, T0), T0);
    s = stepOffRoute(s, stops, { ...fix(53.01, -8.49, T0 + 5000), accuracy: 500 }, T0 + 5000);
    expect(s.strikes).toBe(1);
    s = stepOffRoute(s, stops, fix(53.01, -8.5, T0 + 9000), T0 + 9000);
    expect(s).toEqual(ON_ROUTE);
  });
});

describe("#185 missed alight", () => {
  const stops = line();
  it("passing the alight stop by one stop suggests the walk back", () => {
    const m = missedAlight(stops, 3, 4)!;
    expect(m.stopsPast).toBe(1);
    expect(m.getOffAt?.seq).toBe(5);
    expect(m.walkBackMin).toBeGreaterThan(0);
    expect(m.message).toMatch(/^Missed Stop 2 — get off at Stop 4, \d+ min walk back$/);
  });
  it("null before or at the alight stop", () => {
    expect(missedAlight(stops, 3, 2)).toBeNull();
    expect(missedAlight(stops, 3, 3)).toBeNull();
    expect(missedAlight(stops, null, 5)).toBeNull();
  });
});

const zeroEstimate = (): RealWorldEstimate => ({
  delayS: 0, currentDelayS: 0, projectedDelayAtS: () => 0, source: "timetable", confidence: 0.35,
  speedKmh: null, gpsDelayS: null, uncertaintyRadiusM: 300, probableZone: [], reason: "",
});

/** ~5,000 trips: the mini pack's A1/A2 cloned across the day (#192 bench). */
function bigPack(): BusPack {
  const trips: BusPack["trips"] = [];
  let i = 0;
  while (trips.length < 5027) {
    for (const t of miniPack.trips) {
      if (trips.length >= 5027) break;
      const shift = (i % 40) - 20;
      trips.push([`${t[0]}_${i}`, t[1], t[2], t[3], t[4].map(([s, q, a, d]) => [s, q, a + shift, d + shift])]);
    }
    i++;
  }
  return { ...miniPack, trips };
}

describe("#192 departures by group", () => {
  it("lists each trip's departure from a group once, in time order, cached per minute", () => {
    const now = new Date(2026, 9, 28, 7, 50).getTime();
    const t = departuresByGroup(miniPack, now, 60);
    const g = packIndex(miniPack).groupOfStop.get(STOP.athloneStnN)!;
    const deps = t.get(g.key)!;
    expect(deps.length).toBeGreaterThan(0);
    for (let k = 1; k < deps.length; k++) expect(deps[k].schedDepS).toBeGreaterThanOrEqual(deps[k - 1].schedDepS);
    expect(new Set(deps.map((d) => `${d.tripId}|${d.date}`)).size).toBe(deps.length);
    expect(deps.some((d) => d.tripId === "A1_480")).toBe(true); // 08:00
    expect(departuresByGroup(miniPack, now + 20_000, 60)).toBe(t);
    expect(departuresByGroup(miniPack, now + 61_000, 60)).not.toBe(t);
  });

  it("analyzeOnBoard runs in < 5 ms on a 5,027-trip pack", () => {
    const pack = bigPack();
    const stn = pack.stops[STOP.athloneStnN];
    const stops: ScheduledTripStop[] = [
      { stopIndex: 900, stopId: "R1", name: "Before", seq: 1, lat: 53.432, lon: -7.95, arriveMin: 470, departMin: 470 },
      { stopIndex: 901, stopId: "R2", name: "At Athlone Stn", seq: 2, lat: stn[2], lon: stn[3], arriveMin: 472, departMin: 472 },
      { stopIndex: 902, stopId: "R3", name: "Church", seq: 3, lat: 53.4232, lon: -7.9406, arriveMin: 476, departMin: 476 },
      { stopIndex: 903, stopId: "R4", name: "After", seq: 4, lat: 53.41, lon: -7.95, arriveMin: 480, departMin: 480 },
    ];
    const bus: LiveBusOnMap = {
      tripId: "RIDE", route: "TEST", operator: "x", headsign: "South", serviceDate: "20261028", isTownBus: false,
      lat: stops[0].lat, lon: stops[0].lon, bearing: null, hasGps: false, gpsAgeS: null, vehicle: null,
      estimate: zeroEstimate(), stops, statusText: "", nextStopName: null, canceled: false,
    };
    const now = new Date(2026, 9, 28, 7, 49);
    const run = () => analyzeOnBoard({ bus, pack, liveBuses: [bus], traffic: [], now });
    const first = run(); // builds the index and the per-minute table
    expect(first.upcomingStops.some((s) => s.links.length > 0)).toBe(true);
    const times: number[] = [];
    for (let k = 0; k < 7; k++) {
      const t0 = performance.now();
      run();
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    expect(times[3]).toBeLessThan(5);
  });
});
