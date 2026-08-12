import { describe, it, expect } from 'vitest';
import {
  adminAuthorized,
  extractAdminCredential,
  adminSecretInsecure,
} from '../src/server/auth/admin.js';

describe('adminAuthorized', () => {
  it('accepts an exact match', () => {
    expect(adminAuthorized('secret-one', 'secret-one')).toBe(true);
  });

  it('rejects wrong secret without throwing on length mismatch', () => {
    expect(adminAuthorized('short', 'a-much-longer-secret')).toBe(false);
    expect(adminAuthorized('a-much-longer-secret', 'short')).toBe(false);
  });

  it('rejects missing values', () => {
    expect(adminAuthorized(undefined, 'secret')).toBe(false);
    expect(adminAuthorized('secret', undefined)).toBe(false);
    expect(adminAuthorized('', 'secret')).toBe(false);
    expect(adminAuthorized('secret', '')).toBe(false);
  });
});

describe('extractAdminCredential', () => {
  it('prefers Bearer token', () => {
    expect(
      extractAdminCredential('Bearer abc123', 'header-secret'),
    ).toBe('abc123');
  });

  it('falls back to X-Keyhive-Admin', () => {
    expect(extractAdminCredential(undefined, ' header-secret ')).toBe(
      'header-secret',
    );
  });

  it('returns undefined when neither is set', () => {
    expect(extractAdminCredential(undefined, undefined)).toBeUndefined();
    expect(extractAdminCredential('Basic x', '')).toBeUndefined();
  });
});

describe('adminSecretInsecure', () => {
  it('refuses documented placeholders in prod', () => {
    expect(adminSecretInsecure('your-admin-secret-here', 'prod')).toBe(true);
    expect(adminSecretInsecure('example-admin-secret', 'production')).toBe(true);
    expect(adminSecretInsecure('your-admin-secret-here', 'dev')).toBe(false);
    expect(adminSecretInsecure('real-entropy-secret-value', 'prod')).toBe(false);
    expect(adminSecretInsecure('your-admin-secret-here', 'dev', true)).toBe(true);
  });
});
