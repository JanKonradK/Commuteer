// Viewed-tile cache (#120): tiles the user has actually seen at z ≥ 12 inside the Midlands bbox
// are kept in Cache Storage (25 MB LRU, honouring `max-age`) so the map works offline after one
// visit. No prefetch (OSM tile policy) and no service worker: a custom `createTile` fetches the
// tile, hands the image an object URL, and revokes it on `tileunload`/`tileabort`.
import type * as Leaflet from "leaflet";

export const TILE_CACHE_NAME = "commuteer-tiles-v1";
export const TILE_INDEX_KEY = "tile-cache-index";
export const TILE_CACHE_MAX_BYTES = 25 * 1024 * 1024;
export const TILE_CACHE_MIN_ZOOM = 12;
/** Used when a tile response carries no freshness headers. */
export const DEFAULT_TILE_TTL_MS = 7 * 24 * 3600 * 1000;

export interface Bbox {
  south: number;
  west: number;
  north: number;
  east: number;
}

/** Galway/Westport/Ballina in the west to Dublin in the east, Longford to the Shannon. */
export const MIDLANDS_BBOX: Bbox = { south: 52.85, west: -9.75, north: 54.35, east: -5.95 };

/** Geographic bounds of a slippy-map tile. */
export function tileBounds(z: number, x: number, y: number): Bbox {
  const n = 2 ** z;
  const lon = (tx: number) => (tx / n) * 360 - 180;
  const lat = (ty: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * ty) / n))) * 180) / Math.PI;
  return { west: lon(x), east: lon(x + 1), north: lat(y), south: lat(y + 1) };
}

export function shouldCacheTile(z: number, x: number, y: number, bbox: Bbox = MIDLANDS_BBOX): boolean {
  if (z < TILE_CACHE_MIN_ZOOM) return false;
  const b = tileBounds(z, x, y);
  return b.east > bbox.west && b.west < bbox.east && b.north > bbox.south && b.south < bbox.north;
}

/** Expiry time from `Cache-Control: max-age` (or `Expires`); `no-store` means do not cache. */
export function expiresAt(headers: Headers, now: number): number | null {
  const cc = headers.get("cache-control") ?? "";
  if (/\bno-store\b/i.test(cc)) return null;
  const m = /\bmax-age\s*=\s*(\d+)/i.exec(cc);
  if (m) return now + Number(m[1]) * 1000;
  const exp = headers.get("expires");
  const t = exp ? Date.parse(exp) : NaN;
  if (Number.isFinite(t)) return t;
  return now + DEFAULT_TILE_TTL_MS;
}

interface Entry {
  size: number;
  used: number;
  expires: number;
}

export interface IndexStore {
  load(): Record<string, Entry> | null;
  save(index: Record<string, Entry>): void;
}

const localIndexStore: IndexStore = {
  load() {
    try {
      const raw = localStorage.getItem(TILE_INDEX_KEY);
      return raw ? (JSON.parse(raw) as Record<string, Entry>) : null;
    } catch {
      return null;
    }
  },
  save(index) {
    try {
      localStorage.setItem(TILE_INDEX_KEY, JSON.stringify(index));
    } catch {
      // Storage full: the cache still works this session.
    }
  },
};

export interface TileCacheOptions {
  cacheStorage?: CacheStorage | null;
  fetchFn?: typeof fetch;
  now?: () => number;
  maxBytes?: number;
  indexStore?: IndexStore;
}

/** Cache Storage with an LRU byte budget. The index (size, last use, expiry) lives in storage. */
export class TileCache {
  private readonly storage: CacheStorage | null;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  readonly maxBytes: number;
  private readonly store: IndexStore;
  private index: Map<string, Entry>;
  private cache: Promise<Cache | null> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private resetPending: boolean;

  constructor(opts: TileCacheOptions = {}) {
    this.storage = opts.cacheStorage !== undefined ? opts.cacheStorage : typeof caches !== "undefined" ? caches : null;
    this.fetchFn = opts.fetchFn ?? ((...args) => fetch(...args));
    this.now = opts.now ?? Date.now;
    this.maxBytes = opts.maxBytes ?? TILE_CACHE_MAX_BYTES;
    this.store = opts.indexStore ?? localIndexStore;
    const saved = this.store.load();
    // No index means we cannot account for what the cache holds: start it afresh.
    this.resetPending = saved === null;
    this.index = new Map(Object.entries(saved ?? {}).sort((a, b) => a[1].used - b[1].used));
  }

  get supported(): boolean {
    return this.storage !== null;
  }

  get totalBytes(): number {
    let n = 0;
    for (const e of this.index.values()) n += e.size;
    return n;
  }

  get entries(): number {
    return this.index.size;
  }

  has(url: string): boolean {
    return this.index.has(url);
  }

