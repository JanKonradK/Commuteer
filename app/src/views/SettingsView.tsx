import { useEffect, useMemo, useState } from "react";
import { Icon, placeIcon } from "../icons";
import { type BusPack, groupStops, loadPack } from "../lib/buses";
import { useBundlePart } from "../lib/useBundlePart";
import { type Commute, commuteStore, type Leg } from "../lib/commute";
import { FLAG_LABELS, FLAG_NAMES, setFlag, useAllFlags } from "../lib/flags";
import {
  clearQaLog,
  collectDeviceSpecs,
  exportQaReportJson,
  getQaEvents,
  isQaLogEnabled,
  setQaLogEnabled,
  subscribeQaLog,
} from "../lib/qaLog";
import {
  clearRouteTracks,
  exportRouteTracksJson,
  listRouteTracks,
  subscribeRouteTracks,
} from "../lib/routeTracks";
import { SegmentedControl } from "../components/SegmentedControl";
import { getLowFxSetting, setLowFxSetting } from "../lib/perfMode";
import { clearPersonalStats, fitPersonalWalkSpeedMps } from "../lib/personalStats";
import {
  getMaxWalkM,
  getWalkSpeedPreset,
  MAX_WALK_OPTIONS,
  type MaxWalkOption,
  type Place,
  searchPlacesLocal,
  setMaxWalkM,
  setWalkSpeedPreset,
  WALK_SPEED_PRESETS,
  type WalkSpeedPreset,
} from "../lib/places";
import {
  clearRecents,
  removeSavedPlace,
  type SavedPlace,
  type SavedSlot,
  savedPlaces,
  savePlace,
  subscribeSavedPlaces,
} from "../lib/savedPlaces";
import { type Shuttle, shuttleStopCoords, stopsOf } from "../lib/shuttles";
import { load, save } from "../lib/storage";
import { getReducedMotionOverride, setReducedMotionOverride } from "../motion/useReducedMotion";
import { RouteBar, WrapSelect } from "../ui";
import { hapticSelect } from "../lib/haptics";
import { getThemeChoice, setThemeChoice, type ThemeChoice } from "../lib/theme";
import { type useUpdates, VersionLine } from "../UpdateBanner";
import { AboutView } from "./AboutView";
import { TripRecorderSection } from "./TripRecorderSection";
import { blankShuttle, daysText, ShuttleEditor } from "./ShuttleView";

const ALERT_STOPS_KEY = "alert-default-stops-v1";
const ALERT_HAPTIC_KEY = "alert-default-haptic-v1";

/** Mode, then From and To, for one leg of the commute. */
function LegEditor(props: { title: string; leg: Leg; pack: BusPack; shuttles: Shuttle[]; onChange: (l: Leg) => void }) {
  const groups = useMemo(() => groupStops(props.pack), [props.pack]);
  const { leg } = props;
  const shuttle = leg.kind === "shuttle" ? props.shuttles.find((s) => s.id === leg.id) : undefined;
  const options =
    leg.kind === "bus"
      ? groups.map((g) => [g.key, g.name] as const)
      : (shuttle ? stopsOf(shuttle) : []).map((s) => [s, s] as const);
  const pick = (key: "from" | "to") => (
    <label className="route-field">
      <span className="sr-only">{key === "from" ? "From" : "To"}</span>
      <WrapSelect
        label={`${props.title} ${key}`}
        value={leg[key]}
        options={options}
        onChange={(v) => props.onChange({ ...leg, [key]: v })}
      />
    </label>
  );
  return (
    <fieldset className="leg-editor">
      <legend>{props.title}</legend>
      <label className="field wide">
        <span className="sr-only">Travel by</span>
        <WrapSelect
          label={`${props.title} mode`}
          value={leg.kind === "bus" ? "bus" : leg.id}
          options={[["bus", "Bus"], ...props.shuttles.map((s) => [s.id, s.name || "Unnamed shuttle"] as const)]}
          onChange={(v) => {
            if (v === "bus") props.onChange({ kind: "bus", from: groups[0].key, to: groups[1].key });
            else {
              const s = props.shuttles.find((x) => x.id === v);
              const stops = s ? stopsOf(s) : [];
              props.onChange({ kind: "shuttle", id: v, from: stops[0] ?? "", to: stops[1] ?? "" });
            }
          }}
        />
      </label>
      <RouteBar from={pick("from")} to={pick("to")} onSwap={() => props.onChange({ ...leg, from: leg.to, to: leg.from })} />
    </fieldset>
  );
}

