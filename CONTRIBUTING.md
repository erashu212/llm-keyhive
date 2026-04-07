# Contributing to Keyhive

Thank you for your interest in contributing. This document explains how to get started.

## Prerequisites

- Node.js 22+
- PostgreSQL 16+ (local or remote)
- Redis 7+ (optional, for distributed mode testing)

## Setup

1. Fork and clone the repository
2. Install dependencies:
   ```bash
   npm install
   ```
3. Copy the environment file:
   ```bash
   cp .env.example .env
   ```
4. Start local Postgres and Redis (if testing distributed mode):
   ```bash
   docker compose up -d
   ```
5. Push the database schema:
   ```bash
   npx drizzle-kit push
   ```
6. Run the tests:
   ```bash
   npm test
   ```

## Development Workflow

1. Create a branch from `main`:
   ```bash
   git checkout -b feat/your-feature
   ```
2. Make your changes
3. Run lint and tests:
   ```bash
   npm run lint
   npm test
   ```
4. Commit with a clear message describing what and why
5. Open a pull request against `main`

## Code Style

- TypeScript with strict mode enabled
- No emojis in source code or comments
- Run `npm run lint` (which runs `tsc --noEmit`) before submitting
- Keep functions under 60 lines
- Keep files under 400 lines
- Maximum 5 parameters per function
- Maximum nesting depth of 4

## Pull Request Guidelines

- One feature or fix per PR
- Describe what changed and why in the PR description
- Include tests for new functionality
- Ensure all existing tests still pass
- Update documentation if the public API changes

## Testing

- Unit tests go in `tests/` and use Vitest
- Mock external dependencies (Redis, Postgres) in unit tests
- Test file naming: `{module}.test.ts`

## License

By contributing to Keyhive, you agree that your contributions will be licensed under the AGPL-3.0 license.
