// The home panel under the map: the best ways home (or out), picked one first. Picking one draws
// it on the map; following it keeps the live notification going.
import { Fragment, type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { RouteBadge } from "../components/RouteBadge";
import { Collapse } from "../components/Collapse";
import { countsDown } from "../components/DepartureRow";
import { Skeleton } from "../components/Skeleton";
import { JourneyControls } from "../JourneyControls";
import { currentJourney, followedBack, isChosen, journeyAnchors, localDay, routeKey, saveJourney, type JourneyState } from "../lib/journey";
import { type BusBands, loadBands } from "../lib/busOdds";
import { headsignText, fmtCountdown, fmtDuration, shownLength } from "../lib/format";
import { isSideways, opensTo } from "../map/useSheetDrag";
import { glideAt } from "../map/glide";
import { isReducedMotion } from "../motion/useReducedMotion";
import { hapticAlert, hapticSelect } from "../lib/haptics";
import { serviceMs } from "../lib/serviceClock";
import { plannerClient } from "../lib/plannerClient";
import type { RaptorJourney } from "../lib/raptor";
import { useBundlePart } from "../lib/useBundlePart";
import { getForecast, type WeatherHour, weatherAt } from "../lib/weather";
import { LiveLine } from "../LiveBus";
import type { MapLaunchIntent } from "./MapView";
import { type HomeRoute, homeRoute, onRoads, placeAt, plannedRoute } from "../map/homeRoute";
import { resolveRouteColor, SHUTTLE_COLOR } from "../brand";
import { onMap } from "../lib/theme";
import { journeyJson, liveSupported, startLive, stopLive } from "../lib/liveJourney";
import { type BusPack, groupStops, loadPack, packExpired } from "../lib/buses";
import { type Commute, type CommutePlan, type Connection, connectionKey, commuteStore, planCommute, type Leg, type LegTrip, reverse } from "../lib/commute";
import { clock } from "../lib/predict";
import type { Shuttle } from "../lib/shuttles";
import { Icon, type IconName } from "../icons";
import { useIslandExtras, useRide } from "../state/rideStore";
import { LIVE_REFRESH_MS, StatusBanner, Time, UpdatedText, useAutoRefresh, secondsSinceMidnight, useNow } from "../ui";

function spareTone(min: number | null): "good" | "ok" | "bad" {
  if (min === null) return "bad";
  return min >= 5 ? "good" : min >= 2 ? "ok" : "bad";
}

/** "12 min spare", "1 h 5 min wait", "Tight change". */
function spareText(c: Connection): string {
  if (c.overnight) return "Next ride is tomorrow";
  const min = c.spareMin;
  if (min === null) return "Nothing connects after it";
  const m = Math.floor(min);
  if (c.longWait) return `${Math.floor(m / 60)} h ${m % 60} min wait`;
  return m <= 0 ? "Tight change" : `${fmtDuration(m * 60)} spare`;
}

const legIcon = (t: LegTrip): IconName => (t.kind === "bus" ? "bus" : t.kind === "shuttle" ? "shuttle" : "walk");
/** The shortest name that still identifies the ride: "466", "Center Parcs". */
const legLabel = (t: LegTrip) => (t.kind === "shuttle" ? t.label.replace(/\s*shuttle$/i, "") : t.label);

const routeOf = (t: LegTrip) => (t.kind === "bus" ? t.label : t.kind === "shuttle" ? "shuttle" : undefined);

/** What you ride: a route's badge, or an icon and a name. */
function Ride({ t, full = false }: { t: LegTrip; full?: boolean }) {
  // In the steps it also says where the bus is going and for how long you are on it.
  const more = full && [t.busInfo && `towards ${headsignText(t.busInfo.headsign)}`, shownLength(t.departS, t.arriveS)].filter(Boolean).join(", ");
  if (t.kind === "bus") return more ? <span className="ride"><RouteBadge route={t.label} /><span>{more}</span></span> : <RouteBadge route={t.label} />;
  return (
    <span className={`ride${t.kind === "shuttle" ? " shuttle" : ""}`} style={t.kind === "shuttle" ? { ["--rc" as string]: onMap(SHUTTLE_COLOR) } : undefined}>
      <Icon name={legIcon(t)} size={18} />
      <span>{legLabel(t)}{more && `, ${more}`}</span>
    </span>
  );
}

/** Minutes on foot. */
export function Walk({ min }: { min: number }) {
  return <span className="ride walk"><Icon name="walk" size={18} /><span>{min} min<span className="sr-only"> walk</span></span></span>;
}

/** A card that opens low in the panel brings its last step into view as it grows, and the list
 *  goes back to where it was when the card closes. */
export function useOpenInView(open: boolean) {
  const card = useRef<HTMLLIElement>(null);
  const first = useRef(true);
  const was = useRef<{ from: number; to: number } | null>(null);
  useLayoutEffect(() => {
    const el = card.current?.closest<HTMLElement>(".map-sheet");
    if (first.current) { first.current = false; return; }
    if (!el || !card.current) return;
    const from = el.scrollTop;
    let to: number;
    if (open) {
      const { top, end, shows } = opensTo(el, card.current);
      to = Math.min(end - shows, top - 32);
      if (to <= from + 1) return;
      was.current = { from, to };
    } else {
      const back = was.current;
      was.current = null;
      // Scrolled by hand since: leave it there.
      if (!back || Math.abs(from - back.to) > 24) return;
      to = back.from;
    }
    if (isReducedMotion()) { el.scrollTop = to; return; }
    const t0 = performance.now();
    let id = 0;
    const step = (t: number) => {
      const part = glideAt(Math.max(0, t - t0));
      el.scrollTop = from + (to - from) * part;
      if (part < 1) id = requestAnimationFrame(step);
    };
    const stop = () => cancelAnimationFrame(id);
    id = requestAnimationFrame(step);
    el.addEventListener("touchstart", stop, { passive: true, once: true });
    return () => { stop(); el.removeEventListener("touchstart", stop); };
  }, [open]);
  return card;
}

/** A part of a card that opens and closes with it. */
export function CardPart({ open, children }: { open: boolean; children: ReactNode }) {
  return <Collapse open={open}><div className="card-part">{children}</div></Collapse>;
}

/** One stop on the timeline: time | dot | place, and what you take from there. */
export function Stop(props: { s: number; range?: [number, number]; live?: boolean; place: string; children?: React.ReactNode; last?: boolean; walk?: boolean; /** What you ride from here, for the colour of the line. */ route?: string }) {
  const r = props.range && Math.round(props.range[1] / 60) > Math.round(props.range[0] / 60) ? props.range : null;
  return (
    <li className={`stop${props.last ? " last" : ""}${props.walk ? " on-foot-next" : ""}${props.route ? " riding-next" : ""}`} style={props.route ? { ["--rc" as string]: onMap(resolveRouteColor(props.route)) } : undefined}>
      {/* A green dot marks a time from live GPS/feed data; plain times are the timetable. */}
      <span className={`stop-time${props.live ? " live" : ""}`}>
        <Time s={props.s} className="mid" />
      </span>
      <span className="node" aria-hidden />
      <div>
        <div className="place">
          <span>{props.place}</span>
          {/* Where ~80% of buses really are, from GPS history. */}
          {r && <span className="range" title="80% of buses, from real GPS times">Usually {clock(r[0])}–{clock(r[1])}</span>}
        </div>
        {props.children && <div className="what">{props.children}</div>}
      </div>
    </li>
  );
}

const ROADS_AGAIN_MS = 60_000;
const IDLE_REFRESH_MS = 3 * 60_000;
/** While another tab is open. */
const AWAY_REFRESH_MS = 10 * 60_000;
const WEATHER_MS = 30 * 60_000;
/** Seconds since today's midnight (may exceed a day) to epoch milliseconds. */
const msAt = serviceMs;
const SOON_S = 30 * 60;
/** How long the way back, worked out ahead, is good enough to show while live times load. */
const AHEAD_KEPT_MS = 5 * 60_000;
/** Following the trip is the thing to do from this long before it leaves. */
const SOLID_S = 90 * 60;

/** "10 min spare, 90% chance", or "55% chance, or arrive 10:25": what could go wrong, in words. */
function changeText(c: Connection, stale: boolean): string {
  const spare = c.positionUncertain ? "Estimated change" : spareText(c);
  const chance = `${Math.round((c.catchChance ?? 0) * 100)}% chance to connect`;
  if (unsure(c, stale)) return `${chance}, or arrive ${clock(c.ifMissed!.arriveS)}${c.ifMissed!.arriveS >= 86_400 && c.second!.arriveS < 86_400 ? " tomorrow" : ""}`;
  return c.catchChance !== undefined && !stale && !c.longWait ? `${spare}, ${chance}` : spare;
}

/** Below this chance to connect, a card says what comes after. */
const UNSURE = 0.8;
const unsure = (c: Connection, stale: boolean) => !!c.ifMissed && !stale && !c.longWait && c.stage !== "second" && c.catchChance !== undefined && c.catchChance < UNSURE;
/** "If you miss it, the 10:15 arrives 10:25": short enough for one line. */
function missedText(c: Connection, stale: boolean): string | null {
  if (!unsure(c, stale)) return null;
  const t = c.ifMissed!;
  return t.departS >= 86_400 && c.second!.departS < 86_400 ? `If you miss it, the next is at ${clock(t.departS)} tomorrow` : `If you miss it, the ${clock(t.departS)} arrives ${clock(t.arriveS)}`;
}

/** The ride to catch next: the first one, or the second when the first is a walk or already under way. */
const leadOf = (c: Connection): LegTrip =>
  c.underway ? (c.stage === "second" ? c.second! : c.first) : (c.stage === "first" || c.first.kind === "walk") && c.second ? c.second : c.first;
const isTomorrow = (c: Connection) => !c.underway && leadOf(c).departS >= 86_400;

/** What a trip is made of: bus, walk, shuttle. */
function Way({ c, walkMin, className = "" }: { c: Connection; walkMin: number; className?: string }) {
  const showFirst = c.first.kind !== "walk" && c.stage !== "second";
  return (
    <span className={`route-legs ${className}`}>
      {showFirst && <Ride t={c.first} />}
      {showFirst && c.second && <Icon name="next" size={14} />}
      {c.stage !== "second" && c.second && walkMin > 0 && <><Walk min={walkMin} /><Icon name="next" size={14} /></>}
      {c.second && <Ride t={c.second} />}
    </span>
  );
}
const wayOf = (c: Connection) => `${c.stage ?? ""}|${c.underway ? 1 : 0}|${c.first.kind} ${c.first.label}|${c.second ? `${c.second.kind} ${c.second.label}` : ""}`;

export function ConnectionCard(props: {
  c: Connection;
  walkMin: number;
  places: [string, string, string, string];
  /** The one drawn on the map. */
  picked: boolean;
  open: boolean;
  onPick: () => void;
  onToggle: () => void;
  pack: BusPack;
  now: number;
  stale: boolean;
  chosen?: boolean;
  /** The way is the same on every card, and the heading says it once. */
  sameWay?: boolean;
  /** Another card counts down: a length beside it has to say that it is one. */
  counting?: boolean;
  /** The list's heading says "tomorrow", so the card says how long it takes. */
  dayShown?: boolean;
  weather?: WeatherHour[] | null;
}) {
  const { c, places } = props;
  const last = c.second ?? c.first;
  const tone = c.overnight || c.longWait ? "bad" : c.positionUncertain ? "ok" : spareTone(c.spareMin);
  const waiting = c.stage === "first" || c.first.kind === "walk";
  const nowS = secondsSinceMidnight(new Date(props.now));
  // A trip already moving shows when it left; one you are on counts from now.
  const riding = c.underway ? (c.stage === "second" ? c.second : c.first) : null;
  const lead = leadOf(c);
  const departS = riding ? riding.departS : waiting ? nowS : c.first.departS;
  const untilS = lead.departS - nowS;
  /** Too far off to count down to: how long it takes says more, as in Timetables. */
  const byLength = props.dayShown || (!riding && !waiting && lead.departS < 86_400 && !countsDown(lead.departS, nowS));
  const showFirst = c.first.kind !== "walk" && c.stage !== "second";
  const wx = props.picked && props.weather && c.second && c.stage !== "second" ? weatherAt(props.weather, msAt(props.now, c.second.departS)) : null;
  const wet = wx && wx.rainChance >= 50 ? `${Math.round(wx.rainChance)}% chance of rain` : null;
  const waitMin = c.overnight || c.spareMin === null ? 0 : Math.floor(c.spareMin);
  const liveLegs = ([c.first, c.second] as const).flatMap((t, i) => {
    if (!t || t.kind !== "bus" || !t.busInfo?.vehicle || (i === 0 && c.stage === "second")) return [];
    const ridingThis = (i === 0 && c.stage === "first") || (i === 1 && c.stage === "second");
    return [{ t, d: t.busInfo, target: ridingThis ? "alight" as const : "board" as const }];
  });
  const missed = missedText(c, props.stale);
  const card = useOpenInView(props.picked && props.open);
  return (
    <li ref={card} className={`card route-card ${tone}${props.picked ? " picked" : ""}${props.picked && props.open ? " open" : ""}${props.chosen ? " chosen" : ""}${props.sameWay ? " same-way" : ""}`}>
      <button className="card-head" onClick={props.picked ? props.onToggle : props.onPick} aria-expanded={props.picked ? props.open : undefined} aria-pressed={props.picked}>
        <span className="route-times">
          <Time s={departS} scheduledS={riding ? riding.scheduledDepartS : waiting ? undefined : c.first.scheduledDepartS} />
          <span aria-hidden>–</span><span className="sr-only"> to </span>
          <Time s={last.arriveS} scheduledS={last.scheduledArriveS} />
        </span>
        <span className={`route-when${!riding && byLength ? " takes" : ""}`}>
          {props.chosen && <><Icon name="bell" size={16} /><span className="sr-only">Following, </span></>}
          {riding ? "On the road" : byLength ? `${shownLength(departS, last.arriveS)}${props.counting ? " trip" : ""}` : lead.departS >= 86_400 ? "Tomorrow" : props.stale ? "Timetable" : fmtCountdown(untilS)}
        </span>
        {!props.sameWay && <Way c={c} walkMin={props.walkMin} />}
        <span className="route-note">
          {/* Both times are right above: what could go wrong matters more. */}
          {!byLength && c.stage === "second" && <span>{shownLength(departS, last.arriveS)}</span>}
          {c.stage !== "second" && <span className="route-risk">{changeText(c, props.stale)}</span>}
          {c.changedFrom && <span className="route-risk ok">Changed</span>}
          {wet && <span className="route-wet"><Icon name="rain" size={16} />Rain</span>}
        </span>
        <span className="route-more" aria-hidden><Icon name="chevron" size={18} /></span>
      </button>
      <CardPart open={props.picked && liveLegs.length > 0}>
        {liveLegs.map((l) => (
          <LiveLine key={l.d.tripId} pack={props.pack} d={l.d} target={l.target} label={liveLegs.length > 1 ? l.t.label : undefined} />
        ))}
      </CardPart>
      <CardPart open={props.picked && props.open}>
        <ol className="timeline">
          {showFirst && <Stop s={c.first.departS} range={c.first.departRange} live={c.first.live} place={places[0]} route={routeOf(c.first)}>
            <Ride t={c.first} full />
          </Stop>}
          {c.stage === "second" && c.second ? (
            <Stop s={c.second.departS} live={c.second.live} place={places[2]} route={routeOf(c.second)}><Ride t={c.second} full /></Stop>
          ) : (
            <Stop walk={props.walkMin > 0} s={Math.max(c.first.arriveS, waiting ? nowS : c.first.arriveS)}
              range={c.first.arriveRange} live={c.first.kind !== "walk" && c.first.live} place={c.first.kind === "walk" ? "You" : places[1]}>
              {props.walkMin > 0 && c.second && <span className="ride"><Icon name="walk" size={18} />{props.walkMin} min walk{waitMin > 0 && `, then ${fmtDuration(waitMin * 60)} wait`}{wet && `, ${wet}`}</span>}
              {missed && <span className="if-missed">{missed}</span>}
            </Stop>
          )}
          {c.second && c.stage !== "second" && (
            <Stop s={c.second.departS} range={c.second.departRange} live={c.second.live} place={places[2]} route={routeOf(c.second)}>
              <Ride t={c.second} full />
            </Stop>
          )}
          {c.second && <Stop s={c.second.arriveS} range={c.second.arriveRange} live={c.second.live} place={places[3]} last />}
        </ol>
      </CardPart>
    </li>
  );
}

/** Where a name stands in its heading. */
function inHeading(el: HTMLElement | null): { left: number; top: number; height: number } | null {
  const r = el?.getBoundingClientRect(), h = el?.closest(".home-title")?.getBoundingClientRect();
  return r?.width && h ? { left: r.left - h.left, top: r.top - h.top, height: r.height } : null;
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
  if (leg.kind === "bus") {
    const grp = groupStops(pack).find((g) => g.key === leg[end]);
    const stop = grp ? pack.stops[grp.stops[0]] : null;
    const name = grp?.name ?? leg[end];
    return stop ? { lat: stop[2], lon: stop[3], name } : null;
  }
  const name = leg[end];
  const at = placeAt(name, shuttles.find((x) => x.id === leg.id));
  if (at) return { lat: at[0], lon: at[1], name };
  return null;
}

export function HomeRoutes({
  shuttles,
  active,
  shown,
  onOpenSettings,
  onOpenMap,
  onRoute,
  onOpen,
  onPicked,
  onMore,
  folded = false,
  actionAt,
  roads,
}: {
  shuttles: Shuttle[];
  /** False while another tab is open. */
  active: boolean;
  /** False while the panel is about something else (a bus, a stop, directions). */
  shown: boolean;
  onOpenSettings: () => void;
  onOpenMap: (intent: MapLaunchIntent) => void;
  /** The picked route, to draw. */
  onRoute: (route: HomeRoute | null) => void;
  /** A card opened or closed: the panel makes room. */
  onOpen?: (open: boolean) => void;
  /** A card was tapped: the map goes back to the route. */
  onPicked?: () => void;
  /** Shows the whole list. Left out when it shows already. */
  /** The panel is down to its heading. */
  folded?: boolean;
  onMore?: () => void;
  /** Where the one button goes: over the panel's end, so it is always under the thumb. */
  actionAt?: HTMLElement | null;
  /** Changes when the roads of the bus routes have loaded. */
  roads?: number;
}) {
  const now = useNow();
  const pack = useBundlePart("pack", loadPack);
  const [commute, setCommute] = useState<Commute>(commuteStore.get);
  const [journey, setJourney] = useState(() => currentJourney(commute, new Date()));
  const [pickedKey, setPickedKey] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [turns, setTurns] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const [bands, setBands] = useState<BusBands | null>(null);
  const [weather, setWeather] = useState<WeatherHour[] | null>(null);
  const [alternatives, setAlternatives] = useState<RaptorJourney[]>([]);
  useEffect(() => {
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
  /** Looking at the way back keeps the trip you follow, and what your phone says about it. */
  const kept = useMemo(() => (journey.chosen ? null : followedBack(commute, new Date())), [commute, journey, Math.floor(now / 60_000)]);
  const updateJourney = (state: JourneyState) => { setJourney(state); if (state.chosen || !kept) saveJourney(state); };
  const update = (c: Commute) => {
    setCommute(c);
    commuteStore.set(c);
    setPickedKey(null);
    if (open) onOpen?.(false);
    setOpen(false);
    void hapticSelect();
  };

  // Live times only matter close to departure: refresh every 30 s when something
  // leaves within 30 min, a bus is under way or a journey is being followed; otherwise every 3 min.
  const [refreshMs, setRefreshMs] = useState(LIVE_REFRESH_MS);
  const { data: loaded, at, error, refresh } = useAutoRefresh(
    async () => (pack ? planCommute(commute, pack, shuttles, new Date(), 4, journey, bands ?? undefined) : null),
    [commute, pack, shuttles, journey, bands],
    refreshMs,
    // Journey stage changes keep the list on screen (#071); a different commute clears it.
    JSON.stringify(commute.legs),
  );
  const keptId = kept && connectionKey(kept.chosen!);
  const { data: keptPlan } = useAutoRefresh(
    async () => (pack && kept ? planCommute(reverse(commute), pack, shuttles, new Date(), 4, kept, bands ?? undefined) : null),
    [keptId, pack, shuttles, bands], LIVE_REFRESH_MS, keptId ?? "");
  // The way back is worked out ahead, while nothing else is going on, so swapping shows it at once.
  const ahead = useRef<{ key: string; at: number; plan: CommutePlan } | null>(null);
  const key = JSON.stringify(commute.legs);
  const data = loaded ?? (ahead.current?.key === key && Date.now() - ahead.current.at < AHEAD_KEPT_MS ? ahead.current.plan : null);
  const idle = active && shown && !!loaded && journey.stage === "start" && !journey.chosen;
  useEffect(() => {
    if (!idle || !pack) return;
    const back = reverse(commute), backKey = JSON.stringify(back.legs);
    if (ahead.current?.key === backKey && Date.now() - ahead.current.at < AHEAD_KEPT_MS / 2) return;
    let live = true;
    const id = setTimeout(() => {
      void planCommute(back, pack, shuttles, new Date(), 4, { stage: "start" }, bands ?? undefined)
        .then((plan) => { if (live) ahead.current = { key: backKey, at: Date.now(), plan }; }).catch(() => undefined);
    }, 600);
    return () => { live = false; clearTimeout(id); };
  }, [idle, loaded, commute, pack, shuttles, bands]);
  useEffect(() => {
    const nowS = secondsSinceMidnight(new Date(now));
    const next = data?.connections.find((c) => c.stage === "first" || c.first.kind === "walk" || c.first.departS >= nowS);
    const soon = !data || !!journey.chosen || data.underway.length > 0 || journey.stage !== "start" || !next
      || next.first.kind === "walk" || next.stage === "first" || next.first.departS - nowS <= SOON_S;
    setRefreshMs(!active && !journey.chosen ? AWAY_REFRESH_MS : soon ? LIVE_REFRESH_MS : IDLE_REFRESH_MS);
  }, [data, journey, now, active]);
  // Back on this tab: catch up at once if the times are old.
  const atRef = useRef(at);
  atRef.current = at;
  useEffect(() => {
    if (active && atRef.current && Date.now() - atRef.current > LIVE_REFRESH_MS) void refresh();
  }, [active]);
  // The commute may have been edited in Settings meanwhile.
  useEffect(() => {
    if (active) setCommute((c) => { const saved = commuteStore.get(); return JSON.stringify(saved) === JSON.stringify(c) ? c : saved; });
  }, [active]);

  // Following a journey keeps a live notification going on Android, updated with each refresh.
  const [notify, setNotify] = useState<boolean | null>(null);
  const on = kept ?? journey, onPlan = kept ? keptPlan : data;
  const liveConnection = on.chosen && onPlan
    ? [...onPlan.connections, ...onPlan.underway].find((c) => isChosen(on, c)) ?? on.chosen : on.chosen;
  const liveJson = liveConnection && pack
    ? journeyJson(liveConnection, placesOf(kept ? reverse(commute) : commute, pack), pack, onPlan?.walkMin ?? commute.walkMin, now) : null;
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
    || previewOptions[0].first.departS >= 86_400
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

  const nowS = nowSPreview;
  const options = previewOptions;
  // A trip counts as under way until it arrives, so one you are on never disappears.
  const underway = data?.underway.filter((c) => (c.stage === "second" ? c.second! : c.first).arriveS > nowS - 60) ?? [];
  const places = useMemo(() => (pack ? placesOf(commute, pack) : null), [commute, pack]);
  const chosen = journey.chosen;
  const keyOf = (c: Connection) => `${c.underway ? `underway-${c.stage}-` : ""}${c.first.busInfo?.tripId ?? c.first.label}-${c.first.scheduledDepartS}-${c.second?.scheduledDepartS ?? ""}`;
  // The followed trip first, then the ones to catch; a bus that has already left goes last.
  const list = [...options, ...(chosen ? underway.filter((c) => isChosen(journey, c)) : underway)];
  // Another way there comes first when it still gets you home today and the usual way does not.
  const others = primaryFailed ? alternatives : [];
  const pickedOther = others.find((j) => j.id === pickedKey)
    ?? (pickedKey === null && !chosen && others[0] && (others[0].departS < 86_400 || !list.length) ? others[0] : null);
  const picked = pickedOther ? null
    : list.find((c) => keyOf(c) === pickedKey) ?? list.find((c) => isChosen(journey, c)) ?? list[0] ?? null;

  // Draw the picked route: straight away, then along the roads.
  const drawn = pickedOther ? plannedRoute(pickedOther, pack) : picked && pack && places ? homeRoute(picked, commute, places, pack, shuttles) : null;
  const drawnId = drawn ? `${drawn.id}|${routeKey(commute)}|${drawn.stops.map((s) => s.time ?? "").join()}` : null;
  const drawnRef = useRef(drawn);
  drawnRef.current = drawn;
  const waiting = !data && !error;
  useEffect(() => {
    if (waiting) return;
    const r = drawnRef.current;
    onRoute(r);
    if (!r) return;
    let live = true, again: ReturnType<typeof setTimeout> | undefined;
    const lay = () => void onRoads(r).then((x) => {
      if (!live) return;
      onRoute(x);
      // The router did not answer: ask again in a while.
      if (x.lines.some((l) => !l.road)) again = setTimeout(lay, ROADS_AGAIN_MS);
    }).catch(() => undefined);
    lay();
    return () => { live = false; clearTimeout(again); };
  }, [drawnId, onRoute, waiting, roads]);

  // Swapped: the two names trade places.
  const toName = useRef<HTMLSpanElement>(null), fromName = useRef<HTMLSpanElement>(null), fromLine = useRef<HTMLSpanElement>(null), fromWord = useRef<HTMLSpanElement>(null);
  /** The two names; the line under the heading when it says something else than "from". */
  const names = () => [toName.current, fromName.current ?? fromLine.current];
  const trade = useRef<ReturnType<typeof inHeading>[] | null>(null);
  const wayKey = routeKey(commute);
  useLayoutEffect(() => {
    const was = trade.current;
    trade.current = null;
    if (!was) return;
    const under = [{ opacity: 1 }, { opacity: 0, offset: 0.22 }, { opacity: 0, offset: 0.5 }, { opacity: 1 }];
    fromWord.current?.animate?.(under, { duration: 220 }).finished?.catch(() => undefined);
    names().forEach((el, i) => {
      const a = was[1 - i], b = inHeading(el);
      if (!el?.animate || !a || !b) return;
      // The small one goes under the other's name on its way.
      if (i === 1) el.animate(under, { duration: 220 }).finished?.catch(() => undefined);
      el.animate([{ transform: `translate(${a.left - b.left}px, ${a.top - b.top}px) scale(${a.height / b.height})` }, { transform: "none" }],
        { duration: 220, easing: getComputedStyle(el).getPropertyValue("--ease-out") || "ease-out" }).finished?.catch(() => undefined);
    });
  }, [wayKey]);

  /** The last list drawn. */
  const before = useRef<ReactNode>(null);
  const lastButton = useRef<ReactNode>(null);
  if (!pack || !places) return <div hidden={!shown}><Skeleton cards={2} lines={2} label="Loading timetable" /></div>;
  const stale = !!error || !!(data && (now - data.fetchedAt > refreshMs + 120_000
    || (data.feedAt && now - data.feedAt > refreshMs + 240_000)));
  const stopFollowing = () => updateJourney({ ...journey, stage: "start", chosen: undefined, first: undefined, second: undefined, originFix: undefined });
  const followingBar = (
    <FollowingBar
      notify={notify}
      now={now}
      leaves={chosen ? clock(leadOf(liveConnection ?? chosen).departS) : undefined}
      onStop={stopFollowing}
      onOpenRide={(tripId, route) => onOpenMap({ mode: "onboard", tripId, route, ts: Date.now() })}
    />
  );
  const choose = (c: Connection) => updateJourney(
    !c.underway ? { ...journey, chosen: c, first: c.first, originFix: undefined }
    : c.stage === "second" ? { ...journey, chosen: c, stage: "second", second: c.second!, first: undefined, originFix: undefined }
    : { ...journey, chosen: c, stage: "first", first: c.first, originFix: undefined });

  const toggle = (to: boolean) => { if (to !== open) { setOpen(to); onOpen?.(to); void hapticSelect(); } };
  const pick = (key: string) => {
    setPickedKey(key);
    if (open) toggle(false);
    else void hapticSelect();
    onPicked?.();
  };
  // When nothing is left today, the heading says so once.
  const dayShown = options.length > 0 && options.every(isTomorrow) && !(others[0]?.departS < 86_400);
  const followed = chosen && (list.find((c) => isChosen(journey, c)) ?? chosen);
  const switchFrom = followed ?? (kept ? liveConnection : undefined);
  // One button for the picked trip, in one place: picking another moves nothing.
  const canFollow = picked?.second && !isChosen(journey, picked);
  const leavesS = picked ? (picked.stage === "second" && picked.second ? picked.second : picked.first).departS : 0;
  const button = canFollow ? (
      <button className={`follow${leavesS - nowS <= SOLID_S ? " primary" : ""}`} onClick={() => { setPickedKey(keyOf(picked)); choose(picked); void hapticAlert("success"); }}><span key={leavesS}>{switchFrom ? `Switch from ${clock(leadOf(switchFrom).departS)} to ${clock(leavesS)}` : `Follow ${clock(leavesS)} trip`}</span></button>
    ) : chosen ? followingBar : null;
  if (data) lastButton.current = button;
  // While the way back loads, the button keeps its place.
  const action = waiting && lastButton.current ? <div className="was" inert>{lastButton.current}</div> : button;
  // Following says what to do next: when to be at the first stop.
  const beThere = followed && picked && isChosen(journey, picked) && journey.stage === "start" && !followed.underway && followed.first.kind !== "walk"
    ? <strong>Be at {places[0]} by <em>{clock(Math.min(followed.first.departS, followed.first.departRange?.[0] ?? Infinity))}</em>{followed.first.departS >= 86_400 && " tomorrow"}</strong> : null;
  // Lowered, the panel still says when.
  const lowered = folded && picked && !beThere ? picked.underway ? "On the road" : `${countsDown(leavesS, nowS) ? fmtCountdown(leavesS - nowS).replace(/^./, (x) => x.toUpperCase()) : `${dayShown || leavesS >= 86_400 ? "Tomorrow " : ""}${clock(leavesS)}`} from ${places[0]}` : null;
  const otherWays = (
    <ul className="route-cards" aria-label="Other ways there">
      {others.map((alt) => (
        <li key={alt.id} className={`card route-card${alt === pickedOther ? " picked" : ""}`}>
          <button className="card-head" aria-pressed={alt === pickedOther} onClick={() => pick(alt.id)}>
            <span className="route-times">
              <Time s={alt.departS} /><span aria-hidden>–</span><span className="sr-only"> to </span><Time s={alt.arriveS} />
            </span>
            <span className="route-when">{alt.departS >= 86_400 ? dayShown ? shownLength(alt.departS, alt.arriveS) : "Tomorrow" : fmtCountdown(alt.departS - nowS)}</span>
            <span className="route-legs">
              {alt.legs.map((leg, i) => (
                <Fragment key={i}>
                  {i > 0 && <Icon name="next" size={14} />}
                  {leg.kind === "walk" ? <Walk min={Math.max(1, Math.round((leg.arriveS - leg.departS) / 60))} />
                    : <RouteBadge route={leg.kind === "train" ? "rail" : leg.route ?? leg.label} />}
                </Fragment>
              ))}
            </span>
            {!(dayShown && alt.departS >= 86_400) && <span className="route-note"><span>{shownLength(alt.departS, alt.arriveS)}</span></span>}
          </button>
        </li>
      ))}
    </ul>
  );

  // One under way keeps its own: part of it is behind you.
  const sameWay = options.length > 1 && !others.length && options.every((c) => wayOf(c) === wayOf(options[0]));
  const counting = !dayShown && list.some((c) => !c.underway && countsDown(leadOf(c).departS, nowS));
  const cards = list.length > 0 ? (
      <ul key={routeKey(commute)} className="route-cards">
        {list.map((c) => {
          const key = keyOf(c);
          return (
            <ConnectionCard key={key} c={c} pack={pack} walkMin={c.underway && c.stage === "second" ? 0 : data?.walkMin ?? commute.walkMin} now={now} stale={stale}
              picked={c === picked} sameWay={sameWay && !c.underway} dayShown={dayShown && !c.underway} counting={counting} chosen={isChosen(journey, c)} weather={weather} places={places} open={open}
              onPick={() => pick(key)}
              onToggle={() => toggle(!open)} />
          );
        })}
      </ul>
  ) : null;
  if (data && cards) before.current = cards;
  const more = onMore && list.length + others.length > 1 ? (
    <button className="more-trips" onClick={() => {
      const next = root.current?.querySelectorAll<HTMLElement>(".route-card")[1];
      if (isSideways()) next?.scrollIntoView({ block: "start", behavior: isReducedMotion() ? "auto" : "smooth" });
      else onMore();
    }}>{list.length + others.length - 1} more</button>
  ) : null;

  return (
    <div className="home-routes" ref={root} hidden={!shown}>
      <div className="home-top">
      <div className="home-head">
        <button className="home-title" onClick={onOpenSettings} aria-label={`${places[0]} to ${places[3]}, edit commute`}>
          <span className="home-to"><span ref={toName}>{places[3]}</span></span>
          <span className="home-from" ref={fromLine} key={lowered ? "low" : "from"}>{lowered ?? beThere ?? <><span ref={fromWord}>{dayShown && <b>Tomorrow</b>} from</span>{" "}<span ref={fromName}>{places[0]}</span></>}</span>
        </button>
        {/* Where only one trip fits, say there are others. */}
        {more}
        <button className="icon-button round" aria-label="Swap direction" onClick={() => { setTurns(turns + 1); trade.current = isReducedMotion() ? null : names().map(inHeading); requestAnimationFrame(() => update(reverse(commute))); }}>
          <span className="swap-rotor" style={{ transform: `rotate(${turns * 180}deg)` }}><Icon name="swap" size={22} /></span>
        </button>
      </div>
      {/* An open card shows every step of it. */}
      {sameWay && <Collapse key={`way ${routeKey(commute)}`} open={!open}><Way c={options[0]} walkMin={data?.walkMin ?? commute.walkMin} className="shared" /></Collapse>}
      </div>
      {/* Location and freshness only speak up when something is wrong. */}
      {(active || chosen) && <JourneyControls key={`controls ${routeKey(commute)}`} commute={commute} pack={pack} shuttles={shuttles}
        state={journey} places={places} onChange={updateJourney} />}
      {error && <StatusBanner source="TFI live feed" error={error} at={at} onRetry={() => void refresh()} />}
      {!error && stale && <p className="route-warning" role="status"><UpdatedText at={at} loading={false} stale /></p>}
      {/* Buses are only tracked near their time, so hours ahead it is always the timetable. */}
      {!dayShown && options.some((c) => c.underway || countsDown(leadOf(c).departS, nowS)) && data?.warnings.map((warning) => <p className="route-warning" role="status" key={warning}>{warning}</p>)}
      {packExpired(pack, new Date(now)) && <p className="route-warning">Bus timetable out of date</p>}
      {commute.legs.some((l) => l.kind === "shuttle" && !shuttles.some((s) => s.id === l.id)) && (
        <p className="route-warning">
          No shuttle timetable
          <button className="link" onClick={onOpenSettings}>Add</button>
        </p>
      )}
      {/* Another way round: the last trips stay, faded, until the new ones are here. */}
      {!data && !error && (before.current
        ? <div className="was" aria-hidden inert>{before.current}</div>
        : <Skeleton cards={2} lines={2} label="Loading routes" />)}
      {data && list.length === 0 && alternatives.length === 0 && (
        <div className="empty">
          <p className="muted">No way there on your usual route right now.</p>
          <button type="button" className="small-btn" onClick={onOpenSettings}>Edit commute</button>
        </div>
      )}
      {others.length > 0 && others[0].departS < 86_400 && otherWays}
      {cards}
      {others.length > 0 && others[0].departS >= 86_400 && otherWays}
      {actionAt ? createPortal(action, actionAt) : action}
    </div>
  );
}

/**
 * #190: the "Following" bar. While on board (ride session riding), it shows the next stop and
 * ETA from the co-pilot and opens the ride view (RideTimeline on the map).
 */
export function FollowingBar(props: {
  notify: boolean | null;
  now: number;
  /** When the followed trip leaves. */
  leaves?: string;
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
      ? `${ride.route ?? "Bus"} to ${next?.nextStop ?? ride.dest ?? "your stop"}${etaMin !== null ? ` · ${etaMin} min` : ""}`
      : `Following ${props.leaves ?? "this trip"}`;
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
