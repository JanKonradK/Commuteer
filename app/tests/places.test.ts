// #072/#073: OSM etiquette — debounced, cached, rate-limited, identified requests.
import { Capacitor } from "@capacitor/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createOnlineSearch,
  damerauLevenshtein,
  fetchWalkRoute,
  foldText,
  getWalkSpeedMps,
  nominatimCache,
  nominatimLimiter,
  OSM_CLIENT_ID,
  RateLimiter,
  reverseCache,
  reverseGeocode,
  searchPlacesLocal,
  searchPlacesOnline,
  setWalkSpeedPreset,
  StoredLru,
  WALK_ROUTER_URL,
  walkCache,
  walkLimiter,
} from "../src/lib/places";
import { miniPack } from "./fixtures/miniPack";

const nominatimRow = { place_id: 1, display_name: "Athlone Castle, Athlone, Ireland", name: "Athlone Castle", lat: "53.4233", lon: "-7.9420", type: "castle" };

beforeEach(() => {
  localStorage.clear();
  nominatimCache.clear();
  walkCache.clear();
  nominatimLimiter.reset();
  walkLimiter.reset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("#072 Nominatim", () => {
  it("debounces: five keystrokes send one search", async () => {
    vi.useFakeTimers();
    const search = vi.fn().mockResolvedValue([]);
    const onResults = vi.fn();
    const s = createOnlineSearch(onResults, 600, search);
    for (const q of ["Ath", "Athl", "Athlo", "Athlon", "Athlone"]) {
      s.query(q);
      vi.advanceTimersByTime(150);
    }
    await vi.advanceTimersByTimeAsync(600);
    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith("Athlone");
    expect(onResults).toHaveBeenCalledWith("Athlone", []);
  });

  it("asks for bounded results, caches them, and identifies itself on native", async () => {
    vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify([nominatimRow])));
    vi.stubGlobal("fetch", fetchMock);
    const first = await searchPlacesOnline("Athlone Castle");
    expect(first).toHaveLength(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain("bounded=1");
    const ua = (init.headers as Record<string, string>)["User-Agent"];
    expect(ua).toBe(OSM_CLIENT_ID);
    expect(ua).toMatch(/^Commuteer\/\S+ \(\+https:\/\/github\.com\/jankonradk\/commuteer\)$/);
    expect(ua).not.toContain("@");
    // Same query (any case) is served from the cache, which survives a reload.
    await searchPlacesOnline("athlone castle");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem("nominatim-v1")).toContain("Athlone Castle");
  });

  it("sends no User-Agent from the browser", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("[]"));
    vi.stubGlobal("fetch", fetchMock);
    await searchPlacesOnline("Moate");
    expect((fetchMock.mock.calls[0][1].headers as Record<string, string>)["User-Agent"]).toBeUndefined();
  });

  it("RateLimiter spaces calls by minGapMs", async () => {
    vi.useFakeTimers();
    const lim = new RateLimiter(1000);
    const times: number[] = [];
    const t0 = Date.now();
    const all = Promise.all([0, 1, 2].map(() => lim.wait().then(() => times.push(Date.now() - t0))));
    await vi.advanceTimersByTimeAsync(2500);
    await all;
    expect(times).toEqual([0, 1000, 2000]);
  });

  it("StoredLru evicts the least recently used and expires by TTL", () => {
    vi.useFakeTimers();
    const lru = new StoredLru<number>("lru-test", 2, 1000);
    lru.set("a", 1);
    lru.set("b", 2);
    lru.get("a");
    lru.set("c", 3);
    expect(lru.get("b")).toBeUndefined();
    expect(lru.get("a")).toBe(1);
    vi.advanceTimersByTime(1500);
    expect(lru.get("a")).toBeUndefined();
  });
});

describe("#073 walk routes", () => {
  const from = { lat: 53.4233, lon: -7.942 };
  const to = { lat: 53.43, lon: -7.93 };
  const osrm = { routes: [{ distance: 800, duration: 600, geometry: { coordinates: [[-7.942, 53.4233], [-7.93, 53.43]] } }] };

  it("uses the FOSSGIS foot router, rescales the time and persists the route", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify(osrm)));
    vi.stubGlobal("fetch", fetchMock);
    const r = await fetchWalkRoute(from, to);
    expect(String(fetchMock.mock.calls[0][0]).startsWith(`${WALK_ROUTER_URL}/`)).toBe(true);
    expect(r.roadRouted).toBe(true);
    expect(r.durationMin).toBe(12); // 600 s at the router's 5 km/h = 833 m; at 1.25 m/s = 667 s -> 12 min
    expect(localStorage.getItem("walk-routes-v1")).toContain("800");
    await fetchWalkRoute(from, to);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a slower walker gets a longer time", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(JSON.stringify(osrm))));
    const r = await fetchWalkRoute(from, to, 3000, 1.0);
    expect(r.durationMin).toBe(14); // 833 m at 1.0 m/s = 833 s
  });
});

