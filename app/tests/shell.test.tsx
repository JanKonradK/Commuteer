// App shell (#064, #067, #070, #071).
import { act, render, renderHook, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlannedJourney } from "../src/lib/planner";
import { useAutoRefresh } from "../src/ui";
import { mergeRetimed, trainLateChip } from "../src/views/MapView";

describe("#071 useAutoRefresh", () => {
  it("keeps the last data while refreshing and clears it on a new resetKey", async () => {
    let resolve!: (s: string) => void;
    let calls = 0;
    const load = () => {
      calls++;
      return calls === 1 ? Promise.resolve("first") : new Promise<string>((r) => (resolve = r));
    };
    const { result, rerender } = renderHook(({ dep, key }) => useAutoRefresh(load, [dep], 60_000, key), {
      initialProps: { dep: "a", key: "route-1" },
    });
    await act(async () => {});
    expect(result.current.data).toBe("first");
    await act(async () => void result.current.refresh());
    expect(result.current.data).toBe("first");
    expect(result.current.refreshing).toBe(true);
    await act(async () => resolve("second"));
    expect(result.current.data).toBe("second");
    expect(result.current.refreshing).toBe(false);
    // Same resetKey, new deps: data stays on screen.
    rerender({ dep: "b", key: "route-1" });
    expect(result.current.data).toBe("second");
    // New resetKey: old route's data is cleared.
    rerender({ dep: "c", key: "route-2" });
    expect(result.current.data).toBeNull();
    await act(async () => resolve("third"));
  });
});

describe("#067 mergeRetimed", () => {
  const j = (id: string, n = 0) => ({ id, durationMin: n }) as unknown as PlannedJourney;
  it("keeps the shown order, updates in place, drops vanished, appends new", () => {
    const out = mergeRetimed([j("a"), j("b"), j("c")], [j("c", 9), j("d"), j("a", 7)]);
    expect(out.map((x) => x.id)).toEqual(["a", "c", "d"]);
    expect(out[0].durationMin).toBe(7);
  });
});

describe("#070 trainLateChip", () => {
  it("labels and tones lateness", () => {
    expect(trainLateChip(0)).toEqual({ text: "On time", tone: "good" });
    expect(trainLateChip(-2)).toEqual({ text: "2 min early", tone: "good" });
    expect(trainLateChip(3)).toEqual({ text: "+3 min late", tone: "ok" });
    expect(trainLateChip(8).tone).toBe("bad");
  });
});

describe("#064 the map survives a tab switch", () => {
  afterEach(() => {
    vi.doUnmock("../src/views/MapView");
    vi.resetModules();
  });

  it("stays mounted, hidden and inert, on other tabs", async () => {
    let mounts = 0;
    vi.resetModules();
    vi.doMock("../src/views/MapView", async (orig) => {
      const { useEffect } = await import("react");
      return {
        ...(await orig<object>()),
        MapView: ({ active }: { active: boolean }) => {
          useEffect(() => void mounts++, []);
          return <div data-testid="map">{active ? "active" : "paused"}</div>;
        },
      };
    });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    localStorage.setItem("tab", JSON.stringify("map"));
    const { default: App } = await import("../src/App");
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByTestId("map")).toHaveTextContent("active");
    await user.click(screen.getByRole("button", { name: /Settings/i }));
    const host = screen.getByTestId("map").closest(".map-host")!;
    expect(host).toHaveAttribute("hidden");
    expect(host.hasAttribute("inert")).toBe(true);
    expect(screen.getByTestId("map")).toHaveTextContent("paused");
    await user.click(screen.getByRole("button", { name: /Map/i }));
    expect(host).not.toHaveAttribute("hidden");
    expect(mounts).toBe(1);
    vi.unstubAllGlobals();
    localStorage.clear();
  });
});

describe("ride bar", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("shows the ride above the tab bar on other tabs, not on the map", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    localStorage.setItem("tab", JSON.stringify("settings"));
    const { default: App } = await import("../src/App");
    const { setIslandExtras } = await import("../src/state/rideStore");
    render(<App />);
    act(() => setIslandExtras({ live: { tripId: "t1", route: "A2", nextStop: "Kilmartin Ctr", stopsAway: 9, etaMs: Date.now() + 12 * 60_000 } }));
    const bar = document.querySelector(".live-island.docked");
    expect(bar).toHaveTextContent("to Kilmartin Ctr");
    expect(bar!.querySelector('[data-route="A2"]')).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Map" }));
    expect(document.querySelector(".live-island")).toBeNull();
  });
});
