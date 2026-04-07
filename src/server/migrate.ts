import { Client } from 'pg';

/**
 * Standalone migration script — runs CREATE TABLE IF NOT EXISTS for all Keyhive tables.
 * No drizzle-kit dependency needed. Safe to run multiple times (idempotent).
 *
 * Usage:
 *   DATABASE_URL=postgres://... node dist/server/migrate.js
 *   docker run -e DATABASE_URL=... keyhive node dist/server/migrate.js
 */

const DATABASE_URL = process.env['DATABASE_URL'];
if (!DATABASE_URL) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

const client = new Client({ connectionString: DATABASE_URL });

async function migrate(): Promise<void> {
  console.log('Running Keyhive database migrations...');

  await client.connect();

  await client.query(`
    CREATE TABLE IF NOT EXISTS api_keys (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      team_id TEXT,
      provider TEXT NOT NULL,
      key_value TEXT NOT NULL,
      key_salt TEXT,
      encryption_mode TEXT NOT NULL DEFAULT 'symmetric',
      label TEXT,
      priority INTEGER NOT NULL DEFAULT 0,
      is_active BOOLEAN NOT NULL DEFAULT true,
      expires_at TIMESTAMPTZ,
      metadata JSONB DEFAULT '{}',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_keys_team_provider
    ON api_keys (team_id, provider) WHERE is_active = true
  `);

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_keys_global_provider
    ON api_keys (provider) WHERE team_id IS NULL AND is_active = true
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS usage_logs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      key_id UUID REFERENCES api_keys(id),
      team_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      status TEXT NOT NULL,
      error_code TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_usage_team_time
    ON usage_logs (team_id, created_at)
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS teams (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      namespace TEXT NOT NULL UNIQUE,
      token_hash TEXT NOT NULL,
      rate_limit JSONB,
      metadata JSONB DEFAULT '{}',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS key_events (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      key_id UUID REFERENCES api_keys(id),
      team_id TEXT,
      event_type TEXT NOT NULL,
      details JSONB DEFAULT '{}',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  console.log('Migrations complete — all tables ready.');
}

migrate()
  .then(() => client.end())
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Migration failed:', err);
    client.end().then(() => process.exit(1));
  });
