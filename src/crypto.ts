/**
 * Small Web Crypto helpers. Everything secret is generated with
 * crypto.getRandomValues (CSPRNG) and only hashes are stored.
 *
 * - High-entropy bearer secrets (sessions, invitations, media grants: 256 bits)
 *   are stored as SHA-256 digests. Brute-forcing a 256-bit random value is not
 *   feasible, so a slow KDF adds nothing for these.
 * - Low-entropy one-time sign-in codes are stored as HMAC-SHA-256 under the
 *   server-side AUTH_PEPPER, bound to the challenge id and email, so a database
 *   leak alone does not let anyone test codes offline. Online guessing is
 *   limited by attempt counters and rate limits (see auth/signin.ts).
 */

const encoder = new TextEncoder();

export function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

export function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64urlDecode(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) return null;
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function hex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 256-bit random opaque token, base64url (43 chars), with a readable prefix. */
export function newOpaqueToken(prefix: string): string {
  return `${prefix}${base64url(randomBytes(32))}`;
}

export async function sha256Hex(value: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
}

export async function hmacHex(keyMaterial: Uint8Array<ArrayBuffer>, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', keyMaterial, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, encoder.encode(message)));
}

/** Constant-time comparison of two equal-length hex digests. */
export function digestsEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Uniform random decimal code of `digits` length (rejection sampling, no modulo bias). */
export function numericCode(digits: number): string {
  const max = 10 ** digits;
  const limit = Math.floor(0x1_0000_0000 / max) * max;
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    const v = buf[0]!;
    if (v < limit) return String(v % max).padStart(digits, '0');
  }
}

/** Random identifier for database rows (not a secret). */
export function newId(prefix: string): string {
  return `${prefix}_${base64url(randomBytes(16))}`;
}
