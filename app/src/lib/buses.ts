// Bus departures from the offline Midlands timetable pack, plus live delays.
// The pack is built by `commuteer-buses pack` (src/commuteer/buses/pack.py).

import { resolveRouteColor } from "../brand";
import { tripById, tripStopSchedule } from "./packIndex";
import { acceptFix, feedClockSkew, serverDateMs, setFeedClockSkewMs, tripFixWindow } from "./realWorld";
import { addDays, compactDate, packDay, secondsIntoDay, serviceDateOf, serviceSeconds } from "./serviceClock";
import { load, save } from "./storage";

export const BUS_LIVE_URL = "https://vr7lgty7tcare3y6qvjqhx22di0rcdyj.lambda-url.eu-north-1.on.aws/";
const MAX_FEED_AGE_S = 5 * 60;

/** id, short name, operator, and (format /2, #106/#109) official route_color / route_text_color ("" = unset). */
export type PackRoute = [string, string, string, string?, string?];
/** stop index, sequence, arrive_min, depart_min, and (format /2) metres along the trip's shape. */
export type PackCall = [number, number, number, number, number?];
/** trip_id, route index, service index, headsign, calls, and (format /2) index into bus-shapes.json. */
export type PackTripTuple = [string, number, number, string, PackCall[], number?];

export interface BusPack {
  format: string; // commuteer-bus-pack/1 or /2 (only optional trailing fields added)
  start: string; // YYYY-MM-DD: day 0 of each service bitmask
  days: number;
  stops: [string, string, number, number][]; // id, name, lat, lon
  routes: PackRoute[];
  services: string[]; // "0101..." one char per day from `start`
  trips: PackTripTuple[];
}

export interface StopGroup {
  key: string; // stable id: first stop id of the group
  name: string;
  stops: number[]; // stop indices (e.g. one per direction)
}

export interface BusDeparture {
  tripId: string;
  route: string;
  headsign: string;
  serviceDate: string; // YYYYMMDD
  fromSeq: number;
  toSeq: number;
  departS: number; // scheduled, seconds since local midnight of `day0` (can exceed a day)
  arriveS: number;
  departDelayS: number | null; // live, null if unknown
  arriveDelayS: number | null;
  canceled: boolean;
  skipped?: boolean; // boarding or destination stop is not served
  feedAt?: number; // feed timestamp, milliseconds since the epoch
  /** The live feed was too old to trust: delays dropped, only fresh vehicles kept (#031). */
  feedStale?: boolean;
  departureUpdate?: BusTimeUpdate | null;
  arrivalUpdate?: BusTimeUpdate | null;
  vehicle?: BusVehicle | null; // the bus's last GPS position, when it is running
  /** Past pack expiry: timetable projected from the same weekday of the last valid week (#096). */
  projected?: boolean;
}

/** A GPS fix from the TFI vehicle feed. */
export interface BusVehicle {
  lat: number;
  lon: number;
  t: number; // ms since the epoch (GPS time)
  bearing: number | null;
  seq?: number | null;
  status?: number | null; // 0 incoming at, 1 stopped at, 2 in transit to
}

export interface BusTimeUpdate {
  delayS: number;
  source: "stop" | "carried";
  stopId: string;
  sequence: number;
}

const KM_PER_DEG = 111.2;
function km(a: [number, number], b: [number, number]): number {
  const dx = (a[1] - b[1]) * KM_PER_DEG * Math.cos((a[0] * Math.PI) / 180);
  return Math.hypot((a[0] - b[0]) * KM_PER_DEG, dx);
}

const groupCache = new WeakMap<BusPack, StopGroup[]>();
/** Stops with the same name within 1 km are one place (typically one per direction). Cached per pack. */
export function groupStops(pack: BusPack): StopGroup[] {
  let hit = groupCache.get(pack);
  if (!hit) groupCache.set(pack, (hit = computeGroups(pack)));
  return hit;
}

function computeGroups(pack: BusPack): StopGroup[] {
  const groups: (StopGroup & { at: [number, number] })[] = [];
  pack.stops.forEach(([id, name, lat, lon], i) => {
    const g = groups.find((x) => x.name === name && km(x.at, [lat, lon]) < 1);
    if (g) g.stops.push(i);
    else groups.push({ key: id, name, stops: [i], at: [lat, lon] });
  });
  // Same name, different place: add a number so the picker stays unambiguous.
  const seen = new Map<string, number>();
  return groups
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(({ key, name, stops }) => {
      const n = (seen.get(name) ?? 0) + 1;
      seen.set(name, n);
      return { key, name: n > 1 ? `${name} (${n})` : name, stops };
    });
}

export function packExpired(pack: BusPack, now: Date): boolean {
  return packDay(pack.start, serviceDateOf(now)) >= pack.days;
}

