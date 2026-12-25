// Pass 9 — self-serve account actions.
//
//   Password reset (code delivered through the shared bot):
//   PR1  request creates one hashed code row, uniform answer
//   PR2  unknown user ID → same answer, no row (no account oracle)
//   PR3  unbound account → same answer, no row
//   PR4  request rate limit (5 / 10 min per IP)
//   PR5  wrong code → attempts+1, one generic error
//   PR6  five wrong codes kill the row (then the right code is dead too)
//   PR7  valid code → password changed, owner session cookie issued, row gone
//   PR8  validation (code shape, short password) + expired code refused
//
//   Change password (owner session):
//   CP1  current password required; old password stops working, new works
//   CP2  member session gets 403
//
//   Premium redeem (operator-minted code, owner-only):
//   PC1  unknown / already-used / revoked code → the same 404
//   PC2  valid code → plan premium, code consumed, recorded to the account
//   PC3  already-premium business → 400 (code untouched)

import { env, exports } from 'cloudflare:workers';
import { describe, it, expect, beforeEach } from 'vitest';
import { createPasswordReset } from '../src/handlers/accountsApi';
import { PREMIUM_CODE_RE } from '../src/lib/types';

const SELF = (exports as unknown as { default: { fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response> } }).default;
const SECRET = 'test-shared-secret';
const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const TINY_LOGO = `data:image/png;base64,${TINY_PNG}`;

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM password_resets`),
    env.DB.prepare(`DELETE FROM premium_codes`),
    env.DB.prepare(`DELETE FROM accounts`),
    env.DB.prepare(`DELETE FROM sites`),
    env.DB.prepare(`DELETE FROM site_configs`),
    env.DB.prepare(`DELETE FROM admin_users`),
    env.DB.prepare(`DELETE FROM team_members`),
    env.DB.prepare(`DELETE FROM team_invites`),
    env.DB.prepare(`DELETE FROM chat_messages`),
    env.DB.prepare(`DELETE FROM sessions`),
    env.DB.prepare(`DELETE FROM visitors`),
    env.DB.prepare(`DELETE FROM pending_notifications`),
    env.DB.prepare(`DELETE FROM owner_quotas`),
  ]);
});

async function registerAccount(opts: { ip: string; password: string; name?: string }): Promise<{
  user_id: string; site_id: string;
}> {
  const res = await SELF.fetch('https://example.com/api/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': opts.ip },
    body: JSON.stringify({
      business_name: opts.name ?? 'Reset Biz',
      logo: TINY_LOGO,
      email: null,
      phone: null,
      password: opts.password,
    }),
  });
  expect(res.status).toBe(200);
  const b = (await res.json()) as { ok: boolean; user_id: string; site_id: string };
  expect(b.ok).toBe(true);
  return { user_id: b.user_id, site_id: b.site_id };
}

/** Bind the account to a Telegram chat through the shared bot (the only way). */
async function bindAccount(userId: string, chatId: number): Promise<void> {
  const res = await SELF.fetch('https://example.com/api/telegram-shared-webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET },
    body: JSON.stringify({
      update_id: 900000 + chatId,
      message: {
        message_id: 1000 + chatId,
        from: { id: chatId, username: 'owner' },
        chat: { id: chatId, type: 'private' },
        date: Math.floor(Date.now() / 1000),
        text: userId,
      },
    }),
  });
  expect(res.status).toBe(200);
}

async function loginCookie(userId: string, password: string, ip: string): Promise<string> {
  const res = await SELF.fetch('https://example.com/api/mini/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
    body: JSON.stringify({ user_id: userId, password }),
  });
  expect(res.status).toBe(200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

async function resetRequest(ip: string, userId: string): Promise<{ status: number; body: any }> {
  const r = await SELF.fetch('https://example.com/api/password/reset/request', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
    body: JSON.stringify({ user_id: userId }),
  });
  return { status: r.status, body: await r.json() };
}

async function resetConfirm(ip: string, userId: string, code: string, password: string): Promise<{ status: number; body: any; cookie: string }> {
  const r = await SELF.fetch('https://example.com/api/password/reset/confirm', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
    body: JSON.stringify({ user_id: userId, code, password }),
  });
  return { status: r.status, body: await r.json(), cookie: (r.headers.get('set-cookie') ?? '').split(';')[0]! };
}

describe('Pass 9 — self-serve password reset', () => {
  it('PR1: request creates one hashed code row and answers uniformly', async () => {
    const reg = await registerAccount({ ip: '203.0.113.40', password: 'original-pass-1' });
    await bindAccount(reg.user_id, 7101);

    const r = await resetRequest('198.51.100.40', reg.user_id);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, sent: true }); // nothing about the account

    const row = await env.DB.prepare(`SELECT * FROM password_resets WHERE user_id = ?`).bind(reg.user_id).first<any>();
    expect(row).toBeTruthy();
    expect(row.code_hash).toMatch(/^[0-9a-f]{64}$/); // HMAC, never plaintext
    expect(row.attempts).toBe(0);
    expect(Date.parse(row.expires_at) - Date.parse(row.created_at)).toBe(15 * 60_000);
  });

  it('PR2: an unknown user ID gets the same answer and no row (no oracle)', async () => {
    const r = await resetRequest('198.51.100.41', 'sb-zzzzzzzzz');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, sent: true });
    const rows = await env.DB.prepare(`SELECT COUNT(*) AS c FROM password_resets`).first<{ c: number }>();
    expect(rows?.c).toBe(0);
  });

  it('PR3: an unbound account gets the same answer and no row', async () => {
    const reg = await registerAccount({ ip: '203.0.113.41', password: 'original-pass-1' });
    const r = await resetRequest('198.51.100.42', reg.user_id);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, sent: true });
    const row = await env.DB.prepare(`SELECT 1 AS x FROM password_resets WHERE user_id = ?`).bind(reg.user_id).first();
    expect(row).toBeNull(); // no Telegram chat to deliver to — nothing stored
  });

  it('PR4: reset requests are limited to 5 per 10 minutes per IP', async () => {
    const reg = await registerAccount({ ip: '203.0.113.42', password: 'original-pass-1' });
    await bindAccount(reg.user_id, 7102);
    for (let i = 0; i < 5; i++) expect((await resetRequest('198.51.100.43', reg.user_id)).status).toBe(200);
    const sixth = await resetRequest('198.51.100.43', reg.user_id);
    expect(sixth.status).toBe(429);
    expect(sixth.body.error.code).toBe('rate_limited');
  });

  it('PR5: a wrong code increments attempts and answers generically', async () => {
    const reg = await registerAccount({ ip: '203.0.113.43', password: 'original-pass-1' });
    await bindAccount(reg.user_id, 7103);
    await resetRequest('198.51.100.44', reg.user_id);

    const r = await resetConfirm('198.51.100.45', reg.user_id, '000000', 'brand-new-pass');
    expect(r.status).toBe(400);
    expect(r.body.error.message).toBe('code expired or invalid — request a new one');
    const row = await env.DB.prepare(`SELECT attempts FROM password_resets WHERE user_id = ?`).bind(reg.user_id).first<any>();
    expect(row.attempts).toBe(1);
  });

  it('PR6: five wrong codes delete the row, so the real code dies with it', async () => {
    const reg = await registerAccount({ ip: '203.0.113.44', password: 'original-pass-1' });
    await bindAccount(reg.user_id, 7104);
    const { code } = await createPasswordReset(env, reg.user_id);

    for (let i = 0; i < 5; i++) {
      const r = await resetConfirm(`198.51.100.5${i}`, reg.user_id, '999999', 'brand-new-pass');
      expect(r.status).toBe(400);
    }
    const gone = await env.DB.prepare(`SELECT 1 AS x FROM password_resets WHERE user_id = ?`).bind(reg.user_id).first();
    expect(gone).toBeNull();

    // The genuine code is no longer accepted: the row it belonged to is gone.
    const after = await resetConfirm('198.51.100.60', reg.user_id, code, 'brand-new-pass');
    expect(after.status).toBe(400);
  });

  it('PR7: a valid code changes the password, signs the owner in, and clears the row', async () => {
    const reg = await registerAccount({ ip: '203.0.113.45', password: 'original-pass-1' });
    await bindAccount(reg.user_id, 7105);
    const { code } = await createPasswordReset(env, reg.user_id);

    const r = await resetConfirm('198.51.100.61', reg.user_id, code, 'brand-new-pass');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, role: 'owner', site_id: reg.site_id, business_name: 'Reset Biz' });
    expect(r.cookie).toContain('standby_admin='); // signed straight in
    expect(r.cookie).not.toContain('m.'); // owner domain, not member

    // The cookie authorizes the owner API.
    const sites = await SELF.fetch('https://example.com/admin/api/sites', { headers: { cookie: r.cookie } });
    expect(sites.status).toBe(200);

    // Old password is dead, new one works.
    const oldTry = await SELF.fetch('https://example.com/api/mini/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.62' },
      body: JSON.stringify({ user_id: reg.user_id, password: 'original-pass-1' }),
    });
    expect(oldTry.status).toBe(401);
    await loginCookie(reg.user_id, 'brand-new-pass', '198.51.100.63');

    const row = await env.DB.prepare(`SELECT 1 AS x FROM password_resets WHERE user_id = ?`).bind(reg.user_id).first();
    expect(row).toBeNull(); // single use, cleaned up
  });

  it('PR8: validation and expiry refuse the reset without changing anything', async () => {
    const reg = await registerAccount({ ip: '203.0.113.46', password: 'original-pass-1' });
    await bindAccount(reg.user_id, 7106);
    const { code } = await createPasswordReset(env, reg.user_id);

    const badCode = await resetConfirm('198.51.100.70', reg.user_id, '12ab', 'brand-new-pass');
    expect(badCode.status).toBe(400);
    const shortPw = await resetConfirm('198.51.100.71', reg.user_id, code, 'short');
    expect(shortPw.status).toBe(400);

    // Expire the row behind the code's back.
    await env.DB.prepare(`UPDATE password_resets SET expires_at = ? WHERE user_id = ?`)
      .bind(new Date(Date.now() - 1000).toISOString(), reg.user_id)
      .run();
    const expired = await resetConfirm('198.51.100.72', reg.user_id, code, 'brand-new-pass');
    expect(expired.status).toBe(400);

    // The password was never touched.
    await loginCookie(reg.user_id, 'original-pass-1', '198.51.100.73');
  });
});

describe('Pass 9 — change password (owner session)', () => {
  it('CP1: current password is required; the old password stops working', async () => {
    const reg = await registerAccount({ ip: '203.0.113.50', password: 'original-pass-1' });
    await bindAccount(reg.user_id, 7201);
    const cookie = await loginCookie(reg.user_id, 'original-pass-1', '198.51.100.80');

    const wrong = await SELF.fetch('https://example.com/admin/api/password', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, 'cf-connecting-ip': '198.51.100.81' },
      body: JSON.stringify({ site_id: reg.site_id, current_password: 'nope-nope-nope', new_password: 'brand-new-pass' }),
    });
    expect(wrong.status).toBe(400);

    const ok = await SELF.fetch('https://example.com/admin/api/password', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, 'cf-connecting-ip': '198.51.100.82' },
      body: JSON.stringify({ site_id: reg.site_id, current_password: 'original-pass-1', new_password: 'brand-new-pass' }),
    });
    expect(ok.status).toBe(200);

    const oldTry = await SELF.fetch('https://example.com/api/mini/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.83' },
      body: JSON.stringify({ user_id: reg.user_id, password: 'original-pass-1' }),
    });
    expect(oldTry.status).toBe(401);
    await loginCookie(reg.user_id, 'brand-new-pass', '198.51.100.84');
  });

  it('CP2: a member session cannot change the password', async () => {
    const owner = await registerAccount({ ip: '203.0.113.51', password: 'owner-pass-123' });
    await bindAccount(owner.user_id, 7202);
    await env.DB.prepare(`UPDATE accounts SET plan = 'premium' WHERE user_id = ?`).bind(owner.user_id).run();
    const cookie = await loginCookie(owner.user_id, 'owner-pass-123', '198.51.100.85');

    // A premium member joins through an owner-issued invite.
    const inv = await SELF.fetch(`https://example.com/admin/api/team/invite?site_id=${owner.site_id}`, {
      method: 'POST', headers: { cookie, 'cf-connecting-ip': '198.51.100.86' },
    });
    const invBody = (await inv.json()) as { code: string };
    await SELF.fetch('https://example.com/api/telegram-shared-webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET },
      body: JSON.stringify({
        update_id: 910001,
        message: {
          message_id: 110001,
          from: { id: 7300, username: 'member' },
          chat: { id: 7300, type: 'private' },
          date: Math.floor(Date.now() / 1000),
          text: invBody.code,
        },
      }),
    });

    const memberCookie = await loginMember(7300, '198.51.100.88');
    const res = await SELF.fetch('https://example.com/admin/api/password', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: memberCookie, 'cf-connecting-ip': '198.51.100.87' },
      body: JSON.stringify({ site_id: owner.site_id, current_password: 'owner-pass-123', new_password: 'brand-new-pass' }),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('member_forbidden');
  });
});

