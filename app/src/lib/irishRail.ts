// Irish Rail realtime API client and XML parsers.
// Parsing rules match the Python training pipeline (src/commuteer/delays/dataset.py),
// so the features the phone computes are the ones the model was trained on.

import { Capacitor } from "@capacitor/core";
import { LruCache } from "./lru";
import { bearingDeg, haversineM } from "./realWorld";
import { load, save } from "./storage";

export const DAY_S = 86_400;
const HALF_DAY_S = DAY_S / 2;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export interface Station {
  code: string; // the code used to query the station board
  name: string;
  codes: string[]; // all codes for this station (some have separate fast/slow-line codes)
}

export interface StationWithCoords extends Station {
  lat: number;
  lon: number;
}

export interface LiveTrain {
  code: string;
  trainDate: string;
  status: "R" | "N" | "T"; // R = running, N = not yet running, T = terminated
  lat: number;
  lon: number;
  direction: string;
  publicMessage: string;
  route: string; // e.g. "Galway to Dublin Heuston"
  lateMin: number | null; // parsed from PublicMessage when present
  lastLocation: string;
  serviceType: "InterCity" | "Commuter" | "DART" | "Train";
  uncertaintyRadiusM: number; // estimated position uncertainty radius in metres
  /** Ground speed from consecutive positions (#038), null until two distinct positions are seen. */
  speedKmh?: number | null;
  /** Compass heading from consecutive positions (#038). */
  headingDeg?: number | null;
  /** How long the reported position has not changed, in seconds (#038). */
  unchangedForS?: number;
}

/** Built-in coordinates for key Midlands & connecting Irish Rail stations (offline fallback). */
export const MIDLANDS_STATIONS: StationWithCoords[] = [
  { code: "ATLNE", name: "Athlone", codes: ["ATLNE"], lat: 53.4273, lon: -7.9368 },
  { code: "CLARA", name: "Clara", codes: ["CLARA"], lat: 53.3413, lon: -7.6156 },
  { code: "TMORE", name: "Tullamore", codes: ["TMORE"], lat: 53.2704, lon: -7.4998 },
  { code: "PTRTN", name: "Portarlington", codes: ["PTRTN"], lat: 53.146, lon: -7.1805 },
  { code: "MLGAR", name: "Mullingar", codes: ["MLGAR"], lat: 53.523, lon: -7.3461 },
  { code: "BSLOE", name: "Ballinasloe", codes: ["BSLOE"], lat: 53.3363, lon: -8.2408 },
  { code: "WLAWN", name: "Woodlawn", codes: ["WLAWN"], lat: 53.3432, lon: -8.4723 },
  { code: "ATHRY", name: "Athenry", codes: ["ATHRY"], lat: 53.3015, lon: -8.7485 },
  { code: "GALWY", name: "Galway", codes: ["GALWY"], lat: 53.2736, lon: -9.047 },
  { code: "RSCMN", name: "Roscommon", codes: ["RSCMN"], lat: 53.6243, lon: -8.1963 },
  { code: "CSREA", name: "Castlerea", codes: ["CSREA"], lat: 53.7612, lon: -8.4845 },
  { code: "LFORD", name: "Longford", codes: ["LFORD"], lat: 53.7243, lon: -7.7957 },
  { code: "KLDRE", name: "Kildare", codes: ["KLDRE"], lat: 53.163, lon: -6.908 },
  { code: "HSTON", name: "Dublin Heuston", codes: ["HSTON"], lat: 53.3464, lon: -6.2942 },
  { code: "CNLLY", name: "Dublin Connolly", codes: ["CNLLY"], lat: 53.3531, lon: -6.2459 },
];

export interface BoardTrain {
  code: string;
  trainDate: string; // e.g. "28 Oct 2026"
  origin: string;
  destination: string;
  schDepart: string; // "HH:MM" at the queried station
  expDepart: string;
  expArrival?: string;
  status?: string;
  lateMin: number;
  dueInMin: number;
  lastLocation: string;
  locationType: string; // O origin, S stop, D destination, T timing point
}

export interface MovementStop {
  station: string;
  name: string;
  order: number;
  type: string;
  schArrS: number | null; // seconds since the service day's midnight (can exceed 24 h)
  schDepS: number | null;
  arrDelayMin: number | null;
  depDelayMin: number | null;
}

export interface Movements {
  code: string;
  trainDate: string;
  route: string; // "Origin > Destination", as in training
  stops: MovementStop[]; // sorted by order
}

export function hasLiveInfo(train: BoardTrain): boolean {
  return !!train.status && train.status.toLowerCase() !== "no information";
}

