// Ride session store (#151): the one source of truth for "I am on this bus" in the web layer.
// A tiny `useSyncExternalStore` store persisted under `ride-session`, restored on boot while the
// trip has not ended more than 15 min ago. #152: on start the native FGS (`LiveJourney.getState()`)
// is the source of truth while backgrounded, so `rehydrateFromNative` reconciles from it.
// #168 alert rules and #180 ride summary live here too.
import { useSyncExternalStore } from "react";
import { load, remove, save } from "../lib/storage";

export const RIDE_KEY = "ride-session";
/** A persisted ride is restored only until this long after its scheduled end. */
export const RESTORE_GRACE_MS = 15 * 60 * 1000;

export type RidePhase = "idle" | "riding" | "ended";

export interface AlertRule {
  kind: "stops_before" | "at_alight";
  stopsBefore: 1 | 2 | 3;
  haptic: boolean;
  sound: boolean;
  notification: boolean;
}

export interface LastBus {
  lat: number;
  lon: number;
  /** Along-route metres, when known. */
  s?: number;
  speedMps?: number;
  delayMin?: number;
  at: number;
}

export interface RideSummary {
  plannedArriveMs: number;
  actualArriveMs: number;
  /** Positive = late. */
  diffMin: number;
  durationMin: number;
  distanceM: number | null;
  avgSpeedKmh: number | null;
  dismissed: boolean;
}

export interface RideState {
  tripId: string | null;
  serviceDate: string | null;
  route: string | null;
  dest: string | null;
  alightSeq: number | null;
  alertRule: AlertRule;
  startedAt: number | null;
  /** Scheduled arrival at the alight stop (epoch ms). */
  tripEndMs: number | null;
  /** Along-route metres at boarding and alight, for the average speed (#180). */
  boardS?: number | null;
  alightS?: number | null;
  lastBus: LastBus | null;
  phase: RidePhase;
  summary?: RideSummary;
}

export const DEFAULT_ALERT_RULE: AlertRule = {
  kind: "stops_before",
  stopsBefore: 1,
  haptic: true,
  sound: false,
  notification: true,
};

export const IDLE: RideState = {
  tripId: null,
  serviceDate: null,
  route: null,
  dest: null,
  alightSeq: null,
  alertRule: DEFAULT_ALERT_RULE,
  startedAt: null,
  tripEndMs: null,
  boardS: null,
  alightS: null,
  lastBus: null,
  phase: "idle",
};

const listeners = new Set<() => void>();
let state: RideState | null = null;

function isRide(v: unknown): v is RideState {
  return !!v && typeof v === "object" && "phase" in v && typeof (v as RideState).phase === "string";
}

/** Whether a persisted ride is still worth restoring at `now`. */
export function isRestorable(s: RideState | null | undefined, now = Date.now()): s is RideState {
  if (!s || s.phase === "idle") return false;
  if (s.phase === "ended") return !!s.summary && !s.summary.dismissed && now < (s.summary.actualArriveMs ?? 0) + RESTORE_GRACE_MS;
  return s.tripEndMs != null && now < s.tripEndMs + RESTORE_GRACE_MS;
}

/** Read the persisted session (boot path). Expired sessions are dropped. */
export function restoreRide(now = Date.now()): RideState {
  const saved = load<unknown>(RIDE_KEY, null);
  if (isRide(saved) && isRestorable(saved, now)) {
    return { ...IDLE, ...saved, alertRule: { ...DEFAULT_ALERT_RULE, ...saved.alertRule } };
  }
  if (saved != null) remove(RIDE_KEY);
  return IDLE;
}

export function getRideState(): RideState {
  state ??= restoreRide();
  return state;
}

function set(next: RideState): void {
  state = next;
  if (next.phase === "idle") remove(RIDE_KEY);
  else save(RIDE_KEY, next);
  for (const fn of [...listeners]) fn();
}

export function updateRide(patch: Partial<RideState>): void {
  set({ ...getRideState(), ...patch });
}

