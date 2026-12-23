// RAPTOR journey planner (#195) over `packIndex` stop groups, with footpath precompute
// (#196), reverse arrive-by search (#203) and missed-connection fallbacks (#229).
//
// Model: a stop group (same-name stops, one per direction) is a node; walking between
// groups uses precomputed footpaths <= 400 m. Access and egress walks are per actual stop,
// so a bus boarded on the far side of the road costs the walk to that pole. Round k holds
// the earliest arrival with <= k vehicles; K = 3 rounds (<= 2 transfers). The result is the
// Pareto set on (arrival, transfers) with walk metres as tie-break.
//
// Times are seconds since Dublin midnight of the query's service date (like `planner.ts`
// `nowS`); yesterday's after-midnight trips and tomorrow's early trips are included.

import { type BusPack, canAlight, canBoard, servicePackDay } from "./buses";
import { type BusBands, delayDist, quantile } from "./busOdds";
import { packIndex } from "./packIndex";
import type { PlanLeg } from "./planner";
import { haversineM } from "./realWorld";
import { addDays, compactDate, packDay, serviceDateOf, serviceSeconds } from "./serviceClock";

// ---------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------

export const DEFAULT_WALK_MPS = 1.25;
export const STREET_FACTOR = 1.3;
export const FOOTPATH_MAX_M = 400;
export const FOOTPATH_CELL_M = 250;
export const MAX_ROUNDS = 3;
export const MIN_CHANGE_BUS_S = 60;
export const MIN_CHANGE_RAIL_S = 180;
/** Stops this far from the origin/destination can be walked to (planner `MAX_WALK_STOP_M`). */
export const DEFAULT_MAX_WALK_M = 1350;
/** A walk-only option is offered up to this straight-line distance. */
export const MAX_DIRECT_WALK_M = 2800;
 /** Arrive-by looks back at most this far before the deadline. */
export const MAX_JOURNEY_S = 5 * 3600;
/** A walk this short is "at the stop" (planner rule): no walk leg, no time. */
const AT_STOP_M = 40;

const INF = 0x3fffffff;

export type TransitMode = "bus" | "train" | "shuttle";

/** Walk time between two points (planner `walkSeconds`): street factor, at least 1 min, 0 when at the stop. */
export function walkSecondsFor(straightM: number, walkSpeedMps = DEFAULT_WALK_MPS): number {
  if (straightM <= AT_STOP_M) return 0;
  return Math.max(60, Math.ceil((straightM * STREET_FACTOR) / walkSpeedMps));
}

/** Minimum change time between two modes: 60 s bus <-> bus, 180 s when rail is involved. */
export function minChangeS(a: TransitMode, b: TransitMode): number {
  return a === "train" || b === "train" ? MIN_CHANGE_RAIL_S : MIN_CHANGE_BUS_S;
}

// ---------------------------------------------------------------------------------------
// Footpaths (#196)
// ---------------------------------------------------------------------------------------

/** Symmetric footpaths between stop groups, CSR layout: neighbours of g are `to[start[g]..start[g+1])`. */
export interface Footpaths {
  start: Int32Array;
  to: Int32Array;
  /** Street metres (straight line x 1.3). */
  metres: Float32Array;
  /** Walking seconds at the speed the table was built for. */
  seconds: Float32Array;
  walkSpeedMps: number;
}

interface GroupGeo {
  lat: Float64Array;
  lon: Float64Array;
  /** stop index -> group index. */
  groupOfStop: Int32Array;
}

const geoCache = new WeakMap<BusPack, GroupGeo>();

function groupGeo(pack: BusPack): GroupGeo {
  let g = geoCache.get(pack);
  if (g) return g;
  const groups = packIndex(pack).groups;
  const lat = new Float64Array(groups.length);
  const lon = new Float64Array(groups.length);
  const groupOfStop = new Int32Array(pack.stops.length).fill(-1);
  groups.forEach((grp, i) => {
    // Group position = its first stop (as the hub planner's `groupCoords`).
    const s = pack.stops[grp.stops[0]];
    lat[i] = s[2];
    lon[i] = s[3];
    for (const st of grp.stops) groupOfStop[st] = i;
  });
  g = { lat, lon, groupOfStop };
  geoCache.set(pack, g);
  return g;
}

const footCache = new WeakMap<BusPack, Map<number, Footpaths>>();

/** Equirectangular metres per degree, good to < 0.1% over 400 m. */
const M_PER_DEG = 111_195;

/**
 * Footpaths between stop groups <= `maxM` apart, found with a 250 m grid hash so only
 * neighbouring cells are compared. Cost = metres x 1.3 / walk speed. Cached per pack + speed.
 */
export function getFootpaths(pack: BusPack, walkSpeedMps = DEFAULT_WALK_MPS, maxM = FOOTPATH_MAX_M): Footpaths {
  let perPack = footCache.get(pack);
  if (!perPack) footCache.set(pack, (perPack = new Map()));
  const key = walkSpeedMps * 1e6 + maxM;
  const hit = perPack.get(key);
  if (hit) return hit;
  const fp = buildFootpaths(groupGeo(pack), walkSpeedMps, maxM);
  perPack.set(key, fp);
  return fp;
}

function buildFootpaths(geo: GroupGeo, walkSpeedMps: number, maxM: number): Footpaths {
  const n = geo.lat.length;
  const cosLat = Math.cos(((n ? geo.lat[0] : 53.4) * Math.PI) / 180);
  const cx = new Int32Array(n);
  const cy = new Int32Array(n);
  const cells = new Map<number, number[]>();
  const cellKey = (x: number, y: number) => x * 100_003 + y;
  for (let i = 0; i < n; i++) {
    cx[i] = Math.floor((geo.lon[i] * M_PER_DEG * cosLat) / FOOTPATH_CELL_M);
    cy[i] = Math.floor((geo.lat[i] * M_PER_DEG) / FOOTPATH_CELL_M);
    const k = cellKey(cx[i], cy[i]);
    let list = cells.get(k);
    if (!list) cells.set(k, (list = []));
    list.push(i);
  }
  const reach = Math.ceil(maxM / FOOTPATH_CELL_M);
  const adj: [number, number][][] = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i++) {
    for (let dx = -reach; dx <= reach; dx++) {
      for (let dy = -reach; dy <= reach; dy++) {
        const list = cells.get(cellKey(cx[i] + dx, cy[i] + dy));
        if (!list) continue;
        for (const j of list) {
          if (j <= i) continue; // each pair once, added both ways: symmetric by construction
          const d = haversineM(geo.lat[i], geo.lon[i], geo.lat[j], geo.lon[j]);
          if (d <= maxM) {
            adj[i].push([j, d]);
            adj[j].push([i, d]);
          }
        }
      }
    }
  }
  const start = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) start[i + 1] = start[i] + adj[i].length;
  const to = new Int32Array(start[n]);
  const metres = new Float32Array(start[n]);
  const seconds = new Float32Array(start[n]);
  for (let i = 0; i < n; i++) {
    let k = start[i];
    for (const [j, d] of adj[i]) {
      to[k] = j;
      metres[k] = d * STREET_FACTOR;
      seconds[k] = (d * STREET_FACTOR) / walkSpeedMps;
      k++;
    }
  }
  return { start, to, metres, seconds, walkSpeedMps };
}

// ---------------------------------------------------------------------------------------
// Patterns and the per-day timetable
// ---------------------------------------------------------------------------------------

/** Trips with the same route and stop sequence (pack-level, day-independent). */
interface BasePattern {
  route: number;
  stops: Int32Array;
  /** 1 per position where nobody may get on / off (e.g. set-down only). */
  noBoard: Uint8Array;
  noAlight: Uint8Array;
  trips: number[];
}

interface PackPatterns {
  patterns: BasePattern[];
  modeOfRoute: TransitMode[];
}

const patternCache = new WeakMap<BusPack, PackPatterns>();

