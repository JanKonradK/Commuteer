// Measured low-power mode (#252) and reduced-data mode (#304).
//
// `html.lowfx` is on when ANY of these holds:
//   - the Settings toggle ("Low-power effects");
//   - the OS asks for `prefers-reduced-transparency: reduce`;
//   - Save-Data (`navigator.connection.saveData`);
//   - the frame-time probe failed on this app version (`perf-tier` = "lowfx").
// lowfx means: no backdrop-filter, static halos, flattened shadows, no `@2x` tiles
// (styles.css and map/tiles.ts read the class).
//
// The probe samples 3 s of rAF deltas only while glass is actually on screen and the map is
// NOT panning (#251 already swaps blur for a solid tint during a pan, so pan frames say
// nothing about glass cost). Callers open a window on the first marker glide after a radar
// load and on the first sheet drag. p90 > 24 ms -> lowfx. If no full sample is collected within
// 60 s, glass stays on and nothing is persisted, so the next launch probes again. The result
// is stored with the app version and re-probed after an update.

import { load, save } from "./storage";

export const PERF_TIER_KEY = "perf-tier";
export const LOWFX_SETTING_KEY = "lowfx";
export const PROBE_SAMPLE_MS = 3_000;
export const PROBE_FALLBACK_MS = 60_000;
export const P90_LIMIT_MS = 24;
/** Radar poll interval under Save-Data (#304). */
export const SAVE_DATA_RADAR_MS = 60_000;
/** Ignore deltas this long: the tab was hidden or the thread was parked, not rendering. */
const MAX_DELTA_MS = 250;

export type PerfTier = "full" | "lowfx";
export interface StoredTier {
  tier: PerfTier;
  version: string;
  p90: number;
}

export const CURRENT_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev";

// ---- Environment signals -------------------------------------------------------------------

interface NetworkInformationLike {
  saveData?: boolean;
  type?: string;
  effectiveType?: string;
  addEventListener?: (type: "change", fn: () => void) => void;
  removeEventListener?: (type: "change", fn: () => void) => void;
}

function connection(): NetworkInformationLike | null {
  if (typeof navigator === "undefined") return null;
  return (navigator as Navigator & { connection?: NetworkInformationLike }).connection ?? null;
}

/** Save-Data / Data Saver is on (#304). */
export function isSaveData(): boolean {
  return connection()?.saveData === true;
}

/** True only when the connection is known to be Wi-Fi/ethernet; unknown counts as not Wi-Fi. */
export function isOnWifi(): boolean {
  const t = connection()?.type;
  return t === "wifi" || t === "ethernet";
}

const TRANSPARENCY_QUERY = "(prefers-reduced-transparency: reduce)";

export function prefersReducedTransparency(): boolean {
  try {
    return typeof window !== "undefined" && !!window.matchMedia?.(TRANSPARENCY_QUERY).matches;
  } catch {
    return false;
  }
}

// ---- Reduced-data policy (#304) -------------------------------------------------------------

export interface DataPolicy {
  /** Minimum radar poll interval in ms, or null for the normal cadence. */
  radarMinIntervalMs: number | null;
  /** `@2x` tiles allowed. */
  retinaTiles: boolean;
  /** Data bundle (#087) downloads allowed right now. */
  bundleDownloads: boolean;
}

export function dataPolicy(): DataPolicy {
  const saveData = isSaveData();
  return {
    radarMinIntervalMs: saveData ? SAVE_DATA_RADAR_MS : null,
    retinaTiles: !saveData && !isLowFx(),
    bundleDownloads: !saveData || isOnWifi(),
  };
}

/** Radar interval to use: the requested one, stretched to 60 s under Save-Data. */
export function radarIntervalMs(normalMs: number): number {
  const min = dataPolicy().radarMinIntervalMs;
  return min === null ? normalMs : Math.max(normalMs, min);
}

// ---- Stored tier and settings ---------------------------------------------------------------

