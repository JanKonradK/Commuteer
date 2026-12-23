import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PILL_BASE_PX, pillRadius } from "../src/components/SegmentedControl";
import { Icon, placeIcon, strokeFor } from "../src/icons";

describe("icons", () => {
  it("fills in the tab icons when chosen, and only those", () => {
    const html = (el: React.ReactElement) => render(el).container.innerHTML;
    for (const name of ["map", "commute", "timetable", "settings"] as const) {
      expect(html(<Icon name={name} filled />), name).not.toBe(html(<Icon name={name} />));
    }
    expect(html(<Icon name="search" filled />)).toBe(html(<Icon name="search" />));
  });

  it("draws heavier lines at small sizes", () => {
    expect(strokeFor(24)).toBe(2);
    expect(strokeFor(18)).toBeGreaterThan(strokeFor(20));
    expect(strokeFor(13)).toBeGreaterThan(strokeFor(18));
  });

  it("gives each saved place its icon", () => {
    expect(["home", "work", "tus", "station", "custom"].map(placeIcon)).toEqual(["home", "work", "school", "train", "star"]);
  });
});

describe("pillRadius", () => {
  it("cancels the horizontal stretch, so the ends stay round", () => {
    for (const w of [80, 100, 180]) {
      const [x, y] = pillRadius(w, 24).split(" / ").map(parseFloat);
      expect(x * (w / PILL_BASE_PX)).toBeCloseTo(y, 1);
    }
  });
});
