import type { IHealthStore } from '../storage/interfaces.js';
import type { HealthState } from '../types/index.js';

export class HealthTracker {
  private store: IHealthStore;
  private cooldown: { rateLimited: number; quotaExhausted: number };
  private jitter: number;

  constructor(
    store: IHealthStore,
    cooldown: { rateLimited: number; quotaExhausted: number },
    jitter: number
  ) {
    this.store = store;
    this.cooldown = cooldown;
    this.jitter = jitter;
  }

  private addJitter(ttlMs: number): number {
    return ttlMs + Math.floor(Math.random() * this.jitter);
  }

  async getHealth(keyId: string): Promise<HealthState | null> {
    return this.store.getHealth(keyId);
  }

  async getHealthBulk(keyIds: string[]): Promise<Map<string, HealthState | null>> {
    return this.store.getHealthBulk(keyIds);
  }

  async markRateLimited(keyId: string, retryAfterMs?: number): Promise<void> {
    const ttl = this.addJitter(retryAfterMs ?? this.cooldown.rateLimited);
    await this.store.setHealth(keyId, 'rate_limited', ttl);
  }

  async markQuotaExhausted(keyId: string): Promise<void> {
    const ttl = this.addJitter(this.cooldown.quotaExhausted);
    await this.store.setHealth(keyId, 'quota_exhausted', ttl);
  }

  async markInvalid(keyId: string): Promise<void> {
    // No TTL — permanent until manual reset
    await this.store.setHealth(keyId, 'invalid', 0);
  }

  async markCircuitOpen(keyId: string, cooldownMs: number): Promise<void> {
    const ttl = this.addJitter(cooldownMs);
    await this.store.setHealth(keyId, 'circuit_open', ttl);
  }

  async clearHealth(keyId: string): Promise<void> {
    await this.store.clearHealth(keyId);
  }

  /** Map HTTP status code to appropriate health action */
  async reportError(keyId: string, status: number, retryAfterMs?: number): Promise<void> {
    switch (status) {
      case 429:
        await this.markRateLimited(keyId, retryAfterMs);
        break;
      case 402:
      case 409:
        await this.markQuotaExhausted(keyId);
        break;
      case 401:
      case 403:
        await this.markInvalid(keyId);
        break;
      // Other errors (5xx, etc.) are handled by circuit breaker, not health tracker
    }
  }

  async reportSuccess(keyId: string): Promise<void> {
    await this.clearHealth(keyId);
  }
}
