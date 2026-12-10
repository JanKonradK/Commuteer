// Statistical arrival odds for buses from empirical delay quantiles.
// Bands are built by `commuteer-buses bands` (src/commuteer/buses/bands.py).
//
// Format `/1`: `routes[route] = BandBucket[]`.
// Format `/2` (#083): stratified by time of day, `routes[route] = { all, am_peak?, midday?,
// pm_peak?, evening?, weekend? }` plus global `periods[period]`. Lookups fall back
// route[period] -> route.all -> global[period] -> global (all).

import { dublinParts } from "./serviceClock";

export interface BandBucket { maxLeadMin: number | null; live: number[]; timetable: number[]; n: number }
export const BAND_PERIODS = ["am_peak", "midday", "pm_peak", "evening", "weekend"] as const;
export type BandPeriod = (typeof BAND_PERIODS)[number];
export type RouteBands = BandBucket[] | ({ all: BandBucket[] } & Partial<Record<BandPeriod, BandBucket[]>>);
export interface BusBands {
  format: string; generated: string; days: number; rows: number;
  probs: number[]; buckets: BandBucket[]; routes: Record<string, RouteBands>;
  /** Format /2: global buckets per period. */
  periods?: Partial<Record<BandPeriod, BandBucket[]>>;
}
// Delay minutes vs timetable at quantile probs.
export interface DelayDist { probs: number[]; minutes: number[] }

const LO = 0.02, HI = 0.98; // never claim certainty from a day or two of data
const clamp = (p: number) => Math.min(HI, Math.max(LO, p));

const pick = (bs: BandBucket[] | undefined, lead: number) =>
  bs?.find((b) => b.maxLeadMin === null || lead < b.maxLeadMin);

/** Time-of-day band (Dublin wall clock), matching `bands.period_of`. */
export function bandPeriod(t: number | Date): BandPeriod {
  const p = dublinParts(t);
  const weekday = (new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay() + 6) % 7; // Monday = 0
  if (weekday >= 5) return "weekend";
  const h = p.hour + p.minute / 60;
  if (h >= 7 && h < 10) return "am_peak";
  if (h >= 10 && h < 16) return "midday";
  if (h >= 16 && h < 19) return "pm_peak";
  return "evening";
}

/** The bucket list for a route and period, with the /2 fallback chain. */
export function bandBuckets(bands: BusBands, route: string, period?: BandPeriod | null): BandBucket[][] {
  const r = bands.routes[route];
  const chain: (BandBucket[] | undefined)[] = [];
  if (Array.isArray(r)) chain.push(r);
  else if (r) chain.push(period ? r[period] : undefined, r.all);
  chain.push(period ? bands.periods?.[period] : undefined, bands.buckets);
  return chain.filter((c): c is BandBucket[] => !!c && c.length > 0);
}

export function delayDist(
  bands: BusBands,
  opts: {
    route: string; leadMin: number; liveDelayMin: number | null;
    /** Scheduled time of the call (ms or Date): picks the period for /2 bands. */
    scheduledAt?: number | Date | null;
    period?: BandPeriod | null;
  },
): DelayDist {
  const period = opts.period ?? (opts.scheduledAt !== undefined && opts.scheduledAt !== null ? bandPeriod(opts.scheduledAt) : null);
  let b: BandBucket | undefined;
  for (const list of bandBuckets(bands, opts.route, period)) if ((b = pick(list, opts.leadMin))) break;
  b ??= bands.buckets[bands.buckets.length - 1];
  const live = opts.liveDelayMin;
  const raw = live === null ? b.timetable : b.live.map((r) => live + r);
  let m = -Infinity;
  return { probs: bands.probs, minutes: raw.map((x) => (m = Math.max(m, x))) };
}

