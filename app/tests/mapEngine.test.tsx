// M3 map engine: shapes (#106–#108), colours (#109), vehicle layer (#110–#115, #139, #140,
// #149), legend (#116), stops (#121), boards (#122, #123), traffic (#130, #131), headways
// (#133), route explorer (#132), live data poller (#147) and motion tokens (#231).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import L from "leaflet";
import { resolveRouteColor, ROUTE_COLORS, ROUTE_NEUTRAL } from "../src/brand";
import { type BusDeparture, type BusPack, groupStops, stopBoardDepartures } from "../src/lib/buses";
import { parseStationBoard, parseXml } from "../src/lib/irishRail";
import type { LiveBusOnMap } from "../src/lib/liveRadar";
import { encodePolyline, type LatLon, polylineLengthM } from "../src/lib/polyline";
import {
  computeZoneBands,
  estimateRealWorldBus,
  haversineM,
  projectGpsToRoute,
  routeSliceAround,
  type ScheduledTripStop,
} from "../src/lib/realWorld";
import { liveHeadways, scheduledHeadwayMin } from "../src/lib/routeLive";
import type { SegmentsTable } from "../src/lib/segments";
import { decodedShape, type ShapesFile, tripShape } from "../src/lib/shapes";
import { analyzeTraffic, corridorPolylineFromShapes, corridorSpeedSeries, dbscan, isDwelling, type TrafficProbe } from "../src/lib/traffic";
import { LEGEND_ITEMS, MapLegend } from "../src/map/MapLegend";
import { RouteExplorer } from "../src/map/RouteExplorer";
import { StationBoard } from "../src/map/StationBoard";
import { StopBoard } from "../src/map/StopBoard";
import { ALL_STOPS_MIN_ZOOM, stopDots, stopsForZoom } from "../src/map/stopsLayer";
import {
  GLIDE_SNAP_M,
  groupLabels,
  haloTrips,
  deadReckon,
  lateBadge,
  shortestArc,
  headingReach, tangentHeading,
  type VehicleItem,
  VehicleLayer,
  vehicleAriaLabel,
  vehicleVisible,
  vehicleZ,
} from "../src/map/vehicleLayer";
import { resetFrameLoop } from "../src/motion/frameLoop";
import { sampleSpringLinear } from "../src/motion/spring";
import { backoffDelay, LiveDataPoller } from "../src/state/liveData";
import { miniPack, STOP } from "./fixtures/miniPack";

const at = (h: number, m: number, day = 28) => new Date(2026, 9, day, h, m);

// ---- Curved road fixture (#106–#108) -----------------------------------------------------------
// Stops A and B ~1 km apart east-west; the road bows ~150 m north between them.
const A: LatLon = [53.42, -7.95];
const B: LatLon = [53.42, -7.935];
const road: LatLon[] = [A, [53.4207, -7.9475], [53.42135, -7.9425], [53.4207, -7.9375], B];
const roadLen = polylineLengthM(road);
const shapes: ShapesFile = { format: "commuteer-bus-shapes/1", tolerance_m: 6, shapes: [["S1", encodePolyline(road), 0]] };
const curvedPack: BusPack = {
  format: "commuteer-bus-pack/2",
  start: "2026-10-26",
  days: 14,
  stops: [["SA", "Stop A", A[0], A[1]], ["SB", "Stop B", B[0], B[1]]],
  routes: [["r", "X1", "Op", "", ""]],
  services: ["11111111111111"],
  trips: [["T1", 0, 0, "Stop B", [[0, 1, 600, 600, 0], [1, 2, 610, 610, Math.round(roadLen)]], 0]],
};
const curvedStops: ScheduledTripStop[] = [
  { stopIndex: 0, stopId: "SA", name: "Stop A", seq: 1, lat: A[0], lon: A[1], arriveMin: 600, departMin: 600 },
  { stopIndex: 1, stopId: "SB", name: "Stop B", seq: 2, lat: B[0], lon: B[1], arriveMin: 610, departMin: 610 },
];

describe("#106 shapes file", () => {
  it("decodes a shape once and maps call distM to shape metres", () => {
    const sh = decodedShape(shapes, 0)!;
    expect(sh.line).toHaveLength(road.length);
    sh.line.forEach((p, i) => {
      expect(p[0]).toBeCloseTo(road[i][0], 5);
      expect(p[1]).toBeCloseTo(road[i][1], 5);
    });
    expect(decodedShape(shapes, 0)).toBe(sh);
    const ts = tripShape(curvedPack, "T1", shapes)!;
    expect(ts.callDistM).toEqual([0, Math.round(roadLen)]);
    expect(tripShape(miniPack, "A1_420", shapes)).toBeNull(); // /1 pack: no shapeIdx
  });
});

