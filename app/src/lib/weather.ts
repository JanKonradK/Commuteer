// Hourly weather from Open-Meteo (free, no key), scored for someone waiting at a bus stop.

import { load, save } from "./storage";

export interface WeatherHour {
  at: number; // ms epoch, start of the hour
  tempC: number;
  feelsC: number;
  rainChance: number; // 0-100
  rainMm: number; // mm in the hour
  windKmh: number;
  gustKmh: number;
  code: number; // WMO weather code
  isDay: boolean;
}

export const HOUR_MS = 3_600_000;
export const FRESH_MS = 30 * 60_000;
const STALE_MS = 6 * HOUR_MS;
const TIMEOUT_MS = 8_000;
const QUARTER_MS = 15 * 60_000;

/** One 15-minute nowcast slot (#046). */
export interface RainSlot {
  at: number; // ms epoch, start of the 15 min
  rainMm: number; // mm in the 15 min
  rainChance: number; // 0-100
}

interface Cached {
  at: number;
  hours: WeatherHour[];
  quarters?: RainSlot[];
}

export interface Forecast {
  hours: WeatherHour[];
  quarters: RainSlot[];
}

const cacheKey = (lat: number, lon: number) => `weather:${lat.toFixed(2)},${lon.toFixed(2)}`;

// ---- Cache GC (#045): an LRU index of locations; only the 6 most recent are kept. ----
export const WEATHER_INDEX_KEY = "weather:index";
export const WEATHER_KEEP = 6;

function touchIndex(key: string): void {
  const index = load<string[]>(WEATHER_INDEX_KEY, []).filter((k) => k !== key);
  index.unshift(key);
  for (const old of index.splice(WEATHER_KEEP)) {
    try {
      localStorage.removeItem(old);
    } catch {
      // storage unavailable
    }
  }
  save(WEATHER_INDEX_KEY, index);
}

/** Parse an Open-Meteo response (hourly + minutely_15). */
export function parseForecast(json: unknown): Forecast {
  const body = json as { hourly: Record<string, (number | null)[]>; minutely_15?: Record<string, (number | null)[]> };
  const h = body.hourly;
  const hours = (h.time as number[]).map((t, i) => ({
    at: t * 1000,
    tempC: h.temperature_2m[i] ?? 0,
    feelsC: h.apparent_temperature[i] ?? 0,
    rainChance: h.precipitation_probability[i] ?? 0,
    rainMm: h.precipitation[i] ?? 0,
    windKmh: h.wind_speed_10m[i] ?? 0,
    gustKmh: h.wind_gusts_10m[i] ?? 0,
    code: h.weather_code[i] ?? 0,
    isDay: h.is_day[i] === 1,
  }));
  const m = body.minutely_15;
  const quarters: RainSlot[] =
    m && Array.isArray(m.time)
      ? (m.time as number[]).map((t, i) => ({
          at: t * 1000,
          rainMm: m.precipitation?.[i] ?? 0,
          rainChance: m.precipitation_probability?.[i] ?? 0,
        }))
      : [];
  return { hours, quarters };
}

async function fetchForecast(lat: number, lon: number): Promise<Forecast> {
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    "&hourly=temperature_2m,apparent_temperature,precipitation_probability,precipitation," +
    "wind_speed_10m,wind_gusts_10m,weather_code,is_day" +
    "&minutely_15=precipitation,precipitation_probability&forecast_minutely_15=12" +
    "&timezone=auto&forecast_days=2&timeformat=unixtime";
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    if (!res.ok) throw new Error(`Weather HTTP ${res.status}`);
    return parseForecast(await res.json());
  } finally {
    clearTimeout(timer);
  }
}

/** The latest 15-minute nowcast seen by `getForecast` (any location). */
let lastQuarters: RainSlot[] = [];

/** Hourly forecast, cached 30 min; falls back to a cached copy under 6 h old when offline. */
export async function getForecast(lat: number, lon: number, now = Date.now()): Promise<WeatherHour[]> {
  const key = cacheKey(lat, lon);
  const cached = load<Cached | null>(key, null);
  if (cached && now - cached.at < FRESH_MS) {
    lastQuarters = cached.quarters ?? [];
    touchIndex(key);
    return cached.hours;
  }
  try {
    const { hours, quarters } = await fetchForecast(lat, lon);
    save(key, { at: now, hours, quarters } satisfies Cached);
    touchIndex(key);
    lastQuarters = quarters;
    return hours;
  } catch (e) {
    if (cached && now - cached.at < STALE_MS) {
      lastQuarters = cached.quarters ?? [];
      return cached.hours;
    }
    throw e;
  }
}

export interface RainOutlook {
  /** Total rain expected in the window, mm. */
  mm: number;
  /** Highest 15-min rain chance in the window, 0-100. */
  maxChance: number;
  /** Start of the first wet slot (>= 0.1 mm or >= 50%), or null. */
  startsAt: number | null;
  /** True when there's no nowcast covering the window. */
  unknown: boolean;
}