function baseUrl(): string {
  // Native: call the API directly. Browser (dev): go through Vite's proxy.
  return Capacitor.isNativePlatform() ? "https://api.irishrail.ie" : "/irishrail";
}

export async function fetchXml(
  path: string,
  { timeoutMs = 10_000, retries = 2 }: { timeoutMs?: number; retries?: number } = {},
): Promise<Document> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${baseUrl()}/realtime/realtime.asmx/${path}`, {
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`Irish Rail returned HTTP ${res.status}`);
      return parseXml(await res.text());
    } catch (e) {
      lastError = e;
      if (attempt < retries) await new Promise((r) => setTimeout(r, 800 * 2 ** attempt));
    } finally {
      clearTimeout(timer);
    }
  }
  // Network failures surface as TypeError ("Failed to fetch") or AbortError: say it plainly.
  const offline = !(lastError instanceof Error) || lastError.name === "TypeError" || lastError.name === "AbortError";
  throw offline ? new Error("Can't reach Irish Rail") : lastError;
}

export function parseXml(text: string): Document {
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.getElementsByTagName("parsererror").length > 0) {
    throw new Error("Irish Rail sent an unreadable response");
  }
  return doc;
}

function field(el: Element, tag: string): string {
  return el.getElementsByTagName(tag)[0]?.textContent?.trim() ?? "";
}

function items(doc: Document, tag: string): Element[] {
  return Array.from(doc.getElementsByTagName(tag));
}

export function parseStations(doc: Document): Station[] {
  const byName = new Map<string, Station>();
  for (const el of items(doc, "objStation")) {
    const code = field(el, "StationCode");
    const name = field(el, "StationDesc");
    // All-capitals entries are junctions and depots, not passenger stations.
    if (!code || !name || name === name.toUpperCase()) continue;
    const existing = byName.get(name);
    if (existing) existing.codes.push(code);
    else byName.set(name, { code, name, codes: [code] });
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function parseStationBoard(doc: Document): BoardTrain[] {
  return items(doc, "objStationData").map((el) => ({
    code: field(el, "Traincode"),
    trainDate: field(el, "Traindate"),
    origin: field(el, "Origin"),
    destination: field(el, "Destination"),
    schDepart: field(el, "Schdepart"),
    expDepart: field(el, "Expdepart"),
    expArrival: field(el, "Exparrival"),
    status: field(el, "Status"),
    lateMin: Number(field(el, "Late")) || 0,
    dueInMin: Number(field(el, "Duein")) || 0,
    lastLocation: field(el, "Lastlocation"),
    locationType: field(el, "Locationtype"),
  }));
}

/** "HH:MM:SS" -> seconds; empty or "00:00:00" (the feed's "not applicable") -> null. */
export function seconds(text: string): number | null {
  if (!text || text === "00:00:00") return null;
  const [h, m, s] = text.split(":").map(Number);
  return h * 3600 + m * 60 + (s || 0);
}

/** Scheduled times along a journey only go forward; add a day after midnight. */
export function unwrapMidnight(times: (number | null)[]): (number | null)[] {
  let offset = 0;
  let last = -Infinity;
  return times.map((t) => {
    if (t === null) return null;
    if (t + offset < last - HALF_DAY_S) offset += DAY_S;
    last = t + offset;
    return last;
  });
}

/** Put an actual time on the same day as its scheduled time (closest within 12 h). */
export function align(actual: number | null, scheduled: number | null): number | null {
  if (actual === null || scheduled === null) return null;
  return actual - Math.round((actual - scheduled) / DAY_S) * DAY_S;
}

export function parseMovements(doc: Document): Movements | null {
  const rows = items(doc, "objTrainMovements")
    .map((el) => ({ el, order: Number(field(el, "LocationOrder")) }))
    .sort((a, b) => a.order - b.order);
  if (rows.length === 0) return null;

  const schedFlat = unwrapMidnight(
    rows.flatMap(({ el }) => [seconds(field(el, "ScheduledArrival")), seconds(field(el, "ScheduledDeparture"))]),
  );
  const stops = rows.map(({ el, order }, i): MovementStop => {
    const schArr = schedFlat[2 * i];
    const schDep = schedFlat[2 * i + 1];
    const actArr = align(seconds(field(el, "Arrival")), schArr);
    const actDep = align(seconds(field(el, "Departure")), schDep);
    return {
      station: field(el, "LocationCode"),
      name: field(el, "LocationFullName"),
      order,
      type: field(el, "LocationType"),
      schArrS: schArr,
      schDepS: schDep,
      arrDelayMin: actArr !== null && schArr !== null ? (actArr - schArr) / 60 : null,
      depDelayMin: actDep !== null && schDep !== null ? (actDep - schDep) / 60 : null,
    };
  });
  const first = rows[0].el;
  return {
    code: field(first, "TrainCode"),
    trainDate: field(first, "TrainDate"),
    route: `${field(first, "TrainOrigin")} > ${field(first, "TrainDestination")}`,
    stops,
  };
}

/** "28 Oct 2026" -> weekday with Monday = 0 (as pandas uses in training). */
export function weekdayOf(trainDate: string): number {
  const [day, month, year] = trainDate.split(" ");
  const utc = new Date(Date.UTC(Number(year), MONTHS.indexOf(month), Number(day)));
  return (utc.getUTCDay() + 6) % 7;
}

export function parseStationsWithCoords(doc: Document): StationWithCoords[] {
  const byName = new Map<string, StationWithCoords>();
  for (const el of items(doc, "objStation")) {
    const code = field(el, "StationCode");
    const name = field(el, "StationDesc");
    const lat = Number(field(el, "StationLatitude"));
    const lon = Number(field(el, "StationLongitude"));
    if (!code || !name || name === name.toUpperCase()) continue;
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || (lat === 0 && lon === 0)) continue;
    const existing = byName.get(name);
    if (existing) existing.codes.push(code);
    else byName.set(name, { code, name, codes: [code], lat, lon });
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Service type (#040): the route text ("DART", "Commuter") is more reliable than the
 * train code's letter, which only gives a rough family; the prefix is the fallback.
 */
export function trainServiceType(code: string, text = ""): LiveTrain["serviceType"] {
  if (/\bDART\b/i.test(text)) return "DART";
  if (/\bcommuter\b/i.test(text)) return "Commuter";
  if (/\bintercity\b/i.test(text)) return "InterCity";
  const prefix = code.charAt(0).toUpperCase();
  if (prefix === "A") return "InterCity";
  if (prefix === "E") return "DART";
  if (prefix === "D" || prefix === "P" || prefix === "B") return "Commuter";
  return "Train";
}

// ---- Train kinematics from consecutive positions (#038) ----------------------------

/** A distinct reported position and when it was first and last seen. */
interface TrainFix {
  lat: number;
  lon: number;
  firstSeen: number;
  lastSeen: number;
}

export interface TrainKinematics {
  speedKmh: number | null;
  headingDeg: number | null;
  unchangedForS: number;
}

/** Positions closer than this are "the same report" (feed jitter). */
const SAME_POSITION_M = 25;
/** Kept per train: the last 3 distinct positions. */
export const TRAIN_HISTORY = 3;
const trainHistory = new Map<string, TrainFix[]>();

export function clearTrainHistory(): void {
  trainHistory.clear();
}

/**
 * Record one reported position (fetched at `atMs`) and derive speed and heading from
 * the last two distinct positions, timed by when each was first seen. A position that
 * hasn't changed only extends `unchangedForS`; the last speed is kept.
 */
export function observeTrainPosition(code: string, lat: number, lon: number, atMs: number): TrainKinematics {
  const key = code.toUpperCase();
  const hist = trainHistory.get(key) ?? [];
  const last = hist[hist.length - 1];
  if (last && haversineM(last.lat, last.lon, lat, lon) < SAME_POSITION_M) {
    last.lastSeen = Math.max(last.lastSeen, atMs);
  } else if (!last || atMs > last.firstSeen) {
    hist.push({ lat, lon, firstSeen: atMs, lastSeen: atMs });
    while (hist.length > TRAIN_HISTORY) hist.shift();
  }
  trainHistory.set(key, hist);
  // Forget trains not reported for 2 h (terminated services).
  if (trainHistory.size > 200) {
    for (const [k, h] of trainHistory) if (atMs - h[h.length - 1].lastSeen > 2 * 3_600_000) trainHistory.delete(k);
  }
  const cur = hist[hist.length - 1];
  const prev = hist[hist.length - 2];
  let speedKmh: number | null = null;
  let headingDeg: number | null = null;
  if (prev && cur.firstSeen > prev.firstSeen) {
    const dt = (cur.firstSeen - prev.firstSeen) / 1000;
    const d = haversineM(prev.lat, prev.lon, cur.lat, cur.lon);
    const kmh = (d / dt) * 3.6;
    if (kmh <= 200) speedKmh = Math.round(kmh * 10) / 10; // faster than any Irish train: bad fix
    headingDeg = Math.round(bearingDeg(prev.lat, prev.lon, cur.lat, cur.lon));
  }
  return { speedKmh, headingDeg, unchangedForS: Math.max(0, Math.round((atMs - cur.firstSeen) / 1000)) };
}

/** Typical running speed when no measured speed exists (m/s). */
const TYPICAL_MPS: Record<LiveTrain["serviceType"], number> = { InterCity: 30, Commuter: 22, DART: 14, Train: 22 };

export interface TrainUncertaintyContext {
  /** Last status line, e.g. "Arrived Athlone" or "Departed Athlone next stop Clara". */
  lastLocation?: string;
  speedKmh?: number | null;
  /** Seconds since the position last changed. */
  ageS?: number;
  stations?: StationWithCoords[];
}

function stationByName(name: string, stations: StationWithCoords[]): StationWithCoords | undefined {
  const n = name.trim().toLowerCase();
  if (!n) return undefined;
  return (
    stations.find((s) => s.name.toLowerCase() === n) ??
    stations.find((s) => s.name.toLowerCase().includes(n) || n.includes(s.name.toLowerCase()))
  );
}

/**
 * Estimate where a train could actually be around its reported point.
 * Irish Rail reports station/track-circuit updates rather than continuous high-Hz GPS,
 * and InterCity trains travel faster (~35 m/s) with larger headway between timing points.
 * The status text narrows it (#039): "Arrived X" means it is at X (150 m); "Departed X
 * next stop Y" bounds it by how far it can have run since, and never past Y.
 */
export function trainUncertaintyRadiusM(
  status: LiveTrain["status"],
  serviceType: LiveTrain["serviceType"],
  lateMin: number | null,
  ctx: TrainUncertaintyContext = {},
): number {
  if (status === "N") return 180; // at origin platform, not yet departed
  if (status === "T") return 140; // terminated at destination
  const text = ctx.lastLocation ?? "";
  if (/^\s*arrived\b/i.test(text)) return 150;
  const dep = /departed\s+(.+?)\s+next stop\s+(.+?)\s*$/i.exec(text);
  if (dep) {
    const stations = ctx.stations ?? MIDLANDS_STATIONS;
    const x = stationByName(dep[1], stations);
    const y = stationByName(dep[2], stations);
    if (x && y) {
      const legM = haversineM(x.lat, x.lon, y.lat, y.lon);
      const mps = ctx.speedKmh && ctx.speedKmh > 1 ? ctx.speedKmh / 3.6 : TYPICAL_MPS[serviceType];
      // A report is at least ~1 min old when first seen (the feed updates about once a minute).
      const ranM = mps * Math.max(60, ctx.ageS ?? 60);
      return Math.round(Math.max(150, Math.min(ranM, legM)));
    }
  }
  const base = serviceType === "InterCity" ? 1100 : serviceType === "Commuter" ? 650 : 320;
  const delayJitter = lateMin !== null && Math.abs(lateMin) > 2 ? Math.min(900, Math.abs(lateMin) * 65) : 0;
  return Math.round(base + delayJitter);
}

export function parseCurrentTrains(
  doc: Document,
  fetchedAtMs = Date.now(),
  stations: StationWithCoords[] = MIDLANDS_STATIONS,
): LiveTrain[] {
  const out: LiveTrain[] = [];
  for (const el of items(doc, "objTrainPositions")) {
    const code = field(el, "TrainCode");
    const lat = Number(field(el, "TrainLatitude"));
    const lon = Number(field(el, "TrainLongitude"));
    if (!code || !Number.isFinite(lat) || !Number.isFinite(lon) || (lat === 0 && lon === 0)) continue;
    const rawStatus = field(el, "TrainStatus").toUpperCase();
    const status: LiveTrain["status"] = rawStatus === "R" ? "R" : rawStatus === "T" ? "T" : "N";
    const publicMessage = field(el, "PublicMessage").replace(/\\n/g, "\n");
    const lines = publicMessage.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    // Typical lines: ["A705", "10:00 - Galway to Dublin Heuston (4 mins late)", "Departed Athlone next stop Clara"]
    const routeLine = lines.find((l) => /\bto\b/i.test(l)) ?? lines[1] ?? "";
    const route = routeLine.replace(/^\d{2}:\d{2}\s*-\s*/, "").replace(/\s*\([^)]*\)\s*$/, "").trim();
    const lateMatch = publicMessage.match(/\((-?\d+)\s*mins?\s*(late|early)\)/i);
    const saidMin = lateMatch
      ? (lateMatch[2].toLowerCase() === "early" ? -Math.abs(Number(lateMatch[1])) : Number(lateMatch[1]))
      : null;
    // A train waiting to start is reported as hours "early": that is its wait, not its running.
    const lateMin = saidMin !== null && saidMin < -20 ? null : saidMin;
    const lastLocation = lines.length >= 3 ? lines[lines.length - 1] : "";
    const serviceType = trainServiceType(code, `${route}\n${publicMessage}`);
    const kin = observeTrainPosition(code, lat, lon, fetchedAtMs);
    out.push({
      code,
      trainDate: field(el, "TrainDate"),
      status,
      lat,
      lon,
      direction: field(el, "Direction"),
      publicMessage,
      route,
      lateMin,
      lastLocation,
      serviceType,
      uncertaintyRadiusM: trainUncertaintyRadiusM(status, serviceType, lateMin, {
        lastLocation,
        speedKmh: kin.speedKmh,
        ageS: kin.unchangedForS,
        stations,
      }),
      speedKmh: kin.speedKmh,
      headingDeg: kin.headingDeg,
      unchangedForS: kin.unchangedForS,
    });
  }
  return out;
}

/** Train movements (#079): LRU of 50. Shared by the map, planner, departures and co-pilot,
 * so repeated lookups and in-flight duplicates share one request (#037); 60 s TTL so a
 * refresh still sees new delays. */
export const MOVEMENTS_CACHE_MAX = 50;
export const MOVEMENTS_TTL_MS = 60_000;
export const movementsCache = new LruCache<string, Promise<Movements | null>>(MOVEMENTS_CACHE_MAX, MOVEMENTS_TTL_MS);

/** Station boards (#037): 20 s TTL, in-flight promises shared. */
export const BOARD_TTL_MS = 20_000;
export const boardCache = new LruCache<string, Promise<BoardTrain[]>>(40, BOARD_TTL_MS);

/** Cache a promise under `key`; a rejected promise is dropped so the next call retries. */
function shared<T>(cache: LruCache<string, Promise<T>>, key: string, make: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit) return hit;
  const p = make();
  cache.set(key, p);
  p.catch(() => {
    if (cache.get(key) === p) cache.delete(key);
  });
  return p;
}

// ---- Station list cache (#036) ---------------------------------------------------------

export const STATIONS_KEY = "stations-v3";
export const STATIONS_TTL_MS = 7 * 24 * 3_600_000;
interface CachedStations {
  at: number;
  list: StationWithCoords[];
}
let stationsInFlight: Promise<StationWithCoords[]> | null = null;

/** The station list cached on the phone (may be stale or empty); no network. */
export function cachedStationList(): StationWithCoords[] {
  return load<CachedStations>(STATIONS_KEY, { at: 0, list: [] }).list;
}

/**
 * All passenger stations with coordinates, fetched at most once a week (#036).
 * Falls back to a stale copy, then to the built-in Midlands list, when offline.
 */
export function stationsCached(now = Date.now()): Promise<StationWithCoords[]> {
  const cached = load<CachedStations>(STATIONS_KEY, { at: 0, list: [] });
  if (cached.list.length && now - cached.at < STATIONS_TTL_MS) return Promise.resolve(cached.list);
  stationsInFlight ??= fetchXml("getAllStationsXML")
    .then(parseStationsWithCoords)
    .then((list) => {
      if (!list.length) throw new Error("Irish Rail sent no stations");
      save(STATIONS_KEY, { at: Date.now(), list } satisfies CachedStations);
      return list;
    })
    .catch(() => (cached.list.length ? cached.list : MIDLANDS_STATIONS))
    .finally(() => {
      stationsInFlight = null;
    });
  return stationsInFlight;
}

export const api = {
  stations: async () => parseStations(await fetchXml("getAllStationsXML")),
  stationsWithCoords: () => stationsCached(),
  currentTrains: async () => {
    const doc = await fetchXml("getCurrentTrainsXML");
    const list = cachedStationList();
    return parseCurrentTrains(doc, Date.now(), list.length ? list : MIDLANDS_STATIONS);
  },
  board: (stationCode: string, minutes = 90): Promise<BoardTrain[]> =>
    shared(boardCache, `${stationCode.toUpperCase()}|${minutes}`, async () =>
      parseStationBoard(
        await fetchXml(`getStationDataByCodeXML_WithNumMins?StationCode=${encodeURIComponent(stationCode)}&NumMins=${minutes}`),
      ),
    ),
  movements: (trainCode: string, trainDate: string): Promise<Movements | null> =>
    shared(movementsCache, `${trainCode}|${trainDate}`, async () =>
      parseMovements(
        await fetchXml(
          `getTrainMovementsXML?TrainId=${encodeURIComponent(trainCode)}&TrainDate=${encodeURIComponent(trainDate)}`,
        ),
      ),
    ),
};
