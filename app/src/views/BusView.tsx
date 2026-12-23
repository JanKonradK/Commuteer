import { type ReactNode, Fragment, useEffect, useMemo, useState } from "react";
import { BrandLogo } from "../BrandLogo";
import { ArrivalWindowBar } from "../components/ArrivalWindowBar";
import { DayBreak, DepartureRow } from "../components/DepartureRow";
import { RouteBadge } from "../components/RouteBadge";
import { Skeleton } from "../components/Skeleton";
import { Icon } from "../icons";
import { LiveLine } from "../LiveBus";
import {
  type BusDeparture,
  type BusPack,
  busDepartures,
  busPrefs,
  groupStops,
  loadPack,
  packExpired,
  type StopGroup,
  upcomingBuses,
  withLiveDelays,
} from "../lib/buses";
import { type BusBands, delayDist, range80 } from "../lib/busOdds";
import { loadBands } from "../lib/dataBundle";
import { type PlannedJourney, planMultiModalJourney } from "../lib/planner";
import { clock } from "../lib/predict";
import { estimateRealWorldBus, haversineM, type RealWorldEstimate, tripStopSchedule } from "../lib/realWorld";
import { load, save } from "../lib/storage";
import { useBundlePart } from "../lib/useBundlePart";
import {
  LIVE_REFRESH_MS,
  RefreshButton,
  RouteBar,
  RouteSelect,
  secondsSinceMidnight,
  UpdatedText,
  useAutoRefresh,
  useNow,
} from "../ui";
import type { MapLaunchIntent } from "./MapView";

export interface AthlonePreset {
  id: string;
  label: string;
  fromName: string;
  toName: string;
  fromCoord: readonly [number, number];
  toCoord: readonly [number, number];
}

/** Quick Athlone route presets resolved by nearest stop group to POI coordinates (#222). */
export const ATHLONE_PRESETS: readonly AthlonePreset[] = [
  {
    id: "a1-east",
    label: "Monksland – TUS",
    fromName: "Bellanamullia",
    toName: "TUS East Campus",
    fromCoord: [53.4216, -7.9892],
    toCoord: [53.4188, -7.9052],
  },
  {
    id: "a1-stn",
    label: "Station – Golden Island",
    fromName: "Athlone Stn",
    toName: "Golden Island",
    fromCoord: [53.4273, -7.9368],
    toCoord: [53.4212, -7.9317],
  },
  {
    id: "a2-coosan",
    label: "Station – Coosan",
    fromName: "Athlone Stn",
    toName: "Primary Care Ctr",
    fromCoord: [53.4273, -7.9368],
    toCoord: [53.4337, -7.9296],
  },
  {
    id: "466",
    label: "Station – Ballymahon",
    fromName: "Athlone Stn",
    toName: "Ballymahon",
    fromCoord: [53.4273, -7.9368],
    toCoord: [53.5625, -7.7642],
  },
];

const ROUTE_FILTER_KEY = "bus-route-filter-v1";

function nearestGroup(groups: StopGroup[], pack: BusPack, coord: readonly [number, number]): StopGroup | null {
  let best: StopGroup | null = null;
  let bestD = Infinity;
  for (const g of groups) {
    const s = pack.stops[g.stops[0]];
    if (!s) continue;
    const d = haversineM(coord[0], coord[1], s[2], s[3]);
    if (d < bestD) {
      bestD = d;
      best = g;
    }
  }
  return best;
}

/** Resolve a preset to stop groups by exact name first, then nearest stop group to POI coordinates (#222). */
export function resolvePresetStops(
  groups: StopGroup[],
  pack: BusPack,
  preset: AthlonePreset,
): { from: StopGroup; to: StopGroup } | null {
  const from =
    groups.find((g) => g.name.toLowerCase() === preset.fromName.toLowerCase()) ??
    nearestGroup(groups, pack, preset.fromCoord);
  const to =
    groups.find((g) => g.name.toLowerCase() === preset.toName.toLowerCase()) ??
    nearestGroup(groups, pack, preset.toCoord);
  if (!from || !to || from.key === to.key) return null;
  return { from, to };
}

