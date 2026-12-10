// M3 motion core & map primitives: spring (#232), reduced motion (#233), frame loop (#234),
// Odometer (#235–#236), Ring (#237), BottomSheet (#238–#240), Sparkline (#265),
// SegmentedControl (#289), Toast (#179), polyline (#106), tiles (#118–#119), tile cache (#120)
// and rail geometry (#125).
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import L from "leaflet";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BottomSheet, contentOwnsGesture, releaseVelocity, resolveSnap, rubberBand, snapHeights, stepSnap } from "../src/components/BottomSheet";
import { changedDigits, changeMode, numericValue, Odometer, rollDirection } from "../src/components/Odometer";
import { dashOffset, Ring, ringGeometry } from "../src/components/Ring";
import { nextEnabled, PILL_BASE_PX, SegmentedControl } from "../src/components/SegmentedControl";
import { Sparkline, sparklinePoints, sparklineSummary } from "../src/components/Sparkline";
import { isDismissSwipe, Toast } from "../src/components/Toast";
import railLines from "../src/data/rail-lines.json";
import {
  decodePolyline,
  encodePolyline,
  haversineM,
  pointAtDistance,
  polylineLengthM,
  projectPointToPolyline,
  slicePolyline,
  type LatLon,
} from "../src/lib/polyline";
import { expiresAt, shouldCacheTile, TileCache, createCachedTileLayer, tileBounds, type IndexStore } from "../src/map/tileCache";
import {
  CARTO_ATTRIBUTION,
  CARTO_DARK_URL,
  createBaseLayer,
  OSM_URL,
  TILE_ERROR_LIMIT,
  TILES_CARTO_CLASS,
  TILES_INVERT_CLASS,
  TileErrorCounter,
  tileLayerOptions,
} from "../src/map/tiles";
import { frameLoopStats, onFrameEnd, resetFrameLoop, setFrameLoopPaused, subscribeFrame } from "../src/motion/frameLoop";
import {
  animate,
  criticalDamping,
  sampleSpringLinear,
  simulateSpring,
  SpringValue,
  SPRINGS,
  springDurationMs,
} from "../src/motion/spring";
import { isReducedMotion, setReducedMotionOverride, useReducedMotion } from "../src/motion/useReducedMotion";
import { media, observers } from "./setup";

beforeEach(() => {
  resetFrameLoop();
  localStorage.clear();
  document.documentElement.classList.remove("lowfx");
});

afterEach(() => {
  vi.useRealTimers();
  resetFrameLoop();
});

/** Advance fake timers (and so rAF frames) inside act. */
function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

// ---- #232 spring ------------------------------------------------------------------

describe("spring (#232)", () => {
  it("has the three presets", () => {
    expect(SPRINGS.snappy).toEqual({ stiffness: 420, damping: 38 });
    expect(SPRINGS.gentle).toEqual({ stiffness: 170, damping: 26 });
    expect(SPRINGS.bouncy).toEqual({ stiffness: 300, damping: 20 });
  });

  it("critically damped settles with zero overshoot", () => {
    const { xs, restS } = simulateSpring(0, 100, { stiffness: 420, damping: criticalDamping(420) });
    expect(Math.max(...xs)).toBeLessThanOrEqual(100 + 1e-9);
    expect(xs.at(-1)).toBe(100);
    expect(restS).toBeLessThan(2);
  });

  it("bouncy overshoots < 12% and settles < 700 ms", () => {
    const { xs } = simulateSpring(0, 1, "bouncy");
    const peak = Math.max(...xs);
    expect(peak).toBeGreaterThan(1);
    expect(peak - 1).toBeLessThan(0.12);
    // Settled = within 1% of the travel for good (one sample per 1/120 s substep).
    const lastOutside = xs.reduce((acc, x, i) => (Math.abs(x - 1) > 0.01 ? i : acc), 0);
    expect((lastOutside / 120) * 1000).toBeLessThan(700);
  });

  it("rests only when |x − target| < 0.01 and |v| < 0.01", () => {
    const { restS } = simulateSpring(0, 1, "snappy");
    expect(restS).toBeGreaterThan(0.1);
    expect(restS).toBeLessThan(1.5);
  });

  it("samples a 24-point CSS linear() easing for --ease-spring (#231)", () => {
    const token = sampleSpringLinear(300, 30, 24);
    expect(token).toMatch(/^linear\(0, .+, 1\)$/);
    expect(token.slice(7, -1).split(", ")).toHaveLength(24);
    // Deterministic: the committed token can be compared to a fresh sample.
    expect(sampleSpringLinear(300, 30, 24)).toBe(token);
    expect(springDurationMs(300, 30)).toBeGreaterThan(200);
  });

  it("animate() runs on the frame loop, ends at the target and stops the loop", () => {
    vi.useFakeTimers();
    const frames: [number, boolean][] = [];
    animate(0, 100, "snappy", (x, _v, done) => frames.push([x, done]), { reducedMotion: false });
    vi.advanceTimersByTime(3000);
    expect(frames.length).toBeGreaterThan(5);
    expect(frames.at(-1)).toEqual([100, true]);
    expect(frames.filter(([, d]) => d)).toHaveLength(1);
    expect(frameLoopStats()).toMatchObject({ subscribers: 0, running: false });
  });

  it("cancel() stops further frames", () => {
    vi.useFakeTimers();
    const onFrame = vi.fn();
    const cancel = animate(0, 100, "gentle", onFrame, { reducedMotion: false });
    vi.advanceTimersByTime(50);
    const n = onFrame.mock.calls.length;
    cancel();
    vi.advanceTimersByTime(500);
    expect(onFrame.mock.calls.length).toBe(n);
  });

  it("reduced motion resolves in a single frame at the target", () => {
    vi.useFakeTimers();
    media.setReducedMotion(true);
    const onFrame = vi.fn();
    animate(0, 100, "bouncy", onFrame);
    vi.advanceTimersByTime(200);
    expect(onFrame).toHaveBeenCalledTimes(1);
    expect(onFrame).toHaveBeenCalledWith(100, 0, true);
  });

  it("SpringValue retargets keeping velocity and jump() is immediate", () => {
    vi.useFakeTimers();
    const seen: number[] = [];
    const s = new SpringValue(0, "snappy", (x) => seen.push(x));
    s.to(100, { reducedMotion: false });
    vi.advanceTimersByTime(64);
    expect(s.velocity).toBeGreaterThan(0);
    s.to(50, { reducedMotion: false });
    vi.advanceTimersByTime(2000);
    expect(s.value).toBe(50);
    s.jump(7);
    expect(s.value).toBe(7);
    expect(seen.at(-1)).toBe(7);
  });
});

