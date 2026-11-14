/**
 * Pinned target for the remote operator (`npm run ops:remote`).
 *
 * The target file is trusted, reviewed configuration that you keep privately
 * (never in Git). It names the Cloudflare account, zone, hostname, D1
 * database and, for an R2-backed server, the R2 bucket. Every value is
 * re-verified against the Cloudflare API before any database access
 * (cloudflareApi.ts), so a wrong but well-formed file still fails before
 * writes. Copy `operator-target.example.json` to start one.
 */
import { closeSync, constants, fstatSync, openSync, readFileSync, writeSync } from 'node:fs';

export const TARGET_SCHEMA = 'phoenix-books-server-target/v1';

export type OperatorTarget = {
  schema: typeof TARGET_SCHEMA;
  accountId: string;
  /** Exact account name as the Cloudflare API reports it (second, human-readable pin). */
  accountName: string;
  zoneName: string;
  zoneId: string;
  /** The Worker's custom domain: the zone itself or a host inside it. */
  hostname: string;
  databaseName: string;
  databaseId: string;
  /** Bare https origin of a private media gateway (MEDIA_BACKEND=origin), or null. */
  mediaOrigin: string | null;
  /** The R2 bucket holding the audio (MEDIA_BACKEND=r2), or null. */
  bucketName: string | null;
};

/** A server whose audio lives in R2: the operator may upload books to its bucket. */
export type R2Target = OperatorTarget & { bucketName: string; mediaOrigin: null };

export function usesR2(target: OperatorTarget): target is R2Target {
  return target.bucketName !== null;
}

export class TargetError extends Error {}

const HEX32 = /^[0-9a-f]{32}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const DATABASE_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const BUCKET_NAME = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const KEYS = ['schema', 'accountId', 'accountName', 'zoneName', 'zoneId', 'hostname', 'databaseName', 'databaseId', 'mediaOrigin', 'bucketName'] as const;
const PLACEHOLDER_IDS = new Set(['00000000000000000000000000000000', '00000000-0000-4000-8000-000000000000', '00000000-0000-4000-8000-000000000001']);

export function hostnameInZone(hostname: string, zoneName: string): boolean {
  return hostname === zoneName || hostname.endsWith(`.${zoneName}`);
}

export function parseTarget(raw: unknown): OperatorTarget {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TargetError('target must be a JSON object');
  const value = raw as Record<string, unknown>;
  const keys: readonly string[] = KEYS;
  const problems: string[] = [];
  for (const key of Object.keys(value)) if (!keys.includes(key)) problems.push(`unexpected key ${key} (secrets never belong in the target file)`);
  for (const key of keys) if (!(key in value)) problems.push(`missing ${key}`);
  if (value.schema !== TARGET_SCHEMA) problems.push(`schema must be ${TARGET_SCHEMA}`);
  if (typeof value.accountId !== 'string' || !HEX32.test(value.accountId) || PLACEHOLDER_IDS.has(value.accountId)) problems.push('accountId must be a 32-hex Cloudflare account id');
  if (typeof value.accountName !== 'string' || value.accountName.trim() === '' || value.accountName.length > 200 || /[\u0000-\u001f]/.test(value.accountName)) problems.push('accountName must be the exact account name');
  const zoneOk = typeof value.zoneName === 'string' && DOMAIN.test(value.zoneName);
  if (!zoneOk) problems.push('zoneName must be a lower-case domain name');
  if (typeof value.zoneId !== 'string' || !HEX32.test(value.zoneId) || PLACEHOLDER_IDS.has(value.zoneId)) problems.push('zoneId must be a 32-hex zone id');
  if (typeof value.hostname !== 'string' || !DOMAIN.test(value.hostname)) problems.push('hostname must be a lower-case host name');
  else if (zoneOk && !hostnameInZone(value.hostname, value.zoneName as string)) problems.push('hostname must be the zone or a host inside it');
  if (typeof value.databaseName !== 'string' || !DATABASE_NAME.test(value.databaseName)) problems.push('databaseName must be the D1 database name');
  if (typeof value.databaseId !== 'string' || !UUID.test(value.databaseId) || PLACEHOLDER_IDS.has(value.databaseId)) problems.push('databaseId must be the D1 database UUID (not the wrangler.jsonc placeholder)');
  if (value.bucketName !== null && (typeof value.bucketName !== 'string' || !BUCKET_NAME.test(value.bucketName))) problems.push('bucketName must be an R2 bucket name or null');
  if (value.mediaOrigin !== null) {
    if (value.bucketName !== null) problems.push('set either bucketName (R2) or mediaOrigin (origin gateway), not both');
    try {
      const url = new URL(String(value.mediaOrigin));
      if (url.protocol !== 'https:' || url.origin !== value.mediaOrigin || url.username || url.password) problems.push('mediaOrigin must be a bare https origin or null');
    } catch {
      problems.push('mediaOrigin must be a bare https origin or null');
    }
  }
  if (problems.length > 0) throw new TargetError(`invalid target:\n  - ${problems.join('\n  - ')}`);
  return value as unknown as OperatorTarget;
}

