export { createKeyManager } from './client.js';
export type { KeyManager } from './client.js';
export type { KeyInfo } from './storage/postgres.js';
export type {
  KeyManagerConfig,
  ApiKey,
  HealthState,
  RoutingStrategy,
  PoolHealth,
  PoolHealthEntry,
  KeyReport,
  KeyhiveEvent,
  KeyhiveEventHandler,
} from './types/index.js';
export {
  KeyhiveError,
  AllKeysExhausted,
  RateLimitExceeded,
  NamespaceRequired,
  EncryptionKeyRequired,
  AdminSecretRequired,
  KeyNotFound,
  NoKeysConfigured,
  InvalidProvider,
  KeyExpired,
} from './errors/index.js';
export { apiKeys, usageLogs, keyEvents, teams } from './storage/schema.js';
