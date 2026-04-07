import { defineConfig } from 'drizzle-kit';

// Server-side only config — used by drizzle-kit CLI, never bundled to frontend
const dbUrl = process.env['DATABASE_URL'] ?? 'postgres://keyhive:keyhive_secret@localhost:5432/keyhive';

export default defineConfig({
  schema: './src/storage/schema.ts',
  out: './migrations',
  dialect: 'postgresql',
  dbCredentials: {
    url: dbUrl,
  },
});
