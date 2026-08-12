import { Hono } from 'hono';
import type { Context } from 'hono';
import { Pool } from 'pg';
import { SessionManager } from './auth/session.js';
import { TeamRegistry } from './auth/team-registry.js';
import { adminAuthorized, extractAdminCredential, adminSecretInsecure } from './auth/admin.js';
import { deriveServerSecret, deriveDEK, encryptKey, decryptKey } from './crypto/bank-locker.js';
import { createKeyManagementRoutes } from './routes/key-management.js';
import { RedisStore } from '../storage/redis.js';
import { MemoryStore } from '../storage/memory.js';
import { PostgresStore } from '../storage/postgres.js';
import { HealthTracker } from '../core/health-tracker.js';
import { CircuitBreaker } from '../core/circuit-breaker.js';
import { KeyRouter } from '../core/key-router.js';
import { KeyPool } from '../core/key-pool.js';
import { UsageRecorder } from '../core/usage-recorder.js';
import { deriveKey } from '../crypto.js';
import type { IStore } from '../storage/interfaces.js';
import type { RoutingStrategy } from '../types/index.js';

const NAMESPACE_REGEX = /^[a-zA-Z0-9_-]+$/;

export interface KeyhiveServerConfig {
  masterKey: string;
  postgres: { url: string };
  redis?: { url: string };
  /** Required for GET /teams (and other operator routes). From KEYHIVE_ADMIN_SECRET. */
  adminSecret?: string;
  defaultStrategy?: RoutingStrategy;
  cooldown?: { rateLimited?: number; quotaExhausted?: number };
  jitter?: number;
  circuitBreaker?: { threshold?: number; window?: number; cooldown?: number };
  sessionTtlMs?: number;
  port?: number;
}

interface TeamComponents {
  pool: KeyPool;
  healthTracker: HealthTracker;
  circuitBreaker: CircuitBreaker;
  usageRecorder: UsageRecorder;
  postgres: PostgresStore;
  router: KeyRouter;
}

