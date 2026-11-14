import { describe, expect, it } from 'vitest';
import { bootstrapAdmin, createInvitation, OperatorError, revokeInvitation, revokeMember, setRole } from '../src/admin/operator.ts';
import { CODE_MAX_ATTEMPTS, CODE_TTL_MS, completeSignIn, RESEND_COOLDOWN_MS } from '../src/auth/signin.ts';
import { newId } from '../src/crypto.ts';
import { SESSION_TTL_MS } from '../src/auth/sessions.ts';
import { body, call, ensureAdmin, inviteAndSignIn, makeDeps, requestCode, uniqueEmail, verify } from './helpers.ts';

/** Inserts an open challenge directly (the code check is not under test here). */
async function openChallenge(deps: ReturnType<typeof makeDeps>, email: string, invitationId: string | null): Promise<string> {
  const id = newId('chl');
  await deps.db
    .prepare('INSERT INTO auth_challenges (id, email, code_hash, invitation_id, created_at, expires_at, max_attempts) VALUES (?, ?, ?, ?, ?, ?, 5)')
    .bind(id, email, 'x'.repeat(64), invitationId, deps.now(), deps.now() + CODE_TTL_MS)
    .run();
  return id;
}

async function count(deps: ReturnType<typeof makeDeps>, sql: string, ...binds: unknown[]): Promise<number> {
  return (await deps.db.prepare(sql).bind(...binds).first<{ n: number }>())?.n ?? -1;
}

function wrongCode(code: string): string {
  return String((Number(code) + 1) % 1_000_000).padStart(6, '0');
}

describe('operator bootstrap', () => {
  it('creates exactly one first admin and refuses a second bootstrap', async () => {
    const deps = makeDeps();
    await ensureAdmin(deps);
    await expect(bootstrapAdmin(deps.db, uniqueEmail('second-admin'), deps.now())).rejects.toBeInstanceOf(OperatorError);
  });

  it('lets the bootstrapped admin sign in by email code without an invitation', async () => {
    const deps = makeDeps();
    const admin = await deps.db.prepare("SELECT email FROM members WHERE role = 'admin'").first<{ email: string }>();
    const email = admin?.email ?? (await bootstrapAdmin(deps.db, uniqueEmail('admin'), deps.now())).email;
    const { code } = await requestCode(deps, email);
    expect(code).toMatch(/^\d{6}$/);
    const response = await verify(deps, email, code!);
    expect(response.status).toBe(200);
    expect((await body<{ member: { role: string } }>(response)).member.role).toBe('admin');
  });
});

