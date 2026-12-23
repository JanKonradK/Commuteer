import { type ReactNode, Fragment, useEffect, useMemo, useState } from "react";
import { BrandLogo } from "../BrandLogo";
import { ArrivalWindowBar } from "../components/ArrivalWindowBar";
import { countsDown, DayBreak, DepartureRow } from "../components/DepartureRow";
import { Skeleton } from "../components/Skeleton";
import { loadRail } from "../lib/dataBundle";
import { loadDepartures } from "../lib/departures";
import { cachedStationList, hasLiveInfo, type Station, stationsCached } from "../lib/irishRail";
import { shownLength } from "../lib/format";
import { loadModel } from "../lib/model";
import { clock, expectedTimeS, type Prediction } from "../lib/predict";
import { stationGroup, type TrainDeparture, trainDepartures } from "../lib/railTimetable";
import { load, save } from "../lib/storage";
import { useBundlePart } from "../lib/useBundlePart";
import {
  REFRESH_MS,
  RefreshButton,
  RouteBar,
  RouteSelect,
  StatusBanner,
  useAutoRefresh,
  secondsSinceMidnight,
  useNow,
} from "../ui";

export { ArrivalWindowBar };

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

/**
 * On-time chance to the nearest 10%, kept within 10–90%. The model never claims more than
 * 95% (`chanceWithin`), and plain rounding would show that as "100%".
 */
export function onTimePercent(chance: number): number {
  return Math.min(90, Math.max(10, Math.round(chance * 10) * 10));
}

/** The likely arrival window drawn against the timetable (the white tick). */
export function ArrivalWindow({ p }: { p: Prediction }) {
  const [lo, mid, hi] = p.arrivalDelay;
  return <ArrivalWindowBar lo={lo} mid={mid} hi={hi} scheduledS={p.scheduledArrivalS} />;
}

export interface TrainRow {
  key: string;
  scheduledS: number;
  live?: Prediction;
  timetable?: TrainDeparture;
}

/**
 * The day's timetable with the live board laid over it: same train number, or the same minute
 * when Irish Rail numbers it differently. Live trains the timetable lacks (extras, or ones
 * running so late their timetable time has passed) are added.
 */
export function mergeTrains(timetable: TrainDeparture[], live: Prediction[], nowS: number): TrainRow[] {
  const left = live.map((p) => ({ p, s: trainDepartTimes(p, nowS).scheduledS }));
  const take = (test: (x: { p: Prediction; s: number }) => boolean) => {
    const i = left.findIndex(test);
    return i < 0 ? undefined : left.splice(i, 1)[0].p;
  };
  const rows: TrainRow[] = timetable.map((t) => ({
    key: `${t.tripId}-${t.departS}`,
    scheduledS: t.departS,
    timetable: t,
    live: take((x) => x.p.train.code === t.code && Math.abs(x.s - t.departS) <= 1800) ?? take((x) => Math.abs(x.s - t.departS) <= 60),
  }));
  for (const { p, s } of left) rows.push({ key: `live-${p.train.code}-${s}`, scheduledS: s, live: p });
  return rows.sort((a, b) => a.scheduledS - b.scheduledS);
}

/** "1 h 36 min", plus where the train ends when that is further than you're going. */
function tripText(departS: number, arriveS: number, nowS: number, headsign: string, toName: string): string {
  // The row itself says how long it takes when it has no countdown.
  const time = countsDown(departS, nowS) ? shownLength(departS, arriveS) : "";
  const train = !headsign || headsign.toLowerCase().includes(toName.toLowerCase()) ? "" : `${time ? "train" : "Train"} to ${headsign}`;
  return [time, train].filter(Boolean).join(", ");
}

