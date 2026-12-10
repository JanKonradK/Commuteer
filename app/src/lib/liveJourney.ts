// Following a journey on Android starts a live notification (LiveJourneyService.java):
// a countdown kept up to date from the live bus API every 30 s, even with the app closed,
// plus alerts for "leave now", a tight or missed change, a cancelled bus and "your stop is next".
//
// M4: the same service runs a ride (`mode: "ride"`, #172), survives process death and is
// read back on boot (`getState`, #152), and broadcasts its progress as "rideUpdate" (#177).
// Plans of any length (bus/train/shuttle/walk legs) are followed via `planJourneyJson` (#226).

import { Capacitor, registerPlugin } from "@capacitor/core";
import { BUS_LIVE_URL, type BusPack } from "./buses";
import type { Connection, LegTrip } from "./commute";
import type { PlanLeg } from "./planner";
import { load, save } from "./storage";
import { tripStops } from "./whereBus";
import type { NativeRideState, RideState } from "../state/rideStore";

/** What the service broadcasts (#177) and `getState().state` returns (#152). */
export interface NativeRideUpdate {
  phase?: string;
  mode?: "ride" | "journey";
  alertsFired?: string[];
  updatedAt?: number;
  fgsLocation?: boolean;
  tripId?: string;
  serviceDate?: string | null;
  passedSeq?: number | null;
  etaMs?: number;
  stopsRemaining?: number;
  delayS?: number | null;
  canceled?: boolean;
  legPhase?: string;
}

interface NativeState {
  running: boolean;
  journey: Record<string, unknown> | null;
  state: NativeRideUpdate | null;
}

interface PluginListenerHandle {
  remove(): Promise<void> | void;
}

const LiveJourney = registerPlugin<{
  start(options: { journey: string }): Promise<{ notifications: boolean }>;
  stop(): Promise<void>;
  getState(): Promise<NativeState>;
  addListener(event: "rideUpdate", cb: (u: NativeRideUpdate) => void): Promise<PluginListenerHandle>;
}>("LiveJourney");

export const liveSupported = () => Capacitor.isNativePlatform();

/** Seconds since today's midnight (may exceed a day) to epoch milliseconds. */
const msAt = (now: number, s: number) => { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime() + s * 1000; };

function legJson(t: LegTrip, toName: string, pack: BusPack, now: number) {
  const d = t.busInfo;
  const to = d ? tripStops(pack, d.tripId).find((s) => s.seq === d.toSeq) : undefined;
  return {
    kind: t.kind,
    label: t.kind === "bus" ? `Bus ${t.label}` : t.label,
    tripId: d?.tripId ?? null,
    serviceDate: d?.serviceDate ?? null,
    fromSeq: d?.fromSeq ?? 0,
    toSeq: d?.toSeq ?? 0,
    toName,
    departMs: msAt(now, t.scheduledDepartS),
    arriveMs: msAt(now, t.scheduledArriveS),
    estDepartMs: msAt(now, t.departS),
    estArriveMs: msAt(now, t.arriveS),
    live: !!t.live,
    delayS: t.live ? t.arriveS - t.scheduledArriveS : null,
    toLat: to?.lat ?? null,
    toLon: to?.lon ?? null,
  };
}

/** What the service needs, as JSON. Walk-only "legs" (you are already at the change) are left out. */
export function journeyJson(c: Connection, places: [string, string, string, string], pack: BusPack, walkMin: number, now: number): string | null {
  const legs = [];
  if (c.first.kind !== "walk" && c.stage !== "second") legs.push(legJson(c.first, places[1], pack, now));
  if (c.second) legs.push(legJson(c.second, places[3], pack, now));
  // Nothing to follow once you have arrived (the service would only flash and stop).
  if (!legs.length || legs[legs.length - 1].estArriveMs < now - 5 * 60_000) return null;
  return JSON.stringify({ api: BUS_LIVE_URL, walkMin: c.first.kind === "walk" ? 0 : walkMin, leadMin: 5, legs });
}

/**
 * #226: any planned journey (N legs of bus/train/shuttle/walk) as the service's journey JSON.
 * Leading walks become `walkMin`; later walks stay as legs so the service counts them down.
 */
