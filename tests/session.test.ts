import { describe, it, expect, vi, afterEach } from 'vitest';
import { SessionManager } from '../src/server/auth/session.js';

describe('SessionManager', () => {
  let manager: SessionManager;

  afterEach(() => {
    manager?.shutdown();
  });

  it('creates a session and returns a token', () => {
    manager = new SessionManager(3_600_000);
    const key = Buffer.from('test-session-key');
    const token = manager.createSession('team-acme', key);
    expect(token).toBeTruthy();
    expect(token.length).toBe(64); // 32 bytes hex
  });

  it('retrieves a valid session', () => {
    manager = new SessionManager(3_600_000);
    const key = Buffer.from('test-session-key');
    const token = manager.createSession('team-acme', key);

    const session = manager.getSession(token);
    expect(session).not.toBeNull();
    expect(session!.namespace).toBe('team-acme');
  });

  it('returns null for unknown token', () => {
    manager = new SessionManager(3_600_000);
    expect(manager.getSession('nonexistent')).toBeNull();
  });

  it('expires sessions after TTL', () => {
    manager = new SessionManager(100); // 100ms TTL
    const key = Buffer.from('test-session-key');
    const token = manager.createSession('team-acme', key);

    // Should be valid immediately
    expect(manager.getSession(token)).not.toBeNull();

    // Wait for expiry
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        expect(manager.getSession(token)).toBeNull();
        resolve();
      }, 150);
    });
  });

  it('destroys a session', () => {
    manager = new SessionManager(3_600_000);
    const key = Buffer.from('test-session-key');
    const token = manager.createSession('team-acme', key);

    manager.destroySession(token);
    expect(manager.getSession(token)).toBeNull();
  });

  it('creates unique tokens per session', () => {
    manager = new SessionManager(3_600_000);
    const t1 = manager.createSession('team-a', Buffer.from('key-1'));
    const t2 = manager.createSession('team-b', Buffer.from('key-2'));
    expect(t1).not.toBe(t2);
  });
});
