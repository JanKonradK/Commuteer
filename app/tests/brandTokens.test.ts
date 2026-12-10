import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import brand from "../src/brand.json";

const CSS_PATH = resolve(__dirname, "../src/styles.css");
const COLORS_XML_PATH = resolve(__dirname, "../android/app/src/main/res/values/colors.xml");

const COLORS = brand.colors;

const TOKEN_TO_CSS: Record<keyof typeof COLORS, string> = {
  obsidian: "--obsidian",
  charcoal: "--charcoal",
  tileTop: "--tile-top",
  routeA1: "--route-a1",
  routeA2: "--route-a2",
  routeRail: "--route-rail",
  orchid: "--orchid",
  ultraviolet: "--ultraviolet",
  good: "--good",
  warn: "--warn",
  bad: "--bad",
  fg: "--fg",
  mono: "--mono",
};

function parseRootVars(css: string): Map<string, string> {
  const vars = new Map<string, string>();
  const rootMatch = css.match(/:root\s*\{([\s\S]*?)\}/);
  if (!rootMatch) return vars;
  const body = rootMatch[1];
  for (const m of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    vars.set(m[1].toLowerCase(), m[2].trim().toLowerCase());
  }
  return vars;
}

describe("#305 brandTokens: single source of brand truth", () => {
  it("every token in brand.json matches :root in styles.css", () => {
    const css = readFileSync(CSS_PATH, "utf8");
    const vars = parseRootVars(css);
    for (const [key, cssVar] of Object.entries(TOKEN_TO_CSS) as Array<[keyof typeof COLORS, string]>) {
      const expected = COLORS[key].toLowerCase();
      expect(vars.get(cssVar), `${cssVar} should match brand.json.colors.${key}`).toBe(expected);
    }
  });

  it("Android values/colors.xml matches brand.json", () => {
    const xml = readFileSync(COLORS_XML_PATH, "utf8");
    expect(xml.toLowerCase()).toContain(`name="obsidian">${COLORS.obsidian.toLowerCase()}<`);
    expect(xml.toLowerCase()).toContain(`name="coloraccent">${COLORS.orchid.toLowerCase()}<`);
    expect(xml.toLowerCase()).toContain(`name="colorprimary">${COLORS.obsidian.toLowerCase()}<`);
  });
});
