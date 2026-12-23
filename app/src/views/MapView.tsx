// Full-screen interactive transit map for Athlone & the Midlands:
// - Live buses (A1, A2, 466, 70, 65, 72, 73, 763, Local Link...) + live Irish Rail trains
// - Position uncertainty radii ("more or less where they could be") + along-route zones
// - High-traffic & congestion corridors inferred from live bus probes + weather + peak patterns
// - Google-Maps-style place/stop/address search, tap-to-pin, and multi-modal A -> B directions
// - "I am on this bus" active ride co-pilot with live best stops & onward links in between

import { type CSSProperties, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, Fragment } from "react";
import { createPortal } from "react-dom";
import { Icon, placeIcon } from "../icons";
import { useBackLayer } from "../lib/backStack";
import { type BusPack, groupStops, loadPack, type StopGroup } from "../lib/buses";
import type { BusBands } from "../lib/busOdds";
import { loadBands, loadRail, loadShapes, subscribeDataBundle } from "../lib/dataBundle";
import { hapticSelect } from "../lib/haptics";
import { headsignText, escapeHtml, fmtAge, fmtRadius, shownLength } from "../lib/format";
import {
  api,
  type BoardTrain,
  MIDLANDS_STATIONS,
  type Movements,
  type StationWithCoords,
  stationsCached,
} from "../lib/irishRail";
import { locate, type LocationFix } from "../lib/journey";
import { fetchRadarSnapshot, type LiveBusOnMap, radarBbox, type RadarSnapshot, routeOverlay } from "../lib/liveRadar";
import { type DelayModel, loadModel } from "../lib/model";
import {
  analyzeOnBoard,
  type DetectedBusCandidate,
  detectLikelyBuses,
  type OnBoardAnalysis,
  type OnBoardStopAdvice,
  railStationsNear,
} from "../lib/onBoard";
import { createOnlineSearch, OSM_ATTRIBUTION, type Place, searchPlacesLocal } from "../lib/places";
import { type PlannedJourney, planMultiModalJourney, type TravelFactor } from "../lib/planner";
import { clock } from "../lib/predict";
import { haversineM } from "../lib/realWorld";
import type { RailPack } from "../lib/railTimetable";
import { FIX_FRESH_MS, isFixFresh, onResume, recoverOnResume } from "../lib/resume";
import { logQaEvent } from "../lib/qaLog";
import {
  type ActiveRecordingState,
  cancelTrackRecording,
  finishTrackRecording,
  getActiveRecording,
  pushTrackFix,
  startTrackRecording,
  subscribeRouteTracks,
} from "../lib/routeTracks";
import {
  savedPlaces,
  savePlace,
  subscribeSavedPlaces,
  type SavedPlace,
  type SavedSlot,
} from "../lib/savedPlaces";
import type { Shuttle } from "../lib/shuttles";
import { trafficRenderStyle, type TrafficZone } from "../lib/traffic";
import { useWeatherNow } from "../lib/useWeather";
import { brand, PICKED, resolveRouteColor, ROUTE_COLORS } from "../brand";
import { getTheme, inkLine, onMap, paper, useTheme } from "../lib/theme";
import { RouteBadge } from "../components/RouteBadge";
import { MapLegend } from "../map/MapLegend";
import { type Detent, isSideways, opensTo, useSheetDrag } from "../map/useSheetDrag";
import { type HomeRoute, onRoads, plannedRoute } from "../map/homeRoute";
import { CardPart, HomeRoutes, Stop, useOpenInView, Walk } from "./HomeRoutes";
import { RouteExplorer } from "../map/RouteExplorer";
import { StationBoard } from "../map/StationBoard";
import { StopBoard } from "../map/StopBoard";
import { StopsLayer } from "../map/stopsLayer";
import { addBasemap, type Basemap, type Keep, NOTHING } from "../map/basemap";
import { labelAt, labelHits, labelOffset, labelSide, type Taken } from "../map/labelSide";
import { soft } from "../map/softLine";
import { fitView, glide, hold, moving, release, stopMove, type View } from "../map/glide";
import { busToVehicleItem, headingReach, tangentHeading, trainToVehicleItem, VehicleLayer } from "../map/vehicleLayer";
import { Leave } from "../motion/Leave";
import { isReducedMotion, useReducedMotion } from "../motion/useReducedMotion";
import { liveData, useLiveFeed } from "../state/liveData";
import { setIslandExtras } from "../state/rideStore";
import { secondsSinceMidnight, Time, useNow } from "../ui";
import { projectPointToPolyline, slicePolyline } from "../lib/polyline";
import { Collapse } from "../components/Collapse";
import { TimePicker, type PlanWhen } from "../components/TimePicker";
import { addDays, dublinParts, serviceDateOf, serviceSeconds } from "../lib/serviceClock";

const ATHLONE: [number, number] = [53.4239, -7.9407];
const RADAR_REFRESH_MS = 20_000;
/** Planned journeys are re-timed (never re-ordered) this often (#067). */
const RETIME_MS = 60_000;
/** Station boards polled for train links while riding (#063). */
const MAX_RAIL_BOARDS = 4;

/** "Bus stop · 190, 70": the routes as their badges, everything else as text. */
function SearchLine({ text }: { text: string }) {
  const [what, list] = text.split(" · ");
  const all = list?.split(", ") ?? [], isRoute = (r: string) => /^[A-Z]{0,3}\d{1,4}[A-Z]?$/.test(r);
  const routes = all.filter(isRoute), rest = all.filter((r) => !isRoute(r));
  if (!routes.length) return <small>{text}</small>;
  return (
    <small className="search-routes">
      <span className="sr-only">{what}, routes </span>
      {routes.slice(0, 6).map((r) => <RouteBadge key={r} route={r} size="sm" />)}
      {routes.length > 6 && <span>+{routes.length - 6}</span>}
      {rest.length > 0 && <span>{rest.join(", ")}</span>}
    </small>
  );
}


/** "At Longford Stn", without the counts and asides that matter once you are on it. */
const whereNow = (b: LiveBusOnMap) => b.statusText.split(" · ")[0].replace(/\s*\(.*\)$/, "");

/** "8 stops to go, seen 35 s ago": the rest of what is known about a bus, in one line. */
const busMore = (b: LiveBusOnMap, next: string | null | undefined) =>
  [...b.statusText.split(" · ").slice(1), next, !b.canceled && honestRadiusLine(b).replace(/^[SN]/, (x) => x.toLowerCase())].filter(Boolean).join(", ").replace(/^./, (x) => x.toUpperCase());

/** Comes a frame after what is around it, so a long list does not hold that back. */
function Later({ children }: { children: ReactNode }) {
  const [on, setOn] = useState(false);
  useEffect(() => {
    let id = requestAnimationFrame(() => { id = requestAnimationFrame(() => setOn(true)); });
    return () => cancelAnimationFrame(id);
  }, []);
  return on ? children : null;
}

/** "next stop", "3 stops": how far a stop is. */
const stopCount = (away: number) => (away <= 0 ? "Next stop" : `${away + 1} stops`);

/** Where the bar on top of the map ends, and the quick buttons under it: also while the bar still grows or shrinks. */
function topAt(top: HTMLElement | null): { bar: number; quick: number } {
  const box = top?.firstElementChild;
  if (!top || !box) return { bar: 88, quick: 140 };
  const to = box.getAnimations?.().map((a) => parseFloat(String((a.effect as KeyframeEffect | null)?.getKeyframes().at(-1)?.height))).find((h) => h > 0);
  const grows = to ? to - box.getBoundingClientRect().height : 0;
  return { bar: box.getBoundingClientRect().bottom + grows, quick: top.getBoundingClientRect().bottom + grows };
}

/** How far the button over the panel's end slides to be behind the tab bar. */
const ACTION_H = 80;
const isOff = (b: LiveBusOnMap) => /off the usual/i.test(b.statusText);
/** Where its road is nearest, for a bus that is off it but not far. */
function strayed(b: LiveBusOnMap): [number, number] | null {
  const line = b.shape?.shape.line;
  const near = isOff(b) && line && line.length > 1 ? projectPointToPolyline([b.lat, b.lon], line) : null;
  return near && near.offsetM < 3000 ? [near.point[0], near.point[1]] : null;
}

/** A planned trip: the same card as the ways home, with its steps inside. */
function PlanCard({ j, now, day, picked, open, onPick, onToggle, onRide }: {
  j: PlannedJourney; now: number; /** The day it runs on. */ day: string; picked: boolean; open: boolean; onPick: () => void; onToggle: () => void; onRide: (tripId: string) => void;
}) {
  const nowS = serviceSeconds(now, day);
  const ride = j.legs.find((l) => l.kind !== "walk");
  const bus = j.legs.find((l) => l.kind === "bus" && l.tripId);
  const last = j.legs[j.legs.length - 1];
  // Nobody is on a bus that has not come yet, or has already arrived.
  const due = !!bus && bus.departS - nowS <= 3 * 60 && bus.arriveS > nowS;
  const card = useOpenInView(picked && open && !!ride);
  return (
    <li ref={card} className={`card route-card${picked ? " picked" : ""}${picked && open && ride ? " open" : ""}${ride ? "" : " on-foot"}`}>
      <button className="card-head" aria-pressed={picked} aria-expanded={picked && ride ? open : undefined} onClick={!picked ? onPick : ride ? onToggle : undefined}>
        <span className="route-times">
          <Time s={j.departS} /><span aria-hidden>–</span><span className="sr-only"> to </span><Time s={j.arriveS} />
        </span>
        <span className="route-when takes">{shownLength(j.departS, j.arriveS)}</span>
        <span className="route-legs">
          {!ride && <span className="ride"><Icon name="walk" size={18} />On foot, {fmtDist(j.totalWalkM)}</span>}
          {ride && j.legs.map((l, i) => (
            <Fragment key={i}>
              {i > 0 && <Icon name="next" size={14} />}
              {l.kind === "walk" ? <Walk min={Math.max(1, Math.round((l.arriveS - l.departS) / 60))} /> : <RouteBadge route={l.label ?? ""} />}
            </Fragment>
          ))}
        </span>
        <span className="route-note">
          {ride && <span>{clock(ride.departS)} from {ride.fromName}</span>}
          {j.dataBadge.startsWith("Live") && <span className="live">Live</span>}
          {j.warnings.map((w) => <span key={w} className="route-risk ok">{w}</span>)}
        </span>
        {/* On foot there are no steps to open. */}
        {ride && <span className="route-more" aria-hidden><Icon name="chevron" size={18} /></span>}
      </button>
      <CardPart open={picked && due}>
        <button className="follow primary" onClick={() => bus?.tripId && onRide(bus.tripId)}>I’m on bus {bus?.label}</button>
      </CardPart>
      <CardPart open={picked && open && !!ride}>
        <ol className="timeline">
          {j.legs.map((l, i) => (
            <Stop key={i} s={l.departS} live={l.live} place={l.fromName} walk={l.kind === "walk"} route={l.kind === "walk" ? undefined : l.kind === "train" ? "rail" : l.label}>
              {l.kind === "walk" ? <Walk min={Math.max(1, Math.round((l.arriveS - l.departS) / 60))} />
                : <span className="ride"><RouteBadge route={l.label} /><span>{l.headsign ? `towards ${headsignText(l.headsign)}, ` : ""}{shownLength(l.departS, l.arriveS)}</span></span>}
            </Stop>
          ))}
          <Stop s={j.arriveS} place={last.toName.replace(/\s*\(.*\)$/, "")} last />
        </ol>
      </CardPart>
    </li>
  );
}

/** "4 min late". Under two minutes either way is on time. */
function HowLate({ min, about }: { min: number; about?: boolean }) {
  const m = Math.round(min);
  if (Math.abs(m) < 2) return <span className={about ? undefined : "live"}>{about ? "About on time" : "On time"}</span>;
  return <span className={m >= 5 ? "late" : "slow"}>{about && "About "}{m > 0 ? `${m} min late` : `${-m} min early`}</span>;
}

/** What you can change to at a stop. */
function StopLinks({ links }: { links: OnBoardAnalysis["upcomingStops"][number]["links"] }) {
  if (!links.length) return null;
  return (
    <div className="os-links">
      <div className="os-links-head">Change here</div>
      {links.map((lk) => (
        <div key={lk.id} className={`os-link${lk.reachesDestination ? " dest" : ""}`}>
          {lk.kind === "train" ? <Icon name="rail-front" size={16} /> : <RouteBadge route={lk.label} />}
          <span>{lk.headsign}</span>
          <span className="os-chance">{Math.round(lk.catchChance * 100)}% to connect</span>
          <b>{clock(lk.departS)}</b>
        </div>
      ))}
    </div>
  );
}

/** Between "I'm on this bus" and its first answer, which takes a few seconds for a bus far away. */
function FindingBus({ onRetry, onCancel }: { onRetry: () => void; onCancel: () => void }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (slow) return;
    const id = setTimeout(() => setSlow(true), 8_000);
    return () => clearTimeout(id);
  }, [slow]);
  return (
    <div className="onboard-panel">
      <div className="sheet-head">
        <h3 role="status">{slow ? "Can’t find this bus yet" : "Finding your bus…"}</h3>
        <button className="small-btn" onClick={onCancel}>Cancel</button>
      </div>
      {slow && <button className="primary" onClick={() => { setSlow(false); onRetry(); }}>Try again</button>}
    </div>
  );
}

/** "x min early" / "+x min late" / "On time" for a train (#070). */
export function trainLateChip(lateMin: number): { text: string; tone: "good" | "ok" | "bad" } {
  if (lateMin < 0) return { text: `${Math.abs(lateMin)} min early`, tone: "good" };
  if (lateMin > 0) return { text: `+${lateMin} min late`, tone: lateMin >= 5 ? "bad" : lateMin >= 2 ? "ok" : "good" };
  return { text: "On time", tone: "good" };
}

/**
 * Re-timed journeys keep the order (and selection) the rider already sees (#067): known ids
 * take their fresh version in place, vanished ones drop out, new ones go last.
 */
export function mergeRetimed(prev: PlannedJourney[], fresh: PlannedJourney[]): PlannedJourney[] {
  const byId = new Map(fresh.map((j) => [j.id, j]));
  const kept = prev.flatMap((j) => {
    const f = byId.get(j.id);
    return f ? [f] : [];
  });
  const keptIds = new Set(kept.map((j) => j.id));
  return [...kept, ...fresh.filter((j) => !keptIds.has(j.id))];
}

/** Shift a polyline `px` screen pixels to the right of its direction of travel (#068). */
function offsetLatLngs(
  map: import("leaflet").Map,
  L: typeof import("leaflet"),
  pts: [number, number][],
  px: number,
): [number, number][] {
  if (pts.length < 2) return pts;
  const zoom = map.getZoom();
  const xy = pts.map((p) => map.project(p, zoom));
  return xy.map((p, i) => {
    const a = xy[Math.max(0, i - 1)];
    const b = xy[Math.min(xy.length - 1, i + 1)];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    // Right-hand normal in screen space (y grows downwards).
    const q = L.point(p.x - (dy / len) * px, p.y + (dx / len) * px);
    const ll = map.unproject(q, zoom);
    return [ll.lat, ll.lng] as [number, number];
  });
}

export interface MapLaunchIntent {
  mode?: "onboard" | "focus-bus" | "directions";
  tripId?: string;
  serviceDate?: string;
  route?: string;
  from?: Place;
  to?: Place;
  ts: number;
}

type LayerKey = "a1" | "a2" | "buses" | "trains" | "traffic" | "radius";

const FACTORS: { id: TravelFactor; label: string }[] = [
  { id: "balanced", label: "Balanced" },
  { id: "fastest", label: "Fastest" },
  { id: "reliable", label: "Reliable" },
  { id: "least-walk", label: "Least walk" },
  { id: "avoid-traffic", label: "Avoid traffic" },
];

const LAYERS: readonly { key: LayerKey; label: string }[] = [
  { key: "a1", label: "A1 route and buses" },
  { key: "a2", label: "A2 route and buses" },
  { key: "buses", label: "Other buses" },
  { key: "trains", label: "Trains and stations" },
  { key: "traffic", label: "Traffic" },
  { key: "radius", label: "How sure each position is" },
];

/** Less map than this above the panel is not worth fitting anything into. */
const MIN_MAP = 112;
/** Map the shortcuts and the two map buttons need above the panel. */
const QUICK_ROOM = 230, TOOLS_ROOM = 148, THREE_TOOLS = 180; // solid from here

type Selection =
  | { kind: "bus"; tripId: string }
  | { kind: "train"; code: string }
  | { kind: "traffic"; id: string }
  | { kind: "pin"; place: Place }
  | { kind: "stop"; group: StopGroup; /** Opened from the list of stops, and goes back to it. */ listed?: boolean; /** The route it was picked on. */ route?: string }
  | { kind: "routes" }
  | { kind: "layers" };

/** The middle of a stop's two sides of the road. */
function middleOf(g: StopGroup, pack: BusPack): [number, number] {
  const at = g.stops.map((i) => pack.stops[i]);
  return [at.reduce((n, s) => n + s[2], 0) / at.length, at.reduce((n, s) => n + s[3], 0) / at.length];
}

const LEAVE_NOW: PlanWhen = { mode: "now", atMs: 0 };
/** "Leave now", "Leave 17:35", "By 09:00 tomorrow". */
function whenText(w: PlanWhen, nowMs: number): string {
  if (w.mode === "now") return "Leave now";
  const p = dublinParts(w.atMs), day = serviceDateOf(w.atMs), today = serviceDateOf(nowMs);
  const on = day === today ? "" : day === addDays(today, 1) ? " tomorrow" : ` ${p.day}/${p.month}`;
  return `${w.mode === "arrive" ? "By" : "Leave"} ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}${on}`;
}

/** The stop a bus gets to next, and when. */
function nextOf(b: LiveBusOnMap): { name: string; lat: number; lon: number; etaS: number } | null {
  if (b.canceled || !b.nextStopName) return null;
  const nowS = secondsSinceMidnight(new Date());
  const named = b.stops.filter((s) => s.name === b.nextStopName);
  const s = named.find((x) => x.arriveMin * 60 + b.estimate.currentDelayS > nowS - 90) ?? named[named.length - 1];
  return s ? { name: s.name, lat: s.lat, lon: s.lon, etaS: s.arriveMin * 60 + b.estimate.currentDelayS } : null;
}

