// One clock for all service-day math: the timetable runs on Irish time, whatever
// time zone the phone (or the test runner) is set to.

export const SERVICE_TZ = "Europe/Dublin";

const fmt = new Intl.DateTimeFormat("en-IE", {
  timeZone: SERVICE_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export interface DublinParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const toMs = (t: number | Date) => (typeof t === "number" ? t : t.getTime());
const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** Wall-clock fields in Dublin at instant `t`. */
export function dublinParts(t: number | Date): DublinParts {
  const p: Record<string, number> = {};
  for (const { type, value } of fmt.formatToParts(new Date(toMs(t)))) {
    if (type !== "literal") p[type] = Number(value);
  }
  return { year: p.year, month: p.month, day: p.day, hour: p.hour % 24, minute: p.minute, second: p.second };
}

/**
 * A Date whose *local* fields (getHours, getDay, getDate...) read as the Dublin wall clock,
 * for code that needs the weekday or hour. Not an instant: never compare or subtract it.
 */
export function dublinLocal(t: number | Date): Date {
  const p = dublinParts(t);
  return new Date(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}

/** Epoch ms of `s` seconds after today's Dublin midnight (`s` may exceed a day). */
export function serviceMs(now: number | Date, s: number): number {
  return midnightOf(serviceDateOf(now)) + s * 1000;
}

/** The Dublin calendar date at instant `t`, as YYYY-MM-DD. */
export function serviceDateOf(t: number | Date): string {
  const { year, month, day } = dublinParts(t);
  return `${pad(year, 4)}-${pad(month)}-${pad(day)}`;
}

function splitYmd(ymd: string): [number, number, number] {
  const s = ymd.includes("-") ? ymd : `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
  const [y, m, d] = s.split("-").map(Number);
  return [y, m, d];
}

/** Whole days since 1970-01-01 for a calendar date (YYYY-MM-DD or YYYYMMDD). */
export function dayIndex(ymd: string): number {
  const [y, m, d] = splitYmd(ymd);
  return Math.round(Date.UTC(y, m - 1, d) / 86_400_000);
}

/** The calendar date `n` days after `ymd`, as YYYY-MM-DD. */
export function addDays(ymd: string, n: number): string {
  const d = new Date((dayIndex(ymd) + n) * 86_400_000);
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** YYYY-MM-DD -> YYYYMMDD, the GTFS-Realtime start_date form. */
export function compactDate(ymd: string): string {
  return ymd.replace(/-/g, "");
}

/** Days from the pack's day 0 (`start`) to `ymd`. */
export function packDay(start: string, ymd: string): number {
  return dayIndex(ymd) - dayIndex(start);
}

/** Dublin's offset from UTC at instant `ms`, in ms. */
function offsetAt(ms: number): number {
  const p = dublinParts(ms);
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return wall - Math.floor(ms / 1000) * 1000;
}

/** UTC epoch ms of 00:00 Dublin time on `serviceDate` (DST-safe). */
export function midnightOf(serviceDate: string): number {
  const [y, m, d] = splitYmd(serviceDate);
  const wall = Date.UTC(y, m - 1, d);
  let guess = wall - offsetAt(wall);
  guess = wall - offsetAt(guess);
  return guess;
}

/** Seconds from Dublin midnight of `serviceDate` to `t`: above 86400 past midnight, negative before it. */
export function serviceSeconds(t: number | Date, serviceDate: string): number {
  return (toMs(t) - midnightOf(serviceDate)) / 1000;
}

/** Seconds since Dublin midnight of the current Dublin day. */
export function secondsIntoDay(t: number | Date): number {
  return serviceSeconds(t, serviceDateOf(t));
}
