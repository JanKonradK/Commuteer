// Lookup tables over a bus pack, built once per pack object. A new pack (e.g. after
// an update) is a new key, so nothing stale survives a swap.

import { type BusPack, canBoard, groupStops, type StopGroup } from "./buses";
import { LruCache } from "./lru";
import type { ScheduledTripStop } from "./realWorld";
import { addDays, compactDate, packDay, serviceDateOf, serviceSeconds } from "./serviceClock";

/** Trip stop schedules kept per pack (#079): bounded so a long session can't grow without limit. */
export const SCHEDULE_CACHE_MAX = 500;

export type PackTrip = BusPack["trips"][number];

export interface PackIndex {
  tripById: Map<string, PackTrip>;
  tripIdxById: Map<string, number>;
  /** stop index -> [trip index, call index] for every call at that stop. */
  callsByStop: Map<number, Array<[number, number]>>;
  /** 1 where a service runs on pack day `dayIdx`, else 0. */
  servicesOnDay(dayIdx: number): Uint8Array;
  groups: StopGroup[];
  /** stop index -> its stop group. */
  groupOfStop: Map<number, StopGroup>;
  /** Per-trip derived values (stop schedules, etc.), keyed by namespace; each namespace is an LRU. */
  memo: Map<string, LruCache<string, unknown>>;
  /** #192: the last `departuresByGroup` table, rebuilt at most once per minute and window. */
  depCache?: { key: string; table: Map<string, GroupDeparture[]> };
}

/** One scheduled departure from a stop group (#192), on today's service clock. */
export interface GroupDeparture {
  tripIdx: number;
  tripId: string;
  route: string;
  headsign: string;
  /** Index of the boarding call in the trip's calls. */
  boardIdx: number;
  /** Scheduled departure, seconds since today's service-day midnight (yesterday's 24:xx trips negative-shifted). */
  schedDepS: number;
  /** -1 = yesterday's service day, 0 = today's. */
  offset: -1 | 0;
  /** The trip's service date, YYYYMMDD. */
  date: string;
}

const cache = new WeakMap<BusPack, PackIndex>();

function build(pack: BusPack): PackIndex {
  const tripById = new Map<string, PackTrip>();
  const tripIdxById = new Map<string, number>();
  const callsByStop = new Map<number, Array<[number, number]>>();
  pack.trips.forEach((trip, ti) => {
    tripById.set(trip[0], trip);
    tripIdxById.set(trip[0], ti);
    trip[4].forEach(([stopIdx], ci) => {
      let list = callsByStop.get(stopIdx);
      if (!list) callsByStop.set(stopIdx, (list = []));
      list.push([ti, ci]);
    });
  });
  const days = new Map<number, Uint8Array>();
  const servicesOnDay = (dayIdx: number): Uint8Array => {
    let bits = days.get(dayIdx);
    if (!bits) {
      bits = new Uint8Array(pack.services.length);
      if (dayIdx >= 0 && dayIdx < pack.days) pack.services.forEach((s, i) => { bits![i] = s[dayIdx] === "1" ? 1 : 0; });
      days.set(dayIdx, bits);
    }
    return bits;
  };
  let groups: StopGroup[] | null = null;
  let groupOfStop: Map<number, StopGroup> | null = null;
  return {
    tripById,
    tripIdxById,
    callsByStop,
    servicesOnDay,
    get groups() {
      return (groups ??= groupStops(pack));
    },
    get groupOfStop() {
      if (!groupOfStop) {
        groupOfStop = new Map();
        for (const g of this.groups) for (const s of g.stops) groupOfStop.set(s, g);
      }
      return groupOfStop;
    },
    memo: new Map(),
  };
}

export function packIndex(pack: BusPack): PackIndex {
  let idx = cache.get(pack);
  if (!idx) cache.set(pack, (idx = build(pack)));
  return idx;
}

export function tripById(pack: BusPack, tripId: string): PackTrip | undefined {
  return packIndex(pack).tripById.get(tripId);
}

/** Cache `make()` per pack, namespace and trip, keeping at most `max` trips per namespace. */
export function memoTrip<T>(pack: BusPack, ns: string, tripId: string, make: () => T, max = SCHEDULE_CACHE_MAX): T {
  const { memo } = packIndex(pack);
  let m = memo.get(ns);
  if (!m) memo.set(ns, (m = new LruCache<string, unknown>(max)));
  const hit = m.get(tripId);
  if (hit !== undefined) return hit as T;
  const v = make();
  m.set(tripId, v);
  return v;
}

/** How many trips a memo namespace currently holds (for tests and diagnostics). */
export function memoSize(pack: BusPack, ns: string): number {
  return packIndex(pack).memo.get(ns)?.size ?? 0;
}

/** Full ordered stop schedule (coordinates + scheduled minutes) for a trip. */
export function tripStopSchedule(pack: BusPack, tripId: string): ScheduledTripStop[] {
  return memoTrip(pack, "schedule", tripId, () => {
    const trip = tripById(pack, tripId);
    return trip
      ? trip[4].map(([stopIndex, seq, arriveMin, departMin]) => {
          const s = pack.stops[stopIndex];
          return { stopIndex, stopId: s[0], name: s[1], seq, lat: s[2], lon: s[3], arriveMin, departMin };
        })
      : [];
  });
}

/**
 * #192: departures per stop group (key) scheduled in [now - 30 min, now + windowMin] (a late
 * bus scheduled a little earlier can still be caught), over
 * yesterday's and today's service days, sorted by time. Built once per minute per window and
 * cached on the pack index, so the co-pilot never scans every trip per stop.
 */
export function departuresByGroup(pack: BusPack, nowMs: number, windowMin = 60): Map<string, GroupDeparture[]> {
  const idx = packIndex(pack);
  const minute = Math.floor(nowMs / 60_000);
  const key = `${minute}|${windowMin}`;
  if (idx.depCache?.key === key) return idx.depCache.table;
  const today = serviceDateOf(nowMs);
  const nowS = serviceSeconds(nowMs, today);
  const fromS = nowS - 30 * 60;
  const toS = nowS + windowMin * 60;
  const days = ([-1, 0] as const).map((offset) => {
    const ymd = addDays(today, offset);
    return { offset, date: compactDate(ymd), active: idx.servicesOnDay(packDay(pack.start, ymd)) };
  });
  const table = new Map<string, GroupDeparture[]>();
  for (const g of idx.groups) {
    // First call of each trip at any stop of the group (as `calls.findIndex` did).
    const first = new Map<number, number>();
    for (const s of g.stops) {
      for (const [ti, ci] of idx.callsByStop.get(s) ?? []) {
        if (!canBoard(pack.trips[ti][4][ci])) continue;
        const prev = first.get(ti);
        if (prev === undefined || ci < prev) first.set(ti, ci);
      }
    }
    const out: GroupDeparture[] = [];
    for (const [ti, ci] of first) {
      const trip = pack.trips[ti];
      const calls = trip[4];
      if (ci >= calls.length - 1) continue;
      for (const { offset, date, active } of days) {
        if (!active[trip[2]]) continue;
        const schedDepS = (calls[ci][3] + offset * 1440) * 60;
        if (schedDepS < fromS || schedDepS > toS) continue;
        out.push({ tripIdx: ti, tripId: trip[0], route: pack.routes[trip[1]][1], headsign: trip[3], boardIdx: ci, schedDepS, offset, date });
      }
    }
    if (out.length) table.set(g.key, out.sort((a, b) => a.schedDepS - b.schedDepS));
  }
  idx.depCache = { key, table };
  return table;
}