/** Saved places editor (#213): Home, Work, TUS, Station + custom places. */
function SavedPlacesSection({ pack }: { pack: BusPack | null }) {
  const [places, setPlaces] = useState<SavedPlace[]>(savedPlaces);
  const [slot, setSlot] = useState<SavedSlot | null>(null);
  const [query, setQuery] = useState("");
  const [customLabel, setCustomLabel] = useState("");

  useEffect(() => subscribeSavedPlaces(() => setPlaces(savedPlaces())), []);

  const results = useMemo(() => (slot ? searchPlacesLocal(query, pack, undefined, 6) : []), [slot, query, pack]);

  const bySlot = (s: Exclude<SavedSlot, "custom">) => places.find((p) => p.slot === s);
  const customList = places.filter((p) => p.slot === "custom");

  const assignPlace = (p: Place) => {
    if (!slot) return;
    savePlace(p, slot, slot === "custom" ? { label: customLabel.trim() || p.name } : {});
    setSlot(null);
    setQuery("");
    setCustomLabel("");
  };

  const fixedSlots: { id: Exclude<SavedSlot, "custom">; label: string }[] = [
    { id: "home", label: "Home" },
    { id: "work", label: "Work" },
    { id: "tus", label: "TUS" },
    { id: "station", label: "Station" },
  ];

  return (
    <>
      <h2 className="group-title">Places</h2>
      <ul className="group rows">
        {fixedSlots.map(({ id, label }) => {
          const entry = bySlot(id);
          return (
            <li key={id}>
              <button
                className="row"
                onClick={() => {
                  setSlot(id);
                  setQuery("");
                }}
              >
                <span className="lead"><Icon name={placeIcon(id)} size={18} /></span>
                <span className="row-text">
                  <span>{label}</span>
                  <small>{entry ? entry.place.name : "Not set"}</small>
                </span>
                <Icon name="next" size={18} />
              </button>
            </li>
          );
        })}
        {customList.map((entry) => (
          <li key={entry.id} style={{ display: "flex", alignItems: "center" }}>
            <div className="row" style={{ flex: 1 }}>
              <span className="lead"><Icon name="star" size={18} /></span>
              <span className="row-text">
                <span>{entry.label}</span>
                <small>{entry.place.name}</small>
              </span>
            </div>
            <button
              className="small-btn"
              aria-label={`Remove ${entry.label}`}
              onClick={() => removeSavedPlace(entry.id)}
            >
              Remove
            </button>
          </li>
        ))}
        <li>
          <button
            className="row add"
            onClick={() => {
              setSlot("custom");
              setQuery("");
              setCustomLabel("");
            }}
          >
            <Icon name="plus" size={18} />
            <span>Add a saved place</span>
          </button>
        </li>
      </ul>

      {slot && (
        <div className="group pad" style={{ display: "grid", gap: 8, marginTop: 8 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <strong>{slot === "custom" ? "Add custom place" : `Set ${slot.toUpperCase() === "TUS" ? "TUS" : slot}`}</strong>
            <button className="small-btn" onClick={() => setSlot(null)}>
              Cancel
            </button>
          </div>
          {slot === "custom" && (
            <label className="field">
              <span className="muted">Label</span>
              <input
                type="text"
                placeholder="e.g. Gym"
                value={customLabel}
                onChange={(e) => setCustomLabel(e.target.value)}
              />
            </label>
          )}
          <label className="field">
            <span className="sr-only">Search places</span>
            <input
              type="search"
              placeholder="Search stops, stations or places"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 4 }}>
            {results.map((p) => (
              <li key={p.id}>
                <button className="row" onClick={() => assignPlace(p)} style={{ width: "100%", textAlign: "left" }}>
                  <span className="row-text">
                    <span>{p.name}</span>
                    <small>{p.subtitle}</small>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

export function SettingsView(props: {
  shuttles: Shuttle[];
  onShuttlesChange: (list: Shuttle[]) => void;
  updates: ReturnType<typeof useUpdates>;
  onOpenAbout?: () => void;
}) {
  const list = props.shuttles;
  const pack = useBundlePart("pack", loadPack);
  const [commute, setCommute] = useState<Commute>(commuteStore.get);
  const [editing, setEditing] = useState<Shuttle | null>(null);
  const [showAbout, setShowAbout] = useState(false);

  // #206 / #207: Walking speed & max walk distance
  const [walkPreset, setWalkPreset] = useState<WalkSpeedPreset>(getWalkSpeedPreset);
  const [maxWalkM, setMaxWalkState] = useState<MaxWalkOption>(getMaxWalkM);
  const [personalMps, setPersonalMps] = useState<number | null>(() => fitPersonalWalkSpeedMps());

  // #273: Alerts & Display settings
  const [alertStops, setAlertStops] = useState<number>(() => load<number>(ALERT_STOPS_KEY, 2));
  const [alertHaptic, setAlertHaptic] = useState<boolean>(() => load<boolean>(ALERT_HAPTIC_KEY, true));
  const [lowFx, setLowFx] = useState<boolean>(getLowFxSetting);
  const [reducedMotion, setReducedMotion] = useState<boolean>(getReducedMotionOverride);
  const [clearedNotice, setClearedNotice] = useState<string | null>(null);

  const update = (c: Commute) => {
    setCommute(c);
    commuteStore.set(c);
  };

  if (showAbout) {
    return (
      <section>
        <div style={{ marginBottom: 8 }}>
          <button className="small-btn" onClick={() => setShowAbout(false)}>
            Back to settings
          </button>
        </div>
        <AboutView />
      </section>
    );
  }

  if (editing) {
    const close = () => {
      setEditing(null);
      window.scrollTo(0, 0);
    };
    return (
      <ShuttleEditor
        shuttle={editing}
        isNew={!list.some((x) => x.id === editing.id)}
        onSave={(s) => {
          props.onShuttlesChange(
            list.some((x) => x.id === s.id) ? list.map((x) => (x.id === s.id ? s : x)) : [...list, s],
          );
          close();
        }}
        onDelete={() => {
          props.onShuttlesChange(list.filter((x) => x.id !== editing.id));
          close();
        }}
        onClose={close}
      />
    );
  }

  const open = (s: Shuttle) => {
    setEditing(s);
    window.scrollTo(0, 0);
  };

  const selectWalkSpeed = (preset: WalkSpeedPreset) => {
    setWalkPreset(preset);
    setWalkSpeedPreset(preset);
  };

  const selectMaxWalk = (metres: MaxWalkOption) => {
    setMaxWalkState(metres);
    setMaxWalkM(metres);
  };

  const openAbout = () => {
    if (props.onOpenAbout) props.onOpenAbout();
    else {
      setShowAbout(true);
      window.scrollTo(0, 0);
    }
  };

  return (
    <section>
      <h1 className="sr-only">Settings</h1>

      <ThemePicker />

      {/* 1. Commute (#273, #206, #207) */}
      <h2 className="group-title">Commute</h2>
      <div className="group pad">
        {pack ? (
          <>
            <LegEditor
              title="First leg"
              leg={commute.legs[0]}
              pack={pack}
              shuttles={list}
              onChange={(l) => update({ ...commute, legs: [l, commute.legs[1]] })}
            />
            <label className="inline walk-field" title="Walk between the two legs">
              <Icon name="walk" size={18} />
              <span>Walk between them</span>
              <input
                type="number"
                min={0}
                max={60}
                aria-label="Walking minutes"
                value={commute.walkMin}
                onChange={(e) => update({ ...commute, walkMin: Number(e.target.value) || 0 })}
              />
              min
            </label>
            <LegEditor
              title="Second leg"
              leg={commute.legs[1]}
              pack={pack}
              shuttles={list}
              onChange={(l) => update({ ...commute, legs: [commute.legs[0], l] })}
            />
          </>
        ) : (
          <p className="muted">Loading bus stops…</p>
        )}

        <div className="walk-prefs">
          <div className="field">
            <small className="muted">Walking speed, {(walkPreset === "personal" && personalMps !== null ? personalMps * 3.6 : WALK_SPEED_PRESETS[walkPreset === "personal" ? "normal" : walkPreset].kmh).toFixed(1)} km/h</small>
            <SegmentedControl<WalkSpeedPreset> label="Walking speed" value={walkPreset} onChange={selectWalkSpeed}
              options={[
                ...(["slow", "normal", "fast"] as const).map((k) => ({ value: k, label: WALK_SPEED_PRESETS[k].label })),
                ...(personalMps !== null ? [{ value: "personal" as const, label: "Personal" }] : []),
              ]} />
          </div>

          <div className="field">
            <small className="muted">Max walk distance</small>
            <SegmentedControl label="Max walk distance" value={String(maxWalkM)} options={MAX_WALK_OPTIONS.map((m) => ({ value: String(m), label: `${m} m` }))}
              onChange={(m) => selectMaxWalk(Number(m) as MaxWalkOption)} />
          </div>
        </div>
      </div>

      <h3 className="group-title">Shuttles</h3>
      <ul className="group rows">
        {list.map((s) => (
          <li key={s.id}>
            <button className="row" onClick={() => open(s)}>
              <span className="row-text">
                <span>{s.name || "Unnamed shuttle"}</span>
                <small>
                  {daysText(s.days)} · {stopsOf(s).length} stops
                  {shuttleStopCoords(s).size > 0 ? ` · ${shuttleStopCoords(s).size} located` : ""}
                </small>
              </span>
              <Icon name="next" size={18} />
            </button>
          </li>
        ))}
        <li>
          <button className="row add" onClick={() => open(blankShuttle())}>
            <Icon name="plus" size={18} />
            <span>Add a shuttle</span>
          </button>
        </li>
      </ul>
      <p className="muted hint">
        To use a shuttle in map directions, add its stop locations: <code>08:00 West Yard @53.5535,-7.7176</code>.
      </p>

      {/* 2. Places (#213) */}
      <SavedPlacesSection pack={pack} />

      {/* 3. Alerts (#273) */}
      <h2 className="group-title">Alerts</h2>
      <div className="group pad">
        <label className="inline">
          <span>Get-ready alert</span>
          <select
            aria-label="Stops before alight alert"
            value={alertStops}
            onChange={(e) => {
              const v = Number(e.target.value);
              setAlertStops(v);
              save(ALERT_STOPS_KEY, v);
            }}
          >
            <option value={1}>1 stop before</option>
            <option value={2}>2 stops before</option>
            <option value={3}>3 stops before</option>
          </select>
        </label>
        <label className="inline">
          <input
            type="checkbox"
            checked={alertHaptic}
            onChange={(e) => {
              setAlertHaptic(e.target.checked);
              save(ALERT_HAPTIC_KEY, e.target.checked);
            }}
          />
          Vibrate on stop alerts
        </label>
      </div>

      {/* 4. Display (#273, #252, #233) */}
      <h2 className="group-title">Display</h2>
      <div className="group pad">
        <label className="inline">
          <input
            type="checkbox"
            checked={lowFx}
            onChange={(e) => {
              setLowFx(e.target.checked);
              setLowFxSetting(e.target.checked);
            }}
          />
          Save battery on the map
        </label>
        <label className="inline">
          <input
            type="checkbox"
            checked={reducedMotion}
            onChange={(e) => {
              setReducedMotion(e.target.checked);
              setReducedMotionOverride(e.target.checked);
            }}
          />
          Reduce motion
        </label>
      </div>

      {/* 5. Data & privacy (#273) */}
      <h2 className="group-title">Data &amp; privacy</h2>
      <div className="group pad">
        <p className="muted hint" style={{ margin: 0 }}>
          Saved places, shuttles and walking speed calibration are stored on this device only. Routes and weather send the locations they need to OpenStreetMap&apos;s router and Open-Meteo, and the map asks OpenFreeMap for the area you look at.
        </p>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          <button
            className="small-btn"
            onClick={() => {
              clearRecents();
              setClearedNotice("Recent searches cleared");
            }}
          >
            Clear recents
          </button>
          <button
            className="small-btn"
            onClick={() => {
              clearPersonalStats();
              setPersonalMps(null);
              if (walkPreset === "personal") selectWalkSpeed("normal");
              setClearedNotice("Personal walking data cleared");
            }}
          >
            Reset walking calibration
          </button>
        </div>
        {clearedNotice && (
          <small className="muted" role="status">
            {clearedNotice}
          </small>
        )}
      </div>

      <TripRecorderSection />

      {/* 6. Labs (#005) */}
      <LabsSection />

      {/* 7. About (#273, #274) */}
      <h2 className="group-title">About</h2>
      <div className="group pad about">
        <VersionLine updates={props.updates} />
        <button className="row" onClick={openAbout}>
          <span className="row-text">
            <span>About Commuteer</span>
            <small>Build info, delay model and open-data licences</small>
          </span>
          <Icon name="next" size={18} />
        </button>
      </div>
    </section>
  );
}

const THEMES: { id: ThemeChoice; label: string }[] = [
  { id: "auto", label: "Auto" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
];

function ThemePicker() {
  const [choice, setChoice] = useState(getThemeChoice);
  return (
    <>
      <h2 className="group-title">Appearance</h2>
      <SegmentedControl label="Appearance" value={choice} options={THEMES.map(({ id, label }) => ({ value: id, label }))}
        onChange={(id) => { setChoice(id); setThemeChoice(id); void hapticSelect(); }} />
    </>
  );
}

/** Per-device switches for experimental features. All off by default. */
function LabsSection() {
  const flags = useAllFlags();
  return (
    <>
      <h2 className="group-title">Labs</h2>
      <div className="group pad labs">
        <p className="muted hint">Experimental features for this device only. They may change or break.</p>
        {FLAG_NAMES.map((name) => (
          <label key={name} className="inline">
            <input type="checkbox" checked={flags[name]} onChange={(e) => setFlag(name, e.target.checked)} />
            {FLAG_LABELS[name]}
          </label>
        ))}
      </div>
    </>
  );
}

/** On-device QA logger, shown under About: collects device specs & usage events locally for export. */
export function QaDiagnosticsSection() {
  const [enabled, setEnabled] = useState(isQaLogEnabled);
  const [count, setCount] = useState(() => getQaEvents().length);
  const [tracks, setTracks] = useState(() => listRouteTracks());
  const [status, setStatus] = useState<string | null>(null);
  const specs = collectDeviceSpecs();

  useEffect(() => {
    const u1 = subscribeQaLog(() => {
      setEnabled(isQaLogEnabled());
      setCount(getQaEvents().length);
    });
    const u2 = subscribeRouteTracks(() => setTracks(listRouteTracks()));
    return () => {
      u1();
      u2();
    };
  }, []);

  const copyReport = async () => {
    const json = exportQaReportJson();
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(json);
        setStatus(`Copied ${count} events and device specs`);
        return;
      }
    } catch {
      /* fall through to share */
    }
    setStatus("Clipboard unavailable — use Share log instead");
  };

  const shareReport = async () => {
    const json = exportQaReportJson();
    try {
      if (typeof navigator.share === "function") {
        await navigator.share({ title: `Commuteer QA log v${specs.appVersion}`, text: json });
        setStatus("Shared QA report");
        return;
      }
    } catch {
      /* user cancelled or share unavailable */
    }
    await copyReport();
  };

  return (
    <>
      <h2 className="group-title">QA &amp; Diagnostics</h2>
      <div className="group pad">
        <p className="muted hint" style={{ margin: 0 }}>
          Collects device specs, frame-rate tier and usage events on this device only. Nothing is sent automatically.
        </p>
        <label className="inline">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => {
              setQaLogEnabled(e.target.checked);
              setStatus(e.target.checked ? "QA logging enabled" : "QA logging paused");
            }}
          />
          Record QA usage log ({count} events)
        </label>
        <div className="small muted" style={{ display: "grid", gap: 2 }}>
          <span>
            Build: v{specs.appVersion} ({specs.nativeApp ? "Android app" : "Web"}) · Tier: {specs.perfTier}
          </span>
          <span>
            Screen: {specs.screen.width}×{specs.screen.height} @{specs.screen.dpr}x · Cores:{" "}
            {specs.hardwareConcurrency ?? "n/a"} · RAM: {specs.deviceMemoryGb ? `${specs.deviceMemoryGb} GB` : "n/a"}
          </span>
          <span>
            Network: {specs.connection.effectiveType ?? "unknown"} · TZ: {specs.timeZone}
          </span>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          <button type="button" className="small-btn" onClick={() => void copyReport()}>
            Copy QA report (JSON)
          </button>
          <button type="button" className="small-btn" onClick={() => void shareReport()}>
            Share log
          </button>
          <button
            type="button"
            className="small-btn"
            onClick={() => {
              clearQaLog();
              setStatus("QA log cleared");
            }}
          >
            Clear log
          </button>
        </div>
        {tracks.length > 0 && (
          <div style={{ display: "grid", gap: 6, marginTop: 4, paddingTop: 8, borderTop: "1px solid var(--line)" }}>
            <strong className="small">Refined GPS road tracks ({tracks.length})</strong>
            {tracks.map((t) => (
              <div key={t.key} className="small muted">
                {t.route} · {t.headsign} — {t.tripsRecorded} trip{t.tripsRecorded === 1 ? "" : "s"} ·{" "}
                {(t.lengthM / 1000).toFixed(2)} km · ±{t.avgAccuracyM} m
              </div>
            ))}
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              <button
                type="button"
                className="small-btn"
                onClick={async () => {
                  const json = exportRouteTracksJson();
                  try {
                    if (navigator.clipboard?.writeText) {
                      await navigator.clipboard.writeText(json);
                      setStatus(`Copied ${tracks.length} road track(s) JSON`);
                      return;
                    }
                  } catch {
                    /* ignore */
                  }
                  setStatus("Clipboard unavailable");
                }}
              >
                Copy road tracks JSON
              </button>
              <button
                type="button"
                className="small-btn"
                onClick={() => {
                  clearRouteTracks();
                  setStatus("Cleared recorded road tracks");
                }}
              >
                Clear tracks
              </button>
            </div>
          </div>
        )}
        {status && (
          <small className="muted" role="status">
            {status}
          </small>
        )}
      </div>
    </>
  );
}
