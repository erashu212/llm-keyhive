# Keyhive Redis Protocol

This document defines the shared Redis key schema used by all Keyhive implementations (TypeScript, Python, or any other language). Implementations MUST use exactly these key patterns, data types, and TTL semantics to ensure cross-language compatibility.

Two processes in different languages sharing the same Redis instance and namespace will see each other's state changes immediately.

## Namespace Prefix

All Redis keys are prefixed with:

```
keyhive:{namespace}:
```

Where `{namespace}` is the mandatory team/project identifier passed to `createKeyManager`. This ensures complete isolation between teams sharing the same Redis instance.

The prefix function used internally:

```
keyFn(...parts) => "keyhive:{namespace}:" + parts.join(":")
```

## Key Patterns

### Round-Robin Counter

```
Key:     keyhive:{namespace}:rr:{provider}
Type:    STRING (integer)
TTL:     None (persistent)
```

**Operations:**
- `INCR keyhive:{ns}:rr:{provider}` on each `getKey()` call
- Returns a monotonically increasing integer
- Index into the healthy key list: `(counter - 1) % len(healthy_keys)`

**Notes:**
- The counter grows unbounded but this is safe -- modulo handles wrap-around
- When the priority strategy is used, a separate counter is maintained at `keyhive:{ns}:rr:{provider}:priority` for tie-breaking among equal-priority keys

---

### Health State

```
Key:     keyhive:{namespace}:health:{key_id}
Type:    STRING
Value:   "rate_limited" | "quota_exhausted" | "invalid" | "circuit_open"
TTL:     Varies (see below)
```

**TTL by state:**

| State | TTL | Notes |
|-------|-----|-------|
| `rate_limited` | `retryAfterMs` or `cooldown.rateLimited` (default 60000ms) + jitter | Auto-recovers when TTL expires |
| `quota_exhausted` | `cooldown.quotaExhausted` (default 3600000ms) + jitter | Auto-recovers when TTL expires |
| `invalid` | No TTL (persistent) | Permanent until manual `resetKey()` which issues `DEL` |
| `circuit_open` | `circuitBreaker.cooldown` (default 120000ms) + jitter | Auto-recovers when TTL expires |

**Operations:**
- `SET keyhive:{ns}:health:{key_id} {state} PX {ttlMs}` -- mark unhealthy with TTL
- `SET keyhive:{ns}:health:{key_id} {state}` -- mark unhealthy without TTL (for `invalid`)
- `GET keyhive:{ns}:health:{key_id}` -- check health; `NULL` means healthy
- `DEL keyhive:{ns}:health:{key_id}` -- clear health (on success or manual reset)

**Bulk health check:**
- Use `PIPELINE` with multiple `GET` commands for batch health lookups

**Jitter:**
- All TTLs (except `invalid`) have random jitter added: `ttl + uniform_random(0, jitter)`
- Default jitter range: 0 to 10000ms
- Purpose: prevents thundering herd when multiple instances try to use a key simultaneously after its cooldown expires

**Key health semantics:**
- A key with no Redis entry (`GET` returns `NULL`) is considered healthy
- A key with any value is considered unhealthy and will be skipped by `getKey()`
- When the TTL expires, Redis automatically deletes the key, making it healthy again

---

### Circuit Breaker Counter

```
Key:     keyhive:{namespace}:cb:{key_id}
Type:    STRING (integer)
TTL:     circuitBreaker.window (default 30000ms)
```

**Operations:**
- `INCR keyhive:{ns}:cb:{key_id}` + `PEXPIRE keyhive:{ns}:cb:{key_id} {windowMs}` -- atomically increment and set/refresh TTL (use `PIPELINE`)
- `GET keyhive:{ns}:cb:{key_id}` -- read current failure count
- `DEL keyhive:{ns}:cb:{key_id}` -- reset on success or after circuit opens

**Logic:**
1. On each non-rate-limit error (HTTP 5xx or status 0/timeout), increment the counter
2. The TTL ensures old failures expire outside the window
3. When `count >= threshold` (default 5):
   - Set `keyhive:{ns}:health:{key_id}` to `circuit_open` with TTL
   - `DEL keyhive:{ns}:cb:{key_id}` (reset counter)
4. On success: `DEL keyhive:{ns}:cb:{key_id}` (reset counter)

**Note:** Only 5xx and timeout (status 0) errors feed the circuit breaker. Rate-limit (429), quota (402/409), and auth (401/403) errors are handled by the health tracker directly.

---

### Rate Limiter

