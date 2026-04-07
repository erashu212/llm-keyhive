import {
  pgTable,
  uuid,
  text,
  integer,
  boolean,
  jsonb,
  timestamp,
  index,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export const apiKeys = pgTable(
  'api_keys',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    teamId: text('team_id'), // NULL = global key (any team can use)
    provider: text('provider').notNull(),
    keyValue: text('key_value').notNull(), // encrypted API key
    keySalt: text('key_salt'), // salt for bank locker mode (NULL = symmetric mode)
    encryptionMode: text('encryption_mode').default('symmetric').notNull(), // 'symmetric' | 'envelope'
    label: text('label'),
    priority: integer('priority').default(0).notNull(),
    isActive: boolean('is_active').default(true).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }), // NULL = never expires
    metadata: jsonb('metadata').default({}).$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_keys_team_provider').on(table.teamId, table.provider).where(sql`${table.isActive} = true`),
    index('idx_keys_global_provider').on(table.provider).where(sql`${table.teamId} IS NULL AND ${table.isActive} = true`),
  ]
);

export const usageLogs = pgTable(
  'usage_logs',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    keyId: uuid('key_id').references(() => apiKeys.id),
    teamId: text('team_id').notNull(),
    provider: text('provider').notNull(),
    status: text('status').notNull(), // 'success', 'rate_limited', 'quota_exhausted', 'auth_error', 'error'
    errorCode: text('error_code'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_usage_team_time').on(table.teamId, table.createdAt),
  ]
);

export const teams = pgTable('teams', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  namespace: text('namespace').notNull().unique(),
  tokenHash: text('token_hash').notNull(), // HMAC hash of team_token
  rateLimit: jsonb('rate_limit').$type<{ maxRequests: number; windowMs: number } | null>(),
  metadata: jsonb('metadata').default({}).$type<Record<string, unknown>>(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const keyEvents = pgTable('key_events', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  keyId: uuid('key_id').references(() => apiKeys.id),
  teamId: text('team_id'),
  eventType: text('event_type').notNull(), // 'added', 'removed', 'rate_limited', 'recovered', 'invalidated', 'circuit_open'
  details: jsonb('details').default({}).$type<Record<string, unknown>>(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});
