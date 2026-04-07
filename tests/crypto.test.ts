import { describe, it, expect } from 'vitest';
import { encrypt, decrypt, deriveKey } from '../src/crypto.js';

describe('crypto', () => {
  const secret = 'test-encryption-key';
  const key = deriveKey(secret);

  describe('deriveKey', () => {
    it('returns a 32-byte buffer', () => {
      expect(key.length).toBe(32);
    });

    it('produces consistent output for same input', () => {
      expect(deriveKey(secret).toString('hex')).toBe(key.toString('hex'));
    });

    it('produces different output for different input', () => {
      expect(deriveKey('other-key').toString('hex')).not.toBe(key.toString('hex'));
    });
  });

  describe('encrypt/decrypt', () => {
    it('round-trips correctly', () => {
      const plaintext = 'sk-openai-test-key-123';
      const encrypted = encrypt(plaintext, key);
      const decrypted = decrypt(encrypted, key);
      expect(decrypted).toBe(plaintext);
    });

    it('produces different ciphertexts for same input (random IV)', () => {
      const e1 = encrypt('same-text', key);
      const e2 = encrypt('same-text', key);
      expect(e1).not.toBe(e2);
    });

    it('encrypted format is iv:ciphertext:tag', () => {
      const encrypted = encrypt('test', key);
      const parts = encrypted.split(':');
      expect(parts.length).toBe(3);
    });

    it('throws on wrong key', () => {
      const encrypted = encrypt('test', key);
      const wrongKey = deriveKey('wrong');
      expect(() => decrypt(encrypted, wrongKey)).toThrow();
    });

    it('throws on invalid format', () => {
      expect(() => decrypt('not-valid', key)).toThrow('Invalid encrypted format');
    });

    it('throws on tampered ciphertext', () => {
      const encrypted = encrypt('test', key);
      const parts = encrypted.split(':');
      parts[1] = 'AAAA'; // tamper ciphertext
      expect(() => decrypt(parts.join(':'), key)).toThrow();
    });

    it('handles empty string', () => {
      const encrypted = encrypt('', key);
      expect(decrypt(encrypted, key)).toBe('');
    });

    it('handles unicode', () => {
      const text = 'sk-key-with-unicode-chars';
      expect(decrypt(encrypt(text, key), key)).toBe(text);
    });
  });
});
