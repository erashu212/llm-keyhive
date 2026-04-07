export class KeyhiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeyhiveError';
  }
}

export class NamespaceRequired extends KeyhiveError {
  constructor() {
    super('namespace is required — it identifies your team/project and isolates your key pool');
    this.name = 'NamespaceRequired';
  }
}

export class EncryptionKeyRequired extends KeyhiveError {
  constructor() {
    super('encryptionKey is required — Keyhive encrypts API keys at rest and refuses to store plain text');
    this.name = 'EncryptionKeyRequired';
  }
}

export class AdminSecretRequired extends KeyhiveError {
  constructor() {
    super('This operation requires adminSecret — pass it in createKeyManager({ adminSecret: "..." })');
    this.name = 'AdminSecretRequired';
  }
}

export class AllKeysExhausted extends KeyhiveError {
  public readonly provider: string;
  public readonly namespace: string;

  constructor(provider: string, namespace: string) {
    super(
      `All keys exhausted for provider "${provider}" in namespace "${namespace}" — both dedicated and global keys are unavailable`
    );
    this.name = 'AllKeysExhausted';
    this.provider = provider;
    this.namespace = namespace;
  }
}

export class RateLimitExceeded extends KeyhiveError {
  public readonly namespace: string;
  public readonly limit: number;
  public readonly windowMs: number;

  constructor(namespace: string, limit: number, windowMs: number) {
    super(
      `Team "${namespace}" exceeded rate limit: ${limit} requests per ${windowMs}ms`
    );
    this.name = 'RateLimitExceeded';
    this.namespace = namespace;
    this.limit = limit;
    this.windowMs = windowMs;
  }
}

export class KeyNotFound extends KeyhiveError {
  public readonly keyId: string;

  constructor(keyId: string) {
    super(`Key "${keyId}" not found`);
    this.name = 'KeyNotFound';
    this.keyId = keyId;
  }
}

export class NoKeysConfigured extends KeyhiveError {
  public readonly provider: string;
  public readonly namespace: string;

  constructor(provider: string, namespace: string) {
    super(
      `No keys configured for provider "${provider}" in namespace "${namespace}" — add keys with addKey()`
    );
    this.name = 'NoKeysConfigured';
    this.provider = provider;
    this.namespace = namespace;
  }
}

export class InvalidProvider extends KeyhiveError {
  constructor(provider: string) {
    super(`Invalid provider "${provider}" — provider must be a non-empty string`);
    this.name = 'InvalidProvider';
  }
}

export class KeyExpired extends KeyhiveError {
  public readonly keyId: string;

  constructor(keyId: string) {
    super(`Key "${keyId}" has expired`);
    this.name = 'KeyExpired';
    this.keyId = keyId;
  }
}