function packPatterns(pack: BusPack): PackPatterns {
  let pp = patternCache.get(pack);
  if (pp) return pp;
  const byKey = new Map<string, BasePattern>();
  pack.trips.forEach((trip, ti) => {
    const calls = trip[4];
    let key = `${trip[1]}:`;
    for (const c of calls) key += c[5] ? `${c[0]}/${c[5]},` : `${c[0]},`;
    let p = byKey.get(key);
    if (!p) byKey.set(key, (p = { route: trip[1], stops: Int32Array.from(calls, (c) => c[0]),
        noBoard: Uint8Array.from(calls, (c) => (canBoard(c) ? 0 : 1)),
        noAlight: Uint8Array.from(calls, (c) => (canAlight(c) ? 0 : 1)),
        trips: [],
      }));
    p.trips.push(ti);
  });
  const modeOfRoute = pack.routes.map<TransitMode>((r) => (/rail/i.test(r[2]) ? "train" : "bus"));
  pp = { patterns: [...byKey.values()], modeOfRoute };
  patternCache.set(pack, pp);
  return pp;
}

/** A FIFO pattern instance for one query: trips sorted by departure, none overtakes another. */
interface Pattern {
  mode: TransitMode;
  /** pack route index, or -1 for a virtual trip. */
  route: number;
  label: string;
  /** node per position (group index, or virtual node). */
  nodes: Int32Array;
  /** pack stop index per position, -1 for a virtual stop. */
  stops: Int32Array;
  noBoard: Uint8Array;
  noAlight: Uint8Array;
  /** per trip row: pack trip index, or -(virtual index + 1). */
  tripRef: Int32Array;
  /** per trip row: service day offset (-1, 0, +1). */
  dayOff: Int8Array;
  /** [row * n + pos] seconds. */
  dep: Int32Array;
  arr: Int32Array;
  n: number;
  rows: number;
}

interface DayTimetable {
  serviceDate: string;
  patterns: Pattern[];
  /** group -> [pattern index, position] pairs (flat). */
  byNode: Int32Array[];
}

const dayCache = new WeakMap<BusPack, Map<string, DayTimetable>>();
const DAY_CACHE_MAX = 4;

/** Split rows (sorted by first departure) into FIFO chains: no trip overtakes another. */
function fifoChains(n: number, rows: { dep: Int32Array; arr: Int32Array }[]): number[][] {
  const chains: number[][] = [];
  rows.forEach((r, i) => {
    for (const ch of chains) {
      const last = rows[ch[ch.length - 1]];
      let ok = true;
      for (let p = 0; p < n && ok; p++) if (r.dep[p] < last.dep[p] || r.arr[p] < last.arr[p]) ok = false;
      if (ok) {
        ch.push(i);
        return;
      }
    }
    chains.push([i]);
  });
  return chains;
}

function buildDay(pack: BusPack, serviceDate: string): DayTimetable {
  const { patterns: base, modeOfRoute } = packPatterns(pack);
  const geo = groupGeo(pack);
  const dayBits: (Uint8Array | null)[] = [-1, 0, 1].map((off) => {
    const pd = servicePackDay(pack, packDay(pack.start, addDays(serviceDate, off)));
    return pd ? packIndex(pack).servicesOnDay(pd.idx) : null;
  });
  const patterns: Pattern[] = [];
  for (const bp of base) {
    const n = bp.stops.length;
    const rows: { ref: number; off: number; dep: Int32Array; arr: Int32Array }[] = [];
    for (let o = 0; o < 3; o++) {
      const bits = dayBits[o];
      if (!bits) continue;
      const shift = (o - 1) * 86400;
      for (const ti of bp.trips) {
        const trip = pack.trips[ti];
        if (!bits[trip[2]]) continue;
        const dep = new Int32Array(n);
        const arr = new Int32Array(n);
        const calls = trip[4];
        for (let p = 0; p < n; p++) {
          arr[p] = calls[p][2] * 60 + shift;
          dep[p] = calls[p][3] * 60 + shift;
        }
        rows.push({ ref: ti, off: o - 1, dep, arr });
      }
    }
    if (!rows.length) continue;
    rows.sort((a, b) => a.dep[0] - b.dep[0]);
    const route = pack.routes[bp.route];
    for (const chain of fifoChains(n, rows)) {
      const m = chain.length;
      const dep = new Int32Array(m * n);
      const arr = new Int32Array(m * n);
      const tripRef = new Int32Array(m);
      const dayOff = new Int8Array(m);
      chain.forEach((ri, r) => {
        dep.set(rows[ri].dep, r * n);
        arr.set(rows[ri].arr, r * n);
        tripRef[r] = rows[ri].ref;
        dayOff[r] = rows[ri].off;
      });
      patterns.push({
        mode: modeOfRoute[bp.route],
        route: bp.route,
        label: route[1],
        nodes: Int32Array.from(bp.stops, (s) => geo.groupOfStop[s]),
        stops: bp.stops,
        noBoard: bp.noBoard,
        noAlight: bp.noAlight,
        tripRef,
        dayOff,
        dep,
        arr,
        n,
        rows: m,
      });
    }
  }
  return { serviceDate, patterns, byNode: indexByNode(patterns, geo.lat.length) };
}

function indexByNode(patterns: Pattern[], nodeCount: number): Int32Array[] {
  const lists: number[][] = Array.from({ length: nodeCount }, () => []);
  patterns.forEach((p, pi) => {
    for (let pos = 0; pos < p.n; pos++) {
      const node = p.nodes[pos];
      if (node >= 0 && node < nodeCount) lists[node].push(pi, pos);
    }
  });
  return lists.map((l) => Int32Array.from(l));
}

function dayTimetable(pack: BusPack, serviceDate: string): DayTimetable {
  let m = dayCache.get(pack);
  if (!m) dayCache.set(pack, (m = new Map()));
  let tt = m.get(serviceDate);
  if (tt) {
    m.delete(serviceDate);
    m.set(serviceDate, tt);
    return tt;
  }
  tt = buildDay(pack, serviceDate);
  m.set(serviceDate, tt);
  while (m.size > DAY_CACHE_MAX) m.delete(m.keys().next().value!);
  return tt;
}

// ---------------------------------------------------------------------------------------
// Virtual trips (rail #198, shuttles #201)
// ---------------------------------------------------------------------------------------

export interface VirtualCall {
  name: string;
  lat: number;
  lon: number;
  /** Attach to this stop group (else the nearest group <= 400 m, else a new node). */
  stopGroupKey?: string;
  /** Seconds since midnight of the query's service date. */
  arriveS: number;
  departS: number;
}

export interface VirtualTrip {
  id: string;
  kind: TransitMode;
  label: string;
  headsign?: string;
  route?: string;
  calls: VirtualCall[];
}

interface VirtualNode {
  name: string;
  lat: number;
  lon: number;
}

interface QueryNet {
  patterns: Pattern[];
  byNode: Int32Array[];
  nodeCount: number;
  groupCount: number;
  vnodes: VirtualNode[];
  /** Footpaths incl. virtual nodes: node -> [neighbour, seconds, metres][] (virtual only). */
  extraFoot: Map<number, [number, number, number][]>;
  virtual: VirtualTrip[];
}

