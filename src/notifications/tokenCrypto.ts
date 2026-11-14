/**
 * Push-token encryption at rest.
 *
 * Envelope: `v1.<keyId>.<nonce>.<ciphertext>` (base64url parts), where v1 means
 * AES-256-GCM (Web Crypto) with a fresh 96-bit random nonce per seal and a
 * 128-bit tag, and additional authenticated data binding the ciphertext to its
 * row: `phoenix-books|push-token|v1|<memberId>|<installationId>`. Moving a
 * ciphertext to another member/installation, or altering any byte, fails
 * authentication.
 *
 * Keys: PUSH_TOKEN_KEY (32 random bytes, separate from AUTH_PEPPER) is an HKDF
 * root. HKDF-SHA-256 derives an AES-GCM key and an HMAC-SHA-256 key that
 * produces a deterministic fingerprint for uniqueness/lookup, so no plaintext
 * token is ever stored. During rotation the previous key supports decryption
 * and ownership lookup; newly stored fingerprints use the current key.
 */
import type { Config, PushTokenKeyConfig } from '../config.ts';
import { base64url, base64urlDecode, randomBytes } from '../crypto.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
const SALT = encoder.encode('phoenix-books/push-token-key/v1');
const ENVELOPE = /^v1\.([a-z0-9-]{1,32})\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{24,})$/;

export class PushTokenCryptoError extends Error {
  readonly reason: 'not_configured' | 'malformed' | 'unknown_key' | 'authentication_failed';
  constructor(reason: PushTokenCryptoError['reason']) {
    super(`push token crypto: ${reason}`);
    this.reason = reason;
  }
}

type DerivedKey = { id: string; enc: CryptoKey; fp: CryptoKey };
export type PushTokenKeyring = { current: DerivedKey; byId: Map<string, DerivedKey> };

async function derive(key: PushTokenKeyConfig): Promise<DerivedKey> {
  const root = await crypto.subtle.importKey('raw', key.raw, 'HKDF', false, ['deriveKey']);
  const enc = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: SALT, info: encoder.encode('push-token aes-256-gcm v1') },
    root,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  const fp = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: SALT, info: encoder.encode('push-token fingerprint hmac-sha-256 v1') },
    root,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign'],
  );
  return { id: key.id, enc, fp };
}

const cache = new WeakMap<object, Promise<PushTokenKeyring>>();

/** Throws PushTokenCryptoError('not_configured') when no key is configured (fail closed). */
export function keyringFor(config: Config): Promise<PushTokenKeyring> {
  const keys = config.pushTokenKeys;
  if (!keys) return Promise.reject(new PushTokenCryptoError('not_configured'));
  let ring = cache.get(keys);
  if (!ring) {
    ring = (async () => {
      const current = await derive(keys.current);
      const byId = new Map([[current.id, current]]);
      if (keys.previous) byId.set(keys.previous.id, await derive(keys.previous));
      return { current, byId };
    })();
    cache.set(keys, ring);
  }
  return ring;
}

function aad(memberId: string, installationId: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(encoder.encode(`phoenix-books|push-token|v1|${memberId}|${installationId}`));
}

async function fingerprintWithKey(key: DerivedKey, token: string): Promise<string> {
  const mac = await crypto.subtle.sign('HMAC', key.fp, encoder.encode(`push-token|${token}`));
  return base64url(new Uint8Array(mac));
}

export function fingerprintToken(ring: PushTokenKeyring, token: string): Promise<string> {
  return fingerprintWithKey(ring.current, token);
}

/** Match ownership under every retained key while old registrations are re-wrapped. */
export function fingerprintTokenCandidates(ring: PushTokenKeyring, token: string): Promise<string[]> {
  return Promise.all([...ring.byId.values()].map((key) => fingerprintWithKey(key, token)));
}

/** Current marker first; retained previous markers follow. None can authenticate a request. */
export function writerKeyMarkers(ring: PushTokenKeyring): Promise<string[]> {
  return Promise.all([...ring.byId.values()].map(async (key) => {
    const mac = await crypto.subtle.sign('HMAC', key.fp, encoder.encode('push-token-writer|v1'));
    return base64url(new Uint8Array(mac));
  }));
}

export async function sealToken(ring: PushTokenKeyring, token: string, memberId: string, installationId: string) {
  const nonce = randomBytes(12);
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad(memberId, installationId), tagLength: 128 }, ring.current.enc, encoder.encode(token));
  return {
    ciphertext: `v1.${ring.current.id}.${base64url(nonce)}.${base64url(new Uint8Array(sealed))}`,
    fingerprint: await fingerprintToken(ring, token),
    keyId: ring.current.id,
  };
}

export async function openToken(ring: PushTokenKeyring, envelope: string, memberId: string, installationId: string): Promise<string> {
  const match = ENVELOPE.exec(envelope);
  if (!match) throw new PushTokenCryptoError('malformed');
  const key = ring.byId.get(match[1]!);
  if (!key) throw new PushTokenCryptoError('unknown_key');
  const nonce = base64urlDecode(match[2]!);
  const data = base64urlDecode(match[3]!);
  if (!nonce || nonce.length !== 12 || !data) throw new PushTokenCryptoError('malformed');
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad(memberId, installationId), tagLength: 128 }, key.enc, data);
    return decoder.decode(plain);
  } catch {
    throw new PushTokenCryptoError('authentication_failed');
  }
}
