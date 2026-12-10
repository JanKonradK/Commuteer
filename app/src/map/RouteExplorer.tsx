// A1/A2 route explorer (#132): route + direction toggles, a strip diagram of the stops with
// live buses placed between them (ghost chips for estimates, amber for bunched, #133), and
// tap a stop -> its StopBoard.

import { useMemo, useState } from "react";
import { routeColor, type BusPack, type StopGroup } from "../lib/buses";
import { type LiveBusOnMap, routeOverlay } from "../lib/liveRadar";
import { packIndex } from "../lib/packIndex";
import { projectGpsToRoute } from "../lib/realWorld";
import { liveHeadways, scheduledHeadwayMin } from "../lib/routeLive";

export const EXPLORER_ROUTES = ["A1", "A2"] as const;

export interface RouteExplorerProps {
  pack: BusPack;
  buses: LiveBusOnMap[];
  initialRoute?: (typeof EXPLORER_ROUTES)[number];
  now?: Date;
  onStop?: (group: StopGroup) => void;
}

export function RouteExplorer({ pack, buses, initialRoute = "A1", now, onStop }: RouteExplorerProps) {
  const [route, setRoute] = useState<string>(initialRoute);
  const [dir, setDir] = useState(0);
  const overlay = useMemo(() => routeOverlay(pack, route, routeColor(pack, route)), [pack, route]);
  const directions = overlay?.directions ?? [];
  const direction = directions[Math.min(dir, Math.max(0, directions.length - 1))];
  const color = routeColor(pack, route);

  const placed = useMemo(() => {
    const by = new Map<number, LiveBusOnMap[]>();
    if (!direction) return by;
    for (const b of buses) {
      if (b.route !== route || b.headsign !== direction.headsign) continue;
      const p = projectGpsToRoute(direction.stops, b.lat, b.lon);
      const i = p ? p.segmentIndex : 0;
      let list = by.get(i);
      if (!list) by.set(i, (list = []));
      list.push(b);
    }
    return by;
  }, [buses, route, direction]);

  const bunched = useMemo(() => {
    const t = now ?? new Date();
    const hw = liveHeadways(
      buses
        .filter((b) => b.route === route && b.estimate.alongM !== undefined)
        .map((b) => ({ tripId: b.tripId, route: b.route, headsign: b.headsign, stops: b.stops, alongM: b.estimate.alongM!, shape: b.shape })),
      { headwayMin: (r, h) => scheduledHeadwayMin(pack, r, h, t) },
    );
    return new Set(hw.flatMap((g) => g.buses.filter((e) => e.bunched).map((e) => e.tripId)));
  }, [buses, route, pack, now]);

  const groupOf = packIndex(pack).groupOfStop;

  return (
    <section className="board" aria-label="Route explorer">
      <div className="board-chips" role="toolbar" aria-label="Route">
        {EXPLORER_ROUTES.map((r) => (
          <button
            key={r}
            type="button"
            className="board-chip"
            aria-pressed={route === r}
            onClick={() => {
              setRoute(r);
              setDir(0);
            }}
          >
            {r}
          </button>
        ))}
      </div>
      {directions.length > 1 && (
        <div className="board-chips" role="toolbar" aria-label="Direction">
          {directions.map((d, i) => (
            <button key={d.headsign} type="button" className="board-chip" aria-pressed={i === dir} onClick={() => setDir(i)}>
              to {d.headsign}
            </button>
          ))}
        </div>
      )}
      {!direction ? (
        <p className="board-meta">No timetable for {route}.</p>
      ) : (
        <ol className="route-strip" style={{ ["--rc" as string]: color }} aria-label={`${route} stops to ${direction.headsign}`}>
          {direction.stops.map((s, i) => {
            const here = placed.get(i) ?? [];
            const group = groupOf.get(s.stopIndex);
            return (
              <li key={`${s.seq}:${s.stopId}`}>
                <button type="button" className="board-chip" onClick={() => group && onStop?.(group)}>
                  {s.name}
                </button>
                {here.map((b) => (
                  <span
                    key={b.tripId}
                    className={`strip-bus${b.hasGps ? "" : " ghost"}${bunched.has(b.tripId) ? " bunched" : ""}`}
                    aria-label={`${b.route} ${b.hasGps ? "live" : "estimated"}${bunched.has(b.tripId) ? ", bunched" : ""}`}
                  >
                    {b.route}
                  </span>
                ))}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
