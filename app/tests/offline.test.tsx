// #076: with no network at all, the app still shows the offline timetable on every tab,
// and nothing spins forever.
import { fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../src/App";

const TIME = /\d{2}:\d{2}/;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 23, 8, 0) });
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function open(tab: string, extra: Record<string, string> = {}) {
  localStorage.setItem("tab", JSON.stringify(tab));
  for (const [k, v] of Object.entries(extra)) localStorage.setItem(k, JSON.stringify(v));
  return render(<App />).container;
}

const settled = (c: HTMLElement) =>
  waitFor(
    () => {
      expect(c.textContent).not.toMatch(/Loading/);
      expect(c.querySelector("[aria-busy='true']")).toBeNull();
    },
    { timeout: 8000 },
  );

describe("#076 offline", () => {
  it("Commute plans from the timetable", async () => {
    const c = open("commute");
    await waitFor(() => expect(c.textContent).toMatch(TIME), { timeout: 8000 });
    expect(c.textContent).toMatch(/Live bus times unavailable/);
    await settled(c);
  }, 15000);

  it("Timetables: buses come from the pack", async () => {
    const c = open("timetables", { timetableMode: "bus" });
    await waitFor(() => expect(c.textContent).toMatch(TIME), { timeout: 8000 });
    await settled(c);
  }, 15000);

  it("Timetables: trains come from the timetable too", async () => {
    const c = open("timetables", { timetableMode: "train" });
    await waitFor(() => expect(c.textContent).toMatch(TIME), { timeout: 8000 });
    await settled(c);
  }, 15000);

  it("Map draws timetable buses", async () => {
    const c = open("map");
    fireEvent.click(await waitFor(() => within(c).getByLabelText("Map layers")));
    await waitFor(() => expect(c.textContent).toMatch(/\d+ buses from the timetable/), { timeout: 8000 });
    await settled(c);
  }, 15000);
});
