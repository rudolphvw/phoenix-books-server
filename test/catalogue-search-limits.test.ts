import { describe, expect, it } from 'vitest';
import { body, call, inviteAndSignIn, makeDeps, seedBook } from './helpers.ts';

/**
 * Local workerd SQLite permits longer LIKE patterns than production D1's documented 50-byte
 * limit. Model that boundary around the real binding, leaving actual SQL/results to local D1.
 * https://developers.cloudflare.com/d1/platform/limits/
 */
function withProductionPatternLimit(db: D1Database): D1Database {
  return new Proxy(db, {
    get(target, key) {
      if (key === 'prepare') return (sql: string) => {
        const statement = target.prepare(sql);
        if (!/\b(?:LIKE|GLOB)\b/i.test(sql)) return statement;
        return new Proxy(statement, {
          get(prepared, method) {
            if (method === 'bind') return (...values: unknown[]) => {
              if (values.some((v) => typeof v === 'string' && new TextEncoder().encode(v).byteLength > 50)) throw new Error('LIKE or GLOB pattern too complex');
              return prepared.bind(...values);
            };
            const value = Reflect.get(prepared, method);
            return typeof value === 'function' ? value.bind(prepared) : value;
          },
        });
      };
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

describe('catalogue search on production D1', () => {
  it.each(['__proto__', 'constructor', 'toString'])('rejects inherited sort property %s', async (sort) => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    expect((await call(deps, 'GET', `/v1/books?sort=${sort}`, { token: session.token })).status).toBe(400);
  });

  it('the platform-boundary double rejects overlong LIKE patterns', () => {
    const deps = makeDeps();
    const db = withProductionPatternLimit(deps.db);
    expect(() => db.prepare('SELECT ? LIKE ?').bind('title', 'x'.repeat(51))).toThrow('pattern too complex');
  });

  it.each(['long audiobook title '.repeat(3).trim(), '語'.repeat(18), '_'.repeat(26)])('searches a long literal substring %j without exceeding pattern limits', async (q) => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const book = await seedBook(deps, { title: `Before ${q} After` });
    deps.db = withProductionPatternLimit(deps.db);
    const response = await call(deps, 'GET', `/v1/books?q=${encodeURIComponent(q)}`, { token: session.token });
    expect(response.status).toBe(200);
    const result = await body<{ items: { id: string }[] }>(response);
    expect(result.items.map((b) => b.id)).toContain(book.input.id);
  });
});