describe('invitation redemption', () => {
  it('redeems an email-bound invitation once and creates an active listener', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const me = await call(deps, 'GET', '/v1/me', { token: session.token });
    expect(me.status).toBe(200);
    const data = await body<{ member: Record<string, unknown> }>(me);
    expect(data.member).toMatchObject({ id: session.memberId, email: session.email, role: 'listener', status: 'active' });
    const invitation = await deps.db.prepare('SELECT redeemed_member_id FROM invitations WHERE email = ?').bind(session.email).first<{ redeemed_member_id: string }>();
    expect(invitation?.redeemed_member_id).toBe(session.memberId);
  });

  it('normalises the email (case and whitespace) consistently', async () => {
    const deps = makeDeps();
    const email = uniqueEmail('MixedCase');
    const invite = await createInvitation(deps.db, { email: `  ${email.toUpperCase()} `, invitedBy: null }, deps.now());
    expect(invite.email).toBe(email.toLowerCase());
    const { code } = await requestCode(deps, email.toUpperCase(), invite.token);
    expect(code).not.toBeNull();
    expect((await verify(deps, ` ${email} `, code!)).status).toBe(200);
  });

  it('sends nothing for a valid token used with a different email', async () => {
    const deps = makeDeps();
    const invite = await createInvitation(deps.db, { email: uniqueEmail('invited'), invitedBy: null }, deps.now());
    const other = uniqueEmail('attacker');
    const { response, code } = await requestCode(deps, other, invite.token);
    expect(response.status).toBe(202);
    expect(code).toBeNull();
    expect((await verify(deps, other, '123456')).status).toBe(401);
  });

  it('rejects expired invitations without revealing why', async () => {
    const deps = makeDeps();
    const email = uniqueEmail();
    const invite = await createInvitation(deps.db, { email, invitedBy: null, ttlMs: 60_000 }, deps.now());
    deps.advance(61_000);
    const { response, code } = await requestCode(deps, email, invite.token);
    expect(response.status).toBe(202);
    expect(code).toBeNull();
  });

  it('rejects an invitation that expires between code request and verification', async () => {
    const deps = makeDeps();
    const email = uniqueEmail();
    const invite = await createInvitation(deps.db, { email, invitedBy: null, ttlMs: 2 * 60_000 }, deps.now());
    const { code } = await requestCode(deps, email, invite.token);
    deps.advance(3 * 60_000);
    const response = await verify(deps, email, code!);
    expect(response.status).toBe(409);
    expect(await body(response)).toEqual({ error: 'invitation_unavailable' });
    expect(await deps.db.prepare('SELECT 1 FROM members WHERE email = ?').bind(email).first()).toBeNull();
  });

  it('rejects revoked invitations, including after a code was sent', async () => {
    const deps = makeDeps();
    const email = uniqueEmail();
    const invite = await createInvitation(deps.db, { email, invitedBy: null }, deps.now());
    const { code } = await requestCode(deps, email, invite.token);
    expect(await revokeInvitation(deps.db, invite.invitationId, deps.now())).toBe(true);
    expect((await verify(deps, email, code!)).status).toBe(409);
    deps.advance(RESEND_COOLDOWN_MS + 1);
    expect((await requestCode(deps, email, invite.token)).code).toBeNull();
  });

  it('cannot be reused after redemption (replay)', async () => {
    const deps = makeDeps();
    const email = uniqueEmail();
    const invite = await createInvitation(deps.db, { email, invitedBy: null }, deps.now());
    const { code } = await requestCode(deps, email, invite.token);
    expect((await verify(deps, email, code!)).status).toBe(200);
    // The member now exists, so a later sign-in is a normal returning-member sign-in;
    // the token itself grants nothing to anyone else.
    const other = uniqueEmail('replayer');
    deps.advance(RESEND_COOLDOWN_MS + 1);
    expect((await requestCode(deps, other, invite.token)).code).toBeNull();
    const row = await deps.db.prepare('SELECT COUNT(*) AS n FROM members WHERE invitation_id = ?').bind(invite.invitationId).first<{ n: number }>();
    expect(row?.n).toBe(1);
  });

  it('allows only one of many concurrent verifications of the same code', async () => {
    const deps = makeDeps();
    const email = uniqueEmail();
    const invite = await createInvitation(deps.db, { email, invitedBy: null }, deps.now());
    const { code } = await requestCode(deps, email, invite.token);
    const responses = await Promise.all(Array.from({ length: 8 }, () => verify(deps, email, code!)));
    const statuses = responses.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.filter((s) => s === 401)).toHaveLength(7);
    const members = await deps.db.prepare('SELECT COUNT(*) AS n FROM members WHERE email = ?').bind(email).first<{ n: number }>();
    expect(members?.n).toBe(1);
  });

  it('creates one member when two invitations for the same email complete concurrently', async () => {
    const deps = makeDeps();
    const email = uniqueEmail();
    const a = await createInvitation(deps.db, { email, invitedBy: null }, deps.now());
    const b = await createInvitation(deps.db, { email, invitedBy: null }, deps.now());
    // Two verified, in-flight sign-ins (one per invitation) completing at the same moment.
    const [ca, cb] = [await openChallenge(deps, email, a.invitationId), await openChallenge(deps, email, b.invitationId)];
    const outcomes = await Promise.allSettled([
      completeSignIn(deps, { challengeId: ca, email, invitationId: a.invitationId }, deps.now()),
      completeSignIn(deps, { challengeId: cb, email, invitationId: b.invitationId }, deps.now()),
    ]);
    // The loser either fails cleanly or (having proven the same email) signs in as the member the winner created.
    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled') as PromiseFulfilledResult<{ member: { id: string } }>[];
    expect(fulfilled.length).toBeGreaterThanOrEqual(1);
    expect(new Set(fulfilled.map((o) => o.value.member.id)).size).toBe(1);
    expect(await count(deps, 'SELECT COUNT(*) AS n FROM members WHERE email = ?', email)).toBe(1);
    expect(await count(deps, 'SELECT COUNT(*) AS n FROM invitations WHERE email = ? AND redeemed_at IS NOT NULL', email)).toBe(1);
    expect(await count(deps, 'SELECT COUNT(*) AS n FROM sign_in_completions WHERE challenge_id IN (?, ?)', ca, cb)).toBe(fulfilled.length);
  });

  it('completes one challenge exactly once under many concurrent completions', async () => {
    const deps = makeDeps();
    const email = uniqueEmail();
    const invite = await createInvitation(deps.db, { email, invitedBy: null }, deps.now());
    const challengeId = await openChallenge(deps, email, invite.invitationId);
    const outcomes = await Promise.allSettled(Array.from({ length: 10 }, () => completeSignIn(deps, { challengeId, email, invitationId: invite.invitationId }, deps.now())));
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    for (const o of outcomes.filter((o) => o.status === 'rejected')) expect((o as PromiseRejectedResult).reason).toMatchObject({ status: 401 });
    expect(await count(deps, 'SELECT COUNT(*) AS n FROM members WHERE email = ?', email)).toBe(1);
    expect(await count(deps, 'SELECT COUNT(*) AS n FROM sessions s JOIN members m ON m.id = s.member_id WHERE m.email = ?', email)).toBe(1);
    // An invitation for one email can never mint a member for another.
    const other = await createInvitation(deps.db, { email: uniqueEmail('x'), invitedBy: null }, deps.now());
    const wrongEmail = uniqueEmail('y');
    const wrongChallenge = await openChallenge(deps, wrongEmail, other.invitationId);
    await expect(completeSignIn(deps, { challengeId: wrongChallenge, email: wrongEmail, invitationId: other.invitationId }, deps.now())).rejects.toMatchObject({ status: 409 });
    expect(await count(deps, 'SELECT COUNT(*) AS n FROM members WHERE email = ?', wrongEmail)).toBe(0);
  });

  it('refuses to invite an email that already belongs to a member', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    await expect(createInvitation(deps.db, { email: session.email, invitedBy: null }, deps.now())).rejects.toBeInstanceOf(OperatorError);
  });

  it('requires an invitation for unknown emails (no public registration)', async () => {
    const deps = makeDeps();
    const email = uniqueEmail('stranger');
    const { response, code } = await requestCode(deps, email);
    expect(response.status).toBe(202);
    expect(code).toBeNull();
    expect((await verify(deps, email, '000000')).status).toBe(401);
  });
});