export function planJourneyJson(legs: readonly PlanLeg[], now: number, leadMin = 5): string | null {
  if (!legs.length) return null;
  let i = 0;
  let walkMin = 0;
  while (i < legs.length && legs[i].kind === "walk") {
    walkMin += Math.max(0, Math.round((legs[i].arriveS - legs[i].departS) / 60));
    i++;
  }
  const out = legs.slice(i).map((l) => ({
    kind: l.kind,
    label: l.kind === "bus" ? `Bus ${l.label}` : l.label,
    tripId: l.tripId ?? null,
    serviceDate: l.serviceDate ?? null,
    fromSeq: l.fromSeq ?? 0,
    toSeq: l.toSeq ?? 0,
    toName: l.toName,
    departMs: msAt(now, l.scheduledDepartS),
    arriveMs: msAt(now, l.scheduledArriveS),
    estDepartMs: msAt(now, l.departS),
    estArriveMs: msAt(now, l.arriveS),
    live: !!l.live,
    delayS: l.live ? l.delayS : null,
    toLat: l.toLat,
    toLon: l.toLon,
  }));
  if (!out.length || out[out.length - 1].estArriveMs < now - 5 * 60_000) return null;
  return JSON.stringify({ api: BUS_LIVE_URL, walkMin, leadMin, legs: out });
}

/** #172: one stop of a ride as the service reads it. */
export interface RideServiceStop {
  seq: number;
  name: string;
  lat: number;
  lon: number;
  schedMs: number;
}

export interface RideServicePayload {
  tripId: string;
  serviceDate: string | null;
  route: string;
  dest: string;
  alightSeq: number;
  alertStops: number[];
  stops: RideServiceStop[];
  /** Flags `rideFgsLocation` / `liveUpdates` (#173/#175). */
  rideFgsLocation?: boolean;
  liveUpdates?: boolean;
}

/** #172: `mode: "ride"` JSON. Stops sorted by seq; the alight stop must be among them. */
export function rideServiceJson(p: RideServicePayload): string | null {
  const stops = [...p.stops].sort((a, b) => a.seq - b.seq);
  if (!stops.length || !stops.some((s) => s.seq === p.alightSeq)) return null;
  return JSON.stringify({
    mode: "ride",
    api: BUS_LIVE_URL,
    tripId: p.tripId,
    serviceDate: p.serviceDate,
    route: p.route,
    dest: p.dest,
    alightSeq: p.alightSeq,
    alertStops: [...new Set(p.alertStops)].sort((a, b) => a - b),
    stops,
    rideFgsLocation: !!p.rideFgsLocation,
    liveUpdates: !!p.liveUpdates,
  });
}

/** #189: start (or update) the service for the ride session. */
export async function startRideService(p: RideServicePayload): Promise<boolean | null> {
  const json = rideServiceJson(p);
  return json ? startLive(json) : null;
}

let last = "";
/** Start or update the notification. Resolves to whether notifications are allowed. */
export async function startLive(json: string): Promise<boolean | null> {
  if (!liveSupported() || json === last) return null;
  last = json;
  try {
    const granted = (await LiveJourney.start({ journey: json })).notifications;
    save(NOTIF_STATUS_KEY, granted ? "granted" : "denied");
    return granted;
  } catch {
    last = "";
    return false;
  }
}

export async function stopLive(): Promise<void> {
  last = "";
  if (liveSupported()) await LiveJourney.stop().catch(() => undefined);
}

/**
 * #152: the running service's ride as `rideStore.rehydrateFromNative` expects it. Null off
 * device, when the service is not running, or when it runs a journey rather than a ride.
 */
export async function getLiveJourneyState(): Promise<NativeRideState | null> {
  if (!liveSupported()) return null;
  const s = await LiveJourney.getState();
  return nativeToRide(s);
}

