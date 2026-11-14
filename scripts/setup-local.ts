/**
 * Creates or completes .dev.vars with fresh random LOCAL-ONLY
 * secrets for `wrangler dev` and the operator CLI: AUTH_PEPPER and a separate
 * PUSH_TOKEN_KEY (+ id). Never overwrites an existing value and never prints a
 * secret. .dev.vars is git-ignored.
 */
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const target = fileURLToPath(new URL('../.dev.vars', import.meta.url).href);
if (!existsSync(target)) {
  writeFileSync(target, `# Local development only. Generated ${new Date().toISOString()}. Do not commit or reuse.\n`, { mode: 0o600 });
}
const current = readFileSync(target, 'utf8');
const has = (name: string) => new RegExp(`^${name}=`, 'm').test(current);
const added: string[] = [];
const secret = () => randomBytes(32).toString('base64url');
if (!has('AUTH_PEPPER')) {
  appendFileSync(target, `AUTH_PEPPER=${secret()}\n`);
  added.push('AUTH_PEPPER');
}
if (!has('PUSH_TOKEN_KEY')) {
  appendFileSync(target, `PUSH_TOKEN_KEY=${secret()}\nPUSH_TOKEN_KEY_ID=local-1\n`);
  added.push('PUSH_TOKEN_KEY', 'PUSH_TOKEN_KEY_ID');
}
console.log(added.length ? `Added to .dev.vars (values not shown): ${added.join(', ')}` : '.dev.vars already complete; leaving it unchanged.');
