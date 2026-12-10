// M1 §3 weather, calendar and traffic regression suite (#044-#048).

import { act, renderHook } from "@testing-library/react";
import {
  easterSunday,
  isHoliday,
  publicHolidayName,
  schoolHolidayName,
  stBrigidsDay,
} from "../src/lib/irishCalendar";
import { analyzeTraffic, peakCongestionFactor, routeTrafficImpact } from "../src/lib/traffic";
import { msToNextHour, useWeatherNow } from "../src/lib/useWeather";
import { getForecast, parseForecast, rainNext, WEATHER_INDEX_KEY, type WeatherHour } from "../src/lib/weather";

const H = 3_600_000;

function hour(at: number, tempC: number): WeatherHour {
  return { at, tempC, feelsC: tempC, rainChance: 0, rainMm: 0, windKmh: 5, gustKmh: 10, code: 0, isDay: true };
}

function openMeteoBody(t0: number) {
  return {
    hourly: {
      time: [t0 / 1000], temperature_2m: [7], apparent_temperature: [3], precipitation_probability: [80],
      precipitation: [1.2], wind_speed_10m: [20], wind_gusts_10m: [35], weather_code: [61], is_day: [1],
    },
    minutely_15: {
      time: [0, 1, 2, 3].map((i) => (t0 + i * 15 * 60_000) / 1000),
      precipitation: [0, 0, 0.4, 0.8],
      precipitation_probability: [10, 20, 60, 90],
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("#044 hourly weather hook", () => {
  it("moves to the next forecast hour at the boundary", async () => {
    vi.useFakeTimers();
    const t0 = new Date(2026, 11, 10, 8, 0).getTime();
    vi.setSystemTime(t0 + 59 * 60_000 + 30_000); // 08:59:30
    const fetcher = vi.fn().mockResolvedValue([hour(t0, 5), hour(t0 + H, 9)]);
    const { result } = renderHook(() => useWeatherNow(53.42, -7.94, fetcher));
    await act(async () => {});
    expect(result.current?.tempC).toBe(5);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31_000);
    });
    expect(result.current?.tempC).toBe(9);
  });

  it("refetches per the 30-minute cache", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn().mockResolvedValue([]);
    renderHook(() => useWeatherNow(53.42, -7.94, fetcher));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30 * 60_000);
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("schedules just past the hour", () => {
    expect(msToNextHour(new Date(2026, 0, 1, 8, 59, 0).getTime())).toBe(60_050);
  });
});

describe("#045 weather cache GC", () => {
  it("8 locations -> 6 location keys remain", async () => {
    localStorage.clear();
    const t0 = Date.UTC(2026, 11, 10, 8);
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(JSON.stringify(openMeteoBody(t0)))));
    for (let i = 0; i < 8; i++) await getForecast(53 + i * 0.1, -7.9, t0);
    const keys = Object.keys(localStorage).filter((k) => k.startsWith("weather:") && k !== WEATHER_INDEX_KEY);
    expect(keys).toHaveLength(6);
    expect(keys).not.toContain("weather:53.00,-7.90"); // the oldest went first
    expect(JSON.parse(localStorage.getItem(WEATHER_INDEX_KEY)!)[0]).toBe("weather:53.70,-7.90");
  });
});

describe("#046 rain nowcast", () => {
  it("parses minutely_15 and sums rain in the window", () => {
    const t0 = Date.UTC(2026, 11, 10, 8);
    const f = parseForecast(openMeteoBody(t0));
    expect(f.quarters).toHaveLength(4);
    expect(f.quarters[2]).toEqual({ at: t0 + 30 * 60_000, rainMm: 0.4, rainChance: 60 });
    const next30 = rainNext(30, t0, f.quarters);
    expect(next30).toMatchObject({ mm: 0, unknown: false, startsAt: null });
    const next60 = rainNext(60, t0, f.quarters);
    expect(next60.mm).toBeCloseTo(1.2);
    expect(next60.maxChance).toBe(90);
    expect(next60.startsAt).toBe(t0 + 30 * 60_000);
    expect(rainNext(30, t0 + 5 * H, f.quarters).unknown).toBe(true);
  });

  it("requests the 15-minute nowcast", async () => {
    localStorage.clear();
    const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify(openMeteoBody(Date.now()))));
    vi.stubGlobal("fetch", fetchMock);
    await getForecast(52.1, -8.2);
    expect(String(fetchMock.mock.calls[0][0])).toContain("minutely_15=precipitation,precipitation_probability");
  });
});