/** Room around a bus and its next stop: the stop's name fits beside the map's edge or the buttons,
 *  whichever side it is on. */
function busRoom(c: { left: number; top: number; bottom: number }, at: readonly [number, number], next: { name: string; lat: number; lon: number } | null | undefined): { tl: [number, number]; br: [number, number] } {
  const half = next ? 24 + next.name.length * 4.2 : 0, east = !next || next.lon > at[1];
  return { tl: [c.left + (east ? 70 : Math.max(70, half)), c.top + 66], br: [east ? Math.max(130, half + 78) : 130, c.bottom + (next && next.lat < at[0] ? 92 : 64)] };
}


/** Blue is you: your position and the road you are recording. */
const YOU_COLOR = "#1A73E8";

function trafficColor(sev: TrafficZone["severity"]): string {
  return sev === "severe" || sev === "heavy" ? brand.bad : sev === "moderate" ? brand.warn : brand.good;
}

/** #117: "Seen 40 s ago, 18 km/h", or that there is no live position. The circle on the map shows how exact it is. */
export function honestRadiusLine(b: Pick<LiveBusOnMap, "hasGps" | "gpsAgeS" | "estimate">): string {
  if (!b.hasGps || b.gpsAgeS === null) return "No live position";
  return `Seen ${fmtAge(b.gpsAgeS)}${b.estimate.speedKmh !== null ? `, ${Math.round(b.estimate.speedKmh)} km/h` : ""}`;
}

function fmtDist(m: number): string {
  return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`;
}

/** "9 buses live, 74 trains running": estimated buses are only counted when none is live. */
export function radarSummary(r: Pick<RadarSnapshot, "busCountLiveGps" | "buses" | "trains">): string {
  const n = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : one === "bus" ? "es" : "s"}`;
  const trains = r.trains.filter((t) => t.status === "R").length;
  const buses = r.busCountLiveGps > 0 ? `${n(r.busCountLiveGps, "bus")} live` : `${n(r.buses.length, "bus")} from the timetable`;
  return `${buses}, ${n(trains, "train")} running`;
}