  private open(): Promise<Cache | null> {
    if (!this.storage) return Promise.resolve(null);
    this.cache ??= (async () => {
      try {
        if (this.resetPending) {
          await this.storage!.delete(TILE_CACHE_NAME);
          this.resetPending = false;
        }
        return await this.storage!.open(TILE_CACHE_NAME);
      } catch {
        return null;
      }
    })();
    return this.cache;
  }

  /** The tile as a Blob: fresh cache hit, else network (cached when allowed), else stale copy. */
  async get(url: string, coords?: { x: number; y: number; z: number }): Promise<Blob> {
    const cacheable = !coords || shouldCacheTile(coords.z, coords.x, coords.y);
    const cache = cacheable ? await this.open() : null;
    let stale: Blob | null = null;
    if (cache) {
      const hit = await cache.match(url).catch(() => undefined);
      const entry = this.index.get(url);
      if (hit && entry) {
        const blob = await hit.blob();
        this.touch(url, entry);
        if (entry.expires > this.now()) return blob;
        stale = blob;
      } else if (entry) {
        this.index.delete(url);
        this.persist();
      }
    }
    let res: Response;
    try {
      res = await this.fetchFn(url, { mode: "cors", credentials: "omit", referrerPolicy: "strict-origin-when-cross-origin" });
      if (!res.ok) throw new Error(`Tile HTTP ${res.status}`);
    } catch (err) {
      if (stale) return stale;
      throw err;
    }
    const blob = await res.blob();
    if (cache) {
      const expires = expiresAt(res.headers, this.now());
      if (expires !== null) await this.put(cache, url, blob, expires, res.headers.get("content-type"));
    }
    return blob;
  }

  private touch(url: string, entry: Entry): void {
    entry.used = this.now();
    this.index.delete(url);
    this.index.set(url, entry);
    this.persist();
  }

  private async put(cache: Cache, url: string, blob: Blob, expires: number, type: string | null): Promise<void> {
    const size = blob.size;
    if (size > this.maxBytes) return;
    try {
      await cache.put(url, new Response(blob, { headers: { "content-type": type ?? blob.type ?? "image/png" } }));
    } catch {
      return; // Quota: skip caching this tile.
    }
    this.index.delete(url);
    this.index.set(url, { size, used: this.now(), expires });
    await this.evict(cache);
    this.persist();
  }

  /** Drop least-recently-used tiles until the budget fits. */
  private async evict(cache: Cache): Promise<void> {
    let total = this.totalBytes;
    for (const [url, e] of this.index) {
      if (total <= this.maxBytes) break;
      this.index.delete(url);
      total -= e.size;
      await cache.delete(url).catch(() => false);
    }
  }

  private persist(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.flush(), 500);
  }

  /** Write the index now (also called on page hide). */
  flush(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.store.save(Object.fromEntries(this.index));
  }
}

let shared: TileCache | null = null;
export function sharedTileCache(): TileCache {
  shared ??= new TileCache();
  return shared;
}

type TileImg = HTMLImageElement & { _blobUrl?: string; _aborted?: boolean };

function releaseTile(tile: TileImg): void {
  tile._aborted = true;
  if (tile._blobUrl) {
    URL.revokeObjectURL(tile._blobUrl);
    tile._blobUrl = undefined;
  }
}

/**
 * A `L.TileLayer` subclass whose cacheable tiles go through `TileCache`. Takes `L` so map code
 * can keep lazy-loading Leaflet.
 */
export function createCachedTileLayer(
  L: typeof Leaflet,
  url: string,
  options: Leaflet.TileLayerOptions,
  cache: TileCache = sharedTileCache(),
): Leaflet.TileLayer {
  class CachedTileLayer extends L.TileLayer {
    constructor() {
      super(url, options);
      this.on("tileunload", (e: Leaflet.TileEvent) => releaseTile(e.tile as TileImg));
      this.on("tileabort", (e: Leaflet.LeafletEvent) => releaseTile((e as Leaflet.TileEvent).tile as TileImg));
    }

    createTile(coords: Leaflet.Coords, done: Leaflet.DoneCallback): HTMLElement {
      if (!cache.supported || !shouldCacheTile(coords.z, coords.x, coords.y)) return super.createTile(coords, done);
      const tile = document.createElement("img") as TileImg;
      tile.alt = "";
      tile.setAttribute("role", "presentation");
      const src = this.getTileUrl(coords);
      cache.get(src, coords).then(
        (blob) => {
          if (tile._aborted) return;
          tile._blobUrl = URL.createObjectURL(blob);
          tile.onload = () => done(undefined, tile);
          tile.onerror = () => done(new Error(`Tile decode failed: ${src}`), tile);
          tile.src = tile._blobUrl;
        },
        (err: unknown) => {
          if (!tile._aborted) done(err instanceof Error ? err : new Error(String(err)), tile);
        },
      );
      return tile;
    }
  }
  return new CachedTileLayer();
}
