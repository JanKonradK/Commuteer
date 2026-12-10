// Shared location service with profiles (#153). One watch for the whole app; subscribers are
// ref-counted and each names a profile; the highest-priority active profile sets the accuracy
// and interval. Uses Capacitor Geolocation when present, else `navigator.geolocation`.
// Reuses the #035 resume helpers: a stale fix is dropped on resume and one fresh fix requested.
import type { LocationFix } from "./journey";
import { FIX_FRESH_MS, isFixFresh, onResume, RESUME_FIX_TIMEOUT_MS } from "./resume";

export type LocationProfile = "riding-near" | "riding" | "following" | "idle";

export interface ProfileSpec {
  enableHighAccuracy: boolean;
  intervalMs: number;
  priority: number;
}

export const PROFILES: Record<LocationProfile, ProfileSpec> = {
  "riding-near": { enableHighAccuracy: true, intervalMs: 5_000, priority: 4 },
  riding: { enableHighAccuracy: true, intervalMs: 15_000, priority: 3 },
  following: { enableHighAccuracy: false, intervalMs: 20_000, priority: 2 },
  idle: { enableHighAccuracy: false, intervalMs: 60_000, priority: 1 },
};

/** Profile for a ride given stops to the alight stop (#153: riding-near within 2 stops). */
export function rideProfile(stopsToAlight: number): LocationProfile {
  return stopsToAlight <= 2 ? "riding-near" : "riding";
}

export interface WatchOptions {
  enableHighAccuracy: boolean;
  timeout: number;
  maximumAge: number;
  /** Capacitor ≥ 6: minimum interval between updates (Android). */
  interval?: number;
}

/** The platform seam, swappable in tests. */
export interface GeoBackend {
  watch(opts: WatchOptions, cb: (fix: LocationFix | null, err?: unknown) => void): Promise<string | number> | string | number;
  clear(id: string | number): void | Promise<void>;
  once(opts: WatchOptions): Promise<LocationFix>;
}

type Pos = { coords: { latitude: number; longitude: number; accuracy: number }; timestamp: number };
const toFix = (p: Pos): LocationFix => ({
  latitude: p.coords.latitude,
  longitude: p.coords.longitude,
  accuracy: p.coords.accuracy,
  timestamp: p.timestamp,
});

interface CapGeo {
  watchPosition(o: WatchOptions, cb: (p: Pos | null, err?: unknown) => void): Promise<string>;
  clearWatch(o: { id: string }): Promise<void>;
  getCurrentPosition(o: WatchOptions): Promise<Pos>;
}

function capacitorGeo(): CapGeo | null {
  const g = globalThis as { Capacitor?: { isNativePlatform?: () => boolean; Plugins?: { Geolocation?: CapGeo } } };
  const cap = g.Capacitor;
  return cap?.isNativePlatform?.() && cap.Plugins?.Geolocation ? cap.Plugins.Geolocation : null;
}

export function defaultBackend(): GeoBackend {
  const cap = capacitorGeo();
  if (cap) {
    return {
      watch: (o, cb) => cap.watchPosition(o, (p, err) => cb(p ? toFix(p) : null, err)),
      clear: (id) => cap.clearWatch({ id: String(id) }),
      once: async (o) => toFix(await cap.getCurrentPosition(o)),
    };
  }
  const geo = typeof navigator !== "undefined" ? navigator.geolocation : undefined;
  return {
    watch: (o, cb) => (geo ? geo.watchPosition((p) => cb(toFix(p)), (e) => cb(null, e), o) : -1),
    clear: (id) => geo?.clearWatch(Number(id)),
    once: (o) =>
      new Promise((resolve, reject) => {
        if (!geo) return reject(new Error("Geolocation unavailable"));
        geo.getCurrentPosition((p) => resolve(toFix(p)), reject, o);
      }),
  };
}

export type FixListener = (fix: LocationFix) => void;

interface Sub {
  profile: LocationProfile;
  cb: FixListener;
}

