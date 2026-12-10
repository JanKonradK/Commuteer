// A1/A2 timing-point grid (#220): the next 2 h of departures at Station, Golden Island, TUS
// and Bellanamullia, one table per route and direction, with a live delay overlay.

import { type BusPack, servicePackDay } from "../lib/buses";
import { packIndex } from "../lib/packIndex";
import { fmtClock } from "../lib/raptor";
import { addDays, compactDate, packDay, serviceDateOf, serviceSeconds } from "../lib/serviceClock";

export interface TimingPoint {
  /** Stop name in the pack. */
  stop: string;
  /** Column header. */
  label: string;
}

export const TIMING_POINTS: readonly TimingPoint[] = [
  { stop: "Athlone Stn", label: "Station" },
  { stop: "Golden Island", label: "Golden Island" },
  { stop: "TUS East Campus", label: "TUS" },
  { stop: "Bellanamullia", label: "Bellanamullia" },
];

export const WINDOW_S = 2 * 3600;

export interface GridRow {
  tripId: string;
  serviceDate: string; // YYYYMMDD
  /** Scheduled seconds (since today's service midnight) per column, null when not served. */
  times: (number | null)[];
  delayS: number | null;
}

export interface GridTable {
  route: string;
  direction: string;
  columns: TimingPoint[];
  rows: GridRow[];
}

/** Live delays by trip id (seconds, + late), e.g. from the live feed or radar. */
export type LiveDelays = ReadonlyMap<string, number> | Readonly<Record<string, number>>;

function delayOf(live: LiveDelays | undefined, tripId: string): number | null {
  if (!live) return null;
  const v = live instanceof Map ? live.get(tripId) : (live as Record<string, number>)[tripId];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * Build the grid: trips of `routes` running today (incl. yesterday's after-midnight and
 * tomorrow's early trips) with any timing point in [now, now + 2 h], per direction (terminus).
 */
export function timingGrid(
  pack: BusPack,
  nowMs: number,
  opts: { routes?: string[]; points?: readonly TimingPoint[]; live?: LiveDelays; windowS?: number } = {},
): GridTable[] {
  const routes = opts.routes ?? ["A1", "A2"];
  const points = opts.points ?? TIMING_POINTS;
  const windowS = opts.windowS ?? WINDOW_S;
  const today = serviceDateOf(nowMs);
  const nowS = serviceSeconds(nowMs, today);
  const idx = packIndex(pack);
  const pointOfStop = new Map<number, number>();
  pack.stops.forEach((s, i) => {
    const k = points.findIndex((p) => p.stop.toLowerCase() === s[1].toLowerCase());
    if (k >= 0) pointOfStop.set(i, k);
  });
  const routeIdx = new Map<number, string>();
  pack.routes.forEach((r, i) => {
    if (routes.some((x) => x.toUpperCase() === r[1].toUpperCase())) routeIdx.set(i, r[1]);
  });

  const tables = new Map<string, { route: string; direction: string; rows: GridRow[]; order: number[][] }>();
  for (const off of [-1, 0, 1]) {
    const day = addDays(today, off);
    const pd = servicePackDay(pack, packDay(pack.start, day));
    if (!pd) continue;
    const bits = idx.servicesOnDay(pd.idx);
    for (const trip of pack.trips) {
      const route = routeIdx.get(trip[1]);
      if (route === undefined || !bits[trip[2]]) continue;
      const calls = trip[4];
      const times: (number | null)[] = points.map(() => null);
      const seen: number[] = [];
      for (const c of calls) {
        const k = pointOfStop.get(c[0]);
        if (k === undefined || times[k] !== null) continue;
        times[k] = (c[3] + off * 1440) * 60;
        seen.push(k);
      }
      if (!seen.length) continue;
      if (!times.some((t) => t !== null && t >= nowS && t <= nowS + windowS)) continue;
      const direction = pack.stops[calls[calls.length - 1][0]][1];
      const key = `${route}|${direction}`;
      let t = tables.get(key);
      if (!t) tables.set(key, (t = { route, direction, rows: [], order: [] }));
      t.rows.push({ tripId: trip[0], serviceDate: compactDate(day), times, delayS: delayOf(opts.live, trip[0]) });
      t.order.push(seen);
    }
  }

  return [...tables.values()]
    .map(({ route, direction, rows, order }) => {
      // Column order = the most common calling order of the timing points in this direction.
      const counts = new Map<string, number>();
      for (const o of order) counts.set(o.join(","), (counts.get(o.join(",")) ?? 0) + 1);
      const best = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)[0][0].split(",").map(Number);
      const cols = [...best, ...points.map((_, i) => i).filter((i) => !best.includes(i) && rows.some((r) => r.times[i] !== null))];
      const firstTime = (r: GridRow) => Math.min(...r.times.filter((x): x is number => x !== null && x >= nowS));
      return {
        route,
        direction,
        columns: cols.map((i) => points[i]),
        rows: rows
          .map((r) => ({ ...r, times: cols.map((i) => r.times[i]) }))
          .sort((a, b) => firstTime(a) - firstTime(b)),
      };
    })
    .sort((a, b) => a.route.localeCompare(b.route) || a.direction.localeCompare(b.direction));
}

export interface RouteTimetableProps {
  pack: BusPack;
  now?: number;
  live?: LiveDelays;
  routes?: string[];
}

function Cell({ s, delayS, nowS }: { s: number | null; delayS: number | null; nowS: number }) {
  if (s === null) return <td aria-label="not served">–</td>;
  const past = s < nowS;
  if (delayS !== null && Math.abs(delayS) >= 60) {
    const liveS = s + delayS;
    const mins = Math.round(delayS / 60);
    return (
      <td data-live="true" aria-label={`${fmtClock(s)} scheduled, live ${fmtClock(liveS)}`} style={{ opacity: past ? 0.5 : 1 }}>
        <s>{fmtClock(s)}</s> <strong>{fmtClock(liveS)}</strong> <small>{mins > 0 ? `+${mins}` : mins}</small>
      </td>
    );
  }
  return (
    <td data-live={delayS !== null ? "true" : undefined} style={{ opacity: past ? 0.5 : 1 }}>
      {fmtClock(s)}
    </td>
  );
}

export function RouteTimetable({ pack, now, live, routes }: RouteTimetableProps) {
  const nowMs = now ?? Date.now();
  const tables = timingGrid(pack, nowMs, { live, routes });
  const nowS = serviceSeconds(nowMs, serviceDateOf(nowMs));
  if (!tables.length) return <p className="empty">No A1 or A2 departures in the next 2 hours.</p>;
  return (
    <div className="route-timetable" style={{ display: "grid", gap: 16 }}>
      {tables.map((t) => (
        <section key={`${t.route}|${t.direction}`} aria-label={`${t.route} towards ${t.direction}`}>
          <h3 style={{ margin: "0 0 6px" }}>
            {t.route} <span style={{ fontWeight: 400 }}>towards {t.direction}</span>
          </h3>
          <div style={{ overflowX: "auto" }}>
            <table style={{ borderCollapse: "collapse", fontVariantNumeric: "tabular-nums", width: "100%" }}>
              <thead>
                <tr>
                  {t.columns.map((c) => (
                    <th key={c.stop} scope="col" style={{ textAlign: "left" }}>
                      {c.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {t.rows.map((r) => (
                  <tr key={`${r.tripId}@${r.serviceDate}`} data-trip={r.tripId}>
                    {r.times.map((s, i) => (
                      <Cell key={i} s={s} delayS={r.delayS} nowS={nowS} />
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ))}
    </div>
  );
}

export default RouteTimetable;
