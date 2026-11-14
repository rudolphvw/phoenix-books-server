import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createInvitation, setRole } from '../src/admin/operator.ts';
import { CODE_MAX_ATTEMPTS, CODE_TTL_MS } from '../src/auth/signin.ts';
import { loadConfig, type Env } from '../src/config.ts';
import { body, makeDeps, requestCode, uniqueEmail, verify } from './helpers.ts';

const CODE = '480317';

function reviewDeps(email: string, code = CODE) {
  return makeDeps({ REVIEW_SIGNIN_EMAIL: email, REVIEW_SIGNIN_CODE: code });
}

function problems(overrides: Partial<Env>): string[] {
  const loaded = loadConfig({ ...(env as unknown as Env), ...overrides });
  return loaded.ok ? [] : loaded.problems;
}

describe('app-review sign-in configuration', () => {
  it('is off by default', () => {
    expect(makeDeps().config.reviewSignIn).toBeNull();
  });

  it('accepts one lower-case address and six non-trivial digits', () => {
    const email = uniqueEmail('review');
    expect(reviewDeps(email).config.reviewSignIn).toEqual({ email, code: CODE });
  });

  it('refuses half a configuration, bad addresses and guessable codes', () => {
    expect(problems({ REVIEW_SIGNIN_EMAIL: 'review@example.test' })).toContain('REVIEW_SIGNIN_CODE must be exactly six digits when REVIEW_SIGNIN_EMAIL is set');
    expect(problems({ REVIEW_SIGNIN_CODE: CODE })).toContain('REVIEW_SIGNIN_EMAIL must be one lower-case email address when REVIEW_SIGNIN_CODE is set');
    expect(problems({ REVIEW_SIGNIN_EMAIL: 'Review@Example.test', REVIEW_SIGNIN_CODE: CODE })).toHaveLength(1);
    for (const code of ['12345', '1234567', '48031a', ' 480317']) {
      expect(problems({ REVIEW_SIGNIN_EMAIL: 'review@example.test', REVIEW_SIGNIN_CODE: code })).toContain('REVIEW_SIGNIN_CODE must be exactly six digits when REVIEW_SIGNIN_EMAIL is set');
    }
    for (const code of ['000000', '111111', '121212', '123456', '654321', '135791', '890123']) {
      expect(problems({ REVIEW_SIGNIN_EMAIL: 'review@example.test', REVIEW_SIGNIN_CODE: code })).toContain('REVIEW_SIGNIN_CODE is too easy to guess; use six random digits');
    }
  });
});

describe('app-review sign-in', () => {
  it('redeems its invitation with the fixed code, then signs in again without email', async () => {
    const email = uniqueEmail('review');
    const deps = reviewDeps(email);
    const invite = await createInvitation(deps.db, { email, invitedBy: null }, deps.now());

    const first = await requestCode(deps, email, invite.token);
    expect(first.response.status).toBe(202);
    expect(first.code).toBeNull(); // nothing emailed
    const redeemed = await verify(deps, email, CODE);
    expect(redeemed.status).toBe(200);
    expect((await body<{ member: { role: string }; redeemedInvitation: boolean }>(redeemed))).toMatchObject({ member: { role: 'listener' }, redeemedInvitation: true });

    deps.advance(CODE_TTL_MS);
    const again = await requestCode(deps, email);
    expect(again.code).toBeNull();
    expect((await verify(deps, email, CODE)).status).toBe(200);
    expect(deps.sent).toHaveLength(0);
    expect(deps.logs.some((line) => line.includes('review_signin_challenge'))).toBe(true);
  });

  it('answers a start request exactly as for anyone else', async () => {
    const email = uniqueEmail('review');
    const deps = reviewDeps(email);
    await createInvitation(deps.db, { email, invitedBy: null }, deps.now());
    const start = await requestCode(deps, email); // no invitation token: not eligible yet
    expect(start.response.status).toBe(202);
    expect(await body(start.response)).toEqual({ status: 'code_sent_if_eligible', expiresInSec: CODE_TTL_MS / 1000 });
    // Not eligible, so no challenge exists and the fixed code does not work.
    expect((await verify(deps, email, CODE)).status).toBe(401);
  });

  it('does nothing for an address with no membership or invitation', async () => {
    const email = uniqueEmail('review');
    const deps = reviewDeps(email);
    await requestCode(deps, email);
    expect((await verify(deps, email, CODE)).status).toBe(401);
  });

  it('keeps the normal attempt limit, expiry and other addresses unchanged', async () => {
    const email = uniqueEmail('review');
    const deps = reviewDeps(email);
    const invite = await createInvitation(deps.db, { email, invitedBy: null }, deps.now());
    await requestCode(deps, email, invite.token);
    for (let i = 0; i < CODE_MAX_ATTEMPTS; i++) expect((await verify(deps, email, '000001')).status).toBe(401);
    expect((await verify(deps, email, CODE)).status).toBe(401); // locked

    const other = uniqueEmail('listener');
    const otherInvite = await createInvitation(deps.db, { email: other, invitedBy: null }, deps.now());
    const sent = await requestCode(deps, other, otherInvite.token);
    expect(sent.code).toMatch(/^\d{6}$/);
    if (sent.code !== CODE) expect((await verify(deps, other, CODE)).status).toBe(401);
  });

  it('rejects the fixed code once its challenge has expired', async () => {
    const email = uniqueEmail('review');
    const deps = reviewDeps(email);
    const invite = await createInvitation(deps.db, { email, invitedBy: null }, deps.now());
    await requestCode(deps, email, invite.token);
    deps.advance(CODE_TTL_MS + 1);
    expect((await verify(deps, email, CODE)).status).toBe(401);
  });

  it('refuses a fixed-code challenge if the account became an admin after the code was requested', async () => {
    const email = uniqueEmail('review');
    const deps = reviewDeps(email);
    const invite = await createInvitation(deps.db, { email, invitedBy: null }, deps.now());
    await requestCode(deps, email, invite.token);
    const signedIn = await body<{ member: { id: string } }>(await verify(deps, email, CODE));

    deps.advance(CODE_TTL_MS);
    await requestCode(deps, email); // fixed-code challenge issued while still a listener
    await setRole(deps.db, signedIn.member.id, 'admin', deps.now());
    expect((await verify(deps, email, CODE)).status).toBe(401);
    const sessions = await deps.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE member_id = ?').bind(signedIn.member.id).first<{ n: number }>();
    expect(sessions?.n).toBe(1); // only the session from when it was a listener
  });

  it('never applies to an admin, even if the admin address is configured', async () => {
    const email = uniqueEmail('review');
    const deps = reviewDeps(email);
    const invite = await createInvitation(deps.db, { email, invitedBy: null }, deps.now());
    await requestCode(deps, email, invite.token);
    const signedIn = await body<{ member: { id: string } }>(await verify(deps, email, CODE));
    await setRole(deps.db, signedIn.member.id, 'admin', deps.now());

    deps.advance(CODE_TTL_MS);
    const start = await requestCode(deps, email);
    expect(start.code).toMatch(/^\d{6}$/); // an ordinary emailed code
    if (start.code !== CODE) expect((await verify(deps, email, CODE)).status).toBe(401);
    expect((await verify(deps, email, start.code!)).status).toBe(200);
  });
});