function buildNet(pack: BusPack, tt: DayTimetable, virtual: VirtualTrip[], walkSpeedMps: number): QueryNet {
  const geo = groupGeo(pack);
  const groupCount = geo.lat.length;
  if (!virtual.length) {
    return { patterns: tt.patterns, byNode: tt.byNode, nodeCount: groupCount, groupCount, vnodes: [], extraFoot: new Map(), virtual };
  }
  const groups = packIndex(pack).groups;
  const keyToGroup = new Map(groups.map((g, i) => [g.key, i]));
  const nameToGroup = new Map(groups.map((g, i) => [g.name.toLowerCase(), i]));
  const vnodes: VirtualNode[] = [];
  const vnodeByKey = new Map<string, number>();
  const extraFoot = new Map<number, [number, number, number][]>();
  const addFoot = (a: number, b: number, d: number) => {
    const m = d * STREET_FACTOR;
    const s = m / walkSpeedMps;
    for (const [x, y] of [[a, b], [b, a]]) {
      let l = extraFoot.get(x);
      if (!l) extraFoot.set(x, (l = []));
      l.push([y, s, m]);
    }
  };
  const nodeFor = (c: VirtualCall): number => {
    if (c.stopGroupKey && keyToGroup.has(c.stopGroupKey)) return keyToGroup.get(c.stopGroupKey)!;
    let best = -1;
    let bestD = FOOTPATH_MAX_M;
    for (let g = 0; g < groupCount; g++) {
      if (Math.abs(geo.lat[g] - c.lat) > 0.01) continue;
      const d = haversineM(c.lat, c.lon, geo.lat[g], geo.lon[g]);
      if (d <= 60 && d < bestD) {
        best = g;
        bestD = d;
      }
    }
    if (best >= 0) return best;
    const named = nameToGroup.get(c.name.toLowerCase());
    if (named !== undefined && haversineM(c.lat, c.lon, geo.lat[named], geo.lon[named]) <= FOOTPATH_MAX_M) return named;
    const vk = `${c.name}|${c.lat.toFixed(5)}|${c.lon.toFixed(5)}`;
    let v = vnodeByKey.get(vk);
    if (v === undefined) {
      v = groupCount + vnodes.length;
      vnodes.push({ name: c.name, lat: c.lat, lon: c.lon });
      vnodeByKey.set(vk, v);
      for (let g = 0; g < groupCount; g++) {
        if (Math.abs(geo.lat[g] - c.lat) > 0.005) continue;
        const d = haversineM(c.lat, c.lon, geo.lat[g], geo.lon[g]);
        if (d <= FOOTPATH_MAX_M) addFoot(v, g, d);
      }
      for (let w = groupCount; w < v; w++) {
        const o = vnodes[w - groupCount];
        const d = haversineM(c.lat, c.lon, o.lat, o.lon);
        if (d <= FOOTPATH_MAX_M) addFoot(v, w, d);
      }
    }
    return v;
  };
  const extra: Pattern[] = virtual.map((vt, vi) => {
    const n = vt.calls.length;
    return {
      mode: vt.kind,
      route: -1,
      label: vt.label,
      nodes: Int32Array.from(vt.calls, nodeFor),
      stops: new Int32Array(n).fill(-1),
      noBoard: new Uint8Array(n),
      noAlight: new Uint8Array(n),
      tripRef: Int32Array.of(-(vi + 1)),
      dayOff: Int8Array.of(0),
      dep: Int32Array.from(vt.calls, (c) => Math.round(c.departS)),
      arr: Int32Array.from(vt.calls, (c) => Math.round(c.arriveS)),
      n,
      rows: 1,
    };
  });
  const patterns = [...tt.patterns, ...extra];
  const nodeCount = groupCount + vnodes.length;
  const byNode = tt.byNode.slice();
  for (let v = groupCount; v < nodeCount; v++) byNode.push(new Int32Array(0));
  extra.forEach((p, k) => {
    const pi = tt.patterns.length + k;
    for (let pos = 0; pos < p.n; pos++) {
      const node = p.nodes[pos];
      const prev = byNode[node];
      const next = new Int32Array(prev.length + 2);
      next.set(prev);
      next[prev.length] = pi;
      next[prev.length + 1] = pos;
      byNode[node] = next;
    }
  });
  return { patterns, byNode, nodeCount, groupCount, vnodes, extraFoot, virtual };
}

// ---------------------------------------------------------------------------------------
// Query types
// ---------------------------------------------------------------------------------------

export interface LatLonName {
  lat: number;
  lon: number;
  name: string;
}

export interface RaptorQuery {
  from: LatLonName;
  to: LatLonName;
  /** Departure instant (forward) or arrival deadline (arrive-by), ms since the epoch or Date. */
  at: number | Date;
  walkSpeedMps?: number;
  maxWalkM?: number;
  /** Extra trips (rail boards, user shuttles), times relative to the query's service date. */
  virtualTrips?: VirtualTrip[];
  /** Trip ids to ignore (#197 live re-timing re-runs). */
  excludeTripIds?: Iterable<string>;
  /** Further departures after the first result (alternatives). Default 2. */
  alternatives?: number;
  /** Bands for p80 arrival (arrive-by) and nothing else. */
  bands?: BusBands | null;
}

export interface MissedFallback {
  route: string;
  departS: number;
  label: string;
  /** Index into `legs` of the leg this replaces. */
  legIndex: number;
}

export interface RaptorJourney {
  id: string;
  legs: PlanLeg[];
  /** Leave the origin. */
  departS: number;
  /** Reach the destination (scheduled). */
  arriveS: number;
  durationMin: number;
  transfers: number;
  walkM: number;
  serviceDate: string;
  /** Next option if the first connection is missed (#229). */
  fallback?: MissedFallback;
  /** Arrive-by (#203): minutes between the p80 arrival and the deadline. */
  marginMin?: number;
  marginLabel?: string;
}

interface Ctx {
  pack: BusPack;
  net: QueryNet;
  geo: GroupGeo;
  fp: Footpaths;
  walkSpeedMps: number;
  serviceDate: string;
  excluded: Set<string>;
  /** per pack stop: access seconds / metres (INF when not reachable on foot). */
  accS: Int32Array;
  accM: Float32Array;
  egrS: Int32Array;
  egrM: Float32Array;
  /** Virtual nodes: access/egress per node (virtual stops have no pack stop index). */
  vAccS: Int32Array;
  vAccM: Float32Array;
  vEgrS: Int32Array;
  vEgrM: Float32Array;
  from: LatLonName;
  to: LatLonName;
}

function tripIdOf(ctx: Ctx, p: Pattern, row: number): string {
  const ref = p.tripRef[row];
  return ref >= 0 ? ctx.pack.trips[ref][0] : ctx.net.virtual[-ref - 1].id;
}

function prepare(pack: BusPack, q: RaptorQuery, serviceDate: string): Ctx {
  const walkSpeedMps = q.walkSpeedMps ?? DEFAULT_WALK_MPS;
  const maxWalkM = q.maxWalkM ?? DEFAULT_MAX_WALK_M;
  const geo = groupGeo(pack);
  const fp = getFootpaths(pack, walkSpeedMps);
  const tt = dayTimetable(pack, serviceDate);
  const net = buildNet(pack, tt, q.virtualTrips ?? [], walkSpeedMps);
  const ns = pack.stops.length;
  const accS = new Int32Array(ns).fill(INF);
  const accM = new Float32Array(ns);
  const egrS = new Int32Array(ns).fill(INF);
  const egrM = new Float32Array(ns);
  const cosLat = Math.cos((q.from.lat * Math.PI) / 180);
  const near = (lat: number, lon: number, p: LatLonName, lim: number) =>
    Math.abs(lat - p.lat) * M_PER_DEG <= lim && Math.abs(lon - p.lon) * M_PER_DEG * cosLat <= lim;
  // Reach a stop if it, or its group's position (hub planner rule), is within the walk limit.
  for (let s = 0; s < ns; s++) {
    const st = pack.stops[s];
    const g = geo.groupOfStop[s];
    for (const [pt, outS, outM] of [
      [q.from, accS, accM],
      [q.to, egrS, egrM],
    ] as const) {
      if (!near(st[2], st[3], pt, maxWalkM + 1000)) continue;
      const d = haversineM(pt.lat, pt.lon, st[2], st[3]);
      const dg = g >= 0 ? haversineM(pt.lat, pt.lon, geo.lat[g], geo.lon[g]) : d;
      if (d <= maxWalkM || dg <= maxWalkM) {
        outS[s] = walkSecondsFor(d, walkSpeedMps);
        outM[s] = d > AT_STOP_M ? Math.round(d * STREET_FACTOR) : 0;
      }
    }
  }
  const nv = net.vnodes.length;
  const vAccS = new Int32Array(nv).fill(INF);
  const vAccM = new Float32Array(nv);
  const vEgrS = new Int32Array(nv).fill(INF);
  const vEgrM = new Float32Array(nv);
  net.vnodes.forEach((v, i) => {
    for (const [pt, outS, outM] of [
      [q.from, vAccS, vAccM],
      [q.to, vEgrS, vEgrM],
    ] as const) {
      const d = haversineM(pt.lat, pt.lon, v.lat, v.lon);
      if (d <= maxWalkM) {
        outS[i] = walkSecondsFor(d, walkSpeedMps);
        outM[i] = d > AT_STOP_M ? Math.round(d * STREET_FACTOR) : 0;
      }
    }
  });
  return {
    pack,
    net,
    geo,
    fp,
    walkSpeedMps,
    serviceDate,
    excluded: new Set(q.excludeTripIds ?? []),
    accS,
    accM,
    egrS,
    egrM,
    vAccS,
    vAccM,
    vEgrS,
    vEgrM,
    from: q.from,
    to: q.to,
  };
}

