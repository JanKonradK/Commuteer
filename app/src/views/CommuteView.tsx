import { useEffect, useState } from "react";
import { BrandLogo } from "../BrandLogo";
import { RouteBadge } from "../components/RouteBadge";
import { Skeleton } from "../components/Skeleton";
import { JourneyControls } from "../JourneyControls";
import { currentJourney, isChosen, journeyAnchors, localDay, routeKey, saveJourney, type JourneyState } from "../lib/journey";
import { type BusBands, loadBands } from "../lib/busOdds";
import { fmtDuration } from "../lib/format";
import { plannerClient } from "../lib/plannerClient";
import type { RaptorJourney } from "../lib/raptor";
import { getForecast, type WeatherHour, weatherAt } from "../lib/weather";
import { WeatherChip, WeatherStrip } from "../Weather";
import { BusMap, LiveLine } from "../LiveBus";
import type { MapLaunchIntent } from "./MapView";
import { journeyJson, liveSupported, startLive, stopLive } from "../lib/liveJourney";
import { type BusPack, groupStops, loadPack, packExpired } from "../lib/buses";
import { type Commute, type Connection, commuteStore, planCommute, type Leg, type LegTrip, reverse } from "../lib/commute";
import { clock } from "../lib/predict";
import { type Shuttle, shuttleStopCoords } from "../lib/shuttles";
import { load } from "../lib/storage";
import { Icon, type IconName } from "../icons";
import { useIslandExtras, useRide } from "../state/rideStore";
import {
  Chip,
  delayTone,
  LIVE_REFRESH_MS,
  RefreshButton,
  RouteBar,
  StatusBanner,
  Time,
  Times,
  UpdatedText,
  useAutoRefresh,
  secondsSinceMidnight,
  useNow,
} from "../ui";
import { ArrivalWindowBar } from "./TrainView";

function spareTone(min: number | null): "good" | "ok" | "bad" {
  if (min === null) return "bad";
  return min >= 5 ? "good" : min >= 2 ? "ok" : "bad";
}

/** "12 min spare", "1 h 5 min wait", "Just makes it". */
function spareText(c: Connection): string {
  if (c.overnight) return "Tomorrow";
  const min = c.spareMin;
  if (min === null) return "No connection";
  const m = Math.floor(min);
  if (c.longWait) return `${Math.floor(m / 60)} h ${m % 60} min wait`;
  return m <= 0 ? "Just makes it" : `${m} min spare`;
}

const legIcon = (t: LegTrip): IconName => (t.kind === "bus" ? "bus" : t.kind === "shuttle" ? "shuttle" : "walk");
/** The shortest name that still identifies the ride: "466", "Center Parcs". */
const legLabel = (t: LegTrip) => (t.kind === "shuttle" ? t.label.replace(/\s*shuttle$/i, "") : t.label);

/** An icon and a name: what you ride, and optionally when it leaves (amber or red when late). */
function Ride({ t, time }: { t: LegTrip; time?: boolean }) {
  const late = t.live ? delayTone((t.departS - t.scheduledDepartS) / 60) : "none";
  return (
    <span className="ride">
      <Icon name={legIcon(t)} size={16} />
      <span>{legLabel(t)}</span>
      {time && <span className={`ride-time ${late}${t.live ? " live" : ""}`}><Time s={t.departS} scheduledS={t.scheduledDepartS} /></span>}
    </span>
  );
}

/** One stop on the timeline: time | dot | place, and what you take from there. */
function Stop(props: { s: number; range?: [number, number]; live?: boolean; place: string; children?: React.ReactNode; last?: boolean }) {
  const r = props.range && Math.round(props.range[1] / 60) > Math.round(props.range[0] / 60) ? props.range : null;
  return (
    <li className={`stop ${props.last ? "last" : ""}`}>
      {/* A green dot marks a time from live GPS/feed data; plain times are the timetable. */}
      <span className={`stop-time${props.live ? " live" : ""}`}>
        <Time s={props.s} className="mid" />
        {/* Where ~80% of buses really are, from GPS history. */}
        {r && <span className="range" title="80% of buses, from real GPS times">{clock(r[0])}–{clock(r[1])}</span>}
      </span>
      <span className="node" aria-hidden />
      <div>
        <div className="place">{props.place}</div>
        {props.children && <div className="what">{props.children}</div>}
      </div>
    </li>
  );
}

