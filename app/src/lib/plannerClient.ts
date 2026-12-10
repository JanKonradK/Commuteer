// Async planner facade (#195) with a 30 s plan cache (#227).
//
// RAPTOR runs on the main thread (decision #1: a worker only if a #150 trace shows a planning
// long task > 50 ms); callers only ever see `plan()` returning a promise, so a worker can be
// dropped in behind it later. The same query within 30 s reuses the schedule itineraries and
// only re-runs the live re-timing pass.

import { type BusPack, loadPack } from "./buses";
import type { BusBands } from "./busOdds";
import { type LatLonName, raptorArriveBy, type RaptorJourney, raptorPlan, type RaptorQuery, type VirtualTrip } from "./raptor";

/** When the user wants to travel (#202). `atMs` is ignored for "now" (the clock is read at plan time). */
export interface PlanWhen {
  mode: "now" | "depart" | "arrive";
  atMs: number;
}

export interface PlanRequest {
  from: LatLonName;
  to: LatLonName;
  when: PlanWhen;
  walkSpeedMps?: number;
  maxWalkM?: number;
  virtualTrips?: VirtualTrip[];
  excludeTripIds?: string[];
  bands?: BusBands | null;
}

export interface PlanResult {
  journeys: RaptorJourney[];
  /** True when the schedule search was served from the cache (only re-timed). */
  cached: boolean;
  /** When the schedule search ran (ms). */
  plannedAtMs: number;
}

export interface PlannerEngine {
  plan: (pack: BusPack, q: RaptorQuery) => RaptorJourney[];
  arriveBy: (pack: BusPack, q: RaptorQuery, nowMs?: number) => RaptorJourney[];
}

export interface PlannerClientOptions {
  getPack?: () => BusPack | Promise<BusPack>;
  engine?: PlannerEngine;
  /** Live re-timing (#197): gets copies of the schedule journeys, returns the live ones. */
  retime?: (journeys: RaptorJourney[], req: PlanRequest) => RaptorJourney[] | Promise<RaptorJourney[]>;
  now?: () => number;
  ttlMs?: number;
  maxEntries?: number;
}

export const PLAN_CACHE_TTL_MS = 30_000;

const round5 = (x: number) => Math.round(x * 1e5) / 1e5;

/** Cache key: same places, same intent, same minute (or "now"), same options. */
export function planKey(req: PlanRequest): string {
  const t = req.when.mode === "now" ? "now" : String(Math.floor(req.when.atMs / 60_000));
  return [
    round5(req.from.lat),
    round5(req.from.lon),
    round5(req.to.lat),
    round5(req.to.lon),
    req.when.mode,
    t,
    req.walkSpeedMps ?? "",
    req.maxWalkM ?? "",
    (req.virtualTrips ?? []).map((v) => v.id).join(","),
    [...(req.excludeTripIds ?? [])].sort().join(","),
  ].join("|");
}

const clone = (js: RaptorJourney[]): RaptorJourney[] =>
  js.map((j) => ({ ...j, legs: j.legs.map((l) => ({ ...l, polyline: l.polyline })), fallback: j.fallback && { ...j.fallback } }));

export interface PlannerClient {
  plan(req: PlanRequest): Promise<PlanResult>;
  clear(): void;
  readonly size: number;
}

export function createPlannerClient(opts: PlannerClientOptions = {}): PlannerClient {
  const getPack = opts.getPack ?? loadPack;
  const engine: PlannerEngine = opts.engine ?? { plan: raptorPlan, arriveBy: raptorArriveBy };
  const now = opts.now ?? Date.now;
  const ttl = opts.ttlMs ?? PLAN_CACHE_TTL_MS;
  const max = opts.maxEntries ?? 20;
  const cache = new Map<string, { at: number; journeys: RaptorJourney[] }>();

  const retime = async (journeys: RaptorJourney[], req: PlanRequest) =>
    opts.retime ? await opts.retime(clone(journeys), req) : clone(journeys);

  return {
    async plan(req) {
      const t = now();
      const key = planKey(req);
      const hit = cache.get(key);
      if (hit && t - hit.at < ttl) {
        return { journeys: await retime(hit.journeys, req), cached: true, plannedAtMs: hit.at };
      }
      const pack = await getPack();
      const q: RaptorQuery = {
        from: req.from,
        to: req.to,
        at: req.when.mode === "now" ? t : req.when.atMs,
        walkSpeedMps: req.walkSpeedMps,
        maxWalkM: req.maxWalkM,
        virtualTrips: req.virtualTrips,
        excludeTripIds: req.excludeTripIds,
        bands: req.bands,
      };
      const journeys = req.when.mode === "arrive" ? engine.arriveBy(pack, q, t) : engine.plan(pack, q);
      cache.delete(key);
      cache.set(key, { at: t, journeys });
      while (cache.size > max) cache.delete(cache.keys().next().value!);
      return { journeys: await retime(journeys, req), cached: false, plannedAtMs: t };
    },
    clear() {
      cache.clear();
    },
    get size() {
      return cache.size;
    },
  };
}

/** The app's planner (flag `raptor`). */
export const plannerClient = createPlannerClient();
