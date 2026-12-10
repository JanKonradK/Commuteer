import { useEffect, useMemo, useState } from "react";
import { BrandLogo } from "../BrandLogo";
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
import { type BusBands, delayDist, loadBands, range80 } from "../lib/busOdds";
import { fetchRadarSnapshot, type LiveBusOnMap } from "../lib/liveRadar";
import { type PlannedJourney, planMultiModalJourney } from "../lib/planner";
import { clock } from "../lib/predict";
import { estimateRealWorldBus, haversineM, type RealWorldEstimate, tripStopSchedule } from "../lib/realWorld";
import { liveHeadways, type RouteLiveBus, scheduledHeadwayMin } from "../lib/routeLive";
import { load, save } from "../lib/storage";
import {
  Chip,
  delayTone,
  LIVE_REFRESH_MS,
  RefreshButton,
  RouteBar,
  RouteSelect,
  secondsSinceMidnight,
  Times,
  UpdatedText,
  useAutoRefresh,
  useNow,
} from "../ui";
import type { MapLaunchIntent } from "./MapView";
import { RouteTimetable } from "./RouteTimetable";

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
    label: "A1 · Monksland → TUS",
    fromName: "Bellanamullia",
    toName: "TUS East Campus",
    fromCoord: [53.4216, -7.9892],
    toCoord: [53.4188, -7.9052],
  },
  {
    id: "a1-stn",
    label: "A1/A2 · Station → Golden Island",
    fromName: "Athlone Stn",
    toName: "Golden Island",
    fromCoord: [53.4273, -7.9368],
    toCoord: [53.4212, -7.9317],
  },
  {
    id: "a2-coosan",
    label: "A2 · Station → Primary Care / Coosan",
    fromName: "Athlone Stn",
    toName: "Primary Care Ctr",
    fromCoord: [53.4273, -7.9368],
    toCoord: [53.4337, -7.9296],
  },
  {
    id: "466",
    label: "466 · Athlone → Ballymahon",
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

/** Compact p10–p90 arrival window indicator for bus cards (#264). */
function BusArrivalWindow({
  arriveS,
  scheduledArriveS,
  range,
}: {
  arriveS: number;
  scheduledArriveS: number;
  range: [number, number];
}) {
  const [lo, hi] = range;
  if (!(hi > lo)) return null;
  const span = Math.max(60, Math.max(hi, scheduledArriveS) - Math.min(lo, scheduledArriveS));
  const minS = Math.min(lo, scheduledArriveS);
  const pct = (s: number) => `${Math.max(0, Math.min(100, ((s - minS) / span) * 100))}%`;
  return (
    <div className="arrival-window" aria-label={`Expected arrival window ${clock(lo)} to ${clock(hi)}`}>
      <span className="muted" style={{ fontSize: "0.78rem" }}>
        Window {clock(lo)}–{clock(hi)}
      </span>
      <span
        className="window-bar"
        aria-hidden
        style={{
          position: "relative",
          display: "inline-block",
          width: 72,
          height: 6,
          borderRadius: 3,
          background: "color-mix(in srgb, var(--fg, #F4F4F6) 12%, transparent)",
          marginLeft: 8,
          verticalAlign: "middle",
        }}
      >
        <span
          style={{
            position: "absolute",
            top: 0,
            bottom: 0,
            left: pct(lo),
            right: `${100 - Math.max(0, Math.min(100, ((hi - minS) / span) * 100))}%`,
            borderRadius: 3,
            background: "var(--accent, #22D3EE)",
            opacity: 0.45,
          }}
        />
        <span
          title="Timetable"
          style={{
            position: "absolute",
            top: -1,
            bottom: -1,
            left: pct(scheduledArriveS),
            width: 2,
            background: "var(--muted, #94A3B8)",
          }}
        />
        <span
          title="Expected"
          style={{
            position: "absolute",
            top: -1,
            left: pct(arriveS),
            width: 8,
            height: 8,
            marginLeft: -4,
            borderRadius: "50%",
            background: "var(--accent, #22D3EE)",
          }}
        />
      </span>
    </div>
  );
}

/** Times (live ones get a green dot, the timetable time struck through), route and where it goes. */
export function BusCard({
  d,
  est,
  arriveRange,
  pack,
  onOpenMap,
}: {
  d: BusDeparture;
  est: RealWorldEstimate;
  arriveRange?: [number, number];
  pack: BusPack;
  onOpenMap?: (intent: MapLaunchIntent) => void;
}) {
  const now = useNow();
  const nowS = secondsSinceMidnight(new Date(now));
  const stale = d.feedStale || (!!d.feedAt && now - d.feedAt > 300_000);
  const feedLive = !stale && (d.departDelayS !== null || d.arriveDelayS !== null);
  const live = feedLive || est.source === "gps" || est.source === "gps+live";
  const depDelay = feedLive ? (d.departDelayS ?? 0) : est.source === "gps" ? est.delayS : 0;
  const arrDelay = feedLive ? (d.arriveDelayS ?? d.departDelayS ?? 0) : est.source === "gps" ? est.delayS : 0;
  const gone = d.canceled || d.skipped;
  return (
    <li className={`card ${gone ? "bad" : delayTone(live ? arrDelay / 60 : null)}`}>
      <Times
        departS={d.departS + depDelay}
        arriveS={d.arriveS + arrDelay}
        scheduledDepartS={d.departS}
        scheduledArriveS={d.arriveS}
        nowS={gone || stale ? undefined : nowS}
        live={live}
      />
      <div className="chips">
        <span className={`route${d.route === "A1" ? " r-a1" : d.route === "A2" ? " r-a2" : ""}`}>{d.route}</span>
        <span className="muted">{d.headsign}</span>
        {est.source === "gps" && <Chip tone="good">GPS-tracked</Chip>}
        {gone && <Chip tone="bad">{d.canceled ? "Cancelled" : "Stop not served"}</Chip>}
      </div>
      {!gone && arriveRange && (
        <BusArrivalWindow arriveS={d.arriveS + arrDelay} scheduledArriveS={d.arriveS} range={arriveRange} />
      )}
      {!gone && <LiveLine pack={pack} d={d} target="board" />}
      {!gone && onOpenMap && (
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
    </li>
  );
}

/** A1 / A2 town route summary cards with scheduled + live headway (#219) and timing-point grid trigger (#220). */
function TownRouteCards({
  pack,
  liveBuses,
  nowMs,
  onOpenGrid,
}: {
  pack: BusPack;
  liveBuses: LiveBusOnMap[];
  nowMs: number;
  onOpenGrid: (route: string) => void;
}) {
  const summaries = useMemo(() => {
    const routes = ["A1", "A2"] as const;
    const liveInput: RouteLiveBus[] = liveBuses
      .filter((b) => (b.route === "A1" || b.route === "A2") && b.hasGps && !b.canceled)
      .map((b) => ({
        tripId: b.tripId,
        route: b.route,
        headsign: b.headsign,
        stops: b.stops,
        alongM: b.estimate.alongM ?? 0,
        shape: b.shape,
      }));
    const hw = liveHeadways(liveInput, {
      headwayMin: (r, h) => scheduledHeadwayMin(pack, r, h, nowMs),
    });

    return routes.map((routeName) => {
      const headsigns = new Set<string>();
      for (const [, ri, , h] of pack.trips) {
        if (pack.routes[ri]?.[1] === routeName && h) headsigns.add(h);
      }
      const schedGaps = [...headsigns]
        .map((h) => scheduledHeadwayMin(pack, routeName, h, nowMs))
        .filter((v): v is number => v !== null);
      const schedMin = schedGaps.length ? Math.round(Math.min(...schedGaps)) : null;

      const routeHw = hw.filter((x) => x.route === routeName);
      const tracked = routeHw.reduce((s, x) => s + x.buses.length, 0);
      const liveGaps = routeHw.flatMap((x) => x.buses.map((b) => b.gapAheadMin).filter((g): g is number => g !== null));
      const liveMin = liveGaps.length ? Math.round(liveGaps.reduce((s, g) => s + g, 0) / liveGaps.length) : null;

      return {
        route: routeName,
        schedText: schedMin !== null ? `every ~${schedMin} min now` : "Scheduled service",
        liveText:
          liveMin !== null
            ? `Live: every ${liveMin} min · ${tracked} tracked`
            : tracked > 0
              ? `Live: ${tracked} tracked`
              : null,
      };
    });
  }, [pack, liveBuses, nowMs]);

  return (
    <div className="town-route-cards" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 10 }}>
      {summaries.map((s) => (
        <div key={s.route} className="card" style={{ padding: "10px 12px", display: "grid", gap: 4 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
            <span className={`route ${s.route === "A1" ? "r-a1" : "r-a2"}`}>{s.route}</span>
            <button className="small-btn" onClick={() => onOpenGrid(s.route)}>
              Timetable
            </button>
          </div>
          <small className="muted">{s.schedText}</small>
          {s.liveText && <small style={{ color: "var(--good, #34D399)" }}>{s.liveText}</small>}
        </div>
      ))}
    </div>
  );
}

export function BusView({ onOpenMap }: { onOpenMap?: (intent: MapLaunchIntent) => void }) {
  const [pack, setPack] = useState<BusPack | null>(null);
  const [bands, setBands] = useState<BusBands | null>(null);
  const [route, setRoute] = useState(busPrefs.get);
  const [routeFilter, setRouteFilter] = useState<string>(() => load<string>(ROUTE_FILTER_KEY, "ALL"));
  const [gridRoute, setGridRoute] = useState<string | null>(null);
  const [liveBuses, setLiveBuses] = useState<LiveBusOnMap[]>([]);
  const [viaSuggestions, setViaSuggestions] = useState<PlannedJourney[]>([]);
  const nowMs = useNow();

  useEffect(() => {
    void loadPack().then(setPack);
    void loadBands().then(setBands).catch(() => {});
  }, []);

  // Refresh live radar buses for A1/A2 headway cards (#219).
  useEffect(() => {
    if (!pack) return;
    let alive = true;
    const loadRadar = () => {
      void fetchRadarSnapshot({ pack, bands })
        .then((snap) => {
          if (alive) setLiveBuses(snap.buses);
        })
        .catch(() => {});
    };
    loadRadar();
    const id = setInterval(loadRadar, LIVE_REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [pack, bands]);

  const groups = useMemo(() => (pack ? groupStops(pack) : []), [pack]);

  const { data, at, loading, error, refresh } = useAutoRefresh(
    async () => {
      busPrefs.set(route);
      if (!pack) return null;
      const from = groups.find((g) => g.key === route.from);
      const to = groups.find((g) => g.key === route.to);
      if (!from || !to || from === to) return { rows: [] as BoardRow[], warning: null as string | null };
      const now = new Date();
      const deps = busDepartures(pack, from, to, now, 720, 120);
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
      liveBuses,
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
  }, [pack, data, groups, route, liveBuses, bands]);

  if (!pack) return <Skeleton cards={3} lines={2} label="Loading timetable" />;

  if (gridRoute) {
    const liveDelayMap = new Map<string, number>();
    for (const b of liveBuses) {
      if (b.route === gridRoute && b.estimate.source !== "timetable") liveDelayMap.set(b.tripId, b.estimate.delayS);
    }
    return (
      <section>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
          <button className="small-btn" onClick={() => setGridRoute(null)}>
            Back to buses
          </button>
          <span className="muted">{gridRoute} next 2 h timing points</span>
        </div>
        <RouteTimetable pack={pack} now={nowMs} live={liveDelayMap} routes={[gridRoute]} />
      </section>
    );
  }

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
    .slice(0, 6);

  const selectFilter = (r: string) => {
    setRouteFilter(r);
    save(ROUTE_FILTER_KEY, r);
  };

  return (
    <section>
      <TownRouteCards pack={pack} liveBuses={liveBuses} nowMs={nowMs} onOpenGrid={setGridRoute} />

      <RouteBar
        from={picker("from")}
        to={picker("to")}
        onSwap={() => setRoute({ from: route.to, to: route.from })}
        side={<RefreshButton loading={loading} onRefresh={refresh} />}
      />

      <div className="choices" aria-label="Quick Athlone routes">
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
            All routes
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
          <div className="empty-state" style={{ display: "grid", justifyItems: "center", gap: 10, padding: "18px 12px", textAlign: "center" }}>
            <BrandLogo variant="mono" size={28} label="" />
            <p className="notice" style={{ margin: 0 }}>
              No direct buses in the next 12 h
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
                            <span key={idx} className={`route${l.label === "A1" ? " r-a1" : l.label === "A2" ? " r-a2" : ""}`}>
                              {l.label}
                            </span>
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
          <ul>
            {visibleRows.map(({ d, est, arriveRange }) => (
              <BusCard
                key={`${d.tripId}-${d.serviceDate}-${d.fromSeq}`}
                d={d}
                est={est}
                arriveRange={arriveRange}
                pack={pack}
                onOpenMap={onOpenMap}
              />
            ))}
          </ul>
        ))
      )}
    </section>
  );
}
