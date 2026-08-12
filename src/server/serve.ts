import { serve } from '@hono/node-server';
import { createKeyhiveServer } from './index.js';

const port = parseInt(process.env['PORT'] ?? '3456', 10);

const { app, shutdown } = createKeyhiveServer({
  masterKey: process.env['KEYHIVE_MASTER_KEY'] ?? '',
  postgres: { url: process.env['DATABASE_URL'] ?? '' },
  redis: process.env['REDIS_URL'] ? { url: process.env['REDIS_URL'] } : undefined,
  adminSecret: process.env['KEYHIVE_ADMIN_SECRET'] || undefined,
  port,
});

const server = serve({ fetch: app.fetch, port }, (info) => {
  console.log(`Keyhive server running on http://localhost:${info.port}`);
});

process.on('SIGTERM', async () => {
  await shutdown();
  process.exit(0);
});

process.on('SIGINT', async () => {
  await shutdown();
  process.exit(0);
});