// ---- #234 frame loop --------------------------------------------------------------

describe("frame loop (#234)", () => {
  it("one rAF callback per frame for many subscribers, none when idle", () => {
    vi.useFakeTimers();
    const raf = vi.spyOn(globalThis, "requestAnimationFrame");
    let a = 0;
    let b = 0;
    subscribeFrame(() => ++a < 5);
    subscribeFrame(() => ++b < 3);
    vi.advanceTimersByTime(16 * 10);
    expect(a).toBe(5);
    expect(b).toBe(3);
    // 5 frames ran, so at most one request per frame (+ none after rest).
    expect(raf.mock.calls.length).toBe(5);
    expect(frameLoopStats().running).toBe(false);
    raf.mockRestore();
  });

  it("passes dt and now, and flushes end-of-frame batches once", () => {
    vi.useFakeTimers();
    const dts: number[] = [];
    subscribeFrame((dt) => {
      dts.push(dt);
      return dts.length < 3;
    });
    const batched = vi.fn();
    onFrameEnd(batched);
    vi.advanceTimersByTime(100);
    expect(dts).toHaveLength(3);
    dts.forEach((dt) => expect(dt).toBeGreaterThan(0));
    expect(batched).toHaveBeenCalledTimes(1);
  });

  it("pauses when the map tab is inactive and resumes", () => {
    vi.useFakeTimers();
    let n = 0;
    subscribeFrame(() => {
      n++;
    });
    vi.advanceTimersByTime(48);
    const before = n;
    setFrameLoopPaused(true);
    vi.advanceTimersByTime(500);
    expect(n).toBe(before);
    expect(frameLoopStats()).toMatchObject({ paused: true, running: false, subscribers: 1 });
    setFrameLoopPaused(false);
    vi.advanceTimersByTime(48);
    expect(n).toBeGreaterThan(before);
  });

  it("pauses while the document is hidden", () => {
    vi.useFakeTimers();
    let n = 0;
    subscribeFrame(() => {
      n++;
    });
    vi.advanceTimersByTime(32);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    const before = n;
    vi.advanceTimersByTime(500);
    expect(n).toBe(before);
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(32);
    expect(n).toBeGreaterThan(before);
    hidden.mockRestore();
  });
});

// ---- #233 reduced motion ----------------------------------------------------------

describe("useReducedMotion (#233)", () => {
  it("follows the OS preference and re-renders on change", () => {
    const { result } = renderHook(() => useReducedMotion());
    expect(result.current).toBe(false);
    act(() => media.setReducedMotion(true));
    expect(result.current).toBe(true);
    act(() => media.setReducedMotion(false));
    expect(result.current).toBe(false);
  });

  it("honours the Settings override", () => {
    const { result } = renderHook(() => useReducedMotion());
    act(() => setReducedMotionOverride(true));
    expect(result.current).toBe(true);
    expect(localStorage.getItem("reduced-motion")).toBe("true");
    act(() => setReducedMotionOverride(false));
    expect(result.current).toBe(false);
  });

  it("honours html.lowfx", async () => {
    const { result } = renderHook(() => useReducedMotion());
    act(() => document.documentElement.classList.add("lowfx"));
    await waitFor(() => expect(result.current).toBe(true));
    expect(isReducedMotion()).toBe(true);
  });

  it("unsubscribes from matchMedia on unmount", () => {
    const { unmount } = renderHook(() => useReducedMotion());
    expect(media.listenerCount()).toBeGreaterThan(0);
    unmount();
    expect(media.listenerCount()).toBe(0);
  });
});

// ---- #235–#236 Odometer ------------------------------------------------------------

