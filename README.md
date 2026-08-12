# Keyhive

Stop losing requests to 429s. Pool your LLM API keys, rotate automatically, recover gracefully.

Keyhive is an in-process library that manages multiple API keys for any LLM provider. It hands out healthy keys, learns from failures, and automatically retires and recovers keys based on HTTP status codes. You keep using your own SDK — Keyhive just manages the keys.

## Prerequisites

- **Node.js >= 18**
- **PostgreSQL** — Keyhive stores encrypted keys and usage logs
- **Redis** (optional) — for multi-instance coordination

## Install

```bash
# From GitHub
npm install github:rigour-labs/keyhive
```

## Database Setup

Keyhive needs 4 tables in your Postgres. Pick one approach:

**Option A: Raw SQL** (no extra dependencies)

```sql
CREATE TABLE api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id TEXT,
  provider TEXT NOT NULL,
  key_value TEXT NOT NULL,
  key_salt TEXT,
  encryption_mode TEXT NOT NULL DEFAULT 'symmetric',
  label TEXT,
  priority INTEGER NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT true,
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_keys_team_provider ON api_keys (team_id, provider) WHERE is_active = true;
CREATE INDEX idx_keys_global_provider ON api_keys (provider) WHERE team_id IS NULL AND is_active = true;

CREATE TABLE usage_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key_id UUID REFERENCES api_keys(id),
  team_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  status TEXT NOT NULL,
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_usage_team_time ON usage_logs (team_id, created_at);

CREATE TABLE key_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key_id UUID REFERENCES api_keys(id),
  team_id TEXT,
  event_type TEXT NOT NULL,
  details JSONB DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE teams (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  namespace TEXT NOT NULL UNIQUE,
  token_hash TEXT NOT NULL,
  rate_limit JSONB,
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
```

**Option B: Drizzle Kit** (if you already use Drizzle)

```typescript
// drizzle.config.ts
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  schema: './node_modules/keyhive/dist/storage/schema.js',
  out: './migrations',
  dialect: 'postgresql',
  dbCredentials: { url: process.env.DATABASE_URL! },
});
```

```bash
npx drizzle-kit push
```

## Quick Start

```typescript
import { createKeyManager } from 'keyhive';

const km = createKeyManager({
  namespace: 'my-team',
  encryptionKey: process.env.KEYHIVE_SECRET!,
  postgres: { url: process.env.DATABASE_URL! },
  adminSecret: process.env.KEYHIVE_ADMIN_SECRET,
});

// Add keys (once, then they're persisted in Postgres)
await km.addKey({ provider: 'openai', key: 'sk-key-1', label: 'Prod #1' });
await km.addKey({ provider: 'openai', key: 'sk-key-2', label: 'Prod #2' });
```

### With OpenAI

```typescript
import OpenAI from 'openai';

const key = await km.getKey('openai');
const openai = new OpenAI({ apiKey: key.value });

try {
  const res = await openai.chat.completions.create({
    model: 'gpt-4o',
    messages: [{ role: 'user', content: 'Hello' }],
  });
  km.reportSuccess(key.id, 'openai');
} catch (err) {
  km.reportError(key.id, { status: err.status ?? 500 }, 'openai');
  throw err;
}
```

### With Anthropic

```typescript
import Anthropic from '@anthropic-ai/sdk';

const key = await km.getKey('anthropic');
const client = new Anthropic({ apiKey: key.value });

try {
  const msg = await client.messages.create({
    model: 'claude-sonnet-4-20250514',
    max_tokens: 1024,
    messages: [{ role: 'user', content: 'Hello' }],
  });
  km.reportSuccess(key.id, 'anthropic');
} catch (err) {
  km.reportError(key.id, { status: err.status ?? 500 }, 'anthropic');
  throw err;
}
```

### Error Handling

```typescript
import { AllKeysExhausted, RateLimitExceeded } from 'keyhive';

try {
  const key = await km.getKey('openai');
} catch (err) {
  if (err instanceof AllKeysExhausted) {
    // All keys are unhealthy — back off and retry later
    console.error(`No healthy keys for ${err.provider}`);
  } else if (err instanceof RateLimitExceeded) {
    // Team rate limit hit
    console.error(`Rate limited: ${err.limit} req/${err.windowMs}ms`);
  }
}
```

### Observability

