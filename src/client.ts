import { RedisStore } from './storage/redis.js';
import { MemoryStore } from './storage/memory.js';
import { PostgresStore } from './storage/postgres.js';
import { HealthTracker } from './core/health-tracker.js';
import { CircuitBreaker } from './core/circuit-breaker.js';
import { KeyRouter } from './core/key-router.js';
import { KeyPool } from './core/key-pool.js';
import { RateLimiter } from './core/rate-limiter.js';
import { UsageRecorder } from './core/usage-recorder.js';
import { deriveKey } from './crypto.js';
import {
  NamespaceRequired,
  EncryptionKeyRequired,
  AdminSecretRequired,
  KeyNotFound,
  KeyExpired,
  InvalidProvider,
} from './errors/index.js';
import type { IStore } from './storage/interfaces.js';
import type { KeyInfo } from './storage/postgres.js';
import type {
  KeyManagerConfig,
  ResolvedConfig,
  ApiKey,
  KeyReport,
  PoolHealth,
  PoolHealthEntry,
  HealthState,
  KeyhiveEventHandler,
} from './types/index.js';

const NAMESPACE_REGEX = /^[a-zA-Z0-9_-]+$/;

export interface KeyManager {
  /** Get the next healthy key for a provider. Tries dedicated keys first, then global pool. */
  getKey(provider: string): Promise<ApiKey>;
  /** Report a successful API call — clears health flags and circuit breaker for this key */
  reportSuccess(keyId: string, provider?: string): void;
  /** Report a failed API call — updates health state based on HTTP status */
  reportError(keyId: string, report: KeyReport, provider?: string): void;
  /** Add a new key to the pool (requires adminSecret) */
  addKey(opts: {
    provider: string;
    key: string;
    label?: string;
    priority?: number;
    global?: boolean;
    expiresAt?: Date;
  }): Promise<ApiKey>;
  /** Rotate a key's API value in place (requires adminSecret) */
  rotateKey(keyId: string, newKey: string): Promise<ApiKey>;
  /** Set or clear a key's expiration (requires adminSecret) */
  updateKeyExpiry(keyId: string, expiresAt: Date | null): Promise<void>;
  /** Soft-delete a key (requires adminSecret) */
  removeKey(keyId: string): Promise<void>;
  /** Reset a key's health state (e.g. after fixing an invalid key) */
  resetKey(keyId: string): Promise<void>;
  /** List keys without exposing decrypted values */
  listKeys(provider?: string): Promise<KeyInfo[]>;
  /** Check health state of a specific key */
  getKeyHealth(keyId: string): Promise<HealthState | null>;
  /** Get health status of all keys by provider */
  getPoolHealth(): Promise<PoolHealth>;
  /** Graceful shutdown — flushes pending writes and disconnects */
  shutdown(): Promise<void>;
}

function resolveConfig(config: KeyManagerConfig): ResolvedConfig {
  return {
    namespace: config.namespace,
    postgres: config.postgres,
    redis: config.redis ?? null,
    encryptionKey: deriveKey(config.encryptionKey),
    adminSecret: config.adminSecret ?? null,
    strategy: config.strategy ?? 'round-robin',
    rateLimit: config.rateLimit ?? null,
    cooldown: {
      rateLimited: config.cooldown?.rateLimited ?? 60_000,
      quotaExhausted: config.cooldown?.quotaExhausted ?? 3_600_000,
    },
    jitter: config.jitter ?? 10_000,
    circuitBreaker: {
      threshold: config.circuitBreaker?.threshold ?? 5,
      window: config.circuitBreaker?.window ?? 30_000,
      cooldown: config.circuitBreaker?.cooldown ?? 120_000,
    },
    cacheTtlMs: config.cacheTtlMs ?? 30_000,
    onEvent: config.onEvent ?? (() => {}),
  };
}

