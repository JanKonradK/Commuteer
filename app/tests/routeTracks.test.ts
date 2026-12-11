import { beforeEach, describe, expect, it } from "vitest";
import {
  clearRouteTracks,
  commitRouteTrace,
  exportRouteTracksJson,
  finishTrackRecording,
  getRefinedRouteLine,
  importRouteTracksJson,
  listRouteTracks,
  mergeRoadGeometry,
  pushTrackFix,
  simplifyPolyline,
  startTrackRecording,
} from "../src/lib/routeTracks";
import type { LatLon } from "../src/lib/polyline";

describe("routeTracks: GPS road-track recorder and progressive route refiner", () => {
  beforeEach(() => {
    localStorage.clear();
    clearRouteTracks();
  });

  it("simplifies collinear points while preserving corners", () => {
    const pts: LatLon[] = [
      [53.4230, -7.9400],
      [53.4235, -7.9400],
      [53.4240, -7.9400],
      [53.4240, -7.9380],
      [53.4240, -7.9360],
    ];
    const simp = simplifyPolyline(pts, 4);
    expect(simp.length).toBe(3);
    expect(simp[1][0]).toBeCloseTo(53.424, 4);
    expect(simp[1][1]).toBeCloseTo(-7.94, 4);
  });

  it("filters inaccurate fixes and teleports during live recording, then saves the track", () => {
    startTrackRecording("A1", "TUS East");
    const t0 = 1_700_000_000_000;
    // Reject accuracy > 35m
    expect(pushTrackFix({ lat: 53.423, lon: -7.94, accuracy: 80, t: t0 })).toBe(false);
    // Feed 10 valid fixes ~30 m apart (~270 m total)
    for (let i = 0; i < 10; i++) {
      expect(
        pushTrackFix({
          lat: 53.423 + i * 0.00028,
          lon: -7.94 + (i > 4 ? (i - 4) * 0.0002 : 0),
          accuracy: 8,
          t: t0 + i * 5000,
        }),
      ).toBe(true);
    }
    // Reject teleport (5 km in 2 s)
    expect(pushTrackFix({ lat: 53.47, lon: -7.94, accuracy: 5, t: t0 + 52_000 })).toBe(false);

    const saved = finishTrackRecording();
    expect(saved).not.toBeNull();
    expect(saved!.route).toBe("A1");
    expect(saved!.tripsRecorded).toBe(1);
    expect(saved!.lengthM).toBeGreaterThan(200);

    const line = getRefinedRouteLine("A1", "TUS East");
    expect(line).not.toBeNull();
    expect(line!.length).toBeGreaterThanOrEqual(2);
  });

  it("progressively refines road geometry across multiple trips", () => {
    const trip1: LatLon[] = [
      [53.4230, -7.9400],
      [53.4240, -7.9400],
      [53.4250, -7.9400],
    ];
    // Trip 2 shifted 15 m east (~0.00022 deg lon)
    const trip2: LatLon[] = [
      [53.4230, -7.93978],
      [53.4240, -7.93978],
      [53.4250, -7.93978],
    ];
    const merged = mergeRoadGeometry(trip1, trip2, 1, 10);
    expect(merged[0][1]).toBeGreaterThan(-7.94);
    expect(merged[0][1]).toBeLessThan(-7.93978);

    const s1 = commitRouteTrace("A2", "Bellanamullia", trip1, 10);
    const s2 = commitRouteTrace("A2", "Bellanamullia", trip2, 8);
    expect(s1?.tripsRecorded).toBe(1);
    expect(s2?.tripsRecorded).toBe(2);
    expect(listRouteTracks()).toHaveLength(1);
  });

  it("exports and re-imports recorded road tracks cleanly", () => {
    commitRouteTrace("A1", "Athlone Stn", [
      [53.423, -7.94],
      [53.425, -7.938],
      [53.427, -7.936],
    ]);
    const json = exportRouteTracksJson();
    clearRouteTracks();
    expect(listRouteTracks()).toHaveLength(0);

    const count = importRouteTracksJson(json);
    expect(count).toBe(1);
    expect(getRefinedRouteLine("A1", "Athlone Stn")).not.toBeNull();
  });
});
