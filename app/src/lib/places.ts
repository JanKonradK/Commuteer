// Unified place search (stops, Irish Rail stations, Athlone/Midlands POIs, shuttles,
// and optional OpenStreetMap Nominatim geocoding) plus OSRM real street walking paths.

import { Capacitor } from "@capacitor/core";
import { parseOsrmSteps, type WalkStep } from "../map/WalkSteps";
import { type BusPack, groupStops } from "./buses";
import { MIDLANDS_STATIONS, type StationWithCoords } from "./irishRail";
import { fitPersonalWalkSpeedMps } from "./personalStats";
import { byNumber } from "./format";
import { haversineM } from "./realWorld";
import { load, save } from "./storage";

export type PlaceKind = "stop" | "station" | "poi" | "address" | "gps" | "pin";

export interface Place {
  id: string;
  name: string;
  subtitle: string;
  kind: PlaceKind;
  lat: number;
  lon: number;
  stopGroupKey?: string;
  stationCode?: string;
}

/** Curated Athlone & Midlands landmarks for instant offline Google-Maps-style search. */
export const ATHLONE_POIS: Place[] = [
  {
    id: "poi:athlone-station",
    name: "Athlone Bus & Train Station",
    subtitle: "Rail & bus hub · A1, A2, 466, 70, 72, 73, Dublin/Galway trains",
    kind: "station",
    lat: 53.4273,
    lon: -7.9368,
    stationCode: "ATLNE",
  },
  {
    id: "poi:tus-east",
    name: "TUS Athlone (East Campus / AIT)",
    subtitle: "Dublin Road · A1, A2, 70",
    kind: "poi",
    lat: 53.4188,
    lon: -7.9052,
  },
  {
    id: "poi:golden-island",
    name: "Golden Island Shopping Centre",
    subtitle: "Athlone Town · A1, A2",
    kind: "poi",
    lat: 53.4212,
    lon: -7.9317,
  },
  {
    id: "poi:athlone-towncentre",
    name: "Athlone Towncentre",
    subtitle: "Dublin Gate St · A1, A2, 466",
    kind: "poi",
    lat: 53.4234,
    lon: -7.9369,
  },
  {
    id: "poi:athlone-castle",
    name: "Athlone Castle & Luan Gallery",
    subtitle: "Town Bridge · A1, A2",
    kind: "poi",
    lat: 53.4232,
    lon: -7.9426,
  },
  {
    id: "poi:primary-care",
    name: "Athlone Primary Care Centre",
    subtitle: "Clonbrusk / Coosan · A2",
    kind: "poi",
    lat: 53.4337,
    lon: -7.9296,
  },
  {
    id: "poi:regional-sports",
    name: "Athlone Regional Sports Centre",
    subtitle: "Ballymahon Rd / Arcadia · A2",
    kind: "poi",
    lat: 53.4293,
    lon: -7.9288,
  },
  {
    id: "poi:monksland",
    name: "Monksland & Bellanamullia",
    subtitle: "West Athlone · A1, A2",
    kind: "poi",
    lat: 53.4216,
    lon: -7.9892,
  },
  {
    id: "poi:dept-education",
    name: "Department of Education (Cornamaddy)",
    subtitle: "Clonbrusk · A2",
    kind: "poi",
    lat: 53.4383,
    lon: -7.9163,
  },
  {
    id: "poi:garrycastle",
    name: "Garrycastle / Blyry Industrial Estate",
    subtitle: "East Athlone · A2",
    kind: "poi",
    lat: 53.4255,
    lon: -7.8992,
  },
  {
    id: "poi:center-parcs",
    name: "Center Parcs Longford Forest",
    subtitle: "Ballymahon · 466 + Shuttle",
    kind: "poi",
    lat: 53.5535,
    lon: -7.7176,
  },
  {
    id: "poi:ballymahon",
    name: "Ballymahon Town Centre",
    subtitle: "Co. Longford · Bus 466",
    kind: "poi",
    lat: 53.5625,
    lon: -7.7642,
  },
  {
    id: "poi:moate",
    name: "Moate Town",
    subtitle: "Co. Westmeath · Bus 70, 763",
    kind: "poi",
    lat: 53.3958,
    lon: -7.7217,
  },
  {
    id: "poi:ballinasloe",
    name: "Ballinasloe",
    subtitle: "Co. Galway · Train & Bus",
    kind: "station",
    lat: 53.3363,
    lon: -8.2408,
    stationCode: "BSLOE",
  },
  {
    id: "poi:mullingar",
    name: "Mullingar",
    subtitle: "Co. Westmeath · Bus 70 & Train",
    kind: "station",
    lat: 53.523,
    lon: -7.3461,
    stationCode: "MLGAR",
  },
  {
    id: "poi:tullamore",
    name: "Tullamore",
    subtitle: "Co. Offaly · Train & Bus",
    kind: "station",
    lat: 53.2704,
    lon: -7.4998,
    stationCode: "TMORE",
  },
  {
    id: "poi:dublin-heuston",
    name: "Dublin Heuston Station",
    subtitle: "Irish Rail InterCity",
    kind: "station",
    lat: 53.3464,
    lon: -6.2942,
    stationCode: "HSTON",
  },
  {
    id: "poi:galway",
    name: "Galway Ceannt Station",
    subtitle: "Irish Rail InterCity & 763",
    kind: "station",
    lat: 53.2736,
    lon: -9.047,
    stationCode: "GALWY",
  },
];