export function createKeyManager(config: KeyManagerConfig): KeyManager {
  // ── Validate required fields ──
  if (!config.namespace || config.namespace.trim() === '') {
    throw new NamespaceRequired();
  }
  if (!NAMESPACE_REGEX.test(config.namespace)) {
    throw new NamespaceRequired();
  }
  if (!config.encryptionKey || config.encryptionKey.trim() === '') {
    throw new EncryptionKeyRequired();
  }

  const resolved = resolveConfig(config);
  const emit = resolved.onEvent;

  // ── Wire up storage ──
  // Redis is optional — use MemoryStore when not provided
  const store: IStore = resolved.redis
    ? new RedisStore(resolved.redis.url, resolved.namespace)
    : new MemoryStore();

  const postgres = new PostgresStore(
    resolved.postgres.url,
    resolved.namespace,
    resolved.encryptionKey
  );

  // ── Wire up core ──
  const healthTracker = new HealthTracker(store, resolved.cooldown, resolved.jitter);
  const circuitBreaker = new CircuitBreaker(store, healthTracker, resolved.circuitBreaker);
  const router = new KeyRouter(store, store, resolved.strategy);
  const pool = new KeyPool(postgres, healthTracker, router, resolved.namespace, resolved.cacheTtlMs, emit);
  const usageRecorder = new UsageRecorder(postgres, store);
  const rateLimiter = resolved.rateLimit
    ? new RateLimiter(store, resolved.namespace, resolved.rateLimit)
    : null;

  /** Guard admin operations */
  function requireAdmin(): void {
    if (!resolved.adminSecret) {
      throw new AdminSecretRequired();
    }
  }

  function validateProvider(provider: string): void {
    if (!provider || provider.trim() === '') {
      throw new InvalidProvider(provider ?? '');
    }
  }

  return {
    async getKey(provider: string): Promise<ApiKey> {
      validateProvider(provider);

      // Check team rate limit first (before touching any keys)
      if (rateLimiter) {
        try {
          await rateLimiter.check();
        } catch (err) {
          if (err instanceof Error) {
            emit({ type: 'rate_limit:exceeded', namespace: resolved.namespace, limit: resolved.rateLimit!.maxRequests });
          }
          throw err;
        }
      }

      let key: ApiKey;
      try {
        key = await pool.getKey(provider);
      } catch (err) {
        if (err instanceof Error && err.name === 'AllKeysExhausted') {
          emit({ type: 'pool:exhausted', provider, namespace: resolved.namespace });
        }
        throw err;
      }
      emit({ type: 'key:acquired', keyId: key.id, provider: key.provider, isGlobal: key.isGlobal });
      return key;
    },

    reportSuccess(keyId: string, provider?: string): void {
      const p = provider ?? '';
      healthTracker.getHealth(keyId).then((state) => {
        if (state) {
          return healthTracker.reportSuccess(keyId).then(() => {
            emit({ type: 'key:recovered', keyId, provider: p });
          });
        }
        return healthTracker.reportSuccess(keyId);
      }).catch((err) => emit({ type: 'error', error: toError(err), context: 'reportSuccess:health' }));
      circuitBreaker.recordSuccess(keyId)
        .catch((err) => emit({ type: 'error', error: toError(err), context: 'reportSuccess:circuitBreaker' }));
      usageRecorder.record({ keyId, provider: p, status: 'success' });
    },

    reportError(keyId: string, report: KeyReport, provider?: string): void {
      const p = provider ?? '';
      const status = report.status;
      const retryAfterMs = report.retryAfter ? report.retryAfter * 1000 : undefined;

      emitHealthEvent(healthTracker.reportError(keyId, status, retryAfterMs), keyId, p, status, retryAfterMs ?? resolved.cooldown.rateLimited, emit);

      if (status >= 500 || status === 0) {
        emitCircuitEvent(circuitBreaker.recordFailure(keyId), keyId, p, resolved.circuitBreaker.threshold, emit);
      }

      const statusLabel = statusToLabel(status);
      usageRecorder.record({ keyId, provider: p, status: statusLabel, errorCode: String(status) });

      if (status === 429 || status === 402 || status === 409 || status === 401 || status === 403) {
        postgres.insertKeyEvent(keyId, statusLabel, { httpStatus: status })
          .catch((err) => emit({ type: 'error', error: toError(err), context: 'reportError:audit' }));
      }
    },

    async addKey(opts): Promise<ApiKey> {
      requireAdmin();
      validateProvider(opts.provider);

      const key = await postgres.addKey({
        provider: opts.provider,
        keyValue: opts.key,
        label: opts.label,
        priority: opts.priority,
        global: opts.global,
        expiresAt: opts.expiresAt,
      });
      pool.invalidateCache(opts.provider);
      await postgres.insertKeyEvent(key.id, 'added', {
        provider: opts.provider,
        global: opts.global ?? false,
        expiresAt: opts.expiresAt?.toISOString() ?? null,
      });
      emit({ type: 'key:added', keyId: key.id, provider: opts.provider, isGlobal: opts.global ?? false });
      return key;
    },

    async rotateKey(keyId: string, newKey: string): Promise<ApiKey> {
      requireAdmin();

      const existing = await postgres.getKeyById(keyId);
      if (!existing) throw new KeyNotFound(keyId);
      if (existing.expiresAt && existing.expiresAt.getTime() < Date.now()) {
        throw new KeyExpired(keyId);
      }

      const updated = await postgres.rotateKeyValue(keyId, newKey);
      pool.invalidateCache(existing.provider);
      await healthTracker.clearHealth(keyId);
      await postgres.insertKeyEvent(keyId, 'rotated', { provider: existing.provider });
      emit({ type: 'key:rotated', keyId, newKeyId: keyId, provider: existing.provider });
      return updated;
    },

    async updateKeyExpiry(keyId: string, expiresAt: Date | null): Promise<void> {
      requireAdmin();

      const key = await postgres.getKeyById(keyId);
      if (!key) throw new KeyNotFound(keyId);

      await postgres.updateKeyExpiry(keyId, expiresAt);
      pool.invalidateCache(key.provider);
      await postgres.insertKeyEvent(keyId, 'expiry_updated', {
        expiresAt: expiresAt?.toISOString() ?? null,
      });
    },

    async removeKey(keyId: string): Promise<void> {
      requireAdmin();

      const key = await postgres.getKeyById(keyId);
      if (!key) throw new KeyNotFound(keyId);
      await postgres.removeKey(keyId);
      pool.invalidateCache(key.provider);
      await healthTracker.clearHealth(keyId);
      await postgres.insertKeyEvent(keyId, 'removed', {});
      emit({ type: 'key:removed', keyId, provider: key.provider });
    },

    async resetKey(keyId: string): Promise<void> {
      await healthTracker.clearHealth(keyId);
      emit({ type: 'key:recovered', keyId, provider: '' });
    },

    async listKeys(provider?: string): Promise<KeyInfo[]> {
      return postgres.listKeys(provider);
    },

    async getKeyHealth(keyId: string): Promise<HealthState | null> {
      return healthTracker.getHealth(keyId);
    },

    async getPoolHealth(): Promise<PoolHealth> {
      const allKeys = await postgres.listKeys();
      const allIds = allKeys.map((k) => k.id);
      const healthMap = await healthTracker.getHealthBulk(allIds);

      const health: PoolHealth = {};

      for (const key of allKeys) {
        if (!health[key.provider]) {
          health[key.provider] = {
            dedicated: emptyHealthEntry(),
            global: emptyHealthEntry(),
          };
        }

        const bucket = key.isGlobal ? 'global' : 'dedicated';
        const entry = health[key.provider][bucket];
        entry.total++;

        if (key.expiresAt && key.expiresAt.getTime() < Date.now()) {
          entry.expired++;
          continue;
        }

        const state = healthMap.get(key.id);
        if (!state) {
          entry.healthy++;
        } else {
          incrementHealthCounter(entry, state);
        }
      }

      return health;
    },

    async shutdown(): Promise<void> {
      await usageRecorder.shutdown();
      await store.disconnect();
      await postgres.disconnect();
    },
  };
}

