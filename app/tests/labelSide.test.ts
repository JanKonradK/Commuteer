import { describe, expect, it } from "vitest";
import { labelAt, labelHits, labelSide } from "../src/map/labelSide";

const stop = [53.42, -7.9] as const;
const at = (n: number, e: number) => [stop[0] + n * 0.001, stop[1] + e * 0.0017] as const;

describe("labelSide", () => {
  it("puts the name off a road that runs on below the stop", () => {
    // The bus comes from the north-west, the road goes on to the south-east.
    expect(labelSide(stop, 50, [at(4, -4), stop, at(-4, 4)], at(4, -4), 15)).not.toBe("bottom");
  });
  it("goes beside the stop when the road runs straight through it", () => {
    expect(["left", "right"]).toContain(labelSide(stop, 50, [at(4, 0), stop, at(-4, 0)], null, 15));
  });
  it("stays over or under a stop on a level road", () => {
    expect(["top", "bottom"]).toContain(labelSide(stop, 50, [at(0, -4), stop, at(0, 4)], at(0, -3), 15));
  });
  it("never covers the bus when it can be helped", () => {
    expect(labelSide(stop, 50, [at(0, -4), stop, at(0, 4)], at(1, 0), 15)).toBe("bottom");
  });
});

describe("labelHits", () => {
  it("turns away from a name that is already there, and says when it cannot", () => {
    const line = [at(0, -4), stop, at(0, 4)];
    const side = labelSide(stop, 50, line, null, 15);
    const there = { at: stop, half: 50, ...labelAt(side, 50) };
    const other = labelSide(stop, 50, line, null, 15, [there]);
    expect(other).not.toBe(side);
    expect(labelHits(stop, 50, other, [there], 15)).toBe(false);
    expect(labelHits(stop, 50, side, [there], 15)).toBe(true);
  });
});