const MAX_TARGET_BYTES = 4096;

/**
 * Opens a local file without following a final symlink and checks it is a
 * regular file owned by this user. `privateOnly` also requires no group/other
 * permissions at all (0600/0400) — used for secrets.
 */
function readOwnedFile(path: string, label: string, privateOnly: boolean, maxBytes: number): string {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw new TargetError(`${label} cannot be opened (missing, unreadable or a symlink)`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new TargetError(`${label} must be a regular file`);
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw new TargetError(`${label} must be owned by the current user`);
    if (privateOnly ? (stat.mode & 0o077) !== 0 : (stat.mode & 0o022) !== 0) {
      throw new TargetError(`${label} permissions are too open (${(stat.mode & 0o777).toString(8)}); use chmod ${privateOnly ? '600' : '644 or 600'}`);
    }
    if (stat.size > maxBytes) throw new TargetError(`${label} is too large`);
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

export function loadTargetFile(path: string): OperatorTarget {
  const text = readOwnedFile(path, 'target file', false, MAX_TARGET_BYTES);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new TargetError('target file is not valid JSON');
  }
  return parseTarget(raw);
}

/** Reads a secret from a private (0600/0400) file. The value is never printed. */
export function readSecretFile(path: string, label: string): string {
  const value = readOwnedFile(path, label, true, 1024).trim();
  if (!value || /\s/.test(value)) throw new TargetError(`${label} must contain exactly one value`);
  return value;
}

/**
 * Reads a small JSON document from a private (0600/0400) regular file owned by
 * this user. Parse errors never echo file content.
 */
export function readPrivateJsonFile(path: string, label: string): unknown {
  const text = readOwnedFile(path, label, true, 4096);
  try {
    return JSON.parse(text);
  } catch {
    throw new TargetError(`${label} is not valid JSON`);
  }
}

/**
 * Creates a NEW private file (O_EXCL, 0600, no symlink follow) for a value
 * shown once, e.g. an invitation token. Fails if the path already exists.
 */
export function createPrivateOutput(path: string): { write(text: string): void; close(): void } {
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch {
    throw new TargetError('output file must be a new path (it already exists or cannot be created)');
  }
  const stat = fstatSync(fd);
  if ((stat.mode & 0o077) !== 0) {
    closeSync(fd);
    throw new TargetError('output file was not created private');
  }
  return {
    write: (text) => {
      writeSync(fd, text);
    },
    close: () => closeSync(fd),
  };
}

export function describeTarget(target: OperatorTarget, verified: boolean): string {
  return [
    `Target (${verified ? 'VERIFIED against the Cloudflare API' : 'not yet verified'}):`,
    `  account   ${target.accountId}  "${target.accountName}"`,
    `  zone      ${target.zoneName}  ${target.zoneId}`,
    `  hostname  ${target.hostname}`,
    `  database  ${target.databaseName}  ${target.databaseId}  (D1, remote)`,
    usesR2(target) ? `  media     R2 bucket ${target.bucketName}  (remote)` : `  media     ${target.mediaOrigin ?? 'origin not configured'}  (R2 not used)`,
  ].join('\n');
}
