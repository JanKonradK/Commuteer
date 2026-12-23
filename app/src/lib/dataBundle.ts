// Versioned data bundle (#087) and remote bands/segments (#089).
//
// The `bus_live` Function URL serves `?data=manifest` -> `{pack, shapes, bands, segments, rail:
// {version, etag, bytes}}` and `?data=<part>&v=<version>` -> that part (gzip, immutable).
// Behind flag `dataBundle`, the app checks the manifest on launch, at most every 6 hours
// (TFI renumbers its trips every few days, and live buses are looked up by trip id),
// downloads only the parts whose version changed, stores them in IndexedDB (an in-memory
// store when IndexedDB is unavailable, e.g. unit tests), and swaps them in atomically: all
// changed parts become active together, and the pack is a new object so every per-pack
// WeakMap index (#006 `packIndex`) invalidates. Offline, or with the flag off, the bundled
// copies are used.

import { BUS_LIVE_URL, type BusPack, loadBundledPack, setPackOverride } from "./buses";
import { type BusBands, loadBundledBands, setBandsOverride } from "./busOdds";
import { getFlag } from "./flags";
import { isRailPack, loadBundledRail, type RailPack } from "./railTimetable";
import { packDay } from "./serviceClock";
import { isSegmentsTable, type SegmentsTable, setActiveSegments } from "./segments";
import { isShapesFile, type ShapesFile, setActiveShapes } from "./shapes";
import { namespaced } from "./storage";

export const DATA_PARTS = ["pack", "shapes", "bands", "segments", "rail"] as const;
export type DataPart = (typeof DATA_PARTS)[number];

export interface ManifestEntry {
  version: string;
  etag?: string;
  bytes?: number;
}
export type DataManifest = Partial<Record<DataPart, ManifestEntry>>;

export interface StoredPart {
  part: DataPart;
  version: string;
  etag?: string;
  storedAt: number;
  data: unknown;
}

export const CHECK_INTERVAL_MS = 6 * 3_600_000;
const CHECKED_KEY = "bundle-checked";
const MANIFEST_KEY = "bundle-manifest";
const ds = namespaced("data");

// ---- Store: IndexedDB, else memory --------------------------------------------------------

export interface BundleStore {
  get(part: DataPart): Promise<StoredPart | null>;
  /** Write several parts in one transaction (all or nothing). */
  putAll(parts: StoredPart[]): Promise<void>;
  clear(): Promise<void>;
}

export function memoryBundleStore(): BundleStore {
  const m = new Map<DataPart, StoredPart>();
  return {
    get: async (p) => m.get(p) ?? null,
    putAll: async (parts) => {
      for (const p of parts) m.set(p.part, p);
    },
    clear: async () => m.clear(),
  };
}

const DB_NAME = "commuteer-data";
const DB_STORE = "parts";

