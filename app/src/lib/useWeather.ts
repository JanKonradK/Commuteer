// The current forecast hour as a React value (#044). Re-evaluates at every hour boundary,
// so a map left open from 08:50 shows 09:00's weather at 09:00, and refetches on the
// forecast's 30-minute cache so a changed forecast arrives too. Nothing runs while hidden.

import { useEffect, useState } from "react";
import { FRESH_MS, getForecast, HOUR_MS, type WeatherHour, weatherAt } from "./weather";

type Fetcher = (lat: number, lon: number, now?: number) => Promise<WeatherHour[]>;

/** Milliseconds until the next whole hour after `nowMs` (at least 1 s). */
export function msToNextHour(nowMs: number): number {
  return Math.max(1_000, HOUR_MS - (nowMs % HOUR_MS) + 50);
}

export function useWeatherNow(lat: number, lon: number, fetcher: Fetcher = getForecast): WeatherHour | null {
  const [hours, setHours] = useState<WeatherHour[] | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // Fetch now and per the 30-minute cache.
  useEffect(() => {
    let alive = true;
    const load = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void fetcher(lat, lon, Date.now())
        .then((h) => {
          if (alive) {
            setHours(h);
            setNow(Date.now());
          }
        })
        .catch(() => undefined); // keep the last forecast
    };
    load();
    const id = setInterval(load, FRESH_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [lat, lon, fetcher]);

  // Move to the next forecast hour exactly at the boundary.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const arm = () => {
      timer = setTimeout(() => {
        setNow(Date.now());
        arm();
      }, msToNextHour(Date.now()));
    };
    arm();
    return () => clearTimeout(timer);
  }, []);

  return hours ? weatherAt(hours, now) : null;
}
