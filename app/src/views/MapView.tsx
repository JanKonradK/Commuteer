// Full-screen interactive transit map for Athlone & the Midlands:
// - Live buses (A1, A2, 466, 70, 65, 72, 73, 763, Local Link...) + live Irish Rail trains
// - Position uncertainty radii ("more or less where they could be") + along-route zones
// - High-traffic & congestion corridors inferred from live bus probes + weather + peak patterns
// - Google-Maps-style place/stop/address search, tap-to-pin, and multi-modal A -> B directions
// - "I am on this bus" active ride co-pilot with live best stops & onward links in between

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../icons";
import { ageText } from "../LiveBus";
import { useBackLayer } from "../lib/backStack";
import { type BusPack, groupStops, loadPack, routeColor, type StopGroup } from "../lib/buses";
import type { BusBands } from "../lib/busOdds";
import { loadBands, loadShapes, subscribeDataBundle } from "../lib/dataBundle";
import { getFlag } from "../lib/flags";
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
import { createOnlineSearch, fetchWalkRoute, OSM_ATTRIBUTION, type Place, searchPlacesLocal } from "../lib/places";
import { type PlannedJourney, planMultiModalJourney, type TravelFactor } from "../lib/planner";
import { clock } from "../lib/predict";
import { haversineM } from "../lib/realWorld";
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
import { MapLegend, MapLegendButton } from "../map/MapLegend";
import { RouteExplorer } from "../map/RouteExplorer";
import { StationBoard } from "../map/StationBoard";
import { StopBoard } from "../map/StopBoard";
import { StopsLayer } from "../map/stopsLayer";
import { createBaseLayer } from "../map/tiles";
import { busToVehicleItem, VehicleLayer } from "../map/vehicleLayer";
import { useReducedMotion } from "../motion/useReducedMotion";
import { liveData, useLiveFeed } from "../state/liveData";
import { useNow } from "../ui";

const ATHLONE: [number, number] = [53.4239, -7.9407];
const RADAR_REFRESH_MS = 20_000;
/** Planned journeys are re-timed (never re-ordered) this often (#067). */
const RETIME_MS = 60_000;
/** Station boards polled for train links while riding (#063). */
const MAX_RAIL_BOARDS = 4;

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

type Selection =
  | { kind: "bus"; tripId: string }
  | { kind: "train"; code: string }
  | { kind: "traffic"; id: string }
  | { kind: "pin"; place: Place }
  | { kind: "stop"; group: StopGroup }
  | { kind: "routes" };

function delayColor(delayMin: number, isTown?: string): string {
  if (delayMin >= 6) return "#ff5a48";
  if (delayMin >= 2.5) return "#f0a83c";
  if (isTown === "A1") return "#38bdf8";
  if (isTown === "A2") return "#34d399";
  return "#46c795";
}

function trafficColor(sev: TrafficZone["severity"]): string {
  if (sev === "severe") return "#ff3b30";
  if (sev === "heavy") return "#ff6b35";
  if (sev === "moderate") return "#f0a83c";
  return "#46c795";
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] ?? c));
}

function fmtRadius(m: number): string {
  return m >= 1000 ? `±${(m / 1000).toFixed(1)} km` : `±${Math.round(m / 10) * 10} m`;
}

/** #117: "±350 m · GPS 40 s old · 18 km/h", or "±1.1 km · no GPS" for estimates. */
export function honestRadiusLine(b: Pick<LiveBusOnMap, "hasGps" | "gpsAgeS" | "estimate">): string {
  const r = fmtRadius(b.estimate.uncertaintyRadiusM);
  if (!b.hasGps || b.gpsAgeS === null) return `${r} · no GPS`;
  const age = b.gpsAgeS < 60 ? `${Math.round(b.gpsAgeS)} s` : `${Math.round(b.gpsAgeS / 60)} min`;
  const speed = b.estimate.speedKmh !== null ? ` · ${Math.round(b.estimate.speedKmh)} km/h` : "";
  return `${r} · GPS ${age} old${speed}`;
}

