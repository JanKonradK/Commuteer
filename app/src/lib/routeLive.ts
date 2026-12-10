// Live headways and bunching (#133). Buses of one route + direction are ordered by distance
// along the route; the gap between neighbours is the time the follower needs to reach the
// leader's position, from empirical segment running times (#085) where known, else the
// timetable. A pair is `bunched` when that gap is < 40% of the scheduled headway.

import type { BusPack } from "./buses";
import type { BandPeriod } from "./busOdds";
import { haversineM, type ScheduledTripStop, shapeUsable } from "./realWorld";
import { segmentStat, type SegmentsTable } from "./segments";
import type { TripShape } from "./shapes";
import { packDay, serviceDateOf, serviceSeconds } from "./serviceClock";

export const BUNCH_RATIO = 0.4;

export interface RouteLiveBus {
  tripId: string;
  route: string;
  headsign: string;
  stops: ScheduledTripStop[];
  /** Metres along the route now (shape metres when `shape` is usable). */
  alongM: number;
  shape?: TripShape | null;
}

export interface HeadwayEntry {
  tripId: string;
  alongM: number;
  /** Minutes until this bus reaches the bus ahead's current position; null for the leader. */
  gapAheadMin: number | null;
  bunched: boolean;
}

export interface RouteHeadways {
  route: string;
  headsign: string;
  scheduledHeadwayMin: number | null;
  /** Leader first. */
  buses: HeadwayEntry[];
  bunchedCount: number;
}

/** Cumulative metres at each stop (shape distM when usable, else chord lengths). */
function stopDistances(stops: ScheduledTripStop[], shape?: TripShape | null): number[] {
  if (shapeUsable(stops, shape)) return shape.callDistM as number[];
  const out = [0];
  for (let i = 1; i < stops.length; i++) out.push(out[i - 1] + haversineM(stops[i - 1].lat, stops[i - 1].lon, stops[i].lat, stops[i].lon));
  return out;
}

/** Seconds from the first stop to `alongM`, using segment medians (+ dwell) where available. */
export function travelSecondsTo(
  stops: ScheduledTripStop[],
  alongM: number,
  opts: { route: string; segments?: SegmentsTable | null; period?: BandPeriod | null; shape?: TripShape | null },
): number {
  if (stops.length < 2) return 0;
  const dist = stopDistances(stops, opts.shape);
  let t = 0;
  for (let i = 0; i < stops.length - 1; i++) {
    const st = opts.segments ? segmentStat(opts.segments, opts.route, stops[i].stopId, stops[i + 1].stopId, opts.period) : null;
    const run = st ? st.runP50S : Math.max(30, (stops[i + 1].arriveMin - stops[i].departMin) * 60);
    const d0 = dist[i];
    const d1 = dist[i + 1];
    if (alongM <= d1 || i === stops.length - 2) {
      const f = d1 > d0 ? Math.max(0, Math.min(1, (alongM - d0) / (d1 - d0))) : 0;
      return t + f * run;
    }
    const next = i + 2 < stops.length && opts.segments ? segmentStat(opts.segments, opts.route, stops[i + 1].stopId, stops[i + 2].stopId, opts.period) : null;
    t += run + Math.max(0, next?.dwellP50S ?? (stops[i + 1].departMin - stops[i + 1].arriveMin) * 60);
  }
  return t;
}

/**
 * Scheduled headway (median gap in minutes between first-stop departures) for a route and
 * headsign on today's service, within ±`windowMin` of now. Null with fewer than 2 trips.
 */
export function scheduledHeadwayMin(pack: BusPack, route: string, headsign: string, now: Date | number, windowMin = 90): number | null {
  const today = serviceDateOf(now);
  const idx = packDay(pack.start, today);
  if (idx < 0 || idx >= pack.days) return null;
  const nowMin = serviceSeconds(now, today) / 60;
  const starts: number[] = [];
  for (const [, ri, si, h, calls] of pack.trips) {
    if (h !== headsign || pack.routes[ri][1] !== route || pack.services[si][idx] !== "1" || !calls.length) continue;
    const d = calls[0][3];
    if (Math.abs(d - nowMin) <= windowMin) starts.push(d);
  }
  starts.sort((a, b) => a - b);
  const gaps = starts.slice(1).map((s, i) => s - starts[i]).filter((g) => g > 0);
  if (!gaps.length) return null;
  gaps.sort((a, b) => a - b);
  const m = gaps.length >> 1;
  return gaps.length % 2 ? gaps[m] : (gaps[m - 1] + gaps[m]) / 2;
}

/**
 * Headways for every route + direction among `buses`. `headwayMin` gives the scheduled
 * headway per route/headsign (e.g. from `scheduledHeadwayMin`).
 */
export function liveHeadways(
  buses: RouteLiveBus[],
  opts: {
    segments?: SegmentsTable | null;
    period?: BandPeriod | null;
    headwayMin: (route: string, headsign: string) => number | null;
  },
): RouteHeadways[] {
  const groups = new Map<string, RouteLiveBus[]>();
  for (const b of buses) {
    if (!Number.isFinite(b.alongM)) continue;
    const k = `${b.route}\u0000${b.headsign}`;
    let g = groups.get(k);
    if (!g) groups.set(k, (g = []));
    g.push(b);
  }
  const out: RouteHeadways[] = [];
  for (const g of groups.values()) {
    g.sort((a, b) => b.alongM - a.alongM); // leader (furthest along) first
    const { route, headsign } = g[0];
    const sched = opts.headwayMin(route, headsign);
    const entries: HeadwayEntry[] = g.map((b, i) => {
      if (i === 0) return { tripId: b.tripId, alongM: b.alongM, gapAheadMin: null, bunched: false };
      const lead = g[i - 1];
      // Time along the follower's own stop pattern from its position to the leader's.
      const o = { route, segments: opts.segments, period: opts.period, shape: b.shape };
      const gapS = travelSecondsTo(b.stops, lead.alongM, o) - travelSecondsTo(b.stops, b.alongM, o);
      const gapAheadMin = Math.max(0, Math.round((gapS / 60) * 10) / 10);
      return { tripId: b.tripId, alongM: b.alongM, gapAheadMin, bunched: sched !== null && gapAheadMin < BUNCH_RATIO * sched };
    });
    // The leader of a bunched pair is bunched too.
    for (let i = 1; i < entries.length; i++) if (entries[i].bunched) entries[i - 1].bunched = true;
    out.push({ route, headsign, scheduledHeadwayMin: sched, buses: entries, bunchedCount: entries.filter((e) => e.bunched).length });
  }
  return out;
}
