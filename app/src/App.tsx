import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { LiveIsland } from "./components/LiveIsland";
import { Skeleton } from "./components/Skeleton";
import { Icon, type IconName } from "./icons";
import { handleBack, installBackButton, useBackLayer } from "./lib/backStack";
import { getLiveJourneyState, NO_PROGRESS, reduceRideUpdate, subscribeRideUpdates } from "./lib/liveJourney";
import { load, save } from "./lib/storage";
import { setOverMap } from "./lib/theme";
import { logQaEvent } from "./lib/qaLog";
import { getRideState, rehydrateFromNative, updateRide, useIslandExtras, useRide } from "./state/rideStore";
import { UpdateBanner, useUpdates } from "./UpdateBanner";
import { hapticSelect } from "./lib/haptics";
import { useNow } from "./ui";
// #333: MapView stays eager because it is the default tab; secondary views are route-split.
import { MapView, type MapLaunchIntent } from "./views/MapView";
import { useShuttles } from "./views/ShuttleView";

const TimetablesView = lazy(() => import("./views/TimetablesView").then((m) => ({ default: m.TimetablesView })));
const SettingsView = lazy(() => import("./views/SettingsView").then((m) => ({ default: m.SettingsView })));
const QaDiagnostics = lazy(() => import("./views/SettingsView").then((m) => ({ default: m.QaDiagnosticsSection })));
const AboutView = lazy(() => import("./views/AboutView").then((m) => ({ default: m.AboutView })));
// #303: dev-only motion gallery; tree-shaken out of production builds.
const MotionGallery = import.meta.env.DEV ? lazy(() => import("./dev/MotionGallery")) : null;

const TABS = [
  { id: "map", icon: "map", label: "Map" },
  { id: "timetables", icon: "timetable", label: "Timetables" },
  { id: "settings", icon: "settings", label: "Settings" },
] as const satisfies readonly { id: string; icon: IconName; label: string }[];
type Tab = (typeof TABS)[number]["id"];

const LEGACY_TIMETABLE_TABS = new Set(["train", "bus", "shuttle"]);

/** The last open tab. Older versions had a Commute tab, now on the map, and one per transport
 *  type: open that timetable instead. */
function initialTab(): Tab {
  const saved = load<string>("tab", "map");
  const tab = TABS.find((t) => t.id === saved);
  if (tab) return tab.id;
  if (LEGACY_TIMETABLE_TABS.has(saved)) {
    save("timetableMode", saved);
    return "timetables";
  }
  return "map";
}

export default function App() {
  if (MotionGallery && typeof location !== "undefined" && new URLSearchParams(location.search).has("gallery")) {
    return (
      <Suspense fallback={<Skeleton cards={3} lines={2} label="Loading motion gallery" />}>
        <MotionGallery />
      </Suspense>
    );
  }
  return <AppShell />;
}