export function MapView(props: {
  shuttles: Shuttle[];
  onOpenSettings?: () => void;
  launchIntent?: MapLaunchIntent | null;
  onConsumeIntent?: () => void;
  /** False while another tab is shown (#064): the map stays mounted but stops polling. */
  active?: boolean;
}) {
  const active = props.active ?? true;
  const activeRef = useRef(active);
  activeRef.current = active;
  const now = useNow();
  const [pack, setPack] = useState<BusPack | null>(null);
  const [bands, setBands] = useState<BusBands | null>(null);
  const [stations, setStations] = useState<StationWithCoords[]>(MIDLANDS_STATIONS);
  // Re-evaluated at every hour boundary (#044), not frozen at mount.
  const weather = useWeatherNow(ATHLONE[0], ATHLONE[1]);
  const [radar, setRadar] = useState<RadarSnapshot | null>(null);
  const [shapesVersion, setShapesVersion] = useState(0);
  const [activeRec, setActiveRec] = useState<ActiveRecordingState | null>(() => getActiveRecording());
  const [trackNotice, setTrackNotice] = useState<string | null>(null);
  const [quickDestinations, setQuickDestinations] = useState<SavedPlace[]>(() => savedPlaces());
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  useEffect(() => subscribeSavedPlaces(() => setQuickDestinations(savedPlaces())), []);
  useEffect(
    () =>
      subscribeRouteTracks(() => {
        setActiveRec(getActiveRecording() ? { ...getActiveRecording()! } : null);
        setShapesVersion((v) => v + 1);
      }),
    [],
  );
  const [userFix, setUserFix] = useState<LocationFix | null>(null);
  const [prevFix, setPrevFix] = useState<LocationFix | null>(null);
  const [locating, setLocating] = useState(false);
  const [railBoards, setRailBoards] = useState<Record<string, BoardTrain[]>>({});
  const [railMovements, setRailMovements] = useState<Map<string, Movements | null>>(new Map());
  const [railModel, setRailModel] = useState<DelayModel | null>(null);
  const [rail, setRail] = useState<RailPack | null>(null);

  // Map UI & layer toggles
  const [layers, setLayers] = useState<Record<LayerKey, boolean>>({
    a1: true,
    a2: true,
    buses: true,
    trains: true,
    traffic: false,
    radius: false,
  });
  const theme = useTheme();
  const basemapRef = useRef<Basemap | null>(null);
  useEffect(() => basemapRef.current?.setTheme(theme), [theme]);

  // Search & Directions state
  /** The search bar comes back out of the planner's taller box. */
  const fromPlan = useRef(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchTarget, setSearchTarget] = useState<"browse" | "from" | "to" | "onboard-dest">("browse");
  const [searchText, setSearchText] = useState("");
  const [onlineResults, setOnlineResults] = useState<Place[]>([]);
  const [directionsOpen, setDirectionsOpen] = useState(false);
  const [dirTurns, setDirTurns] = useState(0);
  const [fromPlace, setFromPlace] = useState<Place | null>(null);
  const [toPlace, setToPlace] = useState<Place | null>(null);
  const [factor, setFactor] = useState<TravelFactor>("balanced");
  const [journeys, setJourneys] = useState<PlannedJourney[]>([]);
  const [selectedJourneyId, setSelectedJourneyId] = useState<string | null>(null);
  const [planning, setPlanning] = useState(false);
  const [planFailed, setPlanFailed] = useState(false);
  /** When to travel, and which choice is open. */
  const [planWhen, setPlanWhen] = useState<PlanWhen>(LEAVE_NOW);
  const [chooser, setChooser] = useState<"when" | "factor" | null>(null);
  const choose = (c: "when" | "factor") => { setChooser(chooser === c ? null : c); void hapticSelect(); };
  useEffect(() => { if (!directionsOpen) { setPlanWhen(LEAVE_NOW); setChooser(null); } }, [directionsOpen]);
  /** Asks the planner again after it failed. */
  const [planTry, setPlanTry] = useState(0);
  /** The two places the trips in the list go between. */
  const planned = useRef("");
  const [planLine, setPlanLine] = useState<HomeRoute | null>(null);
  /** The picked planner card shows its steps. */
  const [planOpen, setPlanOpen] = useState(false);

  // Inspector & "I am on this bus" Co-Pilot state
  const [selection, setSelection] = useState<Selection | null>(null);
  const selectionRef = useRef<Selection | null>(null);
  selectionRef.current = selection;
  const reducedMotion = useReducedMotion();
  const [onBoardTripId, setOnBoardTripId] = useState<string | null>(null);
  /** Auto-pan follows the ridden bus until the user drags or zooms (#069). */
  const [follow, setFollow] = useState(true);
  /** Set around our own setView/panTo/fitBounds so they don't switch follow mode off. */
  const programmaticMove = useRef(false);
  const [onBoardDest, setOnBoardDest] = useState<Place | null>(null);
  const [alertStopSeq, setAlertStopSeq] = useState<number | null>(null);
  const [detectOpen, setDetectOpen] = useState(false);
  /** Centre of the button that opened the bus picker, so the picker grows out of it. */
  const [detectFrom, setDetectFrom] = useState<CSSProperties>({});
  const [busQuery, setBusQuery] = useState("");
  useEffect(() => { if (!detectOpen) setBusQuery(""); }, [detectOpen]);
  const [detent, setDetent] = useState<Detent>("half");
  const sheetMinimized = detent === "folded";
  const setSheetMinimized = useCallback((min: boolean) => setDetent(min ? "folded" : "half"), []);
  /** The way home picked in the panel, drawn while the panel shows it. */
  /** Undefined until the first routes are known. */
  const [homeLine, setHomeLine] = useState<HomeRoute | null | undefined>(undefined);

  // Leaflet refs
  const mapEl = useRef<HTMLDivElement>(null);
  const leafletRef = useRef<typeof import("leaflet") | null>(null);
  const mapRef = useRef<import("leaflet").Map | null>(null);
  const layerRefs = useRef<{
    traffic?: import("leaflet").LayerGroup;
    townRoutes?: import("leaflet").LayerGroup;
    radius?: import("leaflet").LayerGroup;
    vehicles?: import("leaflet").LayerGroup;
    home?: import("leaflet").LayerGroup;
    route?: import("leaflet").LayerGroup;
    user?: import("leaflet").LayerGroup;
  }>({});
  const sheetEl = useRef<HTMLDivElement>(null);
  const vehicleLayerRef = useRef<VehicleLayer | null>(null);
  const stopsLayerRef = useRef<StopsLayer | null>(null);
  const [mapReady, setMapReady] = useState(false);
  const [zoom, setZoom] = useState(13);
  /** Move the map without turning follow mode off (#069). */
  const moveMap = useCallback((fn: (m: import("leaflet").Map) => void) => {
    const m = mapRef.current;
    if (!m) return;
    stopMove(m);
    programmaticMove.current = true;
    fn(m);
  }, []);

  const topEl = useRef<HTMLDivElement>(null);
  const fabsEl = useRef<HTMLDivElement>(null);
  const edgeEl = useRef<HTMLDivElement>(null);
  const detentRef = useRef(detent);
  detentRef.current = detent;
  const { handle: sheetHandle, heightAt } = useSheetDrag(sheetEl, detent, setDetent, (...now) => onPanel.current(...now), edgeEl, fabsEl);
  const actionEl = useRef<HTMLElement | null>(null);
  /** The panel's height at which the button over its end starts to go down with it. */
  const slideFrom = useRef(0);
  /** The two ends of the last route drawn, in its direction. */
  const drawnEnds = useRef("");
  const drawnTimes = useRef<string[]>([]);
  /** The map has left the route: a button brings it back. */
  const [loose, setLoose] = useState(false);
  const undock = useCallback(() => { if (way.current) way.current.docked = false; setLoose(true); }, []);
  /** The buttons over the map fade as their room goes, with the panel, not after it. */
  const fadeTools = useCallback((shown: number, rests = false) => {
    const bar = edges.current?.bar ?? topEl.current?.firstElementChild?.getBoundingClientRect().bottom ?? 88;
    const left = isSideways() ? Infinity : (edges.current?.foot ?? footY()) - shown - bar;
    // At rest a control is there or it is not: never half faded.
    const set = (el: HTMLElement | null | undefined, from: number, over: number) => {
      if (!el) return;
      el.style.transition = rests ? "opacity 150ms" : "";
      el.style.opacity = String(rests ? Number(left >= from) : Math.min(1, Math.max(0, 1 - (from - left) / over)));
    };
    // In what is left over a full panel the route is only scraps of itself.
    mapEl.current?.classList.toggle("tight", left < MIN_MAP);
    // Gone before the route takes their row.
    set(topEl.current?.querySelector<HTMLElement>(".map-quick"), rests ? QUICK_ROOM : QUICK_ROOM + 30, 30);
    set(fabsEl.current?.querySelector<HTMLElement>(".map-tools"), TOOLS_ROOM, 20);
    // The button over the panel's end goes down with the panel, and comes back with it.
    const act = actionEl.current;
    if (act && !isSideways()) {
      // It starts when the first card would go under it, and no earlier than half height.
      if (rests || !slideFrom.current) {
        const el = sheetEl.current, card = el?.querySelector<HTMLElement>(".home-routes .route-card");
        slideFrom.current = el && card ? Math.min(opensTo(el, card).end, heightAt("half")) : 186;
      }
      const by = Math.min(ACTION_H, Math.max(0, slideFrom.current - shown)), moved = !rests && by > 0;
      act.style.transition = moved ? "none" : "";
      act.style.transform = moved ? `translateY(${by.toFixed(1)}px)` : "";
    }
    return left;
  }, [heightAt]);
  const onPanel = useRef<(shown: number, rests: boolean, held: boolean) => void>(() => undefined);

  /** Where the panel ends: the top of the tab bar. */
  const footY = () => edgeEl.current?.parentElement?.getBoundingClientRect().bottom ?? window.innerHeight - 62;
  /** The map left between the search bar and the panel at its resting height. */
  const roomAt = useCallback((d: Detent) => {
    if (isSideways()) return Infinity;
    const bar = topEl.current?.firstElementChild?.getBoundingClientRect().bottom ?? 88;
    return footY() - heightAt(d) - bar;
  }, [heightAt]);
  const [room, setRoom] = useState(400);
  const [actionAt, setActionAt] = useState<HTMLElement | null>(null);
  actionEl.current = actionAt;
  /** Counts the times the map changed size: the phone was turned. */
  const [turned, setTurned] = useState(0);
  /** The panel's height where it last came to rest, in steps of 8 px. */
  const [restH, setRestH] = useState(0);
  /** What covers the map: search on top and the panel below, or both beside it when the phone is on its side. */
  const covered = useCallback(() => {
    const { bar, quick: top } = topAt(topEl.current);
    if (isSideways()) return { left: (sheetEl.current?.getBoundingClientRect().right ?? 460) + 16, top: topEl.current?.querySelector(".map-quick") ? top : 0, bottom: 0 };
    const d = detentRef.current;
    const left = roomAt(d);
    // With hardly any map left, keep the view it will come back to.
    const at = left < MIN_MAP ? "half" : d;
    return { left: 0, top: left < QUICK_ROOM && at === d ? bar : top, bottom: heightAt(at) + window.innerHeight - footY() };
  }, [heightAt, roomAt]);
  /** Where you change on the picked route: on a small map its ring gives way to the end it would touch. */
  const rings = useRef<{ dot: import("leaflet").CircleMarker; at: readonly [number, number]; ends: (readonly [number, number])[] }[]>([]);
  /** The picked route, and whether the map is showing it: then it follows the panel, frame by frame. */
  const way = useRef<{ bounds: import("leaflet").LatLngBounds; sides: boolean; side: number; over: number; under: number; docked: boolean; /** Room at the right for a name over or under the end. */ right: number } | null>(null);
  /** What the panel and the search bar cover, in screen pixels, measured when the panel is at rest. */
  const edges = useRef<{ bar: number; quick: number; foot: number } | null>(null);
  const panelH = useRef(0);
  /** The picked route in the map that is left by the panel as it is drawn now. */
  const routeView = useCallback((m: import("leaflet").Map): View => {
    const { bounds, sides, side, over, under, right } = way.current!;
    if (isSideways()) {
      const c = covered();
      return fitView(m, bounds, { paddingTopLeft: [c.left + side, c.top + over], paddingBottomRight: [sides ? side : right, c.bottom + under], maxZoom: 15 });
    }
    const at = edges.current ??= { ...topAt(topEl.current), foot: footY() };
    const room = Math.max(MIN_MAP, at.foot - panelH.current - at.bar);
    // The route takes the quick buttons' row once they have faded out of it.
    const row = Math.min(1, Math.max(0, (room - QUICK_ROOM + 50) / 50));
    return fitView(m, bounds, {
      paddingTopLeft: [side, at.bar + (at.quick - at.bar) * row * row * (3 - 2 * row) + over],
      paddingBottomRight: [sides ? side : right, m.getSize().y - (at.bar + room) + under],
      maxZoom: 15,
    });
  }, [covered]);
  const fitRoute = useCallback((animate: boolean) => {
    if (!way.current) return;
    way.current.docked = true;
    setLoose(false);
    edges.current = null;
    moveMap((m) => glide(m, () => routeView(m), way.current!.bounds.getCenter(), animate && !isReducedMotion()));
  }, [moveMap, routeView]);
  onPanel.current = (shown, rests, held) => {
    panelH.current = shown;
    const left = fadeTools(shown, rests);
    if (held && !isSideways()) {
      setRoom((r) => (r < QUICK_ROOM) === (left < QUICK_ROOM) && (r < TOOLS_ROOM) === (left < TOOLS_ROOM) && (r < THREE_TOOLS) === (left < THREE_TOOLS) ? r : left);
    } else if (rests) setRoom(roomAt(detentRef.current));
    const m = mapRef.current;
    if (!m) return;
    if (rests) { edges.current = null; setRestH(Math.round(shown / 8) * 8); }
    if (way.current?.docked && !isSideways() && moving(m) !== "glide") {
      if (moving(m) !== "hold") stopMove(m);
      programmaticMove.current = true;
      hold(m, routeView(m));
      if (rests) release(m);
    } else if (rests) release(m);
  };
  /** Place names on the map stay clear of everything drawn over it. */
  const kept = useRef<Record<string, Keep>>({});
  const keepClear = useCallback((part: "route" | "town" | "ride" | "bus" | "stations" | "controls", keep: Keep) => {
    // A few pixels are not worth laying every name out again: they would blink.
    const m = mapRef.current, was = kept.current[part];
    if (m && was && !keep.lines.length && !was.lines.length && was.labels.length === keep.labels.length
      && keep.labels.every((l, i) => Math.abs(l.half - was.labels[i].half) < 6 && m.latLngToLayerPoint(l.at).distanceTo(m.latLngToLayerPoint(was.labels[i].at)) < 8)) return;
    kept.current[part] = keep;
    const all = Object.values(kept.current);
    basemapRef.current?.keepClear({ lines: all.flatMap((k) => k.lines), labels: all.flatMap((k) => k.labels), names: all.flatMap((k) => k.names ?? []) });
  }, []);
  /** Puts a place in the middle of the map you can see. */
  const lookAt = useCallback((at: readonly [number, number], zoom?: number, animate = !isReducedMotion()) => {
    moveMap((m) => {
      const z = zoom ?? m.getZoom();
      const c = covered();
      const p = m.project([at[0], at[1]], z);
      const view = { center: m.unproject(p.add([-c.left / 2, (c.bottom - c.top) / 2]), z), zoom: z };
      undock();
      glide(m, () => view, m.unproject(p, z), animate);
    });
  }, [covered, moveMap]);

  // Load pack, bands, stations, weather, and phone GPS once.
  useEffect(() => {
    void loadPack().then(setPack);
    void loadBands().then(setBands).catch(() => setBands(null));
    // Road geometry is lazy (#106): once loaded, redraw overlays and project buses onto real roads.
    void loadShapes()
      .then(() => setShapesVersion((v) => v + 1))
      .catch(() => null);
    // One cached station list per week (#036), not a fetch per mount.
    void stationsCached().then((s) => { if (s.length) setStations(s); });
    // #087: a downloaded bundle swaps in a new pack/bands/shapes object; indexes rebuild for it.
    return subscribeDataBundle((changed) => {
      if (changed.includes("pack")) void loadPack().then(setPack);
      if (changed.includes("bands")) void loadBands().then(setBands).catch(() => undefined);
      if (changed.includes("shapes")) void loadShapes().then(() => setShapesVersion((v) => v + 1)).catch(() => undefined);
    });
  }, []);

  // Poll phone GPS regularly (4s when recording a road track, 10s when riding, 45s idle).
  useEffect(() => {
    let alive = true;
    const pollGps = () => {
      if (document.visibilityState === "hidden" || !activeRef.current) return;
      void locate().then((fix) => {
        if (!alive) return;
        setUserFix(fix);
        if (getActiveRecording()) {
          pushTrackFix({ lat: fix.latitude, lon: fix.longitude, accuracy: fix.accuracy, t: fix.timestamp });
        }
      }).catch(() => undefined);
    };
    pollGps();
    const intervalMs = activeRec ? 4_000 : onBoardTripId ? 10_000 : 45_000;
    const id = setInterval(pollGps, intervalMs);
    return () => { alive = false; clearInterval(id); };
  }, [onBoardTripId, Boolean(activeRec)]);

  // The previous fix, for direction checks in bus detection (#061).
  const lastFixRef = useRef<LocationFix | null>(null);
  useEffect(() => {
    if (!userFix) return;
    const last = lastFixRef.current;
    if (last && last.timestamp < userFix.timestamp) setPrevFix(last);
    lastFixRef.current = userFix;
  }, [userFix]);

  // Refresh live bus + train + traffic radar.
  const onBoardTripRef = useRef<string | null>(null);
  onBoardTripRef.current = onBoardTripId;
  const refreshRadar = useCallback(async () => {
    if (!pack) return;
    {
      const bounds = mapRef.current?.getBounds();
      // #094: viewport + 35% per side, span clamped to [0.12, 1.6] deg.
      const bbox: [number, number, number, number] | undefined = bounds ? radarBbox(bounds) : undefined;
      const c = mapRef.current?.getCenter();
      const center: [number, number] = c ? [c.lat, c.lng] : ATHLONE;
      const ridden = onBoardTripRef.current;
      const sel = selectionRef.current;
      const snap = await fetchRadarSnapshot({
        pack,
        bands,
        weather,
        center,
        bbox,
        trips: ridden ? [ridden] : [],
        focusTrips: sel?.kind === "bus" ? [sel.tripId] : [],
      });
      setRadar(snap);
    }
  }, [pack, bands, weather]);

  // #147: one poller (20 s, backoff on errors, paused while hidden); #064: none while another tab is shown, unless
  // you are on a bus: its arrival time then shows above the tab bar.
  useLiveFeed("radar", refreshRadar, RADAR_REFRESH_MS, !!pack && (active || !!onBoardTripId));
  // A new pack/bands/weather closure refreshes at once instead of waiting for the next tick.
  useEffect(() => {
    if (pack && activeRef.current) void liveData.refresh("radar");
  }, [pack, bands, weather]);

  // #035: back from the background, drop an old fix ("Locating…"), get one fresh
  // high-accuracy fix and refresh the radar at once instead of waiting for the next poll.
  const userFixRef = useRef(userFix);
  userFixRef.current = userFix;
  const refreshRadarRef = useRef(refreshRadar);
  refreshRadarRef.current = refreshRadar;
  useEffect(
    () =>
      onResume(() => {
        if (!activeRef.current) return;
        void recoverOnResume({
          getFix: () => userFixRef.current,
          setFix: setUserFix,
          setLocating,
          locate: (o) => locate(o),
          refresh: () => liveData.refresh("radar"),
        });
      }),
    [],
  );

  // Boarding a bus refreshes at once, with its trip pinned (#065).
  useEffect(() => {
    if (onBoardTripId) void refreshRadarRef.current();
  }, [onBoardTripId]);

  // Leaflet needs its size again after being hidden (#064).
  useEffect(() => {
    if (active) mapRef.current?.invalidateSize();
  }, [active]);

  // Handle launch intents from the home panel and BusView (e.g. "I'm on this bus" or "Show on map").
  const launch = useCallback((intent: MapLaunchIntent) => {
    if (intent.mode === "onboard" && intent.tripId) {
      // Unknown trips (outside the radar) are fetched by id with the next refresh (#065).
      setOnBoardTripId(intent.tripId);
      setFollow(true);
      setSelection(null);
      setDirectionsOpen(false);
      setSheetMinimized(false);
    } else if (intent.mode === "focus-bus" && intent.tripId) {
      setSelection({ kind: "bus", tripId: intent.tripId });
      setSheetMinimized(false);
    } else if (intent.mode === "directions") {
      if (intent.from) setFromPlace(intent.from);
      if (intent.to) setToPlace(intent.to);
      setDirectionsOpen(true);
      setSheetMinimized(false);
    }
  }, [setSheetMinimized]);
  useEffect(() => {
    if (!props.launchIntent) return;
    launch(props.launchIntent);
    props.onConsumeIntent?.();
  }, [props.launchIntent, props.onConsumeIntent, launch]);

  // The panel is about the way home unless something else was opened. Seen whole, the route has
  // the map to itself; closer in, the town's buses and lines come back.
  const homeMode = !onBoardTripId && !directionsOpen && !selection;
  const homeShown = (homeMode || (!onBoardTripId && !directionsOpen && selection?.kind === "layers")) && !!homeLine;
  // While the routes load the map waits too, instead of filling with buses and emptying again.
  const quiet = homeMode && (homeLine === undefined || (homeShown && (zoom < 12.5 || !loose)));

  // Compute A1 & A2 route geometry overlays once pack loads.
  const a1Overlay = useMemo(() => (pack ? routeOverlay(pack, "A1", ROUTE_COLORS.A1) : null), [pack, shapesVersion]);
  const a2Overlay = useMemo(() => (pack ? routeOverlay(pack, "A2", ROUTE_COLORS.A2) : null), [pack, shapesVersion]);

  // Active On-Board Bus + full real-time co-pilot analysis! The last known version is kept
  // when a snapshot lacks the trip (#066): GPS loss must not end the ride.
  const lastRiddenRef = useRef<LiveBusOnMap | null>(null);
  const activeOnBoardBus = useMemo<LiveBusOnMap | null>(() => {
    if (!onBoardTripId) {
      lastRiddenRef.current = null;
      return null;
    }
    const found = radar?.buses.find((b) => b.tripId === onBoardTripId) ?? null;
    if (found) lastRiddenRef.current = found;
    const last = lastRiddenRef.current;
    return found ?? (last?.tripId === onBoardTripId ? last : null);
  }, [onBoardTripId, radar]);
  const rideGpsAgeMin = useMemo(() => {
    const t = activeOnBoardBus?.vehicle?.t;
    return t ? Math.max(0, Math.floor((now - t) / 60_000)) : null;
  }, [activeOnBoardBus, now]);

  // Train links at any station along the ridden route (#063): boards on demand through the
  // shared 20 s cache (#037), and movements for "reaches your destination" (#062).
  const railCodes = useMemo(
    () =>
      activeOnBoardBus
        ? railStationsNear(activeOnBoardBus.stops, stations).slice(0, MAX_RAIL_BOARDS).map((s) => s.code).join(",")
        : "",
    [activeOnBoardBus?.tripId, stations],
  );
  const onBoardDestRef = useRef<Place | null>(null);
  onBoardDestRef.current = onBoardDest;
  useEffect(() => {
    if (!railCodes || !active) return;
    let alive = true;
    const codes = railCodes.split(",");
    const loadBoards = async () => {
      if (document.visibilityState === "hidden") return;
      const boards = await Promise.all(codes.map((c) => api.board(c, 90).catch(() => [] as BoardTrain[])));
      if (!alive) return;
      setRailBoards(Object.fromEntries(codes.map((c, i) => [c, boards[i]])));
      if (!onBoardDestRef.current) return;
      const trains = boards.flat().filter((t) => t.locationType !== "D").slice(0, 12);
      const movs = await Promise.all(trains.map((t) => api.movements(t.code, t.trainDate).catch(() => null)));
      if (alive) setRailMovements(new Map(trains.map((t, i) => [`${t.code}|${t.trainDate}`, movs[i]])));
    };
    void loadBoards();
    const id = setInterval(() => void loadBoards(), 60_000);
    return () => { alive = false; clearInterval(id); };
  }, [railCodes, active, onBoardDest]);

  const onBoardAnalysis = useMemo<OnBoardAnalysis | null>(() => {
    if (!activeOnBoardBus || !pack) return null;
    return analyzeOnBoard({
      bus: activeOnBoardBus,
      pack,
      liveBuses: radar?.buses ?? [activeOnBoardBus],
      traffic: radar?.traffic ?? [],
      userFix,
      destination: onBoardDest,
      bands,
      stations,
      railBoards,
      railMovements,
      shuttles: props.shuttles,
      weather,
      now: new Date(now),
      alightSeq: alertStopSeq,
    });
  }, [activeOnBoardBus, pack, radar, userFix, onBoardDest, bands, stations, railBoards, railMovements, props.shuttles, weather, now, alertStopSeq]);

  /** Where the ridden bus is drawn: on its road, always without GPS, and with it unless the fix is too far off to be on it. */
  const rideAt = useMemo(() => {
    if (!onBoardAnalysis) return null;
    const { currentLat: lat, currentLon: lon, trackingSource, bus } = onBoardAnalysis;
    // Between the stop behind and the next one: in and out of a stop the road runs beside itself.
    let near = null, off = 0;
    if (bus.shape) {
      const next = bus.stops.findIndex((s) => s.seq === onBoardAnalysis.upcomingStops[0]?.stop.seq), calls = bus.shape.callDistM;
      const to = next < 0 ? null : calls[next], from = next < 1 ? 0 : calls[next - 1];
      if (to !== null && from !== null && to > from) { off = from; near = projectPointToPolyline([lat, lon], slicePolyline(bus.shape.shape.line, from, to)); }
      else near = projectPointToPolyline([lat, lon], bus.shape.shape.line);
    }
    return near && (!/gps/.test(trackingSource) || near.offsetM < 150)
      ? { at: near.point as [number, number], alongM: near.alongM + off }
      : { at: [lat, lon] as [number, number], alongM: null };
  }, [onBoardAnalysis]);

  /** Where you get off, once you have said so or asked for an alert there. */
  const rideStop = onBoardAnalysis && (onBoardDest ? onBoardAnalysis.bestStop : onBoardAnalysis.upcomingStops.find((s) => s.stop.seq === alertStopSeq)) || null;
  const rideLead = rideStop ?? onBoardAnalysis?.upcomingStops[0] ?? null;

  // Auto-detect likely buses near phone GPS (direction-checked across two fixes, #061).
  const detectedBuses = useMemo<DetectedBusCandidate[]>(() => {
    if (!userFix || !radar) return [];
    return detectLikelyBuses(userFix, radar.buses, 600, { prevFix, now: new Date(now) });
  }, [userFix, prevFix, radar, now]);

  // The rest of the picker: every running bus, nearest first, or those that match what you type.
  const runningBuses = useMemo(() => {
    if (!detectOpen) return [];
    const q = busQuery.trim().toLowerCase();
    const near = new Set(q ? [] : detectedBuses.map((c) => c.bus.tripId));
    const [lat, lon] = userFix ? [userFix.latitude, userFix.longitude] : ATHLONE;
    const far = (b: LiveBusOnMap) => haversineM(lat, lon, b.lat, b.lon);
    return (radar?.buses ?? [])
      .filter((b) => !near.has(b.tripId) && (!q || `${b.route} ${headsignText(b.headsign)} ${whereNow(b)}`.toLowerCase().includes(q)))
      .sort((a, b) => far(a) - far(b));
  }, [detectOpen, busQuery, detectedBuses, radar, userFix]);

  /** You are not on a bus that is far away: those are listed when you ask. Null: list them all. */
  const [allBuses, setAllBuses] = useState(false);
  useEffect(() => { if (!detectOpen) setAllBuses(false); }, [detectOpen]);
  const nearBuses = useMemo(
    () => (userFix && !busQuery.trim() && !allBuses ? runningBuses.filter((b) => haversineM(userFix.latitude, userFix.longitude, b.lat, b.lon) <= 3000) : null),
    [runningBuses, userFix, busQuery, allBuses],
  );
  const nearNone = nearBuses?.length === 0 && runningBuses.length > 0 && !detectedBuses.length;
  const closeBuses = nearBuses;

  // Trigger haptic alert when the user's alerted stop is next!
  const alertStopInfo = useMemo<OnBoardStopAdvice | null>(() => {
    if (alertStopSeq === null || !onBoardAnalysis) return null;
    return onBoardAnalysis.upcomingStops.find((s) => s.stop.seq === alertStopSeq) ?? null;
  }, [alertStopSeq, onBoardAnalysis]);

  useEffect(() => {
    if (alertStopInfo && alertStopInfo.stopsAway === 0 && typeof navigator !== "undefined" && "vibrate" in navigator) {
      navigator.vibrate?.([180, 90, 180]);
    }
  }, [alertStopInfo?.stop.seq, alertStopInfo?.stopsAway]);

  // The ride as the other tabs show it: minutes to the stop you asked to be told about, else the
  // best stop for your destination, else the last one.
  const rideTarget = onBoardAnalysis
    ? alertStopInfo ?? (onBoardDest ? onBoardAnalysis.bestStop : null) ?? onBoardAnalysis.upcomingStops.at(-1) ?? null
    : null;
  const rideEtaMin = rideTarget ? Math.round(rideTarget.etaMinFromNow) : null;
  useEffect(() => {
    if (!onBoardTripId || !onBoardAnalysis || !rideTarget || rideEtaMin === null) {
      setIslandExtras({ live: null });
      return;
    }
    setIslandExtras({
      live: {
        tripId: onBoardTripId,
        route: onBoardAnalysis.bus.route,
        nextStop: rideTarget.stop.name,
        stopsAway: rideTarget.stopsAway,
        etaMs: Date.now() + rideEtaMin * 60_000,
      },
    });
  }, [onBoardTripId, onBoardAnalysis?.bus.route, rideTarget?.stop.seq, rideTarget?.stopsAway, rideEtaMin]);
  useEffect(() => () => setIslandExtras({ live: null }), []);

  // The rail model loads lazily (#042), only once directions are in use.
  useEffect(() => {
    if (!directionsOpen || railModel) return;
    void loadModel().then(setRailModel).catch(() => undefined);
    void loadRail().then(setRail).catch(() => undefined);
  }, [directionsOpen, railModel]);

  // Plan on input change only (#067): a radar refresh doesn't re-plan, re-order or re-zoom.
  const radarRef = useRef(radar);
  radarRef.current = radar;
  /** Known before the planner starts, so the panel is never empty. */
  const planEnds = `${fromPlace?.id}|${toPlace?.id}`;
  // Both ends are known before the trip is: the map is on its way when the trip gets here.
  useEffect(() => {
    if (!mapReady || !directionsOpen || !fromPlace || !toPlace || onBoardTripId) return;
    moveMap((m) => {
      const c = covered(), L = leafletRef.current!, b = L.latLngBounds([fromPlace.lat, fromPlace.lon], [toPlace.lat, toPlace.lon]);
      const view = fitView(m, b, { paddingTopLeft: [c.left + 80, c.top + 62], paddingBottomRight: [80, c.bottom + 58], maxZoom: 15 });
      glide(m, () => view, b.getCenter(), !isReducedMotion());
    });
  }, [mapReady, directionsOpen, planEnds]);
  const runPlan = useCallback(() => {
    if (!pack || !fromPlace || !toPlace) return null;
    return planMultiModalJourney({
      from: fromPlace,
      to: toPlace,
      pack,
      liveBuses: radarRef.current?.buses ?? [],
      traffic: radarRef.current?.traffic ?? [],
      bands,
      weather,
      shuttles: props.shuttles,
      stations,
      factor,
      model: railModel,
      rail,
      when: planWhen.mode === "now" ? undefined : planWhen,
    });
  }, [pack, fromPlace, toPlace, factor, bands, weather, props.shuttles, stations, railModel, rail, planWhen]);

  useEffect(() => {
    const plan = runPlan();
    if (!plan) {
      setJourneys([]);
      setSelectedJourneyId(null);
      return;
    }
    let cancelled = false;
    setPlanning(true);
    setPlanFailed(false);
    // Trips between other places are not an answer to this question.
    if (planned.current !== planEnds) { planned.current = planEnds; setJourneys([]); setSelectedJourneyId(null); }
    void plan.then((list) => {
      if (cancelled) return;
      setJourneys(list);
      setSelectedJourneyId((prev) => (prev && list.some((j) => j.id === prev) ? prev : (list[0]?.id ?? null)));
      setPlanning(false);
    }).catch(() => {
      if (!cancelled) { setPlanning(false); setPlanFailed(true); }
    });
    return () => { cancelled = true; };
  }, [runPlan, planTry]);

  // Live re-time every 60 s with the latest radar, keeping the order and selection (#067).
  useEffect(() => {
    if (!active || !fromPlace || !toPlace) return;
    let cancelled = false;
    const id = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void runPlan()?.then((list) => {
        if (!cancelled) setJourneys((prev) => mergeRetimed(prev, list));
      }).catch(() => undefined);
    }, RETIME_MS);
    return () => { cancelled = true; clearInterval(id); };
  }, [runPlan, active, fromPlace, toPlace]);

  const planDay = serviceDateOf(planWhen.mode === "now" ? now : planWhen.atMs), planToday = planDay === serviceDateOf(now);
  const selectedJourney = useMemo(
    () => journeys.find((j) => j.id === selectedJourneyId) ?? journeys[0] ?? null,
    [journeys, selectedJourneyId],
  );

  // The planned trip as lines: at once, then along the roads and paths.
  useEffect(() => {
    const line = selectedJourney && directionsOpen ? plannedRoute(selectedJourney, pack) : null;
    setPlanLine(line);
    if (!line) return;
    let live = true;
    void onRoads(line).then((x) => { if (live) setPlanLine(x); });
    return () => { live = false; };
  }, [selectedJourney && `${selectedJourney.id}|${selectedJourney.departS}|${selectedJourney.arriveS}`, directionsOpen, pack, shapesVersion]);

  // Local + debounced online Nominatim search results.
  const localResults = useMemo(
    () => searchPlacesLocal(searchText, pack, stations, 10),
    [searchText, pack, stations],
  );

  // Nominatim: 600 ms debounce, 1 req/s, 24 h cache (#072).
  const onlineSearch = useMemo(() => createOnlineSearch((_q, places) => setOnlineResults(places)), []);
  useEffect(() => {
    if (!searchOpen) {
      onlineSearch.cancel();
      setOnlineResults([]);
      return;
    }
    onlineSearch.query(searchText);
  }, [searchOpen, searchText, onlineSearch]);
  useEffect(() => () => onlineSearch.cancel(), [onlineSearch]);

  const mergedSearchResults = useMemo(() => {
    // Around Athlone first: a namesake 80 km away is rarely the one meant.
    const far = (p: { lat: number; lon: number }) => haversineM(p.lat, p.lon, ATHLONE[0], ATHLONE[1]) > 40_000;
    const online = onlineResults.filter((r) => !localResults.some((x) => haversineM(x.lat, x.lon, r.lat, r.lon) < 80 && x.name.toLowerCase() === r.name.toLowerCase()));
    const all = [...localResults, ...online];
    return [...all.filter((p) => !far(p)), ...all.filter(far)].slice(0, 12);
  }, [localResults, onlineResults]);

  // Initialize Leaflet map once.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const [L] = await Promise.all([
        import("leaflet").then((m) => m.default),
        import("leaflet/dist/leaflet.css"),
      ]);
      if (cancelled || !mapEl.current) return;
      leafletRef.current = L;
      const m = L.map(mapEl.current, {
        center: ATHLONE,
        zoom: 13,
        zoomControl: false,
        zoomSnap: 0, // the route fills the map that is left, at whatever zoom that takes
        attributionControl: false, // the credit sits on the panel's edge, see .map-credit
        fadeAnimation: true,
      });
      basemapRef.current = addBasemap(L, m, getTheme());

      layerRefs.current = {
        traffic: L.layerGroup().addTo(m),
        townRoutes: L.layerGroup().addTo(m),
        radius: L.layerGroup().addTo(m),
        home: L.layerGroup().addTo(m),
        route: L.layerGroup().addTo(m),
        vehicles: L.layerGroup().addTo(m),
        user: L.layerGroup().addTo(m),
      };
      // #110/#113: keyed vehicle layer (canvas vectors, SVG halo pane); #121 stop dots.
      vehicleLayerRef.current = new VehicleLayer(L, m, {
        onSelect: (tripId) => {
          if (tripId === onBoardTripRef.current) return;
          setSelection(tripId.startsWith("train:") ? { kind: "train", code: tripId.slice(6) } : { kind: "bus", tripId });
          setSheetMinimized(false);
          // Keep the picked vehicle clear of the search bar, the panel and the side buttons.
          const at = vehicleLayerRef.current?.entries.get(tripId)?.shown;
          const c = covered();
          if (at) undock();
          if (at) moveMap((map) => map.panInside(at, { paddingTopLeft: [c.left + 90, c.top + 50], paddingBottomRight: [120, c.bottom + 50] }));
        },
      });
      stopsLayerRef.current = new StopsLayer(L, m, (dot) => {
        setSelection({ kind: "stop", group: dot.group });
        setSheetMinimized(false);
      });

      // Tap anywhere on the map to drop a Google-Maps-style pin!
      m.on("click", (e: import("leaflet").LeafletMouseEvent) => {
        const lat = Number(e.latlng.lat.toFixed(5));
        const lon = Number(e.latlng.lng.toFixed(5));
        const near = basemapRef.current?.placeNear(lat, lon);
        setSelection({
          kind: "pin",
          place: {
            id: `pin:${lat},${lon}`,
            name: "Dropped pin",
            subtitle: near ? `Near ${near}` : `${lat.toFixed(4)}, ${lon.toFixed(4)}`,
            kind: "pin",
            lat,
            lon,
          },
        });
        setSheetMinimized(false);
      });

      // #069: a user drag or zoom stops auto-follow; our own moves don't.
      // #251: pan-time solid-tint swap removes backdrop-filter while moving.
      let moveEndTimer: ReturnType<typeof setTimeout> | null = null;
      const startMove = () => {
        if (moveEndTimer) {
          clearTimeout(moveEndTimer);
          moveEndTimer = null;
        }
        document.documentElement.classList.add("map-moving");
      };
      const endMove = () => {
        programmaticMove.current = false;
        if (moveEndTimer) clearTimeout(moveEndTimer);
        moveEndTimer = setTimeout(() => {
          document.documentElement.classList.remove("map-moving");
          moveEndTimer = null;
        }, 150);
      };
      const userMoved = () => {
        if (!programmaticMove.current) { setFollow(false); touched.current = true; undock(); }
        startMove();
      };
      m.on("movestart", startMove);
      m.on("dragstart", userMoved);
      m.on("zoomstart", userMoved);
      m.on("moveend", endMove);
      m.on("resize", () => setTurned((n) => n + 1));
      m.on("zoomend", () => setZoom(m.getZoom()));

      mapRef.current = m;
      setMapReady(true);
    })();
    return () => {
      cancelled = true;
      vehicleLayerRef.current?.destroy();
      vehicleLayerRef.current = null;
      stopsLayerRef.current?.destroy();
      stopsLayerRef.current = null;
      basemapRef.current?.destroy();
      basemapRef.current = null;
      mapRef.current?.remove();
      mapRef.current = null;
      setMapReady(false);
    };
  }, []);

  const busPicked = selection?.kind === "bus";
  /** A bus on another road is shown alone. */
  const otherBus = busPicked && !/^A[12]$/.test(radar?.buses.find((b) => b.tripId === selection.tripId)?.route ?? "A1");
  const pickedDot = useRef<import("leaflet").CircleMarker | null>(null);
  const pickedOn = selection?.kind === "stop" ? selection.route : undefined;
  const stopPicked = selection?.kind === "stop";
  // Draw A1 & A2 route overlays.
  useEffect(() => {
    const L = leafletRef.current;
    const group = layerRefs.current.townRoutes;
    if (!mapReady || !L || !group) return;
    group.clearLayers();
    // One line at a time: a ride or a planned trip draws its own.
    const busy = quiet || zoom < 11.5 || !!onBoardTripId || !!selectedJourney || otherBus;
    const town: Keep["lines"] = [];
    // Behind the picked route or the road of a tapped bus they are only context.
    const behind = homeShown || busPicked;
    if (busy && !activeRec) { keepClear("town", NOTHING); return; }

    const drawOverlay = (ov: ReturnType<typeof routeOverlay>, enabled: boolean) => {
      if (!ov || !enabled || busy) return;
      const m = mapRef.current;
      // Every direction (#068); real road-following polyline (user GPS track -> GTFS shape -> stops).
      ov.directions.forEach((dir, dirIdx) => {
      const raw = dir.line.length >= 2 ? dir.line : dir.stops.map((s) => [s.lat, s.lon] as [number, number]);
      // Behind the picked route A1 and A2 run side by side where they share a street, both ways on one line each.
      const aside = behind ? ((ov.route === "A1") === (dirIdx === 0) ? 1.6 : -1.6) : dirIdx > 0 ? 3 : 0;
      const pts = aside && m ? offsetLatLngs(m, L, raw, aside) : raw;
      town.push(pts);
      // The dark casings go under every line, so the two directions read as one road.
      const line = { lineCap: "round", lineJoin: "round", interactive: false } as const;
      soft(L.polyline(pts, { ...line, color: paper(), weight: 5, opacity: 0.9 })).addTo(group).bringToBack();
      soft(L.polyline(pts, { ...line, color: onMap(ov.color), weight: behind || dirIdx > 0 ? 2 : 2.5, opacity: pickedOn && ov.route !== pickedOn ? 0.3 : behind ? 0.5 : 0.8 })).addTo(group);
      if (behind) return;

      dir.stops.forEach((s, idx) => {
        const major = idx === 0 || idx === dir.stops.length - 1 || /athlone stn|golden island|tus east|primary care|bellanamullia|northgate/i.test(s.name);
        if (!major) return;
        L.circleMarker([s.lat, s.lon], {
          radius: 3.5,
          weight: 1.5,
          color: onMap(ov.color),
          fillColor: paper(),
          fillOpacity: 1,
        })
          .bindTooltip(escapeHtml(`${ov.route} · ${s.name}`), { direction: "top", offset: [0, -6] })
          .on("click", (ev: import("leaflet").LeafletMouseEvent) => {
            L.DomEvent.stopPropagation(ev);
            setSelection({
              kind: "pin",
              place: {
                id: `stop-pin:${s.stopId}`,
                name: s.name,
                subtitle: `Bus stop · ${ov.route}`,
                kind: "stop",
                lat: s.lat,
                lon: s.lon,
              },
            });
            setSheetMinimized(false);
          })
          .addTo(group);
      });
      });
    };

    // The one whose stop you look at goes on top.
    const on = pickedOn === "A1" ? [a2Overlay, a1Overlay] : [a1Overlay, a2Overlay];
    for (const ov of on) drawOverlay(ov, ov === a1Overlay ? layers.a1 : layers.a2);
    // Every stop goes over every line.
    group.eachLayer((l) => { if ("getRadius" in l) (l as import("leaflet").CircleMarker).bringToFront(); });
    if (behind) {
      const all = group.getLayers() as import("leaflet").Polyline[];
      for (const under of [false, true]) for (const l of all) if ((l.options.weight === 5) === under) l.bringToBack();
    }
    pickedDot.current?.bringToFront();
    keepClear("town", { lines: town, labels: [] });
    // They go as the map zooms out to where they are not drawn, not all at once when it gets there.
    const m = mapRef.current, gone = homeShown ? 12.5 : 11.5, lines = group.getLayers();
    const fade = () => {
      const o = Math.min(1, Math.max(0, ((m?.getZoom() ?? 20) - gone) * 2));
      for (const l of lines) { const el = (l as import("leaflet").Path).getElement?.() as SVGElement | undefined; if (el) el.style.opacity = o < 1 ? o.toFixed(2) : ""; }
    };
    fade();
    m?.on("zoom", fade);

    // Live GPS road-track recording breadcrumb trail (orchid dashed).
    if (activeRec && activeRec.points.length >= 2) {
      L.polyline(
        activeRec.points.map((p) => [p.lat, p.lon] as [number, number]),
        {
          color: YOU_COLOR,
          weight: 5,
          opacity: 0.95,
          dashArray: "8 6",
          lineCap: "round",
          interactive: false,
        },
      ).addTo(group);
    }
    return () => { m?.off("zoom", fade); };
  }, [mapReady, a1Overlay, a2Overlay, layers.a1, layers.a2, zoom, activeRec, quiet, theme, onBoardTripId, selectedJourney, homeShown, busPicked, otherBus, pickedOn]);

  // Draw live traffic & high-congestion zones.
  useEffect(() => {
    const L = leafletRef.current;
    const group = layerRefs.current.traffic;
    if (!mapReady || !L || !group) return;
    group.clearLayers();
    if (!layers.traffic || !radar || quiet) return;

    const select = (id: string) => (ev: import("leaflet").LeafletMouseEvent) => {
      L.DomEvent.stopPropagation(ev);
      setSelection({ kind: "traffic", id });
      setSheetMinimized(false);
    };
    for (const z of radar.traffic) {
      if (z.severity === "clear") continue;
      // #127: live probes solid in severity colour; typical patterns dashed neutral at 40%.
      const st = trafficRenderStyle(z, trafficColor);
      if (z.polyline.length >= 2) {
        L.polyline(z.polyline, {
          color: st.color,
          weight: z.severity === "severe" ? 8 : z.severity === "heavy" ? 6.5 : 5,
          opacity: st.opacity,
          dashArray: st.dashArray,
          lineCap: "round",
        })
          .on("click", select(z.id))
          .addTo(group);
        continue; // the road itself is enough; the circle is for places without a road line
      }
      L.circle(z.center, {
        radius: z.radiusM,
        color: st.color,
        weight: 1.5,
        opacity: st.opacity,
        dashArray: st.dashArray,
        fillColor: st.color,
        fillOpacity: st.evidence === "typical" ? 0.05 : z.severity === "severe" ? 0.22 : z.severity === "heavy" ? 0.16 : 0.11,
      })
        .on("click", select(z.id))
        .addTo(group);
    }
  }, [mapReady, radar, layers.traffic, quiet]);

  // The station your own dot stands on shows no dot of its own, nor one your route already names.
  /** Where your own dot is, to about 10 m. */
  const youLat = userFix ? Math.round(userFix.latitude * 1e4) / 1e4 : null, youLon = userFix ? Math.round(userFix.longitude * 1e4) / 1e4 : null;
  const underYou = userFix && isFixFresh(userFix, FIX_FRESH_MS) && stations.find((s) => haversineM(s.lat, s.lon, userFix.latitude, userFix.longitude) < (14 * 93_300) / 2 ** zoom)?.code;

  // Draw live buses, live trains, Irish Rail stations, and uncertainty radii ("where they could be").
  useEffect(() => {
    const L = leafletRef.current;
    const vGroup = layerRefs.current.vehicles;
    const rGroup = layerRefs.current.radius;
    if (!mapReady || !L || !vGroup || !rGroup) return;
    vGroup.clearLayers();
    rGroup.clearLayers();

    // Rail stations when Trains layer is enabled.
    const railShown = layers.trains && !quiet && !directionsOpen && !onBoardTripId;
    keepClear("stations", railShown ? { lines: [], labels: stations.map((s) => ({ at: [s.lat, s.lon], half: 8, dy: 0 })) } : NOTHING);
    if (railShown) {
      for (const st of stations) {
        if (st.code === underYou || (homeShown && homeLine.stops.some((s) => !s.mid && haversineM(s.at[0], s.at[1], st.lat, st.lon) < 250))) continue;
        L.circleMarker([st.lat, st.lon], {
          radius: st.code === "ATLNE" ? 5 : zoom < 11 ? 2.5 : 4,
          weight: zoom < 11 ? 1.5 : 2,
          color: onMap(ROUTE_COLORS.rail),
          fillColor: paper(),
          fillOpacity: 1,
        })
          // #126: permanent small labels from z14; hover-only below.
          .bindTooltip(escapeHtml(`${st.name} station`), {
            direction: zoom >= 14 ? "bottom" : "top",
            offset: zoom >= 14 ? [0, 8] : [0, -6],
            // Beside the road of a bus you look at or ride, they would lie across it.
            permanent: zoom >= 14 && !busPicked && !onBoardTripId && !(homeShown && homeLine.stops.some((s) => haversineM(s.at[0], s.at[1], st.lat, st.lon) < 400)),
            className: zoom >= 14 ? "station-label" : undefined,
          })
          .on("click", (ev: import("leaflet").LeafletMouseEvent) => {
            L.DomEvent.stopPropagation(ev);
            setSelection({
              kind: "pin",
              place: {
                id: `station:${st.code}`,
                name: `${st.name} Station`,
                subtitle: `Irish Rail · ${st.code}`,
                kind: "station",
                lat: st.lat,
                lon: st.lon,
                stationCode: st.code,
              },
            });
            setSheetMinimized(false);
          })
          .addTo(vGroup);
      }
    }

    if (!radar) return;
    const you: Taken[] = youLat !== null && youLon !== null ? [{ at: [youLat, youLon], half: 11, tall: 22 }] : [];

    // The road of the bus you tapped.
    const tapped = selection?.kind === "bus" && !onBoardTripId ? radar.buses.find((b) => b.tripId === selection.tripId) : undefined;
    if (tapped) {
      const pts = tapped.shape?.shape.line ?? tapped.stops.map((s) => [s.lat, s.lon] as [number, number]);
      const line = { interactive: false, lineCap: "round", lineJoin: "round" } as const;
      soft(L.polyline(pts, { ...line, color: paper(), weight: 8 })).addTo(rGroup);
      // The road behind it fades, as on a ride.
      const road = onMap(resolveRouteColor(tapped.route)), along = projectPointToPolyline([tapped.lat, tapped.lon], pts)?.alongM ?? 0;
      soft(L.polyline(slicePolyline(pts, 0, along), { ...line, color: road, weight: 4, opacity: 0.35 })).addTo(rGroup);
      soft(L.polyline(slicePolyline(pts, along, Infinity), { ...line, color: road, weight: 4 })).addTo(rGroup);
      const back = strayed(tapped);
      if (back) L.polyline([[tapped.lat, tapped.lon], back], { ...line, color: onMap(resolveRouteColor(tapped.route)), weight: 2.5, dashArray: "1 7", opacity: 0.8 }).addTo(rGroup);
      // Where it goes next, as on a ride.
      const next = back ? null : nextOf(tapped);
      let stopLabel: Keep["labels"][number] | null = null;
      if (next) {
        const half = 14 + next.name.length * 3.8, side = labelSide([next.lat, next.lon], half, pts, [tapped.lat, tapped.lon], zoom, you);
        stopLabel = { at: [next.lat, next.lon], half, ...labelAt(side, half) };
        L.circleMarker([next.lat, next.lon], { radius: 6, weight: 3, color: onMap(resolveRouteColor(tapped.route)), className: "next-stop", fillColor: "#F1F4F9", fillOpacity: 1, interactive: false })
          .bindTooltip(`${escapeHtml(next.name)}<small>${clock(next.etaS)}</small>`, { direction: side, permanent: true, className: "place-label", opacity: 1, offset: labelOffset(side) })
          .addTo(vGroup);
      }
      keepClear("bus", { lines: [pts], labels: stopLabel ? [stopLabel] : [], names: next ? [next.name] : [] });
    } else keepClear("bus", NOTHING);

    // Live buses (the ridden bus even when the snapshot lost it, #066) go through the keyed
    // vehicle layer (#110): markers persist across polls and glide between fixes (#111).
    const drawn =
      activeOnBoardBus && !radar.buses.some((b) => b.tripId === activeOnBoardBus.tripId)
        ? [...radar.buses, activeOnBoardBus]
        : radar.buses;
    // Zoomed out, or with a trip planned, only the buses you would take.
    const only = quiet ? homeLine?.tripIds ?? [] : directionsOpen ? (selectedJourney && planToday ? selectedJourney.legs.map((l) => l.tripId) : []) : null;
    const shown = drawn.filter((b) => !only || only.includes(b.tripId)).filter(
      (b) =>
        (b.route === "A1" && layers.a1) ||
        (b.route === "A2" && layers.a2) ||
        (b.route !== "A1" && b.route !== "A2" && layers.buses) ||
        b.tripId === onBoardTripId,
    );
    const selectedTripId = selection?.kind === "bus" ? selection.tripId : selection?.kind === "train" ? `train:${selection.code}` : null;
    vehicleLayerRef.current?.update(
      [
        ...shown.map((b) => {
          const isRiding = b.tripId === onBoardTripId;
          const item = busToVehicleItem(b, resolveRouteColor(b.route), headingReach(zoom));
          return isRiding && rideAt ? { ...item, lat: rideAt.at[0], lon: rideAt.at[1], alongM: rideAt.alongM, headingDeg: (rideAt.alongM !== null && rideAt.alongM !== undefined && b.shape ? tangentHeading(b.shape.shape.line, rideAt.alongM, headingReach(zoom)) : null) ?? item.headingDeg } : item;
        }),
        ...(layers.trains && !only && !onBoardTripId ? radar.trains.map((tr) => { const item = trainToVehicleItem(tr, ROUTE_COLORS.rail); return item.tripId === selectedTripId ? { ...item, color: PICKED } : item; }) : []),
      ],
      { zoom, riderTripId: onBoardTripId, selectedTripId, showRadius: layers.radius, reducedMotion },
    );

    // If riding a bus, highlight its route and best stops.
    const riding = onBoardTripId ? shown.find((b) => b.tripId === onBoardTripId) : undefined;
    if (riding && onBoardAnalysis && rideAt) {
      const b = riding;
      const pts = b.shape?.shape.line ?? b.stops.map((s) => [s.lat, s.lon] as [number, number]);
      const labels: Keep["labels"] = [], names: string[] = [], placed = [...you];
      const at = rideAt.at;
      // The road behind you fades; the one ahead keeps the colour of the bus.
      const color = onMap(resolveRouteColor(b.route));
      labels.push({ at, half: 44, dy: 0 });
      const along = rideAt.alongM ?? projectPointToPolyline(at, pts)?.alongM ?? 0;
      const line = { interactive: false, lineCap: "round", lineJoin: "round" } as const;
      const behind = slicePolyline(pts, 0, along), ahead = slicePolyline(pts, along, Infinity);
      soft(L.polyline(pts, { ...line, color: paper(), weight: 9 })).addTo(rGroup);
      soft(L.polyline(behind, { ...line, color, weight: 5, opacity: 0.35 })).addTo(rGroup);
      soft(L.polyline(ahead, { ...line, color, weight: 5 })).addTo(rGroup);
      // Off its usual road: a faint line from the bus to where it joins the road again.
      if (ahead.length && haversineM(at[0], at[1], ahead[0][0], ahead[0][1]) >= 150) L.polyline([at, ahead[0]], { ...line, color, weight: 5, opacity: 0.45 }).addTo(rGroup);
      for (const s of onBoardAnalysis.upcomingStops) {
        const next = s === onBoardAnalysis.upcomingStops[0];
        const wanted = next || s.isBestStop || s.stop.seq === alertStopSeq;
        if (!wanted && !s.links.length) continue;
        // Where it hides the least of the road ahead, and not the bus.
        const half = 14 + s.stop.name.length * 3.8, side = labelSide([s.stop.lat, s.stop.lon], half, pts, at, zoom, placed);
        // Two stops too close for both names: the next one, or yours, is named and the other once there is room.
        const named = next || (wanted && !labelHits([s.stop.lat, s.stop.lon], half, side, placed, zoom));
        if (named) placed.push({ at: [s.stop.lat, s.stop.lon], half, ...labelAt(side, half) });
        if (named) names.push(s.stop.name);
        if (named) labels.push({ at: [s.stop.lat, s.stop.lon], half, ...labelAt(side, half) });
        L.circleMarker([s.stop.lat, s.stop.lon], {
          radius: s.isBestStop || s.stop.seq === alertStopSeq ? 7 : next ? 6 : 4.5,
          weight: next ? 3 : 2.5,
          color,
          className: next ? "next-stop" : undefined,
          // The next stop stands out on the dark map too; the bus steps off it (giveWay).
          fillColor: next ? "#F1F4F9" : paper(),
          fillOpacity: 1,
        })
          .bindTooltip(
            `${escapeHtml(s.stop.name)}<small>${clock(s.etaS)}</small>`,
            { direction: side, permanent: named, className: "place-label", opacity: 1, offset: labelOffset(side) },
          )
          .addTo(vGroup);
      }
      keepClear("ride", { lines: [pts], labels, names });
    } else keepClear("ride", NOTHING);

  }, [mapReady, radar, layers, stations, onBoardTripId, onBoardAnalysis, alertStopSeq, selection, activeOnBoardBus, zoom, reducedMotion, pack, quiet, homeLine, theme, directionsOpen, selectedJourney, planToday, rideAt, underYou, youLat, youLon, homeShown]);

  // #121: stop dots (all groups at z >= 15, hubs below), only when the zoom band changes.
  useEffect(() => {
    if (!mapReady) return;
    stopsLayerRef.current?.update(pack, zoom, zoom >= 12 && !quiet && !homeShown && !busPicked && !stopPicked && !selectedJourney && !onBoardTripId && (layers.buses || layers.a1 || layers.a2));
  }, [mapReady, pack, zoom, layers.buses, layers.a1, layers.a2, quiet, theme, selectedJourney, onBoardTripId, homeShown, busPicked, stopPicked]);

  // The picked way, home or planned: one line, one colour, with the places you change at.
  const shownLine = directionsOpen ? planLine : homeShown ? homeLine : null;
  const lastFit = useRef<string | null>(null);
  const everFit = useRef(false);
  /** The user has moved the map since the last route was shown. */
  const touched = useRef(false);
  useEffect(() => {
    const L = leafletRef.current;
    const group = layerRefs.current.home;
    if (!mapReady || !L || !group) return;
    group.clearLayers();
    if (onBoardTripId) lastFit.current = null; // come back to the whole route
    if (!shownLine || onBoardTripId) { way.current = null; keepClear("route", NOTHING); return; }
    const fresh = lastFit.current !== shownLine.way;
    const line = { lineCap: "round", lineJoin: "round", interactive: false, smoothFactor: 0.6 } as const;
    for (const l of shownLine.lines) if (l.kind === "ride") soft(L.polyline(l.points, { ...line, color: paper(), weight: 9 })).addTo(group);
    // Each ride in its own colour, as on its number in the panel; so are the rings at its ends.
    const rideTint = (l: { route?: string }) => onMap(l.route ? resolveRouteColor(l.route) : PICKED);
    const ringTint = (at: readonly [number, number], arriving: boolean) => {
      const at30 = (p: readonly [number, number]) => haversineM(p[0], p[1], at[0], at[1]) < 30;
      const l = shownLine.lines.find((x) => x.kind === "ride" && at30(x.points[arriving ? x.points.length - 1 : 0]))
        ?? shownLine.lines.find((x) => x.kind === "ride" && at30(x.points[arriving ? 0 : x.points.length - 1]));
      return l ? rideTint(l) : onMap(PICKED);
    };
    for (const l of shownLine.lines) if (l.kind === "ride") soft(L.polyline(l.points, { ...line, color: rideTint(l), weight: 5, opacity: l.road ? 1 : 0.45 })).addTo(group);
    // Walks go over the rides: you walk to the bus even where its road runs the same way.
    const rides = shownLine.lines.filter((l) => l.kind === "ride" && l.road).map((l) => l.points);
    for (const l of shownLine.lines) if (l.kind === "walk") {
      // On the ride's own road it runs beside the ride instead of over it.
      const shared = rides.length ? l.points.filter((p) => rides.some((r) => (projectPointToPolyline(p, r)?.offsetM ?? Infinity) < 15)).length > l.points.length * 0.4 : false;
      if (!shared) soft(L.polyline(l.points, { ...line, color: paper(), weight: 9 })).addTo(group);
      const walk = soft(L.polyline(l.points, { ...line, color: inkLine(), weight: 4, dashArray: "1 8", opacity: l.road || haversineM(l.points[0][0], l.points[0][1], l.points[l.points.length - 1][0], l.points[l.points.length - 1][1]) < 500 ? 1 : 0.5 })).addTo(group);
      if (shared) {
        const [a, b] = [l.points[0], l.points[l.points.length - 1]];
        const x = (b[1] - a[1]) * Math.cos((a[0] * Math.PI) / 180), y = a[0] - b[0], len = Math.hypot(x, y) || 1;
        (walk.getElement() as SVGElement | undefined)?.style.setProperty("transform", `translate(${((-y / len) * 8).toFixed(1)}px, ${((x / len) * 8).toFixed(1)}px)`);
      }
    }
    // A newly picked route fades in as the map moves to it, once. The way back is the same line, which stays.
    const [from, to] = [shownLine.stops[0].at.join(), shownLine.stops[shownLine.stops.length - 1].at.join()];
    const turnedRound = drawnEnds.current === `${to} ${from}`;
    drawnEnds.current = `${from} ${to}`;
    if (fresh && !reducedMotion && !turnedRound) {
      group.eachLayer((l) => {
        const path = (l as import("leaflet").Path).getElement?.() as SVGPathElement | undefined;
        path?.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: "ease-out" }).finished?.catch(() => undefined);
      });
    }
    const pts = shownLine.lines.flatMap((l) => l.points);
    // Turned round: a light runs along it once, from the new start to the end.
    if (turnedRound && fresh && !reducedMotion) {
      // As wide as the line, and softer at its two ends.
      for (const [size, in_] of [[90, 0], [50, 20]]) {
        const light = soft(L.polyline(pts, { ...line, color: "#FFFFFF", weight: 5, opacity: 0.19 })).addTo(group);
        const path = light.getElement() as SVGPathElement | undefined, long = path?.getTotalLength?.() ?? 0;
        if (path?.animate && long) {
          path.style.strokeDasharray = `${size} ${long + 90}`;
          path.animate([{ strokeDashoffset: 90 - in_ }, { strokeDashoffset: -long - in_ }], { duration: 450, easing: "ease-in-out", fill: "both" }).finished?.catch(() => undefined).finally(() => light.remove());
        } else light.remove();
      }
    }
    const labels: Keep["labels"] = [];
    // The line near each stop: its name goes on the other side.
    const [lats, lons] = [pts.map((p) => p[0]), pts.map((p) => p[1])];
    const span = haversineM(Math.min(...lats), Math.min(...lons), Math.max(...lats), Math.max(...lons));
    // A route that is tall for its width has its names at the sides, which leaves it the whole height.
    const wide = (Math.max(...lons) - Math.min(...lons)) * Math.cos((lats[0] * Math.PI) / 180);
    const sides = shownLine.stops.filter((s) => s.end || s.label).length <= 2 && wide < 1.7 * (Math.max(...lats) - Math.min(...lats));
    const middle = (Math.max(...lons) + Math.min(...lons)) / 2;
    const above = (at: readonly [number, number]) => {
      // A short walk from where you start: not over your own dot.
      const start = haversineM(pts[0][0], pts[0][1], at[0], at[1]);
      if (start > 20 && start < span * 0.4) return pts[0][0] > at[0];
      const near = pts.filter((p) => haversineM(p[0], p[1], at[0], at[1]) < span * 0.15);
      return near.reduce((n, p) => n + p[0] - at[0], 0) > 0;
    };
    let over = false, under = false;
    rings.current = [];
    const names: string[] = [];
    shownLine.stops.forEach((s, i) => {
      const dot = L.circleMarker(s.at, { radius: s.end ? 7 : 5, weight: s.end ? 4 : 3, color: ringTint(s.at, !!s.end), fillColor: paper(), fillOpacity: 1, interactive: false }).addTo(group);
      labels.push({ at: s.at, half: 10, dy: 0 });
      const inner = i > 0 && i < shownLine.stops.length - 1;
      rings.current.push({ dot, at: s.at, ends: inner ? [shownLine.stops[0].at, shownLine.stops[shownLine.stops.length - 1].at] : [] });
      // Turned round, the line stays and its two ends trade sizes.
      if (turnedRound && fresh && !reducedMotion && (s.end || s === shownLine.stops[0])) {
        const el = dot.getElement() as SVGElement | undefined;
        if (el) { el.style.transformBox = "fill-box"; el.style.transformOrigin = "center"; }
        el?.animate?.([{ transform: `scale(${s.end ? 5 / 7 : 7 / 5})` }, { transform: "none" }], { duration: 200, easing: "ease-out" }).finished?.catch(() => undefined);
      }
      if (s.mid && sides) {
        // Where you change: its name stays on the side away from the nearer end.
        const far = (e: { at: readonly [number, number] }) => haversineM(e.at[0], e.at[1], s.at[0], s.at[1]);
        const [a, b] = [shownLine.stops[0], shownLine.stops[shownLine.stops.length - 1]];
        const left = (far(a) < far(b) ? a : b).at[1] > s.at[1], half = 6 + s.name.length * 3.8;
        dot.bindTooltip(escapeHtml(s.name), { permanent: true, direction: left ? "left" : "right", offset: [left ? -10 : 10, 0], className: "place-label plain", opacity: 1 });
        labels.push({ at: s.at, half, dx: left ? -half - 8 : half + 8, dy: 0 });
        names.push(s.name);
        return;
      }
      if (!s.end && !s.label) return;
      // "Athlone Stn" says Athlone too.
      names.push(s.name, s.name.replace(/ (Stn|Station)$/, ""));
      // Only a time that is new fades in.
      const text = escapeHtml(s.name) + (s.time ? `<small${drawnTimes.current.includes(`${s.name} ${s.time}`) ? "" : ' class="new"'}>${s.time}</small>` : "");
      const half = 14 + s.name.length * 3.8, tall = s.time ? 8 : 0;
      if (sides) {
        const left = s.at[1] < middle;
        dot.bindTooltip(text, { permanent: true, direction: left ? "left" : "right", offset: [left ? -11 : 11, 0], className: "place-label", opacity: 1 });
        for (const dy of tall ? [-tall, tall] : [0]) labels.push({ at: s.at, half, dx: left ? -half - 10 : half + 10, dy });
        return;
      }
      const below = above(s.at);
      if (below) under = true; else over = true;
      dot.bindTooltip(text, { permanent: true, direction: below ? "bottom" : "top", offset: [0, below ? 9 : -9], className: "place-label", opacity: 1 });
      for (const dy of tall ? [24, 40] : [24]) labels.push({ at: s.at, half, dy: below ? dy : -dy });
    });
    // A plan that starts on foot starts at a ring too; your own dot hides it when you are there.
    const start = shownLine.lines[0].points[0];
    if (shownLine.lines[0].kind === "walk" && haversineM(...start, ...shownLine.stops[0].at) > 30) {
      const dot = L.circleMarker(start, { radius: 5, weight: 3, color: onMap(PICKED), fillColor: paper(), fillOpacity: 1, interactive: false }).addTo(group);
      labels.push({ at: start, half: 10, dy: 0 });
      rings.current.push({ dot, at: start, ends: [] });
    }
    drawnTimes.current = shownLine.stops.map((s) => `${s.name} ${s.time}`);
    // Turned round, it keeps clear of the same road.
    if (!(fresh && turnedRound && way.current?.docked)) keepClear("route", { lines: shownLine.lines.map((l) => l.points), labels, names });
    const back = !way.current;
    way.current = { bounds: L.latLngBounds(pts), sides,
      // Names beside the route's two ends need room at the sides; names over and under need it there.
      side: sides ? Math.min(136, Math.max(100, 38 + 7.2 * Math.max(...shownLine.stops.filter((s) => s.end || s.label).map((s) => s.name.length)))) : 60, over: over ? 62 : 26, under: under ? 84 : 58, docked: way.current?.docked ?? false,
      right: Math.min(148, Math.max(96, 82 + 3.8 * Math.max(...shownLine.stops.filter((s) => s.end).map((s) => s.name.length)))) };
    if (fresh) touched.current = false;
    if (fresh && turnedRound && way.current.docked) lastFit.current = shownLine.way; // the same road: the map stands still
    else if (mapRef.current && (fresh || (back && !touched.current))) {
      lastFit.current = shownLine.way;
      // The app opens on the route; later ones are travelled to.
      fitRoute(everFit.current && !reducedMotion);
      everFit.current = true;
    }
  }, [mapReady, shownLine, theme, fitRoute, reducedMotion, onBoardTripId, keepClear]);

  useEffect(() => { setRoom(roomAt(detent)); }, [detent, roomAt, onBoardTripId, directionsOpen, turned, planOpen]);
  // The phone was turned: the route is placed again in the map there is now.
  useEffect(() => {
    // On its side the panel has no handle to unfold it with.
    if (turned && isSideways()) setDetent((d) => (d === "folded" ? "half" : d));
    if (turned && way.current?.docked) fitRoute(false);
  }, [turned, fitRoute]);

  // Draw user GPS marker & accuracy circle.
  useEffect(() => {
    const L = leafletRef.current;
    const group = layerRefs.current.user;
    if (!mapReady || !L || !group) return;
    group.clearLayers();
    // Never draw an old fix as "you are here" (#035).
    if (!userFix || !isFixFresh(userFix, FIX_FRESH_MS)) return;
    L.circle([userFix.latitude, userFix.longitude], {
      radius: Math.min(250, Math.max(20, userFix.accuracy)),
      color: YOU_COLOR,
      weight: 1,
      fillColor: YOU_COLOR,
      fillOpacity: 0.14,
      interactive: false,
    }).addTo(group);
    L.marker([userFix.latitude, userFix.longitude], {
      icon: L.divIcon({ className: "user-gps-marker", html: "<span></span>", iconSize: [16, 16], iconAnchor: [8, 8] }),
      zIndexOffset: 1500,
      interactive: false,
    }).addTo(group);
  }, [mapReady, userFix]);

  // Following a ride (#069) keeps the bus and its next stop in view, until the user takes over. The
  // map moves when the next stop changes, when the bus nears the edge, or when it can come closer.
  const framed = useRef<string | null>(null);
  const nextStop = onBoardAnalysis?.upcomingStops[0]?.stop;
  useEffect(() => {
    const L = leafletRef.current;
    const m = mapRef.current;
    if (!rideAt || !follow) { framed.current = null; return; }
    if (!active || !mapReady || !L || !m) return;
    const at = rideAt.at;
    const c = covered();
    const { tl, br } = busRoom(c, at, nextStop);
    const bounds = L.latLngBounds([at, nextStop ? [nextStop.lat, nextStop.lon] : at]);
    const key = `${onBoardTripId}|${nextStop?.seq}|${turned}|${restH}`;
    const p = m.latLngToContainerPoint(at), size = m.getSize();
    const seen = (q: { x: number; y: number }) => q.x > tl[0] - 8 && q.y > tl[1] - 20 && q.x < size.x - 60 && q.y < size.y - br[1] + 20;
    const inView = seen(p) && (!nextStop || seen(m.latLngToContainerPoint([nextStop.lat, nextStop.lon])));
    const closer = Math.min(15, m.getBoundsZoom(bounds, false, L.point(tl[0] + br[0], tl[1] + br[1]))) - m.getZoom() >= 1;
    if (framed.current === key && inView && !closer) return;
    framed.current = key;
    undock();
    moveMap((map) => {
      const view = fitView(map, bounds, { paddingTopLeft: tl, paddingBottomRight: br, maxZoom: 15 });
      glide(map, () => view, bounds.getCenter(), !reducedMotion);
    });
  }, [rideAt?.at[0], rideAt?.at[1], nextStop?.seq, onBoardTripId, follow, active, mapReady, turned, restH, covered, moveMap, reducedMotion]);

  // Badges give way to what floats over the map, and step off your own position.
  useEffect(() => {
    const m = mapRef.current;
    if (!mapReady || !m) return;
    let rects: DOMRect[] = [], edge: DOMRect | null = null, id = 0, at = 0;
    const measure = () => {
      const bar = topEl.current?.getBoundingClientRect().top ?? 32;
      const sheet = sheetEl.current?.getBoundingClientRect();
      // Only the panel's edge: a name further in cannot be seen.
      edge = !sheet?.height ? null : isSideways() ? new DOMRect(sheet.right - 24, sheet.top, 36, sheet.height) : new DOMRect(sheet.left, sheet.top - 22, sheet.width, 50);
      // Buttons that have faded out hold no space.
      const over = [...document.querySelectorAll(".map-search-bar, .map-directions-box, .map-quick button, .map-tools, .map-credit")]
        .filter((el) => Number(el.closest<HTMLElement>(".map-quick, .map-tools")?.style.opacity || 1) > 0.3);
      rects = [new DOMRect(0, 0, window.innerWidth, bar + 4), ...over.map((el) => el.getBoundingClientRect())];
    };
    const run = () => {
      id = 0;
      if (performance.now() - at > 400) { at = performance.now(); measure(); }
      const names = [...(mapEl.current?.querySelectorAll(".place-label:not(.under)") ?? [])].map((el) => el.getBoundingClientRect());
      const stop = mapEl.current?.querySelector(".next-stop")?.getBoundingClientRect();
      if (stop) names.push(new DOMRect(stop.left - 5, stop.top - 5, stop.width + 10, stop.height + 10));
      vehicleLayerRef.current?.giveWay(edge ? [...rects, edge] : rects, names, userFix && isFixFresh(userFix, FIX_FRESH_MS) ? [userFix.latitude, userFix.longitude] : null);
    };
    const soon = () => { id ||= requestAnimationFrame(run); };
    soon();
    // At rest, place names stay out from under what floats over the map.
    let tidy: ReturnType<typeof setTimeout> | undefined;
    const settle = () => {
      clearTimeout(tidy);
      tidy = setTimeout(() => {
        if (moving(m)) return; // its end calls again
        measure();
        // Nor are they cut in half by the sides of the screen.
        const sides = [new DOMRect(0, 0, 28, window.innerHeight), new DOMRect(window.innerWidth - 28, 0, 28, window.innerHeight)];
        // On its side, nothing shows in the gap between the search bar and the panel.
        const sheet = isSideways() ? sheetEl.current?.getBoundingClientRect() : null;
        if (isSideways()) sides.push(new DOMRect(0, window.innerHeight - 16, window.innerWidth, 16));
        if (sheet?.width) sides.push(new DOMRect(sheet.left, 0, sheet.width, window.innerHeight));
        const labels = [...rects, ...sides, ...(edge ? [edge] : [])].filter((r) => r.width && r.height).flatMap((r) => {
          const n = Math.max(1, Math.round(r.height / 20));
          return Array.from({ length: n }, (_, i) => {
            const at = m.containerPointToLatLng([r.left + r.width / 2, r.top + (i + 0.5) * (r.height / n)]);
            return { at: [at.lat, at.lng] as [number, number], half: r.width / 2 + 4, dy: 0 };
          });
        });
        // A stop's own name goes when a button is on top of it, or the screen's side cuts it.
        for (const el of mapEl.current?.querySelectorAll<HTMLElement>(".place-label") ?? []) {
          el.style.translate = "";
          let r = el.getBoundingClientRect();
          // It keeps a little more room under a button than over one.
          const covered = () => r.left < 0 || r.right > window.innerWidth || rects.some((x) => x.width > 0 && r.right > x.left - 2 && r.left < x.right + 2 && r.bottom > x.top - 2 && r.top < x.bottom + 8);
          const side = el.classList.contains("leaflet-tooltip-left") ? 1 : el.classList.contains("leaflet-tooltip-right") ? -1 : 0;
          const inTheWay = side && r.width ? rects.find((x) => x.width > 0 && r.right > x.left - 2 && r.left < x.right + 2 && r.bottom > x.top - 2 && r.top < x.bottom + 8) : undefined;
          if (inTheWay) {
            // A little lower or higher may do.
            const down = inTheWay.bottom + 8 - r.top, up = inTheWay.top - 2 - r.bottom;
            const by = down <= -up ? down : up;
            if (Math.abs(by) <= 20) {
              el.style.translate = `0px ${by.toFixed(1)}px`;
              r = el.getBoundingClientRect();
            }
          }
          if (r.width && side && covered()) {
            el.style.translate = "";
            r = el.getBoundingClientRect();
            // Beside its stop there is no room: under it, then.
            el.style.translate = `${side * (r.width / 2 + 11)}px ${r.height / 2 + 13}px`;
            r = el.getBoundingClientRect();
          }
          const under = covered();
          if (under) el.style.translate = "";
          el.classList.toggle("under", under);
          // The map's own names stay out from behind the ones that show.
          if (!under && r.width) {
            const rows = r.height > 28 ? 2 : 1;
            for (let i = 0; i < rows; i++) {
              const at = m.containerPointToLatLng([r.left + r.width / 2, r.top + ((i + 0.5) * (r.height + 10)) / rows]); // and a little air below
              labels.push({ at: [at.lat, at.lng], half: r.width / 2 + 4, dy: 0 });
            }
          }
        }
        // Nor behind a bus's label.
        for (const el of mapEl.current?.querySelectorAll<HTMLElement>(".map-vehicle-pill") ?? []) {
          const r = el.getBoundingClientRect();
          if (!r.width || r.right < 0 || r.left > window.innerWidth || r.bottom < 0 || r.top > window.innerHeight) continue;
          const at = m.containerPointToLatLng([r.left + r.width / 2, r.top + r.height / 2]);
          labels.push({ at: [at.lat, at.lng], half: r.width / 2 + 4, dy: 0 });
        }
        if (userFix && isFixFresh(userFix, FIX_FRESH_MS)) labels.push({ at: [userFix.latitude, userFix.longitude], half: 12, dy: 0 });
        keepClear("controls", { lines: [], labels });
        // Back once the map has made room for them.
        tidy = setTimeout(() => { if (!moving(m)) basemapRef.current?.hush(false); }, 60);
      }, 60);
    };
    // Moved by the app or the panel, not by a finger on the map.
    const hush = () => { if (moving(m)) { clearTimeout(tidy); basemapRef.current?.hush(true); mapEl.current?.querySelectorAll(".place-label.under").forEach((el) => el.classList.remove("under")); mapEl.current?.querySelectorAll<HTMLElement>(".place-label").forEach((el) => { el.style.translate = ""; }); } };
    m.on("movestart", hush);
    m.on("moveend", settle);
    settle();
    hush(); // already on its way
    // Once more when the panel and the buttons on its edge have settled.
    const later = setTimeout(() => { at = 0; soon(); settle(); }, 450);
    m.on("move zoomend moveend", soon);
    return () => { m.off("move zoomend moveend", soon); m.off("moveend", settle); m.off("movestart", hush); cancelAnimationFrame(id); clearTimeout(later); clearTimeout(tidy); };
  }, [mapReady, radar, userFix, detent, directionsOpen, homeMode, zoom, active, onBoardTripId, onBoardAnalysis, selection, shownLine]);

  useEffect(() => {
    const m = mapRef.current;
    if (!mapReady || !m) return;
    const apart = () => {
      const fix = userFixRef.current, you = fix && isFixFresh(fix, FIX_FRESH_MS) && m.latLngToLayerPoint([fix.latitude, fix.longitude]);
      for (const { dot, at, ends } of rings.current) {
        const p = m.latLngToLayerPoint(at as [number, number]), el = dot.getElement() as SVGElement | undefined;
        const atEnd = ends.some((e) => p.distanceTo(m.latLngToLayerPoint(e as [number, number])) < 20);
        if (el) el.style.opacity = atEnd || (you && p.distanceTo(you) < 18) ? "0" : "";
        // The name of the change gives way to the names of the two ends.
        const name = dot.getTooltip()?.getElement();
        if (!name?.classList.contains("plain")) continue;
        const r = name.getBoundingClientRect();
        name.classList.toggle("clash", atEnd || [...(mapEl.current?.querySelectorAll(".place-label:not(.plain)") ?? [])].some((o) => {
          const b = o.getBoundingClientRect();
          return b.width > 0 && r.right > b.left - 4 && r.left < b.right + 4 && r.bottom > b.top && r.top < b.bottom;
        }));
      }
    };
    apart();
    m.on("zoom zoomend", apart);
    return () => { m.off("zoom zoomend", apart); };
  }, [mapReady, shownLine, onBoardTripId, theme, !!userFix && isFixFresh(userFix, FIX_FRESH_MS)]);

  // The place you tapped or searched for.
  useEffect(() => {
    const L = leafletRef.current;
    const m = mapRef.current;
    if (!mapReady || !L || !m || selection?.kind !== "pin") return;
    const pin = L.marker([selection.place.lat, selection.place.lon], {
      icon: L.divIcon({ className: "map-pin", html: '<svg viewBox="0 0 30 38" width="30" height="38" aria-hidden="true"><path d="M15 1.5C7.5 1.5 1.5 7.4 1.5 14.8 1.5 24.3 15 36.5 15 36.5s13.5-12.2 13.5-21.7C28.5 7.4 22.5 1.5 15 1.5Z"/><circle cx="15" cy="14.8" r="4.8"/></svg>', iconSize: [30, 38], iconAnchor: [15, 37] }),
      zIndexOffset: 1600,
      interactive: false,
    }).addTo(m);
    return () => { pin.remove(); };
  }, [mapReady, selection]);

  // The stop whose times you look at: named, in the middle of the map, which goes back afterwards.
  const stopGroup = selection?.kind === "stop" ? selection.group : null;
  const stopRoute = selection?.kind === "stop" ? selection.route : undefined;
  const cameFrom = useRef<{ center: import("leaflet").LatLng; zoom: number; docked: boolean; follow: boolean } | null>(null);
  useEffect(() => {
    const L = leafletRef.current, m = mapRef.current;
    if (!mapReady || !L || !m || !pack || !stopGroup) return;
    const at = middleOf(stopGroup, pack);
    const color = onMap(stopRoute ? resolveRouteColor(stopRoute) : PICKED);
    const dot = pickedDot.current = L.circleMarker(at, { radius: 7, weight: 4, color, fillColor: paper(), fillOpacity: 1, interactive: false })
      .bindTooltip(escapeHtml(stopGroup.name), { direction: "top", permanent: true, className: "place-label", opacity: 1, offset: [0, -10] })
      .addTo(m);
    return () => { dot.remove(); pickedDot.current = null; };
  }, [mapReady, pack, stopGroup, stopRoute, theme]);
  useEffect(() => {
    const m = mapRef.current;
    if (!mapReady || !m || !pack) return;
    if (stopGroup) {
      cameFrom.current ??= { center: m.getCenter(), zoom: m.getZoom(), docked: !!way.current?.docked, follow };
      setFollow(false);
      // Once the panel is as tall as this page needs.
      const id = setTimeout(() => lookAt(middleOf(stopGroup, pack), 16), 60);
      return () => clearTimeout(id);
    }
    const was = cameFrom.current;
    cameFrom.current = null;
    if (!was || directionsOpen || selectionRef.current?.kind === "bus") return;
    if (onBoardTripId && was.follow) setFollow(true);
    else if (was.docked && way.current) fitRoute(true);
    else moveMap((map) => glide(map, () => was, was.center, !isReducedMotion()));
  }, [mapReady, pack, stopGroup]);

  // Helper actions
  /** An opened card gets the whole panel, and gives it back when it closes. */
  const raised = useRef(false);
  const makeRoom = useCallback((open: boolean) => {
    const d = detentRef.current;
    if (open) {
      basemapRef.current?.hush(true); // names go before the panel does
      raised.current = d !== "full";
      if (d !== "full") setDetent("open");
      return;
    }
    if (raised.current && d !== "folded") setDetent("half");
    raised.current = false;
  }, []);
  const openCard = (open: boolean) => { if (open !== planOpen) { setPlanOpen(open); makeRoom(open); } };
  const toggleLayer = (k: LayerKey) => setLayers((prev) => ({ ...prev, [k]: !prev[k] }));

  const recenterOnUser = async () => {
    try {
      const fix = userFix ?? (await locate());
      setUserFix(fix);
      lookAt([fix.latitude, fix.longitude], 15);
    } catch {
      lookAt(ATHLONE, 13);
    }
  };

  const myLocationPlace = (): Place =>
    userFix
      ? { id: "gps:me", name: "My location", subtitle: "Phone GPS", kind: "gps", lat: userFix.latitude, lon: userFix.longitude }
      : { id: "poi:athlone-station", name: "Athlone Station", subtitle: "Default start", kind: "station", lat: ATHLONE[0], lon: ATHLONE[1], stationCode: "ATLNE" };

  const startDirectionsTo = (place: Place) => {
    setToPlace(place);
    setFromPlace((prev) => prev ?? myLocationPlace());
    setDirectionsOpen(true);
    setOnBoardTripId(null);
    setSelection(null);
    setSheetMinimized(false);
  };

  const startDirectionsFrom = (place: Place) => {
    setFromPlace(place);
    setDirectionsOpen(true);
    setOnBoardTripId(null);
    setSelection(null);
    setSheetMinimized(false);
  };

  const handlePickSearchPlace = (place: Place) => {
    setSearchOpen(false);
    setSearchText("");
    if (searchTarget === "from") {
      setFromPlace(place);
      setDirectionsOpen(true);
    } else if (searchTarget === "to") {
      setToPlace(place);
      setFromPlace((prev) => prev ?? myLocationPlace());
      setDirectionsOpen(true);
    } else if (searchTarget === "onboard-dest") {
      setOnBoardDest(place);
    } else {
      lookAt([place.lat, place.lon], 15);
      setSelection({ kind: "pin", place });
      setSheetMinimized(false);
    }
  };

  const boardTrip = (tripId: string) => {
    setOnBoardTripId(tripId);
    setOnBoardDest(toPlace);
    setAlertStopSeq(null);
    setSelection(null);
    setDetectOpen(false);
    setDirectionsOpen(false);
    setSheetMinimized(false);
    setFollow(true);
  };
  const boardBus = (bus: LiveBusOnMap) => boardTrip(bus.tripId);
  const endRide = () => {
    setOnBoardTripId(null);
    setAlertStopSeq(null);
  };

  // Opened from the map while riding or planning, they come before the ride or the plan.
  const layersOpen = selection?.kind === "layers" || selection?.kind === "routes" || selection?.kind === "stop";
  // #075: back closes the innermost open layer (only while the map tab is shown).
  useBackLayer(active && searchOpen, () => { setSearchOpen(false); setSearchText(""); });
  useBackLayer(active && detectOpen, () => setDetectOpen(false));
  useBackLayer(active && selection !== null && (!onBoardTripId || layersOpen), () => setSelection(selection?.kind === "stop" && selection.listed ? { kind: "routes" } : selection?.kind === "routes" ? { kind: "layers" } : null));
  useBackLayer(active && directionsOpen && !onBoardTripId, () => { setDirectionsOpen(false); setToPlace(null); setJourneys([]); });
  useBackLayer(active && !!onBoardTripId && !sheetMinimized, () => setSheetMinimized(true));

  // A bus that drops out of the next update stays in its panel, which then says so.
  const lastBus = useRef<LiveBusOnMap | null>(null);
  const busNow = selection?.kind === "bus" ? radar?.buses.find((b) => b.tripId === selection.tripId) ?? null : null;
  if (busNow) lastBus.current = busNow;
  const selectedBus = busNow ?? (selection?.kind === "bus" && lastBus.current?.tripId === selection.tripId ? lastBus.current : null);
  // Each page of the panel starts at its top.
  const page = selection?.kind === "stop" ? `stop ${selection.group.key}` : selection?.kind ?? "";
  useLayoutEffect(() => { if (page && sheetEl.current) sheetEl.current.scrollTop = 0; }, [page]);
  // A bus you tap is shown with its next stop; one off its road, with the road it should be on.
  const strayedTo = selectedBus && !onBoardTripId ? strayed(selectedBus) : null;
  const busNext = selectedBus && !onBoardTripId && !strayedTo ? nextOf(selectedBus) : null;
  const offNext = selectedBus && isOff(selectedBus) ? nextOf(selectedBus) : null;
  const busFit = useRef<string | null>(null);
  useEffect(() => {
    const L = leafletRef.current;
    if (!selectedBus) { busFit.current = null; return; }
    const to = strayedTo ?? (busNext ? [busNext.lat, busNext.lon] as [number, number] : null);
    if (!L || !to || busFit.current === selectedBus.tripId) return;
    busFit.current = selectedBus.tripId;
    const at: [number, number] = [selectedBus.lat, selectedBus.lon];
    const { tl, br } = busRoom(covered(), at, strayedTo ? null : busNext), bounds = L.latLngBounds([at, to]);
    undock();
    moveMap((m) => {
      const view = fitView(m, bounds, { paddingTopLeft: tl, paddingBottomRight: br, maxZoom: 15 });
      glide(m, () => view, bounds.getCenter(), !isReducedMotion());
    });
  }, [selectedBus, strayedTo, busNext, covered, moveMap]);
  const selectedTrain = selection?.kind === "train" ? radar?.trains.find((t) => t.code === selection.code) ?? null : null;
  const selectedTraffic = selection?.kind === "traffic" ? radar?.traffic.find((z) => z.id === selection.id) ?? null : null;
  const activeTrafficZones = useMemo(() => (radar?.traffic ?? []).filter((z) => z.severity !== "clear"), [radar]);

  // Nearby stops for a dropped pin / selected place.
  const nearbyPinStops = useMemo(() => {
    if (selection?.kind !== "pin" || !pack) return [];
    const groups = groupStops(pack);
    return groups
      .map((g) => {
        const s = pack.stops[g.stops[0]];
        return { key: g.key, name: g.name, distM: Math.round(haversineM(selection.place.lat, selection.place.lon, s[2], s[3])) };
      })
      .filter((x) => x.distM <= 600)
      .sort((a, b) => a.distM - b.distM)
      .slice(0, 4);
  }, [selection, pack]);

  if (directionsOpen) fromPlan.current = true;
  return (
    <section className={`map-screen ${detent}${room < QUICK_ROOM ? " no-quick" : ""}${room < TOOLS_ROOM ? " no-tools" : ""}`} aria-label="Map and routes home">
      <h1 className="sr-only">Map</h1>
      <div ref={mapEl} className="full-map" />

      {/* Top floating search, directions bar & layer toggles */}
      <div className="map-top" ref={topEl}>
        {!directionsOpen ? (
          <div className={`map-search-bar${fromPlan.current ? " from-plan" : ""}`}>
            <button
              className="map-search-trigger"
              onClick={() => { setSearchTarget("browse"); setSearchOpen(true); }}
              aria-label="Search stops, stations and places"
            >
              <Icon name="search" size={20} />
              <span>{selection?.kind === "pin" && selection.place.kind !== "pin" ? selection.place.name : "Where to?"}</span>
            </button>
            <button
              className="map-dir-btn"
              onClick={() => {
                setFromPlace((p) => p ?? myLocationPlace());
                setDirectionsOpen(true);
                setOnBoardTripId(null);
                setSheetMinimized(false);
              }}
              aria-label="Plan directions"
              title="Directions"
            >
              <Icon name="navigate" size={20} />
            </button>
          </div>
        ) : (
          <div className="map-directions-box">
            <div className="dir-inputs">
              <button className="dir-field" onClick={() => { setSearchTarget("from"); setSearchOpen(true); }}>
                <span className="dir-dot from" />
                <span>{fromPlace?.name ?? "Choose start"}</span>
              </button>
              <button className="dir-field" onClick={() => { setSearchTarget("to"); setSearchOpen(true); }}>
                <span className="dir-dot to" />
                <span>{toPlace?.name ?? "Choose destination"}</span>
              </button>
            </div>
            <div className="dir-side">
              <button
                className="icon-button"
                aria-label="Close directions"
                onClick={() => { setDirectionsOpen(false); setToPlace(null); setJourneys([]); }}
              >
                <Icon name="close" size={20} />
              </button>
              <button
                className="icon-button round"
                aria-label="Swap start and destination"
                onClick={() => { setDirTurns(dirTurns + 1); setFromPlace(toPlace); setToPlace(fromPlace); }}
              >
                <span className="swap-rotor" style={{ transform: `rotate(${dirTurns * 180}deg)` }}><Icon name="swap" size={22} /></span>
              </button>
            </div>
          </div>
        )}
        {homeMode && (
          <div className="map-quick" aria-label="Shortcuts">
            <button
              type="button"
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                setDetectFrom({
                  "--from-x": `${Math.round(r.left + r.width / 2 - 12)}px`,
                  "--from-y": `${Math.round(window.innerHeight - r.top - r.height / 2 - 12)}px`,
                } as CSSProperties);
                setDetectOpen(true);
              }}
            >
              <Icon name="bus" size={18} />I’m on a bus
            </button>
            {quickDestinations.map((sp) => (
              <button
                key={sp.id}
                type="button"
                onClick={() => {
                  logQaEvent("destination", "quick_tap", { slot: sp.slot, label: sp.label });
                  startDirectionsTo(sp.place);
                }}
              >
                <Icon name={placeIcon(sp.slot)} size={18} />{sp.label}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Full-screen Search Overlay */}
      {createPortal(
        <Leave open={active && searchOpen} ms={150}>{active && searchOpen && <div className="map-search-overlay" role="dialog" aria-label="Search places">
          <div className="search-head">
            <button className="icon-button" onClick={() => { setSearchOpen(false); setSearchText(""); }} aria-label="Close search">
              <span className="back-chevron"><Icon name="chevron" size={24} /></span>
            </button>
            <input
              autoFocus
              type="search"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              placeholder={
                searchTarget === "from"
                  ? "Starting from?"
                  : searchTarget === "to" || searchTarget === "onboard-dest"
                    ? "Where to?"
                    : "Stop, station or place"
              }
            />
            {searchText && (
              <button className="icon-button" onClick={(e) => { setSearchText(""); e.currentTarget.parentElement?.querySelector("input")?.focus(); }} aria-label="Clear">
                <Icon name="close" size={18} />
              </button>
            )}
          </div>
          {searchTarget !== "browse" && (
            <button className="search-row gps-row" onClick={() => handlePickSearchPlace(myLocationPlace())}>
              <Icon name="target" size={18} />
              <span>
                <strong>My current location</strong>
                <small>{userFix ? `GPS ±${Math.round(userFix.accuracy)} m` : "Athlone town fallback"}</small>
              </span>
            </button>
          )}
          {searchTarget === "browse" && !searchText.trim() && (
            <button className="search-row gps-row short-only" onClick={() => { setSearchOpen(false); setDetectOpen(true); }}>
              <Icon name="bus" size={18} />
              <span><strong>I’m on a bus</strong></span>
            </button>
          )}
          {!searchText.trim() && quickDestinations.length > 0 && (
            <div className="quick-dests search-saved" aria-label="Saved destinations">
              {quickDestinations.map((sp) => (
                <button
                  key={sp.id}
                  type="button"
                  className="chip accent"
                  onClick={() => {
                    logQaEvent("destination", "search_saved_tap", { slot: sp.slot, label: sp.label });
                    handlePickSearchPlace(sp.place);
                  }}
                >
                  <Icon name={placeIcon(sp.slot)} size={14} />
                  <span>{sp.label}</span>
                </button>
              ))}
            </div>
          )}
          {mergedSearchResults.length > 0 && <Later><ul className="search-list">
            {mergedSearchResults.map((p) => (
              <li key={p.id}>
                <button className="search-row" onClick={() => handlePickSearchPlace(p)}>
                  <Icon name={p.kind === "station" ? "train" : p.kind === "stop" ? "bus" : "pin"} size={18} />
                  <span>
                    <strong>{p.name.replace(/\s*\([^)]*\)$/, "")}</strong>
                    <SearchLine text={p.subtitle} />
                  </span>
                  {userFix && <span className="detect-far">{fmtDist(haversineM(userFix.latitude, userFix.longitude, p.lat, p.lon))}</span>}
                </button>
              </li>
            ))}
          </ul></Later>}
          {onlineResults.length > 0 && <p className="small muted osm-attribution">{OSM_ATTRIBUTION}</p>}
        </div>}</Leave>,
        document.body,
      )}

      {/* "Detect / Pick My Bus" Quick Modal */}
      {createPortal(
        <Leave open={active && detectOpen} ms={150}>{active && detectOpen && <>
        <div className="scrim" aria-hidden="true" onClick={() => setDetectOpen(false)} />
        <div
          className="map-modal-sheet"
          role="dialog"
          aria-modal="true"
          aria-label="Which bus are you on?"
          style={detectFrom}
          onKeyDown={(e) => { if (e.key === "Escape") setDetectOpen(false); }}
        >
          <div className="sheet-head">
            <h3>Which bus are you on?</h3>
            <button autoFocus className="icon-button" onClick={() => setDetectOpen(false)} aria-label="Close">
              <Icon name="close" size={18} />
            </button>
          </div>
          {(radar?.buses.length ?? 0) > 6 && (
            <label className="find">
              <Icon name="search" size={18} />
              <input type="search" value={busQuery} onChange={(e) => setBusQuery(e.target.value)} placeholder="Route number or place" aria-label="Find your bus" />
            </label>
          )}
          <div className="detect-list">
          {detectedBuses.length > 0 && !busQuery.trim() && (
            <div className="detect-group">
              <div className="detect-label">Near you</div>
              {detectedBuses.map((c) => (
                <button key={c.bus.tripId} className="detect-row" onClick={() => boardBus(c.bus)}>
                  <RouteBadge route={c.bus.route} />
                  <span className="detect-info">
                    <strong>{headsignText(c.bus.headsign)}</strong>
                    <small>{whereNow(c.bus)}</small>
                  </span>
                  <Icon name="next" size={16} />
                </button>
              ))}
            </div>
          )}
          <div className="detect-group">
            {(closeBuses?.length !== 0 || nearNone) && <div className="detect-label">{nearNone ? "No bus within 3 km" : closeBuses ? "Within 3 km" : "Running now"}</div>}
            {(closeBuses ?? runningBuses).map((b) => (
              <button key={b.tripId} className="detect-row" onClick={() => boardBus(b)}>
                <RouteBadge route={b.route} className={b.hasGps ? undefined : "est"} />
                <span className="detect-info">
                  <span className="detect-top">
                    <strong>{headsignText(b.headsign)}</strong>
                    {userFix && <span className="detect-far">{fmtDist(haversineM(userFix.latitude, userFix.longitude, b.lat, b.lon))}</span>}
                  </span>
                  <small>{whereNow(b)}</small>
                </span>
                <Icon name="next" size={16} />
              </button>
            ))}
            {closeBuses && closeBuses.length < runningBuses.length && (
              <button className="detect-row further" onClick={() => setAllBuses(true)}>
                <span className="detect-info"><strong>Further away</strong></span>
                <span className="detect-far">{runningBuses.length - closeBuses.length} buses</span>
                <Icon name="chevron" size={16} />
              </button>
            )}
            {(!radar || radar.buses.length === 0) && (
              <p className="muted small">No buses are running right now.</p>
            )}
            {!!radar?.buses.length && runningBuses.length === 0 && busQuery.trim() && (
              <p className="muted small">No bus matches “{busQuery.trim()}”.</p>
            )}
          </div>
          </div>
        </div>
        </>}</Leave>,
        document.body,
      )}

      <div className="map-bottom">
      <div className="map-fabs" ref={fabsEl}>
        <a className="map-credit" href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">© OpenFreeMap, OpenMapTiles, OpenStreetMap</a>
        {locating && (
          <span className="locating-pulse" role="status" aria-live="polite">
            Locating…
          </span>
        )}
        <div className="map-tools">
        {loose && shownLine && !onBoardTripId && (
          <button className="fab fit" onClick={() => { void hapticSelect(); fitRoute(true); }} aria-label="Show the whole route" title="Whole route">
            <Icon name="commute" size={20} />
          </button>
        )}
        {!(loose && shownLine && !onBoardTripId && room < THREE_TOOLS) && <button
          className={`fab${selection?.kind === "layers" ? " active" : ""}`}
          aria-pressed={selection?.kind === "layers"}
          onClick={() => {
            setSelection(selection?.kind === "layers" ? null : { kind: "layers" });
            setSheetMinimized(false);
          }}
          aria-label="Map layers"
          title="Layers"
        >
          <Icon name="layers" size={20} />
        </button>}
        <button className="fab" onClick={recenterOnUser} aria-label="Center on my location" title="My location">
          <Icon name="target" size={20} />
        </button>
        </div>
      </div>

      {/* Bottom Context Sheet */}
      <div className="map-edge" ref={edgeEl}>
      <div className="map-sheet-more" aria-hidden="true" />
      <div ref={sheetEl} className={`map-sheet ${detent}${sheetMinimized ? " min" : ""}${selection?.kind === "layers" ? " from-tools" : ""}`}>
        <button
          className="sheet-handle"
          {...sheetHandle}
          aria-expanded={!sheetMinimized}
          aria-label={sheetMinimized ? "Open panel" : detent === "full" ? "Make the panel smaller" : "Show the whole panel"}
        >
          <span />
        </button>

        {activeRec && (
          <div className="record-bar" role="status">
            <span className="live-dot" />
            <div className="record-meta">
              <strong>Recording {activeRec.route} road</strong>
              <small className="muted">
                {activeRec.points.length} pts · {(activeRec.lengthM / 1000).toFixed(2)} km
                {activeRec.lastAccuracyM != null ? ` · ±${Math.round(activeRec.lastAccuracyM)} m` : ""}
              </small>
            </div>
            <button
              type="button"
              className="chip good"
              onClick={() => {
                const saved = finishTrackRecording();
                if (saved) {
                  logQaEvent("map", "road_track_saved", {
                    route: saved.route,
                    trips: saved.tripsRecorded,
                    pts: saved.pointCount,
                    lenM: saved.lengthM,
                  });
                  setTrackNotice(`Saved ${saved.route} road (${saved.tripsRecorded} trip${saved.tripsRecorded === 1 ? "" : "s"}, ${(saved.lengthM / 1000).toFixed(2)} km)`);
                } else {
                  setTrackNotice("Track too short to save (need at least 200 m and 8 GPS points)");
                }
                setTimeout(() => setTrackNotice(null), 4000);
              }}
            >
              Save road
            </button>
            <button type="button" className="chip" onClick={() => cancelTrackRecording()}>
              Cancel
            </button>
          </div>
        )}
        {trackNotice && (
          <div className="small muted" role="status" style={{ padding: "4px 2px 8px" }}>
            {trackNotice}
          </div>
        )}

        {/* MODE 1: "I AM ON THIS BUS" ACTIVE RIDE CO-PILOT */}
        {onBoardAnalysis && !layersOpen ? (
          <div className="onboard-panel">
            <div className="sheet-head">
              <div className="onboard-title">
                <RouteBadge route={onBoardAnalysis.bus.route} />
                <div>
                  <strong className="sheet-name">To {headsignText(onBoardAnalysis.bus.headsign)}</strong>
                  <div className="ride-facts">
                    <HowLate min={onBoardAnalysis.liveDelayMin} />
                    {!/gps/.test(onBoardAnalysis.trackingSource) && <span>Estimated</span>}
                    {onBoardAnalysis.speedKmh !== null && <span>{Math.round(onBoardAnalysis.speedKmh)} km/h</span>}
                  </div>
                  {rideGpsAgeMin !== null && rideGpsAgeMin >= 2 && (
                    <div className="small muted" role="status">Last GPS {rideGpsAgeMin} min ago</div>
                  )}
                </div>
              </div>
              {!follow && (
                <button className="icon-button recentre" aria-label="Follow the bus" onClick={() => setFollow(true)}>
                  <Icon name="target" size={20} />
                </button>
              )}
              <button className="small-btn" onClick={endRide}>End ride</button>
            </div>
            {!sheetMinimized && (
              <>
                {/* Where you get off once it is known, the next stop until then. */}
                {rideLead && (
                  <div className="best-stop-card" style={{ "--rc": resolveRouteColor(onBoardAnalysis.bus.route) } as CSSProperties}>
                    <div className="best-stop-text">
                      <span>{rideStop ? "Get off at" : rideLead.stop.seq === onBoardAnalysis.bus.stops[0]?.seq ? "Leaves" : "Next stop"}</span>
                      <strong>{rideLead.stop.name}</strong>
                      {rideStop && <span>{[stopCount(rideStop.stopsAway), onBoardDest && rideStop.bestReason].filter(Boolean).join(", ")}</span>}
                    </div>
                    <span className="best-stop-eta">
                      {rideLead.etaMinFromNow > 0 ? <><b>{rideLead.etaMinFromNow}</b> min</> : <b className="now">Now</b>}
                      <span>{clock(rideLead.etaS)}</span>
                    </span>
                    {!rideStop && <StopLinks links={rideLead.links} />}
                    {!rideStop && onBoardAnalysis.bestStop && onBoardAnalysis.bestStop !== rideLead && onBoardAnalysis.bestStop.etaMinFromNow <= 30 && (
                      <p className="best-change">Best place to change: {onBoardAnalysis.bestStop.stop.name}, {clock(onBoardAnalysis.bestStop.etaS)}</p>
                    )}
                    {!rideStop ? (
                      <button className="primary btn" onClick={() => { setSearchTarget("onboard-dest"); setSearchOpen(true); }}>
                        Where are you getting off?
                      </button>
                    ) : alertStopSeq !== rideStop.stop.seq && rideStop.etaMinFromNow > 0 && (
                      <button className="primary btn" onClick={() => setAlertStopSeq(rideStop.stop.seq)}>
                        <Icon name="bell" size={18} />Alert me before my stop
                      </button>
                    )}
                  </div>
                )}

                {rideStop && <div className="onboard-progress">
                  <div className="progress-track"><div style={{ transform: `scaleX(${onBoardAnalysis.progressPct / 100})`, background: resolveRouteColor(onBoardAnalysis.bus.route) }} /></div>
                    <div className="progress-meta">
                      <span>{onBoardAnalysis.upcomingStops[0] && rideLead !== onBoardAnalysis.upcomingStops[0] ? `Next: ${onBoardAnalysis.upcomingStops[0].stop.name}` : ""}</span>
                      <button className="link ride-dest" onClick={() => { setSearchTarget("onboard-dest"); setSearchOpen(true); }}>
                        {onBoardDest ? `To ${onBoardDest.name}` : "Set destination"}
                      </button>
                    </div>
                </div>}

                {/* Alert banner when 1 stop away from user's chosen alight stop */}
                {alertStopInfo && (
                  <div className={`onboard-alert${alertStopInfo.stopsAway === 0 ? " now" : ""}`} role="status">
                    <Icon name="bell" size={16} />
                    <span>
                      {alertStopInfo.stopsAway === 0
                        ? `Get ready, ${alertStopInfo.stop.name} is next`
                        : `You will be alerted before ${alertStopInfo.stop.name}, ${clock(alertStopInfo.etaS)}`}
                    </span>
                    <button className="link" onClick={() => setAlertStopSeq(null)}>Clear</button>
                  </div>
                )}

                {/* #034: the alight stop won't be served */}
                {onBoardAnalysis.skipAdvice && (
                  <p className="route-warning" role="alert">
                    {onBoardAnalysis.skipAdvice}
                  </p>
                )}

                {/* Traffic warning ahead on remaining route */}
                {onBoardAnalysis.trafficAhead.length > 0 && (
                  <p className="route-warning">
                    Traffic ahead: {onBoardAnalysis.trafficAhead[0].name} (+{Math.round(onBoardAnalysis.trafficAhead[0].extraDelayMin)} min)
                  </p>
                )}

                {/* Upcoming stops & live links in between */}
                <ul className="onboard-stops">
                  {onBoardAnalysis.upcomingStops.slice(rideStop ? 0 : 1, 12).map((s) => (
                    <li key={s.stop.seq} className={`onboard-stop${s.isBestStop ? " best" : ""}${s.stop.seq === alertStopSeq ? " alerted" : ""}`}>
                      <div className="os-head">
                        <div>
                          <strong>{s.stop.name}</strong>
                          {(s.walkToDestMin !== undefined || s.skipped) && (
                            <span className="small muted">
                              {[s.walkToDestMin !== undefined && `${s.walkToDestMin} min walk from here`, s.skipped && "Not served"].filter(Boolean).join(", ")}
                            </span>
                          )}
                        </div>
                        <span className="os-time">
                          {clock(s.etaS)}
                          <small>{s.etaMinFromNow <= 0 ? "now" : `${s.etaMinFromNow} min`}</small>
                        </span>
                        <button
                          className="icon-button small-icon"
                          aria-label={`Alert at ${s.stop.name}`}
                          disabled={s.etaMinFromNow <= 0 && s.stop.seq !== alertStopSeq}
                          onClick={() => setAlertStopSeq(s.stop.seq === alertStopSeq ? null : s.stop.seq)}
                        >
                          <Icon name={s.stop.seq === alertStopSeq ? "bell" : "bell-line"} size={18} />
                        </button>
                      </div>
                      <StopLinks links={s.links} />
                    </li>
                  ))}
                </ul>
                {!activeRec && (
                  <button
                    type="button"
                    className="small-btn"
                    onClick={() => {
                      startTrackRecording(onBoardAnalysis.bus.route, onBoardAnalysis.bus.headsign);
                      logQaEvent("map", "road_track_start", { route: onBoardAnalysis.bus.route });
                    }}
                  >
                    Record this road
                  </button>
                )}
              </>
            )}
          </div>
        ) : onBoardTripId && !layersOpen ? (
          <FindingBus key={onBoardTripId} onRetry={() => void refreshRadar()} onCancel={endRide} />
        ) : directionsOpen && fromPlace && toPlace && !layersOpen ? (
          /* MODE 2: MULTI-MODAL DIRECTIONS & TRAVEL FACTORS */
          <div className="directions-panel">
            <div className="factor-row">
            <button className={`when-pill${planWhen.mode === "now" ? "" : " on"}`} aria-expanded={chooser === "when"} onClick={() => choose("when")}>
              {whenText(planWhen, now)}<Icon name="chevron" size={16} />
            </button>
            <button className={`when-pill${factor === "balanced" ? "" : " on"}`} aria-expanded={chooser === "factor"} aria-label={`What matters most: ${FACTORS.find((f) => f.id === factor)?.label}`} onClick={() => choose("factor")}>
              {FACTORS.find((f) => f.id === factor)?.label}<Icon name="chevron" size={16} />
            </button>
            </div>
            <Collapse open={chooser === "factor" && !sheetMinimized}>
              <div className="factor-list" role="radiogroup" aria-label="What matters most">
                {FACTORS.map((f) => (
                  <button key={f.id} role="radio" aria-checked={factor === f.id} onClick={() => { setFactor(f.id); choose("factor"); }}>
                    {f.label}{factor === f.id && <Icon name="check" size={18} />}
                  </button>
                ))}
              </div>
            </Collapse>
            <Collapse open={chooser === "when" && !sheetMinimized}><TimePicker value={planWhen} onChange={setPlanWhen} now={now} /></Collapse>

            {!sheetMinimized && (
              <>
                {weather && weather.rainMm >= 0.3 && (
                  <p className="small muted">Raining now ({weather.rainMm.toFixed(1)} mm/h), so routes with long walks rank lower.</p>
                )}
                {(planning || planned.current !== planEnds) && journeys.length === 0 && (
                  <div className="finding" role="status">
                    <span className="sr-only">Finding buses and trains…</span>
                    {/* As tall as the trips to come, so the panel stays where it is. */}
                    <ul className="route-cards" aria-hidden>{[78, 104, 104].map((h, i) => <li key={i} className="route-card" style={{ height: h }}><i /><i /></li>)}</ul>
                  </div>
                )}
                {!planning && planFailed && journeys.length === 0 && (
                  <p className="route-warning" role="alert">Could not plan this trip<button className="link" onClick={() => setPlanTry((n) => n + 1)}>Try again</button></p>
                )}
                {!planning && !planFailed && planned.current === planEnds && journeys.length === 0 && (
                  <p className="muted small">No buses or trains found between these places {planWhen.mode === "now" ? "right now" : "then"}. Try a stop nearby.</p>
                )}
                <ul className="route-cards">
                  {journeys.map((j, i) => (
                    <Fragment key={j.id}>
                    {j.departS >= 86_400 && !(journeys[i - 1]?.departS >= 86_400) && <li className="cards-day">Tomorrow</li>}
                    <PlanCard j={j} now={now} day={planDay} picked={selectedJourney?.id === j.id} open={planOpen}
                      onPick={() => { setSelectedJourneyId(j.id); openCard(false); }}
                      onToggle={() => openCard(!planOpen)}
                      // Off-radar trips are fetched by id (#065).
                      onRide={boardTrip} />
                    </Fragment>
                  ))}
                </ul>
              </>
            )}
          </div>
        ) : selection?.kind === "layers" ? (
          /* MAP LAYERS: every map setting in one place */
          <div className="inspector-panel">
            <div className="sheet-head">
              <div>
                <h3>Show on the map</h3>
                {zoom < 12.5 && !onBoardTripId && <p className="small muted">Zoom in to see town routes and other buses</p>}
              </div>
              <button className="icon-button" onClick={() => setSelection(null)} aria-label="Close">
                <Icon name="close" size={20} />
              </button>
            </div>
            {!sheetMinimized && (
              <>
                <div className="layer-list">
                  {LAYERS.map((l) => (
                    <label key={l.key} className="layer-row">
                      <span>{l.label}</span>
                      <input type="checkbox" role="switch" className="switch" checked={layers[l.key]} onChange={() => toggleLayer(l.key)} />
                    </label>
                  ))}
                  <button className="layer-row" onClick={() => setSelection({ kind: "routes" })}>
                    <span>Stops on A1 and A2</span>
                    <Icon name="next" size={18} />
                  </button>
                </div>
                <MapLegend />
                {radar && <p className="small muted">{radarSummary(radar)}.{activeTrafficZones.length > 0 ? ` Slow traffic in ${activeTrafficZones.length} place${activeTrafficZones.length === 1 ? "" : "s"}.` : ""}</p>}
              </>
            )}
          </div>
        ) : selectedBus ? (
          /* MODE 3A: SELECTED BUS INSPECTOR */
          <div className="inspector-panel">
            <div className="sheet-head">
              <div className="onboard-title">
                <RouteBadge route={selectedBus.route} />
                <div>
                  <strong className="sheet-name">To {headsignText(selectedBus.headsign)}</strong>
                  <div className="ride-facts">{selectedBus.operator}</div>
                </div>
              </div>
              <button className="icon-button" onClick={() => setSelection(null)} aria-label="Close">
                <Icon name="close" size={18} />
              </button>
            </div>
            {!sheetMinimized && !busNow && (
              <p className="bus-facts"><span className="live-dot none" /><strong>No longer on the map</strong><small>It may have finished its trip, or its live data stopped.</small></p>
            )}
            {!sheetMinimized && busNow && (
              <>
                <p className="bus-facts">
                  <span className={`live-dot${/off the usual/i.test(selectedBus.statusText) ? " off" : selectedBus.hasGps ? "" : " none"}`} />
                  <strong>{whereNow(selectedBus)}</strong>
                  {!isOff(selectedBus) && !selectedBus.canceled && <HowLate min={selectedBus.estimate.delayS / 60} about={!selectedBus.hasGps} />}
                  <small>{busMore(selectedBus, offNext && `next stop ${offNext.name}, ${clock(offNext.etaS)}`)}</small>
                </p>
                <div className="inspector-actions">
                  <button className="primary" onClick={() => boardBus(selectedBus)}>
                    I’m on this bus
                  </button>
                  <button onClick={() => {
                    const last = selectedBus.stops[selectedBus.stops.length - 1];
                    if (last) startDirectionsTo({ id: `stop:${last.stopId}`, name: last.name, subtitle: selectedBus.route, kind: "stop", lat: last.lat, lon: last.lon });
                  }}>
                    {headsignText(selectedBus.headsign).length <= 13 ? `Plan to ${headsignText(selectedBus.headsign)}` : "Plan a trip there"}
                  </button>
                </div>
              </>
            )}
          </div>
        ) : selectedTrain ? (
          /* MODE 3B: SELECTED LIVE TRAIN INSPECTOR */
          <div className="inspector-panel">
            <div className="sheet-head">
              <div className="onboard-title">
                <span className="route r-train"><Icon name="rail-front" size={14} /> {selectedTrain.code}</span>
                <div>
                  <strong className="sheet-name">{selectedTrain.route || selectedTrain.direction}</strong>
                  <div className="small muted">{selectedTrain.serviceType} · {selectedTrain.status === "R" ? "Running live" : selectedTrain.status === "N" ? "At origin" : "Terminated"}</div>
                </div>
              </div>
              <button className="icon-button" onClick={() => setSelection(null)} aria-label="Close">
                <Icon name="close" size={18} />
              </button>
            </div>
            {!sheetMinimized && (
              <>
                {selectedTrain.lastLocation && <p className="small">{selectedTrain.lastLocation}</p>}
                <div className="chips">
                  <span className="chip accent">Position zone: {fmtRadius(selectedTrain.uncertaintyRadiusM)}</span>
                  {selectedTrain.lateMin !== null && (
                    <span className={`chip ${trainLateChip(selectedTrain.lateMin).tone}`}>
                      {trainLateChip(selectedTrain.lateMin).text}
                    </span>
                  )}
                  {selectedTrain.speedKmh != null && selectedTrain.speedKmh > 0 && (
                    <span className="chip">{Math.round(selectedTrain.speedKmh)} km/h</span>
                  )}
                  {selectedTrain.unchangedForS !== undefined && selectedTrain.unchangedForS >= 120 && (
                    <span className="chip ok">Position unchanged {Math.round(selectedTrain.unchangedForS / 60)} min</span>
                  )}
                </div>
              </>
            )}
          </div>
        ) : selectedTraffic ? (
          /* MODE 3C: SELECTED TRAFFIC ZONE INSPECTOR */
          <div className="inspector-panel">
            <div className="sheet-head">
              <div>
                <span className={`chip ${selectedTraffic.severity === "severe" || selectedTraffic.severity === "heavy" ? "bad" : "ok"}`}>
                  {selectedTraffic.severity[0].toUpperCase() + selectedTraffic.severity.slice(1)} traffic, +{Math.round(selectedTraffic.extraDelayMin)} min
                </span>
                <h3>{selectedTraffic.name}</h3>
                <div className="small muted">{selectedTraffic.corridor}</div>
              </div>
              <button className="icon-button" onClick={() => setSelection(null)} aria-label="Close">
                <Icon name="close" size={18} />
              </button>
            </div>
            {!sheetMinimized && (
              <>
                <p className="small">{selectedTraffic.summary}</p>
                <div className="chips">
                  <span className="small muted">Routes: {selectedTraffic.affectedRoutes.join(", ")}</span>
                  <span className="small muted">Radius: {fmtRadius(selectedTraffic.radiusM)}</span>
                </div>
              </>
            )}
          </div>
        ) : selection?.kind === "stop" && pack ? (
          /* MODE 3E: STOP ARRIVAL BOARD (#122) */
          <div className="inspector-panel">
            <div className="sheet-head">
              {selection.listed ? <button className="icon-button sheet-back" onClick={() => setSelection({ kind: "routes" })} aria-label="Back to the stops"><span className="back-chevron"><Icon name="chevron" size={24} /></span></button> : null}
              <h3 className="stop-name">{selection.group.name}</h3>
              <button className="icon-button" onClick={() => setSelection(null)} aria-label="Close">
                <Icon name="close" size={18} />
              </button>
            </div>
            {!sheetMinimized && (
              <StopBoard
                pack={pack}
                group={selection.group}
                named
                onBus={(d) => setSelection({ kind: "bus", tripId: d.tripId })}
                onMap={(d) => !!radar?.buses.some((b) => b.tripId === d.tripId)}
                onPlanFrom={(g) => {
                  const st = pack.stops[g.stops[0]];
                  startDirectionsFrom({ id: `stop:${st[0]}`, name: g.name, subtitle: "Bus stop", kind: "stop", lat: st[2], lon: st[3] });
                }}
              />
            )}
          </div>
        ) : selection?.kind === "routes" && pack ? (
          /* MODE 3F: A1/A2 ROUTE EXPLORER (#132) */
          <div className="inspector-panel">
            <div className="sheet-head">
              <button className="icon-button sheet-back" onClick={() => setSelection({ kind: "layers" })} aria-label="Back to the map settings"><span className="back-chevron"><Icon name="chevron" size={24} /></span></button>
              <h3 className="stop-name">Stops on A1 and A2</h3>
              <button className="icon-button" onClick={() => setSelection(null)} aria-label="Close">
                <Icon name="close" size={18} />
              </button>
            </div>
            {!sheetMinimized && (
              <>
                <RouteExplorer
                  pack={pack}
                  buses={radar?.buses ?? []}
                  onStop={(group, route) => setSelection({ kind: "stop", group, route, listed: true })}
                />
                <div className="quick-dest-save">
                  {(["A1", "A2"] as const).map((r) => (
                    <button
                      key={r}
                      type="button"
                      className={`chip ${activeRec?.route === r ? "good" : "accent"}`}
                      disabled={Boolean(activeRec)}
                      onClick={() => {
                        startTrackRecording(r, "Loop");
                        logQaEvent("map", "road_track_start", { route: r });
                      }}
                    >
                      <Icon name="target" size={13} />
                      <span>Record {r} road trip</span>
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        ) : selection?.kind === "pin" ? (
          /* MODE 3D: DROPPED PIN / SEARCHED PLACE INSPECTOR */
          <div className="inspector-panel">
            <div className="sheet-head">
              <div>
                <h3>{selection.place.name}</h3>
                <div className="small muted">{selection.place.subtitle}</div>
              </div>
              <button className="icon-button" onClick={() => setSelection(null)} aria-label="Close">
                <Icon name="close" size={18} />
              </button>
            </div>
            {!sheetMinimized && (
              <>
                {selection.place.stationCode && (
                  /* #123: Irish Rail board + model on-time chance per train */
                  <StationBoard code={selection.place.stationCode} name={selection.place.name} />
                )}
                {nearbyPinStops.length > 0 && (
                  <div className="small muted">
                    {nearbyPinStops.length > 1 ? "Nearest stops" : "Nearest stop"}: {nearbyPinStops.map((s) => `${s.name} (${fmtDist(s.distM)})`).join(" · ")}
                  </div>
                )}
                <div className="inspector-actions">
                  <button
                    className="primary"
                    onClick={() => {
                      logQaEvent("destination", "directions_here", { kind: selection.place.kind });
                      startDirectionsTo(selection.place);
                    }}
                  >
                    Directions here
                  </button>
                  <button onClick={() => startDirectionsFrom(selection.place)}>
                    Start from here
                  </button>
                </div>
                <div className="quick-dest-save" aria-label="Save as important destination">
                  {(["home", "work", "custom"] as SavedSlot[]).map((slot) => (
                    <button
                      key={slot}
                      type="button"
                      className="chip"
                      onClick={() => {
                        const saved = savePlace(selection.place, slot, {
                          label: slot === "custom" ? selection.place.name.slice(0, 22) : undefined,
                          icon: slot === "home" ? "home" : slot === "work" ? "work" : "star",
                        });
                        logQaEvent("destination", "save_place", { slot, label: saved.label });
                        setSavedNotice(`Saved as ${saved.label}`);
                        setTimeout(() => setSavedNotice(null), 2500);
                      }}
                    >
                      <Icon name={placeIcon(slot)} size={13} />
                      <span>{slot === "home" ? "Set Home" : slot === "work" ? "Set Work" : "Save place"}</span>
                    </button>
                  ))}
                </div>
                {savedNotice && <div className="small muted" role="status">{savedNotice}</div>}
              </>
            )}
          </div>
        ) : null}
        {/* The way home stays loaded behind everything else, so it is there at once on the way back. */}
        <HomeRoutes
          shuttles={props.shuttles}
          active={active}
          shown={homeMode}
          folded={detent === "folded"}
          onOpenSettings={props.onOpenSettings ?? (() => undefined)}
          onOpenMap={launch}
          onRoute={setHomeLine}
          onOpen={makeRoom}
          onPicked={() => requestAnimationFrame(() => { if (way.current && !way.current.docked) fitRoute(true); })}
          onMore={detent === "full" ? undefined : () => setDetent("full")}
          actionAt={actionAt}
          roads={shapesVersion}
        />
      </div>
      </div>
      <div className={`map-action${homeMode && detent !== "folded" ? "" : directionsOpen ? " away now" : " away"}`} ref={setActionAt} />
      </div>
    </section>
  );
}
