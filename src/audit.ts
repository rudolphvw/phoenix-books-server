import { newId } from './crypto.ts';

/** Non-secret audit record. Callers must never pass tokens, codes or push tokens in detail. */
export function auditStatement(db: D1Database, at: number, actor: string, action: string, subject: string | null, detail?: Record<string, unknown>): D1PreparedStatement {
  return db
    .prepare('INSERT INTO audit_log (id, at, actor, action, subject, detail) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(newId('aud'), at, actor, action, subject, detail ? JSON.stringify(detail) : null);
}
