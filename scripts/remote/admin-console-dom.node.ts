/**
 * The REAL console script (src/admin/ui/script.ts) running in a minimal hand-rolled DOM, inside
 * the normal `npm run check` (no Chromium). It lives beside the operator tests only because this
 * is the repository's node:test runner; workerd cannot evaluate code from strings, Node's `vm`
 * can. It covers the asynchronous behaviour regex tripwires cannot see: late responses after
 * sign-out, the announcement run's lifetime (Stop, reset, navigation), no-progress backoff with a
 * bounded stop, and a double click on Send. The DOM implements only what the script uses.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { CONSOLE_HTML } from '../../src/admin/ui/html.ts';
import { CONSOLE_JS } from '../../src/admin/ui/script.ts';

// ------------------------------------------------------------------ a tiny DOM

type Listener = (event: FakeEvent) => void;
type FakeEvent = { type: string; target: El; defaultPrevented: boolean; preventDefault(): void };

class Nd {
  childNodes: Nd[] = [];
  parentNode: El | null = null;
  readonly doc: Doc;
  constructor(doc: Doc) {
    this.doc = doc;
  }
  get firstChild(): Nd | null {
    return this.childNodes[0] ?? null;
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(value: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (value !== '' && value !== null && value !== undefined) (this as unknown as El).appendChild(new Txt(this.doc, String(value)));
  }
}

class Txt extends Nd {
  data: string;
  constructor(doc: Doc, data: string) {
    super(doc);
    this.data = data;
  }
  override get textContent(): string {
    return this.data;
  }
  override set textContent(value: string) {
    this.data = String(value);
  }
}

class El extends Nd {
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, Listener[]>();
  value = '';
  checked = false;
  disabled = false;
  readOnly = false;
  required = false;
  selected = false;
  open = false;
  readonly style = { props: {} as Record<string, string>, setProperty(name: string, v: string) { this.props[name] = v; } };
  readonly classList = {
    add: (c: string) => this.setAttribute('class', [...new Set([...this.className.split(/\s+/).filter(Boolean), c])].join(' ')),
    remove: (c: string) => this.setAttribute('class', this.className.split(/\s+/).filter((x) => x && x !== c).join(' ')),
    contains: (c: string) => this.className.split(/\s+/).includes(c),
  };
  readonly tagName: string;
  constructor(doc: Doc, tagName: string) {
    super(doc);
    this.tagName = tagName;
  }
  get className(): string {
    return this.attrs.get('class') ?? '';
  }
  set className(v: string) {
    this.attrs.set('class', String(v));
  }
  get id(): string {
    return this.attrs.get('id') ?? '';
  }
  get hidden(): boolean {
    return this.attrs.has('hidden');
  }
  set hidden(v: boolean) {
    if (v) this.attrs.set('hidden', '');
    else this.attrs.delete('hidden');
  }
  get children(): El[] {
    return this.childNodes.filter((c): c is El => c instanceof El);
  }
  get childElementCount(): number {
    return this.children.length;
  }
  setAttribute(name: string, value: string) {
    this.attrs.set(name, String(value));
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attrs.delete(name);
  }
  appendChild<T extends Nd>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  removeChild<T extends Nd>(child: T): T {
    const i = this.childNodes.indexOf(child);
    if (i >= 0) this.childNodes.splice(i, 1);
    child.parentNode = null;
    return child;
  }
  addEventListener(type: string, fn: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  dispatch(type: string): FakeEvent {
    const event: FakeEvent = { type, target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    for (const fn of this.listeners.get(type) ?? []) fn(event);
    return event;
  }
  click() {
    if (this.disabled) return;
    this.dispatch('click');
    if (this.tagName === 'button' && this.getAttribute('type') === 'submit') this.closest('form')?.dispatch('submit');
  }
  closest(tag: string): El | null {
    let n: El | null = this;
    while (n && n.tagName !== tag) n = n.parentNode;
    return n;
  }
  focus() {
    this.doc.activeElement = this;
  }
  scrollIntoView() {}
  showModal() {
    this.open = true;
  }
  close() {
    if (!this.open) return;
    this.open = false;
    this.dispatch('close');
  }
  requestSubmit() {
    this.dispatch('submit');
  }
  descendants(): El[] {
    const out: El[] = [];
    const walk = (n: El) => {
      for (const c of n.children) {
        out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelectorAll(selector: string): El[] {
    return this.descendants().filter((e) => matches(e, selector, this));
  }
  querySelector(selector: string): El | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

/** Compound selectors (tag, #id, .class, [attr], [attr="v"]) joined by descendant spaces. */
function matchesCompound(el: El, compound: string): boolean {
  const re = /(^[a-z]+)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g;
  let m: RegExpExecArray | null;
  let consumed = 0;
  while ((m = re.exec(compound))) {
    consumed += m[0].length;
    if (m[1] && el.tagName !== m[1]) return false;
    if (m[2] && el.id !== m[2]) return false;
    if (m[3] && !el.classList.contains(m[3])) return false;
    if (m[4]) {
      if (m[4] === 'open' ? !el.open : !el.attrs.has(m[4])) return false;
      if (m[5] !== undefined && el.attrs.get(m[4]) !== m[5]) return false;
    }
  }
  if (consumed !== compound.length) throw new Error(`unsupported selector ${compound}`);
  return true;
}
function matches(el: El, selector: string, root: El): boolean {
  const parts = selector.trim().split(/\s+/);
  if (!matchesCompound(el, parts[parts.length - 1]!)) return false;
  let i = parts.length - 2;
  let n = el.parentNode;
  while (i >= 0 && n && n !== root.parentNode) {
    if (matchesCompound(n, parts[i]!)) i -= 1;
    n = n.parentNode;
  }
  return i < 0;
}

