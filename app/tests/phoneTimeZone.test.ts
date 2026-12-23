import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { publicHolidayName } from "../src/lib/irishCalendar";
import { localDay } from "../src/lib/journey";
import { dublinLocal, secondsIntoDay, serviceMs } from "../src/lib/serviceClock";
import { type Shuttle, shuttleTrips } from "../src/lib/shuttles";
import { peakCongestionFactor } from "../src/lib/traffic";
import { trainDateOf } from "../src/lib/trainPredict";
import { secondsSinceMidnight, wallClock } from "../src/ui";

// Timetables are in Irish time, so "now" must be too, even on a phone set to another zone.
describe("a phone set to Warsaw time", () => {
  const tz = process.env.TZ;
  beforeAll(() => {
    process.env.TZ = "Europe/Warsaw";
  });
  afterAll(() => {
    process.env.TZ = tz;
  });

  const noon = new Date("2026-12-21T12:00:00Z"); // Monday, 12:00 in Dublin, 13:00 in Warsaw
  const lateMonday = new Date("2026-12-21T23:30:00Z"); // already Tuesday in Warsaw

  it("really is an hour ahead of Dublin", () => {
    expect(noon.getTimezoneOffset()).toBe(-60);
    expect(noon.getHours()).toBe(13);
  });

  it("counts seconds and shows clocks in Irish time", () => {
    expect(secondsSinceMidnight(noon)).toBe(12 * 3600);
    expect(secondsSinceMidnight(noon)).toBe(secondsIntoDay(noon));
    expect(wallClock(noon.getTime())).toBe("12:00");
    expect(serviceMs(noon, 12 * 3600)).toBe(noon.getTime());
  });

  it("uses the Irish date and weekday", () => {
    expect(dublinLocal(lateMonday).getDay()).toBe(1);
    expect(localDay(lateMonday)).toBe("2026-12-21");
    expect(trainDateOf(lateMonday)).toBe("21 Dec 2026");
    expect(publicHolidayName(new Date("2026-12-25T23:30:00Z"))).toBe("Christmas Day");
    const mondays: Shuttle = {
      id: "s", name: "S", days: [0], waitMin: 0,
      rows: [{ time: "23:40", stop: "A", dropOffOnly: false }, { time: "23:50", stop: "B", dropOffOnly: false }],
    };
    expect(shuttleTrips(mondays, "A", "B", lateMonday, secondsSinceMidnight(lateMonday))).toHaveLength(1);
  });

  it("puts the evening rush at the Irish hour", () => {
    expect(peakCongestionFactor(new Date("2026-12-02T17:00:00Z")).label).toBe("Evening rush");
    expect(peakCongestionFactor(new Date("2026-12-02T18:20:00Z")).label).toBe("Evening rush");
  });
});
