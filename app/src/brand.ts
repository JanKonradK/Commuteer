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

/** Every bus route has a colour, the same everywhere: its number, its label on the map, its line.
 *  They are equally strong, so none shouts, and white text reads on all of them. Trains are slate.
 *  (brand.json's route colours are the brighter ones in the logo.) */
export const ROUTE_NEUTRAL = "#4A5872";
export const ROUTE_COLORS: Readonly<Record<"A1" | "A2" | "rail", string>> = {
  A1: "#0A7896",
  A2: "#8A3FC7",
  rail: ROUTE_NEUTRAL,
};
/** What the other routes take their colour from. No red or amber: those mean trouble. */
export const BUS_COLORS = {
  green: "#1B763A", sea: "#107368", steel: "#1867A3", indigo: "#4F4AB9", orchid: "#9E3699", pink: "#9F2E7D", olive: "#5E6B10",
} as const;
/** Buses you see side by side at Athlone station differ. The rest go by their name. */
const OWN: Record<string, keyof typeof BUS_COLORS> = {
  "466": "green", "70": "steel", "72": "pink", "73": "olive", "190": "indigo", "819": "olive", "22": "sea", "23": "orchid", "721": "indigo", "763": "pink",
};
export const SHUTTLE_COLOR = BUS_COLORS.steel;

/** The journey you picked. Same as `--accent` in styles.css. */
export const PICKED = "#2563EB";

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

// ---- Colour maths and the route colour resolver (#109) -------------------------------------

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

/** The colour a route is drawn in. */
export function resolveRouteColor(route: string): string {
  const r = route.trim().toUpperCase();
  if (r === "A1" || r === "A2") return ROUTE_COLORS[r];
  if (r === "SHUTTLE") return SHUTTLE_COLOR;
  if (!/^[A-Z]{0,4}\d+[A-Z]?$/.test(r)) return ROUTE_NEUTRAL; // a train line
  if (OWN[r]) return BUS_COLORS[OWN[r]];
  const all = Object.values(BUS_COLORS);
  return all[[...r].reduce((n, c) => n * 31 + c.charCodeAt(0), 7) % all.length];
}
