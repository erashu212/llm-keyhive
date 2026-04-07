# Security Policy

## Supported Versions

| Version | Supported |
|---------|-----------|
| 0.x     | Yes       |

## Reporting a Vulnerability

**Do NOT open a public GitHub issue for security vulnerabilities.**

Email **admin@rigour-labs.dev** with:

- Description of the vulnerability
- Steps to reproduce
- Potential impact
- Suggested fix (if any)

### Response Timeline

- **48 hours**: Acknowledgment of your report
- **7 days**: Initial assessment and severity classification
- **30 days**: Fix released (for critical/high severity)

## Security Design

### Encryption at Rest

All API keys stored in Postgres are encrypted using AES-256-GCM before writing. Keyhive refuses to store plain-text keys. The encryption key is derived from a user-provided secret via SHA-256.

### Bank Locker Mode (SaaS)

For SaaS deployments, Keyhive uses dual-key envelope encryption:

- **Customer secret**: generated and held by the customer, never stored by Keyhive
- **Server secret**: derived at runtime from a master key (environment variable), never stored in the database
- Both secrets are required to decrypt any API key
- A database breach alone cannot expose API keys

### Session Management

- Session tokens are cryptographically random (32 bytes)
- Sessions expire after 1 hour (configurable)
- Customer secrets are transmitted once during handshake, then only the session token is used
- Expired sessions are automatically cleaned up

## Guidelines for Contributors

- Never commit API keys, tokens, or credentials
- Never log decrypted API key values
- Never include API keys in GitHub issues or pull requests
- Use `timingSafeEqual` for token comparison to prevent timing attacks
- Wipe sensitive buffers from memory after use (`buffer.fill(0)`)