const IDLE_REFRESH_MS = 3 * 60_000;
const WEATHER_MS = 30 * 60_000;
/** Seconds since today's midnight (may exceed a day) to epoch milliseconds. */
const msAt = (now: number, s: number) => { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime() + s * 1000; };
const pct = (p: number) => `${Math.round(p * 100)}%`;
const oddsTone = (p: number) => p >= 0.9 ? "good" : p >= 0.7 ? "ok" : "bad";
const SOON_S = 30 * 60;

export function ConnectionCard(props: {
  c: Connection;
  walkMin: number;
  places: [string, string, string, string];
  open: boolean;
  onToggle: () => void;
  pack: BusPack;
  now: number;
  stale: boolean;
  fastest: boolean;
  chosen?: boolean;
  onChoose?: () => void;
  onOpenMap?: (intent: MapLaunchIntent) => void;
  weather?: WeatherHour[] | null;
}) {
  const { c, places } = props;
  const last = c.second ?? c.first;
  const tone = c.overnight || c.longWait ? "bad" : c.positionUncertain ? "ok" : spareTone(c.spareMin);
  const remaining = c.stage === "first" || c.first.kind === "walk";
  const nowS = secondsSinceMidnight(new Date(props.now));
  // A trip already moving shows when it left; one you are on counts from now.
  const riding = c.underway ? (c.stage === "second" ? c.second : c.first) : null;
  const waitWeather = props.weather && c.second && c.stage !== "second"
    ? weatherAt(props.weather, msAt(props.now, c.second.departS)) : null;
  const rideLeg = c.stage === "second" ? c.second : c.first;
  const rideName = rideLeg?.kind === "bus" ? `bus ${rideLeg.label}` : rideLeg?.kind === "shuttle" ? "shuttle" : "trip";
  const liveLegs = ([c.first, c.second] as const).flatMap((t, i) => {
    if (!t || t.kind !== "bus" || !t.busInfo?.vehicle || (i === 0 && c.stage === "second")) return [];
    const ridingThis = (i === 0 && c.stage === "first") || (i === 1 && c.stage === "second");
    return [{ t, d: t.busInfo, target: ridingThis ? "alight" as const : "board" as const }];
  });
  const showFirst = c.first.kind !== "walk" && c.stage !== "second";
  // #264: bus arrival window (p10–p90 band) when GPS history bands exist for the final bus leg.
  const arrivalLeg = last.kind === "bus" && last.arriveRange ? last : c.first.kind === "bus" && c.first.arriveRange ? c.first : null;
  const arrivalBand =
    arrivalLeg?.arriveRange && Math.round(arrivalLeg.arriveRange[1] / 60) > Math.round(arrivalLeg.arriveRange[0] / 60)
      ? {
          lo: (arrivalLeg.arriveRange[0] - arrivalLeg.scheduledArriveS) / 60,
          mid: (arrivalLeg.arriveS - arrivalLeg.scheduledArriveS) / 60,
          hi: (arrivalLeg.arriveRange[1] - arrivalLeg.scheduledArriveS) / 60,
          scheduledS: arrivalLeg.scheduledArriveS,
        }
      : null;
  return (
    <li className={`card commute-card ${tone}${props.fastest ? " hero" : ""}${props.open ? " open" : ""}${c.underway ? " moving" : ""}${props.chosen ? " chosen" : ""}`}>
      <button className="card-head" onClick={props.onToggle} aria-expanded={props.open}>
        <Times
          departS={riding ? riding.departS : remaining ? nowS : c.first.departS}
          scheduledDepartS={riding ? riding.scheduledDepartS : remaining ? nowS : c.first.scheduledDepartS}
          arriveS={last.arriveS}
          scheduledArriveS={last.scheduledArriveS}
          nowS={props.stale || remaining || riding ? undefined : nowS}
          departLabel={riding ? "Left" : remaining ? "Now" : undefined}
          arriveLabel={c.second && c.second.arriveS >= 86400 ? "Tomorrow" : undefined}
        />
        <div className="legs">
          {showFirst && <Ride t={c.first} />}
          {showFirst && c.second && <span className="legs-arrow" aria-hidden>›</span>}
          {c.second && <Ride t={c.second} time={c.stage !== "second"} />}
        </div>
        {liveLegs.map((l) => (
          <LiveLine key={l.d.tripId} pack={props.pack} d={l.d} target={l.target} label={liveLegs.length > 1 ? l.t.label : undefined} />
        ))}
        {(c.stage !== "second" || c.changedFrom) && <div className="chips">
          {c.stage !== "second" && <Chip tone={tone}>{c.positionUncertain ? "Estimate" : spareText(c)}</Chip>}
          {c.catchChance !== undefined && c.stage !== "second" && !props.stale && (
            <Chip tone={oddsTone(c.catchChance)} title="Chance you make the change">
              <span className="numeral">{pct(c.catchChance)}</span>
            </Chip>
          )}
          {waitWeather && <WeatherChip hour={waitWeather} />}
          {c.changedFrom && <Chip tone="ok" className="chip-pop">Changed</Chip>}
        </div>}
        <span className={`expand ${props.open ? "open" : ""}`}><Icon name="chevron" size={16} /></span>
      </button>
      {props.open && <>
        {arrivalBand && (
          <div className="bus-arrival-window">
            <ArrivalWindowBar {...arrivalBand} />
            <div className="window-labels">
              <span className="numeral">
                {clock(arrivalBand.scheduledS + arrivalBand.lo * 60)}–{clock(arrivalBand.scheduledS + arrivalBand.hi * 60)}
              </span>
              <span className="legend">
                <i className="tick-key" /> timetable
              </span>
            </div>
          </div>
        )}
        <ol className="timeline">
          {showFirst && <Stop s={c.first.departS} range={c.first.departRange} live={c.first.live} place={places[0]}>
            <Ride t={c.first} />
          </Stop>}
          {c.stage === "second" && c.second ? (
            <Stop s={c.second.departS} live={c.second.live} place={places[2]}><Ride t={c.second} /></Stop>
          ) : (
            <Stop s={Math.max(c.first.arriveS, remaining ? nowS : c.first.arriveS)}
              range={c.first.arriveRange} live={c.first.kind !== "walk" && c.first.live} place={c.first.kind === "walk" ? "You" : places[1]}>
              {props.walkMin > 0 && c.second && <span className="ride"><Icon name="walk" size={16} />{props.walkMin} min</span>}
            </Stop>
          )}
          {c.second && c.stage !== "second" && (
            <Stop s={c.second.departS} range={c.second.departRange} live={c.second.live} place={places[2]}>
              <Ride t={c.second} />
            </Stop>
          )}
          {c.second && <Stop s={c.second.arriveS} range={c.second.arriveRange} live={c.second.live} place={places[3]} last />}
        </ol>
        {liveLegs[0] && (
          <BusMap
            pack={props.pack}
            d={liveLegs[0].d}
            target={liveLegs[0].target}
            onOpenCoPilot={
              props.onOpenMap
                ? () => props.onOpenMap!({ mode: "onboard", tripId: liveLegs[0].d.tripId, route: liveLegs[0].d.route, ts: Date.now() })
                : undefined
            }
          />
        )}
        {props.onOpenMap && (c.first.busInfo || c.second?.busInfo) && (
          <button
            className="choose-journey btn"
            onClick={() => {
              const info = (c.stage === "second" ? c.second?.busInfo : c.first.busInfo) ?? c.first.busInfo ?? c.second?.busInfo;
              if (info) props.onOpenMap!({ mode: "onboard", tripId: info.tripId, route: info.route, ts: Date.now() });
            }}
          >
            <Icon name="map" size={17} />Ride · live map and links
          </button>
        )}
        {props.onChoose && c.second && !props.chosen && <button className="primary choose-journey btn" onClick={props.onChoose}>
          <Icon name="bell" size={18} />{c.underway ? `Ride this ${rideName}` : "Follow"}
        </button>}
      </>}
    </li>
  );
}