/** Best walk to/from any stop of a group (virtual calls attached to a group board anywhere in it). */
function groupBest(ctx: Ctx, node: number, S: Int32Array, M: Float32Array): [number, number] {
  let bs = INF;
  let bm = 0;
  for (const st of packIndex(ctx.pack).groups[node].stops) {
    if (S[st] < bs) {
      bs = S[st];
      bm = M[st];
    }
  }
  return [bs, bm];
}

function accessAt(ctx: Ctx, p: Pattern, pos: number): [number, number] {
  const s = p.stops[pos];
  if (s >= 0) return [ctx.accS[s], ctx.accM[s]];
  const node = p.nodes[pos];
  const v = node - ctx.net.groupCount;
  return v >= 0 ? [ctx.vAccS[v], ctx.vAccM[v]] : groupBest(ctx, node, ctx.accS, ctx.accM);
}

function egressAt(ctx: Ctx, p: Pattern, pos: number): [number, number] {
  const s = p.stops[pos];
  if (s >= 0) return [ctx.egrS[s], ctx.egrM[s]];
  const node = p.nodes[pos];
  const v = node - ctx.net.groupCount;
  return v >= 0 ? [ctx.vEgrS[v], ctx.vEgrM[v]] : groupBest(ctx, node, ctx.egrS, ctx.egrM);
}

function forEachFoot(ctx: Ctx, node: number, fn: (to: number, s: number, m: number) => void): void {
  if (node < ctx.net.groupCount) {
    const { start, to, seconds, metres } = ctx.fp;
    for (let k = start[node]; k < start[node + 1]; k++) fn(to[k], seconds[k], metres[k]);
  }
  const extra = ctx.net.extraFoot.get(node);
  if (extra) for (const [t, s, m] of extra) fn(t, s, m);
}

/** Lat/lon/name of a pattern position (the actual pole). */
function posPlace(ctx: Ctx, p: Pattern, row: number, pos: number): { name: string; lat: number; lon: number } {
  const s = p.stops[pos];
  if (s >= 0) {
    const st = ctx.pack.stops[s];
    return { name: st[1], lat: st[2], lon: st[3] };
  }
  const ref = p.tripRef[row];
  const c = ctx.net.virtual[-ref - 1].calls[pos];
  return { name: c.name, lat: c.lat, lon: c.lon };
}

function stopWalkS(ctx: Ctx, a: Pattern, aPos: number, b: Pattern, bPos: number): number {
  const sa = a.stops[aPos];
  const sb = b.stops[bPos];
  if (sa < 0 || sb < 0 || sa === sb) return 0;
  const A = ctx.pack.stops[sa];
  const B = ctx.pack.stops[sb];
  return walkSecondsFor(haversineM(A[2], A[3], B[2], B[3]), ctx.walkSpeedMps);
}

// ---------------------------------------------------------------------------------------
// Forward RAPTOR
// ---------------------------------------------------------------------------------------

const K_TRIP = 1;
const K_FOOT = 2;

/** Labels for one round; arrays are indexed by node. */
interface Round {
  arr: Int32Array;
  walk: Float32Array;
  kind: Int8Array;
  // trip label (kept even when a foot label is better, for foot parents)
  tArr: Int32Array;
  tWalk: Float32Array;
  tPat: Int32Array;
  tRow: Int32Array;
  tBoard: Int32Array;
  tAlight: Int32Array;
  /** 1 when the trip was boarded straight from the origin walk. */
  tFromAcc: Int8Array;
  // foot label
  fFrom: Int32Array;
  fS: Float32Array;
  fM: Float32Array;
}

function newRound(n: number, prev?: Round): Round {
  if (prev) {
    return {
      arr: prev.arr.slice(),
      walk: prev.walk.slice(),
      kind: prev.kind.slice(),
      tArr: prev.tArr.slice(),
      tWalk: prev.tWalk.slice(),
      tPat: prev.tPat.slice(),
      tRow: prev.tRow.slice(),
      tBoard: prev.tBoard.slice(),
      tAlight: prev.tAlight.slice(),
      tFromAcc: prev.tFromAcc.slice(),
      fFrom: prev.fFrom.slice(),
      fS: prev.fS.slice(),
      fM: prev.fM.slice(),
    };
  }
  return {
    arr: new Int32Array(n).fill(INF),
    walk: new Float32Array(n),
    kind: new Int8Array(n),
    tArr: new Int32Array(n).fill(INF),
    tWalk: new Float32Array(n),
    tPat: new Int32Array(n).fill(-1),
    tRow: new Int32Array(n).fill(-1),
    tBoard: new Int32Array(n).fill(-1),
    tAlight: new Int32Array(n).fill(-1),
    tFromAcc: new Int8Array(n),
    fFrom: new Int32Array(n).fill(-1),
    fS: new Float32Array(n),
    fM: new Float32Array(n),
  };
}

interface TargetLabel {
  arr: number;
  walk: number;
  pat: number;
  row: number;
  board: number;
  alight: number;
  fromAcc: boolean;
  boardWalk: number;
}

/** First row whose departure at `pos` is >= t (rows are FIFO), skipping excluded trips. */
function earliestRow(ctx: Ctx, p: Pattern, pos: number, t: number): number {
  let lo = 0;
  let hi = p.rows;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (p.dep[mid * p.n + pos] < t) lo = mid + 1;
    else hi = mid;
  }
  if (ctx.excluded.size) while (lo < p.rows && ctx.excluded.has(tripIdOf(ctx, p, lo))) lo++;
  return lo < p.rows ? lo : -1;
}

/** Last row whose arrival at `pos` is <= t, skipping excluded trips. */
function latestRow(ctx: Ctx, p: Pattern, pos: number, t: number): number {
  let lo = 0;
  let hi = p.rows;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (p.arr[mid * p.n + pos] <= t) lo = mid + 1;
    else hi = mid;
  }
  let r = lo - 1;
  if (ctx.excluded.size) while (r >= 0 && ctx.excluded.has(tripIdOf(ctx, p, r))) r--;
  return r;
}

interface ForwardResult {
  rounds: Round[];
  targets: (TargetLabel | null)[];
}

