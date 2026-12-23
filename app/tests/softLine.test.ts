import { describe, expect, it } from "vitest";
import { softness, softPath } from "../src/map/softLine";

describe("softPath", () => {
  it("rounds a corner without leaving the line's two ends", () => {
    expect(softPath([[{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }]], 8)).toBe("M0 0L92 0Q100 0 100 8L100 100");
  });
  it("never cuts past the middle of a short piece", () => {
    expect(softPath([[{ x: 0, y: 0 }, { x: 6, y: 0 }, { x: 6, y: 100 }]], 8)).toBe("M0 0L3 0Q6 0 6 3L6 100");
  });
  it("has nothing to draw for a line out of sight", () => expect(softPath([], 8)).toBe("M0 0"));
});
describe("softness", () => {
  it("shows the road as it is close up", () => {
    expect(softness(11).radius).toBe(8);
    expect(softness(15)).toEqual({ radius: 0, tolerance: 0.6 });
  });
});