export function subscribeRide(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useRide(): RideState {
  return useSyncExternalStore(subscribeRide, getRideState, () => IDLE);
}

export interface StartRideInput {
  tripId: string;
  serviceDate: string;
  route: string;
  dest: string;
  alightSeq: number;
  tripEndMs: number;
  boardS?: number;
  alightS?: number;
  alertRule?: Partial<AlertRule>;
}

export function startRide(input: StartRideInput, now = Date.now()): RideState {
  const prev = getRideState();
  const next: RideState = {
    ...IDLE,
    ...input,
    boardS: input.boardS ?? null,
    alightS: input.alightS ?? null,
    // Keep the user's last rule across rides.
    alertRule: { ...prev.alertRule, ...input.alertRule },
    startedAt: now,
    phase: "riding",
  };
  set(next);
  return next;
}

export function setAlertRule(patch: Partial<AlertRule>): void {
  const rule = { ...getRideState().alertRule, ...patch };
  if (rule.kind === "stops_before" && ![1, 2, 3].includes(rule.stopsBefore)) rule.stopsBefore = 1;
  updateRide({ alertRule: rule });
}

export function setLastBus(bus: LastBus): void {
  updateRide({ lastBus: bus });
}

/** #180: planned vs actual arrival and average speed. Pure. */
export function rideSummary(s: RideState, actualArriveMs: number): RideSummary {
  const planned = s.tripEndMs ?? actualArriveMs;
  const started = s.startedAt ?? actualArriveMs;
  const durationMs = Math.max(0, actualArriveMs - started);
  const distanceM = s.boardS != null && s.alightS != null ? Math.max(0, s.alightS - s.boardS) : null;
  const avgSpeedKmh = distanceM != null && durationMs > 0 ? Math.round((distanceM / (durationMs / 1000)) * 3.6 * 10) / 10 : null;
  return {
    plannedArriveMs: planned,
    actualArriveMs,
    diffMin: Math.round((actualArriveMs - planned) / 60_000),
    durationMin: Math.round(durationMs / 60_000),
    distanceM,
    avgSpeedKmh,
    dismissed: false,
  };
}

export function endRide(actualArriveMs = Date.now()): RideSummary | null {
  const s = getRideState();
  if (s.phase !== "riding") return null;
  const summary = rideSummary(s, actualArriveMs);
  set({ ...s, phase: "ended", summary });
  return summary;
}

export function dismissSummary(): void {
  set(IDLE);
}

/** Abandon without a summary (e.g. wrong bus). */
export function cancelRide(): void {
  set(IDLE);
}

/** Shape of the running service's ride JSON (`LiveJourney.getState()`). */
export interface NativeRideState {
  running?: boolean;
  ride?: Partial<RideState> & { tripId?: string };
}

/**
 * #152: reconcile with the foreground service. When the service is running a ride it wins
 * (it kept ticking while the WebView was dead); when it is not and our local ride has ended
 * on schedule, we leave the local copy for `restoreRide`'s expiry to handle.
 */
export async function rehydrateFromNative(getStateFn: () => Promise<NativeRideState | null | undefined>, now = Date.now()): Promise<RideState> {
  let native: NativeRideState | null | undefined;
  try {
    native = await getStateFn();
  } catch {
    return getRideState();
  }
  const ride = native?.running ? native.ride : undefined;
  if (!ride?.tripId) return getRideState();
  const local = getRideState();
  const merged: RideState = {
    ...IDLE,
    ...(local.tripId === ride.tripId ? local : {}),
    ...ride,
    alertRule: { ...local.alertRule, ...ride.alertRule },
    phase: "riding",
  } as RideState;
  merged.startedAt ??= now;
  set(merged);
  return merged;
}

/** Test helper: forget in-memory state so the next read re-restores. */
export function resetRideStoreForTests(): void {
  state = null;
  listeners.clear();
}

// ---- Live (in-memory) ride progress and island extras (#242–#244) -------------------------------
// Not persisted: MapView's co-pilot (or the FGS "rideUpdate" events, #177) publishes the next
// stop / ETA here so the globally mounted LiveIsland and the Commute "Following" bar (#190)
// can show it without owning the analysis.

export interface RideLive {
  tripId: string;
  route: string;
  nextStop: string;
  stopsAway: number;
  etaMs: number;
  speedKmh?: number | null;
  delayTrend?: readonly number[];
  trendLabel?: string | null;
  radiusM?: number | null;
  offline?: boolean;
}

export interface IslandExtras {
  live: RideLive | null;
  prompt: { tripId: string; route: string; dest: string; reversed?: boolean; onAccept: () => void; onDismiss: () => void } | null;
  alert: { title: string; body?: string; tone?: "warn" | "bad" } | null;
}

const NO_EXTRAS: IslandExtras = { live: null, prompt: null, alert: null };
let extras: IslandExtras = NO_EXTRAS;
const extraListeners = new Set<() => void>();

export function getIslandExtras(): IslandExtras {
  return extras;
}

export function setIslandExtras(patch: Partial<IslandExtras>): void {
  const next = { ...extras, ...patch };
  if (next.live === extras.live && next.prompt === extras.prompt && next.alert === extras.alert) return;
  extras = next;
  for (const fn of [...extraListeners]) fn();
}

export function subscribeIslandExtras(fn: () => void): () => void {
  extraListeners.add(fn);
  return () => extraListeners.delete(fn);
}

export function useIslandExtras(): IslandExtras {
  return useSyncExternalStore(subscribeIslandExtras, getIslandExtras, () => NO_EXTRAS);
}

/** Test helper. */
export function resetIslandExtrasForTests(): void {
  extras = NO_EXTRAS;
  extraListeners.clear();
}