describe("#107/#108 road geometry", () => {
  const ts = tripShape(curvedPack, "T1", shapes)!;
  const apex = road[2];

  it("projects onto the road where the chord is ~150 m off", () => {
    const chord = projectGpsToRoute(curvedStops, apex[0], apex[1])!;
    expect(chord.distanceFromRouteM).toBeGreaterThan(120);
    const onRoad = projectGpsToRoute(curvedStops, apex[0], apex[1], null, ts)!;
    expect(onRoad.basis).toBe("shape");
    expect(onRoad.distanceFromRouteM).toBeLessThan(25);
    expect(onRoad.interpolatedSchedMin).toBeGreaterThan(604);
    expect(onRoad.interpolatedSchedMin).toBeLessThan(606);
  });

  it("slices the zone along the road (> 2 vertices per segment)", () => {
    const chordZone = routeSliceAround(curvedStops, roadLen / 2, 400);
    const roadZone = routeSliceAround(curvedStops, roadLen / 2, 400, ts);
    expect(chordZone).toHaveLength(2);
    expect(roadZone.length).toBeGreaterThan(2);
    expect(roadZone.some(([lat]) => lat > 53.421)).toBe(true);
  });

  it("#115 zone bands: p90 contains p50 and is wider", () => {
    const z = computeZoneBands({ stops: curvedStops, centerDistM: roadLen / 2, radiusM: 300, dist: null, hasGps: true, speedMps: 8, shape: ts });
    const len = (l: [number, number][]) => polylineLengthM(l);
    expect(len(z.p90)).toBeGreaterThan(len(z.p50));
    // Every p50 vertex lies on the p90 slice.
    for (const p of z.p50) expect(Math.min(...z.p90.map((q) => haversineM(p[0], p[1], q[0], q[1])), 99)).toBeLessThan(200);
    const est = estimateRealWorldBus({
      tripId: "T1", route: "X1", stops: curvedStops, leadMin: 5, nowMs: at(10, 5).getTime(), nowS: 605 * 60,
      serviceDate: "20261028", shape: ts, focused: true, segments: null,
      vehicle: { lat: apex[0], lon: apex[1], t: at(10, 5).getTime() - 5_000, bearing: 90 },
    });
    expect(est.zoneBands?.p90.length).toBeGreaterThan(2);
    expect(estimateRealWorldBus({ tripId: "T2", route: "X1", stops: curvedStops, leadMin: 5, nowMs: at(10, 5).getTime(), nowS: 605 * 60, segments: null }).zoneBands).toBeUndefined();
  });
});

// ---- #109 route colours --------------------------------------------------------------------------

describe("#109 route colours", () => {
  it("every bus has its own, trains are slate", () => {
    expect(resolveRouteColor("a2")).toBe(ROUTE_COLORS.A2);
    expect(resolveRouteColor("A1")).toBe(ROUTE_COLORS.A1);
    for (const r of ["466", "70", "850", "ATH1", "120C"]) expect(resolveRouteColor(r)).not.toBe(ROUTE_NEUTRAL);
    expect(resolveRouteColor("mu2 ")).toBe(resolveRouteColor("MU2"));
    for (const r of ["RAIL", "Dublin – Galway"]) expect(resolveRouteColor(r)).toBe(ROUTE_NEUTRAL);
  });
});

// ---- Vehicle layer (#110–#115, #139, #140, #149) -----------------------------------------------------

function item(i: number, over: Partial<VehicleItem> = {}): VehicleItem {
  return {
    tripId: `T${i}`, route: i % 2 ? "A1" : "466", headsign: "TUS", lat: 53.42 + i * 0.001, lon: -7.94,
    color: "#46C795", hasGps: true, canceled: false, isTown: i % 2 === 1, gpsAgeS: 20, delayMin: 2,
    radiusM: 150, headingDeg: 90, speedMps: 0, ...over,
  };
}

function makeMap() {
  const el = document.createElement("div");
  el.style.width = "400px";
  el.style.height = "400px";
  document.body.appendChild(el);
  const map = L.map(el, { center: [53.42, -7.94], zoom: 14 });
  return { map, el };
}