describe("Odometer (#235, #236)", () => {
  it("parses values and decides the change mode", () => {
    expect(numericValue("1:05")).toBe(65);
    expect(numericValue("−3")).toBe(-3);
    expect(numericValue("45%")).toBe(45);
    expect(changedDigits("12", "45")).toBe(2);
    expect(changedDigits("1234", "5678")).toBe(4);
    expect(changeMode("12", "11", false)).toBe("roll");
    expect(changeMode("12", "12", false)).toBe("none");
    expect(changeMode("12", "45", false)).toBe("fade");
    expect(changeMode("1000", "1003", false, 5, 3)).toBe("roll");
    expect(changeMode("1234", "1235", false, 1e9, 0)).toBe("fade");
    expect(changeMode("12", "11", true)).toBe("instant");
    expect(rollDirection("12", "11")).toBe("down");
    expect(rollDirection("9", "10")).toBe("up");
  });

  it("aria-label holds the full value, with a true minus sign", () => {
    const { rerender } = render(<Odometer value="12:05" />);
    expect(screen.getByLabelText("12:05")).toBeInTheDocument();
    rerender(<Odometer value={-3} />);
    expect(screen.getByLabelText("−3")).toBeInTheDocument();
    rerender(<Odometer value="45%" />);
    const el = screen.getByLabelText("45%");
    expect(el.textContent).toContain("%");
    expect(el.style.fontVariantNumeric).toBe("tabular-nums");
  });

  it("12→11 rolls down, 12→12 does not move, 12→45 cross-fades", () => {
    vi.useFakeTimers();
    const { rerender, container } = render(<Odometer value={12} />);
    const root = () => container.querySelector(".odometer") as HTMLElement;
    const strips = () => [...container.querySelectorAll<HTMLElement>(".odo-strip")];
    expect(strips().map((s) => s.style.transform)).toEqual(["translateY(-11em)", "translateY(-12em)"]);

    rerender(<Odometer value={11} />);
    expect(root().dataset.motion).toBe("roll");
    advance(1500);
    // Units digit settled on 1 in the middle copy (index 11): rolled down from 12.
    expect(strips()[1].style.transform).toBe("translateY(-11em)");
    expect(strips()[1].dataset.digit).toBe("1");

    const before = strips().map((s) => s.style.transform);
    rerender(<Odometer value={11} />);
    expect(root().dataset.motion).toBe("none");
    advance(500);
    expect(strips().map((s) => s.style.transform)).toEqual(before);

    rerender(<Odometer value={45} />);
    expect(root().dataset.motion).toBe("fade");
    expect(container.querySelector(".odo-out")?.textContent).toBe("11");
    advance(1500);
    expect(screen.getByLabelText("45")).toBeInTheDocument();
  });

  it("rolls each digit with a 30 ms stagger in the value's direction", () => {
    vi.useFakeTimers();
    const { rerender, container } = render(<Odometer value="10" />);
    const y = (i: number) => Number(/-?[\d.]+/.exec(container.querySelectorAll<HTMLElement>(".odo-strip")[i].style.transform)![0]);
    rerender(<Odometer value="09" />);
    // Tens (order 0) starts at once; units (order 1) waits 30 ms.
    advance(16);
    expect(y(0)).toBeGreaterThan(-11);
    expect(y(0)).toBeLessThan(-10);
    expect(y(1)).toBe(-10);
    // Countdown 10 → 09: units 0 → 9 rolls *down* (index 10 → 9), never up through 1…8.
    const units: number[] = [];
    for (let i = 0; i < 60; i++) {
      advance(16);
      units.push(y(1));
    }
    // (−19 is the at-rest re-centre jump, not travel.)
    expect(Math.min(...units.filter((v) => v !== -19))).toBeGreaterThanOrEqual(-10.0001);
    expect(units.some((v) => v > -10 && v < -9)).toBe(true);
    advance(1500);
    // At rest both strips re-centre on the middle copy: 0 → index 10, 9 → index 19.
    expect(y(0)).toBe(-10);
    expect(y(1)).toBe(-19);
  });

  it("reduced motion: instant, no transform transition", () => {
    media.setReducedMotion(true);
    const { rerender, container } = render(<Odometer value={12} />);
    rerender(<Odometer value={11} />);
    const root = container.querySelector(".odometer") as HTMLElement;
    expect(root.dataset.motion).toBe("instant");
    const strips = [...container.querySelectorAll<HTMLElement>(".odo-strip")];
    strips.forEach((s) => expect(s.style.transition).toBe("none"));
    expect(strips[1].style.transform).toBe("translateY(-11em)");
  });
});

// ---- #237 Ring --------------------------------------------------------------------

describe("Ring (#237)", () => {
  it("value prop drives aria-valuenow and springs the dash offset", () => {
    vi.useFakeTimers();
    const { rerender, container } = render(<Ring value={40} label="Catch chance" />);
    const bar = screen.getByRole("progressbar", { name: "Catch chance" });
    expect(bar).toHaveAttribute("aria-valuenow", "40");
    expect(bar).toHaveAttribute("aria-valuemin", "0");
    expect(bar).toHaveAttribute("aria-valuemax", "100");
    const arc = container.querySelector(".ring-arc")!;
    const { c } = ringGeometry(40, 4);
    expect(Number(arc.getAttribute("stroke-dashoffset"))).toBeCloseTo(dashOffset(40, c), 1);
    rerender(<Ring value={82} label="Catch chance" />);
    expect(bar).toHaveAttribute("aria-valuenow", "82");
    advance(16 * 3);
    const mid = Number(arc.getAttribute("stroke-dashoffset"));
    expect(mid).toBeLessThan(dashOffset(40, c));
    advance(2000);
    expect(Number(arc.getAttribute("stroke-dashoffset"))).toBeCloseTo(dashOffset(82, c), 1);
  });

  it("clamps out-of-range values", () => {
    render(<Ring value={140} label="x" />);
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "100");
  });
});

// ---- #238–#240 BottomSheet ----------------------------------------------------------

