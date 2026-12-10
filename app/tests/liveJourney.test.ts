import { describe, expect, it } from "vitest";
import type { BusPack } from "../src/lib/buses";
import type { Connection, LegTrip } from "../src/lib/commute";
import {
  journeyJson,
  markNotificationRationaleShown,
  nativeToRide,
  needsNotificationRationale,
  NO_PROGRESS,
  NOTIF_STATUS_KEY,
  planJourneyJson,
  reduceRideUpdate,
  rideServiceJson,
} from "../src/lib/liveJourney";
import type { PlanLeg } from "../src/lib/planner";
import { save } from "../src/lib/storage";

const pack = { stops: [["s1", "Ballymahon", 53.56, -7.76], ["s2", "Athlone", 53.42, -7.93]],
  trips: [["T1", 0, 0, "Athlone", [[0, 4, 0, 0], [1, 9, 0, 0]]]] } as unknown as BusPack;
const leg = (o: Partial<LegTrip>): LegTrip => ({ kind: "shuttle", label: "Center Parcs shuttle", departS: 0, arriveS: 0,
  scheduledDepartS: 0, scheduledArriveS: 0, live: false, canceled: false, ...o });
const places: [string, string, string, string] = ["West Yard", "Inny", "Ballymahon", "Athlone"];
const noon = new Date(2026, 10, 17, 12, 0).getTime();
const at = (h: number, m = 0) => h * 3600 + m * 60;

describe("journeyJson", () => {
  const c = {
    first: leg({ departS: at(18, 30), arriveS: at(18, 40), scheduledDepartS: at(18, 30), scheduledArriveS: at(18, 40) }),
    second: leg({ kind: "bus", label: "466", departS: at(19, 17), arriveS: at(19, 40), scheduledDepartS: at(19, 14),
      scheduledArriveS: at(19, 37), live: true,
      busInfo: { tripId: "T1", serviceDate: "20261117", fromSeq: 4, toSeq: 9 } as LegTrip["busInfo"] }),
    stage: "start",
  } as unknown as Connection;

  it("sends both legs with live estimates and where to get off", () => {
    const j = JSON.parse(journeyJson(c, places, pack, 5, noon)!);
    expect(j.walkMin).toBe(5);
    expect(j.legs).toHaveLength(2);
    const bus = j.legs[1];
    expect(bus).toMatchObject({ label: "Bus 466", tripId: "T1", fromSeq: 4, toSeq: 9, toName: "Athlone", delayS: 180, live: true });
    expect(bus.estArriveMs - bus.arriveMs).toBe(180_000);
    expect([bus.toLat, bus.toLon]).toEqual([53.42, -7.93]);
    expect(new Date(j.legs[0].departMs).getHours()).toBe(18);
  });

  it("is null once the journey is over", () => {
    expect(journeyJson(c, places, pack, 5, new Date(2026, 10, 17, 21, 0).getTime())).toBeNull();
  });

  it("skips the first leg when you are already on the second", () => {
    const j = JSON.parse(journeyJson({ ...c, stage: "second" } as Connection, places, pack, 5, noon)!);
    expect(j.legs.map((l: { label: string }) => l.label)).toEqual(["Bus 466"]);
  });
});

const planLeg = (o: Partial<PlanLeg>): PlanLeg => ({
  kind: "bus", label: "A1", fromName: "", toName: "", fromLat: 0, fromLon: 0, toLat: 53.42, toLon: -7.93,
  departS: 0, arriveS: 0, scheduledDepartS: 0, scheduledArriveS: 0, live: false, source: "timetable", delayS: 0, polyline: [], ...o,
});

describe("#226 N-leg journeyJson", () => {
  const legs: PlanLeg[] = [
    planLeg({ kind: "walk", label: "Walk", toName: "Church St", departS: at(12, 5), arriveS: at(12, 9), scheduledDepartS: at(12, 5), scheduledArriveS: at(12, 9) }),
    planLeg({ kind: "bus", label: "A2", tripId: "A2O_435", serviceDate: "20261117", fromSeq: 3, toSeq: 4, toName: "Athlone Stn",
      departS: at(12, 12), arriveS: at(12, 20), scheduledDepartS: at(12, 10), scheduledArriveS: at(12, 18), live: true, delayS: 120 }),
    planLeg({ kind: "walk", label: "Walk", toName: "Athlone (Rail)", departS: at(12, 20), arriveS: at(12, 24), scheduledDepartS: at(12, 20), scheduledArriveS: at(12, 24) }),
    planLeg({ kind: "train", label: "A705", toName: "Moate", departS: at(12, 35), arriveS: at(12, 47), scheduledDepartS: at(12, 35), scheduledArriveS: at(12, 47) }),
    planLeg({ kind: "shuttle", label: "Center Parcs shuttle", toName: "Center Parcs", departS: at(13, 0), arriveS: at(13, 20), scheduledDepartS: at(13, 0), scheduledArriveS: at(13, 20) }),
  ];

  it("keeps every leg after the leading walk, with its kind (snapshot)", () => {
    const j = JSON.parse(planJourneyJson(legs, noon)!);
    expect(j.walkMin).toBe(4);
    expect(j.legs.map((l: { kind: string }) => l.kind)).toEqual(["bus", "walk", "train", "shuttle"]);
    const rel = { ...j, api: "<api>", legs: j.legs.map((l: Record<string, number>) => ({ ...l, departMs: l.departMs - noon, arriveMs: l.arriveMs - noon, estDepartMs: l.estDepartMs - noon, estArriveMs: l.estArriveMs - noon })) };
    expect(rel).toMatchSnapshot();
  });

  it("is null for an empty or finished plan", () => {
    expect(planJourneyJson([], noon)).toBeNull();
    expect(planJourneyJson(legs, new Date(2026, 10, 17, 15, 0).getTime())).toBeNull();
  });
});