let cachedStopPlaces: { pack: BusPack; places: Place[] } | null = null;

/** Build searchable Place items from all stop groups in the bus pack, including route lists. */
export function busStopPlaces(pack: BusPack): Place[] {
  if (cachedStopPlaces?.pack === pack) return cachedStopPlaces.places;
  const groups = groupStops(pack);
  // Precompute routes serving each stop index.
  const stopRoutes = new Map<number, Set<string>>();
  for (const [, routeIdx, , , calls] of pack.trips) {
    const rName = pack.routes[routeIdx][1];
    for (const [sIdx] of calls) {
      let set = stopRoutes.get(sIdx);
      if (!set) {
        set = new Set();
        stopRoutes.set(sIdx, set);
      }
      set.add(rName);
    }
  }
  const places: Place[] = groups.map((g) => {
    const s = pack.stops[g.stops[0]];
    const routes = new Set<string>();
    for (const idx of g.stops) {
      stopRoutes.get(idx)?.forEach((r) => routes.add(r));
    }
    const routeList = [...routes].sort(byNumber).slice(0, 6).join(", ");
    return {
      id: `stop:${g.key}`,
      name: g.name,
      subtitle: routeList ? `Bus stop · ${routeList}` : "Bus stop",
      kind: "stop",
      lat: s[2],
      lon: s[3],
      stopGroupKey: g.key,
    };
  });
  cachedStopPlaces = { pack, places };
  return places;
}

/** Irish -> English town aliases for local place search (#215). */
export const IRISH_PLACE_ALIASES: readonly [irish: string, english: string][] = [
  ["Baile Átha Luain", "Athlone"],
  ["An Muileann gCearr", "Mullingar"],
  ["Tulach Mhór", "Tullamore"],
  ["Béal Átha na Sluaighe", "Ballinasloe"],
  ["An Longfort", "Longford"],
];

/** Fold accents (NFD) and lowercase so "Sli an Choiste" matches "Slí an Chóiste" (#215). */
export function foldText(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

/** Optimal string alignment (Damerau-Levenshtein) distance for typo-tolerant search (#215). */
export function damerauLevenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (a === b) return 0;
  if (m === 0) return n;
  if (n === 0) return m;
  const d: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) d[i][0] = i;
  for (let j = 0; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        v = Math.min(v, d[i - 2][j - 2] + 1);
      }
      d[i][j] = v;
    }
  }
  return d[m][n];
}

function expandIrishAliases(foldedQuery: string): string {
  let out = foldedQuery;
  for (const [irish, english] of IRISH_PLACE_ALIASES) {
    const irF = foldText(irish);
    const enF = foldText(english);
    if (out.includes(irF)) {
      out = out.replaceAll(irF, enF);
    } else if (out.length >= 5 && irF.startsWith(out)) {
      return enF;
    }
  }
  return out;
}

function tokenMatches(token: string, hayF: string, hayWords: string[]): "exact" | "prefix" | "fuzzy" | null {
  if (hayWords.some((w) => w === token)) return "exact";
  if (hayWords.some((w) => w.startsWith(token))) return "prefix";
  if (hayF.includes(token)) return "prefix";
  if (token.length >= 5) {
    for (const w of hayWords) {
      if (Math.abs(w.length - token.length) <= 1 && damerauLevenshtein(token, w) <= 1) return "fuzzy";
      if (w.length > token.length && damerauLevenshtein(token, w.slice(0, token.length)) <= 1) return "fuzzy";
    }
  }
  return null;
}

