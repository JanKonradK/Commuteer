// Irish public holidays and school holidays (#047), so traffic doesn't predict a
// rush hour on St Stephen's Day or a school run during mid-term.
// Dates are local (Europe/Dublin) calendar days.

import { dublinParts, serviceDateOf } from "./serviceClock";

const ymd = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
const keyOf = (d: Date) => ymd(d.getFullYear(), d.getMonth() + 1, d.getDate());

/** Day of month of the first Monday of `month` (1-12). */
function firstMonday(year: number, month: number): number {
  const dow = new Date(year, month - 1, 1).getDay(); // 0 Sun
  return 1 + ((8 - dow) % 7);
}

/** Day of month of the last Monday of `month`. */
function lastMonday(year: number, month: number): number {
  const last = new Date(year, month, 0); // last day of month
  return last.getDate() - ((last.getDay() + 6) % 7);
}

/** Easter Sunday (Anonymous Gregorian computus). */
export function easterSunday(year: number): Date {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(year, month - 1, day);
}

/** St Brigid's Day holiday: 1 February if that is a Friday, else the first Monday of February. */
export function stBrigidsDay(year: number): number {
  return new Date(year, 1, 1).getDay() === 5 ? 1 : firstMonday(year, 2);
}

const holidayCache = new Map<number, Map<string, string>>();

/** Public holidays (bank holidays) of `year`: date key -> name. */
export function publicHolidays(year: number): Map<string, string> {
  const hit = holidayCache.get(year);
  if (hit) return hit;
  const easter = easterSunday(year);
  const easterMon = new Date(easter.getFullYear(), easter.getMonth(), easter.getDate() + 1);
  const out = new Map<string, string>([
    [ymd(year, 1, 1), "New Year's Day"],
    [ymd(year, 2, stBrigidsDay(year)), "St Brigid's Day"],
    [ymd(year, 3, 17), "St Patrick's Day"],
    [keyOf(easterMon), "Easter Monday"],
    [ymd(year, 5, firstMonday(year, 5)), "May bank holiday"],
    [ymd(year, 6, firstMonday(year, 6)), "June bank holiday"],
    [ymd(year, 8, firstMonday(year, 8)), "August bank holiday"],
    // The October bank holiday is the *last* Monday of October in Irish law.
    [ymd(year, 10, lastMonday(year, 10)), "October bank holiday"],
    [ymd(year, 12, 25), "Christmas Day"],
    [ymd(year, 12, 26), "St Stephen's Day"],
  ]);
  holidayCache.set(year, out);
  return out;
}

/** The name of the public holiday on `d`, or null. */
export function publicHolidayName(d: Date): string | null {
  const day = serviceDateOf(d);
  return publicHolidays(Number(day.slice(0, 4))).get(day) ?? null;
}

/** 24 December to 1 January: most workplaces close, so roads run at off-peak levels. */
export function isChristmasPeriod(d: Date): boolean {
  const { month: m, day } = dublinParts(d);
  return (m === 12 && day >= 24) || (m === 1 && day === 1);
}

/** No commuter peak: a public holiday or the Christmas period. */
export function isHoliday(d: Date): boolean {
  return publicHolidayName(d) !== null || isChristmasPeriod(d);
}

/**
 * School holidays for the 2026/27 and 2027/28 years (Department of Education standardised
 * calendar for post-primary; primary schools are within a day or two). Inclusive ranges.
 */
export const SCHOOL_HOLIDAYS: { from: string; to: string; name: string }[] = [
  { from: "2026-07-01", to: "2026-08-26", name: "Summer holidays" },
  { from: "2026-10-26", to: "2026-10-30", name: "October mid-term" },
  { from: "2026-12-23", to: "2027-01-05", name: "Christmas holidays" },
  { from: "2027-02-15", to: "2027-02-19", name: "February mid-term" },
  { from: "2027-03-22", to: "2027-04-02", name: "Easter holidays" },
  { from: "2027-07-01", to: "2027-08-25", name: "Summer holidays" },
  { from: "2027-10-25", to: "2027-10-29", name: "October mid-term" },
  { from: "2027-12-23", to: "2028-01-05", name: "Christmas holidays" },
];

/** The school holiday containing `d`, or null. */
export function schoolHolidayName(d: Date): string | null {
  const k = serviceDateOf(d);
  return SCHOOL_HOLIDAYS.find((h) => k >= h.from && k <= h.to)?.name ?? null;
}