describe("shared labels", () => {
  const at = (id: string, x: number, y = 0, w = 40) => ({ id, x, y, w });

  it("joins labels that touch and leaves the rest alone", () => {
    expect(groupLabels([at("a", 0), at("b", 30), at("c", 300)])).toEqual([["a", "b"], ["c"]]);
    expect(groupLabels([at("a", 0), at("b", 0, 40)])).toEqual([["a"], ["b"]]);
  });

  it("joins again when the wider shared label reaches a neighbour", () => {
    expect(groupLabels([at("a", 0), at("b", 5), at("c", 58)])).toEqual([["a", "b", "c"]]);
  });

  it("glides no further than the next stop between fixes", () => {
    const line: [number, number][] = [[53.42, -7.94], [53.44, -7.94]];
    const at = (stopM: number | null) => deadReckon({ shapeLine: line, alongM: 100, speedMps: 20, stopM }, 60)![0];
    expect(at(300)).toBeLessThan(at(null));
    expect((at(300) - 53.42) * 111_195).toBeCloseTo(300, -1);
    expect((at(90) - 53.42) * 111_195).toBeCloseTo(100, -1);
  });

  it("shows minutes late from 2 minutes, only with live GPS", () => {
    expect(lateBadge(item(1, { delayMin: 5 }))).toBe("+5m");
    expect(lateBadge(item(1, { delayMin: -3 }))).toBe("\u22123m");
    expect(lateBadge(item(1, { delayMin: 1 }))).toBe("");
    expect(lateBadge(item(1, { delayMin: 5, hasGps: false }))).toBe("");
  });

  describe("on the map", () => {
    const here = { lat: 53.42, lon: -7.94 };
    const setup = (n: number) => {
      const { map, el } = makeMap();
      const onSelect = vi.fn();
      const layer = new VehicleLayer(L, map, { renderer: L.svg(), onSelect });
      layer.update(Array.from({ length: n }, (_, i) => item(i, { ...here, color: i % 2 ? "#33D6F5" : "#9AA5FF" })), { zoom: 14, reducedMotion: true });
      const labels = [...el.querySelectorAll<HTMLElement>(".map-vehicle-wrap:not(.v-merged)")];
      return { map, layer, onSelect, labels, done: () => { layer.destroy(); map.remove(); el.remove(); } };
    };

    it("puts buses in one place on one label, each part in its own colour and tappable", () => {
      const { labels, onSelect, done } = setup(2);
      expect(labels).toHaveLength(1);
      const parts = [...labels[0].querySelectorAll<HTMLElement>("button[data-trip]")];
      expect(parts.map((p) => p.dataset.trip).sort()).toEqual(["T0", "T1"]);
      expect(new Set(parts.map((p) => p.style.getPropertyValue("--vc"))).size).toBe(2);
      for (const p of parts) {
        p.click();
        expect(onSelect).toHaveBeenLastCalledWith(p.dataset.trip);
      }
      expect(onSelect).toHaveBeenCalledTimes(2);
      done();
    });

    it("counts the rest beyond three and zooms in on them", () => {
      const { labels, map, onSelect, done } = setup(7);
      const more = labels[0].querySelector<HTMLElement>(".more")!;
      expect(more.textContent).toBe("4 more");
      const zoom = vi.spyOn(map, "setView");
      more.click();
      expect(zoom).toHaveBeenCalledWith(expect.anything(), 16);
      expect(onSelect).not.toHaveBeenCalled();
      done();
    });

    it("keeps the bus you are on out of shared labels and hides what stands on it", () => {
      const { layer, map, done } = setup(3);
      layer.update([item(0, here), item(1, here), item(2, here)], { zoom: 14, reducedMotion: true, riderTripId: "T1" });
      const pane = map.getPane("markerPane")!;
      expect(pane.querySelectorAll(".shared")).toHaveLength(0);
      const seen = [...pane.querySelectorAll<HTMLElement>(".map-vehicle-wrap:not(.v-merged) [data-trip]")];
      expect(seen.map((x) => x.dataset.trip)).toEqual(["T1"]);
      layer.update([item(0, here), item(1, here), item(2, here)], { zoom: 14, reducedMotion: true });
      expect(pane.querySelectorAll(".map-vehicle-wrap:not(.v-merged)")).toHaveLength(1);
      done();
    });

    it("splits the label again when the buses part", () => {
      const { layer, map, done } = setup(2);
      layer.update([item(0, here), item(1, { ...here, lat: 53.45 })], { zoom: 14, reducedMotion: true });
      expect(map.getPane("markerPane")!.querySelectorAll(".v-merged")).toHaveLength(0);
      expect(map.getPane("markerPane")!.querySelectorAll(".shared")).toHaveLength(0);
      done();
    });
  });
});

