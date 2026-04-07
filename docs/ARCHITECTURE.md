# Architecture

## System Overview

```mermaid
graph TB
    App[Your Application] --> KM[createKeyManager]

    KM --> RL[Rate Limiter]
    KM --> KP[Key Pool]
    KM --> HT[Health Tracker]
    KM --> CB[Circuit Breaker]
    KM --> UR[Usage Recorder]

    KP --> KR[Key Router]
    KP --> HT

    RL --> Store
    HT --> Store
    CB --> Store
    KR --> Store
    UR --> PG

    Store{IStore Interface}
    Store -->|distributed| Redis[Redis Store]
    Store -->|single instance| Mem[Memory Store]

    KP --> PG[Postgres Store]

    Redis --> RedisDB[(Redis)]
    PG --> PGDB[(PostgreSQL)]
```

## Request Flow: getKey()

```mermaid
sequenceDiagram
    participant App
    participant KM as KeyManager
    participant RL as Rate Limiter
    participant KP as Key Pool
    participant HT as Health Tracker
    participant KR as Key Router
    participant PG as Postgres
    participant Store as IStore

    App->>KM: getKey("openai")
    KM->>RL: check()

    alt Over limit
        RL-->>App: throw RateLimitExceeded
    end

    KM->>KP: getKey("openai")
    KP->>PG: loadKeys("openai") [cached 30s]
    PG-->>KP: [key1, key2, key3, globalKey1]

    KP->>HT: getHealthBulk([ids])
    HT->>Store: batch GET health states
    Store-->>HT: {key1: null, key2: "rate_limited", key3: null, g1: null}

    Note over KP: Filter: key2 is unhealthy, skip it
    Note over KP: Try dedicated first: [key1, key3]

    KP->>KR: pick([key1, key3])
    KR->>Store: INCR round-robin counter
    Store-->>KR: 3
    KR-->>KP: key1 (index = 3 % 2 = 1... key3)

    KP-->>KM: key3 (decrypted)
    KM-->>App: { id, provider, value, label, isGlobal }
```

## Report Flow: reportError()

```mermaid
sequenceDiagram
    participant App
    participant KM as KeyManager
    participant HT as Health Tracker
    participant CB as Circuit Breaker
    participant UR as Usage Recorder
    participant Store as IStore
    participant PG as Postgres

    App->>KM: reportError(keyId, { status: 429, retryAfter: 60 })

    par Non-blocking
        KM->>HT: reportError(keyId, 429, 60000)
        HT->>Store: SET health:{keyId} "rate_limited" PX 70000
        Note over HT: 60s + random jitter (0-10s)
    and
        KM->>UR: record({ keyId, status: "rate_limited" })
        Note over UR: Buffered, flushed every 5s
    and
        KM->>PG: insertKeyEvent(keyId, "rate_limited")
    end
```

## Key Health Lifecycle

```mermaid
stateDiagram-v2
    [*] --> healthy

    healthy --> rate_limited: HTTP 429
    healthy --> quota_exhausted: HTTP 402/409
    healthy --> invalid: HTTP 401/403
    healthy --> circuit_open: 5+ failures in 30s

    rate_limited --> healthy: TTL expires (60s + jitter)
    quota_exhausted --> healthy: TTL expires (1hr + jitter)
    invalid --> healthy: manual resetKey()
    circuit_open --> healthy: TTL expires (2min + jitter)

    rate_limited --> rate_limited: another 429 (resets TTL)
    circuit_open --> circuit_open: keeps failing
```

## Key Allocation Model

```mermaid
graph TB
    subgraph "API Key Pool"
        subgraph "Team Alpha (dedicated)"
            K1[key-1]
            K2[key-2]
        end

        subgraph "Team Beta (dedicated)"
            K3[key-3]
            K4[key-4]
            K5[key-5]
        end

        subgraph "Global Pool (shared fallback)"
            G1[key-6]
            G2[key-7]
            G3[key-8]
        end
    end

    TeamA[Team Alpha app] --> K1
    TeamA --> K2
    TeamA -.->|fallback| G1
    TeamA -.->|fallback| G2
    TeamA -.->|fallback| G3

    TeamB[Team Beta app] --> K3
    TeamB --> K4
    TeamB --> K5
    TeamB -.->|fallback| G1
    TeamB -.->|fallback| G2
    TeamB -.->|fallback| G3
```

## Storage Architecture

```mermaid
graph LR
    subgraph "IStore Interface"
        direction TB
        IH[IHealthStore]
        IC[ICounterStore]
        IU[IUsageStore]
    end

    subgraph "Redis Implementation"
        RH[Health: SET/GET with PX TTL]
        RC[Counters: INCR + PEXPIRE]
        RU[Usage: ZADD/ZCOUNT sorted sets]
    end

    subgraph "Memory Implementation"
        MH[Health: Map with expiresAt]
        MC[Counters: Map with expiresAt]
        MU[Usage: Map of timestamp arrays]
    end

    IH --> RH
    IC --> RC
    IU --> RU

    IH --> MH
    IC --> MC
    IU --> MU
```

## SaaS Mode: Bank Locker Encryption