describe("#047 Irish calendar", () => {
  it("knows the public holidays", () => {
    expect(stBrigidsDay(2026)).toBe(2); // 1 Feb 2026 is a Sunday -> Monday 2 Feb
    expect(stBrigidsDay(2027)).toBe(1); // a Monday
    expect(stBrigidsDay(2030)).toBe(1); // 1 Feb 2030 is a Friday
    expect(easterSunday(2027).getDate()).toBe(28); // 28 March 2027
    expect(publicHolidayName(new Date(2027, 2, 29))).toBe("Easter Monday");
    expect(publicHolidayName(new Date(2026, 5, 1))).toBe("June bank holiday");
    expect(publicHolidayName(new Date(2026, 7, 3))).toBe("August bank holiday");
    expect(publicHolidayName(new Date(2026, 9, 26))).toBe("October bank holiday"); // last Monday
    expect(isHoliday(new Date(2026, 11, 28))).toBe(true); // Christmas period
    expect(isHoliday(new Date(2026, 11, 2))).toBe(false);
  });

  it("2026-12-28 17:00 is off-peak", () => {
    expect(peakCongestionFactor(new Date(2026, 11, 28, 17, 0)).factor).toBeLessThanOrEqual(0.1);
    expect(peakCongestionFactor(new Date(2026, 11, 2, 17, 0)).factor).toBe(1);
  });

  it("school mid-term has no school run", () => {
    expect(schoolHolidayName(new Date(2026, 9, 28))).toBe("October mid-term");
    expect(schoolHolidayName(new Date(2027, 1, 16))).toBe("February mid-term");
    expect(peakCongestionFactor(new Date(2026, 9, 28, 15, 30)).factor).toBeLessThanOrEqual(0.1);
    expect(peakCongestionFactor(new Date(2026, 10, 4, 15, 30)).factor).toBe(0.65);
  });
});

describe("#048 honest typical traffic", () => {
  it("weekday 17:00 with 0 probes: no zone above moderate, minutes unchanged", () => {
    const zones = analyzeTraffic([], null, new Date(2026, 11, 2, 17, 0));
    expect(zones.every((z) => z.severity === "clear" || z.severity === "moderate")).toBe(true);
    const bridge = zones.find((z) => z.id === "athlone-town-bridge")!;
    expect(bridge.severity).toBe("moderate");
    expect(bridge.source).toBe("typical");
    expect(bridge.summary).toMatch(/^Typical for this time/);
    // Uncapped minutes: 1.0 peak x 3.1 x 1.45 sensitivity x 0.85.
    expect(bridge.extraDelayMin).toBeCloseTo(3.8, 1);
    const impact = routeTrafficImpact([{ lat: bridge.center[0], lon: bridge.center[1] }], [bridge]);
    expect(impact.extraDelayMin).toBeGreaterThan(2);
  });

  it("live probes can still produce heavy/severe", () => {
    const zones = analyzeTraffic(
      [
        { tripId: "a", route: "A1", lat: 53.4234, lon: -7.9415, delayMin: 9, speedKmh: 6, hasGps: true },
        { tripId: "b", route: "A2", lat: 53.4236, lon: -7.9404, delayMin: 8, speedKmh: 7, hasGps: true },
      ],
      null,
      new Date(2026, 11, 2, 17, 0),
    );
    const bridge = zones.find((z) => z.id === "athlone-town-bridge")!;
    expect(["heavy", "severe"]).toContain(bridge.severity);
    expect(bridge.source).not.toBe("typical");
  });
});