function forward(ctx: Ctx, departS: number): ForwardResult {
  const { net } = ctx;
  const N = net.nodeCount;
  const rounds: Round[] = [newRound(N)];
  const targets: (TargetLabel | null)[] = [null];
  let targetBest = INF;
  // Round 1 scans every pattern serving a node with an access stop.
  let marked = new Uint8Array(N);
  for (let s = 0; s < ctx.accS.length; s++) if (ctx.accS[s] < INF) marked[ctx.geo.groupOfStop[s]] = 1;
  for (let v = 0; v < ctx.vAccS.length; v++) if (ctx.vAccS[v] < INF) marked[net.groupCount + v] = 1;

  const firstPos = new Int32Array(net.patterns.length);
  for (let k = 1; k <= MAX_ROUNDS; k++) {
    const prev = rounds[k - 1];
    const cur = newRound(N, prev);
    let target: TargetLabel | null = targets[k - 1] ? { ...targets[k - 1]! } : null;
    // Collect patterns to scan, with their earliest marked position.
    firstPos.fill(-1);
    const toScan: number[] = [];
    for (let node = 0; node < N; node++) {
      if (!marked[node]) continue;
      const list = net.byNode[node];
      for (let i = 0; i < list.length; i += 2) {
        const pi = list[i];
        const pos = list[i + 1];
        if (firstPos[pi] < 0) {
          toScan.push(pi);
          firstPos[pi] = pos;
        } else if (pos < firstPos[pi]) firstPos[pi] = pos;
      }
    }
    const tripMarked = new Uint8Array(N);
    for (const pi of toScan) {
      const p = net.patterns[pi];
      const n = p.n;
      let row = -1;
      let boardPos = -1;
      let boardWalk = 0;
      let fromAcc = false;
      for (let pos = firstPos[pi]; pos < n; pos++) {
        const node = p.nodes[pos];
        if (row >= 0 && !p.noAlight[pos]) {
          const a = p.arr[row * n + pos];
          // Alight: improve the node label.
          const lim = Math.min(cur.arr[node], targetBest);
          if (a < lim || (a === cur.arr[node] && a < targetBest && boardWalk < cur.walk[node])) {
            if (a < cur.tArr[node] || (a === cur.tArr[node] && boardWalk < cur.tWalk[node])) {
              cur.tArr[node] = a;
              cur.tWalk[node] = boardWalk;
              cur.tPat[node] = pi;
              cur.tRow[node] = row;
              cur.tBoard[node] = boardPos;
              cur.tAlight[node] = pos;
              cur.tFromAcc[node] = fromAcc ? 1 : 0;
            }
            cur.arr[node] = a;
            cur.walk[node] = boardWalk;
            cur.kind[node] = K_TRIP;
            tripMarked[node] = 1;
          }
          // Egress to the destination.
          const [eS, eM] = egressAt(ctx, p, pos);
          if (eS < INF) {
            const ta = a + eS;
            const tw = boardWalk + eM;
            if (ta < targetBest || (target && ta === target.arr && tw < target.walk)) {
              target = { arr: ta, walk: tw, pat: pi, row, board: boardPos, alight: pos, fromAcc, boardWalk };
              targetBest = ta;
            }
          }
        }
        if (p.noBoard[pos]) continue;
        // Board: can an earlier trip be caught here?
        let ready = INF;
        let readyWalk = 0;
        let readyAcc = false;
        const [aS, aM] = accessAt(ctx, p, pos);
        if (aS < INF) {
          ready = departS + aS;
          readyWalk = aM;
          readyAcc = true;
        }
        const L = prev.arr[node];
        if (L < INF) {
          let buf: number;
          if (prev.kind[node] === K_TRIP) {
            const lp = net.patterns[prev.tPat[node]];
            buf = Math.max(minChangeS(lp.mode, p.mode), stopWalkS(ctx, lp, prev.tAlight[node], p, pos));
          } else {
            const hp = net.patterns[prev.tPat[prev.fFrom[node]]];
            buf = Math.max(0, minChangeS(hp ? hp.mode : "bus", p.mode) - prev.fS[node]);
          }
          const r = L + buf;
          if (r < ready || (r === ready && prev.walk[node] < readyWalk)) {
            ready = r;
            readyWalk = prev.walk[node];
            readyAcc = false;
          }
        }
        if (ready < INF && (row < 0 || ready <= p.dep[row * n + pos])) {
          const r = earliestRow(ctx, p, pos, ready);
          if (r >= 0 && (row < 0 || r < row || (r === row && readyWalk < boardWalk))) {
            row = r;
            boardPos = pos;
            boardWalk = readyWalk;
            fromAcc = readyAcc;
          }
        }
      }
    }
    // Footpaths from nodes improved by a vehicle this round.
    const nextMarked = tripMarked.slice();
    for (let node = 0; node < N; node++) {
      if (!tripMarked[node]) continue;
      const base = cur.tArr[node];
      const bw = cur.tWalk[node];
      forEachFoot(ctx, node, (to, s, m) => {
        const a = base + Math.ceil(s);
        const w = bw + m;
        if (a < Math.min(cur.arr[to], targetBest) || (a === cur.arr[to] && w < cur.walk[to])) {
          cur.arr[to] = a;
          cur.walk[to] = w;
          cur.kind[to] = K_FOOT;
          cur.fFrom[to] = node;
          cur.fS[to] = s;
          cur.fM[to] = m;
          nextMarked[to] = 1;
        }
      });
    }
    rounds.push(cur);
    targets.push(target);
    marked = nextMarked;
    let any = false;
    for (let i = 0; i < N && !any; i++) any = marked[i] === 1;
    if (!any) {
      for (let kk = k + 1; kk <= MAX_ROUNDS; kk++) {
        rounds.push(cur);
        targets.push(target);
      }
      break;
    }
  }
  return { rounds, targets };
}

// ---------------------------------------------------------------------------------------
// Journey assembly
// ---------------------------------------------------------------------------------------

interface RideRef {
  pat: number;
  row: number;
  board: number;
  alight: number;
}

function walkLeg(
  ctx: Ctx,
  from: { name: string; lat: number; lon: number },
  to: { name: string; lat: number; lon: number },
  startS: number,
  durS?: number,
  metres?: number,
): PlanLeg {
  const straight = haversineM(from.lat, from.lon, to.lat, to.lon);
  const dur = durS ?? walkSecondsFor(straight, ctx.walkSpeedMps);
  return {
    kind: "walk",
    label: "Walk",
    fromName: from.name,
    toName: to.name,
    fromLat: from.lat,
    fromLon: from.lon,
    toLat: to.lat,
    toLon: to.lon,
    departS: startS,
    arriveS: startS + dur,
    scheduledDepartS: startS,
    scheduledArriveS: startS + dur,
    walkM: Math.round(metres ?? straight * STREET_FACTOR),
    live: false,
    source: "walk",
    delayS: 0,
    polyline: [
      [from.lat, from.lon],
      [to.lat, to.lon],
    ],
  };
}

function rideLeg(ctx: Ctx, ride: RideRef): PlanLeg {
  const p = ctx.net.patterns[ride.pat];
  const { row, board, alight } = ride;
  const n = p.n;
  const ref = p.tripRef[row];
  const polyline: [number, number][] = [];
  for (let pos = board; pos <= alight; pos++) {
    const pl = posPlace(ctx, p, row, pos);
    polyline.push([pl.lat, pl.lon]);
  }
  const from = posPlace(ctx, p, row, board);
  const to = posPlace(ctx, p, row, alight);
  const departS = p.dep[row * n + board];
  const arriveS = p.arr[row * n + alight];
  const serviceDate = compactDate(addDays(ctx.serviceDate, p.dayOff[row]));
  if (ref >= 0) {
    const trip = ctx.pack.trips[ref];
    return {
      kind: p.mode,
      label: p.label,
      route: p.label,
      headsign: trip[3],
      tripId: trip[0],
      serviceDate,
      fromName: from.name,
      toName: to.name,
      fromLat: from.lat,
      fromLon: from.lon,
      toLat: to.lat,
      toLon: to.lon,
      fromSeq: trip[4][board][1],
      toSeq: trip[4][alight][1],
      departS,
      arriveS,
      scheduledDepartS: departS,
      scheduledArriveS: arriveS,
      live: false,
      source: "timetable",
      delayS: 0,
      polyline,
    };
  }
  const vt = ctx.net.virtual[-ref - 1];
  return {
    kind: vt.kind,
    label: vt.label,
    route: vt.route ?? vt.label,
    headsign: vt.headsign,
    tripId: vt.id,
    serviceDate,
    fromName: from.name,
    toName: to.name,
    fromLat: from.lat,
    fromLon: from.lon,
    toLat: to.lat,
    toLon: to.lon,
    fromSeq: board + 1,
    toSeq: alight + 1,
    departS,
    arriveS,
    scheduledDepartS: departS,
    scheduledArriveS: arriveS,
    live: false,
    source: "timetable",
    delayS: 0,
    polyline,
  };
}

