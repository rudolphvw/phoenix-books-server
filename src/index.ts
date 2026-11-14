/**
 * Worker entry. Builds dependencies from validated configuration and refuses
 * to serve (503) when configuration is missing or unsafe. Email goes to a
 * provider only when an opt-in transport (cloudflare-email or resend) is
 * configured and validated.
 *
 * Push: the `scheduled` handler dispatches the new-title outbox and checks
 * Expo receipts ONLY when PUSH_DELIVERY=expo validated; otherwise it returns
 * without any network call. wrangler.jsonc provisions NO cron trigger, so this
 * handler never runs on its own (docs/configuration.md#push-notifications).
 */
import { handle } from './app.ts';
import { loadConfig, type Config, type Env } from './config.ts';
import { consoleLogger, type Deps } from './deps.ts';
import { localSinkEmailSender, noEmailSender, unconfiguredEmailSender, type EmailSender } from './email.ts';
import { cloudflareEmailSender, resendEmailSender, type SendEmailBinding } from './emailProviders.ts';
import { errorResponse, json } from './http.ts';
import { checkReceipts, dispatchNotifications, pruneFenceMetadata, pruneStaleRegistrations } from './notifications/dispatcher.ts';
import { expoPushTransport, type FetchLike } from './notifications/expoPush.ts';
import { keyringFor } from './notifications/tokenCrypto.ts';
import { httpOriginMediaReader } from './originMedia.ts';
import { r2MediaReader, r2ObjectStore, type MediaReader } from './storage.ts';

export function mediaReaderFor(config: Config, env: Env): MediaReader {
  return config.media.backend === 'origin' ? httpOriginMediaReader({ origin: config.media.origin, key: config.media.key, access: config.media.access }) : r2MediaReader(env.MEDIA);
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Provider transports are used only when loadConfig validated them (sender,
 * binding or key). The local sink is honoured only outside production AND for
 * loopback requests. Everything else is the fail-closed unconfigured sender.
 */
export function emailSenderFor(config: Config, env: Env, requestUrl: URL): EmailSender {
  if (config.email?.transport === 'resend') return resendEmailSender({ apiKey: config.email.apiKey, from: config.email.from });
  if (config.email?.transport === 'cloudflare-email' && env.EMAIL) return cloudflareEmailSender(env.EMAIL as unknown as SendEmailBinding, config.email.from);
  if (config.emailTransport === 'none') return noEmailSender;
  if (config.emailTransport === 'local-sink' && config.environment !== 'production' && LOOPBACK_HOSTS.has(requestUrl.hostname)) {
    return localSinkEmailSender(env.DB);
  }
  return unconfiguredEmailSender;
}

export type PushRunResult = { ran: false; reason: 'config_invalid' | 'push_disabled' } | { ran: true; dispatched: number; receipts: number; pruned: number };

/**
 * One bounded push run. `fetchImpl` is injectable for tests; production uses the platform fetch
 * and only ever reaches the fixed Expo host. Logs carry counts and fixed codes only.
 */
export async function runPushOnce(env: Env, now: number, fetchImpl: FetchLike, log = consoleLogger): Promise<PushRunResult> {
  const loaded = loadConfig(env);
  if (!loaded.ok) {
    log('push_run_skipped', { reason: 'config_invalid' });
    return { ran: false, reason: 'config_invalid' };
  }
  const push = loaded.config.push;
  if (!push) {
    log('push_run_skipped', { reason: 'push_disabled' });
    return { ran: false, reason: 'push_disabled' };
  }
  const transport = expoPushTransport({ fetch: fetchImpl, accessToken: push.accessToken });
  const keyring = await keyringFor(loaded.config);
  const pruned = (await pruneStaleRegistrations(env.DB, now)) + (await pruneFenceMetadata(env.DB));
  const dispatch = await dispatchNotifications(env.DB, transport, keyring, now, { issuer: push.issuer, maxDeliveries: 100 });
  const receipts = await checkReceipts(env.DB, transport, now);
  log('push_run', { sent: dispatch.sent, skipped: dispatch.skipped, retried: dispatch.retried, failed: dispatch.failed, invalidTokens: dispatch.invalidTokens, receiptsChecked: receipts.checked, receiptsOk: receipts.ok, receiptErrors: receipts.errors, pruned });
  return { ran: true, dispatched: dispatch.sent, receipts: receipts.checked, pruned };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const loaded = loadConfig(env);
    if (!loaded.ok) {
      // Details go to the operator log only (no secrets in them); clients get a generic answer.
      consoleLogger('config_invalid', { problems: loaded.problems.length });
      for (const problem of loaded.problems) consoleLogger('config_problem', { problem });
      if (new URL(request.url).pathname === '/v1/health') return json({ ok: false }, 503);
      return errorResponse(503, 'service_unavailable');
    }
    const deps: Deps = {
      db: env.DB,
      store: r2ObjectStore(env.MEDIA),
      media: mediaReaderFor(loaded.config, env),
      config: loaded.config,
      email: emailSenderFor(loaded.config, env, new URL(request.url)),
      now: () => Date.now(),
      defer: (work) => ctx.waitUntil(work),
      log: consoleLogger,
    };
    return handle(deps, request);
  },
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runPushOnce(env, controller.scheduledTime, (input, init) => fetch(input, init)).then(() => undefined));
  },
} satisfies ExportedHandler<Env>;