describe("BottomSheet (#238–#240)", () => {
  const H = { collapsed: 96, half: 400, expanded: 760 };

  it("snap function projects pos + v·0.2 to the nearest snap", () => {
    expect(snapHeights(1000)).toEqual({ collapsed: 96, half: 460, expanded: 880 });
    expect(resolveSnap(380, 0, H)).toBe("half");
    expect(resolveSnap(380, 2000, H)).toBe("expanded"); // 380 + 400 = 780
    expect(resolveSnap(380, -1500, H)).toBe("collapsed"); // 380 − 300 = 80
    expect(resolveSnap(600, 0, H)).toBe("expanded");
    expect(resolveSnap(200, 0, H)).toBe("collapsed");
  });

  it("rubber-bands ×0.55 past the ends", () => {
    expect(rubberBand(860, 96, 760)).toBeCloseTo(760 + 55);
    expect(rubberBand(0, 96, 760)).toBeCloseTo(96 - 52.8);
    expect(rubberBand(500, 96, 760)).toBe(500);
  });

  it("velocity uses only the last 100 ms", () => {
    const samples = [
      { t: 0, h: 0 },
      { t: 900, h: 100 },
      { t: 950, h: 150 },
      { t: 1000, h: 200 },
    ];
    expect(releaseVelocity(samples, 1000)).toBeCloseTo(1000); // (200 − 100) px over 100 ms; t=0 ignored
    expect(releaseVelocity([{ t: 0, h: 0 }], 10)).toBe(0);
  });

  it("hands the gesture to scrolled content when expanded", () => {
    expect(contentOwnsGesture("expanded", 40, 30)).toBe(true);
    expect(contentOwnsGesture("expanded", 0, -30)).toBe(true);
    expect(contentOwnsGesture("expanded", 0, 30)).toBe(false);
    expect(contentOwnsGesture("half", 40, 30)).toBe(false);
    expect(stepSnap("expanded", 1)).toBe("expanded");
    expect(stepSnap("collapsed", -1)).toBe("collapsed");
  });

  it("is a labelled region with a handle button; arrows change the snap", () => {
    vi.useFakeTimers();
    const onSnap = vi.fn();
    render(
      <BottomSheet title="Departures" heights={H} onSnapChange={onSnap}>
        <p>content</p>
      </BottomSheet>,
    );
    const region = screen.getByRole("region", { name: "Departures" });
    expect(screen.getByRole("heading", { name: "Departures" })).toBeInTheDocument();
    const handle = screen.getByRole("button", { name: "Resize panel" });
    expect(handle).toHaveAttribute("aria-expanded", "false");
    expect(handle.style.touchAction).toBe("none");
    expect(region.dataset.snap).toBe("collapsed");

    fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(region.dataset.snap).toBe("half");
    expect(handle).toHaveAttribute("aria-expanded", "true");
    expect(onSnap).toHaveBeenLastCalledWith("half", 400);
    fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(region.dataset.snap).toBe("expanded");
    advance(2000);
    expect(region.style.transform).toBe("translate3d(0, 0.0px, 0)");
    fireEvent.keyDown(handle, { key: "ArrowDown" });
    fireEvent.keyDown(handle, { key: "ArrowDown" });
    expect(region.dataset.snap).toBe("collapsed");
    advance(2000);
    expect(region.style.transform).toBe(`translate3d(0, ${(760 - 96).toFixed(1)}px, 0)`);
  });

  it("a drag on the handle reports drag activity and snaps by fling", () => {
    vi.useFakeTimers();
    const onDrag = vi.fn();
    render(<BottomSheet title="Sheet" heights={H} onDragActiveChange={onDrag} />);
    const region = screen.getByRole("region");
    const handle = screen.getByRole("button", { name: "Resize panel" });
    fireEvent.pointerDown(handle, { pointerId: 1, clientY: 700, button: 0, pointerType: "touch", timeStamp: 0 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 690, pointerType: "touch", timeStamp: 10 });
    expect(onDrag).toHaveBeenLastCalledWith(true);
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 400, pointerType: "touch", timeStamp: 40 });
    // While dragging the sheet follows the finger: 96 + 300 px.
    expect(region.dataset.height).toBe("396");
    fireEvent.pointerUp(handle, { pointerId: 1, clientY: 400, pointerType: "touch", timeStamp: 50 });
    expect(onDrag).toHaveBeenLastCalledWith(false);
    expect(["half", "expanded"]).toContain(region.dataset.snap);
  });

  it("follows a controlled snap", () => {
    const { rerender } = render(<BottomSheet title="S" heights={H} snap="half" />);
    expect(screen.getByRole("region").dataset.snap).toBe("half");
    rerender(<BottomSheet title="S" heights={H} snap="expanded" />);
    expect(screen.getByRole("region").dataset.snap).toBe("expanded");
  });
});

// ---- #265 Sparkline ---------------------------------------------------------------

describe("Sparkline (#265)", () => {
  it("is a 64×18 image with a summary label and a last-value dot", () => {
    const { container } = render(<Sparkline values={[2, 4, 3, 8]} label="Delay trend" format={(v) => `${v} min`} />);
    const img = screen.getByRole("img", { name: "Delay trend: rising, now 8 min, range 2 min to 8 min" });
    expect(img).toHaveAttribute("width", "64");
    expect(img).toHaveAttribute("height", "18");
    expect(container.querySelectorAll("polyline")).toHaveLength(1);
    const dot = container.querySelector(".sparkline-dot")!;
    expect(Number(dot.getAttribute("cx"))).toBe(62);
    expect(Number(dot.getAttribute("cy"))).toBe(2); // max value at the top
    expect(container.querySelector("line, text")).toBeNull(); // no axes
  });

  it("handles flat, single and empty series", () => {
    expect(sparklinePoints([5, 5], 64, 18).every(([, y]) => y === 9)).toBe(true);
    expect(sparklineSummary("Speed", [])).toBe("Speed: no data");
    expect(sparklineSummary("Speed", [30])).toBe("Speed: 30");
    expect(sparklineSummary("Speed", [30, 20])).toMatch(/falling/);
  });
});

