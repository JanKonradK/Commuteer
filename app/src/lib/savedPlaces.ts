// Saved places (#213) and recents (#214), persisted in localStorage.
//
// Presets TUS and Station are always offered; Home and Work are user-set slots; custom places
// carry an icon and a label. Recents keep the last 8 places and 5 routes, newest first.

import type { IconName } from "../icons";
import type { Place } from "./places";
import { load, save } from "./storage";

export type SavedSlot = "home" | "work" | "tus" | "station" | "custom";

export interface SavedPlace {
  id: string;
  slot: SavedSlot;
  label: string;
  icon: IconName;
  place: Place;
}

export interface RecentRoute {
  id: string;
  from: Place;
  to: Place;
  atMs: number;
}

export const SAVED_KEY = "saved-places-v1";
export const RECENT_PLACES_KEY = "recent-places-v1";
export const RECENT_ROUTES_KEY = "recent-routes-v1";
export const MAX_RECENT_PLACES = 8;
export const MAX_RECENT_ROUTES = 5;

export const PRESET_PLACES: readonly SavedPlace[] = [
  {
    id: "preset:tus",
    slot: "tus",
    label: "TUS",
    icon: "pin",
    place: { id: "poi:tus-east", name: "TUS Athlone (East Campus / AIT)", subtitle: "Dublin Road", kind: "poi", lat: 53.4188, lon: -7.9052 },
  },
  {
    id: "preset:station",
    slot: "station",
    label: "Station",
    icon: "train",
    place: {
      id: "poi:athlone-station",
      name: "Athlone Bus & Train Station",
      subtitle: "Rail & bus hub",
      kind: "station",
      lat: 53.4273,
      lon: -7.9368,
      stationCode: "ATLNE",
    },
  },
];

const SLOT_ICON: Record<SavedSlot, IconName> = { home: "commute", work: "pin", tus: "pin", station: "train", custom: "pin" };
const SLOT_LABEL: Record<Exclude<SavedSlot, "custom">, string> = { home: "Home", work: "Work", tus: "TUS", station: "Station" };

type Listener = () => void;
const listeners = new Set<Listener>();
const emit = () => listeners.forEach((l) => l());

export function subscribeSavedPlaces(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function userPlaces(): SavedPlace[] {
  const v = load<SavedPlace[]>(SAVED_KEY, []);
  return Array.isArray(v) ? v.filter((p) => p && p.place && typeof p.place.lat === "number") : [];
}

/** Home, Work, then presets (unless overridden), then custom places. */
export function savedPlaces(): SavedPlace[] {
  const user = userPlaces();
  const bySlot = (s: SavedSlot) => user.find((p) => p.slot === s);
  const out: SavedPlace[] = [];
  for (const slot of ["home", "work"] as const) {
    const p = bySlot(slot);
    if (p) out.push(p);
  }
  for (const preset of PRESET_PLACES) out.push(bySlot(preset.slot) ?? preset);
  out.push(...user.filter((p) => p.slot === "custom"));
  return out;
}

/** Save Home/Work/TUS/Station (replacing that slot) or add a custom place. */
export function savePlace(place: Place, slot: SavedSlot, opts: { label?: string; icon?: IconName } = {}): SavedPlace {
  const user = userPlaces();
  const label = opts.label?.trim() || (slot === "custom" ? place.name : SLOT_LABEL[slot]);
  const entry: SavedPlace = {
    id: slot === "custom" ? `custom:${place.id}` : `slot:${slot}`,
    slot,
    label,
    icon: opts.icon ?? SLOT_ICON[slot],
    place,
  };
  const rest = user.filter((p) => p.id !== entry.id && (slot === "custom" || p.slot !== slot));
  save(SAVED_KEY, [...rest, entry]);
  emit();
  return entry;
}

export function removeSavedPlace(id: string): void {
  save(
    SAVED_KEY,
    userPlaces().filter((p) => p.id !== id),
  );
  emit();
}

export function recentPlaces(): Place[] {
  const v = load<Place[]>(RECENT_PLACES_KEY, []);
  return Array.isArray(v) ? v.slice(0, MAX_RECENT_PLACES) : [];
}

/** Move `place` to the front of recents (deduplicated by id), keeping the last 8. */
export function addRecentPlace(place: Place): void {
  if (place.kind === "gps") return; // "My location" is not a place to remember
  const list = [place, ...recentPlaces().filter((p) => p.id !== place.id)].slice(0, MAX_RECENT_PLACES);
  save(RECENT_PLACES_KEY, list);
  emit();
}

export function recentRoutes(): RecentRoute[] {
  const v = load<RecentRoute[]>(RECENT_ROUTES_KEY, []);
  return Array.isArray(v) ? v.slice(0, MAX_RECENT_ROUTES) : [];
}

/** Remember a planned route (deduplicated by from/to), keeping the last 5. */
export function addRecentRoute(from: Place, to: Place, atMs = Date.now()): void {
  const id = `${from.id}>${to.id}`;
  const list = [{ id, from, to, atMs }, ...recentRoutes().filter((r) => r.id !== id)].slice(0, MAX_RECENT_ROUTES);
  save(RECENT_ROUTES_KEY, list);
  emit();
}

export function clearRecents(): void {
  save(RECENT_PLACES_KEY, []);
  save(RECENT_ROUTES_KEY, []);
  emit();
}