/** Whole service days left in the pack, counting today (0 = expired, negative = days past). */
export function packDaysLeft(pack: BusPack, now: Date | number): number {
  return pack.days - packDay(pack.start, serviceDateOf(now));
}

/** Warn this many days before the pack runs out (#096). */
export const PACK_WARN_DAYS = 14;

export function packExpiryStatus(pack: BusPack, now: Date | number): { daysLeft: number; warn: boolean; expired: boolean } {
  const daysLeft = packDaysLeft(pack, now);
  return { daysLeft, warn: daysLeft <= PACK_WARN_DAYS, expired: daysLeft <= 0 };
}

/**
 * Pack day to read services from for `dayIdx` (#096). Inside the pack it is the day itself;
 * past expiry it is the same weekday of the last valid week, flagged `projected`. Null before
 * the pack starts, or when the pack is shorter than a week (no full week to project from).
 */
export function servicePackDay(pack: BusPack, dayIdx: number): { idx: number; projected: boolean } | null {
  if (dayIdx < 0) return null;
  if (dayIdx < pack.days) return { idx: dayIdx, projected: false };
  if (pack.days < 7) return null;
  const idx = dayIdx - 7 * Math.ceil((dayIdx - (pack.days - 1)) / 7);
  return idx >= 0 ? { idx, projected: true } : null;
}

/** Official colour fields for a route index (format /2), empty for /1 packs. */
export function routeOfficialColors(pack: BusPack, routeIdx: number): { color: string | null; textColor: string | null } {
  const r = pack.routes[routeIdx];
  return { color: r?.[3] || null, textColor: r?.[4] || null };
}

/** Rendered colour of a route (#109): brand for A1/A2/rail, official if it passes the rule, else neutral. */
export function routeColor(pack: BusPack | null, route: string): string {
  if (!pack) return resolveRouteColor(route);
  const idx = pack.routes.findIndex((r) => r[1].toUpperCase() === route.toUpperCase());
  return resolveRouteColor(route, idx >= 0 ? routeOfficialColors(pack, idx).color : null);
}

/**
 * Boarding/alighting call pairs for one trip: each origin call paired with the first
 * destination call after it, and only when no later origin call comes first (#033).
 * A loop that calls its terminus twice can therefore be boarded on its second pass.
 */
export function callPairs(
  calls: BusPack["trips"][number][4],
  fromSet: Set<number>,
  toSet: Set<number>,
): [number, number][] {
  const out: [number, number][] = [];
  let lastFrom = -1;
  for (let k = 0; k < calls.length; k++) {
    if (toSet.has(calls[k][0]) && lastFrom >= 0) {
      out.push([lastFrom, k]);
      lastFrom = -1;
    }
    if (fromSet.has(calls[k][0])) lastFrom = k;
  }
  return out;
}

/** Scheduled trips calling at `from` and later at `to`, departing within the window. */
export function busDepartures(
  pack: BusPack,
  from: StopGroup,
  to: StopGroup,
  now: Date,
  horizonMin = 180,
  lookbackMin = 2,
): BusDeparture[] {
  const fromSet = new Set(from.stops);
  const toSet = new Set(to.stops);
  const today = serviceDateOf(now);
  const nowS = serviceSeconds(now, today);
  const out: BusDeparture[] = [];
  // Yesterday's trips can run past midnight (GTFS times above 24:00).
  for (const offset of [-1, 0, 1]) {
    const day = addDays(today, offset);
    const pd = servicePackDay(pack, packDay(pack.start, day));
    if (!pd) continue;
    const idx = pd.idx;
    for (const [tripId, route, service, headsign, calls] of pack.trips) {
      if (pack.services[service][idx] !== "1") continue;
      for (const [i, j] of callPairs(calls, fromSet, toSet)) {
        const departS = (calls[i][3] + offset * 1440) * 60;
        if (departS < nowS - lookbackMin * 60 || departS > nowS + horizonMin * 60) continue;
        out.push({
          tripId,
          route: pack.routes[route][1],
          headsign,
          serviceDate: compactDate(day),
          fromSeq: calls[i][1],
          toSeq: calls[j][1],
          departS,
          arriveS: (calls[j][2] + offset * 1440) * 60,
          departDelayS: null,
          arriveDelayS: null,
          canceled: false,
          ...(pd.projected ? { projected: true } : {}),
        });
      }
    }
  }
  return out.sort((a, b) => a.departS - b.departS);
}

/**
 * Stop arrival board (#122): every trip departing any stop of `group` in the next
 * `horizonMin` minutes, all routes and directions. `toSeq` is the trip's last call so live
 * delays and vehicles attach as usual; trips ending at this stop are left out.
 */