// ---- #289 SegmentedControl ----------------------------------------------------------

describe("SegmentedControl (#289)", () => {
  const OPTIONS = [
    { value: "now", label: "Leave now" },
    { value: "depart", label: "Depart at" },
    { value: "arrive", label: "Arrive by" },
  ] as const;

  function Harness() {
    const [v, setV] = useState<"now" | "depart" | "arrive">("now");
    return <SegmentedControl options={OPTIONS} value={v} onChange={setV} label="When" />;
  }

  it("radio semantics with roving focus and arrow keys", () => {
    render(<Harness />);
    expect(screen.getByRole("radiogroup", { name: "When" })).toBeInTheDocument();
    const radios = screen.getAllByRole("radio");
    expect(radios[0]).toHaveAttribute("aria-checked", "true");
    expect(radios[0]).toHaveAttribute("tabindex", "0");
    expect(radios[1]).toHaveAttribute("tabindex", "-1");
    fireEvent.keyDown(radios[0], { key: "ArrowRight" });
    expect(radios[1]).toHaveAttribute("aria-checked", "true");
    expect(document.activeElement).toBe(radios[1]);
    fireEvent.keyDown(radios[1], { key: "End" });
    expect(radios[2]).toHaveAttribute("aria-checked", "true");
    fireEvent.keyDown(radios[2], { key: "ArrowRight" }); // wraps
    expect(radios[0]).toHaveAttribute("aria-checked", "true");
    fireEvent.keyDown(radios[0], { key: "ArrowLeft" });
    expect(radios[2]).toHaveAttribute("aria-checked", "true");
    fireEvent.click(radios[1]);
    expect(radios[1]).toHaveAttribute("aria-checked", "true");
  });

  it("skips disabled options", () => {
    expect(nextEnabled([{ value: "a" }, { value: "b", disabled: true }, { value: "c" }].map((o) => ({ label: o.value, ...o })), 0, 1)).toBe(2);
  });

  it("measures the active item and springs the pill with translateX/scaleX", () => {
    vi.useFakeTimers();
    const widths = [80, 120, 100];
    const lefts = [0, 80, 200];
    const ow = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      const i = [...(this.parentElement?.querySelectorAll(".seg-item") ?? [])].indexOf(this);
      return i >= 0 ? widths[i] : 300;
    });
    const ol = vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(function (this: HTMLElement) {
      const i = [...(this.parentElement?.querySelectorAll(".seg-item") ?? [])].indexOf(this);
      return i >= 0 ? lefts[i] : 0;
    });
    const { container } = render(<Harness />);
    const pill = container.querySelector<HTMLElement>(".seg-pill")!;
    expect(pill.style.transform).toBe(`translateX(0.00px) scaleX(${(80 / PILL_BASE_PX).toFixed(4)})`);
    fireEvent.click(screen.getAllByRole("radio")[2]);
    advance(16 * 2);
    expect(pill.style.transform).not.toBe(`translateX(200.00px) scaleX(1.0000)`);
    advance(2000);
    expect(pill.style.transform).toBe("translateX(200.00px) scaleX(1.0000)");
    // A resize re-measures without animating.
    widths[2] = 150;
    act(() => observers.resize());
    expect(pill.style.transform).toBe("translateX(200.00px) scaleX(1.5000)");
    ow.mockRestore();
    ol.mockRestore();
  });
});

// ---- #179 Toast ----------------------------------------------------------------------

