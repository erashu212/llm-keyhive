import { Hono } from 'hono';
import type { Context } from 'hono';
import { deriveServerSecret, encryptKey, decryptKey } from '../crypto/bank-locker.js';
import type { PostgresStore } from '../../storage/postgres.js';
import type { KeyPool } from '../../core/key-pool.js';
import type { HealthTracker } from '../../core/health-tracker.js';

interface RouteContext {
  masterKey: string;
  getTeamComponents: (namespace: string) => {
    pool: KeyPool;
    healthTracker: HealthTracker;
    postgres: PostgresStore;
  };
  safeJson: (c: Context) => Promise<Record<string, unknown> | null>;
}

export function createKeyManagementRoutes(ctx: RouteContext) {
  const routes = new Hono<{ Variables: { namespace: string; sessionKey: Buffer } }>();

  // ── POST /keys/:id/rotate ──
  routes.post('/keys/:id/rotate', async (c) => {
    const namespace = c.get('namespace');
    const sessionKey = c.get('sessionKey');
    const keyId = c.req.param('id');
    const body = await ctx.safeJson(c);
    if (!body) return c.json({ error: 'Invalid JSON' }, 400);

    const key = body.key as string | undefined;
    if (!key?.trim()) return c.json({ error: 'key is required' }, 400);

    const { postgres, pool, healthTracker } = ctx.getTeamComponents(namespace);
    const rawRow = await postgres.getRawKeyById(keyId);
    if (!rawRow) return c.json({ error: 'Key not found' }, 404);
    if (!rawRow.isActive) return c.json({ error: 'Key has been removed' }, 410);
    if (rawRow.expiresAt && rawRow.expiresAt.getTime() < Date.now()) {
      return c.json({ error: 'Key has expired — update expiry before rotating' }, 410);
    }

    const serverSecret = deriveServerSecret(ctx.masterKey, namespace);
    const { encrypted, salt } = encryptKey(key, sessionKey.toString('hex'), serverSecret);
    await postgres.rotateKeyValueEnvelope(keyId, encrypted, salt);
    await healthTracker.clearHealth(keyId);
    pool.invalidateCache(rawRow.provider);
    await postgres.insertKeyEvent(keyId, 'rotated', { provider: rawRow.provider });

    return c.json({
      id: rawRow.id,
      provider: rawRow.provider,
      label: rawRow.label,
      isGlobal: rawRow.teamId === null,
      expiresAt: rawRow.expiresAt?.toISOString() ?? null,
    });
  });

  // ── PATCH /keys/:id/expiry ──
  routes.patch('/keys/:id/expiry', async (c) => {
    const namespace = c.get('namespace');
    const keyId = c.req.param('id');
    const body = await ctx.safeJson(c);
    if (!body) return c.json({ error: 'Invalid JSON' }, 400);

    const expiresAtRaw = body.expiresAt as string | null | undefined;
    let expiresAt: Date | null = null;
    if (expiresAtRaw) {
      expiresAt = new Date(expiresAtRaw);
      if (isNaN(expiresAt.getTime())) {
        return c.json({ error: 'expiresAt must be a valid ISO 8601 date or null' }, 400);
      }
    }

    const { postgres, pool } = ctx.getTeamComponents(namespace);
    const rawRow = await postgres.getRawKeyById(keyId);
    if (!rawRow) return c.json({ error: 'Key not found' }, 404);
    if (!rawRow.isActive) return c.json({ error: 'Key has been removed' }, 410);

    await postgres.updateKeyExpiry(keyId, expiresAt);
    pool.invalidateCache(rawRow.provider);
    await postgres.insertKeyEvent(keyId, 'expiry_updated', {
      expiresAt: expiresAt?.toISOString() ?? null,
    });

    return c.json({ ok: true });
  });

  // ── DELETE /keys/:id ──
  routes.delete('/keys/:id', async (c) => {
    const namespace = c.get('namespace');
    const keyId = c.req.param('id');

    const { postgres, pool, healthTracker } = ctx.getTeamComponents(namespace);
    const rawRow = await postgres.getRawKeyById(keyId);
    if (!rawRow) return c.json({ error: 'Key not found' }, 404);
    if (!rawRow.isActive) return c.json({ error: 'Key already removed' }, 410);

    await postgres.removeKey(keyId);
    pool.invalidateCache(rawRow.provider);
    await healthTracker.clearHealth(keyId);
    await postgres.insertKeyEvent(keyId, 'removed', {});

    return c.json({ ok: true });
  });

  // ── POST /rotate-secret ──
  routes.post('/rotate-secret', async (c) => {
    const namespace = c.get('namespace');
    const body = await ctx.safeJson(c);
    if (!body) return c.json({ error: 'Invalid JSON' }, 400);

    const oldSecret = body.oldCustomerSecret as string | undefined;
    const newSecret = body.newCustomerSecret as string | undefined;
    if (!oldSecret?.trim() || !newSecret?.trim()) {
      return c.json({ error: 'Both oldCustomerSecret and newCustomerSecret are required' }, 400);
    }

    const serverSecret = deriveServerSecret(ctx.masterKey, namespace);
    const { postgres } = ctx.getTeamComponents(namespace);
    const keyInfos = await postgres.listKeys();

    let rotated = 0;
    for (const info of keyInfos) {
      const rawRow = await postgres.getRawKeyById(info.id);
      if (!rawRow || rawRow.encryptionMode !== 'envelope' || !rawRow.keySalt) continue;

      try {
        const plain = decryptKey(rawRow.keyValue, rawRow.keySalt, oldSecret, serverSecret);
        const { encrypted, salt } = encryptKey(plain, newSecret, serverSecret);
        await postgres.updateKeyEncryption(info.id, encrypted, salt);
        rotated++;
      } catch {
        return c.json({ error: `Failed to rotate key ${info.id} — old secret may be wrong` }, 400);
      }
    }

    return c.json({ rotated, message: `Re-encrypted ${rotated} keys with new secret` });
  });

  return routes;
}
