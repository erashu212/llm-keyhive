import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';

const SESSION_TTL_MS = 3_600_000; // 1 hour

export interface Session {
  namespace: string;
  sessionKey: Buffer;
  tokenHash: string; // HMAC hash for timing-safe lookup
  createdAt: number;
  expiresAt: number;
}

/**
 * Session manager — handles handshake and token validation.
 * Uses HMAC hashing + timing-safe comparison to prevent token enumeration.
 */
export class SessionManager {
  private sessions = new Map<string, Session>(); // tokenHash → session
  private cleanupTimer: ReturnType<typeof setInterval>;

  constructor(private sessionTtlMs: number = SESSION_TTL_MS) {
    this.cleanupTimer = setInterval(() => this.cleanup(), 300_000);
    if (this.cleanupTimer.unref) this.cleanupTimer.unref();
  }

  createSession(namespace: string, sessionKey: Buffer): string {
    const token = randomBytes(32).toString('hex');
    const tokenHash = this.hashToken(token);
    const now = Date.now();

    this.sessions.set(tokenHash, {
      namespace,
      sessionKey,
      tokenHash,
      createdAt: now,
      expiresAt: now + this.sessionTtlMs,
    });

    return token;
  }

  getSession(token: string): Session | null {
    const tokenHash = this.hashToken(token);

    // Timing-safe: always iterate all sessions to prevent enumeration
    let found: Session | null = null;
    for (const [hash, session] of this.sessions) {
      const hashBuf = Buffer.from(hash, 'hex');
      const inputBuf = Buffer.from(tokenHash, 'hex');
      if (hashBuf.length === inputBuf.length && timingSafeEqual(hashBuf, inputBuf)) {
        found = session;
      }
    }

    if (!found) return null;
    if (Date.now() > found.expiresAt) {
      this.destroySession(token);
      return null;
    }
    return found;
  }

  destroySession(token: string): void {
    const tokenHash = this.hashToken(token);
    const session = this.sessions.get(tokenHash);
    if (session) {
      session.sessionKey.fill(0);
      this.sessions.delete(tokenHash);
    }
  }

  private cleanup(): void {
    const now = Date.now();
    for (const [hash, session] of this.sessions) {
      if (now > session.expiresAt) {
        session.sessionKey.fill(0);
        this.sessions.delete(hash);
      }
    }
  }

  private hashToken(token: string): string {
    return createHmac('sha256', 'keyhive:session').update(token).digest('hex');
  }

  shutdown(): void {
    clearInterval(this.cleanupTimer);
    for (const [, session] of this.sessions) {
      session.sessionKey.fill(0);
    }
    this.sessions.clear();
  }
}
