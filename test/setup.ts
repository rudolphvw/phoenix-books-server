import { applyD1Migrations, env } from 'cloudflare:test';
import { beforeEach } from 'vitest';

// Applies migrations/*.sql to the real local D1 binding (Miniflare/workerd).
await applyD1Migrations(env.DB, (env as unknown as { TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] }).TEST_MIGRATIONS);

// Each test models an independent deployment/key history. Within a test, every deps instance
// shares durable writer state, including held batches, rotation and simulated Worker restarts.
beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare('UPDATE push_token_writer SET active_key = NULL WHERE id = 1'),
    env.DB.prepare('DELETE FROM push_retired_token_keys'),
  ]);
});
