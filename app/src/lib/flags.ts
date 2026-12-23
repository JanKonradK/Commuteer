// Per-device feature flags for risky surfaces. Defaults are in DEFAULTS below; where one is off, the
// legacy path runs unless a flag is switched on in Settings › Labs.

import { useSyncExternalStore } from "react";
import { load, save } from "./storage";

export const FLAG_NAMES = ["raptor", "island", "rideFgsLocation", "liveUpdates", "dataBundle"] as const;
export type FlagName = (typeof FLAG_NAMES)[number];
export type Flags = Record<FlagName, boolean>;

export const FLAG_LABELS: Record<FlagName, string> = {
  raptor: "New journey planner",
  island: "Live activity island",
  rideFgsLocation: "Background location on a ride",
  liveUpdates: "Live update notifications",
  dataBundle: "Keep timetables up to date",
};

const KEY = "flags";
const DEFAULTS: Flags = {
  raptor: true,
  island: true,
  rideFgsLocation: true,
  liveUpdates: true,
  dataBundle: true,
};
const listeners = new Set<() => void>();
let snapshot: Flags | null = null;

function read(): Flags {
  const stored = load<Partial<Record<string, unknown>>>(KEY, {});
  const out = { ...DEFAULTS };
  for (const n of FLAG_NAMES) if (stored && typeof stored[n] === "boolean") out[n] = stored[n] as boolean;
  return out;
}

/** All flags, defaults merged with this device's overrides. Stable until a flag changes. */
export function getAllFlags(): Flags {
  snapshot ??= read();
  return snapshot;
}

export function getFlag(name: FlagName): boolean {
  return getAllFlags()[name];
}

function emit(next: Flags) {
  snapshot = next;
  for (const l of listeners) l();
}

export function setFlag(name: FlagName, value: boolean): void {
  const next = { ...getAllFlags(), [name]: value };
  const overrides = Object.fromEntries(FLAG_NAMES.filter((n) => next[n] !== DEFAULTS[n]).map((n) => [n, next[n]]));
  save(KEY, overrides);
  emit(next);
}

export function resetFlags(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Storage unavailable: nothing persisted to clear.
  }
  emit({ ...DEFAULTS });
}

export function subscribeFlags(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** React hook: re-renders when the flag changes. */
export function useFlag(name: FlagName): boolean {
  return useSyncExternalStore(subscribeFlags, () => getFlag(name), () => DEFAULTS[name]);
}

/** React hook: every flag, re-rendering on change. */
export function useAllFlags(): Flags {
  return useSyncExternalStore(subscribeFlags, getAllFlags, () => DEFAULTS);
}
