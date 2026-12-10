// On-device QA telemetry & device-spec logger for physical-device testing.
// Stays 100% local in localStorage (excluded from cloud backup by #340) and
// exports a compact JSON report on demand from Settings -> QA & Diagnostics.

import { getAllFlags } from "./flags";
import { isLowFx, isSaveData } from "./perfMode";
import { load, save } from "./storage";

export type QaCategory =
  | "lifecycle"
  | "nav"
  | "map"
  | "radar"
  | "planner"
  | "destination"
  | "ride"
  | "perf"
  | "error";

export interface QaEvent {
  /** ISO timestamp (UTC). */
  ts: string;
  /** Epoch ms for easy latency diffs. */
  ms: number;
  category: QaCategory;
  action: string;
  detail?: Record<string, string | number | boolean | null>;
}

export interface DeviceSpecs {
  appVersion: string;
  nativeApp: boolean;
  userAgent: string;
  platform: string;
  language: string;
  timeZone: string;
  screen: { width: number; height: number; dpr: number };
  viewport: { width: number; height: number };
  hardwareConcurrency: number | null;
  deviceMemoryGb: number | null;
  connection: { effectiveType: string | null; downlinkMbps: number | null; saveData: boolean };
  prefersReducedMotion: boolean;
  prefersReducedTransparency: boolean;
  perfTier: string;
  lowfx: boolean;
  flags: Record<string, boolean>;
}

export interface QaReport {
  format: "commuteer-qa-log/1";
  exportedAt: string;
  device: DeviceSpecs;
  summary: {
    eventCount: number;
    errorCount: number;
    byCategory: Record<string, number>;
    firstEventAt: string | null;
    lastEventAt: string | null;
  };
  events: QaEvent[];
}

const LOG_KEY = "qa-log-v1";
const ENABLED_KEY = "qa-log-enabled";
const MAX_EVENTS = 500;

const listeners = new Set<() => void>();
let globalInstalled = false;

function notify(): void {
  for (const fn of listeners) fn();
}

export function subscribeQaLog(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function isQaLogEnabled(): boolean {
  const saved = load<boolean | null>(ENABLED_KEY, null);
  return saved === null ? true : Boolean(saved);
}

export function setQaLogEnabled(enabled: boolean): void {
  save(ENABLED_KEY, enabled);
  notify();
}

export function getQaEvents(): QaEvent[] {
  const raw = load<QaEvent[]>(LOG_KEY, []);
  return Array.isArray(raw) ? raw : [];
}

export function logQaEvent(
  category: QaCategory,
  action: string,
  detail?: Record<string, string | number | boolean | null | undefined>,
): void {
  if (!isQaLogEnabled()) return;
  const now = Date.now();
  const cleanDetail: Record<string, string | number | boolean | null> | undefined = detail
    ? Object.fromEntries(
        Object.entries(detail)
          .filter(([, v]) => v !== undefined)
          .map(([k, v]) => [k, v === undefined ? null : v]),
      )
    : undefined;
  const entry: QaEvent = {
    ts: new Date(now).toISOString(),
    ms: now,
    category,
    action,
    ...(cleanDetail && Object.keys(cleanDetail).length > 0 ? { detail: cleanDetail } : {}),
  };
  const next = getQaEvents();
  next.push(entry);
  const trimmed = next.length > MAX_EVENTS ? next.slice(next.length - MAX_EVENTS) : next;
  save(LOG_KEY, trimmed);
  notify();
}

export function clearQaLog(): void {
  save(LOG_KEY, []);
  notify();
}

export function collectDeviceSpecs(): DeviceSpecs {
  const nav = typeof navigator !== "undefined" ? (navigator as Navigator & {
    deviceMemory?: number;
    connection?: { effectiveType?: string; downlink?: number; saveData?: boolean };
  }) : null;
  const win = typeof window !== "undefined" ? window : null;
  const doc = typeof document !== "undefined" ? document : null;
  const lowfx = isLowFx();
  const appVersion = typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "0.0.0";
  const mm = (q: string) => {
    try {
      return Boolean(win?.matchMedia?.(q)?.matches);
    } catch {
      return false;
    }
  };
  let tz = "unknown";
  try {
    tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "unknown";
  } catch {
    tz = "unknown";
  }
  return {
    appVersion,
    nativeApp:
      Boolean(doc?.documentElement?.hasAttribute("data-native")) ||
      Boolean(nav?.userAgent?.includes("CommuteerApp")),
    userAgent: nav?.userAgent ?? "",
    platform: nav?.platform ?? "",
    language: nav?.language ?? "",
    timeZone: tz,
    screen: {
      width: win?.screen?.width ?? 0,
      height: win?.screen?.height ?? 0,
      dpr: win?.devicePixelRatio ?? 1,
    },
    viewport: {
      width: win?.innerWidth ?? 0,
      height: win?.innerHeight ?? 0,
    },
    hardwareConcurrency: typeof nav?.hardwareConcurrency === "number" ? nav.hardwareConcurrency : null,
    deviceMemoryGb: typeof nav?.deviceMemory === "number" ? nav.deviceMemory : null,
    connection: {
      effectiveType: nav?.connection?.effectiveType ?? null,
      downlinkMbps: typeof nav?.connection?.downlink === "number" ? nav.connection.downlink : null,
      saveData: isSaveData(),
    },
    prefersReducedMotion: mm("(prefers-reduced-motion: reduce)"),
    prefersReducedTransparency: mm("(prefers-reduced-transparency: reduce)"),
    perfTier: lowfx ? "lowfx" : "full",
    lowfx,
    flags: getAllFlags(),
  };
}

export function buildQaReport(): QaReport {
  const events = getQaEvents();
  const byCategory: Record<string, number> = {};
  let errorCount = 0;
  for (const e of events) {
    byCategory[e.category] = (byCategory[e.category] ?? 0) + 1;
    if (e.category === "error") errorCount++;
  }
  return {
    format: "commuteer-qa-log/1",
    exportedAt: new Date().toISOString(),
    device: collectDeviceSpecs(),
    summary: {
      eventCount: events.length,
      errorCount,
      byCategory,
      firstEventAt: events[0]?.ts ?? null,
      lastEventAt: events[events.length - 1]?.ts ?? null,
    },
    events,
  };
}

export function exportQaReportJson(): string {
  return JSON.stringify(buildQaReport(), null, 2);
}

/** Installs global boot, visibility, error and rejection listeners once. */
export function installGlobalQaListeners(): void {
  if (globalInstalled || typeof window === "undefined") return;
  globalInstalled = true;
  const specs = collectDeviceSpecs();
  logQaEvent("lifecycle", "boot", {
    version: specs.appVersion,
    native: specs.nativeApp,
    dpr: specs.screen.dpr,
    viewport: `${specs.viewport.width}x${specs.viewport.height}`,
    memGb: specs.deviceMemoryGb,
    cores: specs.hardwareConcurrency,
    perfTier: specs.perfTier,
  });

  document.addEventListener("visibilitychange", () => {
    logQaEvent("lifecycle", document.hidden ? "background" : "foreground");
  });

  window.addEventListener("error", (ev) => {
    logQaEvent("error", "window_error", {
      message: String(ev.message || "unknown").slice(0, 200),
      source: ev.filename ? String(ev.filename).split("/").pop() ?? null : null,
      line: ev.lineno || null,
    });
  });

  window.addEventListener("unhandledrejection", (ev) => {
    const msg = ev.reason instanceof Error ? ev.reason.message : String(ev.reason ?? "unknown");
    logQaEvent("error", "unhandled_rejection", { message: msg.slice(0, 200) });
  });
}