function fmtDist(m: number): string {
  return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`;
}

export function MapView(props: {
  shuttles: Shuttle[];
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
  const [loadingRadar, setLoadingRadar] = useState(false);
  const [userFix, setUserFix] = useState<LocationFix | null>(null);
  const [prevFix, setPrevFix] = useState<LocationFix | null>(null);
  const [locating, setLocating] = useState(false);
  const [railBoards, setRailBoards] = useState<Record<string, BoardTrain[]>>({});
  const [railMovements, setRailMovements] = useState<Map<string, Movements | null>>(new Map());
  const [railModel, setRailModel] = useState<DelayModel | null>(null);

  // Map UI & layer toggles
  const [layers, setLayers] = useState<Record<LayerKey, boolean>>({
    a1: true,
    a2: true,
    buses: true,
    trains: true,
    traffic: true,
    radius: true,
  });
  const [dayTiles, setDayTiles] = useState(false);

  // Search & Directions state
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchTarget, setSearchTarget] = useState<"browse" | "from" | "to" | "onboard-dest">("browse");
  const [searchText, setSearchText] = useState("");
  const [onlineResults, setOnlineResults] = useState<Place[]>([]);
  const [directionsOpen, setDirectionsOpen] = useState(false);
  const [fromPlace, setFromPlace] = useState<Place | null>(null);
  const [toPlace, setToPlace] = useState<Place | null>(null);
  const [factor, setFactor] = useState<TravelFactor>("balanced");
  const [journeys, setJourneys] = useState<PlannedJourney[]>([]);
  const [selectedJourneyId, setSelectedJourneyId] = useState<string | null>(null);
  const [planning, setPlanning] = useState(false);
  const [walkPolylines, setWalkPolylines] = useState<Record<string, [number, number][]>>({});

  // Inspector & "I am on this bus" Co-Pilot state
  const [selection, setSelection] = useState<Selection | null>(null);
  const selectionRef = useRef<Selection | null>(null);
  selectionRef.current = selection;
  const [legendOpen, setLegendOpen] = useState(false);
  const reducedMotion = useReducedMotion();
  const [onBoardTripId, setOnBoardTripId] = useState<string | null>(null);
  /** Auto-pan follows the ridden bus until the user drags or zooms (#069). */
  const [follow, setFollow] = useState(true);
  /** Set around our own setView/panTo/fitBounds so they don't switch follow mode off. */
  const programmaticMove = useRef(false);
  const [onBoardDest, setOnBoardDest] = useState<Place | null>(null);
  const [alertStopSeq, setAlertStopSeq] = useState<number | null>(null);
  const [detectOpen, setDetectOpen] = useState(false);
  const [sheetMinimized, setSheetMinimized] = useState(false);

  // Leaflet refs
  const mapEl = useRef<HTMLDivElement>(null);
  const leafletRef = useRef<typeof import("leaflet") | null>(null);
  const mapRef = useRef<import("leaflet").Map | null>(null);
  const layerRefs = useRef<{
    traffic?: import("leaflet").LayerGroup;
    townRoutes?: import("leaflet").LayerGroup;
    radius?: import("leaflet").LayerGroup;
    vehicles?: import("leaflet").LayerGroup;
    route?: import("leaflet").LayerGroup;
    user?: import("leaflet").LayerGroup;
  }>({});
  const vehicleLayerRef = useRef<VehicleLayer | null>(null);
  const stopsLayerRef = useRef<StopsLayer | null>(null);
  const [mapReady, setMapReady] = useState(false);
  const [zoom, setZoom] = useState(13);
  /** Move the map without turning follow mode off (#069). */
  const moveMap = useCallback((fn: (m: import("leaflet").Map) => void) => {
    const m = mapRef.current;
    if (!m) return;
    programmaticMove.current = true;
    fn(m);
  }, []);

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
    setLoadingRadar(true);
    try {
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
    } finally {
      setLoadingRadar(false);
    }
  }, [pack, bands, weather]);

  // #147: one poller (20 s, backoff on errors, paused while hidden); #064: none while another tab is shown.
  useLiveFeed("radar", refreshRadar, RADAR_REFRESH_MS, !!pack && active);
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

  // Handle launch intents from CommuteView / BusView (e.g. "I'm on this bus" or "Show on map").
  useEffect(() => {
    const intent = props.launchIntent;
    if (!intent) return;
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
    props.onConsumeIntent?.();
  }, [props.launchIntent, props.onConsumeIntent]);

  // Compute A1 & A2 route geometry overlays once pack loads.
  const a1Overlay = useMemo(() => (pack ? routeOverlay(pack, "A1", "#38D6F5") : null), [pack, shapesVersion]);
  const a2Overlay = useMemo(() => (pack ? routeOverlay(pack, "A2", "#8FA2FF") : null), [pack, shapesVersion]);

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

  // Auto-detect likely buses near phone GPS (direction-checked across two fixes, #061).
  const detectedBuses = useMemo<DetectedBusCandidate[]>(() => {
    if (!userFix || !radar) return [];
    return detectLikelyBuses(userFix, radar.buses, 600, { prevFix, now: new Date(now) });
  }, [userFix, prevFix, radar, now]);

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

  // The rail model loads lazily (#042), only once directions are in use.
  useEffect(() => {
    if (!directionsOpen || railModel) return;
    void loadModel().then(setRailModel).catch(() => undefined);
  }, [directionsOpen, railModel]);

  // Plan on input change only (#067): a radar refresh doesn't re-plan, re-order or re-zoom.
  const radarRef = useRef(radar);
  radarRef.current = radar;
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
    });
  }, [pack, fromPlace, toPlace, factor, bands, weather, props.shuttles, stations, railModel]);

  useEffect(() => {
    const plan = runPlan();
    if (!plan) {
      setJourneys([]);
      setSelectedJourneyId(null);
      return;
    }
    let cancelled = false;
    setPlanning(true);
    void plan.then((list) => {
      if (cancelled) return;
      setJourneys(list);
      setSelectedJourneyId((prev) => (prev && list.some((j) => j.id === prev) ? prev : (list[0]?.id ?? null)));
      setPlanning(false);
    }).catch(() => {
      if (!cancelled) setPlanning(false);
    });
    return () => { cancelled = true; };
  }, [runPlan]);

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

  const selectedJourney = useMemo(
    () => journeys.find((j) => j.id === selectedJourneyId) ?? journeys[0] ?? null,
    [journeys, selectedJourneyId],
  );

  // Upgrade walking legs of the selected journey with real street-following OSRM paths!
  useEffect(() => {
    if (!selectedJourney) return;
    let cancelled = false;
    const walkLegs = selectedJourney.legs.filter((l) => l.kind === "walk");
    walkLegs.forEach((leg, idx) => {
      const k = `${selectedJourney.id}:${idx}`;
      if (walkPolylines[k]) return;
      void fetchWalkRoute({ lat: leg.fromLat, lon: leg.fromLon }, { lat: leg.toLat, lon: leg.toLon }).then((r) => {
        if (!cancelled && r.roadRouted) {
          setWalkPolylines((prev) => ({ ...prev, [k]: r.polyline }));
        }
      });
    });
    return () => { cancelled = true; };
  }, [selectedJourney, walkPolylines]);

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
    const out = [...localResults];
    for (const r of onlineResults) {
      if (!out.some((x) => haversineM(x.lat, x.lon, r.lat, r.lon) < 80 && x.name.toLowerCase() === r.name.toLowerCase())) {
        out.push(r);
      }
    }
    return out.slice(0, 12);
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
        attributionControl: true,
        fadeAnimation: true,
      });
      m.attributionControl.setPrefix(false);
      // #118/#119: CARTO dark behind flag `cartoTiles`, else (or after 5 tile errors) OSM + invert.
      createBaseLayer(L, m, { carto: getFlag("cartoTiles") });

      layerRefs.current = {
        traffic: L.layerGroup().addTo(m),
        townRoutes: L.layerGroup().addTo(m),
        radius: L.layerGroup().addTo(m),
        route: L.layerGroup().addTo(m),
        vehicles: L.layerGroup().addTo(m),
        user: L.layerGroup().addTo(m),
      };
      // #110/#113: keyed vehicle layer (canvas vectors, SVG halo pane); #121 stop dots.
      vehicleLayerRef.current = new VehicleLayer(L, m, {
        onSelect: (tripId) => {
          if (tripId === onBoardTripRef.current) return;
          setSelection({ kind: "bus", tripId });
          setSheetMinimized(false);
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
        setSelection({
          kind: "pin",
          place: {
            id: `pin:${lat},${lon}`,
            name: "Dropped pin",
            subtitle: `${lat.toFixed(4)}, ${lon.toFixed(4)}`,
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
        if (!programmaticMove.current) setFollow(false);
        startMove();
      };
      m.on("movestart", startMove);
      m.on("dragstart", userMoved);
      m.on("zoomstart", userMoved);
      m.on("moveend", endMove);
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
      mapRef.current?.remove();
      mapRef.current = null;
      setMapReady(false);
    };
  }, []);

  // Draw A1 & A2 route overlays.
  useEffect(() => {
    const L = leafletRef.current;
    const group = layerRefs.current.townRoutes;
    if (!mapReady || !L || !group) return;
    group.clearLayers();

    const drawOverlay = (ov: ReturnType<typeof routeOverlay>, enabled: boolean) => {
      if (!ov || !enabled) return;
      const m = mapRef.current;
      // Every direction (#068); real road-following polyline (user GPS track -> GTFS shape -> stops).
      ov.directions.forEach((dir, dirIdx) => {
      const raw = dir.line.length >= 2 ? dir.line : dir.stops.map((s) => [s.lat, s.lon] as [number, number]);
      const pts = dirIdx > 0 && m ? offsetLatLngs(m, L, raw, 3) : raw;
      // Dark obsidian road casing underneath for crisp contrast on CARTO dark tiles.
      L.polyline(pts, {
        color: "#0B0B10",
        weight: dirIdx > 0 ? 6 : 7,
        opacity: dirIdx > 0 ? 0.55 : 0.82,
        lineCap: "round",
        lineJoin: "round",
        interactive: false,
      }).addTo(group);
      L.polyline(pts, {
        color: ov.color,
        weight: dirIdx > 0 ? 3.5 : 4.5,
        opacity: dirIdx > 0 ? 0.65 : 0.92,
        lineCap: "round",
        lineJoin: "round",
        interactive: false,
      }).addTo(group);

      dir.stops.forEach((s, idx) => {
        const major = idx === 0 || idx === dir.stops.length - 1 || /athlone stn|golden island|tus east|primary care|bellanamullia|northgate/i.test(s.name);
        if (!major) return;
        L.circleMarker([s.lat, s.lon], {
          radius: 4.5,
          weight: 2,
          color: ov.color,
          fillColor: "#0c0d0f",
          fillOpacity: 1,
        })
          .bindTooltip(`${ov.route} · ${s.name}`, { direction: "top", offset: [0, -6] })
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

    drawOverlay(a1Overlay, layers.a1);
    drawOverlay(a2Overlay, layers.a2);

    // Live GPS road-track recording breadcrumb trail (orchid dashed).
    if (activeRec && activeRec.points.length >= 2) {
      L.polyline(
        activeRec.points.map((p) => [p.lat, p.lon] as [number, number]),
        {
          color: "#C77DFF",
          weight: 5,
          opacity: 0.95,
          dashArray: "8 6",
          lineCap: "round",
          interactive: false,
        },
      ).addTo(group);
    }
  }, [mapReady, a1Overlay, a2Overlay, layers.a1, layers.a2, zoom, activeRec]);

  // Draw live traffic & high-congestion zones.
  useEffect(() => {
    const L = leafletRef.current;
    const group = layerRefs.current.traffic;
    if (!mapReady || !L || !group) return;
    group.clearLayers();
    if (!layers.traffic || !radar) return;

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
          .bindTooltip(st.tooltip, { direction: "top" })
          .on("click", select(z.id))
          .addTo(group);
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
        .bindTooltip(st.tooltip, { direction: "top" })
        .on("click", select(z.id))
        .addTo(group);
      if (st.badge) {
        L.marker(z.center, {
          icon: L.divIcon({ className: "map-vehicle-wrap", html: `<div class="map-vehicle-pill" style="--vc:${st.color}"><span>${escapeHtml(st.badge)}</span></div>`, iconSize: [58, 24], iconAnchor: [29, 12] }),
          keyboard: true,
          zIndexOffset: 500,
        })
          .on("click", select(z.id))
          .addTo(group);
      }
    }
  }, [mapReady, radar, layers.traffic]);

  // Draw live buses, live trains, Irish Rail stations, and uncertainty radii ("where they could be").
  useEffect(() => {
    const L = leafletRef.current;
    const vGroup = layerRefs.current.vehicles;
    const rGroup = layerRefs.current.radius;
    if (!mapReady || !L || !vGroup || !rGroup) return;
    vGroup.clearLayers();
    rGroup.clearLayers();

    // Rail stations when Trains layer is enabled.
    if (layers.trains) {
      for (const st of stations) {
        L.circleMarker([st.lat, st.lon], {
          radius: st.code === "ATLNE" ? 6 : 4,
          weight: 2,
          color: "#B8C4D6",
          fillColor: "#0B0B10",
          fillOpacity: 1,
        })
          // #126: permanent small labels from z12; hover-only below.
          .bindTooltip(st.name, {
            direction: zoom >= 12 ? "right" : "top",
            offset: zoom >= 12 ? [6, 0] : [0, -6],
            permanent: zoom >= 12,
            className: zoom >= 12 ? "station-label" : undefined,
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

    // Live buses (the ridden bus even when the snapshot lost it, #066) go through the keyed
    // vehicle layer (#110): markers persist across polls and glide between fixes (#111).
    const drawn =
      activeOnBoardBus && !radar.buses.some((b) => b.tripId === activeOnBoardBus.tripId)
        ? [...radar.buses, activeOnBoardBus]
        : radar.buses;
    const shown = drawn.filter(
      (b) =>
        (b.route === "A1" && layers.a1) ||
        (b.route === "A2" && layers.a2) ||
        (b.route !== "A1" && b.route !== "A2" && layers.buses) ||
        b.tripId === onBoardTripId,
    );
    const selectedTripId = selection?.kind === "bus" ? selection.tripId : null;
    vehicleLayerRef.current?.update(
      shown.map((b) => {
        const isRiding = b.tripId === onBoardTripId;
        const item = busToVehicleItem(b, delayColor(b.estimate.delayS / 60, b.route));
        return isRiding && onBoardAnalysis ? { ...item, lat: onBoardAnalysis.currentLat, lon: onBoardAnalysis.currentLon } : item;
      }),
      { zoom, riderTripId: onBoardTripId, selectedTripId, showRadius: layers.radius, reducedMotion },
    );

    // If riding a bus, highlight its route and best stops.
    const riding = onBoardTripId ? shown.find((b) => b.tripId === onBoardTripId) : undefined;
    if (riding && onBoardAnalysis) {
      const b = riding;
      const pts = b.shape?.shape.line ?? b.stops.map((s) => [s.lat, s.lon] as [number, number]);
      L.polyline(pts, { color: routeColor(pack, b.route), weight: 5, opacity: 0.85, interactive: false }).addTo(rGroup);
      for (const s of onBoardAnalysis.upcomingStops) {
        if (!s.isBestStop && s.stop.seq !== alertStopSeq && !s.links.length) continue;
        const stopColor = s.stop.seq === alertStopSeq ? "#ff5a48" : s.isBestStop ? "#46c795" : "#e08cff";
        L.circleMarker([s.stop.lat, s.stop.lon], {
          radius: s.isBestStop || s.stop.seq === alertStopSeq ? 7 : 4.5,
          weight: 2.5,
          color: stopColor,
          fillColor: "#0c0d0f",
          fillOpacity: 1,
        })
          .bindTooltip(
            `${s.isBestStop ? "★ " : ""}${s.stop.name} · ${clock(s.etaS)}${s.links.length ? ` (${s.links.length} links)` : ""}`,
            { direction: "top", permanent: s.isBestStop || s.stop.seq === alertStopSeq },
          )
          .addTo(vGroup);
      }
    }

    // Live Irish Rail trains + uncertainty radii!
    if (layers.trains) {
      for (const tr of radar.trains) {
        const isSelected = selection?.kind === "train" && selection.code === tr.code;
        const color = tr.lateMin !== null && tr.lateMin >= 6 ? "#ff5a48" : tr.lateMin !== null && tr.lateMin >= 2 ? "#f0a83c" : "#f59e0b";

        if (layers.radius || isSelected) {
          L.circle([tr.lat, tr.lon], {
            radius: tr.uncertaintyRadiusM,
            color,
            weight: isSelected ? 2 : 1.2,
            opacity: 0.55,
            dashArray: "4 4",
            fillColor: color,
            fillOpacity: 0.1,
            interactive: false,
          }).addTo(rGroup);
        }

        const html = `<div class="map-vehicle-pill train${isSelected ? " selected" : ""}" style="--vc:${color}"><span>🚆 ${escapeHtml(tr.code)}</span></div>`;
        L.marker([tr.lat, tr.lon], {
          icon: L.divIcon({ className: "map-vehicle-wrap", html, iconSize: [58, 24], iconAnchor: [29, 12] }),
          zIndexOffset: isSelected ? 1250 : 850,
        })
          .on("click", (ev: import("leaflet").LeafletMouseEvent) => {
            L.DomEvent.stopPropagation(ev);
            setSelection({ kind: "train", code: tr.code });
            setSheetMinimized(false);
          })
          .addTo(vGroup);
      }
    }
  }, [mapReady, radar, layers, stations, onBoardTripId, onBoardAnalysis, alertStopSeq, selection, activeOnBoardBus, zoom, reducedMotion, pack]);

  // #121: stop dots (all groups at z >= 15, hubs below), only when the zoom band changes.
  useEffect(() => {
    if (!mapReady) return;
    stopsLayerRef.current?.update(pack, zoom, layers.buses || layers.a1 || layers.a2);
  }, [mapReady, pack, zoom, layers.buses, layers.a1, layers.a2]);

  // Draw selected multi-modal planned journey (OSRM walking + colored transit legs).
  const lastFitJourneyId = useRef<string | null>(null);
  useEffect(() => {
    const L = leafletRef.current;
    const group = layerRefs.current.route;
    if (!mapReady || !L || !group) return;
    group.clearLayers();
    if (!selectedJourney || onBoardTripId) return;

    const allPts: [number, number][] = [];
    let walkIdx = 0;
    for (const leg of selectedJourney.legs) {
      const pts =
        leg.kind === "walk"
          ? (walkPolylines[`${selectedJourney.id}:${walkIdx++}`] ?? leg.polyline)
          : leg.polyline;
      allPts.push(...pts);

      if (leg.kind === "walk") {
        L.polyline(pts, {
          color: "#dcdce2",
          weight: 4,
          opacity: 0.85,
          dashArray: "2 8",
          lineCap: "round",
        }).addTo(group);
      } else {
        const color =
          leg.kind === "train"
            ? "#f59e0b"
            : leg.label === "A1"
              ? "#38bdf8"
              : leg.label === "A2"
                ? "#34d399"
                : "#e08cff";
        L.polyline(pts, { color, weight: 5.5, opacity: 0.92 }).addTo(group);
        L.circleMarker([leg.fromLat, leg.fromLon], {
          radius: 6,
          weight: 2.5,
          color,
          fillColor: "#0c0d0f",
          fillOpacity: 1,
        })
          .bindTooltip(`${leg.label} · ${leg.fromName}`, { direction: "top" })
          .addTo(group);
        L.circleMarker([leg.toLat, leg.toLon], {
          radius: 6,
          weight: 2.5,
          color,
          fillColor: "#0c0d0f",
          fillOpacity: 1,
        })
          .bindTooltip(`Alight · ${leg.toName}`, { direction: "top" })
          .addTo(group);
      }
    }

    if (fromPlace) {
      L.circleMarker([fromPlace.lat, fromPlace.lon], {
        radius: 7,
        weight: 3,
        color: "#46c795",
        fillColor: "#0c0d0f",
        fillOpacity: 1,
      }).bindTooltip(`From: ${fromPlace.name}`, { direction: "top" }).addTo(group);
    }
    if (toPlace) {
      L.circleMarker([toPlace.lat, toPlace.lon], {
        radius: 7,
        weight: 3,
        color: "#ff5a48",
        fillColor: "#0c0d0f",
        fillOpacity: 1,
      }).bindTooltip(`To: ${toPlace.name}`, { direction: "top" }).addTo(group);
    }

    // Zoom to a journey only when the selection changes (#067), not on every re-time.
    if (allPts.length >= 2 && mapRef.current && lastFitJourneyId.current !== selectedJourney.id) {
      lastFitJourneyId.current = selectedJourney.id;
      moveMap((m) => m.fitBounds(L.latLngBounds(allPts), { paddingTopLeft: [28, 120], paddingBottomRight: [28, 250], maxZoom: 15 }));
    }
  }, [mapReady, selectedJourney, walkPolylines, fromPlace, toPlace, onBoardTripId, moveMap]);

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
      color: "#60a5fa",
      weight: 1,
      fillColor: "#60a5fa",
      fillOpacity: 0.14,
      interactive: false,
    }).addTo(group);
    L.marker([userFix.latitude, userFix.longitude], {
      icon: L.divIcon({ className: "user-gps-marker", html: "<span></span>", iconSize: [16, 16], iconAnchor: [8, 8] }),
      zIndexOffset: 1500,
      interactive: false,
    }).addTo(group);
  }, [mapReady, userFix]);

  // Auto-follow bus when in On-Board mode, until the user takes over (#069).
  useEffect(() => {
    if (!onBoardAnalysis || !follow || !active) return;
    moveMap((m) => m.panTo([onBoardAnalysis.currentLat, onBoardAnalysis.currentLon], { animate: true }));
  }, [onBoardAnalysis?.currentLat, onBoardAnalysis?.currentLon, follow, active, moveMap]);

  // Helper actions
  const toggleLayer = (k: LayerKey) => setLayers((prev) => ({ ...prev, [k]: !prev[k] }));

  const recenterOnUser = async () => {
    try {
      const fix = userFix ?? (await locate());
      setUserFix(fix);
      moveMap((m) => m.setView([fix.latitude, fix.longitude], 15));
    } catch {
      moveMap((m) => m.setView(ATHLONE, 13));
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
      moveMap((m) => m.setView([place.lat, place.lon], 15));
      setSelection({ kind: "pin", place });
      setSheetMinimized(false);
    }
  };

  const boardTrip = (tripId: string, at?: { lat: number; lon: number }) => {
    setOnBoardTripId(tripId);
    setOnBoardDest(toPlace);
    setAlertStopSeq(null);
    setSelection(null);
    setDetectOpen(false);
    setDirectionsOpen(false);
    setSheetMinimized(false);
    setFollow(true);
    if (at) moveMap((m) => m.setView([at.lat, at.lon], 15));
  };
  const boardBus = (bus: LiveBusOnMap) => boardTrip(bus.tripId, bus);
  const endRide = () => {
    setOnBoardTripId(null);
    setAlertStopSeq(null);
  };

  // #075: back closes the innermost open layer (only while the map tab is shown).
  useBackLayer(active && searchOpen, () => { setSearchOpen(false); setSearchText(""); });
  useBackLayer(active && detectOpen, () => setDetectOpen(false));
  useBackLayer(active && selection !== null && !onBoardTripId, () => setSelection(null));
  useBackLayer(active && directionsOpen && !onBoardTripId, () => { setDirectionsOpen(false); setToPlace(null); setJourneys([]); });
  useBackLayer(active && !!onBoardTripId && !sheetMinimized, () => setSheetMinimized(true));

  const selectedBus = selection?.kind === "bus" ? radar?.buses.find((b) => b.tripId === selection.tripId) ?? null : null;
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

  return (
    <section className={`map-screen${dayTiles ? " day-map" : ""}`} aria-label="Interactive transit map">
      <h1 className="sr-only">Live Transit Map</h1>
      <div ref={mapEl} className="full-map" />

      {/* Top floating search, directions bar & layer toggles */}
      <div className="map-top">
        {!directionsOpen ? (
          <div className="map-search-bar">
            <button
              className="map-search-trigger"
              onClick={() => { setSearchTarget("browse"); setSearchOpen(true); }}
              aria-label="Search stops, places, A1 or A2"
            >
              <Icon name="search" size={18} />
              <span>{selection?.kind === "pin" ? selection.place.name : "Search Athlone stops, A1/A2, trains, places…"}</span>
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
              <Icon name="navigate" size={18} />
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
                <span>{toPlace?.name ?? "Choose destination (e.g. TUS, Dublin, Center Parcs)"}</span>
              </button>
            </div>
            <div className="dir-side">
              <button
                className="icon-button"
                aria-label="Swap start and destination"
                onClick={() => { const tmp = fromPlace; setFromPlace(toPlace); setToPlace(tmp); }}
              >
                <Icon name="swap" size={18} />
              </button>
              <button
                className="icon-button"
                aria-label="Close directions"
                onClick={() => { setDirectionsOpen(false); setToPlace(null); setJourneys([]); }}
              >
                <Icon name="close" size={18} />
              </button>
            </div>
          </div>
        )}

        {/* Quick layer & route toggles */}
        <div className="map-pills" role="toolbar" aria-label="Map layers">
          <button className={`pill a1${layers.a1 ? " on" : ""}`} onClick={() => toggleLayer("a1")}>A1</button>
          <button className={`pill a2${layers.a2 ? " on" : ""}`} onClick={() => toggleLayer("a2")}>A2</button>
          <button className={`pill${layers.buses ? " on" : ""}`} onClick={() => toggleLayer("buses")}>
            <Icon name="bus" size={14} /> Buses
          </button>
          <button className={`pill train${layers.trains ? " on" : ""}`} onClick={() => toggleLayer("trains")}>
            <Icon name="train" size={14} /> Trains
          </button>
          <button className={`pill traffic${layers.traffic ? " on" : ""}`} onClick={() => toggleLayer("traffic")}>
            <Icon name="alert" size={14} /> Traffic {activeTrafficZones.length > 0 ? `(${activeTrafficZones.length})` : ""}
          </button>
          <button className={`pill${layers.radius ? " on" : ""}`} onClick={() => toggleLayer("radius")}>
            <Icon name="radar" size={14} /> Radius
          </button>
          <button
            className={`pill${selection?.kind === "routes" ? " on" : ""}`}
            aria-pressed={selection?.kind === "routes"}
            onClick={() => {
              setSelection(selection?.kind === "routes" ? null : { kind: "routes" });
              setSheetMinimized(false);
            }}
          >
            A1/A2 routes
          </button>
          <MapLegendButton open={legendOpen} onToggle={() => setLegendOpen((o) => !o)} />
        </div>
        <MapLegend open={legendOpen} onClose={() => setLegendOpen(false)} />
      </div>

      {/* Floating right controls: GPS, "I'm on a bus", map theme, refresh */}
      <div className="map-fabs">
        <button className="fab" onClick={recenterOnUser} aria-label="Center on my location" title="My location">
          <Icon name="target" size={19} />
        </button>
        <button
          className={`fab${onBoardTripId ? " active" : ""}`}
          onClick={() => setDetectOpen((v) => !v)}
          aria-label="I am on a bus"
          title="I am on a bus"
        >
          <Icon name="bus" size={19} />
        </button>
        <button className="fab" onClick={() => setDayTiles((v) => !v)} aria-label="Toggle light or dark map" title="Map theme">
          <Icon name={dayTiles ? "moon" : "sun"} size={18} />
        </button>
        {locating && (
          <span className="locating-pulse" role="status" aria-live="polite">
            Locating…
          </span>
        )}
        <button
          className={`fab${loadingRadar ? " spin" : ""}`}
          onClick={() => void refreshRadar()}
          aria-label="Refresh live radar"
          title="Refresh live data"
        >
          <Icon name="refresh" size={18} />
        </button>
      </div>

      {/* Full-screen Search Overlay */}
      {searchOpen && (
        <div className="map-search-overlay" role="dialog" aria-label="Search places">
          <div className="search-head">
            <Icon name="search" size={18} />
            <input
              autoFocus
              type="search"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              placeholder={
                searchTarget === "from"
                  ? "Search starting stop or address…"
                  : searchTarget === "to" || searchTarget === "onboard-dest"
                    ? "Where are you going? (TUS, Station, Dublin…)"
                    : "Search Athlone stops, A1/A2, stations, places…"
              }
            />
            <button className="icon-button" onClick={() => { setSearchOpen(false); setSearchText(""); }} aria-label="Close search">
              <Icon name="close" size={18} />
            </button>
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
                  <Icon name={sp.slot === "home" ? "home" : sp.slot === "work" ? "work" : sp.slot === "station" ? "train" : "star"} size={14} />
                  <span>{sp.label}</span>
                </button>
              ))}
            </div>
          )}
          <ul className="search-list">
            {mergedSearchResults.map((p) => (
              <li key={p.id}>
                <button className="search-row" onClick={() => handlePickSearchPlace(p)}>
                  <Icon name={p.kind === "station" ? "train" : p.kind === "stop" ? "bus" : "pin"} size={18} />
                  <span>
                    <strong>{p.name}</strong>
                    <small>{p.subtitle}</small>
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {onlineResults.length > 0 && <p className="small muted osm-attribution">{OSM_ATTRIBUTION}</p>}
        </div>
      )}

      {/* "Detect / Pick My Bus" Quick Modal */}
      {detectOpen && (
        <div className="map-modal-sheet" role="dialog" aria-label="Select the bus you are on">
          <div className="sheet-head">
            <strong>I am on a bus</strong>
            <button className="icon-button" onClick={() => setDetectOpen(false)} aria-label="Close">
              <Icon name="close" size={18} />
            </button>
          </div>
          {detectedBuses.length > 0 && (
            <div className="detect-group">
              <div className="detect-label">Detected near your phone GPS</div>
              {detectedBuses.map((c) => (
                <button key={c.bus.tripId} className="detect-row" onClick={() => boardBus(c.bus)}>
                  <span className="route">{c.bus.route}</span>
                  <span className="detect-info">
                    <strong>{c.bus.headsign}</strong>
                    <small>{c.reason} · {c.bus.statusText}</small>
                  </span>
                  <span className="chip good">Board</span>
                </button>
              ))}
            </div>
          )}
          <div className="detect-group">
            <div className="detect-label">Active buses now (A1, A2 & Midlands)</div>
            {(radar?.buses ?? []).slice(0, 8).map((b) => (
              <button key={b.tripId} className="detect-row" onClick={() => boardBus(b)}>
                <span className="route">{b.route}</span>
                <span className="detect-info">
                  <strong>{b.headsign}</strong>
                  <small>{b.hasGps ? "Live GPS · " : ""}{b.statusText}</small>
                </span>
                <span className="chip accent">On this</span>
              </button>
            ))}
            {(!radar || radar.buses.length === 0) && (
              <p className="muted small">No active buses right now — tap refresh to check again.</p>
            )}
          </div>
        </div>
      )}

      {/* Bottom Context Sheet */}
      <div className={`map-sheet glass${sheetMinimized ? " min" : ""}`}>
        <button className="sheet-handle" onClick={() => setSheetMinimized((v) => !v)} aria-label="Toggle map drawer">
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
        {onBoardAnalysis ? (
          <div className="onboard-panel">
            <div className="sheet-head">
              <div className="onboard-title">
                <span className="route">{onBoardAnalysis.bus.route}</span>
                <div>
                  <strong>On {onBoardAnalysis.bus.route} → {onBoardAnalysis.bus.headsign}</strong>
                  <div className="small muted">
                    {onBoardAnalysis.trackingSource === "phone+bus-gps"
                      ? "Live Phone + Bus GPS"
                      : onBoardAnalysis.trackingSource === "phone-gps"
                        ? "Tracked by your phone GPS"
                        : onBoardAnalysis.trackingSource === "bus-gps"
                          ? "Live Bus GPS"
                          : "Estimated progress"}
                    {onBoardAnalysis.speedKmh !== null ? ` · ${Math.round(onBoardAnalysis.speedKmh)} km/h` : ""}
                    {onBoardAnalysis.liveDelayMin !== 0
                      ? ` · ${onBoardAnalysis.liveDelayMin > 0 ? `+${onBoardAnalysis.liveDelayMin}m late` : `${Math.abs(onBoardAnalysis.liveDelayMin)}m early`}`
                      : " · On schedule"}
                  </div>
                  {rideGpsAgeMin !== null && rideGpsAgeMin >= 2 && (
                    <div className="small muted" role="status">Last GPS {rideGpsAgeMin} min ago</div>
                  )}
                </div>
              </div>
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                {!activeRec && (
                  <button
                    type="button"
                    className="chip accent"
                    onClick={() => {
                      startTrackRecording(onBoardAnalysis.bus.route, onBoardAnalysis.bus.headsign);
                      logQaEvent("map", "road_track_start", { route: onBoardAnalysis.bus.route });
                    }}
                  >
                    Record road
                  </button>
                )}
                <button className="chip bad" onClick={endRide}>
                  Exit
                </button>
              </div>
            </div>

            {!follow && (
              <button className="chip accent" onClick={() => {
                setFollow(true);
                moveMap((m) => m.panTo([onBoardAnalysis.currentLat, onBoardAnalysis.currentLon], { animate: true }));
              }}>
                Re-centre
              </button>
            )}
            {!sheetMinimized && (
              <>
                {/* Progress bar + destination picker for smart "get off early" advice */}
                <div className="onboard-progress">
                  <div className="progress-track"><div style={{ width: `${onBoardAnalysis.progressPct}%` }} /></div>
                  <div className="progress-meta">
                    <span>Near {onBoardAnalysis.currentStopName}</span>
                    <button
                      className="link"
                      onClick={() => { setSearchTarget("onboard-dest"); setSearchOpen(true); }}
                    >
                      {onBoardDest ? `To: ${onBoardDest.name}` : "+ Set destination for best stop"}
                    </button>
                  </div>
                </div>

                {/* Alert banner when 1 stop away from user's chosen alight stop */}
                {alertStopInfo && (
                  <div className={`onboard-alert${alertStopInfo.stopsAway === 0 ? " now" : ""}`} role="status">
                    <Icon name="bell" size={16} />
                    <span>
                      {alertStopInfo.stopsAway === 0
                        ? `Get ready — ${alertStopInfo.stop.name} is your next stop!`
                        : `Alert set for ${alertStopInfo.stop.name} (${alertStopInfo.stopsAway + 1} stops · ${clock(alertStopInfo.etaS)})`}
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

                {/* Best stop recommendation card */}
                {onBoardAnalysis.bestStop && (
                  <div className="best-stop-card">
                    <div>
                      <span className="chip good">★ Best stop</span>
                      <strong> {onBoardAnalysis.bestStop.stop.name}</strong>
                      <div className="small muted">
                        {clock(onBoardAnalysis.bestStop.etaS)} ({onBoardAnalysis.bestStop.etaMinFromNow} min) · {onBoardAnalysis.bestStop.bestReason}
                      </div>
                    </div>
                    <button
                      className="primary small-btn"
                      onClick={() => setAlertStopSeq(onBoardAnalysis.bestStop!.stop.seq)}
                    >
                      Alert
                    </button>
                  </div>
                )}

                {/* Upcoming stops & live links in between */}
                <ul className="onboard-stops">
                  {onBoardAnalysis.upcomingStops.slice(0, 12).map((s) => (
                    <li key={s.stop.seq} className={`onboard-stop${s.isBestStop ? " best" : ""}${s.stop.seq === alertStopSeq ? " alerted" : ""}`}>
                      <div className="os-head">
                        <div>
                          <strong>{s.stop.name}</strong>
                          <span className="small muted">
                            {" "}· {clock(s.etaS)} ({s.etaMinFromNow <= 0 ? "now" : `${s.etaMinFromNow} min`})
                            {s.walkToDestMin !== undefined ? ` · ${s.walkToDestMin}m walk` : ""}
                            {s.skipped ? " · not served" : ""}
                          </span>
                        </div>
                        <button
                          className="icon-button small-icon"
                          aria-label={`Alert at ${s.stop.name}`}
                          onClick={() => setAlertStopSeq(s.stop.seq === alertStopSeq ? null : s.stop.seq)}
                        >
                          <Icon name="bell" size={15} />
                        </button>
                      </div>
                      {s.links.length > 0 && (
                        <div className="os-links">
                          {s.links.map((lk) => (
                            <span
                              key={lk.id}
                              className={`link-pill${lk.reachesDestination ? " dest" : ""}${lk.kind === "train" ? " train" : ""}`}
                              title={`${lk.boardStopName} (${lk.walkMin}m walk) · ${Math.round(lk.catchChance * 100)}% catch chance`}
                            >
                              <Icon name={lk.kind === "train" ? "rail-front" : "bus"} size={13} /> <strong>{lk.label}</strong> → {lk.headsign} · {clock(lk.departS)} ({Math.round(lk.catchChance * 100)}%)
                            </span>
                          ))}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        ) : directionsOpen && fromPlace && toPlace ? (
          /* MODE 2: MULTI-MODAL DIRECTIONS & TRAVEL FACTORS */
          <div className="directions-panel">
            <div className="factor-pills" role="radiogroup" aria-label="Travel factor priority">
              {FACTORS.map((f) => (
                <button
                  key={f.id}
                  role="radio"
                  aria-checked={factor === f.id}
                  className={factor === f.id ? "on" : ""}
                  onClick={() => setFactor(f.id)}
                >
                  {f.label}
                </button>
              ))}
            </div>

            {!sheetMinimized && (
              <>
                {weather && weather.rainMm >= 0.3 && (
                  <p className="small muted">Rain detected ({weather.rainMm.toFixed(1)} mm/h) — penalizing exposed walks & slow road corridors.</p>
                )}
                {planning && journeys.length === 0 && <p className="muted small">Finding live A1/A2, regional bus & rail connections…</p>}
                {!planning && journeys.length === 0 && (
                  <p className="muted small">No transit connections found right now between these places. Try nearby Athlone stops or check timetables.</p>
                )}
                <ul className="journey-list">
                  {journeys.map((j) => {
                    const isSelected = selectedJourney?.id === j.id;
                    const firstBusLeg = j.legs.find((l) => l.kind === "bus" && l.tripId);
                    return (
                      <li key={j.id} className={`j-card${isSelected ? " active" : ""}`}>
                        <button className="j-card-btn" onClick={() => setSelectedJourneyId(j.id)}>
                          <div className="j-row-top">
                            <strong>{clock(j.departS)} → {clock(j.arriveS)}</strong>
                            <span className="j-dur">{j.durationMin} min</span>
                          </div>
                          <div className="j-chain">
                            {j.legs.map((l, idx) => (
                              <span key={idx} className="j-leg-chip">
                                {idx > 0 && <span className="muted">› </span>}
                                {l.kind === "walk" ? (
                                  <><Icon name="walk" size={13} /> {Math.max(1, Math.round((l.arriveS - l.departS) / 60))}m</>
                                ) : (
                                  <span className={`route ${l.label === "A1" ? "r-a1" : l.label === "A2" ? "r-a2" : l.kind === "train" ? "r-train" : ""}`}>
                                    {l.kind === "train" && <Icon name="rail-front" size={12} />} {l.label}
                                  </span>
                                )}
                              </span>
                            ))}
                          </div>
                          <div className="j-meta">
                            <span className={`chip ${j.dataBadge === "Live GPS" ? "good" : j.dataBadge === "Live feed" ? "accent" : j.dataBadge === "Walk" ? "" : "ok"}`}>
                              {j.dataBadge}
                            </span>
                            {j.highlights.map((h) => <span key={h} className="chip good">{h}</span>)}
                            {j.warnings.map((w) => <span key={w} className="chip bad">{w}</span>)}
                          </div>
                        </button>
                        {isSelected && firstBusLeg?.tripId && (
                          <button
                            className="primary small-btn j-board-btn"
                            onClick={() => {
                              // Off-radar trips are fetched by id (#065).
                              const found = radar?.buses.find((b) => b.tripId === firstBusLeg.tripId);
                              if (found) boardBus(found);
                              else boardTrip(firstBusLeg.tripId!);
                            }}
                          >
                            I’m on bus {firstBusLeg.label}
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </div>
        ) : selectedBus ? (
          /* MODE 3A: SELECTED BUS INSPECTOR */
          <div className="inspector-panel">
            <div className="sheet-head">
              <div className="onboard-title">
                <span className="route">{selectedBus.route}</span>
                <div>
                  <strong>{selectedBus.headsign}</strong>
                  <div className="small muted">
                    {selectedBus.operator} · {selectedBus.estimate.reason}
                  </div>
                </div>
              </div>
              <button className="icon-button" onClick={() => setSelection(null)} aria-label="Close">
                <Icon name="close" size={18} />
              </button>
            </div>
            {!sheetMinimized && (
              <>
                <p className="live-line">
                  <span className="live-dot" />
                  <span>{selectedBus.statusText}</span>
                  {selectedBus.gpsAgeS !== null && <span className="live-age">{ageText(selectedBus.gpsAgeS)}</span>}
                </p>
                <div className="chips">
                  <span className="chip accent">{honestRadiusLine(selectedBus)}</span>
                  <span className={`chip ${selectedBus.estimate.delayS > 180 ? "bad" : selectedBus.estimate.delayS > 60 ? "ok" : "good"}`}>
                    {Math.round(selectedBus.estimate.delayS / 60) > 0
                      ? `+${Math.round(selectedBus.estimate.delayS / 60)} min late`
                      : Math.round(selectedBus.estimate.delayS / 60) < 0
                        ? `${Math.abs(Math.round(selectedBus.estimate.delayS / 60))} min early`
                        : "On time"}
                  </span>
                </div>
                <div className="inspector-actions">
                  <button className="primary" onClick={() => boardBus(selectedBus)}>
                    I’m on this bus
                  </button>
                  <button onClick={() => {
                    const last = selectedBus.stops[selectedBus.stops.length - 1];
                    if (last) startDirectionsTo({ id: `stop:${last.stopId}`, name: last.name, subtitle: selectedBus.route, kind: "stop", lat: last.lat, lon: last.lon });
                  }}>
                    Plan to terminus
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
                  <strong>{selectedTrain.route || selectedTrain.direction}</strong>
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
                  {selectedTraffic.severity.toUpperCase()} TRAFFIC · +{Math.round(selectedTraffic.extraDelayMin)} min
                </span>
                <div><strong>{selectedTraffic.name}</strong></div>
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
              <div />
              <button className="icon-button" onClick={() => setSelection(null)} aria-label="Close">
                <Icon name="close" size={18} />
              </button>
            </div>
            {!sheetMinimized && (
              <StopBoard
                pack={pack}
                group={selection.group}
                onRide={(d) => {
                  const bus = radar?.buses.find((b) => b.tripId === d.tripId);
                  boardTrip(d.tripId, bus);
                }}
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
              <div />
              <button className="icon-button" onClick={() => setSelection(null)} aria-label="Close">
                <Icon name="close" size={18} />
              </button>
            </div>
            {!sheetMinimized && (
              <>
                <div className="quick-dest-save" style={{ marginBottom: 8 }}>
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
                <RouteExplorer
                  pack={pack}
                  buses={radar?.buses ?? []}
                  onStop={(group) => setSelection({ kind: "stop", group })}
                />
              </>
            )}
          </div>
        ) : selection?.kind === "pin" ? (
          /* MODE 3D: DROPPED PIN / SEARCHED PLACE INSPECTOR */
          <div className="inspector-panel">
            <div className="sheet-head">
              <div>
                <strong>{selection.place.name}</strong>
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
                    Nearest stops: {nearbyPinStops.map((s) => `${s.name} (${fmtDist(s.distM)})`).join(" · ")}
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
                      <Icon name={slot === "home" ? "home" : slot === "work" ? "work" : "star"} size={13} />
                      <span>{slot === "home" ? "Set Home" : slot === "work" ? "Set Work" : "Save place"}</span>
                    </button>
                  ))}
                </div>
                {savedNotice && <div className="small muted" role="status">{savedNotice}</div>}
              </>
            )}
          </div>
        ) : (
          /* MODE 4: QUIET LIVE RADAR SUMMARY BAR */
          <div className="radar-summary">
            <div className="radar-stats" aria-live="polite">
              <span className="live-dot" />
              <strong>
                {radar
                  ? `${radar.busCountLiveGps} live GPS · ${Math.max(0, radar.buses.length - radar.busCountLiveGps)} estimated · ${radar.trains.length} trains`
                  : "Timetable ready"}
              </strong>
              {activeTrafficZones.length > 0 && (
                <span className="chip ok">{activeTrafficZones.length} traffic area{activeTrafficZones.length === 1 ? "" : "s"}</span>
              )}
            </div>
            {!sheetMinimized && (
              <div className="radar-quick-actions">
                <button
                  className="primary small-btn"
                  onClick={() => {
                    setFromPlace(myLocationPlace());
                    setDirectionsOpen(true);
                    setSearchTarget("to");
                    setSearchOpen(true);
                  }}
                >
                  <Icon name="navigate" size={15} /> Plan route
                </button>
                <button className="small-btn" onClick={() => setDetectOpen(true)}>
                  <Icon name="bus" size={15} /> I’m on a bus
                </button>
              </div>
            )}
            {!sheetMinimized && quickDestinations.length > 0 && (
              <div className="quick-dests" aria-label="Quick destinations">
                {quickDestinations.map((sp) => (
                  <button
                    key={sp.id}
                    type="button"
                    className="chip"
                    onClick={() => {
                      logQaEvent("destination", "quick_tap", { slot: sp.slot, label: sp.label });
                      startDirectionsTo(sp.place);
                    }}
                  >
                    <Icon name={sp.slot === "home" ? "home" : sp.slot === "work" ? "work" : sp.slot === "station" ? "train" : "star"} size={14} />
                    <span>{sp.label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