```typescript
const km = createKeyManager({
  // ...required config
  onEvent: (event) => {
    switch (event.type) {
      case 'key:rate_limited':
        console.warn(`Key ${event.keyId} rate-limited for ${event.ttlMs}ms`);
        break;
      case 'pool:exhausted':
        console.error(`All keys exhausted for ${event.provider}`);
        break;
      case 'key:recovered':
        console.info(`Key ${event.keyId} recovered`);
        break;
    }
  },
});
```

## How It Works

```
Your app calls getKey("openai")
    |
    v
Rate limit check --> over limit? --> throw RateLimitExceeded
    |
    v
Load keys from cache (refreshes from Postgres every 30s)
    |
    v
Filter out unhealthy keys (rate-limited, exhausted, invalid, circuit-open)
    |
    v
Try dedicated keys first --> all unhealthy? --> try global keys
    |
    v
Route using strategy (round-robin | least-used | random | priority)
    |
    v
Return decrypted key --> your app uses it with any SDK
```

When you call `reportError`, Keyhive maps the HTTP status to an action:

| Status | What happens | Recovery |
|--------|-------------|----------|
| 429 | Key sidelined for 60s (configurable) | Automatic (TTL expires) |
| 402, 409 | Key sidelined for 1hr (configurable) | Automatic (TTL expires) |
| 401, 403 | Key marked invalid | Manual (`resetKey()`) |
| 5xx | Circuit breaker counts failure; opens after 5 hits | Automatic (2min cooldown) |

All cooldowns include random jitter to prevent thundering herd on recovery.

## Features

- **4 routing strategies** — round-robin, least-used, random, priority
- **Team isolation** — mandatory namespace; dedicated keys per team with global fallback pool
- **Encryption at rest** — AES-256-GCM; Keyhive refuses to store plain-text keys
- **Redis optional** — add Redis for multi-instance coordination, or run single-instance with in-memory state
- **Events** — subscribe to key lifecycle events for observability
- **Admin auth** — `addKey`/`removeKey` require admin secret; `getKey`/`report` don't
- **SaaS server mode** — run Keyhive as a shared HTTP service with bank-locker encryption

## API

| Method | Description |
|--------|------------|
| `getKey(provider)` | Get next healthy key (dedicated first, then global) |
| `reportSuccess(keyId, provider?)` | Mark key as healthy |
| `reportError(keyId, { status, retryAfter? }, provider?)` | Sideline key based on HTTP status |
| `addKey({ provider, key, label?, priority?, global? })` | Add a key (requires admin secret) |
| `removeKey(keyId)` | Soft-delete a key (requires admin secret) |
| `resetKey(keyId)` | Clear health flags (recover an invalid key) |
| `listKeys(provider?)` | List keys without exposing decrypted values |
| `getKeyHealth(keyId)` | Check a specific key's health state |
| `getPoolHealth()` | Health summary by provider (dedicated vs global) |
| `shutdown()` | Flush logs, disconnect |

## Configuration

```typescript
createKeyManager({
  // Required
  namespace: 'my-team',              // Team identifier (alphanumeric, hyphens, underscores)
  encryptionKey: '...',              // For AES-256-GCM encryption at rest
  postgres: { url: '...' },         // Your Postgres

  // Optional
  adminSecret: '...',               // Required for addKey/removeKey
  redis: { url: '...' },            // For multi-instance coordination
  strategy: 'round-robin',          // round-robin | least-used | random | priority
  rateLimit: { maxRequests: 100, windowMs: 60_000 },
  cooldown: { rateLimited: 60_000, quotaExhausted: 3_600_000 },
  jitter: 10_000,                   // Random jitter on cooldowns (0-10s)
  circuitBreaker: { threshold: 5, window: 30_000, cooldown: 120_000 },
  cacheTtlMs: 30_000,               // Key cache refresh interval
  onEvent: (event) => console.log(event),
});
```

## SaaS Server Mode

Run Keyhive as a shared HTTP service for teams that don't embed it in-process. Uses bank-locker encryption where neither the server nor the customer can decrypt keys alone.

```bash
export KEYHIVE_MASTER_KEY="your-server-master-key"
export KEYHIVE_ADMIN_SECRET="your-admin-secret-here"
export DATABASE_URL="postgres://..."
export REDIS_URL="redis://..."  # optional
npm run server
```

Operator inventory (namespaces only — never team tokens):

```bash
curl -s -H "Authorization: Bearer $KEYHIVE_ADMIN_SECRET" \
  http://localhost:3456/teams
# { "items": [ { "namespace": "acme", "created_at": "..." } ] }
```

