// RTL: Live Island states/priority, compact ↔ expanded, edge pill, reduced motion (#242–#245,
// #155/#156) and the ride timeline (#161, #163–#165, #168, #169, #191).
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { media } from "./setup";
import { islandState, LiveIsland, promptText, type IslandRide } from "../src/components/LiveIsland";
import { RideTimeline, showsBand, TARGET_MIN_PX, type TimelineStop } from "../src/components/RideTimeline";
import { resetFlags, setFlag } from "../src/lib/flags";
import { DEFAULT_ALERT_RULE, type AlertRule } from "../src/state/rideStore";

beforeEach(() => {
  localStorage.clear();
  resetFlags();
  setFlag("island", true);
});
afterEach(() => vi.useRealTimers());

const ride: IslandRide = { route: "A1", nextStop: "Dublin Rd", stopsAway: 2, etaMin: 7, speedKmh: 38, delayTrend: [2, 2, 3, 1], trendLabel: "Gaining 1 min", radiusM: 45 };
const prompt = { tripId: "T1", route: "A1", dest: "TUS", onAccept: vi.fn(), onDismiss: vi.fn() };
const countdown = { route: "466", minutes: 12 };
const alert = { title: "Get ready", body: "1 stop to TUS" };

const island = () => document.querySelector(".live-island") as HTMLElement | null;

describe("Live Island state table (#243)", () => {
  it.each([
    [{}, "hidden"],
    [{ countdown }, "countdown"],
    [{ countdown, prompt }, "prompt"],
    [{ countdown, prompt, ride }, "riding"],
    [{ countdown, prompt, ride, alert }, "alert"],
    [{ alert }, "alert"],
  ] as const)("%o → %s", (props, expected) => {
    expect(islandState(props)).toBe(expected);
    render(<LiveIsland {...props} />);
    if (expected === "hidden") expect(island()).toBeNull();
    else expect(island()).toHaveAttribute("data-state", expected);
  });

  it("catches flashes 600 ms over riding but never over an alert", () => {
    vi.useFakeTimers();
    const { rerender } = render(<LiveIsland ride={ride} />);
    rerender(<LiveIsland ride={ride} catches={{ label: "466 connection caught", at: 1 }} />);
    expect(island()).toHaveAttribute("data-state", "catches");
    expect(screen.getByText("466 connection caught")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(600));
    expect(island()).toHaveAttribute("data-state", "riding");
    expect(islandState({ alert }, true)).toBe("alert");
  });

  it("hidden when the island flag is off", () => {
    setFlag("island", false);
    render(<LiveIsland ride={ride} />);
    expect(island()).toBeNull();
  });

  it("alert sits still under the status bar", () => {
    render(<LiveIsland alert={alert} />);
    expect(island()).toHaveAttribute("data-state", "alert");
    expect(island()!.style.bottom).toBe("calc(var(--sab) + var(--tabbar) + 8px)");
    expect(island()).toHaveClass("docked");
    expect(document.querySelector("style")!.textContent).not.toContain("infinite"); // nothing moves at rest
    expect(screen.getByText("Get ready")).toBeInTheDocument();
  });

  it("on the map sits below the search capsule (#244)", () => {
    render(<LiveIsland ride={ride} onMap />);
    expect(island()!.style.top).toContain("--search-capsule-h");
  });
});

