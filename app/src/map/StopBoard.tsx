// Stop arrival board (#122): tap a stop -> the next 60 min of departures for every route and
// direction at the stop group, with live delays, "3 stops away", route filter chips, struck
// skipped/cancelled calls (#034), and "Plan from here". A row whose bus is on the map shows it there. Live data refreshes every
// 60 s only while the board is mounted (#147 boards cadence).

import { type ReactNode, useEffect, useMemo, useState } from "react";
import { type BusDeparture, type BusPack, type StopGroup, stopBoardDepartures, stopsAway, withLiveDelays } from "../lib/buses";
import { RouteBadge } from "../components/RouteBadge";
import { Icon } from "../icons";
import { byNumber, headsignText } from "../lib/format";
import { clock } from "../lib/predict";
import { tripStopSchedule } from "../lib/realWorld";
import { serviceSeconds, serviceDateOf } from "../lib/serviceClock";

export const BOARD_HORIZON_MIN = 60;
export const BOARD_REFRESH_MS = 60_000;
const NEXT_WITHIN_MIN = 36 * 60;

export interface StopBoardProps {
  pack: BusPack;
  group: StopGroup;
  /** The panel above already says which stop it is. */
  named?: boolean;
  /** Fixed clock for tests; defaults to the current time. */
  now?: Date;
  /** Shows a bus on the map. */
  onBus?: (d: BusDeparture) => void;
  /** Whether it is on the map already. */
  onMap?: (d: BusDeparture) => boolean;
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

/** The whole row is the button, where there is something to do. */
function Row({ open, label, children }: { open?: () => void; label: string; children: ReactNode }) {
  return open ? <button type="button" className="board-main" onClick={open} aria-label={label}>{children}</button> : <div className="board-main">{children}</div>;
}

export function StopBoard({ pack, group, named, now: fixedNow, onBus, onMap, onPlanFrom, fetchLive }: StopBoardProps) {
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
  const anyLive = !!live?.some((d) => d.departDelayS !== null);
  /** By its last stop, as in the list of stops. */
  const goesTo = (d: BusDeparture) => headsignText(tripStopSchedule(pack, d.tripId).at(-1)?.name ?? d.headsign);
  const routes = useMemo(() => [...new Set(scheduled.map((d) => d.route))].sort(byNumber), [scheduled]);
  const shown = filter ? rows.filter((d) => d.route === filter) : rows;
  const nowS = serviceSeconds(now, serviceDateOf(now));
  /** With nothing in the next hour, the first one after it. */
  const next = useMemo(() => (scheduled.length ? undefined : stopBoardDepartures(pack, group, now, NEXT_WITHIN_MIN)[0]), [scheduled, pack, group, now]);

  return (
    <section className="board" aria-label={`Departures from ${group.name}`}>
      {(!named || shown.length > 0 || filter) && <header>
        {!named && <h2>{group.name}</h2>}
        {(shown.length > 0 || filter) && <p className="board-meta">Next {BOARD_HORIZON_MIN} min{anyLive ? ", live times" : ", from the timetable"}</p>}
      </header>}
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
        <>
          <p className="board-meta">No departures in the next hour.</p>
          {next && (
            <ul className="board-list">
              <li className="board-row"><div className="board-main">
                <RouteBadge route={next.route} />
                <span>
                  <span className="board-dest">To {goesTo(next)}</span>
                  <span className="board-meta">{next.departS >= 86_400 ? "Tomorrow, from the timetable" : "From the timetable"}</span>
                </span>
                <span className="board-time">{clock(next.departS)}</span>
              </div></li>
            </ul>
          )}
        </>
      ) : (
        <ul className="board-list">
          {shown.map((d) => {
            const away = stopsAway(pack, d);
            const delay = delayText(d);
            const open = onBus && !d.skipped && !d.canceled && (!onMap || onMap(d)) ? () => onBus(d) : undefined;
            return (
              <li
                key={`${d.tripId}:${d.fromSeq}:${d.serviceDate}`}
                className={`board-row${d.skipped ? " skipped" : ""}${d.canceled ? " canceled" : ""}`}
                data-trip={d.tripId}
              >
                <Row open={open} label={`${d.route} to ${goesTo(d)}, ${minutesText(d, nowS)}`}>
                <RouteBadge route={d.route} />
                <span>
                  <span className="board-dest">To {goesTo(d)}</span>
                  <span className="board-meta">
                    {clock(d.departS)}
                    {delay ? `, ${delay}` : ""}
                    {away !== null ? `, ${away === 0 ? "at this stop" : `${away} stop${away === 1 ? "" : "s"} away`}` : ""}
                    {d.skipped ? ", stop skipped" : ""}
                    {d.projected ? ", projected timetable" : ""}
                  </span>
                </span>
                <span className="board-time">
                  {minutesText(d, nowS)}
                  {open && <Icon name="next" size={16} />}
                </span>
                </Row>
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