class Doc {
  activeElement: El | null = null;
  title = '';
  readyState = 'complete';
  readonly documentElement: El;
  readonly body: El;
  constructor() {
    this.documentElement = new El(this, 'html');
    this.body = this.documentElement.appendChild(new El(this, 'body'));
  }
  createElement(tag: string) {
    return new El(this, tag);
  }
  createTextNode(text: string) {
    return new Txt(this, text);
  }
  getElementById(id: string) {
    return this.documentElement.querySelector(`#${id}`);
  }
  querySelector(s: string) {
    return this.documentElement.querySelector(s);
  }
  querySelectorAll(s: string) {
    return this.documentElement.querySelectorAll(s);
  }
  addEventListener() {}
}

// ------------------------------------------------------------------ the harness

type Call = { method: string; path: string; body: unknown; signal: AbortSignal | undefined };
type Deferred = { resolve: (r: Response) => void; promise: Promise<Response> };
type Handler = (call: Call) => Response | Promise<Response>;

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
function deferred(): Deferred {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((r) => (resolve = r));
  return { resolve, promise };
}

const SESSION = { signedIn: true, accessIdentity: null, accessMode: 'none-local-only', emailAvailable: true, admin: { id: 'mem_admin', email: 'owner@example.test', displayName: null }, csrfToken: `pbc_${'0'.repeat(64)}`, expiresAt: Date.now() + 1e9 };
const OVERVIEW = {
  members: { active: 2, revoked: 0, activeAdmins: 1 }, invitations: { pending: 0 }, books: { published: 1, ready: 0, unpublished: 0, ingesting: 0, draft: 0, failed: 0 },
  requests: { open: 0, planned: 0 }, unannouncedBooks: 1, push: { delivery: 'disabled', pendingEvents: 0 }, email: { available: true, transport: 'test', sentToday: 0, dailyCap: 60, remainingToday: 60 }, recentActivity: [],
};
const ANNOUNCEMENTS = {
  email: { available: true, transport: 'test', sentToday: 0, dailyCap: 60, remainingToday: 60 }, recipients: 30, expectedDays: 1, maxBooksPerAnnouncement: 20, maxRecipients: 1000,
  unannounced: [{ id: 'book1', title: 'A Book', author: 'An Author', publishedAt: Date.now(), hasCover: false }], history: [],
};
function slice(handled: number, stoppedBecause: string, extra: Record<string, unknown> = {}) {
  return { announcement: { id: 'ann_1', recipientCount: 30, completedAt: null, expectedDays: 1, books: [], createdAt: 0, createdBy: { id: 'x', email: null }, counts: { sent: handled, failed: 0, skipped: 0, unknown: 0, pending: 30 - handled, sending: 0 } }, sentThisCall: 0, processedThisCall: 0, stoppedBecause, ...extra };
}

