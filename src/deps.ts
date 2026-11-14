import type { Config } from './config.ts';
import type { EmailSender } from './email.ts';
import type { MediaReader, ObjectStore } from './storage.ts';

/** Structured logger. Callers pass fixed event names and non-secret fields only. */
export type Logger = (event: string, fields?: Record<string, string | number | boolean | null>) => void;

export type Deps = {
  db: D1Database;
  /** Writable R2 store (local ingest/fixtures and the optional R2 mirror). */
  store: ObjectStore;
  /** Read path for member streaming: R2 or the private HTTP origin. */
  media: MediaReader;
  config: Config;
  email: EmailSender;
  now: () => number;
  /** Runs work after the response (ctx.waitUntil in the Worker; awaited in tests). */
  defer: (work: Promise<unknown>) => void;
  log: Logger;
};

export const consoleLogger: Logger = (event, fields) => {
  console.log(JSON.stringify({ event, ...(fields ?? {}) }));
};