export interface BoardRow {
  d: BusDeparture;
  /** Estimated once per refresh in the loader, never during render (#078). */
  est: RealWorldEstimate;
  /** 80% arrival window [p10S, p90S] from empirical bus bands (#264). */
  arriveRange?: [number, number];
}

/** One estimate per departure, computed when the board loads. */
export function estimateBoard(pack: BusPack, deps: BusDeparture[], now: Date, bands?: BusBands | null): BoardRow[] {
  const nowMs = now.getTime();
  const nowS = secondsSinceMidnight(now);
  return deps.map((d) => {
    const est = estimateRealWorldBus({
      tripId: d.tripId,
      route: d.route,
      stops: tripStopSchedule(pack, d.tripId),
      vehicle: d.vehicle,
      tfiDelayS: d.departDelayS ?? d.arriveDelayS,
      leadMin: Math.max(0, (d.departS - nowS) / 60),
      nowMs,
      nowS,
      serviceDate: d.serviceDate,
      bands,
    });
    let arriveRange: [number, number] | undefined;
    if (bands) {
      const dist = delayDist(bands, {
        route: d.route,
        leadMin: Math.max(0, (d.arriveS - nowS) / 60),
        liveDelayMin: est.source !== "timetable" ? est.delayS / 60 : null,
        scheduledAt: nowMs + (d.arriveS - nowS) * 1000,
      });
      const [lo, hi] = range80(dist);
      arriveRange = [d.arriveS + lo * 60, d.arriveS + hi * 60];
    }
    return { d, est, arriveRange };
  });
}

/** One bus: times, route, where it goes and when it's likely to get there. Tap for more. */
export function BusCard({
  d,
  est,
  arriveRange,
  pack,
  onOpenMap,
  said,
}: {
  d: BusDeparture;
  /** Its route and where it goes are the same on every row, and stand over the list. */
  said?: boolean;
  est: RealWorldEstimate;
  arriveRange?: [number, number];
  pack: BusPack;
  onOpenMap?: (intent: MapLaunchIntent) => void;
}) {
  const now = useNow();
  const nowS = secondsSinceMidnight(new Date(now));
  const stale = d.feedStale || (!!d.feedAt && now - d.feedAt > 300_000);
  const feedLive = !stale && (d.departDelayS !== null || d.arriveDelayS !== null);
  const gps = est.source === "gps" || est.source === "gps+live";
  const live = feedLive || gps;
  const depDelay = feedLive ? (d.departDelayS ?? 0) : est.source === "gps" ? est.delayS : 0;
  const arrDelay = feedLive ? (d.arriveDelayS ?? d.departDelayS ?? 0) : est.source === "gps" ? est.delayS : 0;
  const gone = d.canceled || d.skipped;
  const arriveS = d.arriveS + arrDelay;
  const [lo, hi] = arriveRange ?? [0, 0];
  const range = !gone && hi > lo;
  return (
    <DepartureRow
      departS={d.departS + depDelay}
      arriveS={arriveS}
      scheduledDepartS={d.departS}
      scheduledArriveS={d.arriveS}
      nowS={gone || stale ? undefined : nowS}
      live={live && !gone}
      gone={gone}
      badge={said ? undefined : <RouteBadge route={d.route} />}
      to={said ? undefined : d.headsign}
      status={
        gone ? <span className="bad">{d.canceled ? "Cancelled" : "Stop not served"}</span> : range ? `Usually ${clock(lo)}–${clock(hi)}` : null
      }
    >
      {!gone && (range || onOpenMap) && (
        <>
          <LiveLine pack={pack} d={d} target="board" />
          {range && (
            <div className="likely">
              <ArrivalWindowBar lo={(lo - d.arriveS) / 60} mid={arrDelay / 60} hi={(hi - d.arriveS) / 60} scheduledS={d.arriveS} />
              <p>
                8 times in 10 it arrives between {clock(lo)} and {clock(hi)}. {live ? "Uses its live position." : "Not tracked yet."}
              </p>
            </div>
          )}
          {onOpenMap && (
            <div className="bus-card-actions">
              <button
                className="small-btn"
                onClick={() => onOpenMap({ mode: "focus-bus", tripId: d.tripId, route: d.route, ts: Date.now() })}
              >
                <Icon name="map" size={14} /> Show on map
              </button>
              <button
                className="small-btn"
                onClick={() =>
                  onOpenMap({ mode: "onboard", tripId: d.tripId, route: d.route, serviceDate: d.serviceDate, ts: Date.now() })
                }
              >
                <Icon name="bus" size={14} /> I’m on this bus
              </button>
            </div>
          )}
        </>
      )}
    </DepartureRow>
  );
}

