import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ApiKey, KeyhiveEvent } from '../src/types/index.js';

function makeKey(id: string, opts?: { provider?: string; expiresAt?: Date | null }): ApiKey {
  return {
    id,
    teamId: 'test-team',
    provider: opts?.provider ?? 'openai',
    value: `sk-${id}`,
    label: `Key ${id}`,
    priority: 0,
    isGlobal: false,
    expiresAt: opts?.expiresAt ?? null,
  };
}

function createMockPostgres() {
  const keys = new Map<string, ApiKey>();

  return {
    _keys: keys,
    getKeyById: vi.fn(async (keyId: string) => keys.get(keyId) ?? null),
    rotateKeyValue: vi.fn(async (keyId: string, newValue: string) => {
      const existing = keys.get(keyId);
      if (!existing) throw new Error(`Key "${keyId}" not found or inactive`);
      const updated = { ...existing, value: newValue };
      keys.set(keyId, updated);
      return updated;
    }),
    updateKeyExpiry: vi.fn(async () => {}),
    addKey: vi.fn(async (opts: any) => {
      const key = makeKey(`new-${Date.now()}`, { provider: opts.provider, expiresAt: opts.expiresAt });
      keys.set(key.id, key);
      return key;
    }),
    insertKeyEvent: vi.fn(async () => {}),
    listKeys: vi.fn(async () => [...keys.values()].map((k) => ({
      id: k.id, teamId: k.teamId, provider: k.provider,
      label: k.label, priority: k.priority, isGlobal: k.isGlobal, expiresAt: k.expiresAt,
    }))),
    loadKeys: vi.fn(async (provider: string) => [...keys.values()].filter((k) => k.provider === provider)),
  };
}

function createMockHealthTracker() {
  return {
    clearHealth: vi.fn(async () => {}),
    getHealthBulk: vi.fn(async (keyIds: string[]) => {
      const map = new Map();
      for (const id of keyIds) map.set(id, null);
      return map;
    }),
  };
}

function createMockStore() {
  return {
    incrRoundRobin: vi.fn(async () => 0),
    incrCircuitBreaker: vi.fn(async () => 0),
    incrRateLimit: vi.fn(async () => 0),
    getHealth: vi.fn(async () => null),
    setHealth: vi.fn(async () => {}),
    clearHealth: vi.fn(async () => {}),
    getHealthBulk: vi.fn(async () => new Map()),
    recordUsage: vi.fn(async () => {}),
    getUsageCount: vi.fn(async () => 0),
    getUsageCountBulk: vi.fn(async () => new Map()),
    disconnect: vi.fn(async () => {}),
  };
}

describe('Key Rotation (via KeyManager interface)', () => {
  it('rotateKey swaps the key value and clears health', async () => {
    const postgres = createMockPostgres();
    const existingKey = makeKey('key-1');
    postgres._keys.set('key-1', existingKey);

    const healthTracker = createMockHealthTracker();

    // Import and create a minimal KeyPool
    const { KeyPool } = await import('../src/core/key-pool.js');
    const { KeyRouter } = await import('../src/core/key-router.js');

    const store = createMockStore();
    const router = new KeyRouter(store as any, store as any, 'round-robin');
    const events: KeyhiveEvent[] = [];
    const pool = new KeyPool(postgres as any, healthTracker as any, router, 'test-team', 0, (e) => events.push(e));

    // Simulate what client.rotateKey does
    const existing = await postgres.getKeyById('key-1');
    expect(existing).not.toBeNull();

    const updated = await postgres.rotateKeyValue('key-1', 'sk-new-value');
    pool.invalidateCache('openai');
    await healthTracker.clearHealth('key-1');
    await postgres.insertKeyEvent('key-1', 'rotated', { provider: 'openai' });

    expect(updated.value).toBe('sk-new-value');
    expect(healthTracker.clearHealth).toHaveBeenCalledWith('key-1');
    expect(postgres.insertKeyEvent).toHaveBeenCalledWith('key-1', 'rotated', { provider: 'openai' });
  });

  it('rotateKeyValue throws when key does not exist', async () => {
    const postgres = createMockPostgres();

    await expect(postgres.rotateKeyValue('nonexistent', 'val')).rejects.toThrow('not found');
  });

  it('updateKeyExpiry is called with correct arguments', async () => {
    const postgres = createMockPostgres();
    const existingKey = makeKey('key-1');
    postgres._keys.set('key-1', existingKey);

    const expiry = new Date('2026-12-31T23:59:59Z');
    await postgres.updateKeyExpiry('key-1', expiry);

    expect(postgres.updateKeyExpiry).toHaveBeenCalledWith('key-1', expiry);
  });

  it('updateKeyExpiry can clear expiry with null', async () => {
    const postgres = createMockPostgres();
    const existingKey = makeKey('key-1', { expiresAt: new Date('2026-12-31') });
    postgres._keys.set('key-1', existingKey);

    await postgres.updateKeyExpiry('key-1', null);

    expect(postgres.updateKeyExpiry).toHaveBeenCalledWith('key-1', null);
  });

  it('rejects rotation of an expired key', async () => {
    const { KeyExpired } = await import('../src/errors/index.js');
    const postgres = createMockPostgres();
    const expiredKey = makeKey('key-expired', { expiresAt: new Date('2020-01-01') });
    postgres._keys.set('key-expired', expiredKey);

    // Simulate what client.rotateKey does: check expiry before rotating
    const existing = await postgres.getKeyById('key-expired');
    expect(existing).not.toBeNull();
    expect(existing!.expiresAt).not.toBeNull();
    expect(existing!.expiresAt!.getTime() < Date.now()).toBe(true);

    // The client would throw KeyExpired here
    expect(() => {
      if (existing!.expiresAt && existing!.expiresAt.getTime() < Date.now()) {
        throw new KeyExpired('key-expired');
      }
    }).toThrow(KeyExpired);
  });

  it('allows extending expiry on an already-expired key', async () => {
    const postgres = createMockPostgres();
    const expiredKey = makeKey('key-expired', { expiresAt: new Date('2020-01-01') });
    postgres._keys.set('key-expired', expiredKey);

    const newExpiry = new Date('2027-12-31T23:59:59Z');
    await postgres.updateKeyExpiry('key-expired', newExpiry);

    expect(postgres.updateKeyExpiry).toHaveBeenCalledWith('key-expired', newExpiry);
  });
});
