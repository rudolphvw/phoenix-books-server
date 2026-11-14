/**
 * Browser regression checks for the admin console (MANUAL: not part of `npm run check`, because
 * it needs a local Chromium and a running `wrangler dev`). Local only; contacts nothing else.
 *
 *   npx wrangler dev --local --ip 127.0.0.1 --port 8797 \
 *     --var ADMIN_ORIGIN:http://127.0.0.1:8797 --var ADMIN_ACCESS:none
 *   node scripts/admin-console-browser.ts --chrome <path to chrome/headless shell> \
 *     --admin owner@phoenixbooks.local.test [--origin http://127.0.0.1:8797] [--out <dir>]
 *
 * Needs local state with that admin, at least one published-but-unannounced book and more than
 * SEND_SLICE opted-in members (docs/configuration.md#admin-console shows the seeding). Checks:
 *   1. sign-out failure (network error, then HTTP 500) is reported persistently with Retry and
 *      the server session stays valid; Retry then signs out for real (review finding 8);
 *   2. after the invitation dialog closes (button or Escape) the code is gone from the DOM, and
 *      sign-out clears privileged page content (finding 9);
 *   3. one press of Send drives a multi-slice announcement to completion (finding 2);
 *   4. no console errors and no CSP violations throughout.
 * Exit code 0 only when every check passes.
 */
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { chrome: { type: 'string' }, origin: { type: 'string', default: 'http://127.0.0.1:8797' }, admin: { type: 'string' }, out: { type: 'string' }, port: { type: 'string', default: '9341' } } });
if (!values.chrome || !values.admin) {
  console.error('usage: node scripts/admin-console-browser.ts --chrome <binary> --admin <email> [--origin <url>] [--out <dir>]');
  process.exit(2);
}
const ORIGIN = values.origin!;
const ADMIN = values.admin;
const apiDir = new URL('..', import.meta.url).pathname;
const profile = mkdtempSync(join(tmpdir(), 'pb-console-'));
// --no-sandbox: a throwaway profile on a local page we serve ourselves.
const chrome = spawn(values.chrome, [`--remote-debugging-port=${values.port}`, `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', '--no-sandbox', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const results: { check: string; ok: boolean; detail?: string }[] = [];
const problems: string[] = [];
const record = (check: string, ok: boolean, detail?: string) => results.push({ check, ok, ...(detail ? { detail } : {}) });

type Message = { id?: number; method?: string; params?: Record<string, any>; result?: any; error?: unknown };
let ws: WebSocket;
let seq = 0;
const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
const listeners: ((m: Message) => void)[] = [];
const send = (method: string, params: Record<string, unknown> = {}): Promise<any> =>
  new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
async function evaluate<T = unknown>(expression: string): Promise<T> {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`eval failed: ${expression.slice(0, 80)}`);
  return r.result.value as T;
}
async function waitFor(expression: string, timeout = 15_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      if (await evaluate<boolean>(expression)) return;
    } catch {
      // page navigating
    }
    await sleep(100);
  }
  throw new Error(`timeout waiting for ${expression}`);
}
function d1(sql: string): Record<string, unknown>[] {
  const out = execFileSync('npx', ['wrangler', 'd1', 'execute', 'DB', '--local', '--json', '--command', sql], { cwd: apiDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return (JSON.parse(out) as { results: Record<string, unknown>[] }[])[0]!.results;
}
async function shot(name: string): Promise<void> {
  if (!values.out) return;
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(values.out, `browser-${name}.png`), Buffer.from(data as string, 'base64'));
}
const clickText = (text: string, scope = 'document') =>
  evaluate(`(() => { const el = [...${scope}.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(text)} && !b.disabled); if (!el) throw new Error('no button'); el.click(); return true; })()`);
const serverSignedIn = () => evaluate<boolean>(`fetch('/v1/admin/session', { credentials: 'same-origin' }).then((r) => r.json()).then((s) => s.signedIn)`);

async function signIn(): Promise<void> {
  await send('Page.navigate', { url: `${ORIGIN}/` });
  await waitFor(`!document.getElementById('signin').hidden`);
  await evaluate(`document.getElementById('start-email').value = ${JSON.stringify(ADMIN)}; document.getElementById('start-button').click(); true`);
  await waitFor(`!document.getElementById('verify-form').hidden`);
  await sleep(300);
  const body = String(d1(`SELECT body FROM dev_email_outbox WHERE kind = 'admin_code' AND to_email = '${ADMIN.replace(/'/g, "''")}' ORDER BY created_at DESC LIMIT 1`)[0]!.body);
  const code = /\d{6}/.exec(body)![0];
  await evaluate(`document.getElementById('verify-code').value = ${JSON.stringify(code)}; document.getElementById('verify-button').click(); true`);
  await waitFor(`!document.getElementById('shell').hidden && !!document.querySelector('.stat')`);
}

