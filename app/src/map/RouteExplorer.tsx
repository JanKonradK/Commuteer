// A1/A2 route explorer (#132): route + direction toggles, a strip diagram of the stops with
// live buses placed between them (ghost chips for estimates, amber for bunched, #133), and
// tap a stop -> its StopBoard.

import { useEffect, useMemo, useState } from "react";
import { type BusPack, type StopGroup } from "../lib/buses";
import { resolveRouteColor } from "../brand";
import { type LiveBusOnMap, routeOverlay } from "../lib/liveRadar";
import { packIndex } from "../lib/packIndex";
import { projectGpsToRoute } from "../lib/realWorld";
import { onMap, useTheme } from "../lib/theme";
import { liveHeadways, scheduledHeadwayMin } from "../lib/routeLive";

export const EXPLORER_ROUTES = ["A1", "A2"] as const;

export interface RouteExplorerProps {
  pack: BusPack;
  buses: LiveBusOnMap[];
  initialRoute?: (typeof EXPLORER_ROUTES)[number];
  now?: Date;
  onStop?: (group: StopGroup, route: string) => void;
}

/** Back from a stop, the list is as it was left. */
let lastSeen: { route: string; dir: number } = { route: "A1", dir: 0 };

export function RouteExplorer({ pack, buses, initialRoute, now, onStop }: RouteExplorerProps) {
  const [route, setRoute] = useState<string>(initialRoute ?? lastSeen.route);
  const [dir, setDir] = useState(initialRoute ? 0 : lastSeen.dir);
  useEffect(() => { lastSeen = { route, dir }; }, [route, dir]);
  const overlay = useMemo(() => routeOverlay(pack, route, resolveRouteColor(route)), [pack, route]);
  const directions = overlay?.directions ?? [];
  const direction = directions[Math.min(dir, Math.max(0, directions.length - 1))];
  useTheme(); // The line takes the theme's own colour.
  const color = onMap(resolveRouteColor(route));
  // By its last stop, as in Timetables.
  const endOf = (d: (typeof directions)[number]) => d.stops[d.stops.length - 1]?.name ?? d.headsign;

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
            style={route === r ? { background: resolveRouteColor(r), color: "#fff" } : undefined}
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
              To {endOf(d)}
            </button>
          ))}
        </div>
      )}
      {!direction ? (
        <p className="board-meta">No timetable for {route}.</p>
      ) : (
        <ol className="route-strip" style={{ ["--rc" as string]: color }} aria-label={`${route} stops to ${endOf(direction)}`}>
          {direction.stops.map((s, i) => {
            const here = placed.get(i) ?? [];
            const group = groupOf.get(s.stopIndex);
            return (
              <li key={`${s.seq}:${s.stopId}`}>
                <button type="button" className="strip-stop" onClick={() => group && onStop?.(group, route)}>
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