```
Key:     keyhive:{namespace}:rate:{namespace}:{bucket}
Type:    STRING (integer)
TTL:     rateLimit.windowMs (the configured window duration)
```

**Bucket calculation:**

```
bucket = floor(now_ms / windowMs)
```

Where `now_ms` is the current Unix timestamp in milliseconds and `windowMs` is the configured rate limit window.

**Operations:**
- `INCR keyhive:{ns}:rate:{namespace}:{bucket}` + `PEXPIRE ... {windowMs}` -- atomically increment and set TTL (use `PIPELINE`)
- If the returned count exceeds `maxRequests`, reject the request with `RateLimitExceeded`

**Notes:**
- The rate limiter is checked BEFORE `getKey()` touches any keys, so a rate-limited team never affects key health
- The bucket-based approach provides approximate sliding windows; each bucket covers exactly one window period
- Old buckets automatically expire via TTL
- The `{namespace}` appears twice in the key (once in the prefix, once in the rate segment) because the rate limiter constructs its window key as `{namespace}:{bucket}` internally

---

### Usage Tracking (Least-Used Strategy)

```
Key:     keyhive:{namespace}:usage:{key_id}
Type:    SORTED SET
Score:   Unix timestamp in milliseconds
Member:  Timestamp string (same value as score)
TTL:     Self-trimming (no Redis TTL on the key itself)
```

**Operations:**
- On each key usage:
  ```
  ZADD keyhive:{ns}:usage:{key_id} {now_ms} "{now_ms}"
  ZREMRANGEBYSCORE keyhive:{ns}:usage:{key_id} -inf {now_ms - 300000}
  ```
  (Use `PIPELINE` for atomicity)
- To count recent usage:
  ```
  ZCOUNT keyhive:{ns}:usage:{key_id} {now_ms - 300000} +inf
  ```

**Notes:**
- The 5-minute window (300000ms) is hardcoded in the current implementation
- Old entries are pruned on every write, so the sorted set stays bounded
- This key is only written when the `least-used` strategy is active, but reads may occur regardless
- For bulk lookups, use `PIPELINE` with multiple `ZCOUNT` commands

## Postgres Schema

The Postgres schema is shared across all implementations. It is defined using Drizzle ORM in `src/storage/schema.ts` and applied via `npx drizzle-kit push`.

### api_keys

| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID` | Primary key, auto-generated |
| `team_id` | `TEXT` | Namespace identifier; `NULL` for global keys |
| `provider` | `TEXT` | Provider name (e.g. `openai`, `anthropic`) |
| `key_value` | `TEXT` | Encrypted API key (AES-256-GCM, format: `iv:ciphertext:authTag`, all base64) |
| `label` | `TEXT` | Human-readable label (nullable) |
| `priority` | `INTEGER` | Priority for `priority` strategy (default 0, higher = preferred) |
| `is_active` | `BOOLEAN` | Soft-delete flag (default true) |
| `metadata` | `JSONB` | Arbitrary metadata (default `{}`) |
| `created_at` | `TIMESTAMPTZ` | Auto-set on insert |
| `updated_at` | `TIMESTAMPTZ` | Auto-set on insert, updated on modification |

**Indexes:**
- `idx_keys_team_provider` on `(team_id, provider)` where `is_active = true`
- `idx_keys_global_provider` on `(provider)` where `team_id IS NULL AND is_active = true`

**Query pattern for loading keys:**
```sql
SELECT * FROM api_keys
WHERE provider = $1
  AND is_active = true
  AND (team_id = $namespace OR team_id IS NULL)
```

### usage_logs

| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID` | Primary key, auto-generated |
| `key_id` | `UUID` | FK to `api_keys.id` |
| `team_id` | `TEXT` | Namespace identifier |
| `provider` | `TEXT` | Provider name |
| `status` | `TEXT` | `success`, `rate_limited`, `quota_exhausted`, `auth_error`, `error` |
| `error_code` | `TEXT` | HTTP status code as string (nullable) |
| `created_at` | `TIMESTAMPTZ` | Auto-set on insert |

**Index:** `idx_usage_team_time` on `(team_id, created_at)`

### key_events

| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID` | Primary key, auto-generated |
| `key_id` | `UUID` | FK to `api_keys.id` |
| `team_id` | `TEXT` | Namespace identifier (nullable) |
| `event_type` | `TEXT` | `added`, `removed`, `rate_limited`, `recovered`, `invalidated`, `circuit_open` |
| `details` | `JSONB` | Event-specific data (default `{}`) |
| `created_at` | `TIMESTAMPTZ` | Auto-set on insert |

## Encryption Format

API keys are encrypted using AES-256-GCM before storage in Postgres. The encryption key is derived from the user-provided `encryptionKey` string via SHA-256 (producing exactly 32 bytes).

**Encrypted value format:**
```
{iv_base64}:{ciphertext_base64}:{auth_tag_base64}
```

- **IV**: 12 random bytes, base64-encoded
- **Ciphertext**: the encrypted API key, base64-encoded
- **Auth tag**: 16-byte GCM authentication tag, base64-encoded

Implementations MUST:
1. Generate a fresh random IV for every encryption
2. Use AES-256-GCM with 12-byte IV and 16-byte auth tag
3. Derive the 32-byte key from the user string using SHA-256
4. Store the three parts joined by `:` as a single TEXT column value

## Implementing in Another Language

To build a compatible Keyhive client in Python, Go, Rust, or any other language:

1. **Redis keys**: Use exactly the key patterns, data types, and TTL semantics described above. The prefix function is `keyhive:{namespace}:{parts joined by colon}`.

2. **Postgres schema**: Use the same table structure. Apply it via Drizzle (`npx drizzle-kit push`) or create the tables manually matching the column definitions above.

3. **Encryption**: Implement AES-256-GCM with SHA-256 key derivation. Use the `iv:ciphertext:tag` format with base64 encoding.

4. **Health check**: A key is healthy if and only if `GET keyhive:{ns}:health:{key_id}` returns `NULL`.

5. **Round-robin**: Use `INCR` on the provider counter. Index = `(value - 1) % len(keys)`.

6. **Rate limiting**: Compute the bucket, `INCR` the counter, reject if over limit. Check rate limit BEFORE selecting a key.

7. **Circuit breaker**: `INCR` on 5xx/timeout errors only. Open circuit when `count >= threshold`. Reset on success.

8. **Least-used**: `ZADD` timestamps into a sorted set, `ZCOUNT` the 5-minute window, pick the key with the lowest count.

### Python Example (Pseudocode)

```python
import redis
import hashlib
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
import os, base64, math, time

class KeyhiveClient:
    def __init__(self, namespace: str, redis_url: str, encryption_key: str):
        self.ns = namespace
        self.r = redis.from_url(redis_url)
        self.enc_key = hashlib.sha256(encryption_key.encode()).digest()

    def _key(self, *parts: str) -> str:
        return f"keyhive:{self.ns}:{':'.join(parts)}"

    def get_health(self, key_id: str) -> str | None:
        return self.r.get(self._key("health", key_id))

    def set_health(self, key_id: str, state: str, ttl_ms: int):
        if ttl_ms > 0:
            self.r.set(self._key("health", key_id), state, px=ttl_ms)
        else:
            self.r.set(self._key("health", key_id), state)

    def clear_health(self, key_id: str):
        self.r.delete(self._key("health", key_id))

    def incr_round_robin(self, provider: str) -> int:
        return self.r.incr(self._key("rr", provider))

    def check_rate_limit(self, max_req: int, window_ms: int):
        bucket = math.floor(time.time() * 1000 / window_ms)
        window_key = f"{self.ns}:{bucket}"
        k = self._key("rate", window_key)
        pipe = self.r.pipeline()
        pipe.incr(k)
        pipe.pexpire(k, window_ms)
        count, _ = pipe.execute()
        if count > max_req:
            raise Exception("RateLimitExceeded")

    def encrypt(self, plaintext: str) -> str:
        iv = os.urandom(12)
        aesgcm = AESGCM(self.enc_key)
        ct = aesgcm.encrypt(iv, plaintext.encode(), None)
        # ct includes the 16-byte tag appended by the library
        ciphertext = ct[:-16]
        tag = ct[-16:]
        return f"{base64.b64encode(iv).decode()}:{base64.b64encode(ciphertext).decode()}:{base64.b64encode(tag).decode()}"

    def decrypt(self, encrypted: str) -> str:
        iv_b64, ct_b64, tag_b64 = encrypted.split(":")
        iv = base64.b64decode(iv_b64)
        ct = base64.b64decode(ct_b64)
        tag = base64.b64decode(tag_b64)
        aesgcm = AESGCM(self.enc_key)
        return aesgcm.decrypt(iv, ct + tag, None).decode()
```

This pseudocode client is fully compatible with the TypeScript implementation -- both will read and write the same Redis keys and decrypt the same Postgres values.