let backend: GeoBackend | null = null;
const subs = new Set<Sub>();
let watchId: string | number | null = null;
/** Restarts run one after another so two quick profile changes never leave two watches. */
let chain: Promise<void> = Promise.resolve();
let activeProfile: LocationProfile | null = null;
let lastFix: LocationFix | null = null;
let lastDelivered = 0;
let stopResume: (() => void) | null = null;

const be = () => (backend ??= defaultBackend());

/** The highest-priority profile among `profiles`, or null when empty. */
export function pickProfile(profiles: Iterable<LocationProfile>): LocationProfile | null {
  let best: LocationProfile | null = null;
  for (const p of profiles) if (!best || PROFILES[p].priority > PROFILES[best].priority) best = p;
  return best;
}

export function currentProfile(): LocationProfile | null {
  return activeProfile;
}

export function lastKnownFix(maxAgeMs = FIX_FRESH_MS, now = Date.now()): LocationFix | null {
  return isFixFresh(lastFix, maxAgeMs, now) ? lastFix : null;
}

export function activeSubscriberCount(): number {
  return subs.size;
}

function deliver(fix: LocationFix): void {
  lastFix = fix;
  lastDelivered = Date.now();
  for (const s of [...subs]) s.cb(fix);
}

function onFix(fix: LocationFix | null): void {
  if (!fix || !activeProfile) return;
  // Throttle to the profile interval (web watchPosition ignores `interval`).
  const spec = PROFILES[activeProfile];
  if (lastDelivered && Date.now() - lastDelivered < spec.intervalMs * 0.8) {
    lastFix = fix;
    return;
  }
  deliver(fix);
}

async function stopWatch(): Promise<void> {
  if (watchId != null) {
    const id = watchId;
    watchId = null;
    await be().clear(id);
  }
}

function reconfigure(): void {
  const next = pickProfile([...subs].map((s) => s.profile));
  if (next === activeProfile) return;
  activeProfile = next;
  const restart = async () => {
    await stopWatch();
    const profile = activeProfile;
    if (!profile) return;
    const spec = PROFILES[profile];
    watchId = await be().watch(
      { enableHighAccuracy: spec.enableHighAccuracy, timeout: Math.max(10_000, spec.intervalMs * 2), maximumAge: spec.intervalMs, interval: spec.intervalMs },
      onFix,
    );
  };
  chain = chain.then(restart).catch(() => undefined);
  if (subs.size && !stopResume && typeof document !== "undefined") {
    stopResume = onResume(() => {
      if (isFixFresh(lastFix)) return;
      lastFix = null;
      be()
        .once({ enableHighAccuracy: true, timeout: RESUME_FIX_TIMEOUT_MS, maximumAge: 0 })
        .then(deliver)
        .catch(() => undefined);
    });
  } else if (!subs.size && stopResume) {
    stopResume();
    stopResume = null;
  }
}

/**
 * Subscribe to shared fixes under `profile`. The returned handle can change profile
 * (e.g. riding → riding-near at 2 stops from alight) and unsubscribes on `stop()`.
 */
export function subscribeLocation(profile: LocationProfile, cb: FixListener) {
  const sub: Sub = { profile, cb };
  subs.add(sub);
  reconfigure();
  const fresh = lastKnownFix();
  if (fresh) queueMicrotask(() => subs.has(sub) && cb(fresh));
  return {
    setProfile(p: LocationProfile) {
      sub.profile = p;
      reconfigure();
    },
    stop() {
      if (!subs.delete(sub)) return;
      reconfigure();
    },
  };
}

/** Resolves once pending watch restarts have settled. */
export function locationSettled(): Promise<void> {
  return chain;
}

/** Test helper: swap the backend and reset everything. */
export async function resetLocationForTests(b: GeoBackend | null = null): Promise<void> {
  subs.clear();
  await chain;
  await stopWatch();
  stopResume?.();
  stopResume = null;
  activeProfile = null;
  lastFix = null;
  lastDelivered = 0;
  backend = b;
}
