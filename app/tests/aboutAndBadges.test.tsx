// RTL tests for RouteBadge (#260, #247), Skeleton (#267), AboutView (#274, #331),
// useStagger (#291), and useFlip (#292).
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { brand, contrastRatio } from "../src/brand";
import { BADGE_TEXT_MIN, badgeTextColor, RouteBadge, routeBadgeColors } from "../src/components/RouteBadge";
import { Skeleton } from "../src/components/Skeleton";
import { flipDeltas, useFlip } from "../src/motion/useFlip";
import { STAGGER_CLASS, STAGGER_MAX_INDEX, useStagger } from "../src/motion/useStagger";
import { AboutContent, AboutView, DATA_SOURCES, packEndDate, TRAFFIC_NOTE, type AboutInfo } from "../src/views/AboutView";
import { media } from "./setup";

beforeEach(() => {
  document.documentElement.classList.remove("lowfx");
  media.set({ reducedMotion: false });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  document.documentElement.classList.remove("lowfx");
});

describe("RouteBadge (#260, #247)", () => {
  it("guarantees WCAG >= 4.5:1 text contrast for brand, official and fallback routes", () => {
    const cases: [string, string | null | undefined][] = [
      ["A1", undefined],
      ["A2", undefined],
      ["rail", undefined],
      ["466", "#1D4ED8"],
      ["70", "#FDE047"],
      ["72", "#000000"],
      ["73", "#3EE6A0"], // emerald too close to good -> falls back to neutral
      ["X20", null],
    ];
    for (const [route, official] of cases) {
      const c = routeBadgeColors(route, official);
      expect(c.contrast, `${route} (${c.fill} / ${c.text})`).toBeGreaterThanOrEqual(BADGE_TEXT_MIN);
      expect(contrastRatio(c.fill, c.text)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("picks obsidian on light fills and mono white on dark fills", () => {
    expect(badgeTextColor(brand.routeA1)).toBe(brand.obsidian);
    expect(badgeTextColor(brand.routeA2)).toBe(brand.obsidian);
    expect(badgeTextColor(brand.routeRail)).toBe(brand.obsidian);
    expect(badgeTextColor("#1E1B4B")).toBe(brand.mono);
  });

  it("renders route badges and pairs rail with the rail-front icon", () => {
    const { container } = render(
      <div>
        <RouteBadge route="A1" />
        <RouteBadge route="A2" />
        <RouteBadge route="rail" />
      </div>,
    );
    expect(screen.getByLabelText("Route A1")).toHaveAttribute("data-route", "A1");
    expect(screen.getByLabelText("Route A2")).toHaveAttribute("data-route", "A2");
    const rail = screen.getByLabelText("Rail");
    expect(rail).toHaveAttribute("data-route", "rail");
    expect(container.querySelector('[data-icon="rail-front"]')).toBeInTheDocument();
  });
});

describe("Skeleton (#267)", () => {
  it("renders card placeholders with accessible status attributes", () => {
    render(<Skeleton cards={4} lines={3} label="Loading departures" />);
    const status = screen.getByRole("status", { name: "Loading departures" });
    expect(status).toHaveAttribute("aria-busy", "true");
    expect(status).not.toHaveClass("static");
    expect(screen.getAllByTestId("skeleton-card")).toHaveLength(4);
  });

  it("disables shimmer (static class) under reduced motion and lowfx", () => {
    media.setReducedMotion(true);
    const { rerender } = render(<Skeleton cards={2} />);
    expect(screen.getByRole("status")).toHaveClass("static");

    act(() => {
      media.setReducedMotion(false);
      document.documentElement.classList.add("lowfx");
    });
    rerender(<Skeleton cards={2} />);
    expect(screen.getByRole("status")).toHaveClass("static");
  });
});

describe("AboutView (#274, #331)", () => {
  const sampleInfo: AboutInfo = {
    versionName: "0.6.0",
    model: { trainedAt: "2026-10-28T04:00:00Z", trainRows: 523399, maeMin: 1.35 },
    pack: { start: "2026-10-20", end: "2027-02-16" },
    bundle: { pack: "2026-10-28", bands: "2026-10-28" },
  };

  it("renders the brand lockup, provenance, traffic-inferred note and all licences", () => {
    const { container } = render(<AboutView info={sampleInfo} />);
    expect(container.querySelector('svg[data-variant="lockup"]')).toBeInTheDocument();
    expect(screen.getByText("0.6.0")).toBeInTheDocument();
    expect(screen.getByText("1.35 min")).toBeInTheDocument();
    expect(screen.getByText(/pack 2026-10-28/)).toBeInTheDocument();
    expect(screen.getByText(TRAFFIC_NOTE)).toBeInTheDocument();

    for (const src of DATA_SOURCES) {
      expect(screen.getByRole("link", { name: src.name })).toHaveAttribute("href", src.url);
      expect(screen.getByText(src.licence)).toBeInTheDocument();
    }
  });

  it("shows bundled fallback label when no remote bundle parts are active", () => {
    render(<AboutContent info={{ ...sampleInfo, bundle: {} }} />);
    expect(screen.getByText("Bundled with the app")).toBeInTheDocument();
  });

  it("computes inclusive pack end dates", () => {
    expect(packEndDate("2026-10-01", 1)).toBe("2026-10-01");
    expect(packEndDate("2026-10-01", 120)).toBe("2027-01-28");
  });
});

describe("useStagger (#291)", () => {
  function StaggerList({ items }: { items: readonly string[] }) {
    const stagger = useStagger(items);
    return (
      <ul>
        {items.map((id, i) => (
          <li key={id} data-testid={`row-${id}`} {...stagger(i)}>
            {id}
          </li>
        ))}
      </ul>
    );
  }

  it("applies stagger class on first mount only and drops it on data refresh", () => {
    const initial = Array.from({ length: 15 }, (_, i) => `r${i}`);
    const { rerender } = render(<StaggerList items={initial} />);

    expect(screen.getByTestId("row-r0")).toHaveClass(STAGGER_CLASS);
    expect(screen.getByTestId("row-r14").style.getPropertyValue("--i")).toBe(String(STAGGER_MAX_INDEX));

    // Refresh with a new array reference -> stagger class must be absent
    rerender(<StaggerList items={[...initial]} />);
    expect(screen.getByTestId("row-r0")).not.toHaveClass(STAGGER_CLASS);
  });

  it("omits stagger class under reduced motion", () => {
    media.setReducedMotion(true);
    render(<StaggerList items={["a", "b"]} />);
    expect(screen.getByTestId("row-a")).not.toHaveClass(STAGGER_CLASS);
  });
});

describe("useFlip (#292)", () => {
  it("computes deltas for moved items and ignores sub-pixel jitter and new items", () => {
    const rect = (top: number, left = 0) => ({ top, left } as DOMRect);
    const prev = new Map([
      ["a", rect(0)],
      ["b", rect(40)],
      ["c", rect(80)],
    ]);
    const next = new Map([
      ["b", rect(0)],
      ["a", rect(40)],
      ["c", rect(80.2)], // sub-pixel jitter < 0.5 px
      ["d", rect(120)], // newly added
    ]);
    expect(flipDeltas(prev, next)).toEqual([
      { key: "b", dx: 0, dy: 40 },
      { key: "a", dx: 0, dy: -40 },
    ]);
  });

  it("skips FLIP transform animation when reduced motion is enabled", () => {
    function FlipList({ ids }: { ids: string[] }) {
      const ref = useFlip<HTMLUListElement>(ids);
      return (
        <ul ref={ref}>
          {ids.map((id) => (
            <li key={id} data-flip-key={id} data-testid={`flip-${id}`}>
              {id}
            </li>
          ))}
        </ul>
      );
    }

    media.setReducedMotion(true);
    const { rerender } = render(<FlipList ids={["a", "b"]} />);
    rerender(<FlipList ids={["b", "a"]} />);
    expect(screen.getByTestId("flip-a").style.transition).toBe("");
    expect(screen.getByTestId("flip-b").style.transition).toBe("");
  });
});
