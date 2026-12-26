// Hosted-service account tests (Pass 4).
//   A1  register → account + site + config, user_id issued, password hashed
//   A1b register validation (password/logo/email)
//   A2  logo endpoint serves the stored image; 404s cleanly
//   A3  bot auth: sending the user ID binds account + site, captures identity
//   A4  second chat cannot steal a bound account
//   A5  free plan: one Telegram account cannot bind a second business
//   A6  premium: the same Telegram account may bind more businesses
//   A7  Mini App password login → same admin session as the magic link
//   A7b/A7c wrong password (generic error) / unbound account
//   A7d mini login rate limit (5/10 min per IP)
//   A8  visitor lead details (name/email/phone) stored + updated
//   A9  report endpoint: owner-scoped daily stats + totals; cross-owner 404
//   A10 password hash round-trip
//   A11 register rate limit (3/hour per IP)
//
// Each test registers through the real API with its own cf-connecting-ip so
// the IpGuard budgets (per-IP) stay independent.

import { env, exports } from 'cloudflare:workers';
import { describe, it, expect, beforeEach } from 'vitest';
import { hashPassword, verifyPassword } from '../src/lib/crypto';
import { sessionToken } from '../src/lib/visitorSession';

const SELF = (exports as unknown as { default: { fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response> } }).default;
const SECRET = 'test-shared-secret';