```mermaid
sequenceDiagram
    participant Customer
    participant Server as Keyhive SaaS
    participant KMS as Server Memory
    participant DB as Postgres

    Note over Customer: Customer generates their own secret

    Customer->>Server: POST /session {customerSecret}
    Server->>KMS: serverSecret = HMAC(masterKey, namespace)
    Server->>KMS: sessionKey = HKDF(customerSecret + serverSecret)
    Server-->>Customer: {sessionToken} (1hr TTL)

    Note over Customer: Customer adds an API key

    Customer->>Server: POST /keys {key: "sk-..."} + sessionToken
    Server->>KMS: DEK = derive(sessionKey + serverSecret + salt)
    Server->>KMS: encrypted = AES-256-GCM(key, DEK)
    Server->>KMS: wipe DEK from memory
    Server->>DB: store {encrypted, salt} only

    Note over DB: DB has encrypted blob + salt<br/>No customerSecret, no DEK, no serverSecret

    Note over Customer: Customer requests a key

    Customer->>Server: POST /keys/acquire {provider} + sessionToken
    Server->>DB: load {encrypted, salt}
    Server->>KMS: reconstruct DEK from session
    Server->>KMS: decrypt, wipe DEK
    Server-->>Customer: {value: "sk-..."}
```

## Breach Scenarios

```mermaid
graph TB
    subgraph "Database Breach"
        DB_DATA[encrypted_key + salt]
        DB_MISSING[Missing: customerSecret + masterKey]
        DB_RESULT[Cannot decrypt]
    end

    subgraph "Customer Breach"
        C_DATA[customerSecret]
        C_MISSING[Missing: encrypted_key + serverSecret]
        C_RESULT[Cannot decrypt]
    end

    subgraph "Both Breached"
        BOTH[customerSecret + encrypted_key + salt + serverSecret]
        BOTH_RESULT[Can decrypt - same as bank locker]
    end

    DB_DATA --> DB_RESULT
    DB_MISSING --> DB_RESULT
    C_DATA --> C_RESULT
    C_MISSING --> C_RESULT
    BOTH --> BOTH_RESULT
```

## Component Details

### Key Pool
- In-memory cache of keys per provider (refreshes from Postgres every `cacheTtlMs`)
- Splits keys into dedicated (team-scoped) and global (shared)
- Always tries dedicated first, falls back to global
- Throws `AllKeysExhausted` when no healthy keys remain

### Health Tracker
- Stores per-key health state in IStore (Redis or memory) with TTL
- Keys auto-recover when TTL expires — no cleanup needed
- Jitter added to all TTLs to prevent thundering herd on recovery

### Circuit Breaker
- Counts consecutive failures per key in a sliding time window
- Opens circuit (marks key unhealthy) when failures reach threshold
- Resets counter on success or when circuit opens

### Key Router
- Round-robin: atomic INCR counter, works across processes via Redis
- Least-used: picks key with fewest calls in 5-minute sliding window
- Random: uniform random among healthy keys
- Priority: higher priority first, round-robin among equals

### Usage Recorder
- Buffers usage events in memory
- Flushes to Postgres in batches (every 5s or 100 events)
- Non-blocking — never slows down getKey()
- Flush race condition protected with `flushing` flag

### Encryption
- OSS mode: AES-256-GCM with user-provided key (SHA-256 derived)
- SaaS mode: bank locker (dual-key) — customer secret + server secret both required
- Keys encrypted before Postgres write, decrypted on read
- Decryption failure throws error (never falls back to plaintext)

## Database Schema

### api_keys
| Column | Type | Notes |
|--------|------|-------|
| id | UUID | Primary key |
| team_id | TEXT | NULL = global key |
| provider | TEXT | "openai", "anthropic", etc. |
| key_value | TEXT | Encrypted (AES-256-GCM or envelope) |
| key_salt | TEXT | Salt for envelope mode (NULL for symmetric) |
| encryption_mode | TEXT | "symmetric" or "envelope" |
| label | TEXT | Human-readable name |
| priority | INT | Higher = preferred |
| is_active | BOOL | false = soft-deleted |

### usage_logs
| Column | Type | Notes |
|--------|------|-------|
| id | UUID | Primary key |
| key_id | UUID | FK to api_keys |
| team_id | TEXT | Which team used this key |
| status | TEXT | success, rate_limited, etc. |
| error_code | TEXT | HTTP status if error |

### key_events
| Column | Type | Notes |
|--------|------|-------|
| id | UUID | Primary key |
| key_id | UUID | FK to api_keys |
| event_type | TEXT | added, removed, rate_limited, etc. |
| details | JSONB | Additional context |

### teams (SaaS only)
| Column | Type | Notes |
|--------|------|-------|
| id | UUID | Primary key |
| namespace | TEXT | Unique team identifier |
| token_hash | TEXT | HMAC hash of team token |
| rate_limit | JSONB | Per-team rate limit config |

## Redis Key Protocol

All keys prefixed with `keyhive:{namespace}:` for isolation. See [PROTOCOL.md](../PROTOCOL.md) for the full specification.

| Key Pattern | Type | TTL | Purpose |
|-------------|------|-----|---------|
| `keyhive:{ns}:rr:{provider}` | counter | none | Round-robin index |
| `keyhive:{ns}:health:{keyId}` | string | varies | Health state |
| `keyhive:{ns}:cb:{keyId}` | counter | 30s | Circuit breaker failures |
| `keyhive:{ns}:rate:{ns}:{bucket}` | counter | 60s | Team rate limit |
| `keyhive:{ns}:usage:{keyId}` | sorted set | self-trim | Least-used tracking |