describe("Toast (#179)", () => {
  it("shows a message with Undo; the action dismisses once", () => {
    vi.useFakeTimers();
    const onAction = vi.fn();
    const onDismiss = vi.fn();
    render(<Toast message="Ride ended" actionLabel="Undo" onAction={onAction} onDismiss={onDismiss} />);
    expect(screen.getByRole("status")).toHaveTextContent("Ride ended");
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledWith("action");
    advance(6000);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("springs up from below and auto-dismisses after 5 s with a countdown bar", () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    const { container } = render(<Toast message="Saved" onDismiss={onDismiss} />);
    const toast = screen.getByRole("status");
    expect(toast.style.transform).toBe("translate3d(0.0px, 96.0px, 0)");
    advance(1500);
    expect(toast.style.transform).toBe("translate3d(0.0px, 0.0px, 0)");
    const bar = container.querySelector<HTMLElement>(".toast-countdown")!;
    expect(bar.style.transform).toBe("scaleX(0)");
    expect(bar.style.transition).toContain("linear");
    expect(onDismiss).not.toHaveBeenCalled();
    advance(3600);
    expect(onDismiss).toHaveBeenCalledWith("timeout");
  });

  it("swipe dismisses; a short drag springs back", () => {
    vi.useFakeTimers();
    expect(isDismissSwipe(100, 400)).toBe(true);
    expect(isDismissSwipe(30, 30)).toBe(true);
    expect(isDismissSwipe(20, 400)).toBe(false);
    const onDismiss = vi.fn();
    render(<Toast message="Hi" onDismiss={onDismiss} />);
    const toast = screen.getByRole("status");
    fireEvent.pointerDown(toast, { pointerId: 1, clientX: 100, timeStamp: 0 });
    fireEvent.pointerMove(toast, { pointerId: 1, clientX: 110, timeStamp: 200 });
    fireEvent.pointerUp(toast, { pointerId: 1, clientX: 110, timeStamp: 400 });
    advance(100);
    expect(onDismiss).not.toHaveBeenCalled();
    fireEvent.pointerDown(toast, { pointerId: 2, clientX: 100, timeStamp: 500 });
    fireEvent.pointerMove(toast, { pointerId: 2, clientX: 220, timeStamp: 600 });
    fireEvent.pointerUp(toast, { pointerId: 2, clientX: 220, timeStamp: 650 });
    advance(400);
    expect(onDismiss).toHaveBeenCalledWith("swipe");
  });

  it("reduced motion: appears in place", () => {
    media.setReducedMotion(true);
    render(<Toast message="Hi" onDismiss={() => {}} />);
    expect(screen.getByRole("status").style.transform).toBe("translate3d(0.0px, 0.0px, 0)");
  });
});

// ---- #106 polyline -----------------------------------------------------------------------

describe("polyline (#106)", () => {
  const GOOGLE: LatLon[] = [
    [38.5, -120.2],
    [40.7, -120.95],
    [43.252, -126.453],
  ];

  it("decodes and encodes Google's reference polyline", () => {
    expect(encodePolyline(GOOGLE)).toBe("_p~iF~ps|U_ulLnnqC_mqNvxq`@");
    expect(decodePolyline("_p~iF~ps|U_ulLnnqC_mqNvxq`@")).toEqual(GOOGLE);
    expect(decodePolyline("")).toEqual([]);
    expect(() => decodePolyline("_p~iF~ps|")).toThrow();
  });

  it("round-trips within 1e-5", () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const pts: LatLon[] = Array.from({ length: 200 }, () => [53 + rnd(), -9 + rnd() * 3]);
    const back = decodePolyline(encodePolyline(pts));
    expect(back).toHaveLength(pts.length);
    back.forEach(([la, lo], i) => {
      expect(Math.abs(la - pts[i][0])).toBeLessThanOrEqual(1e-5);
      expect(Math.abs(lo - pts[i][1])).toBeLessThanOrEqual(1e-5);
    });
  });

  const LINE: LatLon[] = [
    [53.4, -7.9],
    [53.4, -7.8],
    [53.5, -7.8],
  ];

  it("measures length", () => {
    const a = haversineM(LINE[0], LINE[1]);
    const b = haversineM(LINE[1], LINE[2]);
    expect(a).toBeCloseTo(6630, -1); // 0.1° of longitude at 53.4° N
    expect(b).toBeCloseTo(11120, -1);
    expect(polylineLengthM(LINE)).toBeCloseTo(a + b, 6);
  });

  it("projects a point onto the line", () => {
    const p = projectPointToPolyline([53.401, -7.85], LINE)!;
    expect(p.segment).toBe(0);
    expect(p.t).toBeCloseTo(0.5, 2);
    expect(p.offsetM).toBeCloseTo(111, -1);
    expect(p.alongM).toBeCloseTo(haversineM(LINE[0], LINE[1]) / 2, -1);
    const q = projectPointToPolyline([53.45, -7.79], LINE)!;
    expect(q.segment).toBe(1);
    expect(projectPointToPolyline([0, 0], [])).toBeNull();
  });

  it("slices between distances and finds points along", () => {
    const total = polylineLengthM(LINE);
    const first = haversineM(LINE[0], LINE[1]);
    const part = slicePolyline(LINE, first - 1000, first + 1000);
    expect(part).toHaveLength(3);
    expect(part[1]).toEqual(LINE[1]);
    expect(polylineLengthM(part)).toBeCloseTo(2000, 0);
    expect(slicePolyline(LINE, -10, total + 10)).toEqual(LINE);
    expect(slicePolyline(LINE, first + 1000, first - 1000)[0]).toEqual(part[2]);
    expect(pointAtDistance(LINE, first)).toEqual(LINE[1]);
    expect(pointAtDistance(LINE, total * 2)).toEqual(LINE[2]);
  });
});

// ---- #118–#119 tiles ------------------------------------------------------------------------