describe("#172 ride mode JSON", () => {
  const stops = [
    { seq: 5, name: "TUS", lat: 53.418, lon: -7.905, schedMs: 3_000 },
    { seq: 3, name: "Church St", lat: 53.423, lon: -7.94, schedMs: 1_000 },
    { seq: 4, name: "Irishtown", lat: 53.428, lon: -7.937, schedMs: 2_000 },
  ];
  it("sends mode ride with sorted stops and alert stops", () => {
    const j = JSON.parse(rideServiceJson({ tripId: "T", serviceDate: "20261117", route: "A2", dest: "TUS", alightSeq: 5,
      alertStops: [4, 4, 3], stops, liveUpdates: true })!);
    expect(j).toMatchObject({ mode: "ride", tripId: "T", route: "A2", dest: "TUS", alightSeq: 5, alertStops: [3, 4], liveUpdates: true, rideFgsLocation: false });
    expect(j.stops.map((s: { seq: number }) => s.seq)).toEqual([3, 4, 5]);
    expect(typeof j.api).toBe("string");
  });
  it("refuses an alight stop that is not among the stops", () => {
    expect(rideServiceJson({ tripId: "T", serviceDate: null, route: "A2", dest: "", alightSeq: 9, alertStops: [], stops })).toBeNull();
  });
});

describe("#152 getState -> rideStore", () => {
  it("maps a running ride service", () => {
    const r = nativeToRide({ running: true, journey: { mode: "ride", tripId: "T", serviceDate: "20261117", route: "A2", dest: "TUS", alightSeq: 5,
      stops: [{ seq: 5, name: "TUS", lat: 0, lon: 0, schedMs: 9_000 }] }, state: { etaMs: 9_500 } });
    expect(r).toEqual({ running: true, ride: { tripId: "T", serviceDate: "20261117", route: "A2", dest: "TUS", alightSeq: 5, tripEndMs: 9_500 } });
  });
  it("ignores a stopped service or a journey", () => {
    expect(nativeToRide({ running: false, journey: null, state: null })).toBeNull();
    expect(nativeToRide({ running: true, journey: { legs: [] }, state: null })).toBeNull();
  });
});

describe("#177 rideUpdate reducer", () => {
  it("accumulates alerts, never moves passed stops back, ignores older updates", () => {
    let p = reduceRideUpdate(NO_PROGRESS, { mode: "ride", tripId: "T", passedSeq: 3, etaMs: 100, alertsFired: ["T:5:get_ready"], updatedAt: 10 });
    p = reduceRideUpdate(p, { mode: "ride", tripId: "T", passedSeq: 2, etaMs: 120, alertsFired: ["T:5:next_stop"], updatedAt: 20 });
    expect(p).toMatchObject({ passedSeq: 3, etaMs: 120, alertsFired: ["T:5:get_ready", "T:5:next_stop"], updatedAt: 20 });
    expect(reduceRideUpdate(p, { tripId: "T", passedSeq: 9, updatedAt: 5 })).toBe(p);
    expect(reduceRideUpdate(p, { mode: "journey", etaMs: 1 })).toBe(p);
  });
  it("a new trip starts fresh", () => {
    const p = reduceRideUpdate(NO_PROGRESS, { tripId: "T", passedSeq: 7, alertsFired: ["x"], updatedAt: 10 });
    expect(reduceRideUpdate(p, { tripId: "U", passedSeq: 1, updatedAt: 11 })).toMatchObject({ tripId: "U", passedSeq: 1, alertsFired: [] });
  });
});

describe("#186 notification rationale", () => {
  it("shows once, before the first ride with an alert, on a device", () => {
    expect(needsNotificationRationale(true, false)).toBe(false);
    expect(needsNotificationRationale(false, true)).toBe(false);
    expect(needsNotificationRationale(true, true)).toBe(true);
    markNotificationRationaleShown();
    expect(needsNotificationRationale(true, true)).toBe(false);
  });
  it("not when the permission was already answered", () => {
    localStorage.clear();
    save(NOTIF_STATUS_KEY, "denied");
    expect(needsNotificationRationale(true, true)).toBe(false);
    localStorage.clear();
  });
});