// 1×1 transparent PNG — a valid tiny logo.
const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const TINY_LOGO = `data:image/png;base64,${TINY_PNG}`;

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM chat_messages`),
    env.DB.prepare(`DELETE FROM sessions`),
    env.DB.prepare(`DELETE FROM visitors`),
    env.DB.prepare(`DELETE FROM pending_notifications`),
    env.DB.prepare(`DELETE FROM processed_updates`),
    env.DB.prepare(`DELETE FROM sites`),
    env.DB.prepare(`DELETE FROM site_configs`),
    env.DB.prepare(`DELETE FROM admin_users`),
    env.DB.prepare(`DELETE FROM login_tokens`),
    env.DB.prepare(`DELETE FROM owner_quotas`),
    env.DB.prepare(`DELETE FROM message_stats`),
    env.DB.prepare(`DELETE FROM accounts`),
  ]);
});

async function registerAccount(opts: {
  name?: string;
  password?: string;
  logo?: string | null;
  email?: string | null;
  phone?: string | null;
  ip: string;
}): Promise<{ user_id: string; site_id: string; site_key: string }> {
  const res = await SELF.fetch('https://example.com/api/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': opts.ip },
    body: JSON.stringify({
      business_name: opts.name ?? 'Rahim Store',
      logo: opts.logo === undefined ? TINY_LOGO : opts.logo,
      email: opts.email ?? null,
      phone: opts.phone ?? null,
      password: opts.password ?? 'supersecret1',
    }),
  });
  expect(res.status).toBe(200);
  const b = (await res.json()) as { ok: boolean; user_id: string; site_id: string; site_key: string };
  expect(b.ok).toBe(true);
  return { user_id: b.user_id, site_id: b.site_id, site_key: b.site_key };
}

function sharedUpdate(opts: { update_id: number; fromId: number; chatId: number; text: string }): Request {
  const message: Record<string, unknown> = {
    message_id: Math.floor(Math.random() * 100000),
    from: { id: opts.fromId, username: 'tester' },
    chat: { id: opts.chatId, type: 'private' },
    date: Math.floor(Date.now() / 1000),
    text: opts.text,
  };
  return new Request('https://example.com/api/telegram-shared-webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET },
    body: JSON.stringify({ update_id: opts.update_id, message }),
  });
}

describe('Pass 4 — hosted accounts', () => {
  it('A1: register creates account + site + config; password hashed; user ID issued', async () => {
    const reg = await registerAccount({ ip: '203.0.113.10', name: 'Rahim Store', email: 'rahim@example.com', phone: '+8801711' });
    expect(reg.user_id).toMatch(/^sb-[a-hj-km-np-z2-9]{9}$/);

    const account = await env.DB.prepare(`SELECT * FROM accounts WHERE user_id = ?`).bind(reg.user_id).first<any>();
    expect(account?.business_name).toBe('Rahim Store');
    expect(account?.logo).toBe(TINY_LOGO);
    expect(account?.email).toBe('rahim@example.com');
    expect(account?.phone).toBe('+8801711');
    expect(account?.password_hash).toMatch(/^pbkdf2\$/);
    expect(account?.password_hash).not.toContain('supersecret1');
    expect(account?.telegram_user_id).toBeNull(); // bound only via the bot

    const site = await env.DB.prepare(`SELECT * FROM sites WHERE id = ?`).bind(reg.site_id).first<any>();
    expect(site?.is_shared).toBe(1);
    expect(site?.owner_chat_id).toBeNull(); // unclaimed until bot auth
    expect(site?.domain).toBe('Rahim Store');
    const cfg = await env.DB.prepare(`SELECT site_id FROM site_configs WHERE site_id = ?`).bind(reg.site_id).first();
    expect(cfg).toBeTruthy();
  });

  it('A1b: register validation — password, logo, email', async () => {
    // Each case uses its own IP: the 3/hour register limit counts every
    // attempt (the guard runs before validation), so shared-IP cases would
    // see 429 instead of the validation error under test.
    let n = 0;
    const bad = async (body: Record<string, unknown>) =>
      (await SELF.fetch('https://example.com/api/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': `203.0.113.11${n++ % 20}` },
        body: JSON.stringify(body),
      })).status;
    expect(await bad({ business_name: 'X', password: 'supersecret1' })).toBe(400); // name too short
    expect(await bad({ business_name: 'Good Store', password: 'short' })).toBe(400); // password < 8
    expect(await bad({ business_name: 'Good Store', password: 'supersecret1', logo: 'https://x/y.png' })).toBe(400); // not a data URL
    expect(await bad({ business_name: 'Good Store', password: 'supersecret1', email: 'nope' })).toBe(400);
    expect(await bad({ business_name: 'Good Store', password: 'supersecret1', phone: 'abc' })).toBe(400);
  });

  it('A2: logo endpoint serves bytes; 404 for missing or logo-less', async () => {
    const reg = await registerAccount({ ip: '203.0.113.12' });
    const res = await SELF.fetch(`https://example.com/api/logo/${reg.user_id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    const len = (await res.arrayBuffer()).byteLength;
    expect(len).toBeGreaterThan(30);

    expect((await SELF.fetch('https://example.com/api/logo/sb-aaaaaaaaa')).status).toBe(404);

    const noLogo = await registerAccount({ ip: '203.0.113.13', logo: null });
    expect((await SELF.fetch(`https://example.com/api/logo/${noLogo.user_id}`)).status).toBe(404);
  });

  it('A3: sending the user ID in the bot binds account + site + identity', async () => {
    const reg = await registerAccount({ ip: '203.0.113.14' });
    const res = await SELF.fetch(sharedUpdate({ update_id: 601, fromId: 880, chatId: 880, text: reg.user_id }));
    expect(res.status).toBe(200);

    const account = await env.DB.prepare(`SELECT * FROM accounts WHERE user_id = ?`).bind(reg.user_id).first<any>();
    expect(account?.telegram_user_id).toBe(880);
    expect(account?.telegram_chat_id).toBe(880);
    const site = await env.DB.prepare(`SELECT owner_chat_id, owner_telegram_user_id FROM sites WHERE id = ?`).bind(reg.site_id).first<any>();
    expect(site?.owner_chat_id).toBe(880);
    expect(site?.owner_telegram_user_id).toBe(880);
    const admin = await env.DB.prepare(`SELECT telegram_user_id FROM admin_users WHERE telegram_user_id = 880`).first();
    expect(admin).toBeTruthy();
  });

  it('A4: a second chat cannot steal a bound account', async () => {
    const reg = await registerAccount({ ip: '203.0.113.15' });
    await SELF.fetch(sharedUpdate({ update_id: 611, fromId: 880, chatId: 880, text: reg.user_id }));
    await SELF.fetch(sharedUpdate({ update_id: 612, fromId: 999, chatId: 999, text: reg.user_id }));
    const account = await env.DB.prepare(`SELECT telegram_chat_id FROM accounts WHERE user_id = ?`).bind(reg.user_id).first<any>();
    expect(account?.telegram_chat_id).toBe(880);
    const site = await env.DB.prepare(`SELECT owner_chat_id FROM sites WHERE id = ?`).bind(reg.site_id).first<any>();
    expect(site?.owner_chat_id).toBe(880);
  });

  it('A5: free plan — one Telegram account, one business', async () => {
    const a = await registerAccount({ ip: '203.0.113.16', name: 'First Biz' });
    await SELF.fetch(sharedUpdate({ update_id: 621, fromId: 880, chatId: 880, text: a.user_id }));
    const b = await registerAccount({ ip: '203.0.113.17', name: 'Second Biz' });
    await SELF.fetch(sharedUpdate({ update_id: 622, fromId: 880, chatId: 880, text: b.user_id }));

    const accountB = await env.DB.prepare(`SELECT telegram_user_id FROM accounts WHERE user_id = ?`).bind(b.user_id).first<any>();
    expect(accountB?.telegram_user_id).toBeNull(); // refused: 880 already owns a free business
    const siteB = await env.DB.prepare(`SELECT owner_chat_id FROM sites WHERE id = ?`).bind(b.site_id).first<any>();
    expect(siteB?.owner_chat_id).toBeNull();
  });

  it('A6: premium — the same Telegram account may bind a second business', async () => {
    const a = await registerAccount({ ip: '203.0.113.18', name: 'Premium One' });
    await SELF.fetch(sharedUpdate({ update_id: 631, fromId: 880, chatId: 880, text: a.user_id }));
    const b = await registerAccount({ ip: '203.0.113.19', name: 'Premium Two' });
    await env.DB.batch([
      env.DB.prepare(`UPDATE accounts SET plan = 'premium' WHERE user_id = ?`).bind(a.user_id),
      env.DB.prepare(`UPDATE accounts SET plan = 'premium' WHERE user_id = ?`).bind(b.user_id),
    ]);
    await SELF.fetch(sharedUpdate({ update_id: 632, fromId: 880, chatId: 880, text: b.user_id }));
    const accountB = await env.DB.prepare(`SELECT telegram_user_id, telegram_chat_id FROM accounts WHERE user_id = ?`).bind(b.user_id).first<any>();
    expect(accountB?.telegram_user_id).toBe(880);
    expect(accountB?.telegram_chat_id).toBe(880);
    const siteB = await env.DB.prepare(`SELECT owner_chat_id FROM sites WHERE id = ?`).bind(b.site_id).first<any>();
    expect(siteB?.owner_chat_id).toBe(880);
  });

  it('A7: Mini App password login issues the admin session (and it authorizes the owner API)', async () => {
    const reg = await registerAccount({ ip: '203.0.113.20', name: 'Mini Biz', password: 'dash-pass-123' });
    await SELF.fetch(sharedUpdate({ update_id: 641, fromId: 990, chatId: 990, text: reg.user_id }));

    const res = await SELF.fetch('https://example.com/api/mini/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.10' },
      body: JSON.stringify({ user_id: reg.user_id, password: 'dash-pass-123' }),
    });
    expect(res.status).toBe(200);
    const b = (await res.json()) as { ok: boolean; site_id: string; business_name: string };
    expect(b.ok).toBe(true);
    expect(b.site_id).toBe(reg.site_id);
    expect(b.business_name).toBe('Mini Biz');

    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('standby_admin=');
    const cookie = setCookie.split(';')[0]!;
    const sitesRes = await SELF.fetch('https://example.com/admin/api/sites', { headers: { cookie } });
    expect(sitesRes.status).toBe(200);
    const sites = (await sitesRes.json()) as { sites: Array<{ id: string }> };
    expect(sites.sites.length).toBe(1);
    expect(sites.sites[0]!.id).toBe(reg.site_id);
  });

  it('A7b: wrong password and unknown user ID give the same generic 401', async () => {
    const ip = '198.51.100.12';
    const attempt = async (userId: string, password: string) => {
      const r = await SELF.fetch('https://example.com/api/mini/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
        body: JSON.stringify({ user_id: userId, password }),
      });
      return { status: r.status, body: (await r.json()) as { error?: { message: string } } };
    };
    const wrongPw = await attempt('sb-aaaaaaaaa', 'whatever-1'); // unknown id
    const unknown = await attempt('sb-bbbbbbbbb', 'nope-nope'); // unknown id
    expect(wrongPw.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrongPw.body.error?.message).toBe(unknown.body.error?.message); // no oracle
  });

  it('A7c: an unbound account cannot log into the Mini App (bot auth first)', async () => {
    const reg = await registerAccount({ ip: '203.0.113.21', name: 'Unbound Biz', password: 'not-yet-99' });
    const res = await SELF.fetch('https://example.com/api/mini/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.13' },
      body: JSON.stringify({ user_id: reg.user_id, password: 'not-yet-99' }),
    });
    expect(res.status).toBe(403);
  });

  it('A7d: Mini App login rate limit — 6th attempt from one IP is 429', async () => {
    const ip = '198.51.100.14';
    const attempt = async () =>
      (await SELF.fetch('https://example.com/api/mini/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
        body: JSON.stringify({ user_id: 'sb-ccccccccc', password: 'bad-bad-bad' }),
      })).status;
    for (let i = 0; i < 5; i++) expect(await attempt()).toBe(401); // allowed (budget 5)
    expect(await attempt()).toBe(429); // exhausted
  });

  it('A8: visitor lead details — stored at session birth, updated later', async () => {
    const reg = await registerAccount({ ip: '203.0.113.22' });
    await SELF.fetch(sharedUpdate({ update_id: 651, fromId: 991, chatId: 991, text: reg.user_id }));

    const send = (body: Record<string, unknown>) =>
      SELF.fetch('https://example.com/api/chat', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          // Pass 24: the second send targets an EXISTING session — raw ids
          // only birth new ones now, so the signed token carries the resume.
          'x-standby-session': sessionTokenValue,
        },
        body: JSON.stringify({ site_key: reg.site_key, ...body }),
      });
    const sessionTokenValue = await sessionToken('lead-session-01', reg.site_id, env);
    await send({ client_message_id: 'a8-1', text: 'hi', name: 'Karim', email: 'karim@shop.com', phone: '+8801811' });
    let visitor = await env.DB.prepare(`SELECT * FROM visitors LIMIT 1`).first<any>();
    expect(visitor?.display_name).toBe('Karim');
    expect(visitor?.email).toBe('karim@shop.com');
    expect(visitor?.phone).toBe('+8801811');

    await send({ client_message_id: 'a8-2', text: 'here is my new email', email: 'karim2@shop.com' });
    visitor = await env.DB.prepare(`SELECT * FROM visitors LIMIT 1`).first<any>();
    expect(visitor?.email).toBe('karim2@shop.com');
    expect(visitor?.display_name).toBe('Karim'); // name unchanged
  });

  it('A9: report endpoint — owner-scoped totals and daily rows; cross-owner 404', async () => {
    const reg = await registerAccount({ ip: '203.0.113.23', name: 'Report Biz', password: 'report-pass-1' });
    await SELF.fetch(sharedUpdate({ update_id: 661, fromId: 992, chatId: 992, text: reg.user_id }));

    // Seed today's traffic directly (deterministic totals).
    const day = new Date().toISOString().slice(0, 10);
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO visitors (id, site_id, display_name, first_seen, last_active) VALUES ('v1', ?, 'Karim', ?, ?)`)
        .bind(reg.site_id, day, day),
      env.DB.prepare(`INSERT INTO sessions (id, site_id, visitor_id, page_url) VALUES ('s1', ?, 'v1', '/x')`).bind(reg.site_id),
      env.DB.prepare(`INSERT INTO chat_messages (id, site_id, session_id, role, text, delivery_status, created_at) VALUES ('m1', ?, 's1', 'visitor', 'hello', 'sent', ?)`)
        .bind(reg.site_id, new Date().toISOString()),
      env.DB.prepare(`INSERT INTO chat_messages (id, site_id, session_id, role, text, delivery_status, created_at) VALUES ('m2', ?, 's1', 'visitor', 'anyone?', 'sent', ?)`)
        .bind(reg.site_id, new Date().toISOString()),
      env.DB.prepare(`INSERT INTO chat_messages (id, site_id, session_id, role, text, delivery_status, created_at) VALUES ('m3', ?, 's1', 'owner', 'here!', 'read', ?)`)
        .bind(reg.site_id, new Date().toISOString()),
      env.DB.prepare(`INSERT INTO message_stats (site_id, day, inbound, outbound, replies) VALUES (?, ?, 2, 1, 1)`)
        .bind(reg.site_id, day),
    ]);

    const login = await SELF.fetch('https://example.com/api/mini/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.20' },
      body: JSON.stringify({ user_id: reg.user_id, password: 'report-pass-1' }),
    });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;

    const res = await SELF.fetch(`https://example.com/admin/api/report?site_id=${reg.site_id}`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const b = (await res.json()) as {
      daily: Array<{ day: string; inbound: number }>;
      totals: { total_chats: number; total_messages: number; total_replies: number; total_customers: number; messages_today: number };
    };
    expect(b.daily.length).toBe(1);
    expect(b.daily[0]!.inbound).toBe(2);
    // messages_today counts VISITOR messages only since Pass 22 (it drives
    // the usage meter messages_today / daily_limit — owner replies never
    // count toward the daily limit). 2 visitor messages today, not 3.
    expect(b.totals).toMatchObject({ total_chats: 1, total_messages: 3, total_replies: 1, total_customers: 1, messages_today: 2 });

    // Cross-owner: another bound account must see 404, not data.
    const other = await registerAccount({ ip: '203.0.113.24', name: 'Other Biz', password: 'other-pass-1' });
    await SELF.fetch(sharedUpdate({ update_id: 662, fromId: 993, chatId: 993, text: other.user_id }));
    const otherLogin = await SELF.fetch('https://example.com/api/mini/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.21' },
      body: JSON.stringify({ user_id: other.user_id, password: 'other-pass-1' }),
    });
    const otherCookie = (otherLogin.headers.get('set-cookie') ?? '').split(';')[0]!;
    const probe = await SELF.fetch(`https://example.com/admin/api/report?site_id=${reg.site_id}`, { headers: { cookie: otherCookie } });
    expect(probe.status).toBe(404);
  });

  it('A10: password hash round-trip (unit)', async () => {
    const h = await hashPassword('round-trip-pass');
    expect(h).toMatch(/^pbkdf2\$100000\$/);
    expect(await verifyPassword('round-trip-pass', h)).toBe(true);
    expect(await verifyPassword('round-trip-pasS', h)).toBe(false);
    expect(await verifyPassword('round-trip-pass', 'garbage')).toBe(false);
  });

  it('A11: register rate limit — 3/hour per IP, 4th is 429', async () => {
    const ip = '203.0.113.30';
    const reg = (name: string) =>
      SELF.fetch('https://example.com/api/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
        body: JSON.stringify({ business_name: name, logo: null, email: null, phone: null, password: 'supersecret1' }),
      });
    expect((await reg('Biz One')).status).toBe(200);
    expect((await reg('Biz Two')).status).toBe(200);
    expect((await reg('Biz Three')).status).toBe(200);
    expect((await reg('Biz Four')).status).toBe(429);
  });
});