describe("vehicle layer", () => {
  let map: L.Map;
  let el: HTMLElement;
  beforeEach(() => {
    resetFrameLoop();
    ({ map, el } = makeMap());
  });
  afterEach(() => {
    map.remove();
    el.remove();
  });

  it("#110 diffs 60 buses with 0 marker re-creations and keeps an open tooltip", () => {
    const layer = new VehicleLayer(L, map, { renderer: L.svg() });
    const ctx = { zoom: 14, reducedMotion: true };
    const buses = Array.from({ length: 60 }, (_, i) => item(i, { lat: 53.42 + i * 0.01 })); // too far apart to share a label
    layer.update(buses, ctx);
    expect(layer.stats.created).toBe(60);
    const m5 = layer.entries.get("T5")!.marker;
    m5.bindTooltip("A1").openTooltip();
    layer.update(buses.map((b) => ({ ...b, lat: b.lat + 0.0005 })), ctx);
    expect(layer.stats.created).toBe(60);
    expect(layer.entries.get("T5")!.marker).toBe(m5);
    expect(m5.isTooltipOpen()).toBe(true);
    expect(layer.stats.setIcon).toBe(0); // nothing visible changed but position
    layer.update(buses.slice(0, 50), ctx);
    expect(layer.size).toBe(50);
    expect(layer.stats.removed).toBe(10);
    layer.update(buses.slice(0, 50).map((b) => (b.tripId === "T3" ? { ...b, delayMin: 9, color: "#FF5A48" } : b)), ctx);
    expect(layer.stats.setIcon).toBe(1);
    layer.destroy();
  });

  it("#111 glides between fixes and snaps beyond 400 m", () => {
    const layer = new VehicleLayer(L, map, { renderer: L.svg(), now: () => 0 });
    layer.update([item(1)], { zoom: 14, reducedMotion: false });
    const e = layer.entries.get("T1")!;
    const start = e.marker.getLatLng();
    // ~110 m north: blended over frames, not teleported.
    layer.update([item(1, { lat: start.lat + 0.001 })], { zoom: 14, reducedMotion: false });
    expect(e.marker.getLatLng().lat).toBeCloseTo(start.lat, 6);
    layer.step(16, 16);
    const mid = e.marker.getLatLng().lat;
    expect(mid).toBeGreaterThan(start.lat);
    expect(mid).toBeLessThan(start.lat + 0.001);
    for (let t = 32; t < 1500; t += 16) layer.step(16, t);
    expect(e.marker.getLatLng().lat).toBeCloseTo(start.lat + 0.001, 6);
    // > 400 m: snap.
    const far = start.lat + (GLIDE_SNAP_M + 200) / 111_195;
    layer.update([item(1, { lat: far })], { zoom: 14, reducedMotion: false });
    expect(e.marker.getLatLng().lat).toBeCloseTo(far, 6);
    layer.destroy();
  });

  it("#111 dead-reckons along the shape at fused speed (0 when dwelling)", () => {
    const line = road;
    const layer = new VehicleLayer(L, map, { renderer: L.svg(), now: () => 0 });
    layer.update([item(1, { lat: A[0], lon: A[1], shapeLine: line, alongM: 0, speedMps: 10 })], { zoom: 14, reducedMotion: false });
    layer.step(16, 10_000); // 10 s later
    const p = layer.entries.get("T1")!.marker.getLatLng();
    expect(haversineM(A[0], A[1], p.lat, p.lng)).toBeGreaterThan(80);
    const still = new VehicleLayer(L, map, { renderer: L.svg(), now: () => 0 });
    still.update([item(2, { lat: A[0], lon: A[1], shapeLine: line, alongM: 0, speedMps: 0 })], { zoom: 14, reducedMotion: false });
    expect(still.entries.get("T2")!.motion).toBeNull();
    layer.destroy();
    still.destroy();
  });

  it("#112 heading turns the short way and follows the shape tangent", () => {
    expect(shortestArc(350, 10)).toBe(370);
    expect(shortestArc(10, 350)).toBe(-10);
    expect(Math.abs(shortestArc(0, 180))).toBe(180); // either way round is shortest
    expect(tangentHeading([[53.42, -7.95], [53.42, -7.94]], 100)).toBeCloseTo(90, 0);
    expect(tangentHeading([[53.42, -7.95], [53.43, -7.95]], 100)).toBeCloseTo(0, 0);
    // Zoomed out, a jog in the road too small to see does not turn the arrow.
    const jog: [number, number][] = [[53.42, -7.95], [53.42, -7.92], [53.421, -7.92], [53.421, -7.89]];
    const at = 2040;
    expect(tangentHeading(jog, at, headingReach(16))).toBeLessThan(45);
    expect(tangentHeading(jog, at, headingReach(11))).toBeGreaterThan(80);
  });

  it("#113/#114 at most 3 halos on the SVG halo pane; static under reduced motion", () => {
    const layer = new VehicleLayer(L, map, { renderer: L.svg() });
    const buses = Array.from({ length: 10 }, (_, i) => item(i, { gpsAgeS: 90 }));
    expect(haloTrips(buses, { zoom: 14, riderTripId: "T1", selectedTripId: "T2", hoverTripId: "T3" })).toEqual(["T1", "T2", "T3"]);
    layer.update(buses, { zoom: 14, riderTripId: "T1", selectedTripId: "T2", hoverTripId: "T3", reducedMotion: false });
    expect(layer.haloCount).toBe(3);
    const pane = map.getPane("halo")!;
    expect(pane.querySelectorAll("path").length).toBeLessThanOrEqual(3);
    expect(pane.querySelectorAll("path.halo.live").length).toBe(3);
    layer.update(buses, { zoom: 14, riderTripId: "T1", reducedMotion: true });
    expect(layer.haloCount).toBe(1);
    // A fresh position needs no halo, until "How sure each position is" is on.
    const fresh = [item(1, { gpsAgeS: 20 })];
    layer.update(fresh, { zoom: 14, riderTripId: "T1", reducedMotion: true });
    expect(layer.haloCount).toBe(0);
    layer.update(fresh, { zoom: 14, riderTripId: "T1", showRadius: true, reducedMotion: true });
    expect(layer.haloCount).toBe(1);
    // A no-GPS bus never gets a halo.
    expect(haloTrips([item(1, { hasGps: false })], { zoom: 14, riderTripId: "T1" })).toEqual([]);
    layer.destroy();
  });

  it("#115 corridor only for the ridden/selected bus: at most 2 polylines", () => {
    const layer = new VehicleLayer(L, map, { renderer: L.svg() });
    const bands = { p50: [[53.42, -7.94], [53.421, -7.94]] as [number, number][], p90: [[53.419, -7.94], [53.423, -7.94]] as [number, number][] };
    const buses = Array.from({ length: 5 }, (_, i) => item(i, { zoneBands: bands }));
    layer.update(buses, { zoom: 14, reducedMotion: true });
    expect(layer.corridorCount).toBe(0);
    layer.update(buses, { zoom: 14, selectedTripId: "T2", reducedMotion: true });
    expect(layer.corridorCount).toBe(0); // only once "How sure each position is" is on
    layer.update(buses, { zoom: 14, selectedTripId: "T2", showRadius: true, reducedMotion: true });
    expect(layer.corridorCount).toBe(2);
    layer.destroy();
  });

  it("#139/#140/#149 ghost and struck pills, z-order, declutter and a11y", () => {
    const layer = new VehicleLayer(L, map, { renderer: L.svg() });
    const ctx = { zoom: 12, riderTripId: "R", selectedTripId: "S", reducedMotion: true };
    expect(vehicleZ({ tripId: "R", isTown: false }, ctx)).toBeGreaterThan(vehicleZ({ tripId: "S", isTown: false }, ctx));
    expect(vehicleZ({ tripId: "S", isTown: false }, ctx)).toBeGreaterThan(vehicleZ({ tripId: "x", isTown: true }, ctx));
    expect(vehicleZ({ tripId: "x", isTown: true }, ctx)).toBeGreaterThan(vehicleZ({ tripId: "y", isTown: false }, ctx));
    expect(vehicleVisible({ tripId: "y", isTown: false, hasGps: false }, ctx)).toBe(false);
    expect(vehicleVisible({ tripId: "y", isTown: false, hasGps: false }, { ...ctx, zoom: 13 })).toBe(true);
    expect(vehicleVisible({ tripId: "S", isTown: false, hasGps: false }, ctx)).toBe(true);

    layer.update(
      [item(1, { hasGps: false, isTown: true }), item(3, { canceled: true, isTown: true }), item(4, { hasGps: false, isTown: false })],
      ctx,
    );
    expect(layer.size).toBe(2); // the regional estimate is hidden at z12
    const ghost = layer.entries.get("T1")!.marker.getElement()!;
    expect(ghost.querySelector(".map-vehicle-pill.ghost")).not.toBeNull();
    expect(layer.entries.get("T3")!.marker.getElement()!.querySelector(".map-vehicle-pill.struck")).not.toBeNull();
    expect(ghost.getAttribute("role")).toBe("button");
    expect(ghost.getAttribute("tabindex")).toBe("0");
    expect(ghost.getAttribute("aria-label")).toBe("A1 to TUS, 2 min late, estimated position, no GPS");
    expect(vehicleAriaLabel({ route: "A1", headsign: "TUS", canceled: false, hasGps: true, gpsAgeS: 20, delayMin: 2 })).toBe(
      "A1 to TUS, 2 min late, live GPS 20 s ago",
    );
    expect(vehicleAriaLabel({ route: "A1", headsign: "TUS", canceled: false, hasGps: true, gpsAgeS: 59.7, delayMin: 0 })).toBe(
      "A1 to TUS, on time, live GPS 1 min ago",
    );
    layer.destroy();
  });

  it("selects a bus by click (Leaflet turns Enter into a click)", () => {
    const onSelect = vi.fn();
    const layer = new VehicleLayer(L, map, { renderer: L.svg(), onSelect });
    layer.update([item(1)], { zoom: 14, reducedMotion: true });
    layer.entries.get("T1")!.marker.fire("click");
    expect(onSelect).toHaveBeenCalledWith("T1");
    layer.destroy();
  });
});