/** Rides (in order) plus the foot hops between them, from a forward target label. */
function backtrack(ctx: Ctx, res: ForwardResult, k: number, t: TargetLabel): { rides: RideRef[]; foot: (number[] | null)[] } {
  const rides: RideRef[] = [{ pat: t.pat, row: t.row, board: t.board, alight: t.alight }];
  const foot: (number[] | null)[] = [];
  let fromAcc = t.fromAcc;
  let round = k - 1;
  let node = ctx.net.patterns[t.pat].nodes[t.board];
  while (!fromAcc && round >= 1) {
    const R = res.rounds[round];
    let hop: number[] | null = null;
    let tn = node;
    if (R.kind[node] === K_FOOT) {
      tn = R.fFrom[node];
      hop = [tn, node, R.fS[node], R.fM[node]];
    }
    if (R.tPat[tn] < 0) break;
    rides.unshift({ pat: R.tPat[tn], row: R.tRow[tn], board: R.tBoard[tn], alight: R.tAlight[tn] });
    foot.unshift(hop);
    fromAcc = R.tFromAcc[tn] === 1;
    node = ctx.net.patterns[R.tPat[tn]].nodes[R.tBoard[tn]];
    round--;
  }
  return { rides, foot };
}

function assemble(ctx: Ctx, rides: RideRef[], foot: (number[] | null)[]): RaptorJourney {
  const legs: PlanLeg[] = [];
  const rl = rides.map((r) => rideLeg(ctx, r));
  // Origin walk: leave just in time for the first vehicle.
  const p0 = ctx.net.patterns[rides[0].pat];
  const [aS, aM] = accessAt(ctx, p0, rides[0].board);
  const first = rl[0];
  if (aS > 0) {
    legs.push(walkLeg(ctx, ctx.from, { name: first.fromName, lat: first.fromLat, lon: first.fromLon }, first.departS - aS, aS, aM));
  }
  rl.forEach((leg, i) => {
    if (i > 0) {
      const prevLeg = rl[i - 1];
      const hop = foot[i - 1];
      if (hop) {
        // Footpath between groups: its precomputed time and street metres.
        const [, , s, m] = hop;
        legs.push(
          walkLeg(ctx, { name: prevLeg.toName, lat: prevLeg.toLat, lon: prevLeg.toLon }, { name: leg.fromName, lat: leg.fromLat, lon: leg.fromLon }, prevLeg.arriveS, Math.ceil(s), m),
        );
      } else {
        const d = haversineM(prevLeg.toLat, prevLeg.toLon, leg.fromLat, leg.fromLon);
        if (d > AT_STOP_M) {
          legs.push(walkLeg(ctx, { name: prevLeg.toName, lat: prevLeg.toLat, lon: prevLeg.toLon }, { name: leg.fromName, lat: leg.fromLat, lon: leg.fromLon }, prevLeg.arriveS));
        }
      }
    }
    legs.push(leg);
  });
  const last = rl[rl.length - 1];
  const pl = ctx.net.patterns[rides[rides.length - 1].pat];
  const [eS, eM] = egressAt(ctx, pl, rides[rides.length - 1].alight);
  if (eS > 0) legs.push(walkLeg(ctx, { name: last.toName, lat: last.toLat, lon: last.toLon }, ctx.to, last.arriveS, eS, eM));
  return journeyFrom(ctx, legs);
}

function journeyFrom(ctx: Ctx, legs: PlanLeg[]): RaptorJourney {
  const departS = legs[0].departS;
  const arriveS = legs[legs.length - 1].arriveS;
  const transit = legs.filter((l) => l.kind !== "walk");
  const id =
    legs.map((l) => (l.kind === "walk" ? "walk" : `${l.kind}:${l.tripId ?? l.label}:${Math.round(l.scheduledDepartS / 60)}`)).join("|") ||
    "walk";
  return {
    id,
    legs,
    departS,
    arriveS,
    durationMin: Math.max(1, Math.round((arriveS - departS) / 60)),
    transfers: Math.max(0, transit.length - 1),
    walkM: legs.reduce((s, l) => s + (l.walkM ?? 0), 0),
    serviceDate: ctx.serviceDate,
  };
}

function walkOnly(ctx: Ctx, departS: number): RaptorJourney | null {
  const d = haversineM(ctx.from.lat, ctx.from.lon, ctx.to.lat, ctx.to.lon);
  if (d < 20 || d > MAX_DIRECT_WALK_M) return null;
  return journeyFrom(ctx, [walkLeg(ctx, ctx.from, ctx.to, departS)]);
}

// ---------------------------------------------------------------------------------------
// Missed-connection fallback (#229)
// ---------------------------------------------------------------------------------------

export function fmtClock(s: number): string {
  const m = Math.round(s / 60);
  const h = Math.floor(m / 60) % 24;
  return `${String((h + 24) % 24).padStart(2, "0")}:${String(((m % 60) + 60) % 60).padStart(2, "0")}`;
}

/**
 * The next vehicle from the missed leg's boarding stop group to its alighting group after
 * the planned departure: same route first, else any route.
 */
function findFallback(ctx: Ctx, legs: PlanLeg[]): MissedFallback | undefined {
  const transit = legs.map((l, i) => [l, i] as const).filter(([l]) => l.kind !== "walk");
  if (transit.length < 2) return undefined;
  const [missed, legIndex] = transit[1];
  const boardNode = nodeOfPlace(ctx, missed.fromLat, missed.fromLon, missed.fromName);
  const alightNode = nodeOfPlace(ctx, missed.toLat, missed.toLon, missed.toName);
  if (boardNode < 0 || alightNode < 0) return undefined;
  let bestSame: { dep: number; route: string } | null = null;
  let bestAny: { dep: number; route: string } | null = null;
  const list = ctx.net.byNode[boardNode];
  for (let i = 0; i < list.length; i += 2) {
    const p = ctx.net.patterns[list[i]];
    const bp = list[i + 1];
    let ap = -1;
    for (let q = bp + 1; q < p.n; q++) {
      if (p.nodes[q] === alightNode) {
        ap = q;
        break;
      }
    }
    if (ap < 0) continue;
    const r = earliestRow(ctx, p, bp, missed.scheduledDepartS + 1);
    if (r < 0) continue;
    const id = tripIdOf(ctx, p, r);
    if (id === missed.tripId) continue;
    const dep = p.dep[r * p.n + bp];
    if (p.label === missed.label && (!bestSame || dep < bestSame.dep)) bestSame = { dep, route: p.label };
    if (!bestAny || dep < bestAny.dep) bestAny = { dep, route: p.label };
  }
  const pick = bestSame ?? bestAny;
  if (!pick) return undefined;
  return { route: pick.route, departS: pick.dep, legIndex, label: `If you miss it: next ${pick.route} at ${fmtClock(pick.dep)}` };
}

function nodeOfPlace(ctx: Ctx, lat: number, lon: number, name: string): number {
  for (let s = 0; s < ctx.pack.stops.length; s++) {
    const st = ctx.pack.stops[s];
    if (st[2] === lat && st[3] === lon && st[1] === name) return ctx.geo.groupOfStop[s];
  }
  const v = ctx.net.vnodes.findIndex((x) => x.lat === lat && x.lon === lon && x.name === name);
  if (v >= 0) return ctx.net.groupCount + v;
  for (let g = 0; g < ctx.net.groupCount; g++) if (ctx.geo.lat[g] === lat && ctx.geo.lon[g] === lon) return g;
  return -1;
}

