import { describe, expect, it } from 'vitest';
import { createDraftBook, type BookInput } from '../src/admin/books.ts';
import { bookInput, makeDeps, unique } from './helpers.ts';

/**
 * Format and cover type are looked up on plain objects. Names every object inherits
 * ("toString", "constructor", "__proto__", ...) must be refused as unsupported, by the lookup
 * itself rather than by a later check that happens to trip.
 */
describe('createDraftBook format and cover-type lookups', () => {
  const INHERITED = ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf'];

  it.each(INHERITED)('refuses the audio format "%s" as unsupported and writes nothing', async (format) => {
    const deps = makeDeps();
    const id = unique('fmt');
    const input = bookInput(id);
    (input.assets[0] as { format: string }).format = format;
    await expect(createDraftBook(deps.db, input, deps.now())).rejects.toThrow(/unsupported format/);
    expect(await deps.db.prepare('SELECT COUNT(*) AS n FROM books WHERE id = ?').bind(id).first()).toEqual({ n: 0 });
  });

  it.each(INHERITED)('refuses the cover content type "%s" and writes nothing', async (contentType) => {
    const deps = makeDeps();
    const id = unique('cov');
    const input = bookInput(id);
    input.coverImage = { id: `${id}-cover`, contentType } as unknown as BookInput['coverImage'];
    await expect(createDraftBook(deps.db, input, deps.now())).rejects.toThrow(/invalid cover image/);
    expect(await deps.db.prepare('SELECT COUNT(*) AS n FROM books WHERE id = ?').bind(id).first()).toEqual({ n: 0 });
  });
});