function emptyHealthEntry(): PoolHealthEntry {
  return { total: 0, healthy: 0, rateLimited: 0, exhausted: 0, invalid: 0, circuitOpen: 0, expired: 0 };
}

function incrementHealthCounter(entry: PoolHealthEntry, state: HealthState): void {
  switch (state) {
    case 'rate_limited':
      entry.rateLimited++;
      break;
    case 'quota_exhausted':
      entry.exhausted++;
      break;
    case 'invalid':
      entry.invalid++;
      break;
    case 'circuit_open':
      entry.circuitOpen++;
      break;
  }
}

function statusToLabel(status: number): string {
  if (status === 429) return 'rate_limited';
  if (status === 402 || status === 409) return 'quota_exhausted';
  if (status === 401 || status === 403) return 'auth_error';
  return 'error';
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function emitHealthEvent(
  promise: Promise<void>, keyId: string, provider: string, status: number, ttlMs: number, emit: KeyhiveEventHandler
): void {
  promise.then(() => {
    if (status === 429) emit({ type: 'key:rate_limited', keyId, provider, ttlMs });
    else if (status === 402 || status === 409) emit({ type: 'key:quota_exhausted', keyId, provider });
    else if (status === 401 || status === 403) emit({ type: 'key:invalid', keyId, provider });
  }).catch((err) => emit({ type: 'error', error: toError(err), context: 'reportError:health' }));
}

function emitCircuitEvent(
  promise: Promise<boolean>, keyId: string, provider: string, threshold: number, emit: KeyhiveEventHandler
): void {
  promise.then((opened) => {
    if (opened) emit({ type: 'key:circuit_open', keyId, provider, failureCount: threshold });
  }).catch((err) => emit({ type: 'error', error: toError(err), context: 'reportError:circuitBreaker' }));
}
