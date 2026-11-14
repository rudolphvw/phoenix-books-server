import { env, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

describe('worker entry', () => {
  it('serves health through the real Worker with local D1/R2 bindings', async () => {
    const response = await SELF.fetch('http://localhost/v1/health');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, service: 'phoenix-books-api', environment: 'test' });
    const tables = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'members'").first();
    expect(tables).not.toBeNull();
  });
});