export function stopBoardDepartures(pack: BusPack, group: StopGroup, now: Date, horizonMin = 60, lookbackMin = 2): BusDeparture[] {
  const stopSet = new Set(group.stops);
  const today = serviceDateOf(now);
  const nowS = serviceSeconds(now, today);
  const out: BusDeparture[] = [];
  for (const offset of [-1, 0, 1]) {
    const day = addDays(today, offset);
    const pd = servicePackDay(pack, packDay(pack.start, day));
    if (!pd) continue;
    for (const [tripId, route, service, headsign, calls] of pack.trips) {
      if (pack.services[service][pd.idx] !== "1") continue;
      for (let k = 0; k < calls.length - 1; k++) {
        if (!stopSet.has(calls[k][0])) continue;
        const departS = (calls[k][3] + offset * 1440) * 60;
        if (departS < nowS - lookbackMin * 60 || departS > nowS + horizonMin * 60) continue;
        const last = calls[calls.length - 1];
        out.push({
          tripId,
          route: pack.routes[route][1],
          headsign,
          serviceDate: compactDate(day),
          fromSeq: calls[k][1],
          toSeq: last[1],
          departS,
          arriveS: (last[2] + offset * 1440) * 60,
          departDelayS: null,
          arriveDelayS: null,
          canceled: false,
          ...(pd.projected ? { projected: true } : {}),
        });
      }
    }
  }
  return out.sort((a, b) => a.departS - b.departS);
}

/** How many calls the bus still makes before reaching `seq` (null without a vehicle stop sequence). */
export function stopsAway(pack: BusPack, d: Pick<BusDeparture, "tripId" | "fromSeq" | "vehicle">): number | null {
  const seq = d.vehicle?.seq;
  if (seq === null || seq === undefined) return null;
  const trip = tripById(pack, d.tripId);
  if (!trip) return null;
  const at = trip[4].findIndex((c) => c[1] === seq);
  const to = trip[4].findIndex((c) => c[1] === d.fromSeq);
  if (at < 0 || to < 0) return null;
  return Math.max(0, to - at);
}

interface LiveVehicle {
  date: string;
  lat: number;
  lon: number;
  t: number;
  bearing: number | null;
  seq?: number | null;
  status?: number | null;
}

interface LiveTrip {
  date: string;
  canceled: boolean;
  stops: [number | null, string, number | null, number | null, boolean][];
}

/** GTFS-Realtime rule: a stop's delay is the latest update at or before it in the trip. */
export function delayAt(live: LiveTrip, seq: number, kind: "arrival" | "departure"): number | null {
  return updateAt(live, seq, kind)?.delayS ?? null;
}

/** Earlier calls propagate their departure delay, including any time recovered at a stop. */
export function updateAt(live: LiveTrip, seq: number, kind: "arrival" | "departure"): BusTimeUpdate | null {
  let update: BusTimeUpdate | null = null;
  for (const [s, stopId, arr, dep, skipped] of live.stops) {
    if (s === null || s > seq || skipped) continue;
    const value = s === seq && kind === "arrival" ? (arr ?? dep) : (dep ?? arr);
    if (value !== null && Number.isFinite(value) && (!update || s >= update.sequence)) {
      update = { delayS: value, source: s === seq ? "stop" : "carried", stopId, sequence: s };
    }
  }
  return update;
}

/** Trip ids per `?trips=` request and how many requests run at once (#032). */
export const LIVE_BATCH_SIZE = 50;
export const LIVE_BATCH_CONCURRENCY = 3;

/** Run `fn` over `items` with at most `limit` in flight; results keep input order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(0, Math.min(limit, items.length)) }, worker));
  return out;
}

/** True when the stop with sequence `seq` is marked skipped in the live trip (#034). */
export function isSkipped(live: LiveTrip | null | undefined, seq: number): boolean {
  return !!live?.stops.some(([s, , , , skipped]) => skipped && s === seq);
}

/**
 * Live delays and vehicles for departures. A stale feed no longer throws (#031): its
 * departures come back with `feedStale: true` and no delays, keeping only vehicles whose own
 * fix is fresh. HTTP errors still throw. With `pack`, fixes pass the acceptance gate (#027).
 */