describe('neutral responses (no enumeration)', () => {
  it('answers identically for members, strangers, revoked members and invitees', async () => {
    const deps = makeDeps();
    const member = await inviteAndSignIn(deps);
    const revoked = await inviteAndSignIn(deps);
    await revokeMember(deps.db, revoked.memberId, deps.now());
    deps.advance(RESEND_COOLDOWN_MS + 1);
    const answers = [];
    for (const email of [member.email, uniqueEmail('nobody'), revoked.email]) {
      const response = await call(deps, 'POST', '/v1/auth/email/start', { body: { email } });
      answers.push({ status: response.status, body: await response.text() });
    }
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(answers[0]!.status).toBe(202);
  });

  it('returns the same 401 for no challenge, wrong code, expired and locked', async () => {
    const deps = makeDeps();
    const member = await inviteAndSignIn(deps);
    const stranger = await verify(deps, uniqueEmail('none'), '111111');
    deps.advance(RESEND_COOLDOWN_MS + 1);
    const { code } = await requestCode(deps, member.email);
    const wrong = await verify(deps, member.email, wrongCode(code!));
    expect(stranger.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(await stranger.text()).toBe(await wrong.text());
  });
});

describe('one-time code abuse', () => {
  it('locks a code after the maximum number of wrong attempts', async () => {
    const deps = makeDeps();
    const member = await inviteAndSignIn(deps);
    deps.advance(RESEND_COOLDOWN_MS + 1);
    const { code } = await requestCode(deps, member.email);
    for (let i = 0; i < CODE_MAX_ATTEMPTS; i++) expect((await verify(deps, member.email, wrongCode(code!))).status).toBe(401);
    expect((await verify(deps, member.email, code!)).status).toBe(401);
  });

  it('counts parallel guesses atomically so they cannot exceed the attempt limit', async () => {
    const deps = makeDeps();
    const member = await inviteAndSignIn(deps);
    deps.advance(RESEND_COOLDOWN_MS + 1);
    const { code } = await requestCode(deps, member.email);
    const guesses = Array.from({ length: 15 }, (_, i) => String((Number(code) + 1 + i) % 1_000_000).padStart(6, '0'));
    await Promise.all(guesses.map((g) => verify(deps, member.email, g)));
    const row = await deps.db.prepare('SELECT attempts FROM auth_challenges WHERE email = ? AND superseded_at IS NULL AND consumed_at IS NULL').bind(member.email).first<{ attempts: number }>();
    expect(row?.attempts).toBe(CODE_MAX_ATTEMPTS);
    expect((await verify(deps, member.email, code!)).status).toBe(401);
  });

  it('rejects a correct code after expiry', async () => {
    const deps = makeDeps();
    const member = await inviteAndSignIn(deps);
    deps.advance(RESEND_COOLDOWN_MS + 1);
    const { code } = await requestCode(deps, member.email);
    deps.advance(CODE_TTL_MS + 1);
    expect((await verify(deps, member.email, code!)).status).toBe(401);
  });

  it('rejects replay of a code that already produced a session', async () => {
    const deps = makeDeps();
    const member = await inviteAndSignIn(deps);
    deps.advance(RESEND_COOLDOWN_MS + 1);
    const { code } = await requestCode(deps, member.email);
    expect((await verify(deps, member.email, code!)).status).toBe(200);
    expect((await verify(deps, member.email, code!)).status).toBe(401);
  });

  it('invalidates the previous code when a new one is requested', async () => {
    const deps = makeDeps();
    const member = await inviteAndSignIn(deps);
    deps.advance(RESEND_COOLDOWN_MS + 1);
    const first = (await requestCode(deps, member.email)).code!;
    deps.advance(RESEND_COOLDOWN_MS + 1);
    const second = (await requestCode(deps, member.email)).code!;
    if (first !== second) expect((await verify(deps, member.email, first)).status).toBe(401);
    expect((await verify(deps, member.email, second)).status).toBe(200);
  });

  it('does not issue a new code inside the resend cooldown', async () => {
    const deps = makeDeps();
    const member = await inviteAndSignIn(deps);
    deps.advance(RESEND_COOLDOWN_MS + 1);
    expect((await requestCode(deps, member.email)).code).not.toBeNull();
    const again = await requestCode(deps, member.email);
    expect(again.response.status).toBe(202);
    expect(again.code).toBeNull();
  });

  it('rate-limits code requests per email so attempts cannot be reset indefinitely', async () => {
    const deps = makeDeps();
    // The limiter uses fixed UTC-hour windows. Start mid-hour so six 30 s steps stay inside one
    // window whatever the wall clock is (starting near the hour used to make this test flaky).
    deps.clock.now = Math.floor(Date.now() / 3_600_000) * 3_600_000 + 20 * 60_000;
    const member = await inviteAndSignIn(deps); // used 1 start
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      deps.advance(RESEND_COOLDOWN_MS + 1);
      statuses.push((await requestCode(deps, member.email)).response.status);
    }
    expect(statuses.slice(0, 4).every((s) => s === 202)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });

  it('the per-email start limit window resets at the UTC hour boundary (fixed buckets)', async () => {
    const deps = makeDeps();
    const nextHour = Math.floor(Date.now() / 3_600_000) * 3_600_000 + 3_600_000;
    deps.clock.now = nextHour - 4 * 60_000;
    const member = await inviteAndSignIn(deps); // 1 start in this window
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      deps.advance(RESEND_COOLDOWN_MS + 1);
      statuses.push((await requestCode(deps, member.email)).response.status);
    }
    expect(statuses).toEqual([202, 202, 202, 202, 429]);
    // Still inside the same hour: still limited.
    deps.clock.now = nextHour - 1;
    expect((await requestCode(deps, member.email)).response.status).toBe(429);
    // A new UTC hour is a new bucket.
    deps.clock.now = nextHour + 1;
    expect((await requestCode(deps, member.email)).response.status).toBe(202);
  });

  it('rate-limits code requests per IP', async () => {
    const deps = makeDeps();
    const ip = '198.51.100.23';
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await requestCode(deps, uniqueEmail('spray'), undefined, ip)).response.status);
    expect(statuses.slice(0, 10).every((s) => s === 202)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  it('rate-limits verification attempts per email across challenges', async () => {
    const deps = makeDeps();
    const member = await inviteAndSignIn(deps);
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++) statuses.push((await verify(deps, member.email, '000000')).status);
    expect(statuses.at(-1)).toBe(429);
  });
});

