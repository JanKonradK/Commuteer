import { useEffect, useState } from "react";
import { BrandLogo } from "../BrandLogo";
import { Skeleton } from "../components/Skeleton";
import { type DeparturesResult, loadDepartures } from "../lib/departures";
import { cachedStationList, hasLiveInfo, type Station, stationsCached } from "../lib/irishRail";
import { loadModel } from "../lib/model";
import { clock, expectedTimeS, type Prediction } from "../lib/predict";
import { load, save } from "../lib/storage";
import {
  Chip,
  REFRESH_MS,
  RefreshButton,
  RouteBar,
  RouteSelect,
  StatusBanner,
  Times,
  UpdatedText,
  useAutoRefresh,
  secondsSinceMidnight,
} from "../ui";

const FALLBACK_STATIONS: Station[] = [
  { code: "ATLNE", name: "Athlone", codes: ["ATLNE"] },
  { code: "HSTON", name: "Dublin Heuston", codes: ["HSTON"] },
];

/**
 * Scheduled and expected departure on the day closest to `nowS` (#023), so a 00:05 train
 * viewed at 23:55 is 10 min away, not 23 h 50 min ago. Uses the operator's expected
 * departure, falling back to the board delay.
 */
export function trainDepartTimes(p: Prediction, nowS: number): { scheduledS: number; departS: number } {
  const [h, m] = p.train.schDepart.split(":").map(Number);
  const naive = (h * 60 + m) * 60;
  // Scheduled times may genuinely be 00:00 (expectedTimeS treats that as "no value").
  const scheduledS = Number.isFinite(naive) ? naive + Math.round((nowS - naive) / 86_400) * 86_400 : nowS;
  return {
    scheduledS,
    departS: expectedTimeS(p.train.expDepart, scheduledS) ?? scheduledS + Math.max(0, p.train.lateMin) * 60,
  };
}

function tone(p: Prediction): "good" | "ok" | "bad" {
  return p.chanceOnTime >= 0.8 ? "good" : p.chanceOnTime >= 0.5 ? "ok" : "bad";
}

/**
 * Reusable animated arrival window (#264, #294): p10–p90 band via GPU `translateX() scaleX()`,
 * median dot via GPU `translateX()`, and white timetable tick.
 */
export function ArrivalWindowBar({
  lo,
  mid,
  hi,
  scheduledS,
}: {
  lo: number;
  mid: number;
  hi: number;
  scheduledS: number;
}) {
  const min = Math.min(lo, 0) - 2;
  const max = Math.max(hi, 0) + 2;
  const span = Math.max(1, max - min);
  const frac = (d: number) => Math.max(0, Math.min(1, (d - min) / span));
  const loF = frac(lo);
  const hiF = frac(hi);
  const midF = frac(mid);
  const tickF = frac(0);
  const at = (d: number) => clock(scheduledS + d * 60);
  return (
    <div
      className="window"
      role="img"
      aria-label={`Likely arrival ${at(lo)} to ${at(hi)}; timetable ${clock(scheduledS)}`}
    >
      <div
        className="band"
        style={{ transform: `translateX(${(loF * 100).toFixed(2)}%) scaleX(${Math.max(0.01, hiF - loF).toFixed(4)})` }}
      />
      <div className="tick" style={{ left: `${(tickF * 100).toFixed(2)}%` }} />
      <div className="dot-track" style={{ transform: `translateX(${(midF * 100).toFixed(2)}%)` }}>
        <div className="dot" />
      </div>
    </div>
  );
}

/** The likely arrival window drawn against the timetable (the white tick). */
export function ArrivalWindow({ p }: { p: Prediction }) {
  const [lo, mid, hi] = p.arrivalDelay;
  return <ArrivalWindowBar lo={lo} mid={mid} hi={hi} scheduledS={p.scheduledArrivalS} />;
}