function idbAvailable(): boolean {
  try {
    return typeof indexedDB !== "undefined" && indexedDB !== null && typeof indexedDB.open === "function";
  } catch {
    return false;
  }
}

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export function indexedDbBundleStore(): BundleStore {
  let dbp: Promise<IDBDatabase> | null = null;
  const db = () =>
    (dbp ??= new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open(DB_NAME, 1);
      open.onupgradeneeded = () => {
        if (!open.result.objectStoreNames.contains(DB_STORE)) open.result.createObjectStore(DB_STORE, { keyPath: "part" });
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => {
        dbp = null;
        reject(open.error);
      };
    }));
  return {
    async get(part) {
      const d = await db();
      return ((await req(d.transaction(DB_STORE, "readonly").objectStore(DB_STORE).get(part))) as StoredPart | undefined) ?? null;
    },
    async putAll(parts) {
      const d = await db();
      await new Promise<void>((resolve, reject) => {
        const tx = d.transaction(DB_STORE, "readwrite");
        const os = tx.objectStore(DB_STORE);
        for (const p of parts) os.put(p);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    },
    async clear() {
      const d = await db();
      await req(d.transaction(DB_STORE, "readwrite").objectStore(DB_STORE).clear());
    },
  };
}

/** A store that tries IndexedDB and permanently falls back to memory if it fails. */
function defaultStore(): BundleStore {
  if (!idbAvailable()) return memoryBundleStore();
  const idb = indexedDbBundleStore();
  const mem = memoryBundleStore();
  let broken = false;
  const guard = async <T>(fn: (s: BundleStore) => Promise<T>): Promise<T> => {
    if (broken) return fn(mem);
    try {
      return await fn(idb);
    } catch {
      broken = true;
      return fn(mem);
    }
  };
  return {
    get: (p) => guard((s) => s.get(p)),
    putAll: (parts) => guard((s) => s.putAll(parts)),
    clear: () => guard((s) => s.clear()),
  };
}

let store: BundleStore | null = null;
const bundleStore = () => (store ??= defaultStore());

/** Tests (and a future native store) can inject their own. */
export function setBundleStore(s: BundleStore | null): void {
  store = s;
}

// ---- Validation ----------------------------------------------------------------------------

export function isBusPack(x: unknown): x is BusPack {
  const p = x as BusPack | null;
  return (
    !!p && typeof p === "object" && typeof p.format === "string" && p.format.startsWith("commuteer-bus-pack/") &&
    typeof p.start === "string" && Number.isFinite(p.days) && Array.isArray(p.stops) && Array.isArray(p.routes) &&
    Array.isArray(p.services) && Array.isArray(p.trips)
  );
}

export function isBusBands(x: unknown): x is BusBands {
  const b = x as BusBands | null;
  return (
    !!b && typeof b === "object" && typeof b.format === "string" && b.format.startsWith("commuteer-bus-bands/") &&
    Array.isArray(b.probs) && Array.isArray(b.buckets) && b.buckets.length > 0 && !!b.routes && typeof b.routes === "object"
  );
}

const VALIDATORS: Record<DataPart, (x: unknown) => boolean> = {
  pack: isBusPack,
  shapes: isShapesFile,
  bands: isBusBands,
  segments: isSegmentsTable,
  rail: isRailPack,
};

// ---- Active state + atomic swap ------------------------------------------------------------

interface ActiveState {
  versions: Partial<Record<DataPart, string>>;
  pack: BusPack | null;
  shapes: ShapesFile | null;
  bands: BusBands | null;
  segments: SegmentsTable | null;
  rail: RailPack | null;
}

let state: ActiveState = { versions: {}, pack: null, shapes: null, bands: null, segments: null, rail: null };
const listeners = new Set<(changed: DataPart[]) => void>();

/** Called after a swap with the parts that changed (e.g. MapView reloads its pack). */
export function subscribeDataBundle(fn: (changed: DataPart[]) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Versions of the parts currently active (for the About screen, #274). */
export function activeBundleVersions(): Partial<Record<DataPart, string>> {
  return { ...state.versions };
}

/** Pack end date as a day index, for "is the downloaded pack newer than the bundled one". */
const packEnd = (p: BusPack) => packDay("1970-01-01", p.start) + p.days;

/** Make `records` active in one step. Exported for tests. */
export async function applyParts(records: StoredPart[]): Promise<DataPart[]> {
  const next: ActiveState = { ...state, versions: { ...state.versions } };
  const changed: DataPart[] = [];
  for (const r of records) {
    if (!VALIDATORS[r.part](r.data)) continue;
    if (r.part === "pack") {
      // A stale download never replaces a bundled pack that runs longer.
      const bundled = await loadBundledPack().catch(() => null);
      const pack = r.data as BusPack;
      if (bundled && packEnd(bundled) > packEnd(pack)) continue;
      next.pack = { ...pack }; // a fresh object even for identical content: indexes rebuild
    } else if (r.part === "shapes") next.shapes = r.data as ShapesFile;
    else if (r.part === "bands") next.bands = r.data as BusBands;
    else if (r.part === "rail") {
      const bundled = await loadBundledRail().catch(() => null);
      if (bundled && packEnd(bundled) > packEnd(r.data as RailPack)) continue;
      next.rail = r.data as RailPack;
    }
    else next.segments = r.data as SegmentsTable;
    next.versions[r.part] = r.version;
    changed.push(r.part);
  }
  if (!changed.length) return changed;
  state = next;
  // All overrides flip together, synchronously: no reader sees a half-swapped bundle.
  if (changed.includes("pack")) setPackOverride(state.pack);
  if (changed.includes("bands")) setBandsOverride(state.bands);
  if (changed.includes("shapes")) setActiveShapes(state.shapes);
  if (changed.includes("segments")) setActiveSegments(state.segments);
  for (const fn of listeners) fn(changed);
  return changed;
}

/** Drop every downloaded part and return to the bundled copies. */
export async function resetDataBundle(opts: { clearStore?: boolean } = {}): Promise<void> {
  state = { versions: {}, pack: null, shapes: null, bands: null, segments: null, rail: null };
  hydrated = null;
  setPackOverride(null);
  setBandsOverride(null);
  setActiveShapes(null);
  setActiveSegments(null);
  if (opts.clearStore) await bundleStore().clear().catch(() => undefined);
}

let hydrated: Promise<void> | null = null;

/** Load stored parts into memory once (flag `dataBundle` on), so offline launches use them. */
export function hydrateDataBundle(): Promise<void> {
  hydrated ??= (async () => {
    if (!getFlag("dataBundle")) return;
    const recs = await Promise.all(DATA_PARTS.map((p) => bundleStore().get(p).catch(() => null)));
    await applyParts(recs.filter((r): r is StoredPart => !!r));
  })().catch(() => undefined);
  return hydrated;
}

// ---- Update check --------------------------------------------------------------------------

export interface BundleCheckResult {
  checked: boolean;
  /** Why no check ran: flag off, already checked today, or offline/HTTP error. */
  reason?: "flag-off" | "recent" | "offline" | "bad-manifest";
  updated: DataPart[];
}

export interface BundleCheckOptions {
  /** Ignore the 6-hour limit (and the flag). */
  force?: boolean;
  now?: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

async function getJson(f: typeof fetch, url: string, timeoutMs: number, etag?: string): Promise<{ status: number; body: unknown; etag: string | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await f(url, { signal: controller.signal, ...(etag ? { headers: { "If-None-Match": etag } } : {}) });
    if (res.status === 304) return { status: 304, body: null, etag: res.headers?.get?.("etag") ?? etag ?? null };
    if (!res.ok) return { status: res.status, body: null, etag: null };
    return { status: res.status, body: await res.json(), etag: res.headers?.get?.("etag") ?? null };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Check the manifest (at most every 6 hours unless `force`), download changed parts,
 * store them, and swap them in atomically.
 */
export async function checkDataBundleUpdate(opts: BundleCheckOptions = {}): Promise<BundleCheckResult> {
  const now = opts.now ?? Date.now();
  if (!opts.force && !getFlag("dataBundle")) return { checked: false, reason: "flag-off", updated: [] };
  await hydrateDataBundle();
  const last = ds.load<number>(CHECKED_KEY, 0);
  if (!opts.force && last > 0 && now - last < CHECK_INTERVAL_MS && now >= last) return { checked: false, reason: "recent", updated: [] };
  const f = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 20_000;
  try {
    const cachedManifest = ds.load<{ etag: string | null; manifest: DataManifest } | null>(MANIFEST_KEY, null);
    const m = await getJson(f, `${BUS_LIVE_URL}?data=manifest`, timeoutMs, cachedManifest?.etag ?? undefined);
    let manifest: DataManifest;
    if (m.status === 304 && cachedManifest) manifest = cachedManifest.manifest;
    else if (m.status === 200 && m.body && typeof m.body === "object") manifest = m.body as DataManifest;
    else return { checked: false, reason: "offline", updated: [] };

    const downloads: StoredPart[] = [];
    for (const part of DATA_PARTS) {
      const entry = manifest[part];
      if (!entry || typeof entry.version !== "string" || !entry.version) continue;
      if (state.versions[part] === entry.version) continue;
      const stored = await bundleStore().get(part).catch(() => null);
      if (stored?.version === entry.version) {
        downloads.push(stored); // stored earlier but not active (e.g. flag was off)
        continue;
      }
      const url = `${BUS_LIVE_URL}?data=${part}&v=${encodeURIComponent(entry.version)}`;
      const r = await getJson(f, url, timeoutMs).catch(() => null);
      if (!r || r.status !== 200 || !VALIDATORS[part](r.body)) continue;
      downloads.push({ part, version: entry.version, etag: entry.etag ?? r.etag ?? undefined, storedAt: now, data: r.body });
    }
    if (downloads.length) await bundleStore().putAll(downloads).catch(() => undefined);
    const updated = await applyParts(downloads);
    ds.save(CHECKED_KEY, now);
    ds.save(MANIFEST_KEY, { etag: m.etag, manifest });
    return { checked: true, updated };
  } catch {
    return { checked: false, reason: "offline", updated: [] };
  }
}

/** Launch hook: hydrate stored parts, then check for updates in the background. */
export async function initDataBundle(opts: BundleCheckOptions = {}): Promise<BundleCheckResult> {
  await hydrateDataBundle();
  return checkDataBundleUpdate(opts);
}

// ---- Loaders (#089, #106) ------------------------------------------------------------------

/** The active pack: downloaded when newer, else the bundled copy (always available offline). */
export async function loadActivePack(): Promise<BusPack> {
  await hydrateDataBundle();
  return state.pack ?? loadBundledPack();
}

/** Downloaded bands, else the bundled `bus-bands.json`. */
export async function loadBands(): Promise<BusBands> {
  await hydrateDataBundle();
  return state.bands ?? loadBundledBands();
}

/** Downloaded segment table, else null (no bundled copy ships with the app). */
export async function loadSegments(): Promise<SegmentsTable | null> {
  await hydrateDataBundle();
  return state.segments;
}

/** The active train timetable: downloaded, else the bundled `rail-pack.json`. */
export async function loadRail(): Promise<RailPack> {
  await hydrateDataBundle();
  return state.rail ?? loadBundledRail();
}

// The bundled shapes file is optional (it appears once `commuteer-buses pack` writes it);
// `import.meta.glob` resolves to {} when it is absent, so the build never breaks on it.
const bundledShapes = import.meta.glob<{ default: unknown }>("../data/bus-shapes.json");
let bundledShapesPromise: Promise<ShapesFile | null> | null = null;

/** Downloaded shapes, else the bundled `bus-shapes.json`, else null. Activates the result. */
export async function loadShapes(): Promise<ShapesFile | null> {
  await hydrateDataBundle();
  if (state.shapes) return state.shapes;
  bundledShapesPromise ??= (async () => {
    const load = Object.values(bundledShapes)[0];
    if (!load) return null;
    const mod = await load().catch(() => null);
    return mod && isShapesFile(mod.default) ? mod.default : null;
  })();
  const f = await bundledShapesPromise;
  if (f && !state.shapes) setActiveShapes(f);
  return state.shapes ?? f;
}

