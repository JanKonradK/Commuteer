// Brand asset validity (#326, #310, #311, #313, #328).
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { render } from "@testing-library/react";
import { BrandLogo } from "../src/BrandLogo";
import brandJson from "../src/brand.json";
import { media } from "./setup";

const APP = join(__dirname, "..");
const RES = join(APP, "android/app/src/main/res");
const read = (p: string) => readFileSync(join(APP, p), "utf8");
const SCRIPT = join(APP, "scripts/build-icons.mjs");

describe("notification icon (ic_stat_commuteer)", () => {
  const xml = readFileSync(join(RES, "drawable/ic_stat_commuteer.xml"), "utf8");

  it("is a pure white alpha silhouette", () => {
    const colors = [...xml.matchAll(/android:(fillColor|strokeColor)="([^"]+)"/g)].map((m) => m[2]);
    expect(colors.length).toBeGreaterThan(0);
    for (const c of colors) expect(c).toBe("#FFFFFFFF");
  });

  it("has no gradients and is 24 dp", () => {
    expect(xml).not.toMatch(/gradient|aapt:attr/i);
    expect(xml).toMatch(/android:width="24dp"/);
    expect(xml).toMatch(/android:viewportWidth="24"/);
  });
});

describe("SVG masters", () => {
  it("lockup is outlined: no <text> nodes", () => {
    const svg = read("src/assets/logo-lockup.svg");
    expect(svg).not.toMatch(/<text[\s>]/);
    expect(svg).toMatch(/id="wordmark" d="M/);
  });

  it("static masters never contain a pulse ring", () => {
    for (const f of ["logo.svg", "logo-mark.svg", "logo-mono.svg", "logo-16.svg", "logo-16-mono.svg"]) {
      const svg = read(`src/assets/${f}`);
      expect(svg.match(/<circle/g)?.length, f).toBe(1);
      expect(svg, f).not.toMatch(/<animate/);
    }
  });

  it("mono variants use #FFFFFF only", () => {
    for (const f of ["logo-mono.svg", "logo-16-mono.svg"]) {
      const paints = [...read(`src/assets/${f}`).matchAll(/(?:fill|stroke)="(#[0-9A-Fa-f]+)"/g)].map((m) => m[1]);
      expect(paints.length).toBeGreaterThan(0);
      for (const p of paints) expect(p.toUpperCase()).toBe("#FFFFFF");
    }
  });
});

describe("<BrandLogo />", () => {
  it.each(["mark", "tile", "lockup", "mono", "small"] as const)("renders the %s variant", (variant) => {
    const { container } = render(createElement(BrandLogo, { variant, size: 64 }));
    const svg = container.querySelector("svg")!;
    expect(svg).toBeInTheDocument();
    expect(svg.getAttribute("role")).toBe("img");
    expect(svg.getAttribute("aria-label")).toBe("Commuteer");
    expect(svg.querySelector("text")).toBeNull();
  });

  it("auto-selects the small optical master below 33 px", () => {
    const { container } = render(createElement(BrandLogo, { size: 24 }));
    expect(container.querySelector("svg")!.getAttribute("viewBox")).toBe("0 0 24 24");
  });

  it("lockup draws the outlined wordmark", () => {
    const { container } = render(createElement(BrandLogo, { variant: "lockup", size: 40 }));
    const svg = container.querySelector("svg")!;
    expect(Number(svg.getAttribute("width"))).toBeGreaterThan(40 * 2);
    expect(svg.querySelectorAll("path").length).toBeGreaterThanOrEqual(4);
  });

  it("pulse ring appears only when motion is allowed", () => {
    media.set({ reducedMotion: false });
    const on = render(createElement(BrandLogo, { pulse: true, size: 96 }));
    expect(on.container.querySelector("[data-pulse]")).not.toBeNull();
    on.unmount();

    media.set({ reducedMotion: true });
    const off = render(createElement(BrandLogo, { pulse: true, size: 96 }));
    expect(off.container.querySelector("[data-pulse]")).toBeNull();
    expect(off.container.querySelector("animate")).toBeNull();
  });

  it("unique gradient ids per instance", () => {
    const { container } = render(
      createElement("div", null, createElement(BrandLogo, { size: 64 }), createElement(BrandLogo, { size: 64 })),
    );
    const ids = [...container.querySelectorAll("linearGradient")].map((g) => g.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("Android colours", () => {
  const xml = readFileSync(join(RES, "values/colors.xml"), "utf8");
  const colors = Object.fromEntries([...xml.matchAll(/<color name="([^"]+)">([^<]+)<\/color>/g)].map((m) => [m[1], m[2]]));
  const snake = (k: string) => k.replace(/([a-z])([A-Z0-9])/g, "$1_$2").toLowerCase();

  it("colors.xml matches brand.json", () => {
    for (const [k, v] of Object.entries(brandJson.colors)) expect(colors[snake(k)], k).toBe(v.toUpperCase());
  });

  it("overrides the Capacitor defaults (no teal)", () => {
    expect(colors.colorPrimary).toBe(brandJson.colors.obsidian);
    expect(colors.colorPrimaryDark).toBe(brandJson.colors.obsidian);
    expect(colors.colorAccent).toBe(brandJson.colors.orchid);
  });

  it("launcher background colour is obsidian", () => {
    expect(readFileSync(join(RES, "values/ic_launcher_background.xml"), "utf8")).toContain(
      `<color name="ic_launcher_background">${brandJson.colors.obsidian}</color>`,
    );
  });
});

describe("safe zone (#313)", () => {
  it("committed adaptive foreground, splash and maskable pass", () => {
    const out = execFileSync(process.execPath, [SCRIPT, "--check"], { encoding: "utf8" });
    expect(out).not.toMatch(/FAIL/);
    expect(out.match(/^ok/gm)?.length).toBe(3);
  }, 30_000);

  it("exits non-zero on a violation fixture", () => {
    const dir = mkdtempSync(join(tmpdir(), "brand-"));
    const fixture = join(dir, "violation.svg");
    writeFileSync(
      fixture,
      '<svg xmlns="http://www.w3.org/2000/svg" width="108" height="108" viewBox="0 0 108 108">' +
        '<circle cx="54" cy="54" r="40" fill="#FFFFFF"/></svg>',
    );
    const run = spawnSync(process.execPath, [SCRIPT, "--check-fixture", fixture], { encoding: "utf8" });
    expect(run.status).toBe(1);
    expect(run.stdout).toMatch(/FAIL/);
  }, 30_000);
});