// ---- #116 legend ---------------------------------------------------------------------------------------

describe("#116 uncertainty legend", () => {
  it("explains every mark in plain words", () => {
    render(<MapLegend />);
    expect(screen.getAllByRole("listitem")).toHaveLength(LEGEND_ITEMS.length);
    expect(screen.getByText("Outlined label: estimated from the timetable")).toBeInTheDocument();
  });
});

// ---- #121 stops layer ------------------------------------------------------------------------------

describe("#121 all-stops layer", () => {
  it("draws every group at z15 and only hubs below", () => {
    const all = stopDots(miniPack);
    expect(all.length).toBe(groupStops(miniPack).length);
    const hubs = stopsForZoom(miniPack, 13);
    expect(stopsForZoom(miniPack, ALL_STOPS_MIN_ZOOM)).toHaveLength(all.length);
    expect(hubs.length).toBeLessThan(all.length);
    expect(hubs.every((d) => d.routes.length >= 3)).toBe(true);
    expect(hubs.some((d) => d.group.name === "Athlone Stn")).toBe(true);
  });
});

// ---- #122 stop board -----------------------------------------------------------------------------

describe("#122 stop arrival board", () => {
  const groups = groupStops(miniPack);
  const athlone = groups.find((g) => g.name === "Athlone Stn")!;
  const now = at(7, 0);

  it("lists the next 60 min for all routes and directions", () => {
    const deps = stopBoardDepartures(miniPack, athlone, now);
    expect(new Set(deps.map((d) => d.route))).toEqual(new Set(["A1", "A2", "466"]));
    expect(deps.every((d) => d.departS >= 7 * 3600 - 120 && d.departS <= 8 * 3600)).toBe(true);
    // The A1 loop's final call at Athlone Stn (its terminus) is not a departure.
    expect(deps.filter((d) => d.tripId === "A1_420")).toHaveLength(1);
  });

  it("shows live delays, stops away, struck skipped stops, chips, Ride and Plan from here", async () => {
    const fetchLive = vi.fn(async (deps: BusDeparture[]) =>
      deps.map((d) =>
        d.tripId === "A2O_435"
          ? { ...d, departDelayS: 180, vehicle: { lat: 0, lon: 0, t: 0, bearing: null, seq: 1 } }
          : d.tripId === "466_460"
            ? { ...d, skipped: true }
            : d,
      ),
    );
    const onBus = vi.fn();
    const onPlanFrom = vi.fn();
    render(<StopBoard pack={miniPack} group={athlone} now={now} fetchLive={fetchLive} onBus={onBus} onMap={(d) => d.route === "A1"} onPlanFrom={onPlanFrom} />);
    await waitFor(() => expect(screen.getByText(/\+3 min/)).toBeInTheDocument());
    expect(screen.getByText(/1 stop away/)).toBeInTheDocument();
    const skippedRow = document.querySelector('[data-trip="466_460"]')!;
    expect(skippedRow.className).toContain("skipped");
    expect(within(skippedRow as HTMLElement).queryByRole("button")).toBeNull();
    // Only a bus that is on the map can be opened.
    expect(screen.queryByRole("button", { name: /^A2 to/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "466" }));
    expect(document.querySelectorAll(".board-row")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    fireEvent.click(screen.getAllByRole("button", { name: /^A1 to/ })[0]);
    expect(onBus.mock.calls[0][0].route).toBe("A1");
    fireEvent.click(screen.getByText("Plan from here"));
    expect(onPlanFrom).toHaveBeenCalledWith(athlone);
  });
  it("shows the next departure when nothing leaves within the hour", () => {
    render(<StopBoard pack={miniPack} group={athlone} now={at(1, 0)} fetchLive={null} />);
    expect(screen.getByText("No departures in the next hour.")).toBeInTheDocument();
    expect(document.querySelectorAll(".board-row")).toHaveLength(1);
    expect(screen.getByText("From the timetable")).toBeInTheDocument();
  });

});

// ---- #123 station board ------------------------------------------------------------------------------

describe("#123 station board", () => {
  it("shows the Irish Rail board with the model's on-time % per train", async () => {
    const rows = parseStationBoard(parseXml(readFileSync(join(__dirname, "fixtures", "station_ATLNE.xml"), "utf8")));
    expect(rows.length).toBeGreaterThan(0);
    const onTime = vi.fn(async () => 0.86);
    render(<StationBoard code="ATLNE" name="Athlone" loadBoard={async () => rows} onTime={onTime} />);
    await waitFor(() => expect(screen.getAllByText(/86% on time/).length).toBe(rows.length));
    expect(onTime).toHaveBeenCalledTimes(rows.length);
    expect(screen.getByLabelText("Trains at Athlone")).toBeInTheDocument();
  });

  it("says so when the board is unavailable", async () => {
    render(<StationBoard code="ATLNE" name="Athlone" loadBoard={() => Promise.reject(new Error("x"))} onTime={null} />);
    await waitFor(() => expect(screen.getByText(/unavailable/)).toBeInTheDocument());
  });
});

// ---- #129–#131 traffic --------------------------------------------------------------------------------

describe("traffic (#129–#131)", () => {
  const probe = (id: string, lat: number, lon: number, over: Partial<TrafficProbe> = {}): TrafficProbe => ({
    tripId: id, route: "70", lat, lon, delayMin: 8, speedKmh: 6, hasGps: true, ...over,
  });
  const when = new Date(2026, 11, 10, 11, 0);

  it("#130 DBSCAN is order-independent and drops noise", () => {
    const pts = [[0, 0], [0, 300], [0, 650], [0, 5000]].map(([y, x]) => ({ y, x }));
    const d = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);
    const c1 = dbscan(pts, 500, 2, d);
    const c2 = dbscan([...pts].reverse(), 500, 2, d);
    expect(c1).toHaveLength(1);
    expect(c1[0]).toHaveLength(3); // chained within 500 m; the far point is noise
    expect(c2[0]).toHaveLength(3);
  });

  it("#130 one slow probe makes no hotspot; two nearby do", () => {
    const one = analyzeTraffic([probe("a", 53.48, -7.65)], null, when);
    expect(one.some((z) => z.id.startsWith("live-hotspot"))).toBe(false);
    const two = analyzeTraffic([probe("a", 53.48, -7.65), probe("b", 53.4825, -7.65)], null, when);
    expect(two.filter((z) => z.id.startsWith("live-hotspot"))).toHaveLength(1);
  });

  it("#131 dwelling buses (status 1 or within 40 m of a stop) are excluded from speeds", () => {
    expect(isDwelling({ status: 1 })).toBe(true);
    expect(isDwelling({ stopDistM: 30 })).toBe(true);
    expect(isDwelling({ status: 2, stopDistM: 200 })).toBe(false);
    // Two on-time buses crawling at stops: no hotspot from their slowness.
    const dwell = analyzeTraffic(
      [probe("a", 53.48, -7.65, { delayMin: 0, status: 1 }), probe("b", 53.4825, -7.65, { delayMin: 0, stopDistM: 10 })],
      null,
      when,
    );
    expect(dwell.some((z) => z.id.startsWith("live-hotspot"))).toBe(false);
    // In a fixed corridor the dwelling bus does not drag the average speed down.
    const bridge: [number, number] = [53.4234, -7.9415];
    const zones = analyzeTraffic(
      [probe("a", ...bridge, { speedKmh: 2, status: 1, delayMin: 0 }), probe("b", bridge[0] + 0.001, bridge[1], { speedKmh: 30, delayMin: 0 })],
      null,
      when,
    );
    expect(zones.find((z) => z.id === "athlone-town-bridge")!.avgSpeedKmh).toBe(30);
  });

  it("#129 corridor polylines follow route shapes when available; #128 sparkline series", () => {
    const c = { center: [53.42, -7.9425] as [number, number], radiusM: 600, typicalRoutes: ["X1"] };
    const line = corridorPolylineFromShapes(c, [{ route: "X1", line: road }])!;
    expect(line.length).toBeGreaterThan(2);
    expect(corridorPolylineFromShapes(c, [{ route: "OTHER", line: road }])).toBeNull();
    const zones = analyzeTraffic([], null, when, { shapeLines: [{ route: "A1", line: [[53.4227, -7.9472], [53.4234, -7.9428], [53.4236, -7.9415], [53.4241, -7.9372]] }] });
    expect(zones.find((z) => z.id === "athlone-town-bridge")!.geometry).toBe("shape");
    const seg: SegmentsTable = {
      format: "commuteer-bus-segments/1", generated: "",
      routes: { A1: { "P>Q": { all: [60, 80, 10, 20, 9], pm_peak: [90, 120, 10, 12, 9] } } },
    };
    const stopsById = new Map<string, [number, number]>([["P", [53.4234, -7.9428]], ["Q", [53.4241, -7.9372]]]);
    const series = corridorSpeedSeries({ center: [53.4234, -7.9415], radiusM: 420 }, seg, stopsById, when);
    expect(series.map((s) => s.period)).toEqual(["am_peak", "midday", "pm_peak", "evening"]);
    expect(series.find((s) => s.period === "pm_peak")!.speedKmh).toBe(12);
    expect(series.find((s) => s.period === "midday")!.speedKmh).toBe(20);
  });
});

