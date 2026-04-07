/**
 * Keyhive -- Basic Usage Example
 *
 * Demonstrates the full lifecycle: configuration, adding keys, getting keys
 * in a loop, reporting outcomes, checking pool health, resetting keys, and
 * graceful shutdown.
 *
 * Prerequisites:
 *   1. Postgres running with schema pushed:
 *        export DATABASE_URL="postgres://user:pass@localhost:5432/mydb"
 *        npx drizzle-kit push
 *   2. (Optional) Redis running for distributed mode:
 *        export REDIS_URL="redis://localhost:6379"
 *
 * Run:
 *   npx tsx examples/basic-usage.ts
 */

import {
  createKeyManager,
  AllKeysExhausted,
  RateLimitExceeded,
} from '../src/index.js';
import type { KeyhiveEvent } from '../src/index.js';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const POSTGRES_URL =
  process.env['DATABASE_URL'] ??
  'postgres://keyhive:keyhive_secret@localhost:5432/keyhive';

// Redis is optional. Omit to use the in-memory store (single-instance only).
const REDIS_URL = process.env['REDIS_URL'];

const ENCRYPTION_KEY =
  process.env['KEYHIVE_ENCRYPTION_KEY'] ?? 'example-encryption-key-change-me';

const ADMIN_SECRET =
  process.env['KEYHIVE_ADMIN_SECRET'] ?? 'example-admin-secret';

// ---------------------------------------------------------------------------
// Event handler for observability
// ---------------------------------------------------------------------------

