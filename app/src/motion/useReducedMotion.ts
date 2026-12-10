// Reduced motion (#233): the OS preference, OR the Settings override, OR `html.lowfx`
// (the low-effects mode a slow device gets, #252). Components re-render when any changes.
import { useSyncExternalStore } from "react";
import { load, save } from "../lib/storage";

export const REDUCED_MOTION_KEY = "reduced-motion";
const QUERY = "(prefers-reduced-motion: reduce)";

const listeners = new Set<() => void>();
let teardown: (() => void) | null = null;

function mediaReduce(): boolean {
  try {
    return typeof window !== "undefined" && !!window.matchMedia?.(QUERY).matches;
  } catch {
    return false;
  }
}

function lowFx(): boolean {
  return typeof document !== "undefined" && document.documentElement.classList.contains("lowfx");
}

/** The Settings override: `true` forces reduced motion on regardless of the OS. */
export function getReducedMotionOverride(): boolean {
  return load<boolean>(REDUCED_MOTION_KEY, false) === true;
}

export function setReducedMotionOverride(on: boolean): void {
  save(REDUCED_MOTION_KEY, on);
  notify();
}

/** Non-hook read for imperative code (springs, map layers). */
export function isReducedMotion(): boolean {
  return mediaReduce() || getReducedMotionOverride() || lowFx();
}

function notify(): void {
  for (const fn of [...listeners]) fn();
}

function bind(): () => void {
  const cleanups: (() => void)[] = [];
  if (typeof window !== "undefined" && window.matchMedia) {
    const mql = window.matchMedia(QUERY);
    const onChange = () => notify();
    if (mql.addEventListener) {
      mql.addEventListener("change", onChange);
      cleanups.push(() => mql.removeEventListener("change", onChange));
    } else {
      mql.addListener?.(onChange);
      cleanups.push(() => mql.removeListener?.(onChange));
    }
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === REDUCED_MOTION_KEY) notify();
    };
    window.addEventListener("storage", onStorage);
    cleanups.push(() => window.removeEventListener("storage", onStorage));
  }
  if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
    const mo = new MutationObserver(() => notify());
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    cleanups.push(() => mo.disconnect());
  }
  return () => cleanups.forEach((fn) => fn());
}

/** Subscribe to changes of any reduced-motion source. Returns the unsubscribe function. */
export function subscribeReducedMotion(fn: () => void): () => void {
  listeners.add(fn);
  if (!teardown) teardown = bind();
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0 && teardown) {
      teardown();
      teardown = null;
    }
  };
}

export function useReducedMotion(): boolean {
  return useSyncExternalStore(subscribeReducedMotion, isReducedMotion, () => false);
}