export function getStoredTier(): StoredTier | null {
  const t = load<StoredTier | null>(PERF_TIER_KEY, null);
  return t && (t.tier === "full" || t.tier === "lowfx") && typeof t.version === "string" ? t : null;
}

/** The probe verdict for this version, or null when it has to (re)probe. */
export function currentTier(version = CURRENT_VERSION): PerfTier | null {
  const t = getStoredTier();
  return t && t.version === version ? t.tier : null;
}

export function needsProbe(version = CURRENT_VERSION): boolean {
  return currentTier(version) === null;
}

export function getLowFxSetting(): boolean {
  return load<boolean>(LOWFX_SETTING_KEY, false) === true;
}

export function setLowFxSetting(on: boolean): void {
  save(LOWFX_SETTING_KEY, on);
  applyPerfMode();
}

export type LowFxReason = "setting" | "reduced-transparency" | "save-data" | "probe";

/** Why lowfx is on (empty = glass on). */
export function lowFxReasons(version = CURRENT_VERSION): LowFxReason[] {
  const out: LowFxReason[] = [];
  if (getLowFxSetting()) out.push("setting");
  if (prefersReducedTransparency()) out.push("reduced-transparency");
  if (isSaveData()) out.push("save-data");
  if (currentTier(version) === "lowfx") out.push("probe");
  return out;
}

export function shouldUseLowFx(version = CURRENT_VERSION): boolean {
  return lowFxReasons(version).length > 0;
}

export function isLowFx(): boolean {
  return typeof document !== "undefined" && document.documentElement.classList.contains("lowfx");
}

/** Sync `html.lowfx` with every source. Returns the new state. */
export function applyPerfMode(version = CURRENT_VERSION): boolean {
  const on = shouldUseLowFx(version);
  if (typeof document !== "undefined") document.documentElement.classList.toggle("lowfx", on);
  return on;
}

// ---- Probe maths ----------------------------------------------------------------------------

/** 90th percentile (nearest-rank). NaN for no samples. */
export function p90(samples: readonly number[]): number {
  if (!samples.length) return Number.NaN;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(0.9 * sorted.length) - 1)];
}

export function tierFor(samples: readonly number[], limitMs = P90_LIMIT_MS): PerfTier {
  return p90(samples) > limitMs ? "lowfx" : "full";
}

// ---- Probe ----------------------------------------------------------------------------------

export type ProbeStatus = "idle" | "sampling" | "done" | "deferred";

export interface ProbeResult {
  status: "done" | "deferred";
  tier: PerfTier | null;
  p90: number | null;
  samples: number;
}

export interface FrameProbeOptions {
  version?: string;
  sampleMs?: number;
  fallbackMs?: number;
  limitMs?: number;
  /** Persist the verdict (default true). */
  persist?: boolean;
  /** Called once with the outcome. */
  onResult?: (r: ProbeResult) => void;
  /**
   * Frame source. Default: requestAnimationFrame deltas, subscribed only while a window is
   * open. Tests feed deltas through `probe.feed()` instead and pass `frames: null`.
   */
  frames?: ((onDelta: (dtMs: number) => void) => () => void) | null;
}

export interface FrameProbe {
  readonly status: ProbeStatus;
  /** Glass is on screen and the map is still (marker glide, sheet drag). */
  openWindow(): void;
  closeWindow(): void;
  /** The map started/stopped panning: frames are ignored while panning (#251). */
  setPanning(on: boolean): void;
  /** One frame delta in ms (only counted inside an open, non-panning window). */
  feed(dtMs: number): void;
  /** Stop timers and frame subscriptions without a verdict. */
  dispose(): void;
}

function rafFrames(onDelta: (dtMs: number) => void): () => void {
  if (typeof requestAnimationFrame === "undefined") return () => {};
  let last: number | null = null;
  let id = 0;
  const tick = (t: number) => {
    if (last !== null) onDelta(t - last);
    last = t;
    id = requestAnimationFrame(tick);
  };
  id = requestAnimationFrame(tick);
  return () => cancelAnimationFrame(id);
}