describe("ride prompt (#155, #156)", () => {
  it("one tap starts the ride; dismiss does not", () => {
    const onAccept = vi.fn();
    const onDismiss = vi.fn();
    render(<LiveIsland prompt={{ ...prompt, onAccept, onDismiss }} />);
    expect(screen.getByText("On the A1 to TUS? Tap to ride")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Not on this bus" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onAccept).not.toHaveBeenCalled();
    fireEvent.click(island()!);
    expect(onAccept).toHaveBeenCalledTimes(1);
  });

  it("reversed direction offers the opposite trip", () => {
    expect(promptText({ route: "A1", dest: "Athlone Town", reversed: true })).toBe("Other way? On the A1 to Athlone Town? Tap to ride");
  });
});

describe("compact ↔ expanded (#242)", () => {
  it("toggles on tap, showing speed, sparkline, next stop and ±radius", () => {
    render(<LiveIsland ride={ride} />);
    const el = island()!;
    expect(el).toHaveAttribute("aria-expanded", "false");
    expect(el.style.height).toBe("36px");
    expect(screen.getByText("A1")).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Time to stop" })).toBeInTheDocument();
    expect(screen.queryByTestId("island-expanded")).toBeNull();
    fireEvent.click(el);
    expect(el).toHaveAttribute("aria-expanded", "true");
    const exp = screen.getByTestId("island-expanded");
    expect(within(exp).getByText("38 km/h")).toBeInTheDocument();
    expect(within(exp).getByText("Dublin Rd")).toBeInTheDocument();
    expect(within(exp).getByText("±45 m")).toBeInTheDocument();
    expect(within(exp).getByRole("img", { name: /Delay trend/ })).toBeInTheDocument();
    fireEvent.click(el);
    expect(el).toHaveAttribute("aria-expanded", "false");
  });

  it("resizes instantly under reduced motion", () => {
    media.setReducedMotion(true);
    render(<LiveIsland ride={ride} />);
    fireEvent.click(island()!);
    expect(island()!.style.height).toBe("104px");
  });
});

describe("edge pill while panning (#245)", () => {
  it("minimises while moving and restores 600 ms after", () => {
    vi.useFakeTimers();
    const { rerender } = render(<LiveIsland ride={ride} onMap mapMoving />);
    expect(island()).toHaveAttribute("data-edge", "true");
    expect(island()!.style.width).toBe("14px");
    rerender(<LiveIsland ride={ride} onMap mapMoving={false} />);
    act(() => vi.advanceTimersByTime(599));
    expect(island()).toHaveAttribute("data-edge", "true");
    act(() => vi.advanceTimersByTime(1));
    expect(island()).toHaveAttribute("data-edge", "false");
  });

  it("tap restores immediately", () => {
    render(<LiveIsland ride={ride} onMap mapMoving />);
    fireEvent.click(island()!);
    expect(island()).toHaveAttribute("data-edge", "false");
  });

  it("restores instantly under reduced motion", () => {
    media.setReducedMotion(true);
    const { rerender } = render(<LiveIsland ride={ride} onMap mapMoving />);
    expect(island()).toHaveAttribute("data-edge", "true");
    rerender(<LiveIsland ride={ride} onMap mapMoving={false} />);
    expect(island()).toHaveAttribute("data-edge", "false");
  });
});

// ---- Ride timeline -----------------------------------------------------------------

const NOW = Date.UTC(2026, 11, 10, 8, 0);
const min = (m: number) => NOW + m * 60_000;
const stops: TimelineStop[] = [
  { seq: 9, name: "Golden Island", etaMs: min(-2), passed: true },
  { seq: 10, name: "Dublin Rd", etaMs: min(2), p10Ms: min(1), p90Ms: min(4) },
  {
    seq: 11,
    name: "Athlone Station",
    etaMs: min(5),
    p10Ms: min(4),
    p90Ms: min(7),
    confidence: "high",
    links: [{ id: "L1", kind: "train", label: "Dublin 08:20", delayMin: 3, catchChance: 0.82, onOpen: vi.fn() }],
  },
  { seq: 12, name: "TUS", etaMs: min(9), p10Ms: min(8), p90Ms: min(12), confidence: "medium" },
];

function renderTimeline(over: Partial<Parameters<typeof RideTimeline>[0]> = {}) {
  const onAlertRuleChange = vi.fn<(p: Partial<AlertRule>) => void>();
  const onEndRide = vi.fn();
  const utils = render(
    <RideTimeline
      stops={stops}
      alightSeq={12}
      position={1.4}
      delayTrend={[1, 2, 2, 3]}
      trendLabel="Losing 1 min"
      alertRule={DEFAULT_ALERT_RULE}
      onAlertRuleChange={onAlertRuleChange}
      onEndRide={onEndRide}
      nowMs={NOW}
      defaultExpanded
      {...over}
    />,
  );
  return { ...utils, onAlertRuleChange, onEndRide };
}

describe("RideTimeline (#161, #163, #165)", () => {
  it("bands only on the alight stop and linked stops", () => {
    renderTimeline();
    const bandSeqs = [...document.querySelectorAll(".ride-band")].map((b) => b.closest("li")!.getAttribute("data-seq"));
    expect(bandSeqs).toEqual(["11", "12"]);
    expect(showsBand(stops[1], 12)).toBe(false);
    expect(screen.getByRole("img", { name: "Likely 8 to 12 min, medium confidence" })).toBeInTheDocument();
  });

  it("rail, node, current stop and line icons (no emoji)", () => {
    renderTimeline();
    expect(document.querySelector(".ride-rail .ride-node")).not.toBeNull();
    expect(document.querySelector('[aria-current="step"]')).toHaveAttribute("data-seq", "10");
    expect(document.querySelectorAll(".ride-stop svg.icon").length).toBeGreaterThanOrEqual(4);
    expect(document.body.textContent).not.toMatch(/\p{Extended_Pictographic}/u);
  });

  it("live link pills show delay + catch % and open on tap", () => {
    renderTimeline();
    const pill = screen.getByRole("button", { name: "Dublin 08:20, 3 min late, 82% catch" });
    expect(pill).toHaveAttribute("data-tone", "good");
    fireEvent.click(pill);
    expect(stops[2].links![0].onOpen).toHaveBeenCalled();
  });

  it("delay trend sparkline and label", () => {
    renderTimeline();
    expect(screen.getByRole("img", { name: /Delay trend: rising/ })).toBeInTheDocument();
    expect(screen.getByText("Losing 1 min")).toBeInTheDocument();
  });
});

describe("thumb-zone sheet (#164)", () => {
  it("collapsed summary holds next stop, stops to alight, ETA, alert rule and End ride with ≥ 56 px targets", () => {
    const { onEndRide } = renderTimeline({ defaultExpanded: false });
    expect(document.querySelector(".ride-stops")).toBeNull();
    const summary = screen.getByTestId("ride-summary");
    expect(within(summary).getByText("Dublin Rd")).toBeInTheDocument();
    expect(summary.querySelector(".ride-to-alight")!.textContent).toMatch(/2.*stops to TUS · 08:09/);
    const end = within(summary).getByRole("button", { name: /End ride/ });
    const more = within(summary).getByRole("button", { name: /All stops/ });
    for (const b of [end, more]) expect(parseInt(b.style.minHeight)).toBeGreaterThanOrEqual(TARGET_MIN_PX);
    fireEvent.click(end);
    expect(onEndRide).toHaveBeenCalled();
    fireEvent.click(more);
    expect(document.querySelector(".ride-stops")).not.toBeNull();
  });
});

describe("alert rules (#168)", () => {
  it("1/2/3 stops before or at alight, plus toggles", () => {
    const { onAlertRuleChange } = renderTimeline();
    const group = screen.getByRole("radiogroup", { name: "Alert me" });
    expect(within(group).getAllByRole("radio").map((r) => r.textContent)).toEqual(["1 stop", "2 stops", "3 stops", "At stop"]);
    expect(within(group).getByRole("radio", { name: "1 stop" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(within(group).getByRole("radio", { name: "3 stops" }));
    expect(onAlertRuleChange).toHaveBeenLastCalledWith({ kind: "stops_before", stopsBefore: 3 });
    fireEvent.click(within(group).getByRole("radio", { name: "At stop" }));
    expect(onAlertRuleChange).toHaveBeenLastCalledWith({ kind: "at_alight" });
    fireEvent.click(screen.getByRole("checkbox", { name: "Sound" }));
    expect(onAlertRuleChange).toHaveBeenLastCalledWith({ sound: true });
    fireEvent.click(screen.getByRole("checkbox", { name: "Vibrate" }));
    expect(onAlertRuleChange).toHaveBeenLastCalledWith({ haptic: false });
  });
});

describe("FGS banner (#169) and live regions (#191)", () => {
  it("shows the banner when the service is unavailable", () => {
    renderTimeline({ fgsUnavailable: true });
    expect(screen.getByText("Alerts only while the app is open")).toBeInTheDocument();
  });

  it("no banner by default", () => {
    renderTimeline();
    expect(screen.queryByText("Alerts only while the app is open")).toBeNull();
  });

  it("polite next stop throttled to 30 s; assertive only for alerts", () => {
    vi.useFakeTimers({ now: NOW });
    const { rerender } = renderTimeline();
    const polite = screen.getByTestId("ride-polite");
    const assertive = screen.getByTestId("ride-assertive");
    expect(polite).toHaveAttribute("aria-live", "polite");
    expect(assertive).toHaveAttribute("aria-live", "assertive");
    expect(polite.textContent).toBe("Next stop Dublin Rd");
    expect(assertive.textContent).toBe("");
    const moved = stops.map((s) => (s.seq === 10 ? { ...s, passed: true } : s));
    const props = {
      alightSeq: 12,
      position: 2,
      alertRule: DEFAULT_ALERT_RULE,
      onAlertRuleChange: () => undefined,
      onEndRide: () => undefined,
      nowMs: NOW,
    };
    rerender(<RideTimeline {...props} stops={moved} />);
    expect(polite.textContent).toBe("Next stop Dublin Rd");
    act(() => vi.advanceTimersByTime(29_000));
    expect(polite.textContent).toBe("Next stop Dublin Rd");
    act(() => vi.advanceTimersByTime(1_000));
    expect(polite.textContent).toBe("Next stop Athlone Station");
    rerender(<RideTimeline {...props} stops={moved} alert={{ title: "Get ready", body: "1 stop to TUS" }} />);
    expect(assertive.textContent).toBe("Get ready. 1 stop to TUS");
  });
});