function LiveTrainRow({ p, headsign, toName, nowS }: { p: Prediction; headsign: string; toName: string; nowS: number }) {
  const [lo, mid, hi] = p.arrivalDelay;
  const { scheduledS, departS } = trainDepartTimes(p, nowS);
  const at = (delayMin: number) => clock(p.scheduledArrivalS + delayMin * 60);
  const arriveS = p.liveArrivalS ?? p.scheduledArrivalS + mid * 60;
  return (
    <DepartureRow
      label={`Train ${p.train.code}`}
      departS={departS}
      scheduledDepartS={scheduledS}
      arriveS={arriveS}
      scheduledArriveS={p.scheduledArrivalS}
      nowS={nowS}
      live={hasLiveInfo(p.train)}
      to={tripText(departS, arriveS, nowS, headsign, toName)}
      status={`likely ${at(lo)}–${at(hi)}`}
    >
      {p.train.lastLocation && (
        <p className="live-line">
          <span className="live-dot" aria-hidden />
          <span>{p.train.lastLocation}</span>
        </p>
      )}
      <div className="likely">
        <ArrivalWindow p={p} />
        <p>
          8 times in 10 it arrives between {at(lo)} and {at(hi)}. {onTimePercent(p.chanceOnTime)}% chance of being on time. Train {p.train.code}.
        </p>
      </div>
    </DepartureRow>
  );
}

const TIMETABLE_MIN = 1440;

export function TrainView({ all }: { /** Opens the list of every line. */ all?: ReactNode }) {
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
      return loadDepartures(model, find(route.from), find(route.to));
    },
    [route, stations],
    undefined,
    `${route.from}>${route.to}`,
  );
  const now = useNow();
  const rail = useBundlePart("rail", loadRail);
  // Old live times would mislead; the timetable stands in until the next good refresh.
  const live = data && !error && now - data.fetchedAt <= 3 * REFRESH_MS ? data.predictions : null;
  const minute = Math.floor(now / 60_000);
  const toName = find(route.to).name;
  const timetable = useMemo(() => {
    if (!rail || route.from === route.to) return [];
    const from = stationGroup(rail, find(route.from));
    const to = stationGroup(rail, find(route.to));
    return from && to && from.key !== to.key ? trainDepartures(rail, from, to, new Date(minute * 60_000), TIMETABLE_MIN) : [];
  }, [rail, route, options, minute]);
  const nowS = secondsSinceMidnight(new Date(now));
  const rows = useMemo(() => mergeTrains(timetable, live ?? [], nowS), [timetable, live, nowS]);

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
      {all && <div className="choices">{all}</div>}
      {error && (
        <StatusBanner
          source="Irish Rail"
          error={error}
          at={at}
          onRetry={() => void refresh()}
        />
      )}
      {data?.arrivalBoardUnavailable && !error && <p className="route-warning">Live arrivals unavailable</p>}
      {rows.length > 0 ? (
        <ul className="deps">
          {rows.map((r, i) => (
            <Fragment key={r.key}>
              <DayBreak s={r.scheduledS} prevS={rows[i - 1]?.scheduledS} />
              {r.live ? (
                <LiveTrainRow p={r.live} headsign={r.timetable?.headsign ?? r.live.train.destination} toName={toName} nowS={nowS} />
              ) : (
                r.timetable && (
                  <DepartureRow
                    label={`Train ${r.timetable.code}`}
                    departS={r.timetable.departS}
                    arriveS={r.timetable.arriveS}
                    nowS={nowS}
                    to={tripText(r.timetable.departS, r.timetable.arriveS, nowS, r.timetable.headsign, toName)}
                    status={r.timetable.departS - nowS > 5400 ? null : "timetable"}
                  />
                )
              )}
            </Fragment>
          ))}
        </ul>
      ) : !rail || (loading && !data) ? (
        <Skeleton cards={3} lines={2} label="Loading trains" />
      ) : (
        <div className="empty">
          <BrandLogo variant="mono" size={28} label="" />
          <p className="muted">
            {route.from === route.to ? "Choose two different stations" : "No direct trains in the next 24 hours. Plan it on the map to see trains with a change."}
          </p>
        </div>
      )}
    </section>
  );
}