export function createKeyhiveServer(config: KeyhiveServerConfig) {
  const masterKey = config.masterKey;
  if (!masterKey || masterKey.trim() === '') {
    throw new Error('masterKey is required — set KEYHIVE_MASTER_KEY env var');
  }

  const cooldown = {
    rateLimited: config.cooldown?.rateLimited ?? 60_000,
    quotaExhausted: config.cooldown?.quotaExhausted ?? 3_600_000,
  };
  const jitter = config.jitter ?? 10_000;
  const cbConfig = {
    threshold: config.circuitBreaker?.threshold ?? 5,
    window: config.circuitBreaker?.window ?? 30_000,
    cooldown: config.circuitBreaker?.cooldown ?? 120_000,
  };
  const strategy = config.defaultStrategy ?? 'round-robin';

  // Shared stores — one Redis/Memory store, one Postgres client for ALL teams
  const store: IStore = config.redis
    ? new RedisStore(config.redis.url, '_server')
    : new MemoryStore();

  const sharedPool = new Pool({ connectionString: config.postgres.url, max: 20, idleTimeoutMillis: 30_000 });

  const sessionManager = new SessionManager(config.sessionTtlMs);
  const teamRegistry = new TeamRegistry(sharedPool);
  const teamPools = new Map<string, TeamComponents>();

  // Rate limit on /session: max 10 attempts per minute per IP
  const sessionAttempts = new Map<string, { count: number; resetAt: number }>();

  // Evict expired entries every 5 minutes
  const rateLimitCleanup = setInterval(() => {
    const now = Date.now();
    for (const [ip, entry] of sessionAttempts) {
      if (now > entry.resetAt) sessionAttempts.delete(ip);
    }
  }, 300_000);
  if (rateLimitCleanup.unref) rateLimitCleanup.unref();

  function checkSessionRateLimit(ip: string): boolean {
    const now = Date.now();
    const entry = sessionAttempts.get(ip);
    if (!entry || now > entry.resetAt) {
      sessionAttempts.set(ip, { count: 1, resetAt: now + 60_000 });
      return true;
    }
    entry.count++;
    return entry.count <= 10;
  }

  function getTeamComponents(namespace: string): TeamComponents {
    if (teamPools.has(namespace)) return teamPools.get(namespace)!;

    const dummyEncKey = deriveKey(`${masterKey}:${namespace}:envelope`);
    const pg = new PostgresStore(sharedPool, namespace, dummyEncKey);
    const ht = new HealthTracker(store, cooldown, jitter);
    const cb = new CircuitBreaker(store, ht, cbConfig);
    const router = new KeyRouter(store, store, strategy);
    const keyPool = new KeyPool(pg, ht, router, namespace);
    const ur = new UsageRecorder(pg, store);

    const components: TeamComponents = {
      pool: keyPool, healthTracker: ht, circuitBreaker: cb,
      usageRecorder: ur, postgres: pg, router,
    };
    teamPools.set(namespace, components);
    return components;
  }

  function safeJson(c: Context): Promise<Record<string, unknown> | null> {
    return c.req.json<Record<string, unknown>>().catch(() => null);
  }

  const app = new Hono();

  app.onError((_err, c) => {
    return c.json({ error: 'Internal server error' }, 500);
  });

  // ── POST /register ──
  app.post('/register', async (c) => {
    const body = await safeJson(c);
    if (!body) return c.json({ error: 'Invalid JSON' }, 400);
    const namespace = body.namespace as string | undefined;
    if (!namespace?.trim()) return c.json({ error: 'namespace is required' }, 400);
    if (!NAMESPACE_REGEX.test(namespace)) {
      return c.json({ error: 'namespace must be alphanumeric with hyphens/underscores only' }, 400);
    }

    try {
      const { teamToken } = await teamRegistry.register(namespace);
      return c.json({ namespace, teamToken }, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 409);
    }
  });

  // ── GET /teams — operator inventory (namespaces only; never tokens) ──
  app.get('/teams', async (c) => {
    const adminSecret = config.adminSecret?.trim();
    if (!adminSecret) {
      return c.json({ error: 'admin secret not configured' }, 503);
    }
    if (adminSecretInsecure(adminSecret)) {
      return c.json(
        { error: 'admin secret is a documented placeholder; set a real KEYHIVE_ADMIN_SECRET' },
        503,
      );
    }
    const provided = extractAdminCredential(
      c.req.header('Authorization'),
      c.req.header('X-Keyhive-Admin'),
    );
    if (!adminAuthorized(provided, adminSecret)) {
      return c.json({ error: 'forbidden' }, 403);
    }

    const items = await teamRegistry.listTeams();
    return c.json({
      items: items.map((row) => ({
        namespace: row.namespace,
        created_at: row.createdAt.toISOString(),
      })),
    });
  });

  // ── GET /livez — unauthenticated liveness probe for Docker/Cloud Run/ALB ──
  app.get('/livez', (c) => c.json({ status: 'ok' }));

  // ── POST /session ──
  app.post('/session', async (c) => {
    const ip = c.req.header('x-forwarded-for') ?? c.req.header('x-real-ip') ?? 'unknown';
    if (!checkSessionRateLimit(ip)) {
      return c.json({ error: 'Too many session attempts, try again later' }, 429);
    }

    const teamToken = c.req.header('Authorization')?.replace('Bearer ', '');
    if (!teamToken) return c.json({ error: 'Missing Authorization header' }, 401);

    const namespace = await teamRegistry.validateToken(teamToken);
    if (!namespace) return c.json({ error: 'Invalid team token' }, 401);

    const body = await safeJson(c);
    if (!body) return c.json({ error: 'Invalid JSON' }, 400);
    const customerSecret = body.customerSecret as string | undefined;
    if (!customerSecret?.trim()) return c.json({ error: 'customerSecret is required' }, 400);

    const serverSecret = deriveServerSecret(masterKey, namespace);
    const sessionKey = deriveDEK(customerSecret, serverSecret, Buffer.from(namespace));
    const sessionToken = sessionManager.createSession(namespace, sessionKey);

    return c.json({ sessionToken, expiresIn: config.sessionTtlMs ?? 3_600_000 });
  });

  // ── Authenticated routes ──
  const auth = new Hono<{ Variables: { namespace: string; sessionKey: Buffer } }>();

  auth.use('*', async (c, next) => {
    const sessionToken = c.req.header('X-Session-Token');
    if (!sessionToken) return c.json({ error: 'Missing X-Session-Token header' }, 401);

    const session = sessionManager.getSession(sessionToken);
    if (!session) return c.json({ error: 'Invalid or expired session' }, 401);

    c.set('namespace', session.namespace);
    c.set('sessionKey', session.sessionKey);
    await next();
  });

  // ── POST /keys ──
  auth.post('/keys', async (c) => {
    const namespace = c.get('namespace');
    const sessionKey = c.get('sessionKey');
    const body = await safeJson(c);
    if (!body) return c.json({ error: 'Invalid JSON' }, 400);

    const provider = body.provider as string | undefined;
    const key = body.key as string | undefined;
    if (!provider?.trim()) return c.json({ error: 'provider is required' }, 400);
    if (!key?.trim()) return c.json({ error: 'key is required' }, 400);

    const serverSecret = deriveServerSecret(masterKey, namespace);
    const { encrypted, salt } = encryptKey(key, sessionKey.toString('hex'), serverSecret);

    const { postgres, pool } = getTeamComponents(namespace);
    const expiresAtStr = body.expiresAt as string | undefined;
    const expiresAt = expiresAtStr ? new Date(expiresAtStr) : undefined;
    if (expiresAt && isNaN(expiresAt.getTime())) {
      return c.json({ error: 'expiresAt must be a valid ISO 8601 date' }, 400);
    }

    const result = await postgres.addKeyEnvelope({
      provider,
      encryptedValue: encrypted,
      salt,
      label: (body.label as string) ?? undefined,
      priority: typeof body.priority === 'number' ? body.priority : undefined,
      global: typeof body.global === 'boolean' ? body.global : undefined,
      expiresAt,
    });

    pool.invalidateCache(provider);
    return c.json(result, 201);
  });

  // ── POST /keys/acquire ──
  auth.post('/keys/acquire', async (c) => {
    const namespace = c.get('namespace');
    const sessionKey = c.get('sessionKey');
    const body = await safeJson(c);
    if (!body) return c.json({ error: 'Invalid JSON' }, 400);

    const provider = body.provider as string | undefined;
    if (!provider?.trim()) return c.json({ error: 'provider is required' }, 400);

    const { pool, postgres } = getTeamComponents(namespace);

    try {
      const key = await pool.getKey(provider);
      const serverSecret = deriveServerSecret(masterKey, namespace);

      const rawRow = await postgres.getRawKeyById(key.id);
      if (!rawRow) return c.json({ error: 'Key not found' }, 404);

      let decryptedValue: string;
      if (rawRow.encryptionMode === 'envelope' && rawRow.keySalt) {
        decryptedValue = decryptKey(rawRow.keyValue, rawRow.keySalt, sessionKey.toString('hex'), serverSecret);
      } else {
        decryptedValue = key.value;
      }

      return c.json({
        id: key.id,
        provider: key.provider,
        value: decryptedValue,
        label: key.label,
        isGlobal: key.isGlobal,
        expiresAt: key.expiresAt?.toISOString() ?? null,
      });
    } catch (err) {
      const msg = (err as Error).message;
      if (msg.includes('exhausted')) return c.json({ error: 'All keys exhausted' }, 503);
      if (msg.includes('No keys')) return c.json({ error: 'No keys configured' }, 404);
      return c.json({ error: 'Failed to acquire key' }, 500);
    }
  });

  // ── POST /keys/:id/report ──
  auth.post('/keys/:id/report', async (c) => {
    const namespace = c.get('namespace');
    const keyId = c.req.param('id');
    const body = await safeJson(c);
    if (!body) return c.json({ error: 'Invalid JSON' }, 400);

    const status = typeof body.status === 'number' ? body.status : NaN;
    if (isNaN(status)) return c.json({ error: 'status must be a number' }, 400);

    const retryAfterMs = typeof body.retryAfter === 'number' ? body.retryAfter * 1000 : undefined;
    const { healthTracker, circuitBreaker, usageRecorder } = getTeamComponents(namespace);

    if (status >= 200 && status < 300) {
      healthTracker.reportSuccess(keyId).catch(() => {});
      circuitBreaker.recordSuccess(keyId).catch(() => {});
      usageRecorder.record({ keyId, provider: '', status: 'success' });
    } else {
      healthTracker.reportError(keyId, status, retryAfterMs).catch(() => {});
      if (status >= 500 || status === 0) {
        circuitBreaker.recordFailure(keyId).catch(() => {});
      }
      const label = status === 429 ? 'rate_limited' : status === 401 || status === 403 ? 'auth_error' : 'error';
      usageRecorder.record({ keyId, provider: '', status: label, errorCode: String(status) });
    }

    return c.json({ ok: true });
  });

  // ── GET /health ──
  auth.get('/health', async (c) => {
    const namespace = c.get('namespace');
    const { healthTracker, postgres } = getTeamComponents(namespace);

    const allKeys = await postgres.listKeys();
    const allIds = allKeys.map((k) => k.id);
    const healthMap = await healthTracker.getHealthBulk(allIds);

    const health: Record<string, Record<string, Record<string, number>>> = {};
    for (const key of allKeys) {
      if (!health[key.provider]) {
        health[key.provider] = {
          dedicated: { total: 0, healthy: 0, rateLimited: 0, exhausted: 0, invalid: 0, circuitOpen: 0, expired: 0 },
          global: { total: 0, healthy: 0, rateLimited: 0, exhausted: 0, invalid: 0, circuitOpen: 0, expired: 0 },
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
      if (!state) entry.healthy++;
      else if (state === 'rate_limited') entry.rateLimited++;
      else if (state === 'quota_exhausted') entry.exhausted++;
      else if (state === 'invalid') entry.invalid++;
      else if (state === 'circuit_open') entry.circuitOpen++;
    }

    return c.json(health);
  });

  // ── PUT /strategy ──
  const VALID_STRATEGIES: RoutingStrategy[] = ['round-robin', 'least-used', 'random', 'priority'];

  auth.put('/strategy', async (c) => {
    const namespace = c.get('namespace');
    const body = await safeJson(c);
    if (!body) return c.json({ error: 'Invalid JSON' }, 400);

    const newStrategy = body.strategy as string | undefined;
    if (!newStrategy || !VALID_STRATEGIES.includes(newStrategy as RoutingStrategy)) {
      return c.json({ error: `strategy must be one of: ${VALID_STRATEGIES.join(', ')}` }, 400);
    }

    const { router } = getTeamComponents(namespace);
    router.setStrategy(newStrategy as RoutingStrategy);

    return c.json({ ok: true, strategy: newStrategy });
  });

  // ── GET /keys/:id/stats ──
  auth.get('/keys/:id/stats', async (c) => {
    const namespace = c.get('namespace');
    const keyId = c.req.param('id');
    const { postgres, healthTracker } = getTeamComponents(namespace);

    const rawRow = await postgres.getRawKeyById(keyId);
    if (!rawRow) return c.json({ error: 'Key not found' }, 404);

    const [stats, healthState] = await Promise.all([
      postgres.getKeyStats(keyId),
      healthTracker.getHealth(keyId),
    ]);

    return c.json({
      id: keyId,
      provider: rawRow.provider,
      label: rawRow.label,
      priority: rawRow.priority,
      isGlobal: rawRow.teamId === null,
      isActive: rawRow.isActive,
      expiresAt: rawRow.expiresAt?.toISOString() ?? null,
      health: healthState ?? 'healthy',
      usage: {
        totalRequests: stats.totalRequests,
        successCount: stats.successCount,
        errorCount: stats.errorCount,
        rateLimitedCount: stats.rateLimitedCount,
        lastUsedAt: stats.lastUsedAt,
      },
      recentEvents: stats.recentEvents,
    });
  });

  // ── GET /strategy ──
  auth.get('/strategy', async (c) => {
    const namespace = c.get('namespace');
    const { router } = getTeamComponents(namespace);
    return c.json({ strategy: router.getStrategy() });
  });

  // ── Key management routes (rotate, expiry, rotate-secret) ──
  const keyMgmt = createKeyManagementRoutes({ masterKey, getTeamComponents, safeJson });
  auth.route('/', keyMgmt);

  // ── GET /keys ──
  auth.get('/keys', async (c) => {
    const namespace = c.get('namespace');
    const provider = c.req.query('provider');
    const { postgres } = getTeamComponents(namespace);
    const keys = await postgres.listKeys(provider);
    return c.json(keys);
  });

  app.route('/', auth);

  return {
    app,
    async shutdown() {
      clearInterval(rateLimitCleanup);
      sessionManager.shutdown();
      for (const [, components] of teamPools) {
        await components.usageRecorder.shutdown();
        await components.postgres.disconnect();
      }
      await store.disconnect();
      await sharedPool.end();
    },
  };
}
