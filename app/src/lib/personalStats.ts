// Personal calibration (#181): completed walk/ride legs are kept locally (never uploaded) and
// a personal walking speed is fitted as the median of observed walk legs, offered in Settings.
import { load, save } from "./storage";

export const PERSONAL_STATS_KEY = "personal-stats";
export const MAX_LEGS = 100;
export const MIN_WALK_SAMPLES = 3;
export const WALK_SPEED_RANGE: readonly [number, number] = [0.8, 2.0];
/** Samples outside this are bad data (GPS jumps, a lift from a friend), not slow/fast walking. */
const PLAUSIBLE_WALK: readonly [number, number] = [0.3, 3.0];

export interface LegOutcome {
  kind: "walk" | "ride";
  distanceM: number;
  durationS: number;
  /** Completion time (epoch ms). */
  at: number;
  route?: string;
  /** Planned duration, for ride lateness stats. */
  plannedS?: number;
}

export function getLegHistory(): LegOutcome[] {
  const v = load<unknown>(PERSONAL_STATS_KEY, []);
  return Array.isArray(v) ? (v as LegOutcome[]) : [];
}

export function recordLeg(leg: LegOutcome): boolean {
  if (!(leg.distanceM > 0) || !(leg.durationS > 0)) return false;
  return save(PERSONAL_STATS_KEY, [...getLegHistory(), leg].slice(-MAX_LEGS));
}

export function clearPersonalStats(): void {
  save(PERSONAL_STATS_KEY, []);
}

export function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Median observed walk speed (m/s) clamped to [0.8, 2.0], or null with fewer than 3 walks. */
export function fitPersonalWalkSpeedMps(history: readonly LegOutcome[] = getLegHistory()): number | null {
  const speeds = history
    .filter((l) => l.kind === "walk" && l.durationS > 0 && l.distanceM > 0)
    .map((l) => l.distanceM / l.durationS)
    .filter((v) => v >= PLAUSIBLE_WALK[0] && v <= PLAUSIBLE_WALK[1]);
  if (speeds.length < MIN_WALK_SAMPLES) return null;
  const [lo, hi] = WALK_SPEED_RANGE;
  return Math.min(hi, Math.max(lo, median(speeds)));
}
