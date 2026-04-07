import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RateLimiter } from '../src/core/rate-limiter.js';
import { RateLimitExceeded } from '../src/errors/index.js';

function createMockRedis() {
  const counters = new Map<string, number>();
  return {
    incrRateLimit: vi.fn(async (windowKey: string) => {
      const count = (counters.get(windowKey) ?? 0) + 1;
      counters.set(windowKey, count);
      return count;
    }),
    _counters: counters,
  };
}

describe('RateLimiter', () => {
  let redis: ReturnType<typeof createMockRedis>;

  beforeEach(() => {
    redis = createMockRedis();
  });

  it('allows requests under the limit', async () => {
    const limiter = new RateLimiter(redis as any, 'team-a', {
      maxRequests: 3,
      windowMs: 60_000,
    });

    await expect(limiter.check()).resolves.toBeUndefined();
    await expect(limiter.check()).resolves.toBeUndefined();
    await expect(limiter.check()).resolves.toBeUndefined();
  });

  it('throws RateLimitExceeded when over limit', async () => {
    const limiter = new RateLimiter(redis as any, 'team-a', {
      maxRequests: 2,
      windowMs: 60_000,
    });

    await limiter.check();
    await limiter.check();
    await expect(limiter.check()).rejects.toThrow(RateLimitExceeded);
  });

  it('includes namespace in error', async () => {
    const limiter = new RateLimiter(redis as any, 'team-alpha', {
      maxRequests: 1,
      windowMs: 60_000,
    });

    await limiter.check();
    try {
      await limiter.check();
      expect.fail('should have thrown');
    } catch (e: any) {
      expect(e).toBeInstanceOf(RateLimitExceeded);
      expect(e.namespace).toBe('team-alpha');
      expect(e.limit).toBe(1);
    }
  });
});
