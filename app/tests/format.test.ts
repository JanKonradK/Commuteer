import { describe, expect, it } from "vitest";
import { fmtAge, fmtCountdown, fmtDistance, fmtDuration, fmtRadius } from "../src/lib/format";

describe("format (#282)", () => {
  it("fmtDuration", () => {
    expect(fmtDuration(0)).toBe("0 s");
    expect(fmtDuration(45)).toBe("45 s");
    expect(fmtDuration(60)).toBe("1 min");
    expect(fmtDuration(12 * 60 + 20)).toBe("12 min");
    expect(fmtDuration(3600)).toBe("1 h");
    expect(fmtDuration(2 * 3600 + 5 * 60)).toBe("2 h 5 min");
    expect(fmtDuration(-5)).toBe("0 s");
    expect(fmtDuration(Number.NaN)).toBe("0 s");
  });

  it("fmtDistance matches MapView fmtDist", () => {
    expect(fmtDistance(0)).toBe("0 m");
    expect(fmtDistance(349.6)).toBe("350 m");
    expect(fmtDistance(999)).toBe("999 m");
    expect(fmtDistance(1000)).toBe("1.0 km");
    expect(fmtDistance(12_345)).toBe("12.3 km");
  });

  it("fmtRadius matches MapView fmtRadius", () => {
    expect(fmtRadius(344)).toBe("±340 m");
    expect(fmtRadius(345)).toBe("±350 m");
    expect(fmtRadius(1100)).toBe("±1.1 km");
    expect(fmtRadius(-1)).toBe("±0 m");
  });

  it("fmtAge matches LiveBus ageText", () => {
    expect(fmtAge(0)).toBe("5 s ago");
    expect(fmtAge(12)).toBe("10 s ago");
    expect(fmtAge(13)).toBe("15 s ago");
    expect(fmtAge(59)).toBe("60 s ago".replace("60 s", "60 s"));
    expect(fmtAge(60)).toBe("1 min ago");
    expect(fmtAge(179)).toBe("2 min ago");
  });

  it("fmtCountdown matches ui.tsx countdown", () => {
    expect(fmtCountdown(-30)).toBe("now");
    expect(fmtCountdown(29)).toBe("now");
    expect(fmtCountdown(30)).toBe("in 1 min");
    expect(fmtCountdown(12 * 60)).toBe("in 12 min");
    expect(fmtCountdown(60 * 60)).toBe("in 1 h");
    expect(fmtCountdown(125 * 60)).toBe("in 2 h 5 min");
  });
});
