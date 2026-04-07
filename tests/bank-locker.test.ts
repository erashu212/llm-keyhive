import { describe, it, expect } from 'vitest';
import {
  deriveServerSecret,
  deriveDEK,
  encryptKey,
  decryptKey,
  rotateCustomerSecret,
} from '../src/server/crypto/bank-locker.js';

describe('Bank Locker Crypto', () => {
  const masterKey = 'test-master-key-very-secret';
  const namespace = 'team-acme';
  const customerSecret = 'customer-generated-secret-abc';

  it('derives different server secrets for different namespaces', () => {
    const s1 = deriveServerSecret(masterKey, 'team-a');
    const s2 = deriveServerSecret(masterKey, 'team-b');
    expect(s1.toString('hex')).not.toBe(s2.toString('hex'));
  });

  it('derives same server secret for same namespace', () => {
    const s1 = deriveServerSecret(masterKey, namespace);
    const s2 = deriveServerSecret(masterKey, namespace);
    expect(s1.toString('hex')).toBe(s2.toString('hex'));
  });

  it('derives different DEKs with different customer secrets', () => {
    const serverSecret = deriveServerSecret(masterKey, namespace);
    const salt = Buffer.from('test-salt-1234567890');
    const dek1 = deriveDEK('secret-a', serverSecret, salt);
    const dek2 = deriveDEK('secret-b', serverSecret, salt);
    expect(dek1.toString('hex')).not.toBe(dek2.toString('hex'));
  });

  it('encrypts and decrypts correctly with both secrets', () => {
    const serverSecret = deriveServerSecret(masterKey, namespace);
    const plainKey = 'sk-openai-real-api-key-12345';

    const { encrypted, salt } = encryptKey(plainKey, customerSecret, serverSecret);
    const decrypted = decryptKey(encrypted, salt, customerSecret, serverSecret);

    expect(decrypted).toBe(plainKey);
  });

  it('fails to decrypt with wrong customer secret', () => {
    const serverSecret = deriveServerSecret(masterKey, namespace);
    const { encrypted, salt } = encryptKey('sk-test', customerSecret, serverSecret);

    expect(() => {
      decryptKey(encrypted, salt, 'wrong-secret', serverSecret);
    }).toThrow();
  });

  it('fails to decrypt with wrong server secret', () => {
    const serverSecret = deriveServerSecret(masterKey, namespace);
    const wrongServerSecret = deriveServerSecret('wrong-master', namespace);
    const { encrypted, salt } = encryptKey('sk-test', customerSecret, serverSecret);

    expect(() => {
      decryptKey(encrypted, salt, customerSecret, wrongServerSecret);
    }).toThrow();
  });

  it('different encryptions of same key produce different ciphertexts (random IV + salt)', () => {
    const serverSecret = deriveServerSecret(masterKey, namespace);
    const { encrypted: e1 } = encryptKey('sk-test', customerSecret, serverSecret);
    const { encrypted: e2 } = encryptKey('sk-test', customerSecret, serverSecret);
    expect(e1).not.toBe(e2);
  });

  it('rotates customer secret correctly', () => {
    const serverSecret = deriveServerSecret(masterKey, namespace);
    const oldSecret = 'old-customer-secret';
    const newSecret = 'new-customer-secret';

    // Encrypt 3 keys with old secret
    const keys = [
      encryptKey('sk-key-1', oldSecret, serverSecret),
      encryptKey('sk-key-2', oldSecret, serverSecret),
      encryptKey('sk-key-3', oldSecret, serverSecret),
    ];

    // Rotate
    const rotated = rotateCustomerSecret(keys, oldSecret, newSecret, serverSecret);

    // Verify old secret no longer works
    expect(() => {
      decryptKey(rotated[0].encrypted, rotated[0].salt, oldSecret, serverSecret);
    }).toThrow();

    // Verify new secret works
    expect(decryptKey(rotated[0].encrypted, rotated[0].salt, newSecret, serverSecret)).toBe('sk-key-1');
    expect(decryptKey(rotated[1].encrypted, rotated[1].salt, newSecret, serverSecret)).toBe('sk-key-2');
    expect(decryptKey(rotated[2].encrypted, rotated[2].salt, newSecret, serverSecret)).toBe('sk-key-3');
  });
});
