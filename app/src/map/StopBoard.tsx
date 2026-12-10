// Stop arrival board (#122): tap a stop -> the next 60 min of departures for every route and
// direction at the stop group, with live delays, "3 stops away", route filter chips, struck
// skipped/cancelled calls (#034), and "Ride" / "Plan from here". Live data refreshes every
// 60 s only while the board is mounted (#147 boards cadence).

import { useEffect, useMemo, useState } from "react";
import { type BusDeparture, type BusPack, routeColor, type StopGroup, stopBoardDepartures, stopsAway, withLiveDelays } from "../lib/buses";
import { clock } from "../lib/predict";
import { serviceSeconds, serviceDateOf } from "../lib/serviceClock";

export const BOARD_HORIZON_MIN = 60;
export const BOARD_REFRESH_MS = 60_000;

export interface StopBoardProps {
  pack: BusPack;
  group: StopGroup;
  /** Fixed clock for tests; defaults to the current time. */
  now?: Date;
  onRide?: (d: BusDeparture) => void;
  onPlanFrom?: (group: StopGroup) => void;
  /** Live enrichment; defaults to `withLiveDelays` (pass `null` to stay timetable-only). */
  fetchLive?: ((deps: BusDeparture[]) => Promise<BusDeparture[]>) | null;
}

function minutesText(d: BusDeparture, nowS: number): string {
  const due = d.departS + (d.departDelayS ?? 0);
  const min = Math.round((due - nowS) / 60);
  return min <= 0 ? "Due" : `${min} min`;
}

function delayText(d: BusDeparture): string | null {
  if (d.canceled) return "Cancelled";
  if (d.departDelayS === null) return null;
  const m = Math.round(d.departDelayS / 60);
  return m > 0 ? `+${m} min` : m < 0 ? `${-m} min early` : "On time";
}

export function StopBoard({ pack, group, now: fixedNow, onRide, onPlanFrom, fetchLive }: StopBoardProps) {
  const [tick, setTick] = useState(0);
  const now = useMemo(() => fixedNow ?? new Date(), [fixedNow, tick]);
  const scheduled = useMemo(() => stopBoardDepartures(pack, group, now, BOARD_HORIZON_MIN), [pack, group, now]);
  const [live, setLive] = useState<BusDeparture[] | null>(null);
  const [filter, setFilter] = useState<string | null>(null);

  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), BOARD_REFRESH_MS);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    let alive = true;
    setLive(null);
    const f = fetchLive === undefined ? (deps: BusDeparture[]) => withLiveDelays(deps, 8000, { pack }) : fetchLive;
    if (f && scheduled.length) {
      f(scheduled)
        .then((r) => alive && setLive(r))
        .catch(() => undefined);
    }
    return () => {
      alive = false;
    };
  }, [scheduled, fetchLive, pack]);

  const rows = live ?? scheduled;
  const routes = useMemo(() => [...new Set(scheduled.map((d) => d.route))].sort(), [scheduled]);
  const shown = filter ? rows.filter((d) => d.route === filter) : rows;
  const nowS = serviceSeconds(now, serviceDateOf(now));

  return (
    <section className="board" aria-label={`Departures from ${group.name}`}>
      <header>
        <h2>{group.name}</h2>
        <p className="board-meta">Next {BOARD_HORIZON_MIN} min · all routes{live ? " · live" : ""}</p>
      </header>
      {routes.length > 1 && (
        <div className="board-chips" role="toolbar" aria-label="Filter by route">
          <button type="button" className="board-chip" aria-pressed={filter === null} onClick={() => setFilter(null)}>
            All
          </button>
          {routes.map((r) => (
            <button key={r} type="button" className="board-chip" aria-pressed={filter === r} onClick={() => setFilter(filter === r ? null : r)}>
              {r}
            </button>
          ))}
        </div>
      )}
      {shown.length === 0 ? (
        <p className="board-meta">No departures in the next hour.</p>
      ) : (
        <ul className="board-list">
          {shown.map((d) => {
            const away = stopsAway(pack, d);
            const delay = delayText(d);
            const struck = d.skipped || d.canceled;
            return (
              <li
                key={`${d.tripId}:${d.fromSeq}:${d.serviceDate}`}
                className={`board-row${d.skipped ? " skipped" : ""}${d.canceled ? " canceled" : ""}`}
                data-trip={d.tripId}
              >
                <span className="board-route" style={{ ["--rc" as string]: routeColor(pack, d.route) }}>
                  {d.route}
                </span>
                <span>
                  <span className="board-dest">{d.headsign}</span>
                  <span className="board-meta">
                    {" "}
                    · {clock(d.departS)}
                    {delay ? ` · ${delay}` : ""}
                    {away !== null ? ` · ${away === 0 ? "at this stop" : `${away} stop${away === 1 ? "" : "s"} away`}` : ""}
                    {d.skipped ? " · stop skipped" : ""}
                    {d.projected ? " · projected timetable" : ""}
                  </span>
                </span>
                <span className="board-time">
                  {minutesText(d, nowS)}
                  {!struck && onRide && (
                    <span className="board-actions">
                      <button type="button" className="small-btn" onClick={() => onRide(d)} aria-label={`Ride ${d.route} to ${d.headsign}`}>
                        Ride
                      </button>
                    </span>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {onPlanFrom && (
        <button type="button" className="small-btn" onClick={() => onPlanFrom(group)}>
          Plan from here
        </button>
      )}
    </section>
  );
}
