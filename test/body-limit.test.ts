import { describe, expect, it } from 'vitest';
import { handle } from '../src/app.ts';
import { MAX_JSON_BYTES, readJsonObject } from '../src/http.ts';
import { makeDeps, uniqueEmail } from './helpers.ts';

const encoder = new TextEncoder();

/** A pull-based stream that records how many chunks the server actually consumed. */
function trackedStream(chunk: Uint8Array, chunks: number) {
  const stats = { pulled: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (stats.pulled >= chunks) return controller.close();
      stats.pulled++;
      controller.enqueue(chunk);
    },
    cancel() {
      stats.cancelled = true;
    },
  }, { highWaterMark: 0 });
  return { stream, stats };
}

function jsonRequest(body: BodyInit | null, headers: Record<string, string> = {}): Request {
  return new Request('http://localhost/v1/auth/email/start', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
}

/** A JSON object whose UTF-8 encoding is exactly `bytes` long, padded with a multibyte character. */
function jsonOfBytes(bytes: number, pad = 'é'): string {
  const base = '{"email":"a@example.test","x":""}';
  const padBytes = encoder.encode(pad).length;
  const remaining = bytes - encoder.encode(base).length;
  const full = Math.floor(remaining / padBytes);
  const rest = remaining - full * padBytes;
  return `{"email":"a@example.test","x":"${pad.repeat(full)}"}` + ' '.repeat(rest);
}

describe('incremental, byte-limited JSON bodies', () => {
  it('accepts a body of exactly 16 KiB of UTF-8 and rejects one byte more', async () => {
    const exact = jsonOfBytes(MAX_JSON_BYTES);
    expect(encoder.encode(exact).length).toBe(MAX_JSON_BYTES);
    await expect(readJsonObject(jsonRequest(exact))).resolves.toMatchObject({ email: 'a@example.test' });
    const over = jsonOfBytes(MAX_JSON_BYTES + 1);
    expect(encoder.encode(over).length).toBe(MAX_JSON_BYTES + 1);
    await expect(readJsonObject(jsonRequest(over))).rejects.toMatchObject({ status: 413 });
  });

  it('counts UTF-8 bytes, not JavaScript characters', async () => {
    // 6000 four-byte characters: 6000 UTF-16 "characters" ×2, but 24000 bytes.
    const emoji = `{"x":"${'😀'.repeat(6000)}"}`;
    expect(emoji.length).toBeLessThan(MAX_JSON_BYTES);
    await expect(readJsonObject(jsonRequest(emoji))).rejects.toMatchObject({ status: 413 });
    const accented = `{"x":"${'é'.repeat(8193)}"}`; // 8 KiB of characters, >16 KiB of bytes
    expect(accented.length).toBeLessThan(MAX_JSON_BYTES);
    await expect(readJsonObject(jsonRequest(accented))).rejects.toMatchObject({ status: 413 });
  });

  it('stops reading and cancels a streamed body without Content-Length right after the limit', async () => {
    const { stream, stats } = trackedStream(new Uint8Array(1024).fill(0x20), 1024); // 1 MiB offered
    const request = jsonRequest(stream);
    expect(request.headers.get('content-length')).toBeNull();
    await expect(readJsonObject(request)).rejects.toMatchObject({ status: 413 });
    // 16 KiB / 1 KiB = 16 chunks, plus the one that crossed the limit, plus at most a small read-ahead.
    expect(stats.pulled).toBeLessThanOrEqual(20);
    expect(stats.cancelled).toBe(true);
  });

  it('stops on oversized chunks even when Content-Length is understated', async () => {
    const { stream, stats } = trackedStream(new Uint8Array(64 * 1024).fill(0x20), 16); // 1 MiB in 64 KiB chunks
    const request = new Request('http://localhost/x', { method: 'POST', headers: { 'content-type': 'application/json' }, body: stream });
    // A spoofed small Content-Length header must not be trusted as the actual size.
    const spoofed = new Request(request, { headers: { 'content-type': 'application/json', 'content-length': '10' } });
    await expect(readJsonObject(spoofed)).rejects.toMatchObject({ status: 413 });
    expect(stats.pulled).toBeLessThanOrEqual(3);
  });

  it('rejects a declared Content-Length over the limit before reading', async () => {
    const { stream, stats } = trackedStream(new Uint8Array(1024), 64);
    const request = new Request(jsonRequest(stream), { headers: { 'content-type': 'application/json', 'content-length': String(MAX_JSON_BYTES + 1) } });
    await expect(readJsonObject(request)).rejects.toMatchObject({ status: 413 });
    expect(stats.pulled).toBeLessThanOrEqual(1);
  });

  it('rejects invalid UTF-8 and invalid JSON with 400', async () => {
    await expect(readJsonObject(jsonRequest(new Uint8Array([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x7d])))).rejects.toMatchObject({ status: 400 });
    await expect(readJsonObject(jsonRequest('{"email":'))).rejects.toMatchObject({ status: 400 });
    await expect(readJsonObject(jsonRequest('[1,2]'))).rejects.toMatchObject({ status: 400 });
    await expect(readJsonObject(jsonRequest(null))).rejects.toMatchObject({ status: 400 });
    await expect(readJsonObject(jsonRequest('{"x":1}', { 'content-length': 'abc' }))).rejects.toMatchObject({ status: 400 });
  });

  it('returns 413 for unauthenticated sign-in requests streamed without a length', async () => {
    const deps = makeDeps();
    const { stream, stats } = trackedStream(encoder.encode(`{"email":"${uniqueEmail()}","pad":"${' '.repeat(1000)}`), 1000);
    const response = await handle(deps, jsonRequest(stream));
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'body_too_large' });
    expect(stats.pulled).toBeLessThanOrEqual(20);
  });
});