/**
 * Rain in the next `minutes` from the 15-minute nowcast (#046): "Rain in 20 min" beats the
 * hourly forecast for a walk to the stop. Uses the latest `getForecast` nowcast by default.
 */
export function rainNext(minutes: number, nowMs = Date.now(), slots: RainSlot[] = lastQuarters): RainOutlook {
  const end = nowMs + minutes * 60_000;
  const inWindow = slots.filter((q) => q.at + QUARTER_MS > nowMs && q.at < end);
  if (!inWindow.length) return { mm: 0, maxChance: 0, startsAt: null, unknown: true };
  let mm = 0;
  for (const q of inWindow) {
    // Count the part of the slot inside the window.
    const overlap = (Math.min(end, q.at + QUARTER_MS) - Math.max(nowMs, q.at)) / QUARTER_MS;
    mm += q.rainMm * Math.max(0, Math.min(1, overlap));
  }
  const wet = inWindow.find((q) => q.rainMm >= 0.1 || q.rainChance >= 50);
  return {
    mm: Math.round(mm * 10) / 10,
    maxChance: Math.max(...inWindow.map((q) => q.rainChance)),
    startsAt: wet ? Math.max(nowMs, wet.at) : null,
    unknown: false,
  };
}

/** The forecast hour containing `atMs`, or null outside the forecast. */
export function weatherAt(hours: WeatherHour[], atMs: number): WeatherHour | null {
  return hours.find((h) => atMs >= h.at && atMs < h.at + HOUR_MS) ?? null;
}

export type Tone = "good" | "ok" | "bad";
export interface Misery {
  score: number;
  tone: Tone;
  label: string;
}

/**
 * Misery 0-10 for standing outside:
 *   rain = min(6, 2.5 * mm/h + 2.5 * chance/100)   (dominates)
 *   wind = min(3, (gust - 30) / 10), 0 below 30 km/h gusts
 *   cold = min(2, (5 - feels) / 3), 0 at feels-like >= 5 C
 * score = min(10, rain + wind + cold). Tone: < 2 good, < 5 ok, else bad.
 */
export function misery(h: WeatherHour): Misery {
  const rain = Math.min(6, 2.5 * h.rainMm + (2.5 * h.rainChance) / 100);
  const wind = Math.min(3, Math.max(0, (h.gustKmh - 30) / 10));
  const cold = Math.min(2, Math.max(0, (5 - h.feelsC) / 3));
  const score = Math.round(Math.min(10, rain + wind + cold) * 10) / 10;
  const tone: Tone = score < 2 ? "good" : score < 5 ? "ok" : "bad";
  const wet = h.rainMm >= 0.2 || h.rainChance >= 50;
  const label =
    h.rainMm >= 2.5 ? "Heavy rain"
    : wet && wind >= 1 ? "Wet and windy"
    : wet ? "Light rain likely"
    : wind >= 1 ? "Windy"
    : cold >= 1 ? "Cold"
    : "Dry";
  return { score, tone, label };
}

export type WeatherIconName = "sun" | "moon" | "cloud" | "rain" | "snow" | "fog" | "storm";

/** SVG icon name for WMO weather codes (#258). */
export function weatherIconName(h: WeatherHour): WeatherIconName {
  const c = h.code;
  if (c >= 95) return "storm";
  if ((c >= 71 && c <= 77) || c === 85 || c === 86) return "snow";
  if (c >= 51) return "rain";
  if (c >= 45) return "fog";
  if (c >= 2) return "cloud";
  return h.isDay ? "sun" : "moon";
}

/** e.g. "7° (feels 3°) · 80% rain · 35 km/h gusts" */
export function describe(h: WeatherHour): string {
  const t = Math.round(h.tempC);
  const f = Math.round(h.feelsC);
  const parts = [`${t}°${f !== t ? ` (feels ${f}°)` : ""}`];
  if (h.rainChance >= 10) parts.push(`${Math.round(h.rainChance)}% rain`);
  if (h.gustKmh >= 30) parts.push(`${Math.round(h.gustKmh)} km/h gusts`);
  return parts.join(" · ");
}

export interface ScoredHour extends WeatherHour {
  misery: Misery;
}

/** The next `count` hours from `fromMs` (including the current one) with misery, and the least miserable (earliest on tie). */
export function stayLonger(
  hours: WeatherHour[],
  fromMs: number,
  count = 6,
): { hours: ScoredHour[]; bestHour: ScoredHour | null } {
  const next = hours
    .filter((h) => h.at + HOUR_MS > fromMs)
    .slice(0, count)
    .map((h) => ({ ...h, misery: misery(h) }));
  let bestHour: ScoredHour | null = null;
  for (const h of next) if (!bestHour || h.misery.score < bestHour.misery.score) bestHour = h;
  return { hours: next, bestHour };
}
