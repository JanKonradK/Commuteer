// The two themes: every text colour reads on every surface it is used on, and colour is rationed.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BUS_COLORS, contrastRatio, hueDistance, oklch, PICKED, ROUTE_COLORS } from "../src/brand";
import { SURFACE } from "../src/lib/theme";

const css = readFileSync(join(__dirname, "..", "src", "styles.css"), "utf8");
const block = (re: RegExp) => new Map([...re.exec(css)![1].matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
const light = block(/:root\s*\{([\s\S]*?)\n\}/);
const dark = new Map([...light, ...block(/:root\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/)]);

/** A translucent black or white fill laid over a surface. */
function over(fill: string, base: string): string {
  const [r, g, b, a] = /rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)/.exec(fill)!.slice(1).map(Number);
  const at = (i: number) => parseInt(base.slice(1 + i * 2, 3 + i * 2), 16);
  return "#" + [r, g, b].map((c, i) => Math.round(c * a + at(i) * (1 - a)).toString(16).padStart(2, "0")).join("");
}

describe.each([["light", light], ["dark", dark]] as const)("%s theme", (name, t) => {
  const surface = t.get("--surface")!;
  const on = [surface, t.get("--ground")!, over(t.get("--fill-2")!, surface), over(t.get("--fill-3")!, surface)];

  it("keeps text at 4.5:1 on the page, on panels and on cards", () => {
    for (const v of ["--fg", "--fg-soft", "--muted", "--dim", "--tint", "--good", "--warn", "--bad"]) {
      for (const bg of on) expect(contrastRatio(t.get(v)!, bg), `${v} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrastRatio(t.get("--on-chosen")!, t.get("--chosen")!)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(t.get("--on-accent")!, t.get("--accent")!)).toBeGreaterThanOrEqual(4.5);
  });

  it("has surfaces without a cast", () => {
    for (const v of ["--ground", "--surface", "--raised"]) expect(oklch(t.get(v)!).C, v).toBeLessThan(0.035);
  });

  it("matches the colour the map draws under its lines", () => {
    expect(SURFACE[name]).toBe(surface);
  });
});

describe("route colours", () => {
  it("are the same in CSS and on the map", () => {
    expect([light.get("--route-a1"), light.get("--route-a2"), light.get("--route-rail"), light.get("--accent")])
      .toEqual([ROUTE_COLORS.A1, ROUTE_COLORS.A2, ROUTE_COLORS.rail, PICKED]);
  });

  it("carry white text, and never look like a warning", () => {
    for (const c of [...Object.values(ROUTE_COLORS), ...Object.values(BUS_COLORS)]) {
      expect(contrastRatio(c, "#FFFFFF"), c).toBeGreaterThanOrEqual(4.5);
      if (oklch(c).C < 0.05) continue;
      for (const s of ["--warn", "--bad"]) expect(hueDistance(oklch(c).h, oklch(light.get(s)!).h), `${c} ${s}`).toBeGreaterThanOrEqual(40);
    }
  });

  it("are equally strong, and rail has no hue", () => {
    expect(oklch(ROUTE_COLORS.rail).C).toBeLessThan(0.05);
    for (const c of Object.values(BUS_COLORS)) expect(Math.abs(oklch(c).L - 0.5), c).toBeLessThan(0.03);
  });
});