describe("#135 reverse-geocoded pins", () => {
  it("names a pin once per 4-dp coordinate, through the rate limiter", async () => {
    reverseCache.clear();
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ place_id: 9, display_name: "Church Street, Athlone, Westmeath, Ireland" }) });
    vi.stubGlobal("fetch", fetchMock);
    const wait = vi.spyOn(nominatimLimiter, "wait");
    const a = await reverseGeocode(53.42321, -7.94061);
    expect(a).toMatchObject({ name: "Church Street", subtitle: "Athlone, Westmeath, Ireland", kind: "pin" });
    expect(String(fetchMock.mock.calls[0][0])).toContain("/reverse?");
    // Same 4-dp cell: cached, no second request.
    const b = await reverseGeocode(53.42324, -7.94058);
    expect(b?.name).toBe("Church Street");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(wait).toHaveBeenCalledTimes(1);
  });
  it("null when offline", async () => {
    reverseCache.clear();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    expect(await reverseGeocode(53.5, -7.9)).toBeNull();
  });
});

describe("#209/#206 walk steps and user walk speed", () => {
  const from = { lat: 53.4233, lon: -7.942 };
  const to = { lat: 53.43, lon: -7.93 };
  const osrmWithSteps = {
    routes: [{
      distance: 800,
      duration: 600,
      geometry: { coordinates: [[-7.942, 53.4233], [-7.93, 53.43]] },
      legs: [{
        steps: [
          { distance: 200, duration: 150, name: "Church St", maneuver: { type: "depart" } },
          { distance: 600, duration: 450, name: "Dublin Rd", maneuver: { type: "turn", modifier: "left" } },
          { distance: 0, duration: 0, name: "", maneuver: { type: "arrive" } },
        ],
      }],
    }],
  };

  it("requests steps=true and attaches parsed WalkStep maneuvers", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify(osrmWithSteps)));
    vi.stubGlobal("fetch", fetchMock);
    const r = await fetchWalkRoute(from, to);
    expect(String(fetchMock.mock.calls[0][0])).toContain("steps=true");
    expect(r.steps).toHaveLength(3);
    expect(r.steps![1].instruction).toBe("Left onto Dublin Rd");
    expect(r.steps![1].maneuver).toBe("left");
  });

  it("scales walk duration by the user's saved walking speed preset", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(JSON.stringify(osrmWithSteps))));
    setWalkSpeedPreset("slow");
    expect(getWalkSpeedMps()).toBeCloseTo(1.0, 5);
    const slow = await fetchWalkRoute(from, to);
    setWalkSpeedPreset("fast");
    expect(getWalkSpeedMps()).toBeCloseTo(1.5, 5);
    const fast = await fetchWalkRoute(from, to);
    expect(slow.durationMin).toBeGreaterThan(fast.durationMin);
  });
});

describe("#215 better local place search", () => {
  it("finds Athlone Stn with a typo ('athlne stn')", () => {
    const res = searchPlacesLocal("athlne stn", miniPack);
    expect(res.some((p) => p.name.toLowerCase().includes("athlone stn"))).toBe(true);
    expect(damerauLevenshtein("athlne", "athlone")).toBe(1);
  });

  it("folds accents (NFD) and expands Irish-name aliases", () => {
    expect(foldText("Slí an Chóiste")).toBe("sli an choiste");
    expect(searchPlacesLocal("Baile Átha Luain", miniPack).some((p) => p.name.includes("Athlone"))).toBe(true);
    expect(searchPlacesLocal("baile atha luain", miniPack).some((p) => p.name.includes("Athlone"))).toBe(true);
    expect(searchPlacesLocal("An Muileann gCearr", miniPack).some((p) => p.name.includes("Mullingar"))).toBe(true);
    expect(searchPlacesLocal("Tulach Mhór", miniPack).some((p) => p.name.includes("Tullamore"))).toBe(true);
    expect(searchPlacesLocal("Béal Átha na Sluaighe", miniPack).some((p) => p.name.includes("Ballinasloe"))).toBe(true);
    expect(searchPlacesLocal("An Longfort", miniPack).some((p) => p.name.includes("Longford"))).toBe(true);
  });

  it("matches word prefixes cleanly", () => {
    const res = searchPlacesLocal("gold isl", miniPack);
    expect(res[0]?.name).toContain("Golden Island");
  });
});
