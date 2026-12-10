// M5 planner UI: TimePicker (#202), WalkSteps (#209), JourneySteps (#210-#212, #228, #229),
// RouteTimetable (#220) and saved places / recents (#213, #214).

import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { useEffect, useState } from "react";
import { atDayMinutes, stepMinutes, TimePicker } from "../src/components/TimePicker";
import realPackJson from "../src/data/bus-pack.json";
import type { BusBands } from "../src/lib/busOdds";
import type { BusPack } from "../src/lib/buses";
import type { PlanWhen } from "../src/lib/plannerClient";
import type { Place } from "../src/lib/places";
import { raptorPlan } from "../src/lib/raptor";
import {
  addRecentPlace,
  addRecentRoute,
  MAX_RECENT_PLACES,
  MAX_RECENT_ROUTES,
  recentPlaces,
  recentRoutes,
  removeSavedPlace,
  savedPlaces,
  savePlace,
  subscribeSavedPlaces,
} from "../src/lib/savedPlaces";
import { dublinParts } from "../src/lib/serviceClock";
import { JourneySteps, legReliability, transferText } from "../src/map/JourneySteps";
import { formatDistance, parseOsrmSteps, WalkSteps } from "../src/map/WalkSteps";
import { RouteTimetable, timingGrid } from "../src/views/RouteTimetable";
import { miniPack, STOP } from "./fixtures/miniPack";

const realPack = realPackJson as unknown as BusPack;
const stopPt = (i: number) => ({ name: miniPack.stops[i][1], lat: miniPack.stops[i][2], lon: miniPack.stops[i][3] });
const place = (id: string, name: string, lat = 53.42, lon = -7.94): Place => ({ id, name, subtitle: "", kind: "poi", lat, lon });

beforeEach(() => localStorage.clear());

describe("#202 TimePicker", () => {
  const NOW = new Date(2026, 10, 3, 8, 2, 30).getTime(); // Tue 3 Nov 2026 08:02:30 Dublin

  function Harness({ onWhen }: { onWhen: (w: PlanWhen) => void }) {
    const [when, setWhen] = useState<PlanWhen>({ mode: "now", atMs: NOW });
    return (
      <TimePicker
        now={NOW}
        value={when}
        onChange={(w) => {
          setWhen(w);
          onWhen(w);
        }}
      />
    );
  }

  it("rounds to 5-minute steps in Dublin time", () => {
    expect(stepMinutes(NOW)).toBe(8 * 60 + 5);
    const ms = atDayMinutes("2026-11-03", 17 * 60 + 35);
    expect(dublinParts(ms)).toMatchObject({ hour: 17, minute: 35, day: 3 });
    // Across the October DST change the wall clock still reads what was picked.
    expect(dublinParts(atDayMinutes("2026-10-25", 9 * 60))).toMatchObject({ hour: 9, minute: 0 });
  });

  it("Leave now / Depart at / Arrive by, day and 5-min steps emit {mode, atMs}", () => {
    const onWhen = vi.fn();
    render(<Harness onWhen={onWhen} />);
    const when = screen.getByRole("radiogroup", { name: "When" });
    expect(within(when).getByRole("radio", { name: "Leave now" })).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByRole("radiogroup", { name: "Day" })).toBeNull();

    fireEvent.click(within(when).getByRole("radio", { name: "Depart at" }));
    let w: PlanWhen = onWhen.mock.lastCall![0];
    expect(w.mode).toBe("depart");
    expect(dublinParts(w.atMs)).toMatchObject({ hour: 8, minute: 5, day: 3 });

    fireEvent.change(screen.getByLabelText("Depart at"), { target: { value: String(17 * 60 + 30) } });
    w = onWhen.mock.lastCall![0];
    expect(dublinParts(w.atMs)).toMatchObject({ hour: 17, minute: 30 });

    fireEvent.click(screen.getByRole("button", { name: "5 minutes later" }));
    expect(dublinParts(onWhen.mock.lastCall![0].atMs)).toMatchObject({ hour: 17, minute: 35 });

    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Day" })).getByRole("radio", { name: "Tomorrow" }));
    w = onWhen.mock.lastCall![0];
    expect(dublinParts(w.atMs)).toMatchObject({ day: 4, hour: 17, minute: 35 });

    fireEvent.click(within(when).getByRole("radio", { name: "Arrive by" }));
    w = onWhen.mock.lastCall![0];
    expect(w.mode).toBe("arrive");
    expect(dublinParts(w.atMs)).toMatchObject({ day: 4, hour: 17, minute: 35 });
    expect(screen.getByLabelText("Arrive by")).toBeInTheDocument();

    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Day" })).getByRole("radio", { name: "Date" }));
    expect(screen.getByLabelText("Date")).toHaveAttribute("type", "date");
  });
});

