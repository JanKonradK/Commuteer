// #101 Storage v2: schema version + migrations, namespaced keys, quota eviction.
import {
  EVICTABLE_CACHES,
  evictCache,
  isQuotaError,
  load,
  migrateStorage,
  namespaced,
  nsKey,
  onCacheEvicted,
  resetStorageMigration,
  save,
  STORAGE_SCHEMA_KEY,
  STORAGE_SCHEMA_VERSION,
} from "../src/lib/storage";

beforeEach(() => {
  localStorage.clear();
  resetStorageMigration();
});
const spies: { mockRestore(): void }[] = [];
afterEach(() => {
  while (spies.length) spies.pop()!.mockRestore();
  vi.restoreAllMocks();
});

const quota = () => Object.assign(new Error("full"), { name: "QuotaExceededError" });

/** Simulate a quota: writes fail while total stored chars exceed `limit`. */
function limitStorage(limit: number) {
  const ls = localStorage;
  const real = ls.setItem.bind(ls);
  const spy = vi.spyOn(ls, "setItem");
  spies.push(spy);
  return spy.mockImplementation((k: string, v: string) => {
    let used = 0;
    for (let i = 0; i < ls.length; i++) {
      const key = ls.key(i)!;
      if (key !== k) used += key.length + (ls.getItem(key)?.length ?? 0);
    }
    if (used + k.length + v.length > limit) throw quota();
    real(k, v);
  });
}

describe("#101 storage v2", () => {
  it("migrates a v1 store once and records the schema version", () => {
    localStorage.setItem("stations-v2", "[]");
    localStorage.setItem("flags", JSON.stringify({ glass: true }));
    expect(migrateStorage()).toBe(1);
    expect(localStorage.getItem(STORAGE_SCHEMA_KEY)).toBe(String(STORAGE_SCHEMA_VERSION));
    expect(localStorage.getItem("stations-v2")).toBeNull(); // obsolete cache dropped
    expect(load("flags", {})).toEqual({ glass: true }); // settings kept under their v1 keys
    expect(migrateStorage()).toBe(STORAGE_SCHEMA_VERSION);
  });

  it("migrates lazily on first load/save", () => {
    localStorage.setItem("stations-v1", "[]");
    save("tab", "map");
    expect(localStorage.getItem("stations-v1")).toBeNull();
    expect(localStorage.getItem(STORAGE_SCHEMA_KEY)).toBe("2");
  });

  it("namespaces keys; the app namespace keeps bare v1 names", () => {
    expect(nsKey("app", "tab")).toBe("tab");
    expect(nsKey("data", "bundle-checked")).toBe("data:bundle-checked");
    const data = namespaced("data");
    data.save("x", 3);
    expect(localStorage.getItem("data:x")).toBe("3");
    expect(data.load("x", 0)).toBe(3);
    data.remove("x");
    expect(data.load("x", 0)).toBe(0);
  });

  it("recognises quota errors across engines", () => {
    expect(isQuotaError(quota())).toBe(true);
    expect(isQuotaError({ name: "NS_ERROR_DOM_QUOTA_REACHED" })).toBe(true);
    expect(isQuotaError({ code: 22 })).toBe(true);
    expect(isQuotaError(new Error("other"))).toBe(false);
  });

  it("on QuotaExceededError evicts caches in order (weather first) and retries the write", () => {
    migrateStorage();
    localStorage.setItem("weather:53.42,-7.94", "x".repeat(400));
    localStorage.setItem("weather:index", '["weather:53.42,-7.94"]');
    localStorage.setItem("walk-routes-v1", "y".repeat(400));
    localStorage.setItem("nominatim-v1", "z".repeat(400));
    localStorage.setItem("tile-cache-index", "t".repeat(100));
    const evicted: string[] = [];
    const off = onCacheEvicted((c) => evicted.push(c));
    limitStorage(1500);
    expect(save("active-journey", { big: "j".repeat(300) })).toBe(true);
    off();
    expect(evicted).toEqual(["weather"]); // enough room after the first cache
    expect(localStorage.getItem("weather:53.42,-7.94")).toBeNull();
    expect(localStorage.getItem("weather:index")).toBeNull();
    expect(localStorage.getItem("walk-routes-v1")).not.toBeNull();
    expect(load<{ big: string }>("active-journey", { big: "" }).big).toHaveLength(300);
  });

  it("keeps evicting down the list until the write fits", () => {
    migrateStorage();
    localStorage.setItem("weather:1,1", "x".repeat(300));
    localStorage.setItem("walk-routes-v1", "y".repeat(300));
    localStorage.setItem("nominatim-v1", "z".repeat(300));
    limitStorage(1000);
    expect(save("commute", "c".repeat(600))).toBe(true);
    expect(localStorage.getItem("weather:1,1")).toBeNull();
    expect(localStorage.getItem("walk-routes-v1")).toBeNull();
    expect(localStorage.getItem("nominatim-v1")).not.toBeNull();
  });

  it("gives up (returns false) when nothing evictable is left, without throwing", () => {
    migrateStorage();
    limitStorage(50);
    expect(save("commute", "c".repeat(600))).toBe(false);
    expect(load("commute", "fallback")).toBe("fallback");
  });

  it("never evicts the cache it is writing to", () => {
    migrateStorage();
    localStorage.setItem("weather:index", "[]");
    limitStorage(10);
    expect(save("weather:2,2", "w".repeat(100))).toBe(false);
    expect(localStorage.getItem("weather:index")).toBe("[]");
  });

  it("evictCache removes one cache by name", () => {
    localStorage.setItem("nominatim-v1", "[]");
    localStorage.setItem("flags", "{}");
    expect(EVICTABLE_CACHES.map((c) => c.name)).toEqual(["weather", "walk-routes", "nominatim", "tile-index"]);
    expect(evictCache("nominatim")).toBe(1);
    expect(localStorage.getItem("flags")).toBe("{}");
  });
});
