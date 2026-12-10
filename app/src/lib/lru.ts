// A small bounded cache: least-recently-used entries are evicted past `max`.
// Optional `ttlMs` expires entries (for live data that should not be reused for long).

export class LruCache<K, V> {
  private map = new Map<K, { v: V; at: number }>();

  constructor(
    readonly max: number,
    readonly ttlMs = Infinity,
    private now: () => number = Date.now,
  ) {}

  get size(): number {
    return this.map.size;
  }

  has(key: K): boolean {
    return this.get(key) !== undefined;
  }

  get(key: K): V | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (this.now() - hit.at > this.ttlMs) {
      this.map.delete(key);
      return undefined;
    }
    // Refresh recency: Map iteration order is insertion order.
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.v;
  }

  set(key: K, v: V): this {
    this.map.delete(key);
    this.map.set(key, { v, at: this.now() });
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value as K;
      this.map.delete(oldest);
    }
    return this;
  }

  delete(key: K): boolean {
    return this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }
}
