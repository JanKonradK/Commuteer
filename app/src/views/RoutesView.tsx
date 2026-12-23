// Browse every route: a searchable list grouped by how close it is to Athlone, then a route's
// full timetable for today or tomorrow, stop by stop.

import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { RouteBadge } from "../components/RouteBadge";
import { Icon } from "../icons";
import { useBackLayer } from "../lib/backStack";
import { type BusPack } from "../lib/buses";
import { resolveRouteColor } from "../brand";
import { clock } from "../lib/predict";
import { type DayTrip, nextDepartures, routeCatalog, routeDay, type RouteArea, type RouteInfo } from "../lib/routeCatalog";
import { serviceDateOf, serviceSeconds } from "../lib/serviceClock";
import { onMap, useTheme } from "../lib/theme";
import { useNow } from "../ui";

type Mode = "bus" | "train";

const GROUPS: Record<Mode, readonly (readonly [string, readonly RouteArea[]])[]> = {
  bus: [
    ["Athlone town", ["town"]],
    ["From Athlone", ["athlone"]],
    ["Nearby", ["nearby"]],
  ],
  train: [
    ["Through Athlone", ["town", "athlone"]],
    ["Other lines", ["nearby"]],
  ],
};

const matches = (r: RouteInfo, stops: string, q: string) =>
  `${r.name} ${r.between} ${r.operator} ${stops}`.toLowerCase().includes(q);