describe("#209 WalkSteps", () => {
  const osrm = {
    code: "Ok",
    routes: [
      {
        legs: [
          {
            steps: [
              { distance: 42.4, duration: 30, name: "Dublin Gate St", maneuver: { type: "depart", modifier: "left" } },
              { distance: 118.6, duration: 85, name: "Church St", maneuver: { type: "turn", modifier: "left" } },
              { distance: 60, duration: 43, name: "", maneuver: { type: "turn", modifier: "slight right" } },
              { distance: 1240, duration: 900, name: "Dublin Rd", maneuver: { type: "roundabout", modifier: "straight", exit: 2 } },
              { distance: 0, duration: 0, name: "Dublin Rd", maneuver: { type: "arrive" } },
            ],
          },
        ],
      },
    ],
  };

  it("parses OSRM steps into instructions", () => {
    const steps = parseOsrmSteps(osrm);
    expect(steps.map((s) => s.instruction)).toEqual([
      "Start on Dublin Gate St",
      "Left onto Church St",
      "Slight right",
      "At the roundabout, take exit 2 onto Dublin Rd",
      "Arrive at your destination",
    ]);
    expect(parseOsrmSteps({})).toEqual([]);
    expect(formatDistance(118.6)).toBe("120 m");
    expect(formatDistance(1240)).toBe("1.2 km");
  });

  it('renders "Left onto Church St · 120 m" with a maneuver icon', () => {
    render(<WalkSteps steps={parseOsrmSteps(osrm)} />);
    const list = screen.getByRole("list", { name: "Walking directions" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(5);
    expect(items[1]).toHaveTextContent("Left onto Church St · 120 m");
    expect(items[1]).toHaveAttribute("data-maneuver", "left");
    expect(items[1].querySelector("svg")).not.toBeNull();
    expect(items[4]).toHaveTextContent("Arrive at your destination");
    expect(items[4]).not.toHaveTextContent("·");
  });
});

describe("#210-#212, #228, #229 JourneySteps", () => {
  const journey = () =>
    raptorPlan(miniPack, { from: stopPt(STOP.irishtown), to: stopPt(STOP.longford), at: new Date(2026, 9, 27, 7, 0), maxWalkM: 400 }).find(
      (j) => j.legs.filter((l) => l.kind !== "walk").map((l) => l.label).join(">") === "A1>466",
    )!;
  const bands: BusBands = {
    format: "test", generated: "", days: 1, rows: 1, probs: [0.1, 0.5, 0.9], routes: {},
    buckets: [{ maxLeadMin: null, live: [-2, 1, 8], timetable: [-2, 1, 8], n: 10 }],
  };

  it("shows a transfer card with spare time and catch chance (#210)", () => {
    const j = journey();
    const [a1, r466] = j.legs.filter((l) => l.kind !== "walk");
    expect(transferText(a1, r466, null, 0.92)).toBe("Alight Athlone Stn → board 466 towards Longford · 10 min spare · 92%");
    const walk = { ...a1, kind: "walk" as const, label: "Walk", departS: a1.arriveS, arriveS: a1.arriveS + 90, walkM: 90 };
    expect(transferText(a1, { ...r466, fromName: "Stop B" }, walk, 0.92)).toBe(
      "Alight Athlone Stn → walk 90 m to Stop B → board 466 towards Longford · 8 min spare · 92%",
    );

    render(<JourneySteps legs={j.legs} pack={miniPack} transferChances={[0.92]} fallback={j.fallback} now={new Date(2026, 9, 27, 7, 0).getTime()} />);
    const steps = screen.getByRole("list", { name: "Journey steps" });
    expect(within(steps).getByText("Alight Athlone Stn → board 466 towards Longford · 10 min spare · 92%")).toBeInTheDocument();
    // #229: the fallback sits on the transfer it protects.
    expect(screen.getByRole("note")).toHaveTextContent("If you miss it: next 466 at 12:40");
  });

  it("collapses intermediate stops with their times (#211)", () => {
    render(<JourneySteps legs={journey().legs} pack={miniPack} />);
    const toggle = screen.getByRole("button", { name: /2 stops/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("list", { name: "Stops on A1" })).toBeNull();
    fireEvent.click(toggle);
    const stops = screen.getByRole("list", { name: "Stops on A1" });
    const rows = within(stops).getAllByRole("listitem");
    expect(rows.map((r) => r.textContent)).toEqual(["Retreat Rd07:13", "Golden Island07:20"]);
    fireEvent.click(toggle);
    expect(screen.queryByRole("list", { name: "Stops on A1" })).toBeNull();
  });

  it("shows live times next to scheduled ones when a leg is live", () => {
    const legs = journey().legs.map((l) => (l.label === "A1" ? { ...l, live: true, delayS: 180 } : l));
    render(<JourneySteps legs={legs} pack={miniPack} />);
    fireEvent.click(screen.getByRole("button", { name: /2 stops/ }));
    expect(screen.getByLabelText("scheduled 07:13")).toBeInTheDocument();
    expect(screen.getByLabelText("live 07:16")).toBeInTheDocument();
  });

  it("opens the boarding stop's board on tap (#212)", () => {
    const onOpenStop = vi.fn();
    render(<JourneySteps legs={journey().legs} pack={miniPack} onOpenStop={onOpenStop} />);
    fireEvent.click(screen.getByRole("button", { name: "Departures at Athlone Stn" }));
    const [leg, key] = onOpenStop.mock.lastCall!;
    expect(leg.label).toBe("466");
    expect(key).toBe("MP0001"); // the Athlone Stn group (both poles)
    fireEvent.click(screen.getByRole("button", { name: "Departures at Irishtown" }));
    expect(onOpenStop.mock.lastCall![1]).toBe("MP0005");
  });

  it("badges each bus leg with its on-time chance (#228)", () => {
    const j = journey();
    const now = new Date(2026, 9, 27, 7, 0).getTime();
    const a1 = j.legs.find((l) => l.label === "A1")!;
    const rel = legReliability(bands, a1, now)!;
    expect(rel.label).toMatch(/^On time \d+% \(A1, this hour\)$/);
    // P(-1 < delay <= 5) on [-2, 1, 8] at p10/p50/p90 = 0.729 - 0.233.
    expect(rel.pct).toBe(50);
    expect(legReliability(null, a1, now)).toBeNull();
    expect(legReliability(bands, { ...a1, kind: "walk" }, now)).toBeNull();
    render(<JourneySteps legs={j.legs} pack={miniPack} bands={bands} now={now} />);
    expect(screen.getByText(rel.label)).toBeInTheDocument();
    expect(screen.getAllByText(/^On time \d+%/)).toHaveLength(2);
  });

  it("uses no emoji", () => {
    const { container } = render(<JourneySteps legs={journey().legs} pack={miniPack} bands={bands} fallback={journey().fallback} />);
    expect(container.textContent).not.toMatch(/\p{Extended_Pictographic}/u);
  });
});

describe("#220 RouteTimetable", () => {
  const NOW = new Date(2026, 10, 3, 8, 0).getTime(); // Tue 3 Nov 2026 08:00

  it("builds A1/A2 grids per direction for the next 2 h at the four timing points", () => {
    const tables = timingGrid(realPack, NOW);
    expect(new Set(tables.map((t) => t.route))).toEqual(new Set(["A1", "A2"]));
    expect(tables.length).toBeGreaterThanOrEqual(4);
    for (const t of tables) {
      expect(t.rows.length).toBeGreaterThan(0);
      expect(t.columns.map((c) => c.label)).toEqual(expect.arrayContaining(["Station"]));
      for (const r of t.rows) {
        const inWindow = r.times.some((s) => s !== null && s >= 8 * 3600 && s <= 10 * 3600);
        expect(inWindow).toBe(true);
      }
    }
    const labels = new Set(tables.flatMap((t) => t.columns.map((c) => c.label)));
    for (const l of ["Station", "Golden Island", "TUS", "Bellanamullia"]) expect(labels.has(l)).toBe(true);
  });

  it("renders tables and overlays live delays", () => {
    const [first] = timingGrid(realPack, NOW);
    const trip = first.rows[0].tripId;
    render(<RouteTimetable pack={realPack} now={NOW} live={{ [trip]: 240 }} />);
    expect(screen.getAllByRole("region").length).toBeGreaterThanOrEqual(4);
    const row = document.querySelector(`tr[data-trip="${trip}"]`)!;
    expect(row).not.toBeNull();
    const live = row.querySelectorAll('td[data-live="true"]');
    expect(live.length).toBeGreaterThan(0);
    expect(live[0].textContent).toMatch(/\+4$/);
    expect(screen.getAllByRole("columnheader", { name: "Station" }).length).toBeGreaterThan(0);
  });

  it("says so when nothing runs", () => {
    render(<RouteTimetable pack={miniPack} now={NOW} routes={["X9"]} />);
    expect(screen.getByText("No A1 or A2 departures in the next 2 hours.")).toBeInTheDocument();
  });
});

describe("#213/#214 saved places and recents", () => {
  function Chips() {
    const [list, setList] = useState(savedPlaces());
    useEffect(() => subscribeSavedPlaces(() => setList(savedPlaces())), []);
    return (
      <ul aria-label="Saved places">
        {list.map((p) => (
          <li key={p.id}>{p.label}</li>
        ))}
      </ul>
    );
  }

  it("offers TUS and Station presets; saving Home adds a chip", () => {
    render(<Chips />);
    const chips = () => within(screen.getByRole("list", { name: "Saved places" })).getAllByRole("listitem").map((li) => li.textContent);
    expect(chips()).toEqual(["TUS", "Station"]);
    act(() => {
      savePlace(place("addr:1", "12 Main St"), "home");
    });
    expect(chips()).toEqual(["Home", "TUS", "Station"]);
    act(() => {
      savePlace(place("addr:2", "Office"), "work");
      savePlace(place("poi:gym", "Gym"), "custom", { label: "Gym", icon: "pin" });
    });
    expect(chips()).toEqual(["Home", "Work", "TUS", "Station", "Gym"]);
    // Re-saving a slot replaces it; custom places can be removed.
    act(() => {
      savePlace(place("addr:3", "New flat"), "home");
      removeSavedPlace("custom:poi:gym");
    });
    expect(chips()).toEqual(["Home", "Work", "TUS", "Station"]);
    expect(savedPlaces()[0].place.name).toBe("New flat");
    // Persisted.
    expect(JSON.parse(localStorage.getItem("saved-places-v1")!)).toHaveLength(2);
  });

  it("keeps the last 8 places and 5 routes, newest first, deduplicated", () => {
    for (let i = 0; i < 12; i++) addRecentPlace(place(`p${i}`, `Place ${i}`));
    addRecentPlace(place("p5", "Place 5"));
    addRecentPlace({ ...place("gps", "My location"), kind: "gps" });
    const ps = recentPlaces();
    expect(ps).toHaveLength(MAX_RECENT_PLACES);
    expect(ps[0].id).toBe("p5");
    expect(ps.filter((p) => p.id === "p5")).toHaveLength(1);
    expect(ps.some((p) => p.kind === "gps")).toBe(false);

    for (let i = 0; i < 7; i++) addRecentRoute(place(`a${i}`, "A"), place(`b${i}`, "B"), i);
    addRecentRoute(place("a3", "A"), place("b3", "B"), 99);
    const rs = recentRoutes();
    expect(rs).toHaveLength(MAX_RECENT_ROUTES);
    expect(rs[0]).toMatchObject({ id: "a3>b3", atMs: 99 });
    expect(new Set(rs.map((r) => r.id)).size).toBe(MAX_RECENT_ROUTES);
  });
});
