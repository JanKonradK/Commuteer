// Small typed wrapper over localStorage, which persists inside the Android WebView.
//
// Storage v2 (#101):
// - a schema version (`storage:schema`) with ordered migrations, run once per launch;
// - namespaced keys (`nsKey("data", "bundle")` -> "data:bundle"). App settings keep their
//   bare v1 keys ("flags", "tab", ...) so nothing a user saved is lost;
// - a full quota (`QuotaExceededError`) evicts the regenerable caches, least valuable first
//   (weather, walk routes, Nominatim, tile index), and retries the write after each one.

export const STORAGE_SCHEMA_KEY = "storage:schema";
export const STORAGE_SCHEMA_VERSION = 2;

/** Key namespaces. `app` keeps the bare v1 key names. */
export type StorageNamespace = "app" | "cache" | "data" | "weather";

export function nsKey(ns: StorageNamespace, key: string): string {
  return ns === "app" ? key : `${ns}:${key}`;
}

/** Regenerable caches, in eviction order (first evicted first). */
export const EVICTABLE_CACHES: readonly { name: string; match: (key: string) => boolean }[] = [
  { name: "weather", match: (k) => k.startsWith("weather:") },
  { name: "walk-routes", match: (k) => k.startsWith("walk-routes-") },
  { name: "nominatim", match: (k) => k.startsWith("nominatim-") },
  { name: "tile-index", match: (k) => k === "tile-cache-index" },
];

/** Keys from older builds that nothing reads any more. */
const OBSOLETE_V1_KEYS = ["stations-v1", "stations-v2", "nominatim-v0", "walk-routes-v0", "weather"];

/** migrations[n] upgrades schema n -> n + 1. Each must be idempotent. */
export const MIGRATIONS: Record<number, (s: Storage) => void> = {
  1: (s) => {
    for (const k of OBSOLETE_V1_KEYS) s.removeItem(k);
  },
};

function store(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

let migratedFor: Storage | null = null;

/** Bring stored data up to the current schema. Returns the version found before migrating. */
export function migrateStorage(s: Storage | null = store()): number {
  if (!s) return STORAGE_SCHEMA_VERSION;
  let from = 1;
  try {
    const raw = s.getItem(STORAGE_SCHEMA_KEY);
    const n = raw === null ? 1 : Number(raw);
    from = Number.isInteger(n) && n >= 1 ? n : 1;
    for (let v = from; v < STORAGE_SCHEMA_VERSION; v++) MIGRATIONS[v]?.(s);
    if (from !== STORAGE_SCHEMA_VERSION) s.setItem(STORAGE_SCHEMA_KEY, String(STORAGE_SCHEMA_VERSION));
  } catch {
    // Unreadable storage: run with defaults.
  }
  migratedFor = s;
  return from;
}

function ensureMigrated(s: Storage): void {
  if (migratedFor !== s) migrateStorage(s);
}

export function isQuotaError(e: unknown): boolean {
  if (!e || typeof e !== "object") return false;
  const { name, code } = e as { name?: string; code?: number };
  return name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED" || code === 22 || code === 1014;
}

/** Remove every key of one evictable cache. Returns how many keys went. */
export function evictCache(name: string, s: Storage | null = store()): number {
  const cache = EVICTABLE_CACHES.find((c) => c.name === name);
  if (!s || !cache) return 0;
  const keys: string[] = [];
  for (let i = 0; i < s.length; i++) {
    const k = s.key(i);
    if (k !== null && cache.match(k)) keys.push(k);
  }
  for (const k of keys) s.removeItem(k);
  for (const fn of evictListeners) fn(name);
  return keys.length;
}

const evictListeners = new Set<(cache: string) => void>();
/** In-memory mirrors of an evicted cache can drop their copy too. */
export function onCacheEvicted(fn: (cache: string) => void): () => void {
  evictListeners.add(fn);
  return () => evictListeners.delete(fn);
}

/**
 * setItem that survives a full quota: on `QuotaExceededError`, evict the caches one by one
 * (in `EVICTABLE_CACHES` order) and retry after each. Returns whether the write landed.
 */
export function setItemWithEviction(key: string, value: string, s: Storage | null = store()): boolean {
  if (!s) return false;
  try {
    s.setItem(key, value);
    return true;
  } catch (e) {
    if (!isQuotaError(e)) return false;
  }
  for (const cache of EVICTABLE_CACHES) {
    if (cache.match(key)) continue; // never evict the cache being written to make room for itself
    if (evictCache(cache.name, s) === 0) continue;
    try {
      s.setItem(key, value);
      return true;
    } catch (e) {
      if (!isQuotaError(e)) return false;
    }
  }
  return false;
}

export function load<T>(key: string, fallback: T): T {
  const s = store();
  if (!s) return fallback;
  try {
    ensureMigrated(s);
    const raw = s.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

/** Persist `value` as JSON. Returns false when it could not be stored even after eviction. */
export function save(key: string, value: unknown): boolean {
  const s = store();
  if (!s) return false;
  try {
    ensureMigrated(s);
    return setItemWithEviction(key, JSON.stringify(value), s);
  } catch {
    // Unserialisable or unavailable: the app still works, it just won't remember.
    return false;
  }
}

export function remove(key: string): void {
  try {
    store()?.removeItem(key);
  } catch {
    // Storage unavailable: nothing to remove.
  }
}

/** Namespaced accessors, e.g. `namespaced("data").load("bundle-checked", 0)`. */
export function namespaced(ns: StorageNamespace) {
  return {
    key: (k: string) => nsKey(ns, k),
    load: <T>(k: string, fallback: T): T => load(nsKey(ns, k), fallback),
    save: (k: string, v: unknown): boolean => save(nsKey(ns, k), v),
    remove: (k: string): void => remove(nsKey(ns, k)),
  };
}

/** Test helper: forget that migrations ran. */
export function resetStorageMigration(): void {
  migratedFor = null;
}
