// Pass 11 — premium checkout page + config endpoint (the last Deferred item:
// "what remains is provider configuration + the buy button").
//
//   CK1  GET /api/premium/checkout serves the operator's vars (url + price)
//   CK2  unset vars → {url:null, price:null} — the page shows its fallback
//   CK3  a non-HTTPS or malformed URL is served as null (never thrown, and
//        a checkout link can never open a scheme like javascript:)
//   CK4  the owner session now carries user_id (the Mini App builds
//        /premium/?user=… from it) and /premium/ serves the page

import { env, exports } from 'cloudflare:workers';
import { describe, it, expect, beforeEach } from 'vitest';

const SELF = (exports as unknown as { default: { fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response> } }).default;
const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

let ipOctet = 1;
const nextIp = (): string => `203.0.113.${ipOctet++ % 200 + 5}`;
const nextLoginIp = (): string => `198.51.100.${ipOctet++ % 200 + 5}`;

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM payment_events`),
    env.DB.prepare(`DELETE FROM premium_codes`),
    env.DB.prepare(`DELETE FROM password_resets`),
    env.DB.prepare(`DELETE FROM accounts`),
    env.DB.prepare(`DELETE FROM sites`),
    env.DB.prepare(`DELETE FROM site_configs`),
    env.DB.prepare(`DELETE FROM admin_users`),
    env.DB.prepare(`DELETE FROM team_members`),
    env.DB.prepare(`DELETE FROM team_invites`),
    env.DB.prepare(`DELETE FROM message_anchors`),
    env.DB.prepare(`DELETE FROM chat_messages`),
    env.DB.prepare(`DELETE FROM sessions`),
    env.DB.prepare(`DELETE FROM visitors`),
    env.DB.prepare(`DELETE FROM pending_notifications`),
    env.DB.prepare(`DELETE FROM processed_updates`),
    env.DB.prepare(`DELETE FROM owner_quotas`),
    env.DB.prepare(`DELETE FROM message_stats`),
    env.DB.prepare(`DELETE FROM login_tokens`),
  ]);
  // Each CK case decides its own checkout binding; restore afterwards.
  env.PREMIUM_CHECKOUT_URL = 'https://buy.example.com/standby-premium';
  env.PREMIUM_PRICE_LABEL = '$5 / month';
});

async function registerAccount(opts: { password?: string } = {}): Promise<{ user_id: string; site_id: string; site_key: string }> {
  const res = await SELF.fetch('https://example.com/api/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextIp() },
    body: JSON.stringify({
      business_name: 'Checkout Biz',
      logo: `data:image/png;base64,${TINY_PNG}`,
      email: null,
      phone: null,
      password: opts.password ?? 'owner-pass-123',
    }),
  });
  expect(res.status).toBe(200);
  const b = (await res.json()) as { ok: boolean; user_id: string; site_id: string; site_key: string };
  expect(b.ok).toBe(true);
  return b;
}

async function bindAccount(userId: string, chatId: number): Promise<void> {
  const res = await SELF.fetch('https://example.com/api/telegram-shared-webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': 'test-shared-secret' },
    body: JSON.stringify({
      update_id: 980000 + chatId,
      message: {
        message_id: 3000 + chatId,
        from: { id: chatId, username: 'owner' },
        chat: { id: chatId, type: 'private' },
        date: Math.floor(Date.now() / 1000),
        text: userId,
      },
    }),
  });
  expect(res.status).toBe(200);
}

async function loginOwner(userId: string, chatId: number): Promise<string> {
  await bindAccount(userId, chatId);
  const login = await SELF.fetch('https://example.com/api/mini/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextLoginIp() },
    body: JSON.stringify({ user_id: userId, password: 'owner-pass-123' }),
  });
  expect(login.status).toBe(200);
  return (login.headers.get('set-cookie') ?? '').split(';')[0]!;
}

describe('Pass 11 — premium checkout', () => {
  it('CK1: the endpoint serves the operator checkout url + price label', async () => {
    const r = await SELF.fetch('https://example.com/api/premium/checkout');
    expect(r.status).toBe(200);
    const b = (await r.json()) as { ok: boolean; url: string | null; price: string | null };
    expect(b.ok).toBe(true);
    expect(b.url).toBe('https://buy.example.com/standby-premium');
    expect(b.price).toBe('$5 / month');
  });

  it('CK2: unset vars → {url:null, price:null} — the page falls back gracefully', async () => {
    env.PREMIUM_CHECKOUT_URL = '';
    env.PREMIUM_PRICE_LABEL = '';
    const r = await SELF.fetch('https://example.com/api/premium/checkout');
    expect(r.status).toBe(200);
    const b = (await r.json()) as { ok: boolean; url: string | null; price: string | null };
    expect(b.ok).toBe(true);
    expect(b.url).toBeNull();
    expect(b.price).toBeNull();
  });

  it('CK3: a non-HTTPS or malformed checkout url is served as null, never thrown', async () => {
    for (const bad of ['http://buy.example.com/x', 'javascript:alert(1)', 'data:text/html,x', 'not a url']) {
      env.PREMIUM_CHECKOUT_URL = bad;
      const r = await SELF.fetch('https://example.com/api/premium/checkout');
      expect(r.status).toBe(200);
      const b = (await r.json()) as { ok: boolean; url: string | null };
      expect(b.url).toBeNull();
    }
    // an over-long price label is trimmed, not rejected
    env.PREMIUM_CHECKOUT_URL = 'https://buy.example.com/ok';
    env.PREMIUM_PRICE_LABEL = 'x'.repeat(100);
    const r = await SELF.fetch('https://example.com/api/premium/checkout');
    const b = (await r.json()) as { ok: boolean; price: string | null };
    expect((b.price ?? '').length).toBeLessThanOrEqual(60);
  });

  it('CK4: the owner session carries user_id and /premium/ serves the page', async () => {
    const reg = await registerAccount();
    const cookie = await loginOwner(reg.user_id, 8301);

    const session = await SELF.fetch('https://example.com/admin/api/session', { headers: { cookie } });
    expect(session.status).toBe(200);
    const sb = (await session.json()) as { ok: boolean; signed_in: boolean; role: string; user_id: string | null; plan: string | null };
    expect(sb.signed_in).toBe(true);
    expect(sb.role).toBe('owner');
    expect(sb.user_id).toBe(reg.user_id);
    expect(sb.plan).toBe('free');

    const page = await SELF.fetch('https://example.com/premium/');
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type') ?? '').toContain('text/html');
    const html = await page.text();
    expect(html).toContain('Standby Premium');
  });
});
