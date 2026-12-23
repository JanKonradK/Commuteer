// The whole day's train timetable, offline (`commuteer-buses pack` writes `rail-pack.json`).
// Irish Rail's live boards only look 90 minutes ahead and need a connection; this fills in the
// rest of the day, and every train when offline. Same layout as the bus pack plus the train
// number of each trip ("A711"), which is how a scheduled train is matched to its live one.

import { type BusDeparture, busDepartures, type BusPack, groupStops, servicePackDay, type StopGroup } from "./buses";
import type { Station } from "./irishRail";
import { packIndex } from "./packIndex";
import type { VirtualTrip } from "./raptor";
import { haversineM } from "./realWorld";
import { addDays, packDay, serviceDateOf, serviceSeconds } from "./serviceClock";

export interface RailPack extends BusPack {
  codes: string[];
}

export interface TrainDeparture extends BusDeparture {
  code: string;
}

export function isRailPack(x: unknown): x is RailPack {
  const p = x as RailPack | null;
  return (
    !!p && typeof p === "object" && Array.isArray(p.codes) && Array.isArray(p.trips) && p.codes.length === p.trips.length &&
    typeof p.start === "string" && Number.isFinite(p.days) && Array.isArray(p.stops) && Array.isArray(p.routes) && Array.isArray(p.services)
  );
}

let bundled: Promise<RailPack> | null = null;
export function loadBundledRail(): Promise<RailPack> {
  bundled ??= import("../data/rail-pack.json").then((m) => m.default as unknown as RailPack);
  return bundled;
}

const NEAR_STATION_M = 600;
const plain = (s: string) => s.toLowerCase().replace(/\(.*?\)|\bstation\b|[^a-z]/g, "");

/** The timetable's stop(s) for an Irish Rail station: by position, else by name. */
export function stationGroup(pack: RailPack, st: Station & { lat?: number; lon?: number }): StopGroup | null {
  const groups = groupStops(pack);
  if (st.lat && st.lon) {
    let best: StopGroup | null = null;
    let bestM = NEAR_STATION_M;
    for (const g of groups) {
      const s = pack.stops[g.stops[0]];
      const d = haversineM(st.lat, st.lon, s[2], s[3]);
      if (d < bestM) [best, bestM] = [g, d];
    }
    if (best) return best;
  }
  const name = plain(st.name);
  return groups.find((g) => plain(g.name) === name) ?? groups.find((g) => plain(g.name).startsWith(name)) ?? null;
}

/** Every direct train between two stations in the next `horizonMin`, soonest first. */
export function trainDepartures(pack: RailPack, from: StopGroup, to: StopGroup, now: Date, horizonMin = 1440): TrainDeparture[] {
  const { tripIdxById } = packIndex(pack);
  return busDepartures(pack, from, to, now, horizonMin, 1).map((d) => ({ ...d, code: pack.codes[tripIdxById.get(d.tripId)!] ?? "" }));
}

const isDart = (pack: BusPack, route: number) => /howth|greystones|bray|malahide/i.test(pack.routes[route][1]);

/**
 * Scheduled trains as extra trips for the journey planner, with all their stops so changing
 * trains or joining a bus works. `skip` holds the trains already added from the live board.
 */
export function scheduledTrainTrips(pack: RailPack, fromMs: number, toMs: number, skip: ReadonlySet<string> = new Set()): VirtualTrip[] {
  const today = serviceDateOf(fromMs);
  const fromS = serviceSeconds(fromMs, today);
  const toS = fromS + (toMs - fromMs) / 1000;
  const out: VirtualTrip[] = [];
  for (const offset of [-1, 0, 1]) {
    const pd = servicePackDay(pack, packDay(pack.start, addDays(today, offset)));
    if (!pd) continue;
    pack.trips.forEach(([id, route, service, headsign, calls], i) => {
      if (pack.services[service][pd.idx] !== "1" || isDart(pack, route)) return;
      const at = (min: number) => (min + offset * 1440) * 60;
      const first = at(calls[0][3]);
      if (first > toS || at(calls[calls.length - 1][2]) < fromS || skip.has(pack.codes[i])) return;
      out.push({
        id: `rail:${pack.codes[i]}:${id}:${offset}`,
        kind: "train",
        label: pack.codes[i] || "Train",
        headsign,
        route: `${pack.stops[calls[0][0]][1]} → ${headsign}`,
        calls: calls.map(([stop, , arr, dep]) => {
          const s = pack.stops[stop];
          return { name: s[1], lat: s[2], lon: s[3], arriveS: at(arr), departS: at(dep) };
        }),
      });
    });
  }
  return out;
}
