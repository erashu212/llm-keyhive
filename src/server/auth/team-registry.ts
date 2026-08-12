import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { asc, eq } from 'drizzle-orm';
import { teams } from '../../storage/schema.js';

export interface Team {
  namespace: string;
  tokenHash: string;
  createdAt: Date;
}

/** Public team inventory row — never includes token material or hashes. */
export interface TeamSummary {
  namespace: string;
  createdAt: Date;
}

/**
 * Team registry — backed by Postgres so teams survive server restarts.
 * Uses HMAC hashing + timing-safe comparison to prevent token enumeration.
 */
export class TeamRegistry {
  private db: ReturnType<typeof drizzle>;
  // In-memory cache of tokenHash → namespace for fast lookup
  private tokenCache = new Map<string, string>();
  private loaded = false;

  constructor(private pool: Pool) {
    this.db = drizzle(pool);
  }

  /** Load all token hashes into memory cache on first use */
  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    const rows = await this.db.select().from(teams);
    for (const row of rows) {
      this.tokenCache.set(row.tokenHash, row.namespace);
    }
    this.loaded = true;
  }

  async register(namespace: string): Promise<{ teamToken: string }> {
    await this.ensureLoaded();

    // Check if already exists
    const existing = await this.db
      .select()
      .from(teams)
      .where(eq(teams.namespace, namespace))
      .limit(1);

    if (existing.length > 0) {
      throw new Error(`Team "${namespace}" already registered`);
    }

    const teamToken = randomBytes(32).toString('hex');
    const tokenHash = this.hashToken(teamToken);

    await this.db.insert(teams).values({
      namespace,
      tokenHash,
      metadata: {},
    });

    this.tokenCache.set(tokenHash, namespace);
    return { teamToken };
  }

  async validateToken(teamToken: string): Promise<string | null> {
    await this.ensureLoaded();

    const inputHash = this.hashToken(teamToken);
    const inputBuf = Buffer.from(inputHash, 'hex');

    // Timing-safe: iterate all entries to prevent enumeration
    let found: string | null = null;
    for (const [storedHash, namespace] of this.tokenCache) {
      const storedBuf = Buffer.from(storedHash, 'hex');
      if (storedBuf.length === inputBuf.length && timingSafeEqual(storedBuf, inputBuf)) {
        found = namespace;
      }
    }
    return found;
  }

  async hasTeam(namespace: string): Promise<boolean> {
    await this.ensureLoaded();
    for (const ns of this.tokenCache.values()) {
      if (ns === namespace) return true;
    }
    return false;
  }

  /**
   * Operator inventory of registered namespaces.
   * Reads Postgres (not only the token cache) so multi-replica registrations appear.
   * Does not return token hashes or plaintext tokens.
   */
  async listTeams(): Promise<TeamSummary[]> {
    const rows = await this.db
      .select({
        namespace: teams.namespace,
        createdAt: teams.createdAt,
      })
      .from(teams)
      .orderBy(asc(teams.createdAt));
    return rows;
  }

  private hashToken(token: string): string {
    return createHmac('sha256', 'keyhive:team-token').update(token).digest('hex');
  }
}