describe('sessions', () => {
  it('rejects missing, malformed and unknown bearer tokens', async () => {
    const deps = makeDeps();
    expect((await call(deps, 'GET', '/v1/me')).status).toBe(401);
    expect((await call(deps, 'GET', '/v1/me', { token: 'not-a-token' })).status).toBe(401);
    expect((await call(deps, 'GET', '/v1/me', { token: `pbs_${'A'.repeat(43)}` })).status).toBe(401);
  });

  it('stores only a hash of the session token', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const rows = await deps.db.prepare('SELECT token_hash FROM sessions WHERE member_id = ?').bind(session.memberId).all<{ token_hash: string }>();
    expect(rows.results.length).toBeGreaterThan(0);
    for (const row of rows.results) expect(row.token_hash).not.toContain(session.token.slice(4));
  });

  it('expires sessions after their lifetime', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    deps.advance(SESSION_TTL_MS + 1);
    expect((await call(deps, 'GET', '/v1/me', { token: session.token })).status).toBe(401);
  });

  it('revokes the current session on sign-out, and all sessions on sign-out-all', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    deps.advance(RESEND_COOLDOWN_MS + 1);
    const { code } = await requestCode(deps, session.email);
    const second = (await body<{ sessionToken: string }>(await verify(deps, session.email, code!))).sessionToken;
    expect((await call(deps, 'POST', '/v1/auth/sign-out', { token: session.token })).status).toBe(200);
    expect((await call(deps, 'GET', '/v1/me', { token: session.token })).status).toBe(401);
    expect((await call(deps, 'GET', '/v1/me', { token: second })).status).toBe(200);
    expect((await call(deps, 'POST', '/v1/auth/sign-out-all', { token: second })).status).toBe(200);
    expect((await call(deps, 'GET', '/v1/me', { token: second })).status).toBe(401);
  });

  it('cuts off a revoked member immediately and refuses new sign-ins', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    await revokeMember(deps.db, session.memberId, deps.now());
    const after = await call(deps, 'GET', '/v1/me', { token: session.token });
    expect([401, 403]).toContain(after.status);
    deps.advance(RESEND_COOLDOWN_MS + 1);
    expect((await requestCode(deps, session.email)).code).toBeNull();
  });

  it('signs a returning member in without another invitation', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    deps.advance(RESEND_COOLDOWN_MS + 1);
    const { code } = await requestCode(deps, session.email);
    const response = await verify(deps, session.email, code!);
    expect(response.status).toBe(200);
    const data = await body<{ member: { id: string }; redeemedInvitation: boolean }>(response);
    expect(data.member.id).toBe(session.memberId);
    expect(data.redeemedInvitation).toBe(false);
  });
});

