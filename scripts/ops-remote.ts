/**
 * Phoenix Books REMOTE operator CLI (explicit, separate from `npm run ops`).
 *
 *   npm run ops:remote -- help
 *   npm run ops:remote -- <command> --target <operator-target.json> [flags]
 *
 * Order of operations for every command (no step can fall back to local state
 * or another account):
 *   1. Parse arguments; refuse unknown commands/flags and credential-like values.
 *   2. Require the pinned Wrangler version.
 *   3. Load the private target file (owner-only writable), then read and
 *      validate any private credential files the command needs (origin key,
 *      Access service-token pair).
 *   4. Read the CURRENT Wrangler credential into memory (never printed).
 *   5. Verify account (id + name), zone ownership (id, name, account, active)
 *      and the D1 database (id + name in that account) with the Cloudflare API.
 *   6. Print the verified target, then open D1 through a Wrangler remote
 *      binding pinned to that account/database, refuse a local binding and
 *      check migrations read-only.
 *   7. Run the command through the reviewed src/admin helpers.
 * See docs/self-hosting.md.
 */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getPlatformProxy } from 'wrangler';
import { cloudflareApi, IdentityError, installedWranglerVersion, PINNED_WRANGLER_VERSION, readWranglerCredential, verifyTarget, type Credential, type FetchLike } from './remote/cloudflareApi.ts';
import { CommandError, helpText, parseArgs, type OperatorIo } from './remote/commands.ts';
import { OperatorError } from '../src/admin/operator.ts';
import { installSignalCleanup, redact, RemoteDatabaseError, runCleanups, withRemoteDatabase, type ProxyFactory } from './remote/remoteD1.ts';
import { describeTarget, loadTargetFile, TargetError, usesR2 } from './remote/target.ts';

export type OperatorDeps = {
  wranglerVersion: () => string;
  readCredential: () => Promise<Credential>;
  apiFetch: FetchLike;
  proxyFactory: ProxyFactory;
  originFetch: FetchLike;
  io: OperatorIo;
  now: () => number;
};

/** Returns the process exit code. All failures before step 7 leave the database untouched. */
export async function runRemoteOperator(argv: readonly string[], deps: OperatorDeps): Promise<number> {
  if (argv.length === 0 || argv[0] === 'help' || argv[0] === '--help') {
    deps.io.out(helpText());
    return 0;
  }
  let databaseOpened = false;
  try {
    const args = parseArgs(argv);
    const version = deps.wranglerVersion();
    if (version !== PINNED_WRANGLER_VERSION) throw new CommandError(`wrangler ${version} is installed; the operator was reviewed against ${PINNED_WRANGLER_VERSION} (run npm ci)`);
    const target = loadTargetFile(args.targetPath);
    if (args.spec.r2Only && !usesR2(target)) throw new CommandError(`${args.command} needs an R2 target (bucketName set); this server reads audio from an origin`);
    // Private credential files (e.g. the origin key and Access pair) are validated before
    // any Cloudflare API call or database session.
    const prepared = args.spec.beforeDatabase?.(args.flags, target);
    deps.io.out(describeTarget(target, false));
    const credential = await deps.readCredential();
    const identity = await verifyTarget(cloudflareApi(credential, deps.apiFetch), target);
    deps.io.out(describeTarget(target, true));
    deps.io.out(`  zone status ${identity.zoneStatus}; database created ${identity.databaseCreatedAt ?? 'unknown'}`);
    if (identity.bucketCreatedAt !== undefined) deps.io.out(`  bucket created ${identity.bucketCreatedAt ?? 'unknown'}`);
    deps.io.out(`Command: ${args.command}${args.spec.mutates ? `  (WRITES to the remote database of ${target.hostname})` : '  (read-only)'}`);
    await withRemoteDatabase(target, deps.proxyFactory, (db, bindings) => {
      databaseOpened = true;
      return args.spec.run({ db, media: bindings.media, target, flags: args.flags, io: deps.io, now: deps.now, originFetch: deps.originFetch, prepared });
    });
    return 0;
  } catch (error) {
    // Own error types carry fixed, secret-free messages; anything else is scrubbed.
    const own = error instanceof CommandError || error instanceof TargetError || error instanceof IdentityError || error instanceof RemoteDatabaseError || error instanceof OperatorError;
    deps.io.out(`error: ${own ? (error as Error).message : redact(error)}`);
    if (databaseOpened) deps.io.out('The database was open: check the effect with the matching list command before retrying.');
    else deps.io.out('Nothing was changed: the command stopped before the database was opened.');
    return 1;
  }
}

function realDeps(): OperatorDeps {
  return {
    wranglerVersion: installedWranglerVersion,
    readCredential: readWranglerCredential,
    apiFetch: (input, init) => fetch(input, init),
    proxyFactory: (options) => getPlatformProxy(options),
    originFetch: (input, init) => fetch(input, init),
    io: {
      out: (line) => console.log(line),
      table: (rows) => console.table(rows),
      stdoutIsTty: process.stdout.isTTY === true,
    },
    now: () => Date.now(),
  };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  installSignalCleanup();
  runRemoteOperator(process.argv.slice(2), realDeps()).then(
    async (code) => {
      await runCleanups();
      process.exitCode = code;
    },
    async () => {
      await runCleanups();
      process.exitCode = 1;
    },
  );
}