/** Stop names for: first leg from, first leg to, second leg from, second leg to. */
function placesOf(commute: Commute, pack: BusPack): [string, string, string, string] {
  const groups = groupStops(pack);
  const place = (l: Leg, end: "from" | "to") =>
    l.kind === "bus" ? (groups.find((g) => g.key === l[end])?.name ?? l[end]) : l[end];
  return [place(commute.legs[0], "from"), place(commute.legs[0], "to"), place(commute.legs[1], "from"), place(commute.legs[1], "to")];
}

/** Resolve origin/destination coordinates for planner alternatives (#218). */
function endpointCoords(
  leg: Leg,
  end: "from" | "to",
  pack: BusPack,
  shuttles: Shuttle[],
): { lat: number; lon: number; name: string } | null {
  const saved = load<Record<string, { latitude: number; longitude: number }>>("place-locations", {});
  if (leg.kind === "bus") {
    const grp = groupStops(pack).find((g) => g.key === leg[end]);
    const stop = grp ? pack.stops[grp.stops[0]] : null;
    const name = grp?.name ?? leg[end];
    if (saved[name]) return { lat: saved[name].latitude, lon: saved[name].longitude, name };
    return stop ? { lat: stop[2], lon: stop[3], name } : null;
  }
  const s = shuttles.find((x) => x.id === leg.id);
  const name = leg[end];
  const coord = s ? shuttleStopCoords(s).get(name) : undefined;
  if (coord) return { lat: coord.lat, lon: coord.lon, name };
  if (saved[name]) return { lat: saved[name].latitude, lon: saved[name].longitude, name };
  return null;
}

