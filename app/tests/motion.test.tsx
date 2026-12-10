// #335 Reduced-motion verification: with prefers-reduced-motion: reduce enabled,
// spring, Odometer, BottomSheet, LiveIsland, Toast, SegmentedControl, and BrandLogo
// resolve immediately (1 frame) with no animations or transitions.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrandLogo } from "../src/BrandLogo";
import { BottomSheet } from "../src/components/BottomSheet";
import { LiveIsland } from "../src/components/LiveIsland";
import { Odometer } from "../src/components/Odometer";
import { SegmentedControl } from "../src/components/SegmentedControl";
import { Toast } from "../src/components/Toast";
import { resetFrameLoop } from "../src/motion/frameLoop";
import { animate, SpringValue } from "../src/motion/spring";
import { media } from "./setup";

beforeEach(() => {
  resetFrameLoop();
  document.documentElement.classList.remove("lowfx");
  media.set({ reducedMotion: true });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  resetFrameLoop();
  media.set({ reducedMotion: false });
});

describe("reduced-motion verification (#335)", () => {
  it("spring.animate and SpringValue resolve in a single frame at the target", () => {
    vi.useFakeTimers();
    const frames: [number, number, boolean][] = [];
    animate(0, 100, "bouncy", (x, v, done) => frames.push([x, v, done]));

    vi.advanceTimersByTime(16);
    expect(frames).toEqual([[100, 0, true]]);

    // No further frames fire after settling
    vi.advanceTimersByTime(500);
    expect(frames).toHaveLength(1);

    const updates: [number, boolean][] = [];
    const sv = new SpringValue(10, "snappy", (x, done) => updates.push([x, done]));
    sv.to(250);
    vi.advanceTimersByTime(16);
    expect(updates).toEqual([[250, true]]);
    expect(sv.value).toBe(250);
    expect(sv.animating).toBe(false);
  });

  it("Odometer swaps instantly with no cross-fade layer or transform transition", () => {
    const { container, rerender } = render(<Odometer value={12} />);
    rerender(<Odometer value={45} />);

    const root = container.querySelector(".odometer");
    expect(root).toHaveAttribute("aria-label", "45");
    expect(root).toHaveAttribute("data-motion", "instant");
    expect(container.querySelector(".odo-out")).toBeNull();
    const strips = container.querySelectorAll<HTMLElement>(".odo-strip");
    expect(strips.length).toBe(2);
    for (const s of strips) {
      expect(s.style.transition).toBe("none");
      expect(s.style.willChange).toBe("");
    }
  });

  it("BottomSheet snaps immediately via keyboard without ongoing spring frames", () => {
    const heights = { collapsed: 96, half: 360, expanded: 700 };
    const onSnapChange = vi.fn();
    render(
      <BottomSheet title="Nearby" initialSnap="collapsed" heights={heights} onSnapChange={onSnapChange}>
        <p>Sheet body</p>
      </BottomSheet>,
    );

    const sheet = screen.getByRole("region", { name: "Nearby" });
    expect(sheet).toHaveAttribute("data-height", "96");

    const handle = screen.getByRole("button", { name: "Resize panel" });
    fireEvent.keyDown(handle, { key: "ArrowUp" });

    expect(onSnapChange).toHaveBeenCalledWith("half", 360);
    expect(sheet).toHaveAttribute("data-snap", "half");
    expect(sheet).toHaveAttribute("data-height", "360");
  });

  it("LiveIsland toggles compact/expanded and restores from edge pill instantly", () => {
    const ride = {
      route: "A1",
      nextStop: "Golden Island",
      stopsAway: 2,
      etaMin: 4,
    };
    const { container, rerender } = render(<LiveIsland force ride={ride} mapMoving />);
    const island = container.querySelector<HTMLElement>(".live-island")!;
    expect(island).toHaveAttribute("data-reduced", "true");
    expect(island).toHaveAttribute("data-edge", "true");

    // Pan ends -> restores immediately without waiting 600 ms
    rerender(<LiveIsland force ride={ride} mapMoving={false} />);
    expect(island).toHaveAttribute("data-edge", "false");

    // Click to expand -> height jumps immediately to expanded (104 px)
    fireEvent.click(island);
    expect(island).toHaveAttribute("data-expanded", "true");
    expect(island.style.height).toBe("104px");
  });

  it("Toast mounts at rest with no countdown transition and dismisses swipe immediately", () => {
    const onDismiss = vi.fn();
    const { container } = render(<Toast message="Ride ended" actionLabel="Undo" onDismiss={onDismiss} />);

    const toast = container.querySelector<HTMLElement>(".toast")!;
    expect(toast.style.transform).toBe("translate3d(0.0px, 0.0px, 0)");

    const bar = container.querySelector<HTMLElement>(".toast-countdown")!;
    expect(bar.style.transition).toBe("none");

    // Horizontal swipe >= 80 px dismisses immediately without the 180 ms exit delay
    fireEvent.pointerDown(toast, { pointerId: 1, clientX: 200 });
    fireEvent.pointerMove(toast, { pointerId: 1, clientX: 80 });
    fireEvent.pointerUp(toast, { pointerId: 1, clientX: 80 });
    expect(onDismiss).toHaveBeenCalledWith("swipe");
  });

  it("SegmentedControl jumps the pill indicator immediately without animating", () => {
    const options = [
      { value: "buses", label: "Buses" },
      { value: "trains", label: "Trains" },
    ] as const;
    const onChange = vi.fn();
    const { container, rerender } = render(
      <SegmentedControl options={options} value="buses" onChange={onChange} label="Mode" />,
    );

    const radios = screen.getAllByRole("radio");
    Object.defineProperty(radios[0], "offsetLeft", { configurable: true, value: 0 });
    Object.defineProperty(radios[0], "offsetWidth", { configurable: true, value: 80 });
    Object.defineProperty(radios[1], "offsetLeft", { configurable: true, value: 80 });
    Object.defineProperty(radios[1], "offsetWidth", { configurable: true, value: 90 });

    rerender(<SegmentedControl options={options} value="trains" onChange={onChange} label="Mode" />);

    const pill = container.querySelector<HTMLElement>(".seg-pill")!;
    expect(pill).toHaveAttribute("data-index", "1");
    expect(pill.style.transform).toBe("translateX(80.00px) scaleX(0.9000)");
  });

  it("BrandLogo omits the motion-only pulse ring under reduced motion", () => {
    const { container, rerender } = render(<BrandLogo size={48} variant="mark" pulse />);
    expect(container.querySelector("[data-pulse]")).toBeNull();

    act(() => media.setReducedMotion(false));
    rerender(<BrandLogo size={48} variant="mark" pulse />);
    expect(container.querySelector("[data-pulse]")).not.toBeNull();
  });
});
