// Every route in a timetable, for browsing: where it runs, when it next leaves, and each day's
// trips stop by stop. Works for the bus pack and the rail pack (same layout).

import { type BusPack, servicePackDay } from "./buses";
import { packIndex, type PackTrip } from "./packIndex";
import { haversineM } from "./realWorld";
import { addDays, packDay, serviceDateOf, serviceSeconds } from "./serviceClock";

export const ATHLONE: readonly [number, number] = [53.4239, -7.9407];
const TOWN_M = 6_000; // every stop this close: a town service
const IN_ATHLONE_M = 4_000;

export type RouteArea = "town" | "athlone" | "nearby";

export interface RouteInfo {
  key: string;
  name: string;
  operator: string;
  /** Pack route indexes: rail has one per direction. */
  indexes: number[];
  /** "Athlone Stn – Longford": the ends of its longest usual trip. */
  between: string;
  /** A stop that tells it apart from another route between the same places. */
  via?: string;
  area: RouteArea;
  nearestM: number;
}

const catalogCache = new WeakMap<BusPack, RouteInfo[]>();

function commonest(counts: Map<string, number>): string {
  let best = "";
  let n = -1;
  for (const [k, v] of counts) if (v > n) [best, n] = [k, v];
  return best;
}

export function routeCatalog(pack: BusPack): RouteInfo[] {
  const hit = catalogCache.get(pack);
  if (hit) return hit;
  const dist = pack.stops.map((s) => haversineM(ATHLONE[0], ATHLONE[1], s[2], s[3]));
  const acc = new Map<string, { info: RouteInfo; far: number; ends: Map<string, number> }>();
  const byIndex = pack.routes.map((r, i) => {
    // Rail lines are named once per direction ("Dublin – Cork", "Cork – Dublin"): one line.
    const ends = r[1].split(" – ");
    const name = ends.length === 2 && /^dublin/i.test(ends[1]) ? `${ends[1]} – ${ends[0]}` : r[1];
    const key = `${name}|${r[2]}`;
    let a = acc.get(key);
    if (!a) {
      a = { info: { key, name, operator: r[2], indexes: [], between: "", area: "nearby", nearestM: Infinity }, far: 0, ends: new Map() };
      acc.set(key, a);
    }
    a.info.indexes.push(i);
    return a;
  });
  for (const [, route, , , calls] of pack.trips) {
    const a = byIndex[route];
    for (const c of calls) {
      a.info.nearestM = Math.min(a.info.nearestM, dist[c[0]]);
      a.far = Math.max(a.far, dist[c[0]]);
    }
    const first = pack.stops[calls[0][0]][1];
    const last = pack.stops[calls[calls.length - 1][0]][1];
    // Both directions count as the same pair of ends.
    const pair = [first, last].sort().join("\n");
    a.ends.set(pair, (a.ends.get(pair) ?? 0) + calls.length);
  }
  const list = [...acc.values()].filter((a) => a.ends.size).map(({ info, far, ends }) => {
    const [a, b] = commonest(ends).split("\n");
    // Athlone first when it is one end.
    const [x, y] = /athlone/i.test(b) ? [b, a] : [a, b];
    info.between = x === y ? `${x} loop` : `${x} – ${y}`;
    info.area = far <= TOWN_M ? "town" : info.nearestM <= IN_ATHLONE_M ? "athlone" : "nearby";
    return info;
  });
  // Two routes between the same places are told apart by a stop only one of them has.
  const stopsOf = (r: RouteInfo) => {
    const own = new Set(r.indexes);
    return new Set(pack.trips.flatMap((t) => (own.has(t[1]) ? t[4].map((c) => pack.stops[c[0]][1]) : [])));
  };
  for (const r of list) {
    const twins = list.filter((x) => x !== r && x.between === r.between && x.area === r.area);
    if (!twins.length || r.area === "nearby") continue;
    const theirs = new Set(twins.flatMap((x) => [...stopsOf(x)]));
    const own = pack.stops.filter((s) => !theirs.has(s[1])).map((s) => s[1]);
    const mine = stopsOf(r);
    const only = new Set(own.filter((n) => mine.has(n)));
    const near = pack.stops.filter((s) => only.has(s[1])).sort((a, b) => haversineM(ATHLONE[0], ATHLONE[1], a[2], a[3]) - haversineM(ATHLONE[0], ATHLONE[1], b[2], b[3]));
    if (near.length) r.via = near[0][1];
  }
  list.sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
  catalogCache.set(pack, list);
  return list;
}

export interface DayTrip {
  trip: PackTrip;
  /** Seconds added to the trip's own times to put them on today's clock. */
  shiftS: number;
}

export interface Direction {
  /** Where these trips end. */
  to: string;
  trips: DayTrip[];
}

/** A route's trips on a day (0 = today, 1 = tomorrow), by where they end, busiest first. */
export function routeDay(pack: BusPack, info: RouteInfo, nowMs: number, dayOffset = 0): Direction[] {
  const day = addDays(serviceDateOf(nowMs), dayOffset);
  const pd = servicePackDay(pack, packDay(pack.start, day));
  if (!pd) return [];
  const runs = packIndex(pack).servicesOnDay(pd.idx);
  const routes = new Set(info.indexes);
  const by = new Map<string, Direction>();
  for (const trip of pack.trips) {
    if (!routes.has(trip[1]) || !runs[trip[2]]) continue;
    const to = pack.stops[trip[4][trip[4].length - 1][0]][1];
    let d = by.get(to);
    if (!d) by.set(to, (d = { to, trips: [] }));
    d.trips.push({ trip, shiftS: dayOffset * 86_400 });
  }
  for (const d of by.values()) d.trips.sort((a, b) => a.trip[4][0][3] - b.trip[4][0][3]);
  return [...by.values()].sort((a, b) => b.trips.length - a.trips.length);
}

/** The next time each route leaves a stop in Athlone (or, for others, its first stop) today, or its first one tomorrow (`dayOffset` 1). */
export function nextDepartures(pack: BusPack, nowMs: number, dayOffset = 0): Map<string, number> {
  const today = serviceDateOf(nowMs);
  const nowS = dayOffset ? 0 : serviceSeconds(nowMs, today);
  const pd = servicePackDay(pack, packDay(pack.start, addDays(today, dayOffset)));
  const out = new Map<string, number>();
  if (!pd) return out;
  const runs = packIndex(pack).servicesOnDay(pd.idx);
  const infoOf = new Map(routeCatalog(pack).flatMap((r) => r.indexes.map((i) => [i, r] as const)));
  const inTown = pack.stops.map((s) => haversineM(ATHLONE[0], ATHLONE[1], s[2], s[3]) <= IN_ATHLONE_M);
  for (const [, route, service, , calls] of pack.trips) {
    const info = infoOf.get(route);
    if (!info || !runs[service]) continue;
    const call = info.area === "nearby" ? calls[0] : calls.find((c, i) => i < calls.length - 1 && inTown[c[0]] && c[3] * 60 >= nowS);
    if (!call || call[3] * 60 < nowS) continue;
    const prev = out.get(info.key);
    if (prev === undefined || call[3] * 60 < prev) out.set(info.key, call[3] * 60);
  }
  return out;
}
