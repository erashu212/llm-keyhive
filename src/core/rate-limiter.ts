import type { ICounterStore } from '../storage/interfaces.js';
import { RateLimitExceeded } from '../errors/index.js';

export class RateLimiter {
  private store: ICounterStore;
  private namespace: string;
  private maxRequests: number;
  private windowMs: number;

  constructor(
    store: ICounterStore,
    namespace: string,
    config: { maxRequests: number; windowMs: number }
  ) {
    this.store = store;
    this.namespace = namespace;
    this.maxRequests = config.maxRequests;
    this.windowMs = config.windowMs;
  }

  /** Check and increment. Throws RateLimitExceeded if over limit. */
  async check(): Promise<void> {
    const bucket = Math.floor(Date.now() / this.windowMs);
    const windowKey = `${this.namespace}:${bucket}`;
    const count = await this.store.incrRateLimit(windowKey, this.windowMs);
    if (count > this.maxRequests) {
      throw new RateLimitExceeded(this.namespace, this.maxRequests, this.windowMs);
    }
  }
}
