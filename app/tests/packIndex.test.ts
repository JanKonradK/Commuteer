import { describe, expect, it } from "vitest";
import { type BusPack, groupStops } from "../src/lib/buses";
import { packIndex, tripById, tripStopSchedule } from "../src/lib/packIndex";
import { tripStopSchedule as rwSchedule } from "../src/lib/realWorld";
import { tripStops } from "../src/lib/whereBus";

const pack: BusPack = {
  format: "test",
  start: "2026-10-26",
  days: 3,
  stops: [
    ["A1", "Athlone", 53.42, -7.94],
    ["A2", "Athlone", 53.421, -7.941],
    ["B1", "Moate", 53.4, -7.72],
  ],
  routes: [["r", "A1", "Op"]],
  services: ["101", "011"],
  trips: [
    ["t1", 0, 0, "Moate", [[0, 1, 600, 600], [2, 2, 620, 620]]],
    ["t2", 0, 1, "Athlone", [[2, 1, 700, 700], [1, 2, 720, 721]]],
  ],
};

describe("packIndex", () => {
  it("indexes trips, calls and services", () => {
    const idx = packIndex(pack);
    expect(idx).toBe(packIndex(pack));
    expect(tripById(pack, "t2")).toBe(pack.trips[1]);
    expect(idx.tripIdxById.get("t2")).toBe(1);
    expect(idx.callsByStop.get(2)).toEqual([[0, 1], [1, 0]]);
    expect([...idx.servicesOnDay(0)]).toEqual([1, 0]);
    expect([...idx.servicesOnDay(2)]).toEqual([1, 1]);
    expect([...idx.servicesOnDay(5)]).toEqual([0, 0]);
    expect(idx.groupOfStop.get(0)).toBe(idx.groupOfStop.get(1));
    expect(idx.groups).toBe(groupStops(pack));
  });

  it("computes groupStops once per pack and afresh for a new pack", () => {
    const first = groupStops(pack);
    expect(groupStops(pack)).toBe(first);
    const swapped: BusPack = { ...pack, stops: pack.stops.map((s) => [...s] as BusPack["stops"][number]) };
    swapped.stops[1][1] = "Athlone West";
    const second = groupStops(swapped);
    expect(second).not.toBe(first);
    expect(second.map((g) => g.name)).toEqual(["Athlone", "Athlone West", "Moate"]);
    expect(first.map((g) => g.name)).toEqual(["Athlone", "Moate"]);
  });

  it("looks up trip stops per pack, so a swap shows the new pack's stops", () => {
    expect(tripStopSchedule(pack, "t1").map((s) => s.stopId)).toEqual(["A1", "B1"]);
    expect(rwSchedule(pack, "t1")).toBe(tripStopSchedule(pack, "t1"));
    expect(tripStops(pack, "t1").map((s) => s.name)).toEqual(["Athlone", "Moate"]);
    expect(tripStops(pack, "t1")).toBe(tripStops(pack, "t1"));

    const swapped: BusPack = { ...pack, trips: [["t1", 0, 0, "Athlone", [[2, 1, 600, 600], [1, 2, 620, 620]]]] };
    expect(tripStopSchedule(swapped, "t1").map((s) => s.stopId)).toEqual(["B1", "A2"]);
    expect(tripStops(swapped, "t1").map((s) => s.name)).toEqual(["Moate", "Athlone"]);
    expect(tripStopSchedule(swapped, "t2")).toEqual([]);
    expect(tripStopSchedule(pack, "t2")).toHaveLength(2);
  });
});