export function CommuteView({
  shuttles,
  onOpenSettings,
  onOpenMap,
}: {
  shuttles: Shuttle[];
  onOpenSettings: () => void;
  onOpenMap?: (intent: MapLaunchIntent) => void;
}) {
  const now = useNow();
  const [pack, setPack] = useState<BusPack | null>(null);
  const [commute, setCommute] = useState<Commute>(commuteStore.get);
  const [journey, setJourney] = useState(() => currentJourney(commute, new Date()));
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [bands, setBands] = useState<BusBands | null>(null);
  const [weather, setWeather] = useState<WeatherHour[] | null>(null);
  const [alternatives, setAlternatives] = useState<RaptorJourney[]>([]);
  useEffect(() => {
    void loadPack().then(setPack);
    void loadBands().then(setBands).catch(() => setBands(null));
  }, []);
  // Forecast for where you wait to change (the rural stop); cached for 30 min.
  const weatherSlot = Math.floor(now / WEATHER_MS);
  const anchors = pack ? journeyAnchors(commute, pack) : [];
  const waitSpot = anchors.find((a) => a.stage === "secondStop") ?? anchors.find((a) => a.stage === "transfer") ?? anchors[0];
  const lat = waitSpot?.latitude, lon = waitSpot?.longitude;
  useEffect(() => {
    if (lat === undefined || lon === undefined) return;
    let live = true;
    getForecast(lat, lon).then((h) => { if (live) setWeather(h); }).catch(() => { if (live) setWeather(null); });
    return () => { live = false; };
  }, [lat, lon, weatherSlot]);
  useEffect(() => {
    if (journey.route !== routeKey(commute) || journey.day !== localDay(new Date(now))) {
      setJourney(currentJourney(commute, new Date(now)));
    }
  }, [commute, journey, now]);
  const updateJourney = (state: JourneyState) => { setJourney(state); saveJourney(state); setOpenKey(null); };
  const update = (c: Commute) => {
    setCommute(c);
    commuteStore.set(c);
    setOpenKey(null);
  };

  // Live times only matter close to departure: refresh every 30 s when something
  // leaves within 30 min, a bus is under way or a journey is being followed; otherwise every 3 min.
  const [refreshMs, setRefreshMs] = useState(LIVE_REFRESH_MS);
  const { data, at, loading, error, refresh } = useAutoRefresh(
    async () => (pack ? planCommute(commute, pack, shuttles, new Date(), 4, journey, bands ?? undefined) : null),
    [commute, pack, shuttles, journey, bands],
    refreshMs,
    // Journey stage changes keep the list on screen (#071); a different commute clears it.
    JSON.stringify(commute.legs),
  );
  useEffect(() => {
    const nowS = secondsSinceMidnight(new Date(now));
    const next = data?.connections.find((c) => c.stage === "first" || c.first.kind === "walk" || c.first.departS >= nowS);
    const soon = !data || !!journey.chosen || data.underway.length > 0 || journey.stage !== "start" || !next
      || next.first.kind === "walk" || next.stage === "first" || next.first.departS - nowS <= SOON_S;
    setRefreshMs(soon ? LIVE_REFRESH_MS : IDLE_REFRESH_MS);
  }, [data, journey, now]);

  // Following a journey keeps a live notification going on Android, updated with each refresh.
  const [notify, setNotify] = useState<boolean | null>(null);
  const liveConnection = journey.chosen && data
    ? [...data.connections, ...data.underway].find((c) => isChosen(journey, c)) ?? journey.chosen : journey.chosen;
  const liveJson = liveConnection && pack
    ? journeyJson(liveConnection, placesOf(commute, pack), pack, data?.walkMin ?? commute.walkMin, now) : null;
  useEffect(() => {
    if (!liveSupported()) return;
    if (liveJson) void startLive(liveJson).then((ok) => { if (ok !== null) setNotify(ok); });
    else { void stopLive(); setNotify(null); }
  }, [liveJson]);

  // #218: when the pinned connection fails (no route, missed connection, or overnight),
  // ask the planner for alternative multi-modal journeys.
  const nowSPreview = secondsSinceMidnight(new Date(now));
  const previewOptions = data?.connections.filter((c) =>
    (c.stage === "first" || c.first.kind === "walk" || c.first.departS >= nowSPreview)
    && (c.stage === "second" || !c.second || c.second.departS >= nowSPreview),
  ) ?? [];
  const primaryFailed = !!data && (
    previewOptions.length === 0
    || previewOptions[0].second === null
    || !!previewOptions[0].overnight
    || previewOptions[0].spareMin === null
  );
  useEffect(() => {
    if (!pack || !primaryFailed) {
      setAlternatives([]);
      return;
    }
    const from = endpointCoords(commute.legs[0], "from", pack, shuttles);
    const to = endpointCoords(commute.legs[1], "to", pack, shuttles);
    if (!from || !to) {
      setAlternatives([]);
      return;
    }
    let alive = true;
    void plannerClient
      .plan({ from, to, when: { mode: "now", atMs: now }, bands })
      .then((res) => {
        if (alive) setAlternatives(res.journeys.slice(0, 3));
      })
      .catch(() => {
        if (alive) setAlternatives([]);
      });
    return () => {
      alive = false;
    };
  }, [pack, primaryFailed, commute, shuttles, bands, Math.floor(now / 60_000)]);

  if (!pack) return <Skeleton cards={3} lines={2} label="Loading timetable" />;
  const stale = !!error || !!(data && (now - data.fetchedAt > refreshMs + 120_000
    || (data.feedAt && now - data.feedAt > refreshMs + 240_000)));
  const nowS = secondsSinceMidnight(new Date(now));
  const options = previewOptions;
  // A trip counts as under way until it arrives, so one you are on never disappears.
  const underway = data?.underway.filter((c) => (c.stage === "second" ? c.second! : c.first).arriveS > nowS - 60) ?? [];
  const places = placesOf(commute, pack);
  const chosen = journey.chosen;
  const stopFollowing = () => updateJourney({ ...journey, stage: "start", chosen: undefined, first: undefined, second: undefined, originFix: undefined });

  const card = (c: Connection, key: string, hero: boolean) => {
    const open = openKey === key;
    return (
      <ConnectionCard key={key} c={c} pack={pack} walkMin={data?.walkMin ?? commute.walkMin} now={now} stale={stale}
        fastest={hero} chosen={isChosen(journey, c)} weather={weather} places={places} open={open}
        onOpenMap={onOpenMap}
        onToggle={() => setOpenKey(open ? null : key)}
        onChoose={() => updateJourney({ ...journey, chosen: c, first: c.first, originFix: undefined })} />
    );
  };
  const keyOf = (c: Connection) => `${c.first.busInfo?.tripId ?? c.first.label}-${c.first.scheduledDepartS}`;
  const [next, ...later] = options;

  return (
    <section className="commute">
      <h1 className="sr-only">Commute</h1>
      <RouteBar
        from={
          <button className="route-title" onClick={onOpenSettings} aria-label={`From ${places[0]}, edit commute`}>
            <span className="route-name">{places[0]}</span>
          </button>
        }
        to={
          <button className="route-title" onClick={onOpenSettings} aria-label={`To ${places[3]}, edit commute`}>
            <span className="route-name">{places[3]}</span>
          </button>
        }
        onSwap={() => update(reverse(commute))}
        side={<RefreshButton loading={loading} onRefresh={refresh} />}
      />
      {/* Location and freshness only speak up when something is wrong. */}
      <JourneyControls key={routeKey(commute)} commute={commute} pack={pack} shuttles={shuttles}
        state={journey} places={places} onChange={updateJourney} />
      {error && <StatusBanner source="TFI live feed" error={error} at={at} onRetry={() => void refresh()} />}
      {!error && stale && <p className="route-warning" role="status"><UpdatedText at={at} loading={false} stale /></p>}
      {data?.warnings.map((warning) => <p className="route-warning" role="status" key={warning}>{warning}</p>)}
      {packExpired(pack, new Date(now)) && <p className="route-warning">Bus timetable out of date</p>}
      {commute.legs.some((l) => l.kind === "shuttle" && !shuttles.some((s) => s.id === l.id)) && (
        <p className="route-warning">
          No shuttle timetable
          <button className="link" onClick={onOpenSettings}>Add</button>
        </p>
      )}
      {chosen && (
        <FollowingBar
          notify={notify}
          now={now}
          onStop={stopFollowing}
          onOpenRide={onOpenMap ? (tripId, route) => onOpenMap({ mode: "onboard", tripId, route, ts: Date.now() }) : undefined}
        />
      )}
      {!chosen && underway.length > 0 && <ul className="group list-virtual">
        {underway.map((c) => {
          const leg = c.stage === "second" ? c.second! : c.first;
          const key = `underway-${c.stage}-${leg.busInfo?.tripId ?? leg.label}-${leg.scheduledDepartS}`;
          return (
            <ConnectionCard key={key} c={c} pack={pack} walkMin={c.stage === "second" ? 0 : data?.walkMin ?? commute.walkMin}
              now={now} stale={stale} fastest={false} weather={weather} places={places}
              onOpenMap={onOpenMap}
              open={openKey === key} onToggle={() => setOpenKey(openKey === key ? null : key)}
              onChoose={() => updateJourney(c.stage === "second"
                ? { ...journey, chosen: c, stage: "second", second: c.second!, first: undefined, originFix: undefined }
                : { ...journey, chosen: c, stage: "first", first: c.first, originFix: undefined })} />
          );
        })}
      </ul>}
      {!data && !error && <Skeleton cards={3} lines={2} label="Loading commute" />}
      {data && options.length === 0 && (
        <div className="empty">
          <BrandLogo variant="mono" size={28} label="" />
          <p className="muted">No direct connection on your pinned commute</p>
          <button type="button" className="small-btn btn" onClick={onOpenSettings}>
            Edit commute
          </button>
        </div>
      )}
      {options.length > 0 && <ul className="group list-virtual">
        {next && card(next, keyOf(next), true)}
        {later.map((c) => card(c, keyOf(c), false))}
      </ul>}
      {primaryFailed && alternatives.length > 0 && (
        <div className="commute-alternatives" aria-label="Alternative routes">
          <h2 className="group-title">Alternatives from planner</h2>
          <ul className="journey-list">
            {alternatives.map((alt) => (
              <li key={alt.id} className="j-card">
                <div className="j-row-top">
                  <strong className="numeral">
                    {clock(alt.departS)} – {clock(alt.arriveS)}
                  </strong>
                  <span className="j-dur numeral">{fmtDuration(alt.durationMin * 60)}</span>
                </div>
                <div className="j-chain">
                  {alt.legs.map((leg, i) => (
                    <span key={i} className="ride">
                      {leg.kind === "walk" ? (
                        <>
                          <Icon name="walk" size={14} />
                          <span className="muted small">{fmtDuration(leg.arriveS - leg.departS)}</span>
                        </>
                      ) : (
                        <RouteBadge route={leg.kind === "train" ? "rail" : leg.route ?? leg.label} size="sm" />
                      )}
                      {i < alt.legs.length - 1 && <span className="legs-arrow" aria-hidden>›</span>}
                    </span>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      {weather && <div className="weather-ahead" aria-label={`Weather at ${waitSpot?.name ?? "the change"}`}>
        <WeatherStrip hours={weather} now={now}
          trips={options.flatMap((c) => c.second && c.stage !== "second" && !c.overnight
            ? [{ leaveMs: msAt(now, c.first.kind === "walk" ? nowS : c.first.departS), waitMs: msAt(now, c.second.departS) }] : [])} />
      </div>}
    </section>
  );
}

/**
 * #190: the "Following" bar. While on board (ride session riding), it shows the next stop and
 * ETA from the co-pilot and opens the ride view (RideTimeline on the map).
 */
export function FollowingBar(props: {
  notify: boolean | null;
  now: number;
  onStop: () => void;
  onOpenRide?: (tripId: string, route: string | undefined) => void;
}) {
  const ride = useRide();
  const { live } = useIslandExtras();
  const onBoard = ride.phase === "riding" && !!ride.tripId;
  const next = onBoard && live && live.tripId === ride.tripId ? live : null;
  const etaMin = next ? Math.max(0, Math.round((next.etaMs - props.now) / 60_000)) : ride.tripEndMs ? Math.max(0, Math.round((ride.tripEndMs - props.now) / 60_000)) : null;
  const text = props.notify === false
    ? "Notifications are off in Android settings"
    : onBoard
      ? `${ride.route ?? "Bus"} · next ${next?.nextStop ?? ride.dest ?? "stop"}${etaMin !== null ? ` · ${etaMin} min` : ""}`
      : "Following";
  return (
    <div className={`following${onBoard ? " on-board" : ""}`} role="status">
      <Icon name={onBoard ? "bus" : "bell"} size={16} />
      {onBoard && props.onOpenRide ? (
        <button className="link following-open" onClick={() => props.onOpenRide!(ride.tripId!, ride.route ?? undefined)}>
          {text}
        </button>
      ) : (
        <span>{text}</span>
      )}
      <button onClick={props.onStop}>Stop</button>
    </div>
  );
}
