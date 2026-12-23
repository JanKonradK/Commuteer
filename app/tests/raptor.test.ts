// M5 RAPTOR engine (#195, #196, #203, #227, #229) and the real-pack benchmark.

import type { BusBands } from "../src/lib/busOdds";
import type { BusPack } from "../src/lib/buses";
import realPackJson from "./fixtures/pack-2026-10-28.json";
import { packIndex } from "../src/lib/packIndex";
import { planMultiModalJourney } from "../src/lib/planner";
import { createPlannerClient } from "../src/lib/plannerClient";
import {
  getFootpaths,
  MIN_CHANGE_BUS_S,
  raptorArriveBy,
  raptorPlan,
  type RaptorJourney,
  STREET_FACTOR,
  type VirtualTrip,
} from "../src/lib/raptor";
import { haversineM } from "../src/lib/realWorld";
import { clearVehicleMemory } from "../src/lib/realWorld";
import { miniPack, STOP } from "./fixtures/miniPack";

const realPack = realPackJson as unknown as BusPack;
const at = (h: number, m = 0, d = 27) => new Date(2026, 9, d, h, m); // Tue 27 Oct 2026 (miniPack weekday)
const stopPt = (pack: BusPack, i: number) => ({ name: pack.stops[i][1], lat: pack.stops[i][2], lon: pack.stops[i][3] });
const clock = (s: number) => `${String(Math.floor(s / 3600) % 24).padStart(2, "0")}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}`;
const routes = (j: RaptorJourney) => j.legs.filter((l) => l.kind !== "walk").map((l) => l.label);

const HUB_NAMES = ["Athlone Stn", "Golden Island", "Northgate St", "Gleeson Street", "TUS East Campus", "Bellanamullia", "Annesfield Woods", "Primary Care Ctr", "Ballymahon", "Moate", "Mullingar", "Tullamore", "Ballinasloe", "Clara", "Roscommon"];

/** miniPack with "Athlone Stn" renamed, so no transfer point is a HUB_NAMES hub. */
function renamedMini(): BusPack {
  return { ...miniPack, stops: miniPack.stops.map((s) => (s[1] === "Athlone Stn" ? [s[0], "Abbey Rd", s[2], s[3]] : [...s]) as BusPack["stops"][number]) };
}