/** Telegram's client-side initData computation, verbatim (Pass 6 tests). */
async function makeInitData(user: { id: number; username?: string; first_name?: string }): Promise<string> {
  const params: Record<string, string> = {
    auth_date: String(Math.floor(Date.now() / 1000)),
    query_id: `AAF${Math.random().toString(36).slice(2, 12)}`,
    user: JSON.stringify(user),
  };
  const enc = new TextEncoder();
  const secretKey = await crypto.subtle.importKey(
    'raw', enc.encode('WebAppData'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const secret = await crypto.subtle.sign('HMAC', secretKey, enc.encode('123456:TEST-AUTH-BOT-TOKEN'));
  const hmacKey = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const checkString = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('\n');
  const hash = Array.from(
    new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, enc.encode(checkString))),
    (x) => x.toString(16).padStart(2, '0'),
  ).join('');
  return new URLSearchParams({ ...params, hash }).toString();
}

/** A member signs in through Telegram initData (Pass 6). */
async function loginMember(tgUserId: number, ip: string): Promise<string> {
  const initData = await makeInitData({ id: tgUserId, username: `u${tgUserId}` });
  const res = await SELF.fetch('https://example.com/api/mini/initdata', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
    body: JSON.stringify({ init_data: initData }),
  });
  expect(res.status).toBe(200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

describe('Pass 9 — premium redeem', () => {
  async function mintCode(code: string, opts: { redeemed?: boolean; revoked?: boolean } = {}): Promise<void> {
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO premium_codes (code, note, created_at, redeemed_at, revoked_at)
       VALUES (?, 'test', ?, ?, ?)`,
    )
      .bind(code, now, opts.redeemed ? now : null, opts.revoked ? now : null)
      .run();
  }

  it('PC1: unknown, used and revoked codes give the same 404', async () => {
    const reg = await registerAccount({ ip: '203.0.113.60', password: 'owner-pass-123' });
    await bindAccount(reg.user_id, 7401);
    const cookie = await loginCookie(reg.user_id, 'owner-pass-123', '198.51.100.90');
    await mintCode('pm-aaaaaaaaa', { redeemed: true });
    await mintCode('pm-bbbbbbbbb', { revoked: true });

    for (const code of ['pm-ccccccccc', 'pm-aaaaaaaaa', 'pm-bbbbbbbbb']) {
      const res = await SELF.fetch('https://example.com/admin/api/redeem', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, 'cf-connecting-ip': '198.51.100.91' },
        body: JSON.stringify({ site_id: reg.site_id, code }),
      });
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: { message: string } };
      expect(body.error.message).toBe('invalid or already-used code');
    }
    const acct = await env.DB.prepare(`SELECT plan FROM accounts WHERE user_id = ?`).bind(reg.user_id).first<any>();
    expect(acct.plan).toBe('free');
  });

  it('PC2: a valid code upgrades the business and is consumed once', async () => {
    const reg = await registerAccount({ ip: '203.0.113.61', password: 'owner-pass-123' });
    await bindAccount(reg.user_id, 7402);
    const cookie = await loginCookie(reg.user_id, 'owner-pass-123', '198.51.100.92');
    expect(PREMIUM_CODE_RE.test('pm-k7m2xq9vz')).toBe(true);
    await mintCode('pm-k7m2xq9vz');

    const res = await SELF.fetch('https://example.com/admin/api/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, 'cf-connecting-ip': '198.51.100.93' },
      body: JSON.stringify({ site_id: reg.site_id, code: 'PM-K7M2XQ9VZ' }), // case-insensitive
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { plan: string }).plan).toBe('premium');

    const acct = await env.DB.prepare(`SELECT plan FROM accounts WHERE user_id = ?`).bind(reg.user_id).first<any>();
    expect(acct.plan).toBe('premium');
    const code = await env.DB.prepare(`SELECT redeemed_by, redeemed_at FROM premium_codes WHERE code = 'pm-k7m2xq9vz'`).first<any>();
    expect(code.redeemed_by).toBe(reg.user_id);
    expect(code.redeemed_at).toBeTruthy();

    // Redeeming again is refused — the business is already premium (the plan
    // check runs before the code lookup, so a consumed code cannot be re-used
    // and no code state leaks).
    const again = await SELF.fetch('https://example.com/admin/api/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, 'cf-connecting-ip': '198.51.100.94' },
      body: JSON.stringify({ site_id: reg.site_id, code: 'pm-k7m2xq9vz' }),
    });
    expect(again.status).toBe(400);
    expect(((await again.json()) as { error: { message: string } }).error.message).toBe('this business is already premium');
    expect((await env.DB.prepare(`SELECT plan FROM accounts WHERE user_id = ?`).bind(reg.user_id).first<any>()).plan).toBe('premium');
  });

  it('PC3: an already-premium business gets a plain 400 and the code stays unused', async () => {
    const reg = await registerAccount({ ip: '203.0.113.62', password: 'owner-pass-123' });
    await bindAccount(reg.user_id, 7403);
    await env.DB.prepare(`UPDATE accounts SET plan = 'premium' WHERE user_id = ?`).bind(reg.user_id).run();
    const cookie = await loginCookie(reg.user_id, 'owner-pass-123', '198.51.100.95');
    await mintCode('pm-unusedcode');

    const res = await SELF.fetch('https://example.com/admin/api/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, 'cf-connecting-ip': '198.51.100.96' },
      body: JSON.stringify({ site_id: reg.site_id, code: 'pm-unusedcode' }),
    });
    expect(res.status).toBe(400);
    const code = await env.DB.prepare(`SELECT redeemed_at FROM premium_codes WHERE code = 'pm-unusedcode'`).first<any>();
    expect(code.redeemed_at).toBeNull(); // untouched
  });
});