// ---- #133 headways ---------------------------------------------------------------------------------

describe("#133 live headways and bunching", () => {
  const stops: ScheduledTripStop[] = Array.from({ length: 5 }, (_, i) => ({
    stopIndex: i, stopId: `S${i}`, name: `S${i}`, seq: i + 1, lat: 53.42 + i * 0.009, lon: -7.94, arriveMin: 600 + i * 5, departMin: 600 + i * 5,
  }));
  const segLen = haversineM(stops[0].lat, stops[0].lon, stops[1].lat, stops[1].lon);
  const bus = (id: string, alongM: number) => ({ tripId: id, route: "A1", headsign: "TUS", stops, alongM });

  it("orders by distance, measures gaps in minutes and flags bunching < 40% of headway", () => {
    const [g] = liveHeadways([bus("mid", segLen * 2), bus("lead", segLen * 3.8), bus("tail", segLen * 1.9)], { headwayMin: () => 15 });
    expect(g.buses.map((b) => b.tripId)).toEqual(["lead", "mid", "tail"]);
    expect(g.buses[0].gapAheadMin).toBeNull();
    expect(g.buses[1].gapAheadMin).toBeCloseTo(9, 0);
    expect(g.buses[2].gapAheadMin).toBeCloseTo(0.5, 0);
    expect(g.buses[2].bunched).toBe(true);
    expect(g.buses[1].bunched).toBe(true); // the bus it bunches behind
    expect(g.buses[0].bunched).toBe(false);
  });

  it("uses empirical segment times when present", () => {
    const seg: SegmentsTable = { format: "commuteer-bus-segments/1", generated: "", routes: { A1: { "S2>S3": { all: [120, 150, 0, 25, 30] } } } };
    const [g] = liveHeadways([bus("a", segLen * 3), bus("b", segLen * 2)], { headwayMin: () => 10, segments: seg });
    expect(g.buses[1].gapAheadMin).toBeCloseTo(2, 1);
    expect(g.buses[1].bunched).toBe(true);
  });

  it("scheduled headway from the pack", () => {
    expect(scheduledHeadwayMin(miniPack, "A1", "Athlone Stn", at(9, 0))).toBe(30);
    expect(scheduledHeadwayMin(miniPack, "A2", "TUS Athlone", at(9, 0))).toBe(60);
  });
});