// Piecewise-linear CDF with linear tails (slope of the end segment), unclamped.
function cdf({ probs: p, minutes: x }: DelayDist, v: number): number {
  const n = x.length;
  const seg = v < x[0] ? 0 : v >= x[n - 1] ? n - 2 : x.findIndex((_, i) => v < x[i + 1]);
  const dx = x[seg + 1] - x[seg];
  if (dx <= 0) return v < x[seg] ? p[seg] : p[seg + 1]; // flat segment = point mass
  return Math.min(1, Math.max(0, p[seg] + ((p[seg + 1] - p[seg]) * (v - x[seg])) / dx));
}

/** Delay minutes at probability `u` (inverse CDF, linear between knots and in the tails).
 * Works whatever knots `probs` holds, so a median never depends on an exact 0.5 entry. */
export function quantile({ probs: p, minutes: x }: DelayDist, u: number): number {
  const n = p.length;
  if (n === 0) return 0;
  if (n === 1) return x[0];
  const seg = u < p[0] ? 0 : u >= p[n - 1] ? n - 2 : p.findIndex((_, i) => u < p[i + 1]);
  const dp = p[seg + 1] - p[seg];
  if (!(dp > 0)) return x[seg + 1];
  return x[seg] + ((x[seg + 1] - x[seg]) * (u - p[seg])) / dp;
}

/** Knots for a rail prediction turned into a delay distribution (#043). */
export const QUANTILE_DIST_PROBS = [0.02, 0.1, 0.5, 0.9, 0.98];

/**
 * The rail model's [p10, p50, p90] arrival delay (minutes) as a DelayDist, so `chanceCatch`
 * works for rail legs too (#043). The 2% and 98% tails extend the end segments' slopes.
 */
export function quantilesToDist(q: readonly [number, number, number]): DelayDist {
  const [p10, p50Raw, p90Raw] = q;
  const p50 = Math.max(p10, p50Raw);
  const p90 = Math.max(p50, p90Raw);
  const loSlope = (p50 - p10) / (0.5 - 0.1); // minutes per unit probability
  const hiSlope = (p90 - p50) / (0.9 - 0.5);
  return {
    probs: QUANTILE_DIST_PROBS,
    minutes: [p10 - loSlope * (0.1 - 0.02), p10, p50, p90, p90 + hiSlope * (0.98 - 0.9)],
  };
}

export const chanceAtMost = (dist: DelayDist, min: number) => clamp(cdf(dist, min));

export const range80 = (dist: DelayDist): [number, number] => [quantile(dist, 0.1), quantile(dist, 0.9)];

// P(first arrival + walk <= second departure). null leg = runs exactly to timetable.
export function chanceCatch(
  firstArrive: DelayDist | null, firstSchedArriveS: number, walkS: number,
  second: DelayDist | null, secondSchedDepartS: number,
): number {
  const slackMin = (secondSchedDepartS - firstSchedArriveS - walkS) / 60; // need d1 - d2 <= slack
  if (!firstArrive && !second) return clamp(slackMin >= 0 ? 1 : 0);
  if (!second) return clamp(cdf(firstArrive!, slackMin));
  if (!firstArrive) return clamp(1 - cdf(second, -slackMin));
  const N = 200; // independent legs: average over evenly spaced quantiles of the first
  let s = 0;
  for (let i = 0; i < N; i++) s += 1 - cdf(second, quantile(firstArrive, (i + 0.5) / N) - slackMin);
  return clamp(s / N);
}

let bandsPromise: Promise<BusBands> | undefined;
let bandsOverride: BusBands | null = null;

/** The data bundle (#087/#089) swaps in downloaded bands; `null` returns to the bundled copy. */
export function setBandsOverride(b: BusBands | null): void {
  bandsOverride = b;
}

/** Bundled bands (the offline fallback), loaded on first use. */
export function loadBundledBands(): Promise<BusBands> {
  bandsPromise ??= import("../model/bus-bands.json").then((m) => m.default as unknown as BusBands);
  return bandsPromise;
}

/** Downloaded bands when the data bundle has them, else the bundled file. */
export function loadBands(): Promise<BusBands> {
  return bandsOverride ? Promise.resolve(bandsOverride) : loadBundledBands();
}
