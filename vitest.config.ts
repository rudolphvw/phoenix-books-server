import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { randomBytes } from 'node:crypto';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => {
  const migrations = await readD1Migrations('./migrations');
  // A fresh random pepper per test run: no committed secrets.
  const pepper = randomBytes(32).toString('base64url');
  const pushTokenKey = randomBytes(32).toString('base64url');
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.jsonc' },
        miniflare: {
          bindings: {
            ENVIRONMENT: 'test',
            EMAIL_TRANSPORT: 'local-sink',
            PUSH_DELIVERY: 'disabled',
            AUTH_PEPPER: pepper,
            PUSH_TOKEN_KEY: pushTokenKey,
            PUSH_TOKEN_KEY_ID: 'test-1',
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    test: {
      setupFiles: ['./test/setup.ts'],
      // Generous: the dev host is shared with other agents; unloaded runs finish in ~2 s.
      testTimeout: 30_000,
    },
  };
});
