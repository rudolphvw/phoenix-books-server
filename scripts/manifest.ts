/** Trusted operator manifest shape shared by the local and production operator CLIs. */
import type { BookInput } from '../src/admin/books.ts';

export type Manifest = { books: (BookInput & { assets: (BookInput['assets'][number] & { file: string })[]; coverImage?: (NonNullable<BookInput['coverImage']> & { file?: string }) | null })[] };

export function toInput(book: Manifest['books'][number]): BookInput {
  return {
    id: book.id,
    title: book.title,
    author: book.author,
    narrator: book.narrator ?? '',
    description: book.description ?? '',
    cover: (book as { cover?: BookInput['cover'] }).cover ?? null,
    coverImage: book.coverImage ?? null,
    assets: book.assets.map((a) => ({ id: a.id, format: a.format, durationSec: a.durationSec, bytes: (a as { bytes?: number }).bytes, sha256: (a as { sha256?: string }).sha256, chapters: a.chapters })),
  };
}
