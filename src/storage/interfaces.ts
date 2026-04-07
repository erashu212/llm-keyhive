import type { HealthState } from '../types/index.js';

/**
 * Health state storage — tracks per-key health with TTL-based expiry.
 * Implemented by both RedisStore (distributed) and MemoryStore (single-instance).
 */
export interface IHealthStore {
  getHealth(keyId: string): Promise<HealthState | null>;
  setHealth(keyId: string, state: HealthState, ttlMs: number): Promise<void>;
  clearHealth(keyId: string): Promise<void>;
  getHealthBulk(keyIds: string[]): Promise<Map<string, HealthState | null>>;
}

/**
 * Atomic counters + sliding windows — used by round-robin, circuit breaker, rate limiter.
 */
export interface ICounterStore {
  /** Atomic increment, returns new value */
  incrRoundRobin(provider: string): Promise<number>;

  /** Increment circuit breaker failure count within a time window */
  incrCircuitBreaker(keyId: string, windowMs: number): Promise<number>;
  getCircuitBreakerCount(keyId: string): Promise<number>;
  resetCircuitBreaker(keyId: string): Promise<void>;

  /** Increment rate limit counter within a time window */
  incrRateLimit(windowKey: string, windowMs: number): Promise<number>;
  getRateLimitCount(windowKey: string): Promise<number>;
}

/**
 * Usage tracking — for least-used routing strategy.
 */
export interface IUsageStore {
  /** Record a usage event for a key (adds to sliding window) */
  recordUsage(keyId: string): Promise<void>;
  /** Count usage events in the last 5 minutes */
  getUsageCount(keyId: string): Promise<number>;
  /** Bulk count for multiple keys */
  getUsageCountBulk(keyIds: string[]): Promise<Map<string, number>>;
}

/**
 * Combined store interface — RedisStore implements all three, MemoryStore implements all three.
 */
export interface IStore extends IHealthStore, ICounterStore, IUsageStore {
  disconnect(): Promise<void>;
}
