import { afterEach, describe, expect, it } from "vitest";
import {
  addDays, dayIndex, dublinParts, midnightOf, packDay, secondsIntoDay, serviceDateOf, serviceSeconds,
} from "../src/lib/serviceClock";

const H = 3_600_000;

function snapshot() {
  // 2026-10-25: clocks go back at 02:00 IST -> 01:00 GMT (25-hour day).
  const autumn = midnightOf("2026-10-25");
  const autumnNext = midnightOf("2026-10-26");
  // 2027-03-28: clocks go forward at 01:00 GMT -> 02:00 IST (23-hour day).
  const spring = midnightOf("2027-03-28");
  const springNext = midnightOf("2027-03-29");
  const t = Date.UTC(2026, 9, 25, 23, 30); // 23:30 GMT on the 25th
  return {
    autumn, autumnLen: autumnNext - autumn, spring, springLen: springNext - spring,
    date: serviceDateOf(t),
    late: serviceDateOf(Date.UTC(2026, 6, 1, 23, 30)), // 00:30 IST on 2 July
    secs: serviceSeconds(t, "2026-10-25"),
    yesterday: serviceSeconds(Date.UTC(2026, 9, 26, 0, 30), "2026-10-25"),
    before: serviceSeconds(Date.UTC(2026, 9, 24, 22, 0), "2026-10-25"),
    parts: dublinParts(Date.UTC(2027, 2, 28, 1, 30)),
    into: secondsIntoDay(Date.UTC(2027, 2, 28, 12, 0)),
  };
}

describe("serviceClock", () => {
  const savedTz = process.env.TZ;
  afterEach(() => {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  });

  it("handles the 25-hour day in October", () => {
    const s = snapshot();
    expect(s.autumn).toBe(Date.UTC(2026, 9, 24, 23)); // 00:00 IST = 23:00 UTC
    expect(s.autumnLen).toBe(25 * H);
    expect(s.date).toBe("2026-10-25");
    expect(s.secs).toBe(24.5 * 3600); // 23:30 GMT is 24.5 h after midnight IST
    expect(s.yesterday).toBe(25.5 * 3600); // GTFS 25:30-style time, above 86400
    expect(s.before).toBe(-3600);
  });

  it("handles the 23-hour day in March", () => {
    const s = snapshot();
    expect(s.spring).toBe(Date.UTC(2027, 2, 28, 0));
    expect(s.springLen).toBe(23 * H);
    expect(s.parts).toMatchObject({ year: 2027, month: 3, day: 28, hour: 2, minute: 30 });
    expect(s.into).toBe(12 * 3600); // noon UTC = 13:00 IST, 12 h after midnight GMT
  });

  it("uses Dublin dates, not UTC dates", () => {
    expect(snapshot().late).toBe("2026-07-02");
  });

  it("does day arithmetic on calendar dates", () => {
    expect(dayIndex("2026-10-26") - dayIndex("2026-10-25")).toBe(1);
    expect(dayIndex("20261026")).toBe(dayIndex("2026-10-26"));
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2027-03-01", -1)).toBe("2027-02-28");
    expect(packDay("2026-10-20", "2026-10-25")).toBe(5);
  });

  it("gives identical results whatever the device time zone", () => {
    const base = snapshot();
    process.env.TZ = "America/New_York";
    expect(new Date(Date.UTC(2026, 0, 1, 12)).getHours()).not.toBe(12); // the switch took effect
    expect(snapshot()).toEqual(base);
  });
});
