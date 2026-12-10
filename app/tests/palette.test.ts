// #247 route-vs-status colour rule, checked against brand.json (the single source, #305).
// Route hue = identity; status = good/warn/bad. A chromatic route colour (OKLCH C ≥ 0.05) must
// sit ≥ 40° in hue from every status colour; achromatic ones (steel rail) are exempt. The accent
// must differ from each route colour by ≥ 30° hue or ≥ 0.10 L. All text colours ≥ 4.5:1 on
// obsidian and charcoal. The rule rejects the old emerald A2 `#3EE6A0`.
import { describe, expect, it } from "vitest";
import brandJson from "../src/brand.json";

type Colors = Record<string, string>;
const brand: Colors = brandJson.colors;

// ---- colour maths -----------------------------------------------------------------

function hexToSrgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) throw new Error(`Bad hex ${hex}`);
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => c / 255) as [number, number, number];
}

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

export function oklch(hex: string): { L: number; C: number; h: number } {
  const [r, g, b] = hexToSrgb(hex).map(toLinear);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const C = Math.hypot(A, B);
  const h = ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360;
  return { L, C, h };
}

export function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToSrgb(hex).map(toLinear);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

export function hueDistance(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

// ---- the #247 rule -----------------------------------------------------------------

const ROUTE = ["routeA1", "routeA2", "routeRail"] as const;
const STATUS = ["good", "warn", "bad"] as const;
const ACCENT = "orchid";
const SURFACES = ["obsidian", "charcoal"] as const;
/** Every token that is used as text or a glyph on the dark surfaces. */
const TEXT = ["routeA1", "routeA2", "routeRail", "orchid", "good", "warn", "bad", "fg", "mono"] as const;
/** Tokens that are surfaces or decorative only (never text), so exempt from the contrast rule. */
const NON_TEXT = ["obsidian", "charcoal", "tileTop", "ultraviolet"] as const;

export const CHROMA_MIN = 0.05;
export const HUE_MIN_DEG = 40;
export const ACCENT_HUE_MIN_DEG = 30;
export const ACCENT_L_MIN = 0.1;
export const TEXT_CONTRAST_MIN = 4.5;

export function paletteViolations(colors: Colors): string[] {
  const out: string[] = [];
  for (const r of ROUTE) {
    const rc = oklch(colors[r]);
    if (rc.C >= CHROMA_MIN) {
      for (const s of STATUS) {
        const d = hueDistance(rc.h, oklch(colors[s]).h);
        if (d < HUE_MIN_DEG) out.push(`${r} ${colors[r]} is ${d.toFixed(1)}° from ${s} ${colors[s]} (< ${HUE_MIN_DEG}°)`);
      }
    }
    const ac = oklch(colors[ACCENT]);
    const dh = hueDistance(rc.h, ac.h);
    const dL = Math.abs(rc.L - ac.L);
    if (rc.C >= CHROMA_MIN && dh < ACCENT_HUE_MIN_DEG && dL < ACCENT_L_MIN) {
      out.push(`${r} too close to accent ${ACCENT}: ${dh.toFixed(1)}°, ΔL ${dL.toFixed(3)}`);
    }
  }
  for (const t of TEXT) {
    for (const s of SURFACES) {
      const c = contrast(colors[t], colors[s]);
      if (c < TEXT_CONTRAST_MIN) out.push(`${t} ${colors[t]} is ${c.toFixed(2)}:1 on ${s} (< ${TEXT_CONTRAST_MIN}:1)`);
    }
  }
  return out;
}

// ---- tests -------------------------------------------------------------------------

describe("palette maths", () => {
  it("converts known colours to OKLCH", () => {
    const white = oklch("#FFFFFF");
    expect(white.L).toBeCloseTo(1, 3);
    expect(white.C).toBeLessThan(1e-3);
    const red = oklch("#FF0000");
    expect(red.L).toBeCloseTo(0.628, 2);
    expect(red.C).toBeCloseTo(0.2577, 2);
    expect(red.h).toBeCloseTo(29.23, 0);
  });

  it("computes WCAG contrast", () => {
    expect(contrast("#000000", "#FFFFFF")).toBeCloseTo(21, 5);
    expect(contrast("#777777", "#FFFFFF")).toBeCloseTo(4.48, 2);
  });

  it("measures hue distance around the circle", () => {
    expect(hueDistance(350, 10)).toBe(20);
    expect(hueDistance(10, 190)).toBe(180);
  });
});

describe("#247 route-vs-status rule on brand.json", () => {
  it("classifies every brand token as text or non-text", () => {
    const classified = new Set<string>([...TEXT, ...NON_TEXT]);
    expect(Object.keys(brand).filter((k) => !classified.has(k))).toEqual([]);
  });

  it("matches the documented hues and contrasts (#246)", () => {
    const doc: [string, number][] = [
      ["routeA1", 214.5],
      ["routeA2", 273.8],
      ["orchid", 308.6],
      ["good", 163.7],
      ["warn", 73.0],
      ["bad", 29.5],
    ];
    for (const [k, h] of doc) expect(oklch(brand[k]).h, k).toBeCloseTo(h, 0);
    expect(oklch(brand.routeRail).C).toBeLessThan(CHROMA_MIN);
    expect(contrast(brand.routeA1, brand.obsidian)).toBeCloseTo(11.32, 1);
    expect(contrast(brand.routeA2, brand.obsidian)).toBeCloseTo(8.21, 1);
    expect(contrast(brand.routeRail, brand.obsidian)).toBeCloseTo(11.13, 1);
    expect(contrast(brand.orchid, brand.obsidian)).toBeCloseTo(7.3, 1);
  });

  it("every chromatic route colour is ≥ 40° in hue from good, warn and bad", () => {
    for (const r of ROUTE) {
      const rc = oklch(brand[r]);
      if (rc.C < CHROMA_MIN) continue;
      for (const s of STATUS) expect(hueDistance(rc.h, oklch(brand[s]).h), `${r} vs ${s}`).toBeGreaterThanOrEqual(HUE_MIN_DEG);
    }
  });

  it("exempts the achromatic steel rail colour", () => {
    expect(oklch(brand.routeRail).C).toBeLessThan(CHROMA_MIN);
  });

  it("all text colours are ≥ 4.5:1 on obsidian and charcoal", () => {
    for (const t of TEXT) for (const s of SURFACES) expect(contrast(brand[t], brand[s]), `${t} on ${s}`).toBeGreaterThanOrEqual(TEXT_CONTRAST_MIN);
  });

  it("brand.json has no violations", () => {
    expect(paletteViolations(brand)).toEqual([]);
  });

  it("fails on the old emerald A2 #3EE6A0", () => {
    const violations = paletteViolations({ ...brand, routeA2: "#3EE6A0" });
    expect(violations.length).toBeGreaterThan(0);
    expect(violations.some((v) => v.startsWith("routeA2") && v.includes("from good"))).toBe(true);
    expect(hueDistance(oklch("#3EE6A0").h, oklch(brand.good).h)).toBeLessThan(HUE_MIN_DEG);
  });

  it("fails on coral (too close to bad) and rail amber (too close to warn)", () => {
    expect(paletteViolations({ ...brand, routeA2: "#FF7F6E" }).some((v) => v.includes("from bad"))).toBe(true);
    expect(paletteViolations({ ...brand, routeA1: "#F5B83D" }).some((v) => v.includes("from warn"))).toBe(true);
  });

  it("fails on a text colour below 4.5:1", () => {
    expect(paletteViolations({ ...brand, fg: "#55555F" }).some((v) => v.startsWith("fg"))).toBe(true);
  });
});