try {
  let target: { webSocketDebuggerUrl: string } | undefined;
  for (let i = 0; i < 50 && !target; i++) {
    try {
      target = ((await (await fetch(`http://127.0.0.1:${values.port}/json/list`)).json()) as { type: string; webSocketDebuggerUrl: string }[]).find((t) => t.type === 'page');
    } catch {
      await sleep(200);
    }
  }
  if (!target) throw new Error('chrome did not start');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data)) as Message;
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id)!;
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method === 'Runtime.exceptionThrown') problems.push(`exception: ${JSON.stringify(msg.params?.exceptionDetails?.exception?.description ?? msg.params?.exceptionDetails?.text)}`);
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') problems.push(`console.error: ${JSON.stringify(msg.params.args)}`);
    if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error' && !/Failed to load resource/.test(msg.params.entry.text)) problems.push(`log: ${msg.params.entry.text}`);
    for (const l of listeners) l(msg);
  });
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Network.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1366, height: 900, deviceScaleFactor: 1, mobile: false });

  // ---- 2. invitation dialog wiping ------------------------------------------------------------
  await signIn();
  await evaluate(`location.hash = 'invitations'; true`);
  await waitFor(`!!document.getElementById('invite-email') && !document.querySelector('.loading')`);
  const inviteEmail = `browser-${Date.now()}@phoenixbooks.local.test`;
  await evaluate(`document.getElementById('invite-email').value = ${JSON.stringify(inviteEmail)}; document.getElementById('invite-send').checked = false; document.querySelector('form.card').requestSubmit(); true`);
  await waitFor(`!!document.querySelector('#dialog .code-box')`);
  const code = await evaluate<string>(`document.querySelector('.code-box').textContent`);
  await shot('invitation-open');
  await clickText('Done', "document.getElementById('dialog')");
  await sleep(100);
  record('invitation code gone from the DOM after Done', !(await evaluate<boolean>(`document.documentElement.outerHTML.includes(${JSON.stringify(code)})`)));
  await evaluate(`document.getElementById('invite-email').value = ${JSON.stringify(`esc-${inviteEmail}`)}; document.querySelector('form.card').requestSubmit(); true`);
  // Wait for a NEW code (a stale box from an unwiped dialog must not satisfy this).
  await waitFor(`document.getElementById('dialog').open && /^pbi_/.test((document.querySelector('#dialog .code-box') || {}).textContent || '') && document.querySelector('#dialog .code-box').textContent !== ${JSON.stringify(code)}`);
  const code2 = await evaluate<string>(`document.querySelector('#dialog .code-box').textContent`);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(200);
  record('invitation code gone from the DOM after Escape', !(await evaluate<boolean>(`document.documentElement.outerHTML.includes(${JSON.stringify(code2)})`)));

  // ---- 1. sign-out failure handling ---------------------------------------------------------
  await send('Fetch.enable', { patterns: [{ urlPattern: '*/v1/admin/auth/sign-out*', requestStage: 'Request' }] });
  let mode: 'network' | 'server' | 'pass' = 'network';
  listeners.push((m) => {
    if (m.method !== 'Fetch.requestPaused') return;
    const requestId = m.params!.requestId as string;
    if (mode === 'network') void send('Fetch.failRequest', { requestId, errorReason: 'ConnectionReset' });
    else if (mode === 'server') void send('Fetch.fulfillRequest', { requestId, responseCode: 500, responseHeaders: [{ name: 'content-type', value: 'application/json' }], body: Buffer.from('{"error":"internal_error"}').toString('base64') });
    else void send('Fetch.continueRequest', { requestId });
  });
  for (const m of ['network', 'server'] as const) {
    mode = m;
    await evaluate(`document.getElementById('signout-button').click(); true`);
    await waitFor(`document.getElementById('dialog').open && document.getElementById('dialog').textContent.includes('Sign-out did not complete')`);
    const stillShell = await evaluate<boolean>(`!document.getElementById('shell').hidden && document.getElementById('signin').hidden`);
    record(`sign-out ${m} failure: shown persistently, still signed in on the page`, stillShell);
    record(`sign-out ${m} failure: server session still valid (so the page must not claim otherwise)`, await serverSignedIn());
    await shot(`signout-failed-${m}`);
    if (m === 'network') await clickText('Close', "document.getElementById('dialog')");
  }
  mode = 'pass';
  await clickText('Try again', "document.getElementById('dialog')");
  await waitFor(`!document.getElementById('signin').hidden`);
  record('Retry signs out for real (server confirms)', !(await serverSignedIn()));
  record('sign-out clears privileged content (main, nav, dialog, identity)', await evaluate<boolean>(`document.getElementById('main').childElementCount === 0 && document.getElementById('nav').childElementCount === 0 && document.getElementById('dialog').childElementCount === 0 && document.getElementById('who-email').textContent === ''`));
  record('sign-in message says signed out only after the server confirmed', await evaluate<boolean>(`document.getElementById('signin-message').textContent === 'You are signed out.'`));
  await send('Fetch.disable');

  // ---- 3. multi-slice announcement with one press -------------------------------------------
  await signIn();
  let sendCalls = 0;
  listeners.push((m) => {
    if (m.method === 'Network.requestWillBeSent' && /\/v1\/admin\/announcements\/[^/]+\/send$/.test(String(m.params?.request?.url))) sendCalls += 1;
  });
  await evaluate(`location.hash = 'announcements'; true`);
  await waitFor(`document.querySelectorAll('.pick input').length >= 1`);
  await evaluate(`document.querySelector('.pick input').click(); true`);
  await evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent.startsWith('Send to')).click(); true`);
  await waitFor(`document.querySelectorAll('dialog[open]').length === 1`);
  await evaluate(`document.querySelector('dialog[open] .btn-primary').click(); true`);
  await waitFor(`[...document.querySelectorAll('[role=status], .toast')].some((e) => /All done|budget is used up/.test(e.textContent))`, 60_000);
  await shot('announcement-done');
  record(`one Send press drove ${sendCalls} slice calls (needs > 1)`, sendCalls > 1);
  record('final state reported to the admin', await evaluate<boolean>(`[...document.querySelectorAll('[role=status]')].some((e) => /accepted of/.test(e.textContent))`));
} catch (error) {
  record('driver', false, (error as Error).message);
  await shot('failure').catch(() => undefined);
} finally {
  record('no console errors or CSP violations', problems.length === 0, problems.join(' | ') || undefined);
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.check}${r.detail ? `  (${r.detail})` : ''}`);
  try {
    ws!?.close();
  } catch {
    // already closed
  }
  chrome.kill();
  rmSync(profile, { recursive: true, force: true });
  process.exitCode = results.every((r) => r.ok) ? 0 : 1;
}