/** Pure mapping from the plugin's `getState()` result (exported for tests). */
export function nativeToRide(s: NativeState | null | undefined): NativeRideState | null {
  if (!s?.running || !s.journey || s.journey.mode !== "ride") return null;
  const j = s.journey as Record<string, unknown> & { stops?: RideServiceStop[] };
  const stops = Array.isArray(j.stops) ? j.stops : [];
  const alightSeq = typeof j.alightSeq === "number" ? j.alightSeq : (stops[stops.length - 1]?.seq ?? null);
  const alight = stops.find((x) => x.seq === alightSeq);
  const ride: Partial<RideState> & { tripId?: string } = {
    tripId: String(j.tripId ?? ""),
    serviceDate: (j.serviceDate as string | null) ?? null,
    route: (j.route as string) ?? null,
    dest: (j.dest as string) ?? null,
    alightSeq,
    tripEndMs: s.state?.etaMs ?? alight?.schedMs ?? null,
  };
  return ride.tripId ? { running: true, ride } : null;
}

/** #177: the web's view of the service's progress, reconciled on each event / resume. */
export interface RideProgress {
  tripId: string | null;
  passedSeq: number | null;
  etaMs: number | null;
  stopsRemaining: number | null;
  delayS: number | null;
  canceled: boolean;
  alertsFired: string[];
  updatedAt: number;
}

export const NO_PROGRESS: RideProgress = {
  tripId: null, passedSeq: null, etaMs: null, stopsRemaining: null, delayS: null, canceled: false, alertsFired: [], updatedAt: 0,
};

/**
 * #177 reducer: newer updates win; passed stops never move backwards within a trip; fired
 * alerts accumulate (so the web never re-fires one the service already did).
 */
export function reduceRideUpdate(prev: RideProgress, u: NativeRideUpdate): RideProgress {
  if (u.mode && u.mode !== "ride") return prev;
  const updatedAt = u.updatedAt ?? 0;
  const sameTrip = !u.tripId || u.tripId === prev.tripId;
  if (sameTrip && updatedAt && updatedAt < prev.updatedAt) return prev;
  const base = sameTrip ? prev : NO_PROGRESS;
  const passed = u.passedSeq ?? null;
  return {
    tripId: u.tripId ?? base.tripId,
    passedSeq: passed === null ? base.passedSeq : base.passedSeq === null ? passed : Math.max(base.passedSeq, passed),
    etaMs: u.etaMs ?? base.etaMs,
    stopsRemaining: u.stopsRemaining ?? base.stopsRemaining,
    delayS: u.delayS === undefined ? base.delayS : u.delayS,
    canceled: u.canceled ?? base.canceled,
    alertsFired: [...new Set([...base.alertsFired, ...(u.alertsFired ?? [])])],
    updatedAt: Math.max(updatedAt, base.updatedAt),
  };
}

/** #177: listen to the service's "rideUpdate" events. Returns the unsubscribe. */
export function subscribeRideUpdates(cb: (u: NativeRideUpdate) => void): () => void {
  if (!liveSupported()) return () => undefined;
  let handle: PluginListenerHandle | null = null;
  let gone = false;
  void LiveJourney.addListener("rideUpdate", cb).then((h) => {
    if (gone) void h.remove();
    else handle = h;
  }).catch(() => undefined);
  return () => {
    gone = true;
    if (handle) void handle.remove();
  };
}

// #186: notification permission flow. A rationale sheet comes before the system prompt at the
// first ride with an alert; once answered, a denied state is shown via the #169 banner instead.
export const NOTIF_RATIONALE_KEY = "notif-rationale-shown";
export const NOTIF_STATUS_KEY = "notif-status";
export const NOTIF_RATIONALE_TEXT =
  "Commuteer shows your ride in a notification and buzzes before your stop, even with the screen off. Allow notifications on the next screen.";

export type NotifStatus = "unknown" | "granted" | "denied";

export function notificationStatus(): NotifStatus {
  const s = load<string>(NOTIF_STATUS_KEY, "unknown");
  return s === "granted" || s === "denied" ? s : "unknown";
}

/** Show the rationale once, before the first ride that has an alert, on a native device. */
export function needsNotificationRationale(hasAlert: boolean, native = liveSupported()): boolean {
  return native && hasAlert && notificationStatus() === "unknown" && !load<boolean>(NOTIF_RATIONALE_KEY, false);
}

export function markNotificationRationaleShown(): void {
  save(NOTIF_RATIONALE_KEY, true);
}

/** Test helper: forget the last JSON sent. */
export function resetLiveForTests(): void {
  last = "";
}