beforeEach(() => {
  clearVehicleMemory();
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("#195 RAPTOR on miniPack", () => {
  it("finds A1 -> 466 via Athlone Stn", () => {
    const js = raptorPlan(miniPack, { from: stopPt(miniPack, STOP.irishtown), to: stopPt(miniPack, STOP.longford), at: at(7, 0), maxWalkM: 400 });
    const j = js.find((x) => routes(x).join(">") === "A1>466")!;
    expect(j).toBeDefined();
    expect(j.transfers).toBe(1);
    const [a1, r466] = j.legs.filter((l) => l.kind !== "walk");
    expect(a1.toName).toBe("Athlone Stn");
    expect(r466.fromName).toBe("Athlone Stn");
    expect(clock(a1.departS)).toBe("07:08");
    expect(clock(r466.departS)).toBe("07:40");
    expect(clock(j.arriveS)).toBe("08:30");
    expect(r466.departS - a1.arriveS).toBeGreaterThanOrEqual(MIN_CHANGE_BUS_S);
    expect(j.legs[0].tripId).toBe("A1_420");
  });

  it("finds an A2 -> A1 transfer at a stop that is not a hub (the hub planner cannot)", async () => {
    const pack = renamedMini();
    const from = stopPt(pack, STOP.monksland);
    const to = stopPt(pack, STOP.irishtown);
    const js = raptorPlan(pack, { from, to, at: at(7, 0), maxWalkM: 400 });
    const j = js.find((x) => routes(x).join(">") === "A2>A1")!;
    expect(j).toBeDefined();
    const [a2, a1] = j.legs.filter((l) => l.kind !== "walk");
    expect(HUB_NAMES.some((h) => a2.toName.toLowerCase().includes(h.toLowerCase()))).toBe(false);
    expect(a2.toName).toBe(a1.fromName);
    expect(clock(j.arriveS)).toBe("07:38");
    // Faster than walking it.
    const walk = js.find((x) => x.legs.every((l) => l.kind === "walk"))!;
    expect(walk.arriveS).toBeGreaterThan(j.arriveS);

    const hub = await planMultiModalJourney({ from: { id: "a", subtitle: "", kind: "stop", ...from }, to: { id: "b", subtitle: "", kind: "stop", ...to }, pack, liveBuses: [], traffic: [], stations: [], now: at(7, 0) });
    expect(hub.some((h) => h.transfers === 1)).toBe(false);
  });

  it("returns a Pareto set: fewer transfers only if not dominated", () => {
    const js = raptorPlan(miniPack, { from: stopPt(miniPack, STOP.monksland), to: stopPt(miniPack, STOP.irishtown), at: at(7, 0), maxWalkM: 400, alternatives: 0 });
    const transit = js.filter((j) => j.legs.some((l) => l.kind !== "walk"));
    for (const a of transit) {
      for (const b of transit) if (a !== b) expect(b.arriveS <= a.arriveS && b.transfers <= a.transfers && (b.arriveS < a.arriveS || b.transfers < a.transfers)).toBe(false);
    }
  });

  it("re-runs with a trip excluded (#197 hook) and uses the next one", () => {
    const q = { from: stopPt(miniPack, STOP.irishtown), to: stopPt(miniPack, STOP.longford), at: at(7, 0), maxWalkM: 400, alternatives: 0 };
    const first = raptorPlan(miniPack, q).find((j) => routes(j).includes("466"))!;
    expect(first.legs.find((l) => l.label === "466")!.tripId).toBe("466_460");
    const again = raptorPlan(miniPack, { ...q, excludeTripIds: ["466_460"] }).find((j) => routes(j).includes("466"))!;
    expect(again.legs.find((l) => l.label === "466")!.tripId).toBe("466_760");
  });

  it("rides injected virtual trips (rail / shuttles) with a 180 s bus <-> rail change", () => {
    const stn = stopPt(miniPack, STOP.athloneStnN);
    const train: VirtualTrip = {
      id: "TRAIN_A1",
      kind: "train",
      label: "A701",
      headsign: "Dublin Heuston",
      calls: [
        { name: "Athlone", lat: stn.lat + 0.0005, lon: stn.lon, arriveS: 7 * 3600 + 32 * 60, departS: 7 * 3600 + 32 * 60 },
        { name: "Dublin Heuston", lat: 53.3464, lon: -6.2944, arriveS: 9 * 3600, departS: 9 * 3600 },
      ],
    };
    const q = { from: stopPt(miniPack, STOP.irishtown), to: { name: "Heuston", lat: 53.3466, lon: -6.2946 }, at: at(7, 0), maxWalkM: 400, virtualTrips: [train] };
    // A1 reaches Athlone Stn 07:30: 2 min < 180 s rail change, so the 07:32 train is missed.
    expect(raptorPlan(miniPack, q).some((j) => routes(j).includes("A701"))).toBe(false);
    const later = { ...train, calls: train.calls.map((c, i) => (i === 0 ? { ...c, arriveS: c.arriveS + 180, departS: c.departS + 180 } : c)) };
    const j = raptorPlan(miniPack, { ...q, virtualTrips: [later] }).find((x) => routes(x).join(">") === "A1>A701")!;
    expect(j).toBeDefined();
    expect(j.legs.find((l) => l.kind === "train")!.toName).toBe("Dublin Heuston");
  });
});

describe("#196 footpaths", () => {
  it("are symmetric, <= 400 m and cost metres x 1.3 / speed", () => {
    const fp = getFootpaths(realPack, 1.25);
    const n = fp.start.length - 1;
    const pairs = new Map<string, number>();
    for (let i = 0; i < n; i++) for (let k = fp.start[i]; k < fp.start[i + 1]; k++) pairs.set(`${i}>${fp.to[k]}`, fp.metres[k]);
    expect(pairs.size).toBeGreaterThan(0);
    for (const [key, m] of pairs) {
      const [a, b] = key.split(">");
      expect(pairs.get(`${b}>${a}`)).toBe(m);
      expect(m).toBeLessThanOrEqual(400 * STREET_FACTOR + 1e-3);
    }
    for (let i = 0; i < n; i++) for (let k = fp.start[i]; k < fp.start[i + 1]; k++) expect(fp.seconds[k]).toBeCloseTo(fp.metres[k] / 1.25, 3);
    // Same pairs as brute force over the group positions.
    const groups = packIndex(realPack).groups;
    const pos = groups.map((g) => realPack.stops[g.stops[0]]);
    let brute = 0;
    for (let i = 0; i < pos.length; i++) for (let j = 0; j < pos.length; j++) if (i !== j && haversineM(pos[i][2], pos[i][3], pos[j][2], pos[j][3]) <= 400) brute++;
    expect(pairs.size).toBe(brute);
    expect(getFootpaths(realPack, 1.25)).toBe(fp); // cached per pack
    expect(getFootpaths(realPack, 1.0)).not.toBe(fp); // and per speed
  });

  it("builds for the 410-stop real pack in < 20 ms", () => {
    const fresh: BusPack = { ...realPack }; // new key: nothing cached
    expect(fresh.stops).toHaveLength(410);
    packIndex(fresh).groups; // groups are packIndex's, not the footpath precompute
    const t0 = performance.now();
    getFootpaths(fresh);
    const ms = performance.now() - t0;
    console.info(`[bench] footpaths 410 stops: ${ms.toFixed(2)} ms`);
    expect(ms).toBeLessThan(20);
  });
});

describe("#203 arrive-by", () => {
  const q = { from: stopPt(miniPack, STOP.irishtown), to: stopPt(miniPack, STOP.longford), maxWalkM: 400 };

  it("picks the latest departure that arrives in time and shows the margin", () => {
    const js = raptorArriveBy(miniPack, { ...q, at: at(8, 45) });
    const j = js.find((x) => routes(x).join(">") === "A1>466")!;
    expect(j).toBeDefined();
    expect(clock(j.departS)).toBe("07:08");
    expect(clock(j.arriveS)).toBe("08:30");
    expect(j.marginMin).toBe(15);
    expect(j.marginLabel).toBe("Leaves 15 min margin");
  });

  it("chooses trips whose p80 arrival is before the deadline", () => {
    const bands: BusBands = {
      format: "test", generated: "", days: 1, rows: 1, probs: [0.1, 0.5, 0.9], routes: {},
      buckets: [{ maxLeadMin: null, live: [-1, 5, 20], timetable: [-1, 5, 20], n: 10 }],
    };
    // p80 = 5 + 15 x 0.75 = 16.25 min: 08:30 + 16 min misses 08:45 (and yesterday's 23:40 is > 5 h back) ...
    expect(raptorArriveBy(miniPack, { ...q, at: at(8, 45), bands }).some((j) => routes(j).includes("466"))).toBe(false);
    // ... but makes 08:55 with 8 min to spare.
    const j = raptorArriveBy(miniPack, { ...q, at: at(8, 55), bands }).find((x) => routes(x).includes("466"))!;
    expect(j.marginMin).toBe(8);
  });

  it("agrees with forward search on the arrival it finds", () => {
    const [back] = raptorArriveBy(miniPack, { ...q, at: at(18, 45) });
    const fwd = raptorPlan(miniPack, { ...q, at: new Date(new Date(2026, 9, 27).getTime() + back.departS * 1000), alternatives: 0 });
    expect(Math.min(...fwd.map((j) => j.arriveS))).toBeLessThanOrEqual(back.arriveS);
  });
});

describe("#229 missed-connection fallback", () => {
  it("names the next vehicle for the missed leg", () => {
    const js = raptorPlan(miniPack, { from: stopPt(miniPack, STOP.irishtown), to: stopPt(miniPack, STOP.longford), at: at(7, 0), maxWalkM: 400 });
    const j = js.find((x) => routes(x).join(">") === "A1>466")!;
    expect(j.fallback).toMatchObject({ route: "466", label: "If you miss it: next 466 at 12:40" });
    expect(j.legs[j.fallback!.legIndex].label).toBe("466");
    // Direct journeys have nothing to miss.
    const direct = raptorPlan(miniPack, { from: stopPt(miniPack, STOP.athloneStnS), to: stopPt(miniPack, STOP.longford), at: at(7, 0), maxWalkM: 400 });
    expect(direct.every((x) => x.transfers > 0 || x.fallback === undefined)).toBe(true);
  });
});

describe("#227 plan cache", () => {
  it("reuses the schedule search within 30 s and only re-times", async () => {
    let now = at(7, 0).getTime();
    const plan = vi.fn(raptorPlan);
    const arriveBy = vi.fn(raptorArriveBy);
    const retime = vi.fn((js: RaptorJourney[]) => js.map((j) => ({ ...j, arriveS: j.arriveS + 60 })));
    const client = createPlannerClient({ getPack: () => miniPack, engine: { plan, arriveBy }, retime, now: () => now });
    const req = { from: stopPt(miniPack, STOP.irishtown), to: stopPt(miniPack, STOP.longford), when: { mode: "now" as const, atMs: now } };
    const a = await client.plan(req);
    now += 20_000;
    const b = await client.plan(req);
    expect(plan).toHaveBeenCalledTimes(1);
    expect(retime).toHaveBeenCalledTimes(2);
    expect(a.cached).toBe(false);
    expect(b.cached).toBe(true);
    expect(b.journeys.map((j) => j.id)).toEqual(a.journeys.map((j) => j.id));
    // Re-timing works on copies: the cached schedule is never shifted twice.
    expect(b.journeys[0].arriveS).toBe(a.journeys[0].arriveS);
    now += 11_000; // 31 s after the first search
    await client.plan(req);
    expect(plan).toHaveBeenCalledTimes(2);
    await client.plan({ ...req, when: { mode: "arrive", atMs: at(9, 0).getTime() } });
    expect(arriveBy).toHaveBeenCalledTimes(1);
  });
});

describe("bench: RAPTOR on the real pack", () => {
  it("plans in < 30 ms per query", () => {
    const pts = [
      { name: "TUS", lat: 53.4188, lon: -7.9052 },
      { name: "Athlone Stn", lat: 53.4273, lon: -7.9368 },
      { name: "Golden Island", lat: 53.4212, lon: -7.9317 },
      { name: "Monksland", lat: 53.4219, lon: -7.9768 },
      { name: "Longford", lat: 53.7276, lon: -7.7983 },
      { name: "Moate", lat: 53.3964, lon: -7.7213 },
      { name: "Ballinasloe", lat: 53.3275, lon: -8.2216 },
      { name: "Mullingar", lat: 53.5259, lon: -7.3381 },
    ];
    const t0 = performance.now();
    raptorPlan(realPack, { from: pts[0], to: pts[4], at: new Date(2026, 10, 3, 8, 0) });
    const cold = performance.now() - t0;
    const times: number[] = [];
    let found = 0;
    for (let i = 0; i < 40; i++) {
      const from = pts[i % pts.length];
      const to = pts[(i * 3 + 1) % pts.length];
      if (from === to) continue;
      const t = performance.now();
      const js = raptorPlan(realPack, { from, to, at: new Date(2026, 10, 3, 7 + (i % 12), (i * 7) % 60) });
      times.push(performance.now() - t);
      if (js.length) found++;
    }
    times.sort((a, b) => a - b);
    const median = times[Math.floor(times.length / 2)];
    const p95 = times[Math.floor(times.length * 0.95)];
    console.info(`[bench] RAPTOR real pack: cold ${cold.toFixed(2)} ms, median ${median.toFixed(2)} ms, p95 ${p95.toFixed(2)} ms, max ${times[times.length - 1].toFixed(2)} ms over ${times.length} queries`);
    expect(found).toBeGreaterThan(times.length / 2);
    expect(median).toBeLessThan(30);
    expect(p95).toBeLessThan(30);
    expect(cold).toBeLessThan(100);
  });
});
