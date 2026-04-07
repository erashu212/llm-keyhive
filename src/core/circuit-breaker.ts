import type { ICounterStore } from '../storage/interfaces.js';
import type { HealthTracker } from './health-tracker.js';

export class CircuitBreaker {
  private store: ICounterStore;
  private healthTracker: HealthTracker;
  private threshold: number;
  private windowMs: number;
  private cooldownMs: number;

  constructor(
    store: ICounterStore,
    healthTracker: HealthTracker,
    config: { threshold: number; window: number; cooldown: number }
  ) {
    this.store = store;
    this.healthTracker = healthTracker;
    this.threshold = config.threshold;
    this.windowMs = config.window;
    this.cooldownMs = config.cooldown;
  }

  /**
   * Record a failure for a key. If failures exceed threshold within
   * the window, the circuit opens and the key is marked unhealthy.
   * Returns true if circuit just opened.
   */
  async recordFailure(keyId: string): Promise<boolean> {
    const count = await this.store.incrCircuitBreaker(keyId, this.windowMs);
    if (count >= this.threshold) {
      await this.healthTracker.markCircuitOpen(keyId, this.cooldownMs);
      await this.store.resetCircuitBreaker(keyId);
      return true;
    }
    return false;
  }

  /** Reset failure count on success */
  async recordSuccess(keyId: string): Promise<void> {
    await this.store.resetCircuitBreaker(keyId);
  }
}
