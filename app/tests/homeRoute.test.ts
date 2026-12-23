import { afterEach, describe, expect, it } from "vitest";
import type { Commute, Connection, LegTrip } from "../src/lib/commute";
import type { BusPack } from "../src/lib/buses";
import type { PlanLeg } from "../src/lib/planner";
import { homeRoute, knownRoad, placeAt, plannedRoute, type Pt, sliceLine, trimHooks } from "../src/map/homeRoute";
import { rememberPlace } from "../src/lib/journey";
import { busDepartures, groupStops } from "../src/lib/buses";
import { parseRows, type Shuttle } from "../src/lib/shuttles";

const pack: BusPack = {
  format: "commuteer-bus-pack/1", start: "2026-10-28", days: 1, services: ["1"],
  routes: [["466", "466", "Bus Éireann"]],
  stops: [["A", "Station", 53.42, -7.93], ["M", "Middle", 53.5, -7.85], ["B", "Village", 53.56, -7.76]],
  trips: [["t1", 0, 0, "Village", [[0, 1, 550, 550], [1, 2, 560, 560], [2, 3, 576, 576]]]],
};
const shuttle: Shuttle = { id: "s", name: "Shuttle", days: [0, 1, 2, 3, 4, 5, 6], waitMin: 0, travelMin: 10, rows: parseRows("09:45 Club\n09:55 Yard @53.55,-7.70") };
const commute: Commute = { walkMin: 5, legs: [{ kind: "bus", from: "A", to: "B" }, { kind: "shuttle", id: "s", from: "Club", to: "Yard" }] };
const places = ["Station", "Village", "Club", "Yard"];
const leg = (t: Partial<LegTrip>): LegTrip => ({ kind: "shuttle", label: "Shuttle", departS: 0, arriveS: 600, scheduledDepartS: 0, scheduledArriveS: 600, live: false, canceled: false, ...t });
const groups = groupStops(pack);
const bus = busDepartures(pack, groups.find((g) => g.name === "Station")!, groups.find((g) => g.name === "Village")!, new Date(2026, 9, 28, 9), 120)[0];
const trip = (over: Partial<Connection> = {}): Connection => ({
  first: leg({ kind: "bus", label: "466", busInfo: bus }), second: leg({}), spareMin: 9, stage: "start", ...over,
} as Connection);

afterEach(() => localStorage.clear());

describe("the route home on the map", () => {
  it("cuts a line down to the part you ride, only in its own direction", () => {
    const line: Pt[] = [[0, 0], [0, 1], [0, 2], [0, 3]];
    expect(sliceLine(line, [0.01, 1], [0.01, 2])).toEqual([[0.01, 1], [0, 1], [0, 2], [0.01, 2]]);
    expect(sliceLine(line, [0, 2], [0, 1])).toEqual([]);
  });

  it("runs from the first stop to the door, though nobody has measured the shuttle's own stop", () => {
    const r = homeRoute(trip(), commute, places, pack, [shuttle])!;
    expect(r.lines.map((l) => l.kind)).toEqual(["ride", "ride"]);
    expect(r.lines[0].points[0]).toEqual([53.42, -7.93]);
    expect(r.lines[1].points).toEqual([[53.56, -7.76], [53.55, -7.7]]);
    expect(r.stops[0].name).toBe("Station");
    expect(r.stops[r.stops.length - 1]).toMatchObject({ name: "Yard", end: true });
    expect(r.tripIds).toEqual(["t1"]);
  });

  it("names the change by its bus stop, whichever way round the trip is", () => {
    expect(homeRoute(trip(), commute, places, pack, [shuttle])!.stops.filter((s) => s.mid).map((s) => s.name)).toEqual(["Village"]);
    const back: Commute = { walkMin: 5, legs: [{ kind: "shuttle", id: "s", from: "Yard", to: "Club" }, { kind: "bus", from: "A", to: "B" }] };
    const r = homeRoute(trip({ first: leg({}), second: leg({ kind: "bus", label: "466", busInfo: bus }) }), back, ["Yard", "Club", "Station", "Village"], pack, [shuttle])!;
    expect(r.stops.filter((s) => s.mid).map((s) => s.name)).toEqual(["Station"]);
  });

  it("adds the walk once the phone knows where the shuttle stops", () => {
    rememberPlace("Club", { latitude: 53.561, longitude: -7.75, accuracy: 10, timestamp: 0 });
    expect(placeAt("Club", shuttle)).toEqual([53.561, -7.75]);
    expect(homeRoute(trip(), commute, places, pack, [shuttle])!.lines.map((l) => l.kind)).toEqual(["ride", "walk", "ride"]);
  });

  it("shows only what is left once you are on the shuttle", () => {
    rememberPlace("Club", { latitude: 53.561, longitude: -7.75, accuracy: 10, timestamp: 0 });
    const r = homeRoute(trip({ stage: "second" }), commute, places, pack, [shuttle])!;
    expect(r.lines).toHaveLength(1);
    expect(r.stops[0].name).toBe("Club");
  });

  it("has nothing to draw when it knows no places", () => {
    expect(homeRoute(trip({ first: leg({ kind: "walk" }) }), commute, places, pack, [])).toBeNull();
  });
});