function AppShell() {
  const [tab, setTab] = useState<Tab>(initialTab);
  const [shuttles, setShuttles] = useShuttles();
  const [mapIntent, setMapIntent] = useState<MapLaunchIntent | null>(null);
  const [showAbout, setShowAbout] = useState(false);
  const updates = useUpdates();
  // #064: once visited, the map stays mounted (hidden + inert) so a ride, its zoom and
  // the Leaflet tiles survive a tab switch.
  const [mapVisited, setMapVisited] = useState(tab === "map");
  const tabRef = useRef(tab);
  tabRef.current = tab;
  useEffect(() => setOverMap(tab === "map"), [tab]);
  const go = (t: Tab) => {
    setShowAbout(false);
    // Pages slide in from the side their tab is on.
    const order = TABS.map((x) => x.id) as Tab[];
    document.documentElement.style.setProperty("--enter-from", order.indexOf(t) >= order.indexOf(tabRef.current) ? "12px" : "-12px");
    if (t !== tabRef.current) void hapticSelect();
    setTab(t);
    save("tab", t);
    logQaEvent("nav", "tab", { tab: t });
    if (t === "map") setMapVisited(true);
    window.scrollTo(0, 0);
  };
  const goRef = useRef(go);
  goRef.current = go;

  // #274: About screen registers on the hardware back stack (#075).
  useBackLayer(showAbout, () => setShowAbout(false));

  // #075: Android back closes the innermost overlay, then goes to the Map tab, then exits.
  useEffect(
    () =>
      installBackButton((exit) =>
        handleBack({ onMapTab: tabRef.current === "map", goMap: () => goRef.current("map"), exit }),
      ),
    [],
  );
  // #152: the foreground service is the source of truth after process death: rehydrate the
  // ride session from it on boot, then reconcile with its "rideUpdate" events (#177).
  useEffect(() => {
    void rehydrateFromNative(getLiveJourneyState);
    let progress = NO_PROGRESS;
    return subscribeRideUpdates((u) => {
      progress = reduceRideUpdate(progress, u);
      const ride = getRideState();
      if (ride.phase === "riding" && progress.tripId === ride.tripId && progress.etaMs) updateRide({ tripEndMs: progress.etaMs });
    });
  }, []);

  const openSettings = () => go("settings");
  const openAbout = () => {
    setShowAbout(true);
    window.scrollTo(0, 0);
  };
  const openMap = (intent: MapLaunchIntent) => {
    setMapIntent(intent);
    go("map");
  };

  const settingsProps = {
    shuttles,
    onShuttlesChange: setShuttles,
    updates,
    onOpenAbout: openAbout,
  };

  return (
    <>
      <main className={tab === "map" ? "map-mode" : undefined}>
        {tab !== "map" && <UpdateBanner updates={updates} />}
        {(mapVisited || tab === "map") && (
          <div className="map-host" hidden={tab !== "map"} inert={tab !== "map"}>
            <MapView
              shuttles={shuttles}
              onOpenSettings={openSettings}
              launchIntent={mapIntent}
              onConsumeIntent={() => setMapIntent(null)}
              active={tab === "map"}
            />
          </div>
        )}
        {tab === "timetables" && (
          <div className="tab-pane" key="timetables">
            <Suspense fallback={<Skeleton cards={3} lines={2} label="Loading timetables" />}>
              <TimetablesView shuttles={shuttles} onOpenSettings={openSettings} onOpenMap={openMap} />
            </Suspense>
          </div>
        )}
        {tab === "settings" && (
          <div className="tab-pane" key={showAbout ? "about" : "settings"}>
            {showAbout ? (
              <section className="about-screen">
                <div className="about-bar">
                  <button type="button" className="icon-button" aria-label="Back" onClick={() => setShowAbout(false)}>
                    <span className="back-chevron"><Icon name="chevron" size={24} /></span>
                  </button>
                  <h1>About Commuteer</h1>
                </div>
                <Suspense fallback={<Skeleton cards={2} lines={3} label="Loading about" />}>
                  <AboutView />
                  <QaDiagnostics />
                </Suspense>
              </section>
            ) : (
              <Suspense fallback={<Skeleton cards={3} lines={2} label="Loading settings" />}>
                <SettingsView {...settingsProps} />
              </Suspense>
            )}
          </div>
        )}
      </main>
      {/* #242–#244: one island for the whole app: above the tab bar, or below the search capsule on the map. */}
      <GlobalIsland onMap={tab === "map"} onOpenRide={() => go("map")} />
      {/* #270, #279: Bottom bar with nav semantics. */}
      <Dock tab={tab} onSelect={go} />
    </>
  );
}

/** Primary navigation dock (#270, #279, #289). */
function Dock({ tab, onSelect }: { tab: Tab; onSelect: (t: Tab) => void }) {
  return (
    <nav className="tabs" aria-label="Primary">
      {TABS.map((t) => (
        <button
          key={t.id}
          type="button"
          aria-current={tab === t.id ? "page" : undefined}
          className={tab === t.id ? "on" : ""}
          onClick={() => onSelect(t.id)}
        >
          <Icon name={t.icon} size={24} filled={tab === t.id} />
          <span className="tab-label">{t.label}</span>
        </button>
      ))}
    </nav>
  );
}

/** The island fed by the ride session and the co-pilot's live progress (#242–#244, #288). */
function GlobalIsland({ onMap, onOpenRide }: { onMap: boolean; onOpenRide: () => void }) {
  const ride = useRide();
  const { live, prompt, alert } = useIslandExtras();
  const riding = ride.phase === "riding" && ride.tripId;
  // The map's own panel already shows the ride, so this appears on the other tabs only.
  const shown = !onMap && live && (!riding || live.tripId === ride.tripId) ? live : null;
  const targetMs = shown ? shown.etaMs : riding && !onMap ? ride.tripEndMs ?? null : null;
  const soon = targetMs !== null && targetMs - Date.now() <= 2 * 60_000;
  const now = useNow(soon ? 1_000 : 30_000);
  const island =
    shown
      ? {
          route: shown.route,
          nextStop: shown.nextStop,
          stopsAway: shown.stopsAway,
          etaMin: Math.max(0, Math.round((shown.etaMs - now) / 60_000)),
          speedKmh: shown.speedKmh,
          delayTrend: shown.delayTrend,
          trendLabel: shown.trendLabel,
          radiusM: shown.radiusM,
          offline: shown.offline,
        }
      : riding && !onMap && ride.tripEndMs
        ? { route: ride.route ?? "Bus", nextStop: ride.dest ?? "your stop", stopsAway: 0, etaMin: Math.max(0, Math.round((ride.tripEndMs - now) / 60_000)) }
        : null;
  return (
    <div className="island-host" onClickCapture={!onMap && island ? onOpenRide : undefined}>
      <LiveIsland ride={island} prompt={prompt} alert={alert} onMap={onMap} />
    </div>
  );
}