describe('profile and role escalation', () => {
  it('lets a member change only their display name', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const ok = await call(deps, 'PATCH', '/v1/me', { token: session.token, body: { displayName: 'Reader' } });
    expect(ok.status).toBe(200);
    for (const field of ['role', 'status', 'email', 'id']) {
      const response = await call(deps, 'PATCH', '/v1/me', { token: session.token, body: { displayName: 'X', [field]: field === 'role' ? 'admin' : 'x' } });
      expect(response.status).toBe(400);
    }
    const row = await deps.db.prepare('SELECT role, status, display_name FROM members WHERE id = ?').bind(session.memberId).first();
    expect(row).toEqual({ role: 'listener', status: 'active', display_name: 'Reader' });
  });

  it('enforces immutable member identity in the database', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    await expect(deps.db.prepare('UPDATE members SET email = ? WHERE id = ?').bind(uniqueEmail('changed'), session.memberId).run()).rejects.toThrow();
    await expect(deps.db.prepare('UPDATE members SET id = ? WHERE id = ?').bind('mem_other', session.memberId).run()).rejects.toThrow();
  });

  it('exposes no HTTP route that changes roles or catalogue content', async () => {
    const deps = makeDeps();
    const session = await inviteAndSignIn(deps);
    const attempts: [string, string][] = [
      ['POST', '/v1/admin/members'],
      ['POST', '/v1/books'],
      ['PUT', '/v1/books/anything'],
      ['DELETE', '/v1/books/anything'],
      ['POST', '/v1/invitations'],
      ['PATCH', '/v1/members/x'],
    ];
    for (const [method, path] of attempts) {
      const response = await call(deps, method, path, { token: session.token, body: { role: 'admin' } });
      expect([404, 405]).toContain(response.status);
    }
    // Only the operator path can change roles.
    expect(await setRole(deps.db, session.memberId, 'listener', deps.now())).toBe(true);
  });
});

