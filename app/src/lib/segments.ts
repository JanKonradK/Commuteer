// Empirical segment running times (#085, served by the data bundle #087/#089).
// Built nightly by `src/commuteer/buses/segments.py`:
//   routes[route]["FROM>TO"][period] = [p50_s, p80_s, dwell_p50_s | null, speed_p50_kmh | null, n]
// `period` is "all" or one of the band periods (#083). Used for no-GPS placement (#090),
// headways (#133) and the typical traffic baseline / sparklines (#048/#128).

import type { BandPeriod } from "./busOdds";

export type SegmentPeriod = "all" | BandPeriod;
export type SegmentRow = [number, number, number | null, number | null, number];

export interface SegmentsTable {
  format: string; // commuteer-bus-segments/1
  generated: string;
  days?: number;
  rows?: number;
  fields?: string[];
  periods?: SegmentPeriod[];
  routes: Record<string, Record<string, Partial<Record<SegmentPeriod, SegmentRow>>>>;
}

export interface SegmentStat {
  runP50S: number;
  runP80S: number;
  dwellP50S: number | null;
  speedP50Kmh: number | null;
  n: number;
}

export const SEGMENTS_FORMAT_PREFIX = "commuteer-bus-segments/";

export function isSegmentsTable(x: unknown): x is SegmentsTable {
  const t = x as SegmentsTable | null;
  return !!t && typeof t === "object" && typeof t.format === "string" && t.format.startsWith(SEGMENTS_FORMAT_PREFIX) && !!t.routes && typeof t.routes === "object";
}

/** Stats for one consecutive stop pair, falling back period -> "all". */
export function segmentStat(
  table: SegmentsTable | null | undefined,
  route: string,
  fromStopId: string,
  toStopId: string,
  period?: BandPeriod | null,
): SegmentStat | null {
  const byPeriod = table?.routes[route]?.[`${fromStopId}>${toStopId}`];
  if (!byPeriod) return null;
  const row = (period ? byPeriod[period] : undefined) ?? byPeriod.all;
  if (!row || !(row[0] > 0)) return null;
  return { runP50S: row[0], runP80S: row[1], dwellP50S: row[2], speedP50Kmh: row[3], n: row[4] };
}

// ---- The active table (set by the data bundle) -------------------------------------------

let active: SegmentsTable | null = null;

export function setActiveSegments(t: SegmentsTable | null): void {
  active = t;
}

/** The segment table currently in use, or null when none was downloaded. */
export function activeSegments(): SegmentsTable | null {
  return active;
}
