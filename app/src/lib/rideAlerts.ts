// Ride alert firing, single path (#169), connection-at-risk (#167) and screen-on near alight
// (#171). The foreground path shows the island and buzzes; the FGS fires the same stages in
// the background. Every alert carries the dedupe key `${tripId}:${seq}:${stage}`.
import type { AlertRule } from "../state/rideStore";
import { hapticAlert } from "./haptics";

export type AlertStage = "get_ready" | "next_stop" | "now" | "connection_at_risk";

export const NOW_RADIUS_M = 150;
export const AT_RISK_CATCH = 0.5;
export const ALERTS_ONLY_OPEN = "Alerts only while the app is open";

export interface RideAlert {
  key: string;
  stage: AlertStage;
  title: string;
  body?: string;
  tone: "warn" | "bad";
}

export interface OnwardLink {
  /** e.g. "466". */
  label: string;
  catchChance: number;
  /** #229 fallback, e.g. "next 466 at 18:20". */
  fallback?: string | null;
}

export interface AlertInput {
  tripId: string;
  alightSeq: number;
  alightName: string;
  /** Stops before the alight stop is the next stop (0 = alight is next). */
  stopsAway: number;
  distToAlightM: number;
  rule: AlertRule;
  onward?: OnwardLink | null;
}

export const alertKey = (tripId: string, seq: number, stage: AlertStage) => `${tripId}:${seq}:${stage}`;

/** Every stage whose condition holds now (not deduped). */
export function alertStages(i: AlertInput): RideAlert[] {
  const out: RideAlert[] = [];
  const mk = (stage: AlertStage, title: string, tone: RideAlert["tone"], body?: string): RideAlert => ({
    key: alertKey(i.tripId, i.alightSeq, stage),
    stage,
    title,
    tone,
    ...(body ? { body } : {}),
  });
  if (i.rule.kind === "stops_before" && i.stopsAway > 0 && i.stopsAway <= i.rule.stopsBefore) {
    out.push(mk("get_ready", "Get ready", "warn", `${i.stopsAway} ${i.stopsAway === 1 ? "stop" : "stops"} to ${i.alightName}`));
  }
  if (i.stopsAway === 0 && i.distToAlightM > NOW_RADIUS_M) out.push(mk("next_stop", "Next stop", "warn", i.alightName));
  if (i.stopsAway <= 0 && i.distToAlightM <= NOW_RADIUS_M) out.push(mk("now", "Get off now", "warn", i.alightName));
  if (i.onward && i.onward.catchChance < AT_RISK_CATCH) {
    const plan = i.onward.fallback ? `Plan B: ${i.onward.fallback}` : "No later option found";
    out.push(mk("connection_at_risk", `${i.onward.label} connection at risk`, "bad", plan));
  }
  return out;
}

/** Remembers fired keys so each (trip, seq, stage) fires once. */
export class AlertDeduper {
  private readonly fired = new Set<string>();

  /** The alerts in `alerts` not fired before; marks them fired. */
  take(alerts: readonly RideAlert[]): RideAlert[] {
    const fresh = alerts.filter((a) => !this.fired.has(a.key));
    for (const a of fresh) this.fired.add(a.key);
    return fresh;
  }

  has(key: string): boolean {
    return this.fired.has(key);
  }

  reset(): void {
    this.fired.clear();
  }
}

/** The new alerts for this tick, deduped. Foreground: buzz per the rule (haptics). */
export async function fireRideAlerts(
  deduper: AlertDeduper,
  input: AlertInput,
  opts: { foreground: boolean; onAlert?: (a: RideAlert) => void } = { foreground: true },
): Promise<RideAlert[]> {
  const fresh = deduper.take(alertStages(input));
  if (!opts.foreground) return fresh; // The FGS fires these in the background.
  for (const a of fresh) {
    opts.onAlert?.(a);
    if (input.rule.haptic) await hapticAlert(a.stage === "now" || a.stage === "get_ready" ? "success" : "warning");
  }
  return fresh;
}

/** #169: show the "Alerts only while the app is open" banner? */
export function alertsOnlyInApp(s: { notificationsGranted: boolean; fgsStarted: boolean }): boolean {
  return !s.notificationsGranted || !s.fgsStarted;
}

// ---- #171 screen wake lock ------------------------------------------------------------

interface Sentinel {
  released?: boolean;
  release(): Promise<void>;
}

let sentinel: Sentinel | null = null;
let pending: Promise<Sentinel | null> | null = null;

export function wakeLockHeld(): boolean {
  return !!sentinel && !sentinel.released;
}

async function release(): Promise<void> {
  if (pending) await pending;
  const s = sentinel;
  sentinel = null;
  if (s && !s.released) await s.release().catch(() => undefined);
}

/**
 * Hold the screen on only while foreground and within 2 stops of alight. `stopsAway < 0`
 * (or `alighted`) means the ride is past the alight stop. Resolves to whether a lock is held.
 */
export async function manageRideWakeLock(stopsAway: number, isForeground: boolean, alighted = false): Promise<boolean> {
  const want = isForeground && !alighted && stopsAway >= 0 && stopsAway <= 2;
  if (!want) {
    await release();
    return false;
  }
  if (wakeLockHeld()) return true;
  if (pending) return !!(await pending);
  const api = typeof navigator !== "undefined" ? (navigator as Navigator & { wakeLock?: { request(t: "screen"): Promise<Sentinel> } }).wakeLock : undefined;
  if (!api) return false;
  pending = api.request("screen").catch(() => null);
  sentinel = await pending;
  pending = null;
  return wakeLockHeld();
}

/** Test helper. */
export function resetRideWakeLockForTests(): void {
  sentinel = null;
  pending = null;
}
