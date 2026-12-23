import { afterEach, describe, expect, it, vi } from "vitest";
import { MAP_COLORS, mapStyle, NOTHING } from "../src/map/basemap";
import { contrastRatio } from "../src/brand";

const layers = (theme: "light" | "dark") => mapStyle(theme).layers;

describe("the map's own style", () => {
  it("has the same layers by day and by night", () => {
    expect(layers("dark").map((l) => l.id)).toEqual(layers("light").map((l) => l.id));
  });

  it("downloads nothing but tiles: no sprite, no glyphs", () => {
    const s = mapStyle("light");
    expect(s.sprite).toBeUndefined();
    expect(s.glyphs).toBeUndefined();
    for (const l of s.layers) {
      const font = (l as { layout?: Record<string, unknown> }).layout?.["text-font"];
      if (font) expect(font).toEqual(["Sans Flex"]);
    }
  });

  it("keeps town names readable on the land", () => {
    for (const theme of ["light", "dark"] as const) {
      const c = MAP_COLORS[theme];
      expect(contrastRatio(c.name, c.land)).toBeGreaterThanOrEqual(7);
      expect(contrastRatio(c.small, c.land)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("gives the route its space before any name is placed", () => {
    const ids = layers("light").map((l) => l.id);
    expect(ids.slice(-2)).toEqual(["hold-lines", "hold-labels"]); // the last are placed first
  });

  it("holds the route's line and the width of each label, in map order (lon, lat)", () => {
    const keep = { lines: [[[53.4, -7.9], [53.5, -7.8]] as [number, number][]], labels: [{ at: [53.4, -7.9] as [number, number], half: 40, dy: 24 }] };
    const data = (mapStyle("light", keep).sources.keep as { data: GeoJSON.FeatureCollection }).data;
    expect(data.features[0].geometry).toEqual({ type: "LineString", coordinates: [[-7.9, 53.4], [-7.8, 53.5]] });
    const boxes = data.features.slice(1).map((f) => (f.properties as { o: [number, number] }).o);
    expect(boxes).toHaveLength(4); // 80 px in 20 px squares
    expect(boxes[0]).toEqual([-1.5, 1.2]);
    expect(boxes[3]).toEqual([1.5, 1.2]);
    expect((mapStyle("light", NOTHING).sources.keep as { data: GeoJSON.FeatureCollection }).data.features).toEqual([]);
  });
});

describe("roads for a ride nobody has drawn", () => {
  afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });
  const stops: [number, number][] = [[53.42, -7.94], [53.42, -7.91]];

  it("asks the car router once, then remembers", async () => {
    const { fetchRoadLine } = await import("../src/lib/places");
    const fetcher = vi.fn(async (_url: string) => new Response(JSON.stringify({ routes: [{ geometry: { coordinates: [[-7.94, 53.42], [-7.92, 53.43], [-7.91, 53.42]] } }] })));
    vi.stubGlobal("fetch", fetcher);
    expect(await fetchRoadLine(stops)).toEqual([[53.42, -7.94], [53.43, -7.92], [53.42, -7.91]]);
    await fetchRoadLine(stops);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][0]).toContain("routed-car");
  });

  it("answers nothing, rather than a guess, when the router cannot", async () => {
    const { fetchRoadLine } = await import("../src/lib/places");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await fetchRoadLine([[53.1, -7.1], [53.2, -7.2]])).toBeNull();
    expect(await fetchRoadLine([[53.1, -7.1]])).toBeNull();
  });
});
