interface CacheEntry<T> {
  value: T;
  expiresAt: number;
  staleUntil: number;
}

const DEFAULT_MAX_ENTRIES = 5000;

class MemoryTtlCache {
  private store = new Map<string, CacheEntry<unknown>>();
  private inFlight = new Map<string, Promise<unknown>>();
  private maxEntries: number;

  constructor(maxEntries = DEFAULT_MAX_ENTRIES) {
    this.maxEntries = maxEntries;
  }

  get<T>(key: string): T | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      return undefined;
    }
    // LRU promotion so hot entries (auth tokens, config, shared catalogs) stay warm
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value as T;
  }

  getStale<T>(key: string): { value: T; isFresh: boolean } | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    const now = Date.now();
    if (now > entry.staleUntil) {
      this.store.delete(key);
      return undefined;
    }
    this.store.delete(key);
    this.store.set(key, entry);
    return { value: entry.value as T, isFresh: now <= entry.expiresAt };
  }

  set<T>(key: string, value: T, ttlMs: number, staleTtlMs = 0): void {
    if (ttlMs <= 0) return;
    if (this.store.size >= this.maxEntries && !this.store.has(key)) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }
    const now = Date.now();
    this.store.set(key, {
      value,
      expiresAt: now + ttlMs,
      staleUntil: now + Math.max(ttlMs, staleTtlMs),
    });
  }

  invalidate(key: string): void {
    this.store.delete(key);
  }

  invalidatePrefix(prefix: string): void {
    for (const key of this.store.keys()) {
      if (key.startsWith(prefix)) {
        this.store.delete(key);
      }
    }
  }

  /**
   * Deduplicates concurrent misses so thundering herds only hit Supabase once.
   */
  async getOrSet<T>(
    key: string,
    ttlMs: number,
    fetcher: () => Promise<T>,
  ): Promise<T> {
    const cached = this.get<T>(key);
    if (cached !== undefined) {
      return cached;
    }
    const existing = this.inFlight.get(key) as Promise<T> | undefined;
    if (existing) {
      return existing;
    }
    const promise = fetcher()
      .then((value) => {
        this.set(key, value, ttlMs);
        return value;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });
    this.inFlight.set(key, promise);
    return promise;
  }

  /**
   * Serves cached value instantly while fresh; serves stale immediately and
   * revalidates in the background when between ttlMs and staleTtlMs.
   */
  async getOrSetStale<T>(
    key: string,
    ttlMs: number,
    staleTtlMs: number,
    fetcher: () => Promise<T>,
  ): Promise<T> {
    const hit = this.getStale<T>(key);
    if (hit) {
      if (!hit.isFresh && !this.inFlight.has(key)) {
        const bg = fetcher()
          .then((value) => {
            this.set(key, value, ttlMs, staleTtlMs);
            return value;
          })
          .catch(() => hit.value)
          .finally(() => {
            this.inFlight.delete(key);
          });
        this.inFlight.set(key, bg);
      }
      return hit.value;
    }

    const existing = this.inFlight.get(key) as Promise<T> | undefined;
    if (existing) {
      return existing;
    }
    const promise = fetcher()
      .then((value) => {
        this.set(key, value, ttlMs, staleTtlMs);
        return value;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });
    this.inFlight.set(key, promise);
    return promise;
  }
}

const globalForCache = globalThis as unknown as {
  __glennServerCache?: MemoryTtlCache;
};

export const serverCache =
  globalForCache.__glennServerCache ?? new MemoryTtlCache(DEFAULT_MAX_ENTRIES);

if (!globalForCache.__glennServerCache) {
  globalForCache.__glennServerCache = serverCache;
}
