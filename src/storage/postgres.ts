import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { eq, and, isNull, or, gt, sql } from 'drizzle-orm';
import { apiKeys, usageLogs, keyEvents } from './schema.js';
import { encrypt, decrypt } from '../crypto.js';
import type { ApiKey } from '../types/index.js';

/** Raw row from api_keys — used by server for envelope encryption */
export interface RawKeyRow {
  id: string;
  teamId: string | null;
  provider: string;
  keyValue: string;
  keySalt: string | null;
  encryptionMode: string;
  label: string | null;
  priority: number;
  isActive: boolean;
  expiresAt: Date | null;
}

/** Key metadata without the decrypted value */
export interface KeyInfo {
  id: string;
  teamId: string | null;
  provider: string;
  label: string | null;
  priority: number;
  isGlobal: boolean;
  expiresAt: Date | null;
}

export class PostgresStore {
  private pool: Pool;
  private db: ReturnType<typeof drizzle>;
  private namespace: string;
  private encryptionKey: Buffer;
  private ownsConnection: boolean;

  constructor(url: string, namespace: string, encryptionKey: Buffer);
  constructor(pool: Pool, namespace: string, encryptionKey: Buffer);
  constructor(urlOrPool: string | Pool, namespace: string, encryptionKey: Buffer) {
    if (typeof urlOrPool === 'string') {
      this.pool = new Pool({ connectionString: urlOrPool, max: 10, idleTimeoutMillis: 30_000 });
      this.ownsConnection = true;
    } else {
      this.pool = urlOrPool;
      this.ownsConnection = false;
    }
    this.db = drizzle(this.pool);
    this.namespace = namespace;
    this.encryptionKey = encryptionKey;
  }

  // ── Key CRUD ──

  /** Load all keys accessible to this namespace: dedicated (team_id = namespace) + global (team_id IS NULL) */
  async loadKeys(provider: string): Promise<ApiKey[]> {
    const rows = await this.db
      .select()
      .from(apiKeys)
      .where(
        and(
          eq(apiKeys.provider, provider),
          eq(apiKeys.isActive, true),
          or(eq(apiKeys.teamId, this.namespace), isNull(apiKeys.teamId)),
          or(isNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, sql`now()`))
        )
      );