export async function withLiveDelays(
  deps: BusDeparture[],
  timeoutMs = 8000,
  opts: { pack?: BusPack | null } = {},
): Promise<BusDeparture[]> {
  if (deps.length === 0) return deps;
  const ids = [...new Set(deps.map((d) => d.tripId))];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const trips: Record<string, LiveTrip> = {};
    const timestamps: Record<string, number> = {};
    const vehicles: Record<string, LiveVehicle> = {};
    const stale = new Set<string>();
    const deviceNowMs = Date.now();
    let ageNowMs = deviceNowMs;
    const batches: string[][] = [];
    for (let i = 0; i < ids.length; i += LIVE_BATCH_SIZE) batches.push(ids.slice(i, i + LIVE_BATCH_SIZE));
    const bodies = await mapLimit(batches, LIVE_BATCH_CONCURRENCY, async (batch) => {
      const res = await fetch(`${BUS_LIVE_URL}?trips=${batch.map(encodeURIComponent).join(",")}`, {
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`live buses: HTTP ${res.status}`);
      const body = (await res.json()) as {
        feed_timestamp: number; trips: Record<string, LiveTrip>; vehicles?: Record<string, LiveVehicle>;
      };
      return { batch, body, serverMs: serverDateMs(res) };
    });
    for (const { batch, body, serverMs } of bodies) {
      // #015: correct for a phone clock that runs fast or slow.
      const skew = feedClockSkew(body.feed_timestamp, deviceNowMs, serverMs);
      setFeedClockSkewMs(skew.skewMs);
      ageNowMs = deviceNowMs - skew.skewMs;
      const staleSkew = skew.trusted || skew.skewMs < 0 ? skew.skewMs : 0;
      const age = (deviceNowMs - staleSkew) / 1000 - body.feed_timestamp;
      const fresh = Number.isFinite(age) && age <= MAX_FEED_AGE_S && age >= -60;
      if (fresh) {
        Object.assign(trips, body.trips ?? {});
        for (const id of batch) timestamps[id] = body.feed_timestamp * 1000;
      } else {
        for (const id of batch) stale.add(id);
      }
      // Vehicles carry their own time: keep each one that is itself fresh.
      for (const [id, v] of Object.entries(body.vehicles ?? {})) {
        if (Number.isFinite(v.t) && ageNowMs - v.t * 1000 <= MAX_FEED_AGE_S * 1000) vehicles[id] = v;
      }
    }
    return deps.map((d) => {
      const v = vehicles[d.tripId];
      let vehicle: BusVehicle | null = v && (!v.date || v.date === d.serviceDate)
        ? { lat: v.lat, lon: v.lon, t: v.t * 1000, bearing: v.bearing, seq: v.seq ?? null, status: v.status ?? null } : null;
      if (vehicle && opts.pack) {
        vehicle = acceptFix(d.tripId, vehicle, tripFixWindow(tripStopSchedule(opts.pack, d.tripId), d.serviceDate));
      }
      if (stale.has(d.tripId)) return { ...d, feedStale: true, ...(vehicle ? { vehicle } : {}) };
      const live = trips[d.tripId];
      if (!live || live.date !== d.serviceDate) return vehicle ? { ...d, vehicle, feedAt: timestamps[d.tripId] } : d;
      const departureUpdate = updateAt(live, d.fromSeq, "departure");
      const arrivalUpdate = updateAt(live, d.toSeq, "arrival");
      return {
        ...d,
        canceled: live.canceled,
        skipped: isSkipped(live, d.fromSeq) || isSkipped(live, d.toSeq),
        departDelayS: departureUpdate?.delayS ?? null,
        arriveDelayS: arrivalUpdate?.delayS ?? null,
        departureUpdate,
        arrivalUpdate,
        vehicle,
        feedAt: timestamps[d.tripId],
      };
    });
  } finally {
    clearTimeout(timer);
  }
}

/** Apply the time window after live delays, so late buses remain visible. */
export function upcomingBuses(deps: BusDeparture[], now: Date): BusDeparture[] {
  const nowS = Math.floor(secondsIntoDay(now));
  const departure = (d: BusDeparture) => d.departS + (d.departDelayS ?? 0);
  return deps.filter((d) => departure(d) >= nowS - 120).sort((a, b) => departure(a) - departure(b));
}

let packPromise: Promise<BusPack> | null = null;
let packOverride: BusPack | null = null;

/**
 * The data bundle (#087) swaps in a downloaded pack. A new object, so every per-pack
 * WeakMap index (#006) invalidates. `null` returns to the bundled copy.
 */
export function setPackOverride(pack: BusPack | null): void {
  packOverride = pack;
}

/** The bundled pack (~1.5 MB), loaded on first use rather than at app start. */
export function loadBundledPack(): Promise<BusPack> {
  packPromise ??= import("../data/bus-pack.json").then((m) => m.default as unknown as BusPack);
  return packPromise;
}

/** The active pack: a downloaded bundle pack when one is swapped in, else the bundled copy. */
export function loadPack(): Promise<BusPack> {
  return packOverride ? Promise.resolve(packOverride) : loadBundledPack();
}

export const busPrefs = {
  get: () => load("busCommute", { from: "8330B455691", to: "8290B1520801" }), // Athlone Stn -> Ballymahon
  set: (v: { from: string; to: string }) => save("busCommute", v),
};
