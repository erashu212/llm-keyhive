import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HealthTracker } from '../src/core/health-tracker.js';

function createMockRedis() {
  const store = new Map<string, { value: string; ttl: number }>();
  return {
    getHealth: vi.fn(async (keyId: string) => {
      return store.get(keyId)?.value ?? null;
    }),
    getHealthBulk: vi.fn(async (keyIds: string[]) => {
      const map = new Map();
      for (const id of keyIds) {
        map.set(id, store.get(id)?.value ?? null);
      }
      return map;
    }),
    setHealth: vi.fn(async (keyId: string, state: string, ttlMs: number) => {
      store.set(keyId, { value: state, ttl: ttlMs });
    }),
    clearHealth: vi.fn(async (keyId: string) => {
      store.delete(keyId);
    }),
    _store: store,
  };
}

describe('HealthTracker', () => {
  let redis: ReturnType<typeof createMockRedis>;
  let tracker: HealthTracker;

  beforeEach(() => {
    redis = createMockRedis();
    tracker = new HealthTracker(
      redis as any,
      { rateLimited: 60_000, quotaExhausted: 3_600_000 },
      10_000 // jitter
    );
  });

  it('reports 429 as rate_limited with TTL + jitter', async () => {
    await tracker.reportError('key-1', 429);
    expect(redis.setHealth).toHaveBeenCalledWith('key-1', 'rate_limited', expect.any(Number));
    const ttl = redis.setHealth.mock.calls[0][2] as number;
    expect(ttl).toBeGreaterThanOrEqual(60_000);
    expect(ttl).toBeLessThanOrEqual(70_000);
  });

  it('reports 429 with custom retryAfter', async () => {
    await tracker.reportError('key-1', 429, 30_000);
    const ttl = redis.setHealth.mock.calls[0][2] as number;
    expect(ttl).toBeGreaterThanOrEqual(30_000);
    expect(ttl).toBeLessThanOrEqual(40_000);
  });

  it('reports 402 as quota_exhausted', async () => {
    await tracker.reportError('key-1', 402);
    expect(redis.setHealth).toHaveBeenCalledWith('key-1', 'quota_exhausted', expect.any(Number));
  });

  it('reports 409 as quota_exhausted', async () => {
    await tracker.reportError('key-1', 409);
    expect(redis.setHealth).toHaveBeenCalledWith('key-1', 'quota_exhausted', expect.any(Number));
  });

  it('reports 401 as invalid (permanent)', async () => {
    await tracker.reportError('key-1', 401);
    expect(redis.setHealth).toHaveBeenCalledWith('key-1', 'invalid', 0);
  });

  it('reports 403 as invalid (permanent)', async () => {
    await tracker.reportError('key-1', 403);
    expect(redis.setHealth).toHaveBeenCalledWith('key-1', 'invalid', 0);
  });

  it('does not set health for 500 errors (circuit breaker handles those)', async () => {
    await tracker.reportError('key-1', 500);
    expect(redis.setHealth).not.toHaveBeenCalled();
  });

  it('clears health on success', async () => {
    redis._store.set('key-1', { value: 'rate_limited', ttl: 60_000 });
    await tracker.reportSuccess('key-1');
    expect(redis.clearHealth).toHaveBeenCalledWith('key-1');
  });

  it('getHealthBulk returns map of health states', async () => {
    redis._store.set('key-1', { value: 'rate_limited', ttl: 60_000 });
    redis._store.set('key-3', { value: 'invalid', ttl: 0 });
    const result = await tracker.getHealthBulk(['key-1', 'key-2', 'key-3']);
    expect(result.get('key-1')).toBe('rate_limited');
    expect(result.get('key-2')).toBeNull();
    expect(result.get('key-3')).toBe('invalid');
  });
});