export function RoutesView({ pack, mode }: { pack: BusPack; mode: Mode }) {
  const [query, setQuery] = useState("");
  const [openKey, setOpenKey] = useState<string | null>(null);
  const now = useNow();
  const minute = Math.floor(now / 60_000);
  const routes = useMemo(() => routeCatalog(pack), [pack]);
  const next = useMemo(() => nextDepartures(pack, minute * 60_000), [pack, minute]);
  const today = serviceDateOf(now);
  const tomorrow = useMemo(() => nextDepartures(pack, now, 1), [pack, today]);
  // Stop names, so searching "Moate" finds every route that calls there.
  const stopsOf = useMemo(() => {
    const names = new Map<number, Set<string>>();
    for (const [, route, , , calls] of pack.trips) {
      let set = names.get(route);
      if (!set) names.set(route, (set = new Set()));
      for (const c of calls) set.add(pack.stops[c[0]][1]);
    }
    return new Map(routes.map((r) => [r.key, r.indexes.flatMap((i) => [...(names.get(i) ?? [])]).join(" ")]));
  }, [pack, routes]);
  const close = () => setOpenKey(null);
  useBackLayer(openKey !== null, close);
  const open = routes.find((r) => r.key === openKey);
  if (open) return <RoutePage pack={pack} info={open} mode={mode} now={now} onBack={close} />;

  const q = query.trim().toLowerCase();
  const shown = q ? routes.filter((r) => matches(r, stopsOf.get(r.key) ?? "", q)) : routes;
  return (
    <section>
      <label className="find">
        <Icon name="search" size={18} />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={mode === "bus" ? "Route number or town" : "Line or station"}
          aria-label={mode === "bus" ? "Find a route" : "Find a line"}
        />
      </label>
      {shown.length === 0 && <p className="notice">No {mode === "bus" ? "route" : "line"} matches “{query.trim()}”</p>}
      {GROUPS[mode].map(([title, areas]) => {
        const list = shown.filter((r) => areas.includes(r.area));
        if (!list.length) return null;
        // Late in the evening every next bus is tomorrow's: said once, in the heading.
        const soon = list.filter((r) => next.get(r.key) !== undefined).length;
        const later = list.filter((r) => next.get(r.key) === undefined && tomorrow.has(r.key)).length;
        const mostTomorrow = later > soon;
        // "From Athlone": only where to.
        const far = (r: RouteInfo) => (areas.includes("athlone") && mode === "bus" && !q ? r.between.replace(/^Athlone[^–]* – /, "") : r.between);
        return (
          <section key={title} className="route-group">
            <h2>{title}{mostTomorrow && ", tomorrow"}</h2>
            <ul>
              {list.map((r) => {
                const at = next.get(r.key), then = tomorrow.get(r.key);
                return (
                  <li key={r.key}>
                    <button type="button" className="route-row" onClick={() => setOpenKey(r.key)}>
                      {mode === "bus" ? <RouteBadge route={r.name} /> : <Icon name="train" size={20} />}
                      <span className="route-text">
                        <span className="route-between">{mode === "bus" ? far(r) : r.name}</span>
                        {mode === "bus" && <span className="route-operator">{r.via ? `via ${r.via}` : r.operator}</span>}
                      </span>
                      <span className={`route-next${at === undefined && then === undefined ? " none" : ""}`}>
                        {at !== undefined ? <>{clock(at)}{mostTomorrow && <small>{at >= 86_400 ? "Tonight" : "Today"}</small>}</> : then !== undefined ? <>{clock(then)}{!mostTomorrow && <small>Tomorrow</small>}</> : "Not today"}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </section>
  );
}

/** The first trip still to finish its Athlone (or first) stop: the one you'd look for. */
function upcomingIndex(trips: DayTrip[], nowS: number): number {
  const i = trips.findIndex(({ trip, shiftS }) => trip[4][0][3] * 60 + shiftS >= nowS);
  return i < 0 ? trips.length - 1 : i;
}

function RoutePage({ pack, info, mode, now, onBack }: { pack: BusPack; info: RouteInfo; mode: Mode; now: number; onBack: () => void }) {
  // Once today's last trip has left, tomorrow is what you came for.
  const [day, setDay] = useState(() => {
    const nowS = serviceSeconds(now, serviceDateOf(now));
    return routeDay(pack, info, now, 0).some((d) => d.trips.some((t) => t.trip[4][0][3] * 60 + t.shiftS >= nowS)) ? 0 : 1;
  });
  const [dir, setDir] = useState(0);
  const [turns, setTurns] = useState(0);
  const [picked, setPicked] = useState<string | null>(null);
  const today = serviceDateOf(now);
  const nowS = serviceSeconds(now, today);
  const directions = useMemo(() => routeDay(pack, info, now, day), [pack, info, today, day]);
  const direction = directions[Math.min(dir, directions.length - 1)];
  const trips = direction?.trips ?? [];
  const chosen = trips.find((t) => t.trip[0] === picked) ?? trips[upcomingIndex(trips, nowS)];
  // Trips that join part-way ("09:25 from Athenry") say so.
  const usualStart = useMemo(() => {
    const n = new Map<number, number>();
    for (const t of trips) n.set(t.trip[4][0][0], (n.get(t.trip[4][0][0]) ?? 0) + 1);
    return [...n].sort((a, b) => b[1] - a[1])[0]?.[0];
  }, [direction]);
  useTheme(); // The line takes the theme's own colour.
  const chosenRef = useRef<HTMLButtonElement>(null);
  const color = mode === "train" ? "var(--route-rail)" : resolveRouteColor(info.name);

  useEffect(() => {
    chosenRef.current?.scrollIntoView?.({ inline: "center", block: "nearest" });
  }, [chosen?.trip[0], dir, day]);

  const choice = (label: ReactNode, on: boolean, onClick: () => void, key: string) => (
    <button key={key} type="button" className={on ? "on" : ""} aria-pressed={on} onClick={onClick}>
      {label}
    </button>
  );

  return (
    <section className="route-page">
      <header className="route-page-head">
        <button type="button" className="icon-button" aria-label="All routes" onClick={onBack}>
          <span className="back-chevron"><Icon name="chevron" size={24} /></span>
        </button>
        {mode === "bus" && <RouteBadge route={info.name} />}
        <h2>{directions.length === 2 && direction ? `To ${direction.to}` : mode === "bus" ? info.between : info.name}</h2>
        {directions.length === 2 && direction && (
          <button type="button" className="icon-button round" aria-label={`Show the way to ${directions[direction === directions[0] ? 1 : 0].to}`}
            onClick={() => { setDir(direction === directions[0] ? 1 : 0); setTurns(turns + 1); setPicked(null); }}>
            <span className="swap-rotor" style={{ transform: `rotate(${turns * 180}deg)` }}><Icon name="swap" size={22} /></span>
          </button>
        )}
      </header>
      <div className="choices" role="group" aria-label="Day">
        {["Today", "Tomorrow"].map((d, i) => choice(d, day === i, () => setDay(i), d))}
      </div>
      {!direction ? (
        <p className="notice">{day ? "Doesn’t run tomorrow" : "Doesn’t run today"}</p>
      ) : (
        <>
          {directions.length > 2 && (
            <div className="choices" role="group" aria-label="Direction">
              {directions.map((d, i) => choice(`To ${d.to}`, d === direction, () => { setDir(i); setPicked(null); }, d.to))}
            </div>
          )}
          <div className="trip-times" role="group" aria-label="Departures">
            {trips.map((t) => {
              const on = t === chosen;
              const s = t.trip[4][0][3] * 60 + t.shiftS;
              return (
                <button
                  key={t.trip[0]}
                  ref={on ? chosenRef : undefined}
                  type="button"
                  className={`${on ? "on" : ""}${s < nowS ? " past" : ""}`}
                  aria-pressed={on}
                  onClick={() => setPicked(t.trip[0])}
                >
                  {clock(s)}
                  {t.trip[4][0][0] !== usualStart && <small>{pack.stops[t.trip[4][0][0]][1]}</small>}
                </button>
              );
            })}
          </div>
          {chosen && (
            <ol className="stop-times" style={{ ["--rc" as string]: onMap(color) }}>
              {chosen.trip[4].map((c, i, all) => {
                const s = (i === all.length - 1 ? c[2] : c[3]) * 60 + chosen.shiftS;
                const rule = c[5] ?? 0;
                return (
                  <li key={c[1]} className={s < nowS ? "past" : ""}>
                    <span className="numeral">{clock(s)}</span>
                    <span className="node" aria-hidden />
                    <span>
                      {pack.stops[c[0]][1]}
                      {rule > 0 && <small>{rule === 1 ? "Set down only" : rule === 2 ? "Pick up only" : "Doesn’t stop for passengers"}</small>}
                    </span>
                  </li>
                );
              })}
            </ol>
          )}
        </>
      )}
    </section>
  );
}
