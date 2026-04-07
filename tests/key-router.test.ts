import { describe, it, expect, vi, beforeEach } from 'vitest';
import { KeyRouter } from '../src/core/key-router.js';
import type { ApiKey } from '../src/types/index.js';

function makeKey(id: string, priority = 0): ApiKey {
  return {
    id,
    teamId: 'test-team',
    provider: 'openai',
    value: `sk-${id}`,
    label: `Key ${id}`,
    priority,
    isGlobal: false,
  };
}

function createMockStores() {
  let counter = 0;
  const usageCounts = new Map<string, number>();
  const counterStore = {
    incrRoundRobin: vi.fn(async () => ++counter),
  };
  const usageStore = {
    getUsageCountBulk: vi.fn(async (keyIds: string[]) => {
      const map = new Map();
      for (const id of keyIds) {
        map.set(id, usageCounts.get(id) ?? 0);
      }
      return map;
    }),
  };
  return {
    counterStore,
    usageStore,
    _setUsage: (keyId: string, count: number) => usageCounts.set(keyId, count),
    _resetCounter: () => { counter = 0; },
  };
}

describe('KeyRouter', () => {
  let stores: ReturnType<typeof createMockStores>;

  beforeEach(() => {
    stores = createMockStores();
  });

  describe('round-robin', () => {
    it('cycles through keys evenly', async () => {
      const router = new KeyRouter(stores.counterStore as any, stores.usageStore as any, 'round-robin');
      const keys = [makeKey('a'), makeKey('b'), makeKey('c')];

      const picks = [];
      for (let i = 0; i < 6; i++) {
        picks.push((await router.pick(keys)).id);
      }
      expect(picks).toEqual(['a', 'b', 'c', 'a', 'b', 'c']);
    });
  });

  describe('random', () => {
    it('returns a key from the list', async () => {
      const router = new KeyRouter(stores.counterStore as any, stores.usageStore as any, 'random');
      const keys = [makeKey('a'), makeKey('b'), makeKey('c')];
      const picked = await router.pick(keys);
      expect(keys.map((k) => k.id)).toContain(picked.id);
    });
  });

  describe('least-used', () => {
    it('picks the key with lowest usage', async () => {
      const router = new KeyRouter(stores.counterStore as any, stores.usageStore as any, 'least-used');
      stores._setUsage('a', 10);
      stores._setUsage('b', 2);
      stores._setUsage('c', 5);
      const keys = [makeKey('a'), makeKey('b'), makeKey('c')];
      const picked = await router.pick(keys);
      expect(picked.id).toBe('b');
    });

    it('picks first key when all usage is 0', async () => {
      const router = new KeyRouter(stores.counterStore as any, stores.usageStore as any, 'least-used');
      const keys = [makeKey('a'), makeKey('b')];
      const picked = await router.pick(keys);
      expect(picked.id).toBe('a');
    });
  });

  describe('priority', () => {
    it('picks highest priority key', async () => {
      const router = new KeyRouter(stores.counterStore as any, stores.usageStore as any, 'priority');
      const keys = [makeKey('a', 1), makeKey('b', 10), makeKey('c', 5)];
      const picked = await router.pick(keys);
      expect(picked.id).toBe('b');
    });

    it('round-robins among equal priority keys', async () => {
      const router = new KeyRouter(stores.counterStore as any, stores.usageStore as any, 'priority');
      const keys = [makeKey('a', 10), makeKey('b', 10), makeKey('c', 1)];
      const picks = [];
      for (let i = 0; i < 4; i++) {
        picks.push((await router.pick(keys)).id);
      }
      // Should alternate between a and b (both priority 10), never pick c
      expect(picks).toEqual(['a', 'b', 'a', 'b']);
    });
  });

  it('returns the only key when list has one element', async () => {
    const router = new KeyRouter(stores.counterStore as any, stores.usageStore as any, 'round-robin');
    const keys = [makeKey('solo')];
    const picked = await router.pick(keys);
    expect(picked.id).toBe('solo');
  });
});