describe("tiles (#118, #119)", () => {
  it("uses CARTO dark_all with attribution and hygiene options", () => {
    expect(CARTO_DARK_URL).toContain("basemaps.cartocdn.com/dark_all/");
    const o = tileLayerOptions("carto", { retina: true, denseScreen: true });
    expect(o).toMatchObject({ updateWhenIdle: true, keepBuffer: 4, maxNativeZoom: 18, detectRetina: false, r: "@2x" });
    expect(o.attribution).toContain("OpenStreetMap");
    expect(o.attribution).toContain("CARTO");
    expect(CARTO_ATTRIBUTION).toMatch(/© |&copy; /);
  });

  it("turns @2x/retina off under lowfx and Save-Data", () => {
    document.documentElement.classList.add("lowfx");
    expect(tileLayerOptions("carto", { denseScreen: true }).r).toBe("");
    expect(tileLayerOptions("osm-invert", { denseScreen: true }).detectRetina).toBe(false);
    document.documentElement.classList.remove("lowfx");
    Object.defineProperty(navigator, "connection", { configurable: true, value: { saveData: true } });
    expect(tileLayerOptions("carto", { denseScreen: true }).r).toBe("");
    Object.defineProperty(navigator, "connection", { configurable: true, value: undefined });
    expect(tileLayerOptions("carto", { denseScreen: true }).r).toBe("@2x");
  });

  it("counts only consecutive errors", () => {
    const trip = vi.fn();
    const c = new TileErrorCounter(5, trip);
    for (let i = 0; i < 4; i++) c.error();
    c.load();
    for (let i = 0; i < 4; i++) c.error();
    expect(trip).not.toHaveBeenCalled();
    c.error();
    c.error();
    expect(trip).toHaveBeenCalledTimes(1);
  });

  it("falls back to OSM + invert class after 5 consecutive tileerrors", () => {
    const div = document.createElement("div");
    document.body.append(div);
    const map = L.map(div, { center: [53.42, -7.94], zoom: 13 });
    const onMode = vi.fn();
    const base = createBaseLayer(L, map, { cache: null, onModeChange: onMode });
    expect(base.mode).toBe("carto");
    expect(base.layer.getAttribution?.()).toContain("CARTO");
    expect(div.classList.contains(TILES_CARTO_CLASS)).toBe(true);
    const carto = base.layer;
    for (let i = 0; i < TILE_ERROR_LIMIT - 1; i++) carto.fire("tileerror");
    carto.fire("tileload");
    for (let i = 0; i < TILE_ERROR_LIMIT - 1; i++) carto.fire("tileerror");
    expect(base.mode).toBe("carto");
    carto.fire("tileerror");
    expect(base.mode).toBe("osm-invert");
    expect(onMode).toHaveBeenCalledWith("osm-invert");
    expect(map.hasLayer(carto)).toBe(false);
    expect((base.layer as unknown as { _url: string })._url).toBe(OSM_URL);
    expect(div.classList.contains(TILES_INVERT_CLASS)).toBe(true);
    expect(div.classList.contains(TILES_CARTO_CLASS)).toBe(false);
    base.destroy();
    map.remove();
    div.remove();
  });

  it("flag off → OSM with invert from the start", () => {
    const div = document.createElement("div");
    document.body.append(div);
    const map = L.map(div, { center: [53.42, -7.94], zoom: 13 });
    const base = createBaseLayer(L, map, { carto: false, cache: null });
    expect(base.mode).toBe("osm-invert");
    expect(div.classList.contains(TILES_INVERT_CLASS)).toBe(true);
    map.remove();
    div.remove();
  });
});

// ---- #120 tile cache ---------------------------------------------------------------------------

class FakeCache {
  store = new Map<string, Response>();
  async match(url: string) {
    return this.store.get(url)?.clone();
  }
  async put(url: string, res: Response) {
    this.store.set(url, res);
  }
  async delete(url: string) {
    return this.store.delete(url);
  }
}

function fakeStorage() {
  const cache = new FakeCache();
  const storage = {
    open: vi.fn(async () => cache),
    delete: vi.fn(async () => true),
  } as unknown as CacheStorage;
  return { cache, storage };
}

function memIndex(initial: Record<string, never> | null = {}): IndexStore & { saved: unknown } {
  const s = {
    saved: initial as unknown,
    load: () => s.saved as ReturnType<IndexStore["load"]>,
    save: (i: unknown) => {
      s.saved = i;
    },
  };
  return s;
}

const tileResponse = (bytes: number, cc = "max-age=3600") =>
  new Response(new Blob([new Uint8Array(bytes)], { type: "image/png" }), { status: 200, headers: { "cache-control": cc, "content-type": "image/png" } });