Connect from any language using the REST API:

```typescript
import { createKeyhiveClient } from 'keyhive/sdk';

const km = await createKeyhiveClient({
  serverUrl: 'https://keys.example.com',
  teamToken: process.env.KEYHIVE_TEAM_TOKEN!,
  customerSecret: process.env.KEYHIVE_CUSTOMER_SECRET!,
});

const key = await km.getKey('openai');
km.reportSuccess(key.id);
```

## Security Architecture — Bank Locker Encryption

Keyhive uses a **two-key encryption model** inspired by bank safe deposit boxes. Neither the server nor the customer can decrypt API keys alone — both must participate simultaneously.

### The Two Secrets

| Secret | Held by | Stored in DB? | Purpose |
|--------|---------|---------------|---------|
| **Customer Secret** | Your app (the tenant) | Never | Your half of the decryption key |
| **Server Secret** | Keyhive server (derived at runtime from `MASTER_KEY` + namespace) | Never | Server's half of the decryption key |

### How Encryption Works

```
                  ┌──────────────────┐     ┌──────────────────┐
                  │  Customer Secret  │     │    Master Key     │
                  │  (your app)       │     │  (env var)        │
                  └────────┬─────────┘     └────────┬─────────┘
                           │                        │
                           │               HMAC-SHA256(masterKey,
                           │                 "keyhive:server-secret:{namespace}")
                           │                        │
                           │                        v
                           │               ┌──────────────────┐
                           │               │  Server Secret    │
                           │               │  (runtime only)   │
                           │               └────────┬─────────┘
                           │                        │
                           v                        v
                  ┌──────────────────────────────────────────┐
                  │  DEK = HMAC(HMAC(serverSecret,           │
                  │              customerSecret), salt)       │
                  │  Requires BOTH secrets + per-key salt     │
                  └────────────────────┬─────────────────────┘
                                       │
                                       v
                              AES-256-GCM encrypt/decrypt
                                       │
                                       v
                            Stored as iv:ciphertext:authTag
```

### Session Flow

```
1. POST /session { customerSecret } + Authorization: Bearer <teamToken>
   → Server validates team, derives sessionKey, returns ephemeral sessionToken (1hr TTL)

2. POST /keys/acquire { provider: "openai" } + X-Session-Token
   → Server reconstructs DEK from session's customerSecret + derived serverSecret
   → Decrypts key, returns plaintext, wipes DEK from memory immediately
```

### Breach Scenarios

| Scenario | Attacker has | Can decrypt keys? |
|----------|-------------|-------------------|
| Database dump | Encrypted blobs + salts | **No** — missing both secrets |
| Customer secret leaked | One half of DEK derivation | **No** — missing server secret |
| Master key leaked | Can derive server secrets | **No** — missing customer secret |
| DB + customer secret | Both halves | **Yes** — requires active breach of two independent systems |

### Additional Hardening

- **Timing-safe comparison** — all token lookups use `timingSafeEqual` to prevent enumeration side-channels
- **No raw token storage** — team tokens and session tokens are HMAC-hashed before storage; originals never touch the DB
- **Memory wiping** — DEKs and session keys are `buffer.fill(0)` after use
- **Auto-expiry** — sessions cleaned every 5 minutes; expired session keys zeroed
- **Secret rotation** — `rotateCustomerSecret()` re-encrypts all keys atomically without exposing plaintext

### What's Stored in the Database

| Column | Content | Encrypted? | Useful to attacker alone? |
|--------|---------|------------|--------------------------|
| `key_value` | API key ciphertext (AES-256-GCM) | **Yes** | No — undecryptable without both secrets |
| `key_salt` | Random per-key salt | No | No — salt alone reveals nothing |
| `encryption_mode` | `symmetric` or `envelope` | No | No — metadata only |
| `provider` | `openai`, `anthropic`, etc. | No | Reveals which providers are used |
| `team_id` | Namespace identifier | No | Reveals team names |
| `token_hash` | HMAC-SHA256 of team token | No | No — hash is irreversible |

**What is NEVER stored:** plain-text API keys, customer secrets, server secrets, master key, session keys.

### Encryption Modes Compared

**Envelope mode (SaaS server)** — recommended for production:
- Two independent secrets must be compromised simultaneously
- Database breach alone is useless — attacker gets encrypted blobs they cannot decrypt
- Master key leak alone is useless — still needs customer secret
- Comparable to AWS KMS envelope encryption

