import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CircuitBreaker } from '../src/core/circuit-breaker.js';

function createMockRedis() {
  const counters = new Map<string, number>();
  return {
    incrCircuitBreaker: vi.fn(async (keyId: string) => {
      const count = (counters.get(keyId) ?? 0) + 1;
      counters.set(keyId, count);
      return count;
    }),
    resetCircuitBreaker: vi.fn(async (keyId: string) => {
      counters.delete(keyId);
    }),
    _counters: counters,
  };
}

function createMockHealthTracker() {
  return {
    markCircuitOpen: vi.fn(async () => {}),
  };
}

describe('CircuitBreaker', () => {
  let redis: ReturnType<typeof createMockRedis>;
  let health: ReturnType<typeof createMockHealthTracker>;
  let breaker: CircuitBreaker;

  beforeEach(() => {
    redis = createMockRedis();
    health = createMockHealthTracker();
    breaker = new CircuitBreaker(redis as any, health as any, {
      threshold: 5,
      window: 30_000,
      cooldown: 120_000,
    });
  });

  it('does not open circuit below threshold', async () => {
    for (let i = 0; i < 4; i++) {
      const opened = await breaker.recordFailure('key-1');
      expect(opened).toBe(false);
    }
    expect(health.markCircuitOpen).not.toHaveBeenCalled();
  });

  it('opens circuit at threshold', async () => {
    for (let i = 0; i < 4; i++) {
      await breaker.recordFailure('key-1');
    }
    const opened = await breaker.recordFailure('key-1');
    expect(opened).toBe(true);
    expect(health.markCircuitOpen).toHaveBeenCalledWith('key-1', 120_000);
  });

  it('resets counter after circuit opens', async () => {
    for (let i = 0; i < 5; i++) {
      await breaker.recordFailure('key-1');
    }
    expect(redis.resetCircuitBreaker).toHaveBeenCalledWith('key-1');
  });

  it('resets counter on success', async () => {
    await breaker.recordFailure('key-1');
    await breaker.recordFailure('key-1');
    await breaker.recordSuccess('key-1');
    expect(redis.resetCircuitBreaker).toHaveBeenCalledWith('key-1');
  });

  it('tracks keys independently', async () => {
    for (let i = 0; i < 4; i++) {
      await breaker.recordFailure('key-1');
    }
    for (let i = 0; i < 2; i++) {
      await breaker.recordFailure('key-2');
    }
    // key-1 at 4 failures, key-2 at 2 — neither at threshold yet
    expect(health.markCircuitOpen).not.toHaveBeenCalled();

    // One more for key-1 trips it
    await breaker.recordFailure('key-1');
    expect(health.markCircuitOpen).toHaveBeenCalledTimes(1);
    expect(health.markCircuitOpen).toHaveBeenCalledWith('key-1', 120_000);
  });
});
