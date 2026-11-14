/**
 * Opens the LOCAL Miniflare D1/R2 state that `wrangler dev --local` uses
 * (.wrangler/state). Remote bindings are disabled; production is refused.
 */
import { getPlatformProxy } from 'wrangler';
import { fileURLToPath } from 'node:url';
import type { Env } from '../src/config.ts';

export async function openLocal(): Promise<{ env: Env; dispose: () => Promise<void> }> {
  if (process.argv.some((a) => a === '--remote' || a.startsWith('--env'))) {
    throw new Error('The operator CLI only works against local state. --remote/--env are refused.');
  }
  const proxy = await getPlatformProxy<Env>({
    configPath: fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href),
    persist: true,
    remoteBindings: false,
  });
  if (proxy.env.ENVIRONMENT !== 'local') {
    await proxy.dispose();
    throw new Error(`Refusing to run: ENVIRONMENT is ${String(proxy.env.ENVIRONMENT)}, expected local.`);
  }
  return { env: proxy.env, dispose: proxy.dispose };
}