**Symmetric mode (SDK)** — simpler, single-secret:
- Keys encrypted with AES-256-GCM using key derived from `KEYHIVE_MASTER_KEY + namespace`
- If attacker gets both the database dump AND the master key, keys are exposed
- Appropriate when Keyhive runs in-process within your own infrastructure

### Defense in Depth Recommendations

1. **Enable disk encryption** on your Postgres instance (Cloud SQL, RDS, and Azure all support this). Keyhive encrypts values before they reach Postgres, so even without disk encryption the `key_value` column contains ciphertext — but disk encryption adds another layer
2. **Restrict database access** — the Keyhive Postgres user only needs DML privileges (`SELECT`, `INSERT`, `UPDATE`). Run migrations with a separate DDL user
3. **Rotate your master key** periodically — use `rotateCustomerSecret()` to re-encrypt all keys under new material
4. **Never log response bodies** — the `/keys/acquire` endpoint returns decrypted keys over HTTPS by design (the client needs them). Ensure your reverse proxy and APM tools exclude response body logging for this endpoint
5. **Use envelope mode in production** — if you're running Keyhive as a shared service, always use the SaaS server with bank-locker encryption rather than symmetric mode

## Docker

Run the full stack locally with one command:

```bash
docker compose up
```

This starts **Postgres 16**, **Redis 7**, runs migrations, and launches **Keyhive** with healthchecks wired between them. The server is available at `http://localhost:3456`.

### Database Migrations

Migrations are a separate step (industry standard — not baked into server startup):

```bash
# Run migrations (idempotent, safe to run multiple times)
DATABASE_URL=postgres://... node dist/server/migrate.js

# Or via npm
DATABASE_URL=postgres://... npm run db:migrate

# Or via Docker
docker run -e DATABASE_URL=postgres://... ghcr.io/rigour-labs/keyhive:latest node dist/server/migrate.js
```

`docker compose up` handles this automatically — the `migrate` service runs before the server starts.

### Deploy to any cloud

Build and push the image, then set three env vars:

```bash
# Required env vars on your cloud platform
KEYHIVE_MASTER_KEY=<your-master-key>
DATABASE_URL=postgres://user:pass@host:5432/keyhive
REDIS_URL=redis://host:6379          # optional
PORT=3456                            # optional, defaults to 3456
```

The image includes a `HEALTHCHECK` on `GET /livez` — Cloud Run, ECS, and ALB will pick it up automatically.

### GCP Cloud Run

```bash
# 1. Run migrations (one-time, or as a Cloud Run Job before each deploy)
gcloud run jobs create keyhive-migrate \
  --image=ghcr.io/rigour-labs/keyhive:latest \
  --command="node" --args="dist/server/migrate.js" \
  --set-env-vars="DATABASE_URL=postgres://..." \
  --add-cloudsql-instances=PROJECT:REGION:INSTANCE \
  --region=us-central1

gcloud run jobs execute keyhive-migrate --region=us-central1 --wait

# 2. Deploy the server
gcloud run deploy keyhive \
  --image=ghcr.io/rigour-labs/keyhive:latest \
  --port=3456 \
  --set-env-vars="KEYHIVE_MASTER_KEY=...,DATABASE_URL=postgres://...,REDIS_URL=redis://..." \
  --add-cloudsql-instances=PROJECT:REGION:INSTANCE \
  --min-instances=1 \
  --region=us-central1 \
  --allow-unauthenticated

# 3. Verify
curl $(gcloud run services describe keyhive --region=us-central1 --format='value(status.url)')/livez
```

| Platform | Migration | Server |
|----------|-----------|--------|
| **GCP Cloud Run** | Cloud Run Job (see above) | `gcloud run deploy` |
| **AWS ECS/Fargate** | One-off ECS task | ECS Service with task definition |
| **Fly.io** | `fly machine run` with migrate command | `fly launch` |

## Docs

| Document | What's in it |
|----------|-------------|
| [Architecture](./docs/ARCHITECTURE.md) | System design, Mermaid diagrams, component details |
| [Protocol](./PROTOCOL.md) | Redis key schema for cross-language compatibility |
| [Contributing](./CONTRIBUTING.md) | How to contribute |
| [Security](./SECURITY.md) | Vulnerability reporting, encryption design |

## License

AGPL-3.0 — see [LICENSE](./LICENSE) for details.
