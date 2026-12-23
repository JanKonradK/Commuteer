// The offline train timetable, the route list, two-line departures and boarding rules.
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { DayBreak, DepartureRow } from "../src/components/DepartureRow";
import busJson from "../src/data/bus-pack.json";
import railJson from "../src/data/rail-pack.json";
import type { BusPack } from "../src/lib/buses";
import type { Prediction } from "../src/lib/predict";
import { raptorArriveBy, raptorPlan } from "../src/lib/raptor";
import { isRailPack, type RailPack, scheduledTrainTrips, stationGroup, trainDepartures } from "../src/lib/railTimetable";
import { nextDepartures, routeCatalog, routeDay } from "../src/lib/routeCatalog";
import { RoutesView } from "../src/views/RoutesView";
import { mergeTrains } from "../src/views/TrainView";
import { miniPack, STOP } from "./fixtures/miniPack";

const bus = busJson as unknown as BusPack;
const rail = railJson as unknown as RailPack;
/** 08:00 the day after the pack starts, so it is always inside the calendar. */
const start = (p: BusPack) => {
  const [y, m, d] = p.start.split("-").map(Number);
  return new Date(y, m - 1, d + 1, 8, 0);
};
const NOW = start(rail);

describe("offline train timetable", () => {
  const ath = stationGroup(rail, { code: "ATLNE", name: "Athlone", codes: ["ATLNE"] })!;
  const heu = stationGroup(rail, { code: "HSTON", name: "Dublin Heuston", codes: ["HSTON"] })!;

  it("finds stations by name and lists the whole day's trains", () => {
    expect(isRailPack(rail)).toBe(true);
    expect(ath.name).toMatch(/Athlone/);
    expect(heu.name).toMatch(/Heuston/);
    const day = trainDepartures(rail, ath, heu, NOW);
    expect(day.length).toBeGreaterThan(5);
    for (const t of day) {
      expect(t.code).toMatch(/^[A-Z]\d+/);
      expect(t.arriveS - t.departS).toBeGreaterThan(3600);
    }
  });

  it("adds scheduled trains to the planner, except those already live", () => {
    const from = NOW.getTime();
    const all = scheduledTrainTrips(rail, from, from + 2 * 3_600_000);
    expect(all.length).toBeGreaterThan(10);
    const skip = new Set([all[0].label]);
    expect(scheduledTrainTrips(rail, from, from + 2 * 3_600_000, skip).some((t) => skip.has(t.label))).toBe(false);
  });

  it("lays live trains over the timetable without doubling them", () => {
    const [a, b] = trainDepartures(rail, ath, heu, NOW);
    const hhmm = (s: number) => `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}`;
    const live = (code: string, s: number) => ({ train: { code, schDepart: hhmm(s), expDepart: hhmm(s), lateMin: 0 } }) as unknown as Prediction;
    const rows = mergeTrains([a, b], [live(a.code, a.departS), live("Z999", b.departS), live("X1", a.departS - 1200)], 8 * 3600);
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => !!r.live)).toEqual([true, true, true]);
    expect(rows[0].timetable).toBeUndefined();
  });
});

describe("route list", () => {
  it("groups Athlone's town buses and lists the rest", () => {
    const by = new Map(routeCatalog(bus).map((r) => [r.name, r]));
    expect(by.get("A1")?.area).toBe("town");
    expect(by.get("A2")?.area).toBe("town");
    expect(by.get("466")?.area).toBe("athlone");
    expect(routeCatalog(bus).length).toBeGreaterThan(40);
  });

  it("lists each rail line once", () => {
    const names = routeCatalog(rail).map((r) => r.name);
    expect(names).toContain("Dublin – Galway");
    expect(names).not.toContain("Galway – Dublin");
    expect(new Set(names).size).toBe(names.length);
  });

  it("gives each day's trips in order, and the next time from now", () => {
    const a1 = routeCatalog(bus).find((r) => r.name === "A1")!;
    const dirs = routeDay(bus, a1, start(bus).getTime());
    expect(dirs.length).toBeGreaterThan(0);
    for (const d of dirs) {
      const t = d.trips.map((x) => x.trip[4][0][3]);
      expect(t).toEqual([...t].sort((x, y) => x - y));
    }
    expect(nextDepartures(bus, start(bus).getTime()).get(a1.key)).toBeGreaterThanOrEqual(8 * 3600);
  });

  it("searches by stop and opens a route's stops", () => {
    render(<RoutesView pack={bus} mode="bus" />);
    expect(screen.getByRole("heading", { name: /^Athlone town/ })).toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "ballymahon" } });
    fireEvent.click(screen.getByLabelText("Route 466").closest("button")!);
    expect(screen.getByRole("button", { name: "All routes" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Tomorrow" })).toBeInTheDocument();
  });
});

describe("departure rows", () => {
  it("opens the detail on tap", () => {
    render(<ul><DepartureRow departS={3600} arriveS={7200} nowS={3000} label="A">more</DepartureRow></ul>);
    expect(screen.queryByText("more")).toBeNull();
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("more")).toBeInTheDocument();
  });
  it("marks tomorrow once", () => {
    render(<ul><DayBreak s={80_000} /><DayBreak s={90_000} prevS={80_000} /><DayBreak s={95_000} prevS={90_000} /></ul>);
    expect(screen.getAllByText("Tomorrow")).toHaveLength(1);
  });
});

describe("stops where you can't get on or off", () => {
  const pt = (i: number) => ({ name: miniPack.stops[i][1], lat: miniPack.stops[i][2], lon: miniPack.stops[i][3] });
  /** Every call at `stop` marked: 1 = no getting on, 2 = no getting off. */
  const ruled = (stop: number, rule: number): BusPack => ({
    ...miniPack,
    trips: miniPack.trips.map((t) => [t[0], t[1], t[2], t[3], t[4].map((c) => (c[0] === stop ? [c[0], c[1], c[2], c[3], c[4] ?? null, rule] : c)), ...t.slice(5)] as BusPack["trips"][number]),
  });
  const q = (h: number, m: number) => ({ from: pt(STOP.irishtown), to: pt(STOP.longford), at: new Date(2026, 9, 27, h, m), maxWalkM: 400 });
  const rides = (js: { legs: { kind: string }[] }[]) => js.filter((j) => j.legs.some((l) => l.kind !== "walk")).length;

  it("applies to leave-at and arrive-by plans", () => {
    const leave = (p: BusPack) => rides(raptorPlan(p, q(7, 0)));
    const arrive = (p: BusPack) => rides(raptorArriveBy(p, q(9, 0), new Date(2026, 9, 27, 6, 0).getTime()));
    expect(leave(miniPack)).toBeGreaterThan(0);
    expect(arrive(miniPack)).toBeGreaterThan(0);
    for (const p of [ruled(STOP.irishtown, 1), ruled(STOP.longford, 2)]) {
      expect(leave(p)).toBe(0);
      expect(arrive(p)).toBe(0);
    }
  });
});