// ---------------------------------------------------------------------------------------
// Public API: forward plan
// ---------------------------------------------------------------------------------------

/** Query instant -> (service date, seconds since its midnight). */
export function queryClock(at: number | Date): { serviceDate: string; s: number } {
  const ms = typeof at === "number" ? at : at.getTime();
  const serviceDate = serviceDateOf(ms);
  return { serviceDate, s: Math.round(serviceSeconds(ms, serviceDate)) };
}

function paretoAt(ctx: Ctx, departS: number): RaptorJourney[] {
  const res = forward(ctx, departS);
  const out: RaptorJourney[] = [];
  let best = INF;
  for (let k = 1; k <= MAX_ROUNDS; k++) {
    const t = res.targets[k];
    if (!t || t.arr >= best) continue;
    best = t.arr;
    const { rides, foot } = backtrack(ctx, res, k, t);
    out.push(assemble(ctx, rides, foot));
  }
  return out;
}

/** Sort by arrival, then transfers, then walking. */
function byArrival(a: RaptorJourney, b: RaptorJourney): number {
  return a.arriveS - b.arriveS || a.transfers - b.transfers || a.walkM - b.walkM;
}

/**
 * Plan from `q.from` to `q.to` leaving at `q.at`: the Pareto set on (arrival, transfers),
 * plus `alternatives` later departures and a walk-only option when it is short enough.
 */
export function raptorPlan(pack: BusPack, q: RaptorQuery): RaptorJourney[] {
  const { serviceDate, s: departS } = queryClock(q.at);
  const ctx = prepare(pack, q, serviceDate);
  const seen = new Set<string>();
  const out: RaptorJourney[] = [];
  const add = (j: RaptorJourney) => {
    const sig = signature(j);
    if (seen.has(sig)) return;
    seen.add(sig);
    out.push(j);
  };
  let t = departS;
  const runs = 1 + Math.max(0, q.alternatives ?? 2);
  for (let i = 0; i < runs; i++) {
    const set = paretoAt(ctx, t);
    if (!set.length) break;
    set.forEach(add);
    // Next run: leave a minute after the earliest option found, so a later vehicle is chosen.
    t = Math.max(t + 60, Math.min(...set.map((j) => j.departS)) + 60);
  }
  const w = walkOnly(ctx, departS);
  if (w) add(w);
  out.sort(byArrival);
  for (const j of out) {
    const fb = findFallback(ctx, j.legs);
    if (fb) j.fallback = fb;
  }
  return out;
}

/** Which vehicles a journey uses (as planner `journeySignature`). */
export function signature(j: Pick<RaptorJourney, "legs">): string {
  return (
    j.legs
      .filter((l) => l.kind !== "walk")
      .map((l) => `${l.kind}:${l.tripId ?? `${l.label}@${Math.round(l.scheduledDepartS / 60)}`}`)
      .join(">") || "walk"
  );
}

// ---------------------------------------------------------------------------------------
// Reverse RAPTOR: arrive by (#203)
// ---------------------------------------------------------------------------------------

/** p80 arrival delay (seconds) of a route at `leadMin`, from the bands; 0 without bands. */
export function p80DelayS(bands: BusBands | null | undefined, route: string, leadMin: number, scheduledAtMs?: number): number {
  if (!bands) return 0;
  const d = delayDist(bands, { route, leadMin: Math.max(0, leadMin), liveDelayMin: null, scheduledAt: scheduledAtMs ?? null });
  return Math.max(0, Math.round(quantile(d, 0.8) * 60));
}

interface RevRound {
  /** latest time to be at the node. */
  dep: Int32Array;
  walk: Float32Array;
  kind: Int8Array;
  tDep: Int32Array;
  tWalk: Float32Array;
  tPat: Int32Array;
  tRow: Int32Array;
  tBoard: Int32Array;
  tAlight: Int32Array;
  tToEgr: Int8Array;
  fTo: Int32Array;
  fS: Float32Array;
  fM: Float32Array;
}

function newRev(n: number, prev?: RevRound): RevRound {
  if (prev) {
    const c = {} as RevRound;
    for (const k of Object.keys(prev) as (keyof RevRound)[]) (c as unknown as Record<string, unknown>)[k] = prev[k].slice();
    return c;
  }
  return {
    dep: new Int32Array(n).fill(-INF),
    walk: new Float32Array(n),
    kind: new Int8Array(n),
    tDep: new Int32Array(n).fill(-INF),
    tWalk: new Float32Array(n),
    tPat: new Int32Array(n).fill(-1),
    tRow: new Int32Array(n).fill(-1),
    tBoard: new Int32Array(n).fill(-1),
    tAlight: new Int32Array(n).fill(-1),
    tToEgr: new Int8Array(n),
    fTo: new Int32Array(n).fill(-1),
    fS: new Float32Array(n),
    fM: new Float32Array(n),
  };
}

interface OriginLabel {
  dep: number;
  walk: number;
  pat: number;
  row: number;
  board: number;
  alight: number;
  toEgr: boolean;
}

/**
 * Arrive by `q.at`: the latest departures (Pareto on departure, transfers) whose p80 arrival
 * is no later than the deadline. Each journey carries `marginMin` and "Leaves N min margin".
 */