export function BusView({ onOpenMap, all }: { onOpenMap?: (intent: MapLaunchIntent) => void; /** Opens the list of every route. */ all?: ReactNode }) {
  const pack = useBundlePart("pack", loadPack);
  const bands = useBundlePart("bands", loadBands);
  const [route, setRoute] = useState(busPrefs.get);
  const [routeFilter, setRouteFilter] = useState<string>(() => load<string>(ROUTE_FILTER_KEY, "ALL"));
  const [viaSuggestions, setViaSuggestions] = useState<PlannedJourney[]>([]);

  const groups = useMemo(() => (pack ? groupStops(pack) : []), [pack]);

  const { data, at, loading, error, refresh } = useAutoRefresh(
    async () => {
      busPrefs.set(route);
      if (!pack) return null;
      const from = groups.find((g) => g.key === route.from);
      const to = groups.find((g) => g.key === route.to);
      if (!from || !to || from === to) return { rows: [] as BoardRow[], warning: null as string | null };
      const now = new Date();
      // To the end of tomorrow, as on the map: in the evening the next bus is often a day away.
      const deps = busDepartures(pack, from, to, now, 2880 - now.getHours() * 60 - now.getMinutes(), 120).slice(0, 40);
      try {
        const live = upcomingBuses(await withLiveDelays(deps, 8000, { pack }), now).slice(0, 12);
        // #031: an old feed keeps the board (and fresh buses) instead of wiping it.
        const warning = live.some((d) => d.feedStale) ? "Live times delayed" : null;
        return { rows: estimateBoard(pack, live, new Date(), bands), warning };
      } catch (e) {
        return {
          rows: estimateBoard(pack, upcomingBuses(deps, now).slice(0, 12), now, bands),
          warning: e instanceof Error ? `${e.message} · showing timetable` : "Live buses unavailable · showing timetable",
        };
      }
    },
    [route, pack, bands],
    LIVE_REFRESH_MS,
    `${route.from}>${route.to}`,
  );

  // #223: when no direct bus exists for the selected pair, compute top 2 one-change suggestions.
  useEffect(() => {
    if (!pack || !data || data.rows.length > 0) {
      setViaSuggestions([]);
      return;
    }
    const from = groups.find((g) => g.key === route.from);
    const to = groups.find((g) => g.key === route.to);
    if (!from || !to || from === to) {
      setViaSuggestions([]);
      return;
    }
    const fs = pack.stops[from.stops[0]];
    const ts = pack.stops[to.stops[0]];
    if (!fs || !ts) return;
    let alive = true;
    void planMultiModalJourney({
      from: { id: `stop:${from.key}`, name: from.name, subtitle: "Bus stop", kind: "stop", lat: fs[2], lon: fs[3], stopGroupKey: from.key },
      to: { id: `stop:${to.key}`, name: to.name, subtitle: "Bus stop", kind: "stop", lat: ts[2], lon: ts[3], stopGroupKey: to.key },
      pack,
      liveBuses: [],
      traffic: [],
      bands,
      maxResults: 4,
    })
      .then((res) => {
        if (!alive) return;
        const oneChange = res.filter((j) => j.transfers === 1).slice(0, 2);
        setViaSuggestions(oneChange.length ? oneChange : res.filter((j) => j.transfers >= 1).slice(0, 2));
      })
      .catch(() => {
        if (alive) setViaSuggestions([]);
      });
    return () => {
      alive = false;
    };
  }, [pack, data, groups, route, bands]);

  if (!pack) return <Skeleton cards={3} lines={2} label="Loading timetable" />;

  const stopOptions = groups.map((g) => [g.key, g.name] as const);
  const picker = (key: "from" | "to") => (
    <RouteSelect
      label={key === "from" ? "From" : "To"}
      value={route[key]}
      options={stopOptions}
      onChange={(v) => setRoute({ ...route, [key]: v })}
    />
  );

  // #221: route filter chips for routes serving the selected pair (persisted).
  const servingRoutes = data ? [...new Set(data.rows.map((r) => r.d.route))].sort() : [];
  const activeFilter = routeFilter !== "ALL" && servingRoutes.includes(routeFilter) ? routeFilter : "ALL";
  const visibleRows = (data?.rows ?? [])
    .filter((r) => activeFilter === "ALL" || r.d.route === activeFilter)
    .slice(0, 10);

  const selectFilter = (r: string) => {
    setRouteFilter(r);
    save(ROUTE_FILTER_KEY, r);
  };

  const sameBus = visibleRows.length > 1 && visibleRows.every(({ d }) => d.route === visibleRows[0].d.route && d.headsign === visibleRows[0].d.headsign);
  return (
    <section>
      <RouteBar
        from={picker("from")}
        to={picker("to")}
        onSwap={() => setRoute({ from: route.to, to: route.from })}
        side={<RefreshButton loading={loading} onRefresh={refresh} />}
      />

      <div className="choices" aria-label="Quick Athlone routes">
        {all}
        {ATHLONE_PRESETS.map((p) => {
          const resolved = resolvePresetStops(groups, pack, p);
          if (!resolved) return null;
          const active = route.from === resolved.from.key && route.to === resolved.to.key;
          return (
            <button
              key={p.id}
              className={active ? "on" : ""}
              onClick={() => setRoute({ from: resolved.from.key, to: resolved.to.key })}
            >
              {p.label}
            </button>
          );
        })}
      </div>

      {servingRoutes.length > 1 && (
        <div className="choices" aria-label="Filter by route">
          <button className={activeFilter === "ALL" ? "on" : ""} onClick={() => selectFilter("ALL")}>
            Any bus
          </button>
          {servingRoutes.map((r) => (
            <button key={r} className={activeFilter === r ? "on" : ""} onClick={() => selectFilter(r)}>
              {r}
            </button>
          ))}
        </div>
      )}

      {data?.warning === "Live times delayed" && !error ? (
        <p className="route-warning" role="status">
          Live times delayed
        </p>
      ) : (
        (error || data?.warning) && (
          <p className="route-warning" role="status">
            <UpdatedText at={at} loading={false} stale />
          </p>
        )
      )}
      {packExpired(pack, new Date()) && <p className="route-warning">Bus timetable out of date</p>}

      {loading && !data ? (
        <Skeleton cards={3} lines={2} label="Loading buses" />
      ) : (
        data &&
        (visibleRows.length === 0 ? (
          <div className="empty">
            <BrandLogo variant="mono" size={28} label="" />
            <p className="muted">
              No direct buses today or tomorrow
            </p>
            {viaSuggestions.length > 0 && (
              <div style={{ width: "100%", textAlign: "left", display: "grid", gap: 8 }}>
                <small className="muted">With one change</small>
                <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 8 }}>
                  {viaSuggestions.map((j) => {
                    const transit = j.legs.filter((l) => l.kind !== "walk");
                    return (
                      <li key={j.id} className="card" style={{ padding: "10px 12px", display: "grid", gap: 4 }}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                          <strong>
                            {clock(j.departS)} → {clock(j.arriveS)}
                          </strong>
                          <span className="muted">{j.durationMin} min</span>
                        </div>
                        <div className="chips">
                          {transit.map((l, idx) => (
                            <RouteBadge key={idx} route={l.label} />
                          ))}
                          {transit.length >= 2 && <span className="muted">via {transit[0].toName}</span>}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
          </div>
        ) : (
          <>
          {sameBus && <p className="deps-way"><RouteBadge route={visibleRows[0].d.route} />to {visibleRows[0].d.headsign}</p>}
          <ul className="deps">
            {visibleRows.map(({ d, est, arriveRange }, i) => (
              <Fragment key={`${d.tripId}-${d.serviceDate}-${d.fromSeq}`}>
              <DayBreak s={d.departS} prevS={visibleRows[i - 1]?.d.departS} />
              <BusCard
                d={d}
                est={est}
                arriveRange={arriveRange}
                pack={pack}
                onOpenMap={onOpenMap}
                said={sameBus}
              />
              </Fragment>
            ))}
          </ul>
          </>
        ))
      )}
    </section>
  );
}
