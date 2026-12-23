import { fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Detent, landing, useSheetDrag } from "../src/map/useSheetDrag";

function Sheet({ start = "half" as Detent }) {
  const ref = useRef<HTMLDivElement>(null);
  const [detent, setDetent] = useState<Detent>(start);
  const { handle: drag } = useSheetDrag(ref, detent, setDetent, () => undefined);
  return <div ref={ref} data-testid="sheet"><button className="sheet-handle" {...drag}>{detent}</button><p>content</p></div>;
}
const handle = () => screen.getByRole("button");
const drag = (dy: number) => {
  fireEvent.pointerDown(handle(), { clientY: 400, pointerId: 1 });
  fireEvent.pointerMove(handle(), { clientY: 400 + dy, pointerId: 1 });
  fireEvent.pointerUp(handle(), { clientY: 400 + dy, pointerId: 1 });
  fireEvent.click(handle()); // browsers send this after every drag on the same button
};
const swipe = (dx: number, dy: number) => {
  const el = screen.getByText("content");
  const at = (x: number, y: number) => ({ touches: [{ clientX: x, clientY: y, identifier: 1, target: el }] as unknown as Touch[], cancelable: true });
  fireEvent.touchStart(el, at(100, 400));
  fireEvent.touchMove(el, at(100 + dx / 4, 400 + dy / 4));
  fireEvent.touchMove(el, at(100 + dx, 400 + dy));
  fireEvent.touchEnd(el, { touches: [] });
};

// A panel 700 px long on an 852 px screen: folded 84, half 400, full 700.
beforeEach(() => {
  vi.stubGlobal("innerHeight", 852);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(700);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("map panel", () => {
  const stops = [["folded", 84], ["half", 400], ["full", 700]] as const;
  it("comes to rest at the nearest height", () => {
    expect(landing(435, 0, stops)).toBe("half");
    expect(landing(359, 0, stops)).toBe("half");
    expect(landing(560, 0, stops)).toBe("full");
    expect(landing(230, 0, stops)).toBe("folded");
  });
  it("does not jump past half on a long slow pull", () => {
    expect(landing(700 - 265, 0, stops)).toBe("half");
  });
  it("lets a quick flick count, however short, in its own direction", () => {
    expect(landing(415, -0.9, stops)).toBe("full");
    expect(landing(385, 0.9, stops)).toBe("folded");
    expect(landing(690, 0.6, stops)).toBe("half");
    expect(landing(700, -0.9, stops)).toBe("full");
  });
  it("carries a hard throw all the way", () => {
    expect(landing(650, 3, stops)).toBe("folded");
  });
  it("follows the handle", () => {
    render(<Sheet />);
    drag(200);
    expect(handle()).toHaveTextContent("folded");
    drag(-200);
    expect(handle()).toHaveTextContent("half");
    drag(-200);
    expect(handle()).toHaveTextContent("full");
  });
  it("keeps the content where it was scrolled to when moved by the handle", () => {
    render(<Sheet start="full" />);
    const el = screen.getByTestId("sheet");
    el.scrollTop = 50;
    drag(40);
    expect(handle()).toHaveTextContent("full");
    expect(el.scrollTop).toBe(50);
  });
  it("steps on a tap", () => {
    render(<Sheet />);
    drag(0);
    expect(handle()).toHaveTextContent("full");
    drag(0);
    expect(handle()).toHaveTextContent("half");
  });
  it("also moves when its content is dragged up or down, not sideways", () => {
    render(<Sheet />);
    swipe(120, 10);
    expect(handle()).toHaveTextContent("half");
    swipe(0, -260);
    expect(handle()).toHaveTextContent("full");
  });
  it("scrolls its content once full, and comes down only from the top", () => {
    render(<Sheet start="full" />);
    const el = screen.getByTestId("sheet");
    vi.spyOn(el, "scrollTop", "get").mockReturnValue(50);
    swipe(0, 120);
    expect(handle()).toHaveTextContent("full");
    vi.spyOn(el, "scrollTop", "get").mockReturnValue(0);
    swipe(0, 260);
    expect(handle()).toHaveTextContent("half");
  });
});
