import { createHmac, timingSafeEqual } from 'node:crypto';

/** Documented / example values that must never authorize operator routes in secure envs. */
const INSECURE_ADMIN_PLACEHOLDERS = new Set([
  'your-admin-secret-here',
  'example-admin-secret',
  'changeme',
  'admin',
  'secret',
]);

/**
 * Timing-safe admin credential check.
 * Hashes both sides so unequal lengths cannot throw or leak via early return.
 */
export function adminAuthorized(
  provided: string | undefined | null,
  expected: string | undefined | null,
): boolean {
  if (!provided || !expected) return false;
  const a = createHmac('sha256', 'keyhive:admin').update(provided).digest();
  const b = createHmac('sha256', 'keyhive:admin').update(expected).digest();
  return timingSafeEqual(a, b);
}

/** Prefer Authorization: Bearer, fall back to X-Keyhive-Admin. */
export function extractAdminCredential(
  authorizationHeader: string | undefined,
  adminHeader: string | undefined,
): string | undefined {
  if (authorizationHeader?.startsWith('Bearer ')) {
    const token = authorizationHeader.slice('Bearer '.length).trim();
    if (token) return token;
  }
  const header = adminHeader?.trim();
  return header || undefined;
}

/**
 * True when admin routes must refuse because the configured secret is a
 * documented placeholder and the process is in a secure env (or forced).
 */
export function adminSecretInsecure(
  adminSecret: string | undefined | null,
  env: string | undefined | null = process.env['KEYHIVE_ENV'] ?? process.env['ENV'],
  requireStrict: boolean = process.env['KEYHIVE_REQUIRE_ADMIN_SECRET'] === 'true',
): boolean {
  const secret = adminSecret?.trim();
  if (!secret) return false;
  if (!INSECURE_ADMIN_PLACEHOLDERS.has(secret)) return false;
  const normalized = (env ?? 'dev').trim().toLowerCase();
  return requireStrict || normalized === 'prod' || normalized === 'production' || normalized === 'preprod';
}