    return rows.map((row) => this.rowToApiKey(row));
  }

  /** Load all active keys for this namespace across all providers */
  async loadAllKeys(): Promise<ApiKey[]> {
    const rows = await this.db
      .select()
      .from(apiKeys)
      .where(
        and(
          eq(apiKeys.isActive, true),
          or(eq(apiKeys.teamId, this.namespace), isNull(apiKeys.teamId)),
          or(isNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, sql`now()`))
        )
      );

    return rows.map((row) => this.rowToApiKey(row));
  }

  /** List keys without decrypting values — safe for display */
  async listKeys(provider?: string): Promise<KeyInfo[]> {
    const conditions = [
      eq(apiKeys.isActive, true),
      or(eq(apiKeys.teamId, this.namespace), isNull(apiKeys.teamId)),
    ];
    if (provider) conditions.push(eq(apiKeys.provider, provider));

    const rows = await this.db
      .select({
        id: apiKeys.id,
        teamId: apiKeys.teamId,
        provider: apiKeys.provider,
        label: apiKeys.label,
        priority: apiKeys.priority,
        expiresAt: apiKeys.expiresAt,
      })
      .from(apiKeys)
      .where(and(...conditions));

    return rows.map((row) => ({
      id: row.id,
      teamId: row.teamId,
      provider: row.provider,
      label: row.label,
      priority: row.priority,
      isGlobal: row.teamId === null,
      expiresAt: row.expiresAt,
    }));
  }

  async addKey(opts: {
    provider: string;
    keyValue: string;
    label?: string;
    priority?: number;
    global?: boolean;
    expiresAt?: Date;
    metadata?: Record<string, unknown>;
  }): Promise<ApiKey> {
    const encryptedValue = encrypt(opts.keyValue, this.encryptionKey);

    const [row] = await this.db
      .insert(apiKeys)
      .values({
        teamId: opts.global ? null : this.namespace,
        provider: opts.provider,
        keyValue: encryptedValue,
        label: opts.label ?? null,
        priority: opts.priority ?? 0,
        expiresAt: opts.expiresAt ?? null,
        metadata: opts.metadata ?? {},
      })
      .returning();

    return this.rowToApiKey(row);
  }

  /** Add a key with envelope encryption (for SaaS server) */
  async addKeyEnvelope(opts: {
    provider: string;
    encryptedValue: string;
    salt: string;
    label?: string;
    priority?: number;
    global?: boolean;
    expiresAt?: Date;
  }): Promise<KeyInfo> {
    const [row] = await this.db
      .insert(apiKeys)
      .values({
        teamId: opts.global ? null : this.namespace,
        provider: opts.provider,
        keyValue: opts.encryptedValue,
        keySalt: opts.salt,
        encryptionMode: 'envelope',
        label: opts.label ?? null,
        priority: opts.priority ?? 0,
        expiresAt: opts.expiresAt ?? null,
        metadata: {},
      })
      .returning();

    return {
      id: row.id,
      teamId: row.teamId,
      provider: row.provider,
      label: row.label,
      priority: row.priority,
      isGlobal: row.teamId === null,
      expiresAt: row.expiresAt,
    };
  }

  /** Get raw key row (for server-side envelope decryption) */
  async getRawKeyById(keyId: string): Promise<RawKeyRow | null> {
    const [row] = await this.db
      .select()
      .from(apiKeys)
      .where(
        and(
          eq(apiKeys.id, keyId),
          or(eq(apiKeys.teamId, this.namespace), isNull(apiKeys.teamId))
        )
      )
      .limit(1);

    if (!row) return null;
    return {
      id: row.id,
      teamId: row.teamId,
      provider: row.provider,
      keyValue: row.keyValue,
      keySalt: row.keySalt,
      encryptionMode: row.encryptionMode,
      label: row.label,
      priority: row.priority,
      isActive: row.isActive,
      expiresAt: row.expiresAt,
    };
  }

  /** Update encrypted key value and salt (for secret rotation) */
  async updateKeyEncryption(keyId: string, encrypted: string, salt: string): Promise<void> {
    await this.db
      .update(apiKeys)
      .set({ keyValue: encrypted, keySalt: salt, updatedAt: new Date() })
      .where(
        and(
          eq(apiKeys.id, keyId),
          or(eq(apiKeys.teamId, this.namespace), isNull(apiKeys.teamId))
        )
      );
  }

  /** Soft-delete a key — only if it belongs to this namespace or is global */
  async removeKey(keyId: string): Promise<void> {
    await this.db
      .update(apiKeys)
      .set({ isActive: false, updatedAt: new Date() })
      .where(
        and(
          eq(apiKeys.id, keyId),
          or(eq(apiKeys.teamId, this.namespace), isNull(apiKeys.teamId))
        )
      );
  }

  async getKeyById(keyId: string): Promise<ApiKey | null> {
    const [row] = await this.db
      .select()
      .from(apiKeys)
      .where(
        and(
          eq(apiKeys.id, keyId),
          or(eq(apiKeys.teamId, this.namespace), isNull(apiKeys.teamId))
        )
      )
      .limit(1);

    if (!row) return null;
    return this.rowToApiKey(row);
  }

  // ── Usage Logging (batch insert) ──

  async insertUsageLogs(
    logs: Array<{
      keyId: string;
      provider: string;
      status: string;
      errorCode?: string;
    }>
  ): Promise<void> {
    if (logs.length === 0) return;
    await this.db.insert(usageLogs).values(
      logs.map((log) => ({
        keyId: log.keyId,
        teamId: this.namespace,
        provider: log.provider,
        status: log.status,
        errorCode: log.errorCode ?? null,
      }))
    );
  }

  // ── Key Events (audit) ──

  async insertKeyEvent(
    keyId: string,
    eventType: string,
    details?: Record<string, unknown>
  ): Promise<void> {
    await this.db.insert(keyEvents).values({
      keyId,
      teamId: this.namespace,
      eventType,
      details: details ?? {},
    });
  }

  // ── Per-Key Stats ──

  async getKeyStats(keyId: string): Promise<{
    totalRequests: number;
    successCount: number;
    errorCount: number;
    rateLimitedCount: number;
    lastUsedAt: string | null;
    recentEvents: Array<{ eventType: string; createdAt: string; details: Record<string, unknown> }>;
  }> {
    const usageRows = await this.db
      .select({
        status: usageLogs.status,
        count: sql<number>`count(*)::int`,
        lastUsed: sql<string>`max(${usageLogs.createdAt})`,
      })
      .from(usageLogs)
      .where(and(eq(usageLogs.keyId, keyId), eq(usageLogs.teamId, this.namespace)))
      .groupBy(usageLogs.status);

    let totalRequests = 0;
    let successCount = 0;
    let errorCount = 0;
    let rateLimitedCount = 0;
    let lastUsedAt: string | null = null;

    for (const row of usageRows) {
      const count = Number(row.count);
      totalRequests += count;
      if (row.status === 'success') successCount = count;
      else if (row.status === 'rate_limited') rateLimitedCount = count;
      else errorCount += count;
      if (!lastUsedAt || (row.lastUsed && row.lastUsed > lastUsedAt)) {
        lastUsedAt = row.lastUsed;
      }
    }

    const eventRows = await this.db
      .select({
        eventType: keyEvents.eventType,
        createdAt: keyEvents.createdAt,
        details: keyEvents.details,
      })
      .from(keyEvents)
      .where(and(eq(keyEvents.keyId, keyId), eq(keyEvents.teamId, this.namespace)))
      .orderBy(sql`${keyEvents.createdAt} desc`)
      .limit(20);

    const recentEvents = eventRows.map((e) => ({
      eventType: e.eventType,
      createdAt: e.createdAt.toISOString(),
      details: (e.details ?? {}) as Record<string, unknown>,
    }));

    return { totalRequests, successCount, errorCount, rateLimitedCount, lastUsedAt, recentEvents };
  }

  // ── Key Rotation ──

  /** Rotate a key's API value in place (symmetric encryption mode) */
  async rotateKeyValue(keyId: string, newKeyValue: string): Promise<ApiKey> {
    const encryptedValue = encrypt(newKeyValue, this.encryptionKey);

    const [row] = await this.db
      .update(apiKeys)
      .set({ keyValue: encryptedValue, updatedAt: new Date() })
      .where(
        and(
          eq(apiKeys.id, keyId),
          eq(apiKeys.isActive, true),
          or(eq(apiKeys.teamId, this.namespace), isNull(apiKeys.teamId))
        )
      )
      .returning();

    if (!row) throw new Error(`Key "${keyId}" not found or inactive`);
    return this.rowToApiKey(row);
  }

  /** Rotate a key's value with envelope encryption (for SaaS server) */
  async rotateKeyValueEnvelope(keyId: string, encryptedValue: string, salt: string): Promise<void> {
    await this.db
      .update(apiKeys)
      .set({ keyValue: encryptedValue, keySalt: salt, updatedAt: new Date() })
      .where(
        and(
          eq(apiKeys.id, keyId),
          eq(apiKeys.isActive, true),
          or(eq(apiKeys.teamId, this.namespace), isNull(apiKeys.teamId))
        )
      );
  }

  /** Set or clear a key's expiration */
  async updateKeyExpiry(keyId: string, expiresAt: Date | null): Promise<void> {
    await this.db
      .update(apiKeys)
      .set({ expiresAt, updatedAt: new Date() })
      .where(
        and(
          eq(apiKeys.id, keyId),
          eq(apiKeys.isActive, true),
          or(eq(apiKeys.teamId, this.namespace), isNull(apiKeys.teamId))
        )
      );
  }

  // ── Lifecycle ──

  async disconnect(): Promise<void> {
    if (this.ownsConnection) {
      await this.pool.end();
    }
  }

  // ── Private ──

  private rowToApiKey(row: typeof apiKeys.$inferSelect): ApiKey {
    let decryptedValue: string;
    if (row.encryptionMode === 'envelope') {
      // Envelope-encrypted keys are decrypted at acquire-time using both secrets (bank locker model).
      // Pass through the raw encrypted blob — the acquire handler handles decryption.
      decryptedValue = row.keyValue;
    } else {
      try {
        decryptedValue = decrypt(row.keyValue, this.encryptionKey);
      } catch {
        throw new Error(`Failed to decrypt key ${row.id} — encryption key may have changed`);
      }
    }

    return {
      id: row.id,
      teamId: row.teamId,
      provider: row.provider,
      value: decryptedValue,
      label: row.label,
      priority: row.priority,
      isGlobal: row.teamId === null,
      expiresAt: row.expiresAt,
    };
  }
}
