import { describe, it, expect, vi, beforeEach } from 'vitest';
import { KeyPool } from '../src/core/key-pool.js';
import type { ApiKey } from '../src/types/index.js';
import { AllKeysExhausted, NoKeysConfigured } from '../src/errors/index.js';

function makeKey(id: string, opts?: { global?: boolean; priority?: number; expiresAt?: Date | null }): ApiKey {
  return {
    id,
    teamId: opts?.global ? null : 'test-team',
    provider: 'openai',
    value: `sk-${id}`,
    label: `Key ${id}`,
    priority: opts?.priority ?? 0,
    isGlobal: opts?.global ?? false,
    expiresAt: opts?.expiresAt ?? null,
  };
}

function createMockPostgres(keys: ApiKey[]) {
  return {
    loadKeys: vi.fn(async (provider: string) => keys.filter((k) => k.provider === provider)),
  };
}

function createMockHealthTracker(unhealthyKeys: Map<string, string> = new Map()) {
  return {
    getHealthBulk: vi.fn(async (keyIds: string[]) => {
      const map = new Map();
      for (const id of keyIds) {
        map.set(id, unhealthyKeys.get(id) ?? null);
      }
      return map;
    }),
  };
}

function createMockRouter() {
  return {
    pick: vi.fn(async (keys: ApiKey[]) => keys[0]),
  };
}

describe('KeyPool', () => {
  it('returns a dedicated key when healthy', async () => {
    const keys = [makeKey('d1'), makeKey('d2'), makeKey('g1', { global: true })];
    const pool = new KeyPool(
      createMockPostgres(keys) as any,
      createMockHealthTracker() as any,
      createMockRouter() as any,
      'test-team'
    );

    const key = await pool.getKey('openai');
    expect(key.id).toBe('d1');
    expect(key.isGlobal).toBe(false);
  });

  it('falls back to global when all dedicated keys are unhealthy', async () => {
    const keys = [makeKey('d1'), makeKey('d2'), makeKey('g1', { global: true })];
    const unhealthy = new Map([
      ['d1', 'rate_limited'],
      ['d2', 'quota_exhausted'],
    ]);
    const router = createMockRouter();
    const pool = new KeyPool(
      createMockPostgres(keys) as any,
      createMockHealthTracker(unhealthy) as any,
      router as any,
      'test-team'
    );

    const key = await pool.getKey('openai');
    // Router was called with only global keys
    expect(router.pick).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'g1', isGlobal: true }),
    ]);
    expect(key.id).toBe('g1');
  });

  it('throws AllKeysExhausted when all keys are unhealthy', async () => {
    const keys = [makeKey('d1'), makeKey('g1', { global: true })];
    const unhealthy = new Map([
      ['d1', 'rate_limited'],
      ['g1', 'rate_limited'],
    ]);
    const pool = new KeyPool(
      createMockPostgres(keys) as any,
      createMockHealthTracker(unhealthy) as any,
      createMockRouter() as any,
      'test-team'
    );

    await expect(pool.getKey('openai')).rejects.toThrow(AllKeysExhausted);
  });

  it('throws NoKeysConfigured when no keys exist for provider', async () => {
    const pool = new KeyPool(
      createMockPostgres([]) as any,
      createMockHealthTracker() as any,
      createMockRouter() as any,
      'test-team'
    );

    await expect(pool.getKey('openai')).rejects.toThrow(NoKeysConfigured);
  });

  it('invalidateCache forces reload from Postgres', async () => {
    const keys = [makeKey('d1')];
    const postgres = createMockPostgres(keys);
    const pool = new KeyPool(
      postgres as any,
      createMockHealthTracker() as any,
      createMockRouter() as any,
      'test-team'
    );

    await pool.getKey('openai');
    await pool.getKey('openai'); // Should use cache
    expect(postgres.loadKeys).toHaveBeenCalledTimes(1);

    pool.invalidateCache('openai');
    await pool.getKey('openai'); // Should reload
    expect(postgres.loadKeys).toHaveBeenCalledTimes(2);
  });

  it('prefers dedicated keys over global when both are healthy', async () => {
    const keys = [
      makeKey('g1', { global: true }),
      makeKey('g2', { global: true }),
      makeKey('d1'),
    ];
    const router = createMockRouter();
    const pool = new KeyPool(
      createMockPostgres(keys) as any,
      createMockHealthTracker() as any,
      router as any,
      'test-team'
    );

    await pool.getKey('openai');
    // Router should have been called with only dedicated keys
    expect(router.pick).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'd1', isGlobal: false }),
    ]);
  });
});
