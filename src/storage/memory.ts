import type { HealthState } from '../types/index.js';
import type { IHealthStore, ICounterStore, IUsageStore, IStore } from './interfaces.js';

interface HealthEntry {
  state: HealthState;
  expiresAt: number;
}

interface CounterEntry {
  count: number;
  expiresAt: number;
}

class MemoryHealthStore implements IHealthStore {
  private health = new Map<string, HealthEntry>();

  async getHealth(keyId: string): Promise<HealthState | null> {
    const entry = this.health.get(keyId);
    if (!entry) return null;
    if (entry.expiresAt > 0 && Date.now() > entry.expiresAt) {
      this.health.delete(keyId);
      return null;
    }
    return entry.state;
  }

  async setHealth(keyId: string, state: HealthState, ttlMs: number): Promise<void> {
    this.health.set(keyId, { state, expiresAt: ttlMs > 0 ? Date.now() + ttlMs : 0 });
  }

  async clearHealth(keyId: string): Promise<void> {
    this.health.delete(keyId);
  }

  async getHealthBulk(keyIds: string[]): Promise<Map<string, HealthState | null>> {
    const map = new Map<string, HealthState | null>();
    const now = Date.now();
    for (const keyId of keyIds) {
      const entry = this.health.get(keyId);
      if (!entry) {
        map.set(keyId, null);
      } else if (entry.expiresAt > 0 && now > entry.expiresAt) {
        this.health.delete(keyId);
        map.set(keyId, null);
      } else {
        map.set(keyId, entry.state);
      }
    }
    return map;
  }

  clear(): void { this.health.clear(); }
}

class MemoryCounterStore implements ICounterStore {
  private counters = new Map<string, CounterEntry>();

  private getOrExpire(key: string): number {
    const entry = this.counters.get(key);
    if (!entry) return 0;
    if (entry.expiresAt > 0 && Date.now() > entry.expiresAt) {
      this.counters.delete(key);
      return 0;
    }
    return entry.count;
  }

  private incr(key: string, windowMs: number): number {
    const current = this.getOrExpire(key);
    const newCount = current + 1;
    this.counters.set(key, { count: newCount, expiresAt: windowMs > 0 ? Date.now() + windowMs : 0 });
    return newCount;
  }

  async incrRoundRobin(provider: string): Promise<number> {
    return this.incr(`rr:${provider}`, 0);
  }

  async incrCircuitBreaker(keyId: string, windowMs: number): Promise<number> {
    return this.incr(`cb:${keyId}`, windowMs);
  }

  async getCircuitBreakerCount(keyId: string): Promise<number> {
    return this.getOrExpire(`cb:${keyId}`);
  }

  async resetCircuitBreaker(keyId: string): Promise<void> {
    this.counters.delete(`cb:${keyId}`);
  }

  async incrRateLimit(windowKey: string, windowMs: number): Promise<number> {
    return this.incr(`rate:${windowKey}`, windowMs);
  }

  async getRateLimitCount(windowKey: string): Promise<number> {
    return this.getOrExpire(`rate:${windowKey}`);
  }

  clear(): void { this.counters.clear(); }
}

class MemoryUsageStore implements IUsageStore {
  private usage = new Map<string, number[]>();
  private static MAX_KEYS = 10_000;
  private static MAX_TIMESTAMPS_PER_KEY = 1_000;

  async recordUsage(keyId: string): Promise<void> {
    const timestamps = this.usage.get(keyId) ?? [];
    const now = Date.now();
    timestamps.push(now);
    const fiveMinAgo = now - 300_000;
    let filtered = timestamps.filter((t) => t > fiveMinAgo);
    // Cap per-key array to prevent unbounded growth under extreme load
    if (filtered.length > MemoryUsageStore.MAX_TIMESTAMPS_PER_KEY) {
      filtered = filtered.slice(-MemoryUsageStore.MAX_TIMESTAMPS_PER_KEY);
    }
    this.usage.set(keyId, filtered);
    // Evict oldest keys if map grows too large
    if (this.usage.size > MemoryUsageStore.MAX_KEYS) {
      const firstKey = this.usage.keys().next().value;
      if (firstKey !== undefined) this.usage.delete(firstKey);
    }
  }

  async getUsageCount(keyId: string): Promise<number> {
    const timestamps = this.usage.get(keyId) ?? [];
    const fiveMinAgo = Date.now() - 300_000;
    return timestamps.filter((t) => t > fiveMinAgo).length;
  }

  async getUsageCountBulk(keyIds: string[]): Promise<Map<string, number>> {
    const map = new Map<string, number>();
    const fiveMinAgo = Date.now() - 300_000;
    for (const keyId of keyIds) {
      const timestamps = this.usage.get(keyId) ?? [];
      map.set(keyId, timestamps.filter((t) => t > fiveMinAgo).length);
    }
    return map;
  }

  clear(): void { this.usage.clear(); }
}

/**
 * In-memory store — composes health, counter, and usage sub-stores.
 * Used when Redis is not provided (single-instance deployments).
 */
export class MemoryStore implements IStore {
  private healthStore = new MemoryHealthStore();
  private counterStore = new MemoryCounterStore();
  private usageStore = new MemoryUsageStore();

  // Delegate IHealthStore
  getHealth = this.healthStore.getHealth.bind(this.healthStore);
  setHealth = this.healthStore.setHealth.bind(this.healthStore);
  clearHealth = this.healthStore.clearHealth.bind(this.healthStore);
  getHealthBulk = this.healthStore.getHealthBulk.bind(this.healthStore);

  // Delegate ICounterStore
  incrRoundRobin = this.counterStore.incrRoundRobin.bind(this.counterStore);
  incrCircuitBreaker = this.counterStore.incrCircuitBreaker.bind(this.counterStore);
  getCircuitBreakerCount = this.counterStore.getCircuitBreakerCount.bind(this.counterStore);
  resetCircuitBreaker = this.counterStore.resetCircuitBreaker.bind(this.counterStore);
  incrRateLimit = this.counterStore.incrRateLimit.bind(this.counterStore);
  getRateLimitCount = this.counterStore.getRateLimitCount.bind(this.counterStore);

  // Delegate IUsageStore
  recordUsage = this.usageStore.recordUsage.bind(this.usageStore);
  getUsageCount = this.usageStore.getUsageCount.bind(this.usageStore);
  getUsageCountBulk = this.usageStore.getUsageCountBulk.bind(this.usageStore);

  async disconnect(): Promise<void> {
    this.healthStore.clear();
    this.counterStore.clear();
    this.usageStore.clear();
  }
}
