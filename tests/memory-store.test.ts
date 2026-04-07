import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MemoryStore } from '../src/storage/memory.js';

describe('MemoryStore', () => {
  let store: MemoryStore;

  beforeEach(() => {
    store = new MemoryStore();
  });

  describe('health', () => {
    it('returns null for unknown key', async () => {
      expect(await store.getHealth('unknown')).toBeNull();
    });

    it('sets and gets health state', async () => {
      await store.setHealth('key-1', 'rate_limited', 60_000);
      expect(await store.getHealth('key-1')).toBe('rate_limited');
    });

    it('expires health after TTL', async () => {
      await store.setHealth('key-1', 'rate_limited', 50);
      expect(await store.getHealth('key-1')).toBe('rate_limited');

      await new Promise((r) => setTimeout(r, 60));
      expect(await store.getHealth('key-1')).toBeNull();
    });

    it('permanent state (TTL=0) never expires', async () => {
      await store.setHealth('key-1', 'invalid', 0);
      expect(await store.getHealth('key-1')).toBe('invalid');
    });

    it('clears health', async () => {
      await store.setHealth('key-1', 'rate_limited', 60_000);
      await store.clearHealth('key-1');
      expect(await store.getHealth('key-1')).toBeNull();
    });

    it('bulk get returns map', async () => {
      await store.setHealth('k1', 'rate_limited', 60_000);
      await store.setHealth('k3', 'invalid', 0);
      const map = await store.getHealthBulk(['k1', 'k2', 'k3']);
      expect(map.get('k1')).toBe('rate_limited');
      expect(map.get('k2')).toBeNull();
      expect(map.get('k3')).toBe('invalid');
    });
  });

  describe('counters', () => {
    it('round-robin increments atomically', async () => {
      expect(await store.incrRoundRobin('openai')).toBe(1);
      expect(await store.incrRoundRobin('openai')).toBe(2);
      expect(await store.incrRoundRobin('openai')).toBe(3);
    });

    it('circuit breaker tracks failures', async () => {
      expect(await store.incrCircuitBreaker('k1', 60_000)).toBe(1);
      expect(await store.incrCircuitBreaker('k1', 60_000)).toBe(2);
      expect(await store.getCircuitBreakerCount('k1')).toBe(2);
    });

    it('circuit breaker resets', async () => {
      await store.incrCircuitBreaker('k1', 60_000);
      await store.resetCircuitBreaker('k1');
      expect(await store.getCircuitBreakerCount('k1')).toBe(0);
    });

    it('rate limit increments and expires', async () => {
      expect(await store.incrRateLimit('team:0', 50)).toBe(1);
      expect(await store.incrRateLimit('team:0', 50)).toBe(2);

      await new Promise((r) => setTimeout(r, 60));
      expect(await store.incrRateLimit('team:0', 50)).toBe(1); // reset
    });
  });

  describe('usage', () => {
    it('records and counts usage', async () => {
      await store.recordUsage('k1');
      await store.recordUsage('k1');
      await store.recordUsage('k1');
      expect(await store.getUsageCount('k1')).toBe(3);
    });

    it('bulk count works', async () => {
      await store.recordUsage('k1');
      await store.recordUsage('k2');
      await store.recordUsage('k2');
      const map = await store.getUsageCountBulk(['k1', 'k2', 'k3']);
      expect(map.get('k1')).toBe(1);
      expect(map.get('k2')).toBe(2);
      expect(map.get('k3')).toBe(0);
    });
  });

  describe('disconnect', () => {
    it('clears all state', async () => {
      await store.setHealth('k1', 'rate_limited', 60_000);
      await store.incrRoundRobin('openai');
      await store.recordUsage('k1');

      await store.disconnect();

      expect(await store.getHealth('k1')).toBeNull();
      expect(await store.getUsageCount('k1')).toBe(0);
    });
  });
});