// ---- #132 route explorer ------------------------------------------------------------------------

describe("#132 route explorer", () => {
  it("toggles route and direction, places live buses and opens a stop board", () => {
    const onStop = vi.fn();
    const live = {
      tripId: "A2O_435", route: "A2", headsign: "TUS Athlone", lat: miniPack.stops[STOP.churchSt][2], lon: miniPack.stops[STOP.churchSt][3],
      hasGps: false, stops: [], estimate: { alongM: undefined },
    } as unknown as LiveBusOnMap;
    render(<RouteExplorer pack={miniPack} buses={[live]} onStop={onStop} now={at(7, 30)} />);
    expect(screen.getByRole("list", { name: /A1 stops/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "A2" }));
    expect(screen.getByRole("button", { name: "A2" })).toHaveAttribute("aria-pressed", "true");
    const dirs = within(screen.getByRole("toolbar", { name: "Direction" })).getAllByRole("button");
    expect(dirs).toHaveLength(2);
    fireEvent.click(dirs.find((b) => b.textContent === "To TUS Athlone")!);
    expect(screen.getByLabelText("A2 estimated")).toHaveClass("ghost");
    fireEvent.click(screen.getByRole("button", { name: "Church St" }));
    expect(onStop.mock.calls[0][0].name).toBe("Church St");
  });
});

// ---- #147 live data poller ----------------------------------------------------------------------------

