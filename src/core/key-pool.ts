import type { PostgresStore } from '../storage/postgres.js';
import type { HealthTracker } from './health-tracker.js';
import type { KeyRouter } from './key-router.js';
import type { ApiKey, KeyhiveEventHandler } from '../types/index.js';
import { AllKeysExhausted, NoKeysConfigured } from '../errors/index.js';

export class KeyPool {
  private postgres: PostgresStore;
  private healthTracker: HealthTracker;
  private router: KeyRouter;
  private namespace: string;
  private onEvent: KeyhiveEventHandler;
  /** In-memory cache of keys, keyed by provider */
  private cache: Map<string, ApiKey[]> = new Map();
  private cacheLoadedAt: Map<string, number> = new Map();
  private cacheTtlMs = 30_000; // Refresh from Postgres every 30s

  constructor(
    postgres: PostgresStore,
    healthTracker: HealthTracker,
    router: KeyRouter,
    namespace: string,
    cacheTtlMs?: number,
    onEvent?: KeyhiveEventHandler
  ) {
    this.postgres = postgres;
    this.healthTracker = healthTracker;
    this.router = router;
    this.namespace = namespace;
    this.onEvent = onEvent ?? (() => {});
    if (cacheTtlMs !== undefined) this.cacheTtlMs = cacheTtlMs;
  }

  /** Get the next healthy key for a provider. Tries dedicated first, then global. */
  async getKey(provider: string): Promise<ApiKey> {
    const allKeys = await this.getKeysForProvider(provider);

    if (allKeys.length === 0) {
      throw new NoKeysConfigured(provider, this.namespace);
    }

    // Split into dedicated and global
    const dedicated = allKeys.filter((k) => !k.isGlobal);
    const global = allKeys.filter((k) => k.isGlobal);

    // Check health for all keys in one batch
    const allIds = allKeys.map((k) => k.id);
    const healthMap = await this.healthTracker.getHealthBulk(allIds);

    // Filter to healthy keys
    const healthyDedicated = dedicated.filter((k) => !healthMap.get(k.id));
    const healthyGlobal = global.filter((k) => !healthMap.get(k.id));

    // Try dedicated first
    if (healthyDedicated.length > 0) {
      return this.router.pick(healthyDedicated);
    }

    // Fallback to global
    if (healthyGlobal.length > 0) {
      return this.router.pick(healthyGlobal);
    }

    throw new AllKeysExhausted(provider, this.namespace);
  }

  /** Invalidate the cache so next getKey() refreshes from Postgres */
  invalidateCache(provider?: string): void {
    if (provider) {
      this.cache.delete(provider);
      this.cacheLoadedAt.delete(provider);
    } else {
      this.cache.clear();
      this.cacheLoadedAt.clear();
    }
  }

  private async getKeysForProvider(provider: string): Promise<ApiKey[]> {
    const loadedAt = this.cacheLoadedAt.get(provider);
    if (loadedAt && Date.now() - loadedAt < this.cacheTtlMs) {
      return this.cache.get(provider) ?? [];
    }

    const previousKeys = this.cache.get(provider);
    const keys = await this.postgres.loadKeys(provider);
    this.cache.set(provider, keys);
    this.cacheLoadedAt.set(provider, Date.now());

    // Detect keys that disappeared (likely expired) and emit events
    if (previousKeys) {
      const newIds = new Set(keys.map((k) => k.id));
      for (const prev of previousKeys) {
        if (!newIds.has(prev.id)) {
          this.onEvent({ type: 'key:expired', keyId: prev.id, provider });
        }
      }
    }

    return keys;
  }
}
