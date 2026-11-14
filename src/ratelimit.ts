import { hmacHex } from './crypto.ts';

export type Limit = { name: string; max: number; windowMs: number };

/**
 * Atomic fixed-window counter in D1. Returns true while the subject is within
 * the limit. The stored key is an HMAC of the subject (email/IP) under the
 * server pepper, so the table does not hold raw addresses.
 */
export async function hit(db: D1Database, pepper: Uint8Array<ArrayBuffer>, limit: Limit, subject: string, now: number): Promise<boolean> {
  const key = `${limit.name}:${await hmacHex(pepper, `rl|${limit.name}|${subject}`)}`;
  const windowStart = now - (now % limit.windowMs);
  const row = await db
    .prepare(
      `INSERT INTO rate_limits (key, window_start, count) VALUES (?1, ?2, 1)
       ON CONFLICT (key) DO UPDATE SET
         count = CASE WHEN rate_limits.window_start < ?2 THEN 1 ELSE rate_limits.count + 1 END,
         window_start = CASE WHEN rate_limits.window_start < ?2 THEN ?2 ELSE rate_limits.window_start END
       RETURNING count`,
    )
    .bind(key, windowStart)
    .first<{ count: number }>();
  return (row?.count ?? Number.POSITIVE_INFINITY) <= limit.max;
}

export const LIMITS = {
  startPerIp: { name: 'start_ip', max: 10, windowMs: 15 * 60_000 },
  startPerEmail: { name: 'start_email', max: 5, windowMs: 60 * 60_000 },
  verifyPerIp: { name: 'verify_ip', max: 30, windowMs: 15 * 60_000 },
  verifyPerEmail: { name: 'verify_email', max: 20, windowMs: 60 * 60_000 },
  grantsPerMember: { name: 'grants_member', max: 600, windowMs: 60 * 60_000 },
} as const satisfies Record<string, Limit>;