function TrainCard({ p, legend, stale }: { p: Prediction; legend: boolean; stale: boolean }) {
  const [lo, mid, hi] = p.arrivalDelay;
  const nowS = secondsSinceMidnight();
  const { scheduledS, departS } = trainDepartTimes(p, nowS);
  const chance = Math.round(p.chanceOnTime * 10) * 10; // nearest 10%
  return (
    <li className={`card ${tone(p)}`} aria-label={`Train ${p.train.code}`}>
      <Times
        departS={departS}
        scheduledDepartS={scheduledS}
        arriveS={p.liveArrivalS ?? p.scheduledArrivalS + mid * 60}
        scheduledArriveS={p.scheduledArrivalS}
        nowS={stale ? undefined : nowS}
        live={!stale && hasLiveInfo(p.train)}
      />
      <div className="chips">
        <span className="route r-train">{p.train.code}</span>
        <Chip tone={tone(p)} title="Chance it arrives on time">
          <span className="numeral">{chance}%</span>
        </Chip>
      </div>
      {p.train.lastLocation && !stale && (
        <p className="live-line">
          <span className="live-dot" aria-hidden />
          <span>{p.train.lastLocation}</span>
        </p>
      )}
      <ArrivalWindow p={p} />
      <div className="window-labels">
        <span className="numeral">
          {clock(p.scheduledArrivalS + lo * 60)}–{clock(p.scheduledArrivalS + hi * 60)}
        </span>
        {legend && (
          <span className="legend">
            <i className="tick-key" /> timetable
          </span>
        )}
      </div>
    </li>
  );
}

export function TrainView() {
  const [stations, setStations] = useState<Station[]>(cachedStationList);
  const [route, setRoute] = useState(() => load("commute", { from: "ATLNE", to: "HSTON" }));

  // One shared, weekly station list (#036); offline it keeps the cached or fallback list.
  useEffect(() => {
    let alive = true;
    void stationsCached().then((list) => {
      if (alive && list.length > stations.length) setStations(list);
    });
    return () => {
      alive = false;
    };
  }, []);

  const options = stations.length ? stations : FALLBACK_STATIONS;
  const find = (code: string): Station =>
    options.find((s) => s.codes.includes(code)) ?? { code, name: code, codes: [code] };

  const { data, at, loading, error, refresh } = useAutoRefresh(
    async () => {
      save("commute", route);
      if (route.from === route.to) return null;
      const model = await loadModel(); // lazy chunk (#042)
      const r = await loadDepartures(model, find(route.from), find(route.to));
      save("lastResult", r);
      return r;
    },
    [route, stations],
    undefined,
    `${route.from}>${route.to}`,
  );
  const cached = load<DeparturesResult | null>("lastResult", null);
  const result = data ?? (cached?.fromCode === route.from && cached.toCode === route.to ? cached : null);
  const stale = !!error || !!(result && Date.now() - result.fetchedAt > 3 * REFRESH_MS);

  const stationOptions = options.map((s) => [s.code, s.name] as const);
  const picker = (key: "from" | "to") => (
    <RouteSelect
      label={key === "from" ? "From" : "To"}
      value={route[key]}
      options={stationOptions}
      onChange={(v) => setRoute({ ...route, [key]: v })}
    />
  );

  return (
    <section>
      <RouteBar
        from={picker("from")}
        to={picker("to")}
        onSwap={() => setRoute({ from: route.to, to: route.from })}
        side={<RefreshButton loading={loading} onRefresh={refresh} />}
      />
      {error && (
        <StatusBanner
          source="Irish Rail"
          error={error}
          at={at ?? result?.fetchedAt ?? null}
          onRetry={() => void refresh()}
        />
      )}
      {!error && stale && (
        <p className="route-warning" role="status">
          <UpdatedText at={at ?? result?.fetchedAt ?? null} loading={false} stale />
        </p>
      )}
      {result?.arrivalBoardUnavailable && <p className="route-warning">Live arrivals unavailable</p>}
      {!result && !error && loading && <Skeleton cards={3} lines={2} label="Loading trains" />}
      {result &&
        (result.predictions.length === 0 ? (
          <div className="empty">
            <BrandLogo variant="mono" size={28} label="" />
            <p className="muted">No direct trains in the next 90 min</p>
            <button
              type="button"
              className="small-btn btn"
              onClick={() => setRoute({ from: route.to, to: route.from })}
            >
              Swap direction
            </button>
          </div>
        ) : (
          <ul className="list-virtual">
            {result.predictions.map((p, i) => (
              <TrainCard key={`${p.train.code}-${p.train.trainDate}`} p={p} legend={i === 0} stale={stale} />
            ))}
          </ul>
        ))}
    </section>
  );
}