describe("tile cache (#120)", () => {
  // Athlone centre at z14: x 7830, y 5298.
  const ATHLONE = { z: 14, x: 7830, y: 5298 };

  it("caches only z ≥ 12 inside the Midlands bbox", () => {
    const b = tileBounds(ATHLONE.z, ATHLONE.x, ATHLONE.y);
    expect(b.west).toBeLessThan(-7.93);
    expect(b.east).toBeGreaterThan(-7.95);
    expect(shouldCacheTile(ATHLONE.z, ATHLONE.x, ATHLONE.y)).toBe(true);
    expect(shouldCacheTile(11, 978, 662)).toBe(false);
    expect(shouldCacheTile(14, 8186, 5448)).toBe(false); // London
  });

  it("honours max-age, Expires and no-store", () => {
    expect(expiresAt(new Headers({ "cache-control": "public, max-age=60" }), 1000)).toBe(61_000);
    expect(expiresAt(new Headers({ "cache-control": "no-store" }), 0)).toBeNull();
    expect(expiresAt(new Headers({ expires: "Thu, 01 Jan 1970 00:01:00 GMT" }), 0)).toBe(60_000);
  });

  it("serves a viewed tile from cache, offline after expiry, and evicts LRU past the budget", async () => {
    const { cache, storage } = fakeStorage();
    let now = 0;
    const fetchFn = vi.fn(async () => tileResponse(400));
    const tc = new TileCache({ cacheStorage: storage, fetchFn: fetchFn as unknown as typeof fetch, now: () => now, maxBytes: 1000, indexStore: memIndex() });
    const url = (i: number) => `https://a.basemaps.cartocdn.com/dark_all/14/${7830 + i}/5298.png`;
    const c = (i: number) => ({ ...ATHLONE, x: ATHLONE.x + i });

    expect((await tc.get(url(0), c(0))).size).toBe(400);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    now = 10;
    await tc.get(url(0), c(0));
    expect(fetchFn).toHaveBeenCalledTimes(1); // fresh hit

    // Offline after max-age: the stale copy still renders.
    now = 3_700_000;
    fetchFn.mockRejectedValueOnce(new TypeError("offline"));
    expect((await tc.get(url(0), c(0))).size).toBe(400);

    now = 3_700_100;
    await tc.get(url(1), c(1));
    now = 3_700_200;
    await tc.get(url(0), c(0)); // refreshes recency of 0 (stale → refetched)
    now = 3_700_300;
    await tc.get(url(2), c(2)); // 3 × 400 > 1000 → evict LRU (tile 1)
    expect(tc.totalBytes).toBeLessThanOrEqual(1000);
    expect(tc.has(url(1))).toBe(false);
    expect(tc.has(url(0))).toBe(true);
    expect(cache.store.has(url(1))).toBe(false);
    tc.flush();
  });

  it("does not cache tiles outside the bbox or with no-store", async () => {
    const { cache, storage } = fakeStorage();
    const fetchFn = vi.fn(async () => tileResponse(100, "no-store"));
    const tc = new TileCache({ cacheStorage: storage, fetchFn: fetchFn as unknown as typeof fetch, indexStore: memIndex() });
    await tc.get("https://x/14/8186/5448.png", { z: 14, x: 8186, y: 5448 });
    await tc.get("https://x/14/7830/5298.png", ATHLONE);
    expect(cache.store.size).toBe(0);
    tc.flush();
  });

  it("starts the Cache Storage afresh when its index is missing", async () => {
    const { storage } = fakeStorage();
    const tc = new TileCache({ cacheStorage: storage, fetchFn: (async () => tileResponse(10)) as unknown as typeof fetch, indexStore: memIndex(null) });
    await tc.get("https://x/14/7830/5298.png", ATHLONE);
    expect(storage.delete).toHaveBeenCalledWith("commuteer-tiles-v1");
    tc.flush();
  });

  it("createTile uses an object URL that is revoked on tileunload", async () => {
    const created: string[] = [];
    const revoked: string[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => {
      const u = `blob:tile-${created.length}`;
      created.push(u);
      return u;
    });
    URL.revokeObjectURL = vi.fn((u: string) => void revoked.push(u));
    try {
      const { storage } = fakeStorage();
      const tc = new TileCache({ cacheStorage: storage, fetchFn: (async () => tileResponse(10)) as unknown as typeof fetch, indexStore: memIndex() });
      const layer = createCachedTileLayer(L, "https://t/{z}/{x}/{y}.png", {}, tc) as L.TileLayer & {
        createTile(c: L.Coords, done: L.DoneCallback): HTMLElement;
      };
      const done = vi.fn();
      const coords = Object.assign(L.point(ATHLONE.x, ATHLONE.y), { z: ATHLONE.z }) as L.Coords;
      (layer as unknown as { _getZoomForUrl: () => number })._getZoomForUrl = () => ATHLONE.z;
      const tile = layer.createTile(coords, done) as HTMLImageElement;
      await waitFor(() => expect(created).toHaveLength(1));
      expect(tile.getAttribute("src")).toBe("blob:tile-0");
      layer.fire("tileunload", { tile, coords });
      expect(revoked).toEqual(["blob:tile-0"]);
      tc.flush();
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});

// ---- #125 rail geometry --------------------------------------------------------------------------

describe("rail-lines.json (#125)", () => {
  type Line = { id: string; stations: { name: string; lat: number; lon: number }[]; coords: number[][] };
  const lines = railLines.lines as Line[];
  const byId = (id: string) => lines.find((l) => l.id === id)!;

  it("has the four Midlands lines", () => {
    expect(lines.map((l) => l.id).sort()).toEqual(["athlone-westport", "connolly-longford", "dublin-galway", "manulla-ballina"]);
  });

  it("line lengths match the real railway within ~10%", () => {
    const km = (id: string) => polylineLengthM(byId(id).coords as LatLon[]) / 1000;
    expect(km("dublin-galway")).toBeGreaterThan(190);
    expect(km("dublin-galway")).toBeLessThan(225); // 208.6 km by rail
    expect(km("athlone-westport")).toBeGreaterThan(115);
    expect(km("athlone-westport")).toBeLessThan(150);
    expect(km("manulla-ballina")).toBeGreaterThan(28);
    expect(km("manulla-ballina")).toBeLessThan(40);
    expect(km("connolly-longford")).toBeGreaterThan(105);
    expect(km("connolly-longford")).toBeLessThan(130);
  });

  it("every station lies on its line and Athlone/Manulla join the branches", () => {
    for (const l of lines) {
      for (const s of l.stations) {
        const p = projectPointToPolyline([s.lat, s.lon], l.coords as LatLon[])!;
        expect(p.offsetM, `${l.id} ${s.name}`).toBeLessThan(50);
      }
    }
    const athloneG = byId("dublin-galway").stations.find((s) => s.name === "Athlone")!;
    expect(byId("athlone-westport").coords[0]).toEqual([athloneG.lat, athloneG.lon]);
    const manulla = byId("athlone-westport").stations.find((s) => s.name === "Manulla Junction")!;
    expect(byId("manulla-ballina").coords[0]).toEqual([manulla.lat, manulla.lon]);
  });

  it("stations run in order along the line", () => {
    for (const l of lines) {
      const along = l.stations.map((s) => projectPointToPolyline([s.lat, s.lon], l.coords as LatLon[])!.alongM);
      along.slice(1).forEach((d, i) => expect(d, `${l.id} #${i + 1}`).toBeGreaterThan(along[i]));
    }
  });
});