export function createFrameProbe(opts: FrameProbeOptions = {}): FrameProbe {
  const version = opts.version ?? CURRENT_VERSION;
  const sampleMs = opts.sampleMs ?? PROBE_SAMPLE_MS;
  const limitMs = opts.limitMs ?? P90_LIMIT_MS;
  const frames = opts.frames === undefined ? rafFrames : opts.frames;
  const samples: number[] = [];
  let sampled = 0;
  let open = false;
  let panning = false;
  let status: ProbeStatus = "idle";
  let unsub: (() => void) | null = null;

  const stopFrames = () => {
    unsub?.();
    unsub = null;
  };
  const syncFrames = () => {
    const want = open && !panning && (status === "idle" || status === "sampling") && frames !== null;
    if (want && !unsub && frames) unsub = frames((dt) => probe.feed(dt));
    else if (!want) stopFrames();
  };

  const finish = (result: ProbeResult) => {
    clearTimeout(fallback);
    stopFrames();
    status = result.status;
    if (result.status === "done" && result.tier && opts.persist !== false) {
      save(PERF_TIER_KEY, { tier: result.tier, version, p90: result.p90 ?? 0 } satisfies StoredTier);
      applyPerfMode(version);
    }
    opts.onResult?.(result);
  };

  // No complete sample in 60 s: keep glass on, persist nothing, re-probe next launch.
  const fallback = setTimeout(() => {
    if (status === "idle" || status === "sampling") {
      finish({ status: "deferred", tier: null, p90: null, samples: samples.length });
    }
  }, opts.fallbackMs ?? PROBE_FALLBACK_MS);

  const probe: FrameProbe = {
    get status() {
      return status;
    },
    openWindow() {
      open = true;
      syncFrames();
    },
    closeWindow() {
      open = false;
      syncFrames();
    },
    setPanning(on) {
      panning = on;
      syncFrames();
    },
    feed(dtMs) {
      if (!open || panning || (status !== "idle" && status !== "sampling")) return;
      if (!Number.isFinite(dtMs) || dtMs <= 0 || dtMs > MAX_DELTA_MS) return;
      status = "sampling";
      samples.push(dtMs);
      sampled += dtMs;
      if (sampled >= sampleMs) {
        const v = p90(samples);
        finish({ status: "done", tier: v > limitMs ? "lowfx" : "full", p90: v, samples: samples.length });
      }
    },
    dispose() {
      clearTimeout(fallback);
      stopFrames();
      if (status === "idle" || status === "sampling") status = "deferred";
    },
  };
  return probe;
}

// ---- App wiring -----------------------------------------------------------------------------

let activeProbe: FrameProbe | null = null;

/**
 * Apply lowfx now, follow OS/network changes, and start a probe when this version has no
 * verdict. Returns the probe (null when none is needed) and a cleanup.
 */
export function initPerfMode(version = CURRENT_VERSION): { probe: FrameProbe | null; dispose: () => void } {
  applyPerfMode(version);
  const cleanups: (() => void)[] = [];
  if (typeof window !== "undefined" && window.matchMedia) {
    const mql = window.matchMedia(TRANSPARENCY_QUERY);
    const onChange = () => applyPerfMode(version);
    mql.addEventListener?.("change", onChange);
    cleanups.push(() => mql.removeEventListener?.("change", onChange));
  }
  const conn = connection();
  if (conn?.addEventListener) {
    const onConn = () => applyPerfMode(version);
    conn.addEventListener("change", onConn);
    cleanups.push(() => conn.removeEventListener?.("change", onConn));
  }
  activeProbe?.dispose();
  activeProbe = needsProbe(version) ? createFrameProbe({ version }) : null;
  const probe = activeProbe;
  return {
    probe,
    dispose: () => {
      cleanups.forEach((fn) => fn());
      probe?.dispose();
      if (activeProbe === probe) activeProbe = null;
    },
  };
}

/** The launch probe, for MapView (marker glide) and BottomSheet (first drag) to open windows. */
export function getFrameProbe(): FrameProbe | null {
  return activeProbe;
}
