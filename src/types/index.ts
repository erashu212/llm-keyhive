export type RoutingStrategy = 'round-robin' | 'least-used' | 'random' | 'priority';

export type HealthState = 'rate_limited' | 'quota_exhausted' | 'invalid' | 'circuit_open';

export type KeyhiveEvent =
  | { type: 'key:acquired'; keyId: string; provider: string; isGlobal: boolean }
  | { type: 'key:rate_limited'; keyId: string; provider: string; ttlMs: number }
  | { type: 'key:quota_exhausted'; keyId: string; provider: string }
  | { type: 'key:invalid'; keyId: string; provider: string }
  | { type: 'key:circuit_open'; keyId: string; provider: string; failureCount: number }
  | { type: 'key:recovered'; keyId: string; provider: string }
  | { type: 'key:added'; keyId: string; provider: string; isGlobal: boolean }
  | { type: 'key:removed'; keyId: string; provider: string }
  | { type: 'key:expired'; keyId: string; provider: string }
  | { type: 'key:rotated'; keyId: string; newKeyId: string; provider: string }
  | { type: 'pool:exhausted'; provider: string; namespace: string }
  | { type: 'rate_limit:exceeded'; namespace: string; limit: number }
  | { type: 'error'; error: Error; context: string };

export type KeyhiveEventHandler = (event: KeyhiveEvent) => void;

export interface KeyManagerConfig {
  /** Mandatory team/project namespace — isolates keys in Redis and Postgres */
  namespace: string;
  /** Postgres connection URL (required) */
  postgres: { url: string };
  /**
   * Redis connection URL (optional).
   * When provided: distributed health, atomic counters, cross-instance coordination.
   * When omitted: in-memory state (single-instance only).
   */
  redis?: { url: string };
  /**
   * Secret for encrypting API keys at rest in Postgres (AES-256-GCM).
   * Required — Keyhive refuses to store plain-text keys.
   */
  encryptionKey: string;
  /**
   * Secret required for admin operations (addKey, removeKey).
   * Read operations (getKey, reportSuccess/Error) don't require this.
   */
  adminSecret?: string;
  /** Key selection strategy (default: 'round-robin') */
  strategy?: RoutingStrategy;
  /** Per-team rate limiting */
  rateLimit?: {
    maxRequests: number;
    windowMs: number;
  };
  /** Cooldown durations in ms */
  cooldown?: {
    rateLimited?: number;
    quotaExhausted?: number;
  };
  /** Max jitter in ms added to cooldown TTLs to prevent thundering herd (default: 10000) */
  jitter?: number;
  /** Circuit breaker config */
  circuitBreaker?: {
    threshold?: number;
    window?: number;
    cooldown?: number;
  };
  /** How often to refresh the key cache from Postgres in ms (default: 30000) */
  cacheTtlMs?: number;
  /** Event handler for observability */
  onEvent?: KeyhiveEventHandler;
}

export interface ResolvedConfig {
  namespace: string;
  postgres: { url: string };
  redis: { url: string } | null;
  encryptionKey: Buffer;
  adminSecret: string | null;
  strategy: RoutingStrategy;
  rateLimit: { maxRequests: number; windowMs: number } | null;
  cooldown: { rateLimited: number; quotaExhausted: number };
  jitter: number;
  circuitBreaker: { threshold: number; window: number; cooldown: number };
  cacheTtlMs: number;
  onEvent: KeyhiveEventHandler;
}

export interface ApiKey {
  id: string;
  teamId: string | null;
  provider: string;
  value: string;
  label: string | null;
  priority: number;
  isGlobal: boolean;
  expiresAt: Date | null;
}

export interface KeyReport {
  status: number;
  /** Retry-After value in seconds (from HTTP header) */
  retryAfter?: number;
}

export interface PoolHealthEntry {
  total: number;
  healthy: number;
  rateLimited: number;
  exhausted: number;
  invalid: number;
  circuitOpen: number;
  expired: number;
}

export interface PoolHealth {
  [provider: string]: {
    dedicated: PoolHealthEntry;
    global: PoolHealthEntry;
  };
}
