import Redis from 'ioredis';
import type { HealthState } from '../types/index.js';
import type { IHealthStore, ICounterStore, IUsageStore, IStore } from './interfaces.js';

class RedisHealthStore implements IHealthStore {
  constructor(private client: Redis, private keyFn: (...parts: string[]) => string) {}

  async getHealth(keyId: string): Promise<HealthState | null> {
    const val = await this.client.get(this.keyFn('health', keyId));
    return val as HealthState | null;
  }

  async setHealth(keyId: string, state: HealthState, ttlMs: number): Promise<void> {
    if (ttlMs > 0) {
      await this.client.set(this.keyFn('health', keyId), state, 'PX', ttlMs);
    } else {
      await this.client.set(this.keyFn('health', keyId), state);
    }
  }

  async clearHealth(keyId: string): Promise<void> {
    await this.client.del(this.keyFn('health', keyId));
  }

  async getHealthBulk(keyIds: string[]): Promise<Map<string, HealthState | null>> {
    if (keyIds.length === 0) return new Map();
    const pipeline = this.client.pipeline();
    for (const keyId of keyIds) {
      pipeline.get(this.keyFn('health', keyId));
    }
    const results = await pipeline.exec();
    const map = new Map<string, HealthState | null>();
    if (results) {
      for (let i = 0; i < keyIds.length; i++) {
        const [err, val] = results[i];
        map.set(keyIds[i], err ? null : (val as HealthState | null));
      }
    }
    return map;
  }
}

class RedisCounterStore implements ICounterStore {
  constructor(private client: Redis, private keyFn: (...parts: string[]) => string) {}

  async incrRoundRobin(provider: string): Promise<number> {
    return this.client.incr(this.keyFn('rr', provider));
  }

  async incrCircuitBreaker(keyId: string, windowMs: number): Promise<number> {
    const k = this.keyFn('cb', keyId);
    const pipeline = this.client.pipeline();
    pipeline.incr(k);
    pipeline.pexpire(k, windowMs);
    const results = await pipeline.exec();
    if (results?.[0]) {
      const [err, val] = results[0];
      if (!err) return val as number;
    }
    return 1;
  }

  async getCircuitBreakerCount(keyId: string): Promise<number> {
    const val = await this.client.get(this.keyFn('cb', keyId));
    return val ? parseInt(val, 10) : 0;
  }

  async resetCircuitBreaker(keyId: string): Promise<void> {
    await this.client.del(this.keyFn('cb', keyId));
  }

  async incrRateLimit(windowKey: string, windowMs: number): Promise<number> {
    const k = this.keyFn('rate', windowKey);
    const pipeline = this.client.pipeline();
    pipeline.incr(k);
    pipeline.pexpire(k, windowMs);
    const results = await pipeline.exec();
    if (results?.[0]) {
      const [err, val] = results[0];
      if (!err) return val as number;
    }
    return 1;
  }

  async getRateLimitCount(windowKey: string): Promise<number> {
    const val = await this.client.get(this.keyFn('rate', windowKey));
    return val ? parseInt(val, 10) : 0;
  }
}

class RedisUsageStore implements IUsageStore {
  constructor(private client: Redis, private keyFn: (...parts: string[]) => string) {}

  async recordUsage(keyId: string): Promise<void> {
    const now = Date.now();
    const k = this.keyFn('usage', keyId);
    const pipeline = this.client.pipeline();
    pipeline.zadd(k, now.toString(), `${now}`);
    pipeline.zremrangebyscore(k, '-inf', (now - 300_000).toString());
    await pipeline.exec();
  }

  async getUsageCount(keyId: string): Promise<number> {
    const now = Date.now();
    return this.client.zcount(this.keyFn('usage', keyId), (now - 300_000).toString(), '+inf');
  }

  async getUsageCountBulk(keyIds: string[]): Promise<Map<string, number>> {
    if (keyIds.length === 0) return new Map();
    const now = Date.now();
    const fiveMinAgo = (now - 300_000).toString();
    const pipeline = this.client.pipeline();
    for (const keyId of keyIds) {
      pipeline.zcount(this.keyFn('usage', keyId), fiveMinAgo, '+inf');
    }
    const results = await pipeline.exec();
    const map = new Map<string, number>();
    if (results) {
      for (let i = 0; i < keyIds.length; i++) {
        const [err, val] = results[i];
        map.set(keyIds[i], err ? 0 : (val as number));
      }
    }
    return map;
  }
}

/**
 * Redis-backed store — composes health, counter, and usage sub-stores.
 * Used for distributed, multi-instance deployments.
 */
export class RedisStore implements IStore {
  private client: Redis;
  private healthStore: RedisHealthStore;
  private counterStore: RedisCounterStore;
  private usageStore: RedisUsageStore;

  constructor(url: string, namespace: string) {
    this.client = new Redis(url, { maxRetriesPerRequest: 3 });
    const keyFn = (...parts: string[]) => `keyhive:${namespace}:${parts.join(':')}`;
    this.healthStore = new RedisHealthStore(this.client, keyFn);
    this.counterStore = new RedisCounterStore(this.client, keyFn);
    this.usageStore = new RedisUsageStore(this.client, keyFn);
  }

  // Delegate IHealthStore
  getHealth = (...args: Parameters<IHealthStore['getHealth']>) => this.healthStore.getHealth(...args);
  setHealth = (...args: Parameters<IHealthStore['setHealth']>) => this.healthStore.setHealth(...args);
  clearHealth = (...args: Parameters<IHealthStore['clearHealth']>) => this.healthStore.clearHealth(...args);
  getHealthBulk = (...args: Parameters<IHealthStore['getHealthBulk']>) => this.healthStore.getHealthBulk(...args);

  // Delegate ICounterStore
  incrRoundRobin = (...args: Parameters<ICounterStore['incrRoundRobin']>) => this.counterStore.incrRoundRobin(...args);
  incrCircuitBreaker = (...args: Parameters<ICounterStore['incrCircuitBreaker']>) => this.counterStore.incrCircuitBreaker(...args);
  getCircuitBreakerCount = (...args: Parameters<ICounterStore['getCircuitBreakerCount']>) => this.counterStore.getCircuitBreakerCount(...args);
  resetCircuitBreaker = (...args: Parameters<ICounterStore['resetCircuitBreaker']>) => this.counterStore.resetCircuitBreaker(...args);
  incrRateLimit = (...args: Parameters<ICounterStore['incrRateLimit']>) => this.counterStore.incrRateLimit(...args);
  getRateLimitCount = (...args: Parameters<ICounterStore['getRateLimitCount']>) => this.counterStore.getRateLimitCount(...args);

  // Delegate IUsageStore
  recordUsage = (...args: Parameters<IUsageStore['recordUsage']>) => this.usageStore.recordUsage(...args);
  getUsageCount = (...args: Parameters<IUsageStore['getUsageCount']>) => this.usageStore.getUsageCount(...args);
  getUsageCountBulk = (...args: Parameters<IUsageStore['getUsageCountBulk']>) => this.usageStore.getUsageCountBulk(...args);

  async disconnect(): Promise<void> {
    await this.client.quit();
  }
}
