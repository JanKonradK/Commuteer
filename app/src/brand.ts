// Typed view of brand.json, the single source of brand colour truth (#305).
// build-icons.mjs reads the same file for every icon, VectorDrawable and colors.xml.
import brandJson from "./brand.json";

export type BrandToken =
  | "obsidian"
  | "charcoal"
  | "tileTop"
  | "routeA1"
  | "routeA2"
  | "routeRail"
  | "orchid"
  | "ultraviolet"
  | "good"
  | "warn"
  | "bad"
  | "fg"
  | "mono";

export const brand: Readonly<Record<BrandToken, string>> = brandJson.colors;

/** Brand-owned route colours (A1, A2 and rail); other routes use official/neutral colours. */
export const ROUTE_COLORS: Readonly<Record<"A1" | "A2" | "rail", string>> = {
  A1: brand.routeA1,
  A2: brand.routeA2,
  rail: brand.routeRail,
};

/** Status colour for a delay in minutes (negative = early): on time, slightly late, late. */
export function delayColor(delayMin: number): string {
  if (delayMin <= 2) return brand.good;
  if (delayMin <= 5) return brand.warn;
  return brand.bad;
}

export type TrafficLevel = "free" | "slow" | "jam";

/** Status colour for a traffic level. */
export function trafficColor(level: TrafficLevel): string {
  return level === "free" ? brand.good : level === "slow" ? brand.warn : brand.bad;
}

// ---- Route colour resolver (#109) ---------------------------------------------------------
// Brand owns A1, A2 and rail. Any other route may use its official GTFS `route_color` only if
// it reads on obsidian (contrast >= 3:1) and its OKLCH hue sits >= 40 deg from every status
// hue (so a route never looks like "late" or "on time"); achromatic colours (C < 0.05) are
// exempt from the hue rule. Everything else is neutral.

/** Neutral route colour for regional routes whose official colour fails the rule. */
export const ROUTE_NEUTRAL = "#9A9AA4";
export const ROUTE_CONTRAST_MIN = 3;
export const ROUTE_HUE_MIN_DEG = 40;
export const ROUTE_CHROMA_MIN = 0.05;

function hexToSrgb(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

/** OKLCH of an sRGB hex colour (hue in degrees). */
export function oklch(hex: string): { L: number; C: number; h: number } {
  const rgb = hexToSrgb(hex);
  if (!rgb) return { L: 0, C: 0, h: 0 };
  const [r, g, b] = rgb.map(toLinear);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return { L, C: Math.hypot(A, B), h: ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360 };
}

export function contrastRatio(a: string, b: string): number {
  const lum = (hex: string) => {
    const rgb = hexToSrgb(hex);
    if (!rgb) return 0;
    const [r, g, bl] = rgb.map(toLinear);
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

export function hueDistance(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/** True when an official colour may be rendered for a non-brand route. */
export function officialColorAllowed(hex: string): boolean {
  if (!hexToSrgb(hex)) return false;
  if (contrastRatio(hex, brand.obsidian) < ROUTE_CONTRAST_MIN) return false;
  const c = oklch(hex);
  if (c.C < ROUTE_CHROMA_MIN) return true;
  return [brand.good, brand.warn, brand.bad].every((s) => hueDistance(c.h, oklch(s).h) >= ROUTE_HUE_MIN_DEG);
}

/** The colour a route is drawn in. `official` is the pack's `route_color` (with or without #). */
export function resolveRouteColor(route: string, official?: string | null): string {
  const r = route.trim().toUpperCase();
  if (r === "A1") return ROUTE_COLORS.A1;
  if (r === "A2") return ROUTE_COLORS.A2;
  if (r === "RAIL" || r === "TRAIN") return ROUTE_COLORS.rail;
  if (official) {
    const hex = `#${official.replace(/^#/, "").toUpperCase()}`;
    if (officialColorAllowed(hex)) return hex;
  }
  return ROUTE_NEUTRAL;
}