/** Builds the static shell with the ids the script uses (checked against CONSOLE_HTML). */
function shell(doc: Doc) {
  const add = (parent: El, tag: string, attrs: Record<string, string> = {}) => {
    const el = parent.appendChild(doc.createElement(tag));
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
  };
  const b = doc.body;
  const boot = add(b, 'div', { id: 'boot' });
  add(boot, 'div', { class: 'spinner' });
  add(boot, 'p', { id: 'boot-text' });
  const signin = add(b, 'div', { id: 'signin', hidden: '' });
  const start = add(signin, 'form', { id: 'start-form' });
  add(start, 'input', { id: 'start-email' });
  add(start, 'p', { id: 'identity-note' });
  add(start, 'button', { id: 'start-button', type: 'submit' });
  const verify = add(signin, 'form', { id: 'verify-form', hidden: '' });
  add(verify, 'input', { id: 'verify-code' });
  add(verify, 'button', { id: 'verify-button', type: 'submit' });
  add(verify, 'button', { id: 'restart-button', type: 'button' });
  add(signin, 'p', { id: 'signin-message', hidden: '' });
  const sh = add(b, 'div', { id: 'shell', hidden: '' });
  add(sh, 'span', { id: 'who-email' });
  add(sh, 'button', { id: 'signout-button', type: 'button' });
  add(sh, 'nav', { id: 'nav' });
  add(sh, 'main', { id: 'main' });
  add(b, 'div', { id: 'toasts' });
  add(b, 'dialog', { id: 'dialog' });
}

function harness(routes: Record<string, Handler> = {}) {
  const doc = new Doc();
  shell(doc);
  const calls: Call[] = [];
  const timers: { id: number; at: number; fn: () => void; ms: number }[] = [];
  let clock = 0;
  let nextTimer = 1;
  const hashListeners: (() => void)[] = [];
  let hash = '';
  const defaults: Record<string, Handler> = {
    'GET /v1/admin/session': () => json(SESSION),
    'GET /v1/admin/overview': () => json(OVERVIEW),
    'GET /v1/admin/invitations': () => json({ items: [] }),
    'GET /v1/admin/members': () => json({ items: [] }),
    'GET /v1/admin/announcements': () => json(ANNOUNCEMENTS),
    'POST /v1/admin/auth/sign-out': () => json({ signedOut: true }),
  };
  const all = { ...defaults, ...routes };
  const context: Record<string, unknown> = {
    document: doc,
    location: {
      get hash() {
        return hash;
      },
      set hash(v: string) {
        hash = v.startsWith('#') ? v : `#${v}`;
        queueMicrotask(() => hashListeners.forEach((fn) => fn()));
      },
    },
    navigator: {},
    console,
    AbortController,
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextTimer++;
      timers.push({ id, at: clock + (ms || 0), fn, ms: ms || 0 });
      return id;
    },
    clearTimeout: (id: number) => {
      const i = timers.findIndex((t) => t.id === id);
      if (i >= 0) timers.splice(i, 1);
    },
    fetch: (url: string, init: RequestInit) => {
      const call: Call = { method: init.method ?? 'GET', path: url.replace(/\?.*$/, ''), body: init.body ? JSON.parse(String(init.body)) : undefined, signal: init.signal ?? undefined };
      calls.push(call);
      const handler = all[`${call.method} ${call.path}`];
      if (!handler) return Promise.resolve(json({ error: 'not_found' }, 404));
      return Promise.resolve(handler(call));
    },
  };
  context.window = {
    addEventListener: (type: string, fn: () => void) => {
      if (type === 'hashchange') hashListeners.push(fn);
    },
    scrollTo() {},
  };
  vm.createContext(context);
  vm.runInContext(CONSOLE_JS, context);
  const flush = async () => {
    for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
  };
  return {
    doc,
    calls,
    timers,
    flush,
    /** Runs timers that fall due within `ms` (in order), flushing between them. */
    advance: async (ms: number) => {
      const until = clock + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const due = timers[0];
        if (!due || due.at > until) break;
        timers.shift();
        clock = due.at;
        due.fn();
        await flush();
      }
      clock = until;
    },
    go: async (section: string) => {
      (context.location as { hash: string }).hash = section;
      await flush();
    },
    byId: (id: string) => doc.getElementById(id)!,
    button: (text: string, scope?: El) => (scope ?? doc.documentElement).querySelectorAll('button').find((b) => b.textContent.trim() === text || b.textContent.startsWith(text)) ?? null,
    text: () => doc.documentElement.textContent,
    sends: () => calls.filter((c) => /\/announcements\/[^/]+\/send$/.test(c.path)).length,
  };
}