/** Fast local fuzzy search across POIs, Irish Rail stations, and all 410 Midlands bus stops (#215). */
export function searchPlacesLocal(
  query: string,
  pack: BusPack | null,
  stations: StationWithCoords[] = MIDLANDS_STATIONS,
  limit = 12,
): Place[] {
  const rawFolded = foldText(query.trim());
  const q = expandIrishAliases(rawFolded);
  const stationPlaces: Place[] = stations.map((st) => ({
    id: `station:${st.code}`,
    name: `${st.name} Station`,
    subtitle: `Irish Rail · ${st.code}`,
    kind: "station",
    lat: st.lat,
    lon: st.lon,
    stationCode: st.code,
  }));
  const all: Place[] = [...ATHLONE_POIS, ...stationPlaces, ...(pack ? busStopPlaces(pack) : [])];
  if (!q) {
    return ATHLONE_POIS.slice(0, limit);
  }
  const tokens = q.split(/\s+/).filter(Boolean);
  const scored: { place: Place; score: number }[] = [];
  const seen = new Set<string>();

  for (const place of all) {
    const nameF = foldText(place.name);
    const subF = foldText(place.subtitle);
    const hayF = `${nameF} ${subF}`;
    const nameWords = nameF.match(/[a-z0-9]+/g) ?? [];
    const hayWords = hayF.match(/[a-z0-9]+/g) ?? [];

    let allMatched = true;
    let fuzzyCount = 0;
    let namePrefixCount = 0;
    for (const t of tokens) {
      const m = tokenMatches(t, hayF, hayWords);
      if (!m) {
        allMatched = false;
        break;
      }
      if (m === "fuzzy") fuzzyCount++;
      if (nameWords.some((w) => w.startsWith(t))) namePrefixCount++;
    }
    if (!allMatched) continue;

    const dedupeKey = `${nameF.replace(/\s+station$/, "")}@${place.lat.toFixed(3)},${place.lon.toFixed(3)}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    let score = 0;
    if (nameF === q) score += 120;
    else if (nameF.startsWith(q)) score += 80;
    else if (namePrefixCount === tokens.length && fuzzyCount === 0) score += 68;
    else if (nameF.includes(q)) score += 50;
    else if (fuzzyCount === 0) score += 28;
    else score += Math.max(12, 24 - fuzzyCount * 6);

    if (place.kind === "poi") score += 18;
    if (place.kind === "station") score += 14;
    if (/\bA[12]\b/.test(place.subtitle)) score += 10;
    // A namesake far away is rarely the one meant.
    score -= Math.min(30, haversineM(place.lat, place.lon, 53.4239, -7.9407) / 2_000);
    scored.push({ place, score });
  }
  return scored
    .sort((a, b) => b.score - a.score || a.place.name.localeCompare(b.place.name))
    .slice(0, limit)
    .map((s) => s.place);
}

// ---- Polite use of free OpenStreetMap services (#072, #073) ----------------------------

/**
 * Generic identifying header for OSM services, sent on native only (browsers set their own
 * User-Agent). Never an email address or any personal detail.
 */
export const OSM_CLIENT_ID = `Commuteer/${typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev"} (+https://github.com/jankonradk/commuteer)`;
/** Shown under online search results, as the Nominatim usage policy requires. */
export const OSM_ATTRIBUTION = "Search © OpenStreetMap contributors";

function osmHeaders(): Record<string, string> {
  const h: Record<string, string> = { Accept: "application/json" };
  if (Capacitor.isNativePlatform()) h["User-Agent"] = OSM_CLIENT_ID;
  return h;
}

/** At most one request per `minGapMs` (Nominatim's and the FOSSGIS router's policy is 1 req/s). */
export class RateLimiter {
  private next = 0;
  constructor(public minGapMs = 1000) {}
  /** Resolves when the caller may send; calls are spaced `minGapMs` apart in order. */
  async wait(): Promise<void> {
    const now = Date.now();
    const at = Math.max(now, this.next);
    this.next = at + this.minGapMs;
    if (at > now) await new Promise((r) => setTimeout(r, at - now));
  }
  reset(): void {
    this.next = 0;
  }
}

/** A small persistent LRU (localStorage), with an optional TTL. */
export class StoredLru<V> {
  private map = new Map<string, { v: V; at: number }>();
  private loaded = false;
  constructor(
    private key: string,
    readonly max: number,
    readonly ttlMs = Infinity,
  ) {}
  private ensure() {
    if (this.loaded) return;
    this.loaded = true;
    const now = Date.now();
    for (const [k, v, at] of load<[string, V, number][]>(this.key, []).slice(-this.max)) {
      if (now - at <= this.ttlMs) this.map.set(k, { v, at });
    }
  }
  get size(): number {
    this.ensure();
    return this.map.size;
  }
  get(k: string): V | undefined {
    this.ensure();
    const hit = this.map.get(k);
    if (!hit) return undefined;
    if (Date.now() - hit.at > this.ttlMs) {
      this.map.delete(k);
      return undefined;
    }
    this.map.delete(k);
    this.map.set(k, hit); // most recent last
    return hit.v;
  }
  set(k: string, v: V): void {
    this.ensure();
    this.map.delete(k);
    this.map.set(k, { v, at: Date.now() });
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value as string);
    save(this.key, [...this.map].map(([key, e]) => [key, e.v, e.at]));
  }
  clear(): void {
    this.map.clear();
    this.loaded = true;
    save(this.key, []);
  }
}

export const NOMINATIM_CACHE_MAX = 50;
export const NOMINATIM_TTL_MS = 24 * 3_600_000;
export const nominatimLimiter = new RateLimiter(1000);
export const nominatimCache = new StoredLru<Place[]>("nominatim-v1", NOMINATIM_CACHE_MAX, NOMINATIM_TTL_MS);

/**
 * Optional live OpenStreetMap Nominatim address search (Ireland, bounded to Athlone/Midlands).
 * Cached for 24 h (50 queries) and rate limited to 1 request per second (#072).
 */
export async function searchPlacesOnline(query: string, timeoutMs = 3500): Promise<Place[]> {
  const q = query.trim();
  if (q.length < 3) return [];
  const cacheKey = q.toLowerCase();
  const hit = nominatimCache.get(cacheKey);
  if (hit) return hit;
  await nominatimLimiter.wait();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const params = new URLSearchParams({
      q,
      format: "jsonv2",
      countrycodes: "ie",
      viewbox: "-8.6,53.9,-7.2,53.0",
      bounded: "1",
      limit: "6",
    });
    const res = await fetch(`https://nominatim.openstreetmap.org/search?${params.toString()}`, {
      signal: controller.signal,
      headers: osmHeaders(),
    });
    if (!res.ok) return [];
    const rows = (await res.json()) as {
      place_id: number;
      display_name: string;
      name?: string;
      lat: string;
      lon: string;
      type?: string;
    }[];
    const places = rows.map((r) => {
      const parts = r.display_name.split(",").map((p) => p.trim());
      return {
        id: `osm:${r.place_id}`,
        name: r.name || parts[0] || q,
        subtitle: parts.slice(1, 4).join(", ") || "Ireland",
        kind: "address" as const,
        lat: Number(r.lat),
        lon: Number(r.lon),
      };
    });
    nominatimCache.set(cacheKey, places);
    return places;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export const REVERSE_CACHE_MAX = 100;
export const reverseCache = new StoredLru<Place>("nominatim-rev-v1", REVERSE_CACHE_MAX, 7 * 24 * 3_600_000);

/** #135: cache key for a reverse lookup, rounded to 4 dp (~11 m). */
export const reverseKey = (lat: number, lon: number) => `${lat.toFixed(4)},${lon.toFixed(4)}`;

/**
 * #135: name a dropped pin via Nominatim reverse geocoding, through the same 1 req/s queue as
 * search (#072), cached by 4-dp coordinate. Null when offline or nothing is there.
 */
export async function reverseGeocode(lat: number, lon: number, timeoutMs = 3500): Promise<Place | null> {
  const key = reverseKey(lat, lon);
  const hit = reverseCache.get(key);
  if (hit) return hit;
  await nominatimLimiter.wait();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const params = new URLSearchParams({ lat: lat.toFixed(5), lon: lon.toFixed(5), format: "jsonv2", zoom: "18", addressdetails: "0" });
    const res = await fetch(`https://nominatim.openstreetmap.org/reverse?${params.toString()}`, {
      signal: controller.signal,
      headers: osmHeaders(),
    });
    if (!res.ok) return null;
    const r = (await res.json()) as { place_id?: number; display_name?: string; name?: string; error?: string };
    if (!r.display_name || r.error) return null;
    const parts = r.display_name.split(",").map((p) => p.trim());
    const place: Place = {
      id: `pin:${key}`,
      name: r.name || parts[0] || "Dropped pin",
      subtitle: parts.slice(1, 4).join(", ") || key,
      kind: "pin",
      lat,
      lon,
    };
    reverseCache.set(key, place);
    return place;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Debounced online search (#072): only the last query typed within `delayMs` is sent,
 * so typing "athlone" sends one request, not seven.
 */
export function createOnlineSearch(
  onResults: (query: string, places: Place[]) => void,
  delayMs = 600,
  search: (q: string) => Promise<Place[]> = searchPlacesOnline,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let latest = "";
  return {
    query(text: string) {
      latest = text;
      clearTimeout(timer);
      if (text.trim().length < 3) {
        onResults(text, []);
        return;
      }
      timer = setTimeout(() => {
        const q = text;
        void search(q).then((places) => {
          if (q === latest) onResults(q, places);
        });
      }, delayMs);
    },
    cancel() {
      clearTimeout(timer);
      latest = "";
    },
  };
}

export interface WalkRoute {
  polyline: [number, number][];
  distanceM: number;
  durationMin: number;
  roadRouted: boolean;
  /** Turn-by-turn walking maneuvers from OSRM `steps=true` (#209). */
  steps?: WalkStep[];
  /** Router's raw duration (seconds at 5 km/h), used to rescale when walk speed changes (#206). */
  rawDurationS?: number;
}

/** Walk routes (#073): persistent, LRU-bounded (#079) so panning around for hours can't grow memory. */
export const WALK_CACHE_MAX = 200;
export const walkCache = new StoredLru<WalkRoute>("walk-routes-v1", WALK_CACHE_MAX);
export const walkLimiter = new RateLimiter(1000);
/** The FOSSGIS pedestrian router (the OSRM demo server only routes cars). */
export const WALK_ROUTER_URL = "https://routing.openstreetmap.de/routed-foot/route/v1/foot";
/** The foot profile's walking speed (5 km/h); durations are rescaled to the user's pace. */
const ROUTER_WALK_MPS = 5 / 3.6;
export const DEFAULT_WALK_MPS = 1.25;

// ---- Walking speed (#206) and max walk distance (#207) settings ----------------------------

export type WalkSpeedPreset = "slow" | "normal" | "fast" | "personal";

export const WALK_SPEED_PRESETS: Record<Exclude<WalkSpeedPreset, "personal">, { label: string; kmh: number; mps: number }> = {
  slow: { label: "Slow", kmh: 3.6, mps: 3.6 / 3.6 },
  normal: { label: "Normal", kmh: 4.5, mps: 4.5 / 3.6 },
  fast: { label: "Fast", kmh: 5.4, mps: 5.4 / 3.6 },
};

export const WALK_SPEED_KEY = "walk-speed-v1";
export const MAX_WALK_KEY = "max-walk-m-v1";
export const MAX_WALK_OPTIONS = [400, 800, 1200] as const;
export type MaxWalkOption = (typeof MAX_WALK_OPTIONS)[number];
export const DEFAULT_MAX_WALK_M: MaxWalkOption = 1200;

export function getWalkSpeedPreset(): WalkSpeedPreset {
  const v = load<string>(WALK_SPEED_KEY, "normal");
  return v === "slow" || v === "normal" || v === "fast" || v === "personal" ? v : "normal";
}

export function setWalkSpeedPreset(preset: WalkSpeedPreset): void {
  save(WALK_SPEED_KEY, preset);
}

/** User walking speed in m/s: Slow 3.6 / Normal 4.5 / Fast 5.4 km/h or personal calibration (#206). */
export function getWalkSpeedMps(): number {
  const preset = getWalkSpeedPreset();
  if (preset === "personal") return fitPersonalWalkSpeedMps() ?? DEFAULT_WALK_MPS;
  return WALK_SPEED_PRESETS[preset].mps;
}

export function getMaxWalkM(): MaxWalkOption {
  const v = load<number>(MAX_WALK_KEY, DEFAULT_MAX_WALK_M);
  return v === 400 || v === 800 || v === 1200 ? v : DEFAULT_MAX_WALK_M;
}

export function setMaxWalkM(metres: MaxWalkOption): void {
  save(MAX_WALK_KEY, metres);
}

function rescaleSteps(steps: WalkStep[] | undefined, factor: number): WalkStep[] | undefined {
  if (!steps?.length) return steps;
  return steps.map((s) => ({ ...s, durationS: Math.round(s.durationS * factor) }));
}

/**
 * Fetch real street-level pedestrian path via OSRM (`steps=true`, #209), falling back
 * gracefully to a realistic 1.32x street-network estimate when offline or timed out.
 */
export async function fetchWalkRoute(
  from: { lat: number; lon: number },
  to: { lat: number; lon: number },
  timeoutMs = 3000,
  walkSpeedMps = getWalkSpeedMps(),
): Promise<WalkRoute> {
  const straightM = haversineM(from.lat, from.lon, to.lat, to.lon);
  const fallback: WalkRoute = {
    polyline: [
      [from.lat, from.lon],
      [to.lat, to.lon],
    ],
    distanceM: Math.round(straightM * 1.32),
    durationMin: Math.max(1, Math.ceil((straightM * 1.32) / (walkSpeedMps * 60))),
    roadRouted: false,
  };
  if (straightM < 35) return { ...fallback, distanceM: Math.round(straightM), durationMin: 1 };

  const key = `${from.lat.toFixed(4)},${from.lon.toFixed(4)}>${to.lat.toFixed(4)},${to.lon.toFixed(4)}`;
  const scale = ROUTER_WALK_MPS / walkSpeedMps;
  const cached = walkCache.get(key);
  if (cached) {
    if (cached.rawDurationS !== undefined) {
      return {
        ...cached,
        durationMin: Math.max(1, Math.ceil((cached.rawDurationS * scale) / 60)),
      };
    }
    return cached;
  }

  await walkLimiter.wait();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const url = `${WALK_ROUTER_URL}/${from.lon},${from.lat};${to.lon},${to.lat}?overview=full&geometries=geojson&steps=true`;
    const res = await fetch(url, { signal: controller.signal, headers: osmHeaders() });
    if (!res.ok) return fallback;
    const data = (await res.json()) as {
      routes?: { distance: number; duration: number; geometry: { coordinates: [number, number][] } }[];
    };
    const r = data.routes?.[0];
    if (!r || !r.geometry?.coordinates?.length) return fallback;
    const steps = rescaleSteps(parseOsrmSteps(data), scale);
    const out: WalkRoute = {
      polyline: r.geometry.coordinates.map(([lon, lat]) => [lat, lon]),
      distanceM: Math.round(r.distance),
      // The router assumes 5 km/h: rescale to this walker's speed (#206).
      durationMin: Math.max(1, Math.ceil((r.duration * scale) / 60)),
      roadRouted: true,
      rawDurationS: r.duration,
      ...(steps && steps.length ? { steps } : {}),
    };
    walkCache.set(key, out);
    return out;
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

const ROAD_ROUTER_URL = "https://routing.openstreetmap.de/routed-car/route/v1/driving";
const roadCache = new StoredLru<[number, number][]>("road-lines-v1", 60);

/** The road a vehicle takes past `stops`, for lines nobody has published. Null when unknown. */
export async function fetchRoadLine(stops: readonly (readonly [number, number])[], timeoutMs = 4000): Promise<[number, number][] | null> {
  if (stops.length < 2 || stops.length > 25) return null;
  const path = stops.map(([lat, lon]) => `${lon.toFixed(5)},${lat.toFixed(5)}`).join(";");
  const cached = roadCache.get(path);
  if (cached) return cached;
  await walkLimiter.wait();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${ROAD_ROUTER_URL}/${path}?overview=full&geometries=geojson`, { signal: controller.signal, headers: osmHeaders() });
    if (!res.ok) return null;
    const data = (await res.json()) as { routes?: { geometry?: { coordinates?: [number, number][] } }[] };
    const line = data.routes?.[0]?.geometry?.coordinates?.map(([lon, lat]) => [lat, lon] as [number, number]);
    if (!line || line.length < 2) return null;
    roadCache.set(path, line);
    return line;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