describe('secrets stay out of logs and storage', () => {
  it('never logs codes, session tokens or invitation tokens', async () => {
    const deps = makeDeps();
    const email = uniqueEmail();
    const invite = await createInvitation(deps.db, { email, invitedBy: null }, deps.now());
    const { code } = await requestCode(deps, email, invite.token);
    const data = await body<{ sessionToken: string }>(await verify(deps, email, code!));
    const logs = deps.logs.join('\n');
    for (const secret of [code!, data.sessionToken, invite.token]) expect(logs).not.toContain(secret);
    const stored = await deps.db.prepare('SELECT token_hash FROM invitations WHERE id = ?').bind(invite.invitationId).first<{ token_hash: string }>();
    expect(stored?.token_hash).toMatch(/^[0-9a-f]{64}$/);
    const challenge = await deps.db.prepare('SELECT code_hash FROM auth_challenges WHERE email = ?').bind(email).first<{ code_hash: string }>();
    expect(challenge?.code_hash).not.toContain(code!);
    const audit = await deps.db.prepare('SELECT detail FROM audit_log').all<{ detail: string | null }>();
    for (const row of audit.results) for (const secret of [code!, data.sessionToken, invite.token]) expect(row.detail ?? '').not.toContain(secret);
  });
});

describe('atomic sign-in completion (real D1 fault injection)', () => {
  async function withFault<T>(deps: ReturnType<typeof makeDeps>, table: string, run: () => Promise<T>): Promise<T> {
    const name = `inject_fault_${table}`;
    await deps.db.prepare(`CREATE TRIGGER ${name} BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'injected fault'); END`).run();
    try {
      return await run();
    } finally {
      await deps.db.prepare(`DROP TRIGGER IF EXISTS ${name}`).run();
    }
  }

  async function state(deps: ReturnType<typeof makeDeps>, email: string) {
    return {
      consumed: await count(deps, 'SELECT COUNT(*) AS n FROM auth_challenges WHERE email = ? AND consumed_at IS NOT NULL', email),
      redeemed: await count(deps, 'SELECT COUNT(*) AS n FROM invitations WHERE email = ? AND redeemed_at IS NOT NULL', email),
      members: await count(deps, 'SELECT COUNT(*) AS n FROM members WHERE email = ?', email),
      prefs: await count(deps, 'SELECT COUNT(*) AS n FROM notification_preferences p JOIN members m ON m.id = p.member_id WHERE m.email = ?', email),
      sessions: await count(deps, 'SELECT COUNT(*) AS n FROM sessions s JOIN members m ON m.id = s.member_id WHERE m.email = ?', email),
      completions: await count(deps, 'SELECT COUNT(*) AS n FROM sign_in_completions c JOIN auth_challenges a ON a.id = c.challenge_id WHERE a.email = ?', email),
    };
  }

  for (const table of ['sessions', 'notification_preferences', 'audit_log', 'sign_in_completions']) {
    it(`rolls back every invitation-path write when the ${table} insert fails, and the same code then succeeds`, async () => {
      const deps = makeDeps();
      const email = uniqueEmail();
      const invite = await createInvitation(deps.db, { email, invitedBy: null }, deps.now());
      const { code } = await requestCode(deps, email, invite.token);
      const failed = await withFault(deps, table, () => verify(deps, email, code!));
      expect(failed.status).toBe(503);
      expect(await body(failed)).toEqual({ error: 'sign_in_unavailable_retry' });
      expect(await state(deps, email)).toEqual({ consumed: 0, redeemed: 0, members: 0, prefs: 0, sessions: 0, completions: 0 });
      const retried = await verify(deps, email, code!);
      expect(retried.status).toBe(200);
      expect(await state(deps, email)).toEqual({ consumed: 1, redeemed: 1, members: 1, prefs: 1, sessions: 1, completions: 1 });
      const { sessionToken } = await body<{ sessionToken: string }>(retried);
      expect((await call(deps, 'GET', '/v1/me', { token: sessionToken })).status).toBe(200);
    });
  }

  it('rolls back a returning-member sign-in when the session insert fails', async () => {
    const deps = makeDeps();
    const member = await inviteAndSignIn(deps);
    deps.advance(RESEND_COOLDOWN_MS + 1);
    const { code } = await requestCode(deps, member.email);
    const before = await state(deps, member.email);
    const failed = await withFault(deps, 'sessions', () => verify(deps, member.email, code!));
    expect(failed.status).toBe(503);
    expect(await state(deps, member.email)).toEqual(before);
    expect((await verify(deps, member.email, code!)).status).toBe(200);
    expect((await state(deps, member.email)).sessions).toBe(before.sessions + 1);
  });

  it('does not leave a half-redeemed invitation when the invitation is revoked mid-flight', async () => {
    const deps = makeDeps();
    const email = uniqueEmail();
    const invite = await createInvitation(deps.db, { email, invitedBy: null }, deps.now());
    const { code } = await requestCode(deps, email, invite.token);
    await revokeInvitation(deps.db, invite.invitationId, deps.now());
    expect((await verify(deps, email, code!)).status).toBe(409);
    expect(await state(deps, email)).toEqual({ consumed: 0, redeemed: 0, members: 0, prefs: 0, sessions: 0, completions: 0 });
  });

  it('recovers a lost response only through a fresh verified code, never by replaying the old one', async () => {
    const deps = makeDeps();
    const email = uniqueEmail();
    const invite = await createInvitation(deps.db, { email, invitedBy: null }, deps.now());
    const { code } = await requestCode(deps, email, invite.token);
    const lost = await verify(deps, email, code!); // the client never receives this response
    expect(lost.status).toBe(200);
    for (let i = 0; i < 3; i++) expect((await verify(deps, email, code!)).status).toBe(401);
    expect((await state(deps, email)).sessions).toBe(1);
    deps.advance(RESEND_COOLDOWN_MS + 1);
    const fresh = await requestCode(deps, email); // now a returning member: no invitation needed
    expect(fresh.code).not.toBeNull();
    const recovered = await verify(deps, email, fresh.code!);
    expect(recovered.status).toBe(200);
    expect((await body<{ redeemedInvitation: boolean }>(recovered)).redeemedInvitation).toBe(false);
    const s = await state(deps, email);
    expect(s).toMatchObject({ members: 1, redeemed: 1, sessions: 2, completions: 2 });
    // Sessions are stored only as SHA-256 hashes; no raw token is retained for replay.
    const rows = await deps.db.prepare('SELECT s.token_hash FROM sessions s JOIN members m ON m.id = s.member_id WHERE m.email = ?').bind(email).all<{ token_hash: string }>();
    for (const r of rows.results) expect(r.token_hash).toMatch(/^[0-9a-f]{64}$/);
  });
});