function onEvent(event: KeyhiveEvent): void {
  switch (event.type) {
    case 'key:acquired':
      console.log(
        `  [event] key:acquired  provider=${event.provider} global=${event.isGlobal}`
      );
      break;
    case 'key:rate_limited':
      console.log(
        `  [event] key:rate_limited  keyId=${event.keyId} ttl=${event.ttlMs}ms`
      );
      break;
    case 'key:quota_exhausted':
      console.log(`  [event] key:quota_exhausted  keyId=${event.keyId}`);
      break;
    case 'key:invalid':
      console.log(`  [event] key:invalid  keyId=${event.keyId}`);
      break;
    case 'key:circuit_open':
      console.log(
        `  [event] key:circuit_open  keyId=${event.keyId} failures=${event.failureCount}`
      );
      break;
    case 'key:recovered':
      console.log(`  [event] key:recovered  keyId=${event.keyId}`);
      break;
    case 'key:added':
      console.log(
        `  [event] key:added  keyId=${event.keyId} global=${event.isGlobal}`
      );
      break;
    case 'key:removed':
      console.log(`  [event] key:removed  keyId=${event.keyId}`);
      break;
    case 'key:expired':
      console.log(`  [event] key:expired  keyId=${event.keyId} provider=${event.provider}`);
      break;
    case 'key:rotated':
      console.log(`  [event] key:rotated  keyId=${event.keyId} provider=${event.provider}`);
      break;
    case 'pool:exhausted':
      console.log(
        `  [event] pool:exhausted  provider=${event.provider} namespace=${event.namespace}`
      );
      break;
    case 'rate_limit:exceeded':
      console.log(
        `  [event] rate_limit:exceeded  namespace=${event.namespace} limit=${event.limit}`
      );
      break;
    case 'error':
      console.error(
        `  [event] error  context=${event.context} message=${event.error.message}`
      );
      break;
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  // 1. Create a key manager with full configuration
  console.log('Creating key manager...');
  const km = createKeyManager({
    namespace: 'team-alpha',
    encryptionKey: ENCRYPTION_KEY,
    adminSecret: ADMIN_SECRET,
    postgres: { url: POSTGRES_URL },
    redis: REDIS_URL ? { url: REDIS_URL } : undefined,
    strategy: 'round-robin',
    rateLimit: {
      maxRequests: 100,
      windowMs: 60_000,
    },
    cooldown: {
      rateLimited: 60_000,
      quotaExhausted: 3_600_000,
    },
    jitter: 10_000,
    circuitBreaker: {
      threshold: 5,
      window: 30_000,
      cooldown: 120_000,
    },
    cacheTtlMs: 30_000,
    onEvent,
  });

  try {
    // ------------------------------------------------------------------
    // 2. Add keys (normally a one-time admin operation, not per-startup)
    // ------------------------------------------------------------------
    console.log('\n--- Adding keys ---');

    // Dedicated keys: scoped to the "team-alpha" namespace
    const key1 = await km.addKey({
      provider: 'openai',
      key: 'sk-team-alpha-key-001',
      label: 'Team Alpha Key #1',
      priority: 10,
    });
    console.log(`Added dedicated key: ${key1.label} (id=${key1.id})`);

    const key2 = await km.addKey({
      provider: 'openai',
      key: 'sk-team-alpha-key-002',
      label: 'Team Alpha Key #2',
      priority: 5,
    });
    console.log(`Added dedicated key: ${key2.label} (id=${key2.id})`);

    // Global key: available to all namespaces as a fallback
    const globalKey = await km.addKey({
      provider: 'openai',
      key: 'sk-global-shared-001',
      label: 'Global Shared Key',
      global: true,
    });
    console.log(`Added global key: ${globalKey.label} (id=${globalKey.id})`);

    // ------------------------------------------------------------------
    // 3. Get keys in a loop (simulating real API calls)
    // ------------------------------------------------------------------
    console.log('\n--- Getting keys (round-robin) ---');

    for (let i = 0; i < 5; i++) {
      const key = await km.getKey('openai');
      console.log(
        `Request ${i + 1}: got "${key.label}" (global=${key.isGlobal}, priority=${key.priority})`
      );

      // In a real application, you would use the key with your SDK:
      //
      //   import OpenAI from 'openai';
      //   const openai = new OpenAI({ apiKey: key.value });
      //   try {
      //     const completion = await openai.chat.completions.create({
      //       model: 'gpt-4o',
      //       messages: [{ role: 'user', content: 'Hello' }],
      //     });
      //     km.reportSuccess(key.id);
      //   } catch (err) {
      //     if (err instanceof OpenAI.APIError) {
      //       km.reportError(key.id, {
      //         status: err.status ?? 500,
      //         retryAfter: parseRetryAfter(err.headers),
      //       });
      //     }
      //   }

      km.reportSuccess(key.id);
    }

    // ------------------------------------------------------------------
    // 4. Simulate error scenarios
    // ------------------------------------------------------------------
    console.log('\n--- Simulating errors ---');

    // 4a. Rate limit (429)
    console.log('Reporting 429 on key #1...');
    km.reportError(key1.id, { status: 429, retryAfter: 5 });

    // Small delay to let async health update propagate
    await sleep(100);

    // Key #1 should be skipped now
    const afterRateLimit = await km.getKey('openai');
    console.log(
      `After 429: got "${afterRateLimit.label}" (key #1 should be skipped)`
    );

    // 4b. Auth error (401) -- marks key as invalid (permanent)
    console.log('\nReporting 401 on key #2...');
    km.reportError(key2.id, { status: 401 });

    await sleep(100);

    // Both dedicated keys are unhealthy, should fall back to global
    const afterInvalid = await km.getKey('openai');
    console.log(
      `After 401: got "${afterInvalid.label}" (should be global fallback)`
    );

    // ------------------------------------------------------------------
    // 5. Check pool health
    // ------------------------------------------------------------------
    console.log('\n--- Pool health ---');
    const health = await km.getPoolHealth();
    for (const [provider, pools] of Object.entries(health)) {
      console.log(`Provider: ${provider}`);
      console.log(
        `  Dedicated: ${pools.dedicated.healthy}/${pools.dedicated.total} healthy` +
          ` (rateLimited=${pools.dedicated.rateLimited}` +
          ` exhausted=${pools.dedicated.exhausted}` +
          ` invalid=${pools.dedicated.invalid}` +
          ` circuitOpen=${pools.dedicated.circuitOpen})`
      );
      console.log(
        `  Global:    ${pools.global.healthy}/${pools.global.total} healthy` +
          ` (rateLimited=${pools.global.rateLimited}` +
          ` exhausted=${pools.global.exhausted}` +
          ` invalid=${pools.global.invalid}` +
          ` circuitOpen=${pools.global.circuitOpen})`
      );
    }

    // ------------------------------------------------------------------
    // 6. Reset a key (clear health flags)
    // ------------------------------------------------------------------
    console.log('\n--- Resetting key #2 (was invalid) ---');
    await km.resetKey(key2.id);

    const afterReset = await km.getKey('openai');
    console.log(`After reset: got "${afterReset.label}" (key #2 should be back)`);

    // ------------------------------------------------------------------
    // 7. Error handling: AllKeysExhausted
    // ------------------------------------------------------------------
    console.log('\n--- AllKeysExhausted demo ---');

    // Exhaust all keys
    km.reportError(key1.id, { status: 429 });
    km.reportError(key2.id, { status: 401 });
    km.reportError(globalKey.id, { status: 402 });

    await sleep(100);

    try {
      await km.getKey('openai');
    } catch (err) {
      if (err instanceof AllKeysExhausted) {
        console.log(
          `Caught AllKeysExhausted: provider="${err.provider}" namespace="${err.namespace}"`
        );
      }
    }

    // ------------------------------------------------------------------
    // 8. Error handling: RateLimitExceeded
    // ------------------------------------------------------------------
    console.log('\n--- RateLimitExceeded demo ---');

    // ------------------------------------------------------------------
    // 8a. Key expiration — add a key with an expiry date
    // ------------------------------------------------------------------
    console.log('\n--- Key Expiration ---');

    const expiringKey = await km.addKey({
      provider: 'openai',
      key: 'sk-expiring-key',
      label: 'Expiring Key',
      expiresAt: new Date(Date.now() + 86_400_000), // expires in 24 hours
    });
    console.log(`Added expiring key: ${expiringKey.label} (expires=${expiringKey.expiresAt})`);

    // Update expiry to extend it
    await km.updateKeyExpiry(expiringKey.id, new Date(Date.now() + 7 * 86_400_000));
    console.log('Extended expiry to 7 days from now');

    // ------------------------------------------------------------------
    // 8b. Key rotation — swap the API value while keeping the same ID
    // ------------------------------------------------------------------
    console.log('\n--- Key Rotation ---');

    const rotated = await km.rotateKey(key1.id, 'sk-team-alpha-key-001-v2');
    console.log(`Rotated key "${rotated.label}" — health cleared, cache invalidated`);

    // Create a separate manager with a very low rate limit for demonstration
    const strictKm = createKeyManager({
      namespace: 'strict-team',
      encryptionKey: ENCRYPTION_KEY,
      adminSecret: ADMIN_SECRET,
      postgres: { url: POSTGRES_URL },
      redis: REDIS_URL ? { url: REDIS_URL } : undefined,
      strategy: 'round-robin',
      rateLimit: {
        maxRequests: 2,
        windowMs: 60_000,
      },
    });

    try {
      // Add a key so getKey does not throw NoKeysConfigured
      await strictKm.addKey({
        provider: 'openai',
        key: 'sk-strict-team-key',
        label: 'Strict Team Key',
      });

      // First two requests succeed
      await strictKm.getKey('openai');
      await strictKm.getKey('openai');

      // Third request exceeds the rate limit
      try {
        await strictKm.getKey('openai');
      } catch (err) {
        if (err instanceof RateLimitExceeded) {
          console.log(
            `Caught RateLimitExceeded: namespace="${err.namespace}" limit=${err.limit} windowMs=${err.windowMs}`
          );
        }
      }
    } finally {
      await strictKm.shutdown();
    }
  } finally {
    // ------------------------------------------------------------------
    // 9. Graceful shutdown
    // ------------------------------------------------------------------
    console.log('\n--- Shutting down ---');
    await km.shutdown();
    console.log('Done.');
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