export function raptorArriveBy(pack: BusPack, q: RaptorQuery, nowMs?: number): RaptorJourney[] {
  const { serviceDate, s: targetS } = queryClock(q.at);
  // Never leave in the past, nor more than MAX_JOURNEY_S before the deadline.
  const nowS = nowMs !== undefined ? Math.round(serviceSeconds(nowMs, serviceDate)) : -INF;
  const minDepS = Math.max(nowS, targetS - MAX_JOURNEY_S);
  const ctx = prepare(pack, q, serviceDate);
  const { net } = ctx;
  const N = net.nodeCount;
  const atMs = typeof q.at === "number" ? q.at : q.at.getTime();
  const leadMin = nowMs !== undefined ? (atMs - nowMs) / 60_000 : 0;
  const p80 = new Map<string, number>();
  const p80Of = (route: string) => {
    let v = p80.get(route);
    if (v === undefined) p80.set(route, (v = p80DelayS(q.bands, route, leadMin, atMs)));
    return v;
  };

  const rounds: RevRound[] = [newRev(N)];
  const origins: (OriginLabel | null)[] = [null];
  let originBest = -INF;
  let marked = new Uint8Array(N);
  for (let s = 0; s < ctx.egrS.length; s++) if (ctx.egrS[s] < INF) marked[ctx.geo.groupOfStop[s]] = 1;
  for (let v = 0; v < ctx.vEgrS.length; v++) if (ctx.vEgrS[v] < INF) marked[net.groupCount + v] = 1;
  const lastPos = new Int32Array(net.patterns.length);

  for (let k = 1; k <= MAX_ROUNDS; k++) {
    const prev = rounds[k - 1];
    const cur = newRev(N, prev);
    let origin: OriginLabel | null = origins[k - 1] ? { ...origins[k - 1]! } : null;
    lastPos.fill(-1);
    const toScan: number[] = [];
    for (let node = 0; node < N; node++) {
      if (!marked[node]) continue;
      const list = net.byNode[node];
      for (let i = 0; i < list.length; i += 2) {
        const pi = list[i];
        const pos = list[i + 1];
        if (lastPos[pi] < 0) toScan.push(pi);
        if (pos > lastPos[pi]) lastPos[pi] = pos;
      }
    }
    const tripMarked = new Uint8Array(N);
    for (const pi of toScan) {
      const p = net.patterns[pi];
      const n = p.n;
      let row = -1;
      let alightPos = -1;
      let tripWalk = 0;
      let toEgr = false;
      for (let pos = lastPos[pi]; pos >= 0; pos--) {
        const node = p.nodes[pos];
        if (row >= 0 && !p.noBoard[pos]) {
          const d = p.dep[row * n + pos];
          const lim = Math.max(cur.dep[node], originBest);
          if (d > lim || (d === cur.dep[node] && d > originBest && tripWalk < cur.walk[node])) {
            if (d > cur.tDep[node] || (d === cur.tDep[node] && tripWalk < cur.tWalk[node])) {
              cur.tDep[node] = d;
              cur.tWalk[node] = tripWalk;
              cur.tPat[node] = pi;
              cur.tRow[node] = row;
              cur.tBoard[node] = pos;
              cur.tAlight[node] = alightPos;
              cur.tToEgr[node] = toEgr ? 1 : 0;
            }
            cur.dep[node] = d;
            cur.walk[node] = tripWalk;
            cur.kind[node] = K_TRIP;
            tripMarked[node] = 1;
          }
          const [aS, aM] = accessAt(ctx, p, pos);
          if (aS < INF) {
            const od = d - aS;
            const ow = tripWalk + aM;
            if (od >= minDepS && (od > originBest || (origin && od === origin.dep && ow < origin.walk))) {
              origin = { dep: od, walk: ow, pat: pi, row, board: pos, alight: alightPos, toEgr };
              originBest = od;
            }
          }
        }
        if (p.noAlight[pos]) continue;
        // Alight: can a later trip be used, arriving here in time?
        let deadline = -INF;
        let dWalk = 0;
        let dEgr = false;
        const [eS, eM] = egressAt(ctx, p, pos);
        if (eS < INF) {
          deadline = targetS - eS - p80Of(p.label);
          dWalk = eM;
          dEgr = true;
        }
        const L = prev.dep[node];
        if (L > -INF) {
          let buf: number;
          if (prev.kind[node] === K_TRIP) {
            const np = net.patterns[prev.tPat[node]];
            buf = Math.max(minChangeS(p.mode, np.mode), stopWalkS(ctx, p, pos, np, prev.tBoard[node]));
          } else {
            const hp = net.patterns[prev.tPat[prev.fTo[node]]];
            buf = Math.max(0, minChangeS(p.mode, hp ? hp.mode : "bus") - prev.fS[node]);
          }
          const r = L - buf;
          if (r > deadline || (r === deadline && prev.walk[node] < dWalk)) {
            deadline = r;
            dWalk = prev.walk[node];
            dEgr = false;
          }
        }
        if (deadline > -INF && (row < 0 || p.arr[row * n + pos] <= deadline)) {
          const r = latestRow(ctx, p, pos, deadline);
          if (r >= 0 && (row < 0 || r > row || (r === row && dWalk < tripWalk))) {
            row = r;
            alightPos = pos;
            tripWalk = dWalk;
            toEgr = dEgr;
          }
        }
      }
    }
    const nextMarked = tripMarked.slice();
    for (let node = 0; node < N; node++) {
      if (!tripMarked[node]) continue;
      const base = cur.tDep[node];
      const bw = cur.tWalk[node];
      forEachFoot(ctx, node, (to, s, m) => {
        const d = base - Math.ceil(s);
        const w = bw + m;
        if (d > Math.max(cur.dep[to], originBest) || (d === cur.dep[to] && w < cur.walk[to])) {
          cur.dep[to] = d;
          cur.walk[to] = w;
          cur.kind[to] = K_FOOT;
          cur.fTo[to] = node;
          cur.fS[to] = s;
          cur.fM[to] = m;
          nextMarked[to] = 1;
        }
      });
    }
    rounds.push(cur);
    origins.push(origin);
    marked = nextMarked;
    if (!marked.some((x) => x === 1)) {
      for (let kk = k + 1; kk <= MAX_ROUNDS; kk++) {
        rounds.push(cur);
        origins.push(origin);
      }
      break;
    }
  }

  const out: RaptorJourney[] = [];
  let best = -INF;
  for (let k = 1; k <= MAX_ROUNDS; k++) {
    const o = origins[k];
    if (!o || o.dep <= best) continue;
    best = o.dep;
    const rides: RideRef[] = [{ pat: o.pat, row: o.row, board: o.board, alight: o.alight }];
    const foot: (number[] | null)[] = [];
    let toEgr = o.toEgr;
    let round = k - 1;
    let node = net.patterns[o.pat].nodes[o.alight];
    while (!toEgr && round >= 1) {
      const R = rounds[round];
      let hop: number[] | null = null;
      let tn = node;
      if (R.kind[node] === K_FOOT) {
        tn = R.fTo[node];
        hop = [node, tn, R.fS[node], R.fM[node]];
      }
      if (R.tPat[tn] < 0) break;
      rides.push({ pat: R.tPat[tn], row: R.tRow[tn], board: R.tBoard[tn], alight: R.tAlight[tn] });
      foot.push(hop);
      toEgr = R.tToEgr[tn] === 1;
      node = net.patterns[R.tPat[tn]].nodes[R.tAlight[tn]];
      round--;
    }
    const j = assemble(ctx, rides, foot);
    const lastTransit = [...j.legs].reverse().find((l) => l.kind !== "walk")!;
    const expected = j.arriveS + p80Of(lastTransit.label);
    j.marginMin = Math.floor((targetS - expected) / 60);
    j.marginLabel = `Leaves ${j.marginMin} min margin`;
    out.push(j);
  }
  const w = walkOnly(ctx, 0);
  if (w && targetS - (w.arriveS - w.departS) >= minDepS) {
    const dur = w.arriveS - w.departS;
    const shifted = journeyFrom(ctx, [walkLeg(ctx, ctx.from, ctx.to, targetS - dur)]);
    shifted.marginMin = 0;
    shifted.marginLabel = "Leaves 0 min margin";
    out.push(shifted);
  }
  out.sort((a, b) => b.departS - a.departS || a.transfers - b.transfers);
  for (const j of out) {
    const fb = findFallback(ctx, j.legs);
    if (fb) j.fallback = fb;
  }
  return out;
}

// ---------------------------------------------------------------------------------------
// Helpers for the UI
// ---------------------------------------------------------------------------------------

export interface LegStop {
  name: string;
  stopIndex: number;
  schedS: number;
  /** Schedule + the leg's live delay, when it is live. */
  liveS: number | null;
}

/** Intermediate stops of a vehicle leg (excluding its board and alight stops), from the pack. */
export function legStops(pack: BusPack, leg: PlanLeg): LegStop[] {
  if (!leg.tripId || leg.fromSeq === undefined || leg.toSeq === undefined) return [];
  const trip = packIndex(pack).tripById.get(leg.tripId);
  if (!trip) return [];
  const calls = trip[4];
  const fromIdx = calls.findIndex((c) => c[1] === leg.fromSeq);
  const toIdx = calls.findIndex((c) => c[1] === leg.toSeq);
  if (fromIdx < 0 || toIdx <= fromIdx) return [];
  const shift = leg.scheduledDepartS - calls[fromIdx][3] * 60;
  return calls.slice(fromIdx + 1, toIdx).map((c) => {
    const schedS = c[2] * 60 + shift;
    return { name: pack.stops[c[0]][1], stopIndex: c[0], schedS, liveS: leg.live ? schedS + leg.delayS : null };
  });
}

/** The pack stop group key of a leg's boarding stop (for StopBoard, #212). */
export function boardingGroupKey(pack: BusPack, leg: PlanLeg): string | null {
  const geo = groupGeo(pack);
  for (let s = 0; s < pack.stops.length; s++) {
    const st = pack.stops[s];
    if (st[2] === leg.fromLat && st[3] === leg.fromLon && st[1] === leg.fromName) {
      const g = geo.groupOfStop[s];
      return g >= 0 ? packIndex(pack).groups[g].key : null;
    }
  }
  return null;
}