describe("a planned trip on the map", () => {
  const p = (over: object) => ({ kind: "walk", label: "Walk", fromName: "My location", toName: "Station", fromLat: 53.42, fromLon: -7.94, toLat: 53.42, toLon: -7.93, departS: 27_000, arriveS: 27_600, polyline: [[53.42, -7.94], [53.42, -7.93]], ...over }) as unknown as PlanLeg;
  it("names where you get on and where you end, and skips a dot right beside the end", () => {
    const r = plannedRoute({ id: "x", legs: [
      p({}),
      p({ kind: "bus", label: "466", tripId: "t1", fromName: "Station", toName: "Village", fromLon: -7.93, toLat: 53.56, toLon: -7.76, polyline: [[53.42, -7.93], [53.5, -7.85], [53.56, -7.76]] }),
      p({ fromName: "Village", toName: "Club (rowing)", fromLat: 53.56, fromLon: -7.76, toLat: 53.5604, toLon: -7.76, polyline: [[53.56, -7.76], [53.5604, -7.76]] }),
    ] }, pack)!;
    expect(r.stops).toEqual([
      { at: [53.42, -7.93], name: "Station", label: true, time: "07:30" },
      { at: [53.5604, -7.76], name: "Club", end: true, time: "07:40" },
    ]);
    expect(r.lines.map((l) => l.kind)).toEqual(["walk", "ride", "walk"]);
    expect(r.tripIds).toEqual(["t1"]);
  });
  it("calls a later bus on the same road the same way", () => {
    const a = homeRoute(trip(), commute, places, pack, [shuttle])!;
    const b = homeRoute(trip({ second: leg({ departS: 3600 }) }), commute, places, pack, [shuttle])!;
    expect(b.way).toBe(a.way);
  });
});

describe("trimHooks", () => {
  const at = (n: number, e = 0): [number, number] => [53.5 + n / 111_200, -7.7 + e / 66_100];
  it("drops a drive past the first stop and back, at either end", () => {
    const hook = [at(0), at(-100), at(-200), at(-100, 5), at(0, 8), at(300), at(900), at(3000)];
    expect(trimHooks(hook)).toEqual([at(0), at(300), at(900), at(3000)]);
    expect(trimHooks([...hook].reverse())).toEqual([at(3000), at(900), at(300), at(0)]);
  });
  it("leaves a plain line as it is", () => {
    const line = [at(0), at(20), at(400), at(3000)];
    expect(trimHooks(line)).toEqual(line);
  });
});

describe("knownRoad", () => {
  const town: [number, number] = [53.5643, -7.7665], yard: [number, number] = [53.5581, -7.7091];
  it("is the same road both ways, and only for that trip", () => {
    const there = knownRoad(town, yard)!;
    expect(there.length).toBeGreaterThan(20);
    expect(knownRoad(yard, town)).toEqual([...there].reverse());
    expect(knownRoad(town, [53.42, -7.93])).toBeNull();
  });
});
