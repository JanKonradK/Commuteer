// #194 Planner parity guard: before RAPTOR replaces the hub planner (flag `raptor`), run both
// on 50 recorded Athlone / Midlands queries over the real pack. RAPTOR must find an option
// whenever the hub planner does, and for every feasible hub option an option with no more
// transfers arriving no later (60 s walk-cost tolerance).
//
// Both are compared on the timetable (live feeds offline, no rail boards). Hub options are
// normalised to the physical walk times RAPTOR enforces: walk to/from the actual pole a bus
// is boarded/left at, and a change at a stop group needs max(60 s, the walk between its poles).
// Hub options that break those (e.g. a 0 s change across a 300 m wide group) are counted as
// infeasible and reported, not compared.

import type { BusPack } from "../src/lib/buses";
import realPackJson from "./fixtures/pack-2026-10-28.json";
import { packIndex } from "../src/lib/packIndex";
import { ATHLONE_POIS, type Place } from "../src/lib/places";
import { type PlanLeg, type PlannedJourney, planMultiModalJourney } from "../src/lib/planner";
import { raptorPlan, type RaptorJourney, walkSecondsFor } from "../src/lib/raptor";
import { clearVehicleMemory, haversineM } from "../src/lib/realWorld";
import { serviceDateOf, serviceSeconds } from "../src/lib/serviceClock";

const pack = realPackJson as unknown as BusPack;
const TOL_S = 60;

const TOWNS = ["Athlone Stn", "Golden Island", "TUS East Campus", "Bellanamullia", "Monksland", "Moate", "Ballymahon", "Ballinasloe", "Roscommon", "Tullamore Stn", "Longford Stn", "Kilbeggan", "Clara", "Ferbane", "Kiltoom", "Banagher", "Birr", "Lanesborough"];

function places(): Place[] {
  const groups = packIndex(pack).groups;
  const out: Place[] = ATHLONE_POIS.slice(0, 12).map((p) => ({ ...p }));
  for (const t of TOWNS) {
    const g = groups.find((x) => x.name === t);
    if (!g) continue;
    const s = pack.stops[g.stops[0]];
    // A little off the pole, as a real tap on the map would be.
    out.push({ id: `town:${t}`, name: t, subtitle: "", kind: "poi", lat: s[2] + 0.0011, lon: s[3] - 0.0009 });
  }
  return out;
}

interface Query {
  from: Place;
  to: Place;
  at: Date;
}

/** 50 deterministic queries: morning, midday and evening, weekdays and a Saturday. */
function queries(): Query[] {
  const ps = places();
  const slots: [number, number, number][] = [
    [3, 7, 40], // Tue 3 Nov 2026
    [4, 12, 20],
    [5, 17, 35],
    [6, 8, 15],
    [7, 13, 5], // Sat
    [9, 18, 50],
  ];
  const out: Query[] = [];
  for (let i = 0; out.length < 50; i++) {
    const from = ps[(i * 7) % ps.length];
    const to = ps[(i * 11 + 3) % ps.length];
    if (from.id === to.id || haversineM(from.lat, from.lon, to.lat, to.lon) < 400) continue;
    const [d, h, m] = slots[i % slots.length];
    out.push({ from, to, at: new Date(2026, 10, d, h, m) });
  }
  return out;
}

const stopAt = (lat: number, lon: number, name: string) =>
  pack.stops.findIndex((s) => s[2] === lat && s[3] === lon && s[1] === name);

