import { createHmac, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';

const AES_ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;

/**
 * Bank Locker Encryption — requires both customer_secret and server_secret to decrypt.
 *
 * Neither party alone can access the data:
 *   - DB breach: attacker gets encrypted blobs + salts, but NOT customer_secret
 *   - Customer breach: attacker gets customer_secret, but NOT server data
 *   - Both required simultaneously to derive DEK
 */

/**
 * Derive server_secret from master key + namespace.
 * Server secret is NEVER stored — derived at runtime from env var.
 */
export function deriveServerSecret(masterKey: string, namespace: string): Buffer {
  return createHmac('sha256', masterKey).update(`keyhive:server-secret:${namespace}`).digest();
}

/**
 * Derive DEK (Data Encryption Key) from both secrets + salt.
 * Uses HKDF-like construction: HMAC(HMAC(customer_secret, server_secret), salt)
 * This ensures both secrets are required.
 */
export function deriveDEK(customerSecret: string, serverSecret: Buffer, salt: Buffer): Buffer {
  const combined = createHmac('sha256', serverSecret).update(customerSecret).digest();
  return createHmac('sha256', combined).update(salt).digest();
}

/**
 * Encrypt a plain-text API key using the bank locker model.
 * Returns { encrypted, salt } — both needed for decryption along with both secrets.
 */
export function encryptKey(
  plainApiKey: string,
  customerSecret: string,
  serverSecret: Buffer
): { encrypted: string; salt: string } {
  const salt = randomBytes(16);
  const dek = deriveDEK(customerSecret, serverSecret, salt);
  const iv = randomBytes(IV_LENGTH);

  const cipher = createCipheriv(AES_ALGORITHM, dek, iv);
  const encrypted = Buffer.concat([cipher.update(plainApiKey, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  // Format: iv:ciphertext:tag (base64 encoded)
  const encryptedStr = `${iv.toString('base64')}:${encrypted.toString('base64')}:${tag.toString('base64')}`;

  // Wipe DEK from memory
  dek.fill(0);

  return { encrypted: encryptedStr, salt: salt.toString('base64') };
}

/**
 * Decrypt an API key using both secrets + salt.
 */
export function decryptKey(
  encryptedStr: string,
  salt: string,
  customerSecret: string,
  serverSecret: Buffer
): string {
  const saltBuf = Buffer.from(salt, 'base64');
  const dek = deriveDEK(customerSecret, serverSecret, saltBuf);

  const parts = encryptedStr.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted format');
  }

  const iv = Buffer.from(parts[0], 'base64');
  const encrypted = Buffer.from(parts[1], 'base64');
  const tag = Buffer.from(parts[2], 'base64');

  const decipher = createDecipheriv(AES_ALGORITHM, dek, iv);
  decipher.setAuthTag(tag);
  const decrypted = decipher.update(encrypted) + decipher.final('utf8');

  // Wipe DEK from memory
  dek.fill(0);

  return decrypted;
}

/**
 * Re-encrypt all keys when customer rotates their secret.
 * Decrypts with old secret, re-encrypts with new secret.
 */
export function rotateCustomerSecret(
  keys: Array<{ encrypted: string; salt: string }>,
  oldCustomerSecret: string,
  newCustomerSecret: string,
  serverSecret: Buffer
): Array<{ encrypted: string; salt: string }> {
  return keys.map(({ encrypted, salt }) => {
    const plainKey = decryptKey(encrypted, salt, oldCustomerSecret, serverSecret);
    const result = encryptKey(plainKey, newCustomerSecret, serverSecret);
    return result;
  });
}
