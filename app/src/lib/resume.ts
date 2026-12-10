// Stale GPS recovery when the app comes back to the foreground (#035).
// After minutes in the background the last phone fix and radar are old: drop the fix,
// show "Locating…" instead of an old dot, ask for one fresh high-accuracy fix and
// refresh the radar at once instead of waiting for the next poll.
// `location.ts` (#153) reuses these helpers.

import type { LocationFix } from "./journey";

/** A phone fix older than this is not shown as "you are here". */
export const FIX_FRESH_MS = 45_000;
/** How long the one-shot resume fix may take. */
export const RESUME_FIX_TIMEOUT_MS = 10_000;

export function isFixFresh(fix: Pick<LocationFix, "timestamp"> | null | undefined, maxAgeMs = FIX_FRESH_MS, now = Date.now()): boolean {
  return !!fix && Number.isFinite(fix.timestamp) && now - fix.timestamp <= maxAgeMs;
}

/**
 * Call `cb(hiddenForMs)` every time the page goes from hidden to visible.
 * Returns an unsubscribe function.
 */
export function onResume(cb: (hiddenForMs: number) => void, doc: Document = document): () => void {
  let hiddenAt: number | null = doc.visibilityState === "hidden" ? Date.now() : null;
  const onChange = () => {
    if (doc.visibilityState === "hidden") {
      hiddenAt = Date.now();
    } else if (hiddenAt !== null) {
      const hiddenFor = Date.now() - hiddenAt;
      hiddenAt = null;
      cb(hiddenFor);
    }
  };
  doc.addEventListener("visibilitychange", onChange);
  return () => doc.removeEventListener("visibilitychange", onChange);
}

export interface ResumeDeps {
  /** The fix currently shown (may be stale). */
  getFix: () => LocationFix | null;
  setFix: (fix: LocationFix | null) => void;
  setLocating: (on: boolean) => void;
  /** One high-accuracy fix with the given timeout. */
  locate: (opts: { timeout: number; maximumAge: number; enableHighAccuracy: boolean }) => Promise<LocationFix>;
  /** Refresh live data (radar) now. */
  refresh?: () => void | Promise<void>;
}

/**
 * The resume routine: hide a stale fix, pulse "Locating…", refresh at once and
 * request one fresh fix (10 s timeout). Resolves to the new fix or null.
 */
export async function recoverOnResume(deps: ResumeDeps, now = Date.now()): Promise<LocationFix | null> {
  const fix = deps.getFix();
  const stale = !isFixFresh(fix, FIX_FRESH_MS, now);
  if (stale) {
    deps.setFix(null);
    deps.setLocating(true);
  }
  void deps.refresh?.();
  try {
    const fresh = await deps.locate({ timeout: RESUME_FIX_TIMEOUT_MS, maximumAge: 0, enableHighAccuracy: true });
    deps.setFix(fresh);
    return fresh;
  } catch {
    return null;
  } finally {
    deps.setLocating(false);
  }
}