/** Hub option on the timetable with RAPTOR's walk rules; null when physically infeasible. */
function normalisedArrival(j: PlannedJourney, q: Query, nowS: number): number | null {
  const transit = j.legs.filter((l) => l.kind !== "walk");
  if (!transit.length) return nowS + walkSecondsFor(haversineM(q.from.lat, q.from.lon, q.to.lat, q.to.lon));
  if (transit.some((l) => l.kind !== "bus")) return null;
  const first = transit[0];
  if (first.scheduledDepartS < nowS + walkSecondsFor(haversineM(q.from.lat, q.from.lon, first.fromLat, first.fromLon))) return null;
  const { groupOfStop } = packIndex(pack);
  for (let k = 1; k < transit.length; k++) {
    const a: PlanLeg = transit[k - 1];
    const b: PlanLeg = transit[k];
    const ga = groupOfStop.get(stopAt(a.toLat, a.toLon, a.toName));
    const gb = groupOfStop.get(stopAt(b.fromLat, b.fromLon, b.fromName));
    if (!ga || !gb) return null;
    let need: number;
    if (ga === gb) need = Math.max(60, walkSecondsFor(haversineM(a.toLat, a.toLon, b.fromLat, b.fromLon)));
    else {
      const pa = pack.stops[ga.stops[0]];
      const pb = pack.stops[gb.stops[0]];
      const d = haversineM(pa[2], pa[3], pb[2], pb[3]);
      if (d > 400) return null;
      need = Math.max(60, Math.ceil((d * 1.3) / 1.25));
    }
    if (b.scheduledDepartS - a.scheduledArriveS < need) return null;
  }
  const last = transit[transit.length - 1];
  return last.scheduledArriveS + walkSecondsFor(haversineM(last.toLat, last.toLon, q.to.lat, q.to.lon));
}

beforeEach(() => {
  clearVehicleMemory();
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("#194 planner parity: RAPTOR vs hub planner on 50 recorded queries", () => {
  it("RAPTOR is a superset: an option whenever the hub has one, never later, never more changes", async () => {
    const qs = queries();
    expect(qs).toHaveLength(50);
    let hubFeasible = 0;
    let hubInfeasible = 0;
    let withHubOption = 0;
    let raptorOnly = 0;
    let raptorEarlier = 0;
    const failures: string[] = [];
    for (const q of qs) {
      const nowS = Math.round(serviceSeconds(q.at, serviceDateOf(q.at)));
      const hub = await planMultiModalJourney({ from: q.from, to: q.to, pack, liveBuses: [], traffic: [], stations: [], now: q.at, maxResults: 50 });
      const rap: RaptorJourney[] = raptorPlan(pack, { from: q.from, to: q.to, at: q.at });
      const hubTransit = hub.filter((j) => j.legs.some((l) => l.kind !== "walk"));
      const rapTransit = rap.filter((j) => j.legs.some((l) => l.kind !== "walk"));
      if (hub.length) {
        withHubOption++;
        if (!rap.length) failures.push(`${q.from.name} -> ${q.to.name} @ ${q.at.toISOString()}: hub found options, RAPTOR none`);
      }
      if (!hubTransit.length && rapTransit.length) raptorOnly++;
      let bestHub = Infinity;
      for (const h of hub) {
        const arr = normalisedArrival(h, q, nowS);
        if (arr === null) {
          hubInfeasible++;
          continue;
        }
        hubFeasible++;
        bestHub = Math.min(bestHub, arr);
        const ok = rap.some((r) => r.transfers <= h.transfers && r.arriveS <= arr + TOL_S);
        if (!ok) {
          failures.push(
            `${q.from.name} -> ${q.to.name} @ ${q.at.toISOString()}: hub ${h.legs.map((l) => l.label).join(">")} (${h.transfers}x) arrives ${arr}, RAPTOR best ${rap.map((r) => `${r.transfers}x@${r.arriveS}`).join(",")}`,
          );
        }
      }
      const bestRap = Math.min(...rap.map((r) => r.arriveS));
      if (bestRap + TOL_S < bestHub) raptorEarlier++;
    }
    console.info(
      `[parity] 50 queries: hub options feasible ${hubFeasible}, infeasible ${hubInfeasible}; queries with a hub option ${withHubOption}; RAPTOR earlier on ${raptorEarlier}; RAPTOR-only transit ${raptorOnly}`,
    );
    expect(failures).toEqual([]);
    expect(hubFeasible).toBeGreaterThan(20);
  }, 120_000);
});