describe("#147 live data provider", () => {
  function fakeDoc() {
    const t = new EventTarget() as EventTarget & { visibilityState: DocumentVisibilityState };
    t.visibilityState = "visible";
    return t;
  }
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("backs off 20 -> 40 -> 80 -> 160 s", () => {
    expect([0, 1, 2, 3, 4, 9].map((n) => backoffDelay(20_000, n) / 1000)).toEqual([20, 40, 80, 160, 160, 160]);
  });

  it("never runs two fetches of a feed at once and backs off on errors", async () => {
    const doc = fakeDoc();
    const poller = new LiveDataPoller({ doc: doc as unknown as Document });
    let resolve!: () => void;
    let calls = 0;
    const run = vi.fn(() => {
      calls++;
      return new Promise<void>((r, j) => (calls === 1 ? (resolve = r) : j(new Error("down"))));
    });
    const off = poller.subscribe("radar", run, 20_000);
    expect(run).toHaveBeenCalledTimes(1);
    void poller.refresh("radar");
    void poller.refresh("radar");
    expect(run).toHaveBeenCalledTimes(1); // joined the one in flight
    resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(poller.state("radar")!.scheduled).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(run).toHaveBeenCalledTimes(2);
    expect(poller.state("radar")!.failures).toBe(1);
    expect(poller.state("radar")!.nextDelayMs).toBe(40_000);
    await vi.advanceTimersByTimeAsync(39_000);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(run).toHaveBeenCalledTimes(3);
    expect(poller.state("radar")!.nextDelayMs).toBe(80_000);
    off();
    expect(poller.state("radar")).toBeNull();
    poller.destroy();
  });

  it("boards poll only while mounted; hidden pauses; resume refreshes at once", async () => {
    const doc = fakeDoc();
    const poller = new LiveDataPoller({ doc: doc as unknown as Document });
    const boards = vi.fn(async () => undefined);
    const a = poller.subscribe("boards", boards, 60_000);
    const b = poller.subscribe("boards", boards, 60_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(boards).toHaveBeenCalledTimes(1);
    a();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(boards).toHaveBeenCalledTimes(2); // one consumer still mounted
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(300_000);
    expect(boards).toHaveBeenCalledTimes(2);
    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(boards).toHaveBeenCalledTimes(3);
    b();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(boards).toHaveBeenCalledTimes(3);
    poller.destroy();
  });
});

// ---- #231 motion tokens + #118 invert scope ------------------------------------------------------

describe("#231 motion tokens", () => {
  const css = readFileSync(join(__dirname, "..", "src", "styles.css"), "utf8");
  const token = (name: string) => new RegExp(`${name}:\\s*([^;]+);`).exec(css)?.[1].trim();

  it("--ease-spring matches sampleSpringLinear(300, 30, 24)", () => {
    expect(token("--ease-spring")).toBe(sampleSpringLinear(300, 30, 24));
  });

  it("defines the duration tokens and the linear() fallback", () => {
    expect(token("--dur-1")).toBe("80ms");
    expect(token("--dur-2")).toBe("140ms");
    expect(token("--dur-3")).toBe("220ms");
    expect(token("--ease-out")).toBe("cubic-bezier(0.2, 0, 0, 1)");
    expect(css).toMatch(/@supports not \(transition-timing-function: linear\(0, 1\)\)\s*\{\s*:root\s*\{\s*--ease-spring:\s*var\(--ease-out\);/);
  });

  it("repaints only the base tiles", () => {
    const invertRules = css.split("}").filter((r) => r.includes("filter: var(--map-grade)"));
    expect(invertRules.length).toBeGreaterThan(0);
    for (const r of invertRules) expect(r).toContain(".tiles-invert");
    // Nothing moves at rest: only the refresh icon loops, while it loads.
    expect(css.split("\n").filter((l) => l.includes("infinite")).every((l) => l.includes(".refresh.spin"))).toBe(true);
  });
});


// ---- #117 honest radius line + #127 traffic evidence -----------------------------------------------

describe("#117/#127 honest map text", () => {
  it("#117 radius line says how sure we are", async () => {
    const { honestRadiusLine } = await import("../src/views/MapView");
    const est = (r: number, kmh: number | null) => ({ uncertaintyRadiusM: r, speedKmh: kmh }) as LiveBusOnMap["estimate"];
    expect(honestRadiusLine({ hasGps: true, gpsAgeS: 40, estimate: est(350, 18) })).toBe("Seen 40 s ago, 18 km/h");
    expect(honestRadiusLine({ hasGps: false, gpsAgeS: null, estimate: est(1100, null) })).toBe("No live position");
    expect(honestRadiusLine({ hasGps: true, gpsAgeS: 59.6, estimate: est(350, null) })).toBe("Seen 1 min ago");
    expect(honestRadiusLine({ hasGps: true, gpsAgeS: 3900, estimate: est(350, null) })).toBe("Seen 65 min ago");
  });

  it("#127 live zones solid with a badge when heavy; typical dashed neutral without one", async () => {
    const { trafficRenderStyle, TYPICAL_TRAFFIC_COLOR } = await import("../src/lib/traffic");
    const sev = () => "#ff3b30";
    const zone = analyzeTraffic([], null, new Date(2026, 11, 10, 17, 0)).find((z) => z.severity !== "clear")!;
    const typical = trafficRenderStyle(zone, sev);
    expect(typical).toMatchObject({ evidence: "typical", color: TYPICAL_TRAFFIC_COLOR, dashArray: "6 6", opacity: 0.4, badge: null });
    const live = trafficRenderStyle({ ...zone, source: "live-probes", severity: "heavy", probeCount: 3, extraDelayMin: 4.2 }, sev);
    expect(live).toMatchObject({ evidence: "live", color: "#ff3b30", badge: "+4 min" });
    expect(live.dashArray).toBeUndefined();
    expect(live.tooltip).toContain("Based on 3 buses in last 5 min");
    expect(trafficRenderStyle({ ...zone, source: "live-probes", severity: "moderate", probeCount: 1 }, sev).badge).toBeNull();
  });
});