async function signedIn(routes: Record<string, Handler> = {}) {
  const h = harness(routes);
  await h.flush();
  assert.equal(h.byId('shell').hidden, false, 'signed in');
  return h;
}

async function startAnnouncement(h: ReturnType<typeof harness>) {
  await h.go('announcements');
  const box = h.doc.querySelector('.pick input')!;
  box.checked = true;
  box.dispatch('change');
  h.button('Send to')!.click();
  await h.flush();
  const confirm = h.doc.body.children.filter((c) => c.tagName === 'dialog' && c.id !== 'dialog' && c.open);
  assert.equal(confirm.length, 1, 'one confirm dialog');
  confirm[0]!.querySelector('.btn-primary')!.click();
  await h.flush();
}

// ------------------------------------------------------------------ tests

describe('console script in a DOM harness', () => {
  it('the harness shell uses the real page ids', () => {
    for (const id of ['boot', 'boot-text', 'signin', 'start-form', 'start-email', 'identity-note', 'start-button', 'verify-form', 'verify-code', 'verify-button', 'restart-button', 'signin-message', 'shell', 'who-email', 'signout-button', 'nav', 'main', 'toasts', 'dialog']) {
      assert.match(CONSOLE_HTML, new RegExp(`id="${id}"`), id);
    }
  });

  it('a delayed invitation response that arrives after sign-out is discarded and its request aborted', async () => {
    const pending = deferred();
    const h = await signedIn({ 'POST /v1/admin/invitations': () => pending.promise });
    await h.go('invitations');
    h.byId('invite-email').value = 'friend@example.test';
    h.doc.querySelector('main form')!.dispatch('submit');
    await h.flush();
    const request = h.calls.find((c) => c.method === 'POST' && c.path === '/v1/admin/invitations')!;
    assert.ok(request);
    h.byId('signout-button').click();
    await h.flush();
    assert.equal(h.byId('signin').hidden, false);
    assert.equal(request.signal?.aborted, true, 'outstanding request aborted on reset');
    const code = `pbi_${'S'.repeat(43)}`;
    pending.resolve(json({ invitation: { id: 'inv_1', email: 'friend@example.test', expiresAt: Date.now() + 1e8 }, code, email: { requested: false, status: 'not_requested' } }, 201));
    await h.flush();
    assert.equal(h.text().includes(code), false, 'the code never reappears');
    assert.equal(h.byId('dialog').open, false);
    assert.equal(h.byId('dialog').childElementCount, 0);
    assert.equal(h.byId('main').childElementCount, 0);
  });

  it('a delayed data load after sign-out builds nothing', async () => {
    const pending = deferred();
    const h = await signedIn({ 'GET /v1/admin/members': () => pending.promise });
    await h.go('members');
    h.byId('signout-button').click();
    await h.flush();
    pending.resolve(json({ items: [{ id: 'mem_x', email: 'secret-member@example.test', role: 'listener', status: 'active', createdAt: 0, lastSeenAt: null, newTitlesEmail: true, displayName: null }] }));
    await h.flush();
    assert.equal(h.text().includes('secret-member@example.test'), false);
  });

  it('a double click on Send starts exactly one announcement and one run', async () => {
    let sends = 0;
    const h = await signedIn({
      'POST /v1/admin/announcements': () => json({ announcement: slice(0, 'batch_limit').announcement }, 201),
      'POST /v1/admin/announcements/ann_1/send': () => (sends++, json(slice(30, 'complete'))),
    });
    await h.go('announcements');
    const box = h.doc.querySelector('.pick input')!;
    box.checked = true;
    box.dispatch('change');
    const send = h.button('Send to')!;
    send.click();
    send.click();
    await h.flush();
    const confirms = h.doc.body.children.filter((c) => c.tagName === 'dialog' && c.id !== 'dialog' && c.open);
    assert.equal(confirms.length, 1);
    confirms[0]!.querySelector('.btn-primary')!.click();
    await h.flush();
    assert.equal(h.calls.filter((c) => c.method === 'POST' && c.path === '/v1/admin/announcements').length, 1);
    assert.equal(sends, 1);
  });

  it('the run continues while there is progress and stops when the admin navigates away', async () => {
    let n = 0;
    const gate = deferred();
    const h = await signedIn({
      'POST /v1/admin/announcements': () => json({ announcement: slice(0, 'batch_limit').announcement }, 201),
      'POST /v1/admin/announcements/ann_1/send': () => (++n === 2 ? gate.promise : json(slice(10 * n, 'batch_limit'))),
    });
    await startAnnouncement(h);
    assert.equal(h.sends(), 2);
    await h.go('members');
    gate.resolve(json(slice(20, 'batch_limit')));
    await h.flush();
    await h.advance(120_000);
    assert.equal(h.sends(), 2, 'no further slice after navigating away');
  });

  it('the run stops on sign-out (session reset)', async () => {
    let n = 0;
    const gate = deferred();
    const h = await signedIn({
      'POST /v1/admin/announcements': () => json({ announcement: slice(0, 'batch_limit').announcement }, 201),
      'POST /v1/admin/announcements/ann_1/send': () => (++n === 2 ? gate.promise : json(slice(10 * n, 'batch_limit'))),
    });
    await startAnnouncement(h);
    h.byId('signout-button').click();
    await h.flush();
    gate.resolve(json(slice(20, 'batch_limit')));
    await h.flush();
    await h.advance(120_000);
    assert.equal(h.sends(), 2);
  });

  it('"busy" backs off with the server hint, doubling, and stops after a bounded number of no-progress rounds', async () => {
    const h = await signedIn({
      'POST /v1/admin/announcements': () => json({ announcement: slice(0, 'batch_limit').announcement }, 201),
      'POST /v1/admin/announcements/ann_1/send': () => json(slice(5, 'busy', { retryAfterSec: 5 })),
    });
    await startAnnouncement(h);
    assert.equal(h.sends(), 1, 'first call made; the first answer is progress (5 handled), then busy');
    const waits: number[] = [];
    for (let i = 0; i < 10; i++) {
      const next = h.timers.filter((t) => t.ms >= 1000 && t.ms !== 4500 && t.ms !== 8000).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      waits.push(next.ms);
      await h.advance(next.ms);
    }
    assert.ok(h.sends() <= 6, `bounded: ${h.sends()} calls`);
    assert.deepEqual(waits.slice(0, 3), [5000, 5000, 10000]);
    assert.match(h.text(), /no progress after 5 tries/);
    assert.equal(h.timers.filter((t) => t.ms >= 1000 && t.ms !== 4500 && t.ms !== 8000).length, 0, 'no further polling scheduled');
  });

  it('"batch_limit" without progress cannot spin: it stops after a bounded number of calls', async () => {
    const h = await signedIn({
      'POST /v1/admin/announcements': () => json({ announcement: slice(0, 'batch_limit').announcement }, 201),
      'POST /v1/admin/announcements/ann_1/send': () => json(slice(3, 'batch_limit')),
    });
    await startAnnouncement(h);
    await h.advance(60_000);
    assert.ok(h.sends() <= 6, `bounded: ${h.sends()} calls`);
    assert.match(h.text(), /no progress after 5 tries/);
  });

  it('a delayed announcement-creation response does not start sending after the admin navigated away', async () => {
    const pending = deferred();
    const h = await signedIn({
      'POST /v1/admin/announcements': () => pending.promise,
      'POST /v1/admin/announcements/ann_late/send': () => json(slice(30, 'complete')),
    });
    await startAnnouncement(h);
    assert.equal(h.calls.filter((c) => c.method === 'POST' && c.path === '/v1/admin/announcements').length, 1);
    await h.go('members');
    pending.resolve(json({ announcement: { ...slice(0, 'batch_limit').announcement, id: 'ann_late' } }, 201));
    await h.flush();
    await h.advance(120_000);
    assert.equal(h.sends(), 0, 'no send call from the stale callback');
  });

  it('a creation response that arrives while the admin is still on the page starts the run', async () => {
    const pending = deferred();
    const h = await signedIn({
      'POST /v1/admin/announcements': () => pending.promise,
      'POST /v1/admin/announcements/ann_1/send': () => json(slice(30, 'complete')),
    });
    await startAnnouncement(h);
    pending.resolve(json({ announcement: slice(0, 'batch_limit').announcement }, 201));
    await h.flush();
    assert.equal(h.sends(), 1);
  });

  it('delayed unknown-outcome responses neither start a run nor rebuild a section the admin left', async () => {
    const unknownHistory = {
      ...ANNOUNCEMENTS,
      unannounced: [],
      history: [{ ...slice(27, 'complete').announcement, counts: { sent: 27, failed: 0, skipped: 0, unknown: 3, pending: 0, sending: 0 } }],
    };
    for (const [label, confirmClass, action] of [['Resend (may duplicate)', '.btn-danger', 'resend'], ['Mark as delivered', '.btn-primary', 'mark_done']] as const) {
      const pending = deferred();
      const h = await signedIn({
        'GET /v1/admin/announcements': () => json(unknownHistory),
        'POST /v1/admin/announcements/ann_1/unknown': () => pending.promise,
        'POST /v1/admin/announcements/ann_1/send': () => json(slice(30, 'complete')),
      });
      await h.go('announcements');
      h.button(label)!.click();
      await h.flush();
      const confirm = h.doc.body.children.filter((c) => c.tagName === 'dialog' && c.id !== 'dialog' && c.open);
      assert.equal(confirm.length, 1, label);
      confirm[0]!.querySelector(confirmClass)!.click();
      await h.flush();
      const request = h.calls.find((c) => c.path === '/v1/admin/announcements/ann_1/unknown');
      assert.deepEqual(request?.body, { action }, label);
      await h.go('members');
      const listLoads = h.calls.filter((c) => c.method === 'GET' && c.path === '/v1/admin/announcements').length;
      pending.resolve(json({ announcement: unknownHistory.history[0] }));
      await h.flush();
      await h.advance(120_000);
      assert.equal(h.sends(), 0, `${label}: no run from the stale callback`);
      assert.equal(h.calls.filter((c) => c.method === 'GET' && c.path === '/v1/admin/announcements').length, listLoads, `${label}: the left section is not reloaded`);
    }
  });

  it('Stop finishes the current slice and makes no further calls', async () => {
    let n = 0;
    const gate = deferred();
    const h = await signedIn({
      'POST /v1/admin/announcements': () => json({ announcement: slice(0, 'batch_limit').announcement }, 201),
      'POST /v1/admin/announcements/ann_1/send': () => (++n === 1 ? gate.promise : json(slice(10 * n, 'batch_limit'))),
    });
    await startAnnouncement(h);
    h.button('Stop after this batch')!.click();
    gate.resolve(json(slice(10, 'batch_limit')));
    await h.flush();
    await h.advance(60_000);
    assert.equal(h.sends(), 1);
    assert.match(h.text(), /Stopped/);
  });
});
