// Smoke tests for the interaction harness in tests/setup.ts.
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useState } from "react";
import { media, observers, vibrate, wakeLock } from "./setup";

function useMedia(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mql = window.matchMedia(query);
    const onChange = (e: MediaQueryListEvent) => setMatches(e.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

function Demo() {
  const [count, setCount] = useState(0);
  const reduced = useMedia("(prefers-reduced-motion: reduce)");
  const solid = useMedia("(prefers-reduced-transparency: reduce)");
  return (
    <div>
      <button type="button" onClick={() => { setCount((c) => c + 1); navigator.vibrate(30); }}>
        Tap {count}
      </button>
      <p data-testid="motion">{reduced ? "still" : "animated"}</p>
      <p data-testid="glass">{solid ? "solid" : "glass"}</p>
    </div>
  );
}

describe("interaction harness", () => {
  it("renders and handles user clicks", async () => {
    const user = userEvent.setup();
    render(<Demo />);
    const button = screen.getByRole("button", { name: "Tap 0" });
    expect(button).toBeInTheDocument();
    await user.click(button);
    await user.click(button);
    expect(screen.getByRole("button")).toHaveTextContent("Tap 2");
    expect(vibrate.calls()).toEqual([30, 30]);
  });

  it("toggles reduced motion and reduced transparency live", async () => {
    render(<Demo />);
    expect(screen.getByTestId("motion")).toHaveTextContent("animated");
    media.setReducedMotion(true);
    expect(await screen.findByText("still")).toBeInTheDocument();
    media.setReducedTransparency(true);
    expect(await screen.findByText("solid")).toBeInTheDocument();
    media.setReducedMotion(false);
    expect(await screen.findByText("animated")).toBeInTheDocument();
  });

  it("starts every test with default media and no listeners leaked", () => {
    expect(media.get()).toEqual({ reducedMotion: false, reducedTransparency: false, dark: false });
    expect(window.matchMedia("(prefers-reduced-motion: reduce)").matches).toBe(false);
    expect(media.listenerCount()).toBe(0);
  });

  it("tracks wake locks", async () => {
    const lock = await navigator.wakeLock.request("screen");
    expect(wakeLock.active()).toBe(1);
    await lock.release();
    expect(wakeLock.active()).toBe(0);
    expect(wakeLock.requested()).toBe(1);
  });

  it("drives requestAnimationFrame with fake timers", () => {
    vi.useFakeTimers();
    try {
      const frames: number[] = [];
      const tick = (t: number) => { frames.push(t); if (frames.length < 3) requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
      expect(frames).toHaveLength(0);
      vi.advanceTimersByTime(16);
      expect(frames).toHaveLength(1);
      vi.advanceTimersByTime(100);
      expect(frames).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fires observers on demand", () => {
    const seen: number[] = [];
    const el = document.createElement("div");
    new ResizeObserver((entries) => seen.push(entries[0].contentRect.width)).observe(el);
    let visible = false;
    new IntersectionObserver((entries) => { visible = entries[0].isIntersecting; }).observe(el);
    observers.resize(320);
    observers.intersect(true);
    expect(seen).toEqual([320]);
    expect(visible).toBe(true);
  });
});
