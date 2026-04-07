import { describe, it, expect, vi } from 'vitest';
import { KeyPool } from '../src/core/key-pool.js';
import type { ApiKey, KeyhiveEvent } from '../src/types/index.js';

function makeKey(id: string, opts?: { global?: boolean; expiresAt?: Date | null }): ApiKey {
  return {
    id,
    teamId: opts?.global ? null : 'test-team',
    provider: 'openai',
    value: `sk-${id}`,
    label: `Key ${id}`,
    priority: 0,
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

describe('Key Expiration', () => {
  it('emits key:expired when a cached key disappears on refresh', async () => {
    const allKeys = [makeKey('k1'), makeKey('k2')];
    const postgres = createMockPostgres(allKeys);
    const events: KeyhiveEvent[] = [];
    const onEvent = (e: KeyhiveEvent) => events.push(e);

    const pool = new KeyPool(
      postgres as any,
      createMockHealthTracker() as any,
      createMockRouter() as any,
      'test-team',
      0, // cacheTtlMs = 0 to force refresh every time
      onEvent
    );

    // First call loads both keys into cache
    await pool.getKey('openai');

    // Now simulate k2 expiring (remove from postgres results)
    postgres.loadKeys.mockResolvedValue([makeKey('k1')]);

    // Second call triggers cache refresh and detects k2 is gone
    await pool.getKey('openai');

    const expiredEvents = events.filter((e) => e.type === 'key:expired');
    expect(expiredEvents).toHaveLength(1);
    expect(expiredEvents[0]).toEqual({
      type: 'key:expired',
      keyId: 'k2',
      provider: 'openai',
    });
  });

  it('does not emit key:expired on first load', async () => {
    const allKeys = [makeKey('k1')];
    const events: KeyhiveEvent[] = [];
    const onEvent = (e: KeyhiveEvent) => events.push(e);

    const pool = new KeyPool(
      createMockPostgres(allKeys) as any,
      createMockHealthTracker() as any,
      createMockRouter() as any,
      'test-team',
      0,
      onEvent
    );

    await pool.getKey('openai');

    const expiredEvents = events.filter((e) => e.type === 'key:expired');
    expect(expiredEvents).toHaveLength(0);
  });

  it('works correctly when all keys expire', async () => {
    const allKeys = [makeKey('k1'), makeKey('k2')];
    const postgres = createMockPostgres(allKeys);
    const events: KeyhiveEvent[] = [];
    const onEvent = (e: KeyhiveEvent) => events.push(e);

    const pool = new KeyPool(
      postgres as any,
      createMockHealthTracker() as any,
      createMockRouter() as any,
      'test-team',
      0,
      onEvent
    );

    await pool.getKey('openai');

    // All keys expire
    postgres.loadKeys.mockResolvedValue([]);

    const { NoKeysConfigured } = await import('../src/errors/index.js');
    await expect(pool.getKey('openai')).rejects.toThrow(NoKeysConfigured);

    const expiredEvents = events.filter((e) => e.type === 'key:expired');
    expect(expiredEvents).toHaveLength(2);
  });
});
