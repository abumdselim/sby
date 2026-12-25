// Pass 10 — payment-provider webhook (auto premium) + contact details.
//
//   PW1  bad secret → 403; good secret passes the gate
//   PW2  unknown user id → 404 (misconfiguration surfaces at the provider)
//   PW3  valid purchase → plan flips, event recorded, premium_codes ledger row
//        pre-redeemed (nobody can redeem it again), DM attempted best-effort
//   PW4  provider retry (same event_id) → {duplicate:true}, nothing re-applied
//   PW5  body validation → 400 (event_id shape, user_id shape)
//   PW6  second payment for an already-premium business → {already:true},
//        recorded but not re-applied, no second code row
//   PW7  GET (wrong method) → the 404 page (only POST routes to the handler)
//
//   CD1  customers API returns visitor email/phone (Pass 4's lead form data
//        finally visible in the list endpoint); CSV export includes the columns
//   CD2  cross-owner: another owner's customers list → 404 (unchanged rule)

import { env, exports } from 'cloudflare:workers';
import { describe, it, expect, beforeEach } from 'vitest';

const SELF = (exports as unknown as { default: { fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response> } }).default;
const SECRET = 'test-shared-secret';
const PAY_SECRET = 'test-pay-secret';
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
});

async function registerAccount(opts: { password?: string } = {}): Promise<{ user_id: string; site_id: string; site_key: string }> {
  const res = await SELF.fetch('https://example.com/api/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextIp() },
    body: JSON.stringify({
      business_name: 'Pay Biz',
      logo: `data:image/png;base64,${TINY_PNG}`,
      email: null,
      phone: null,
      password: opts.password ?? 'owner-pass-123',
    }),
  });
  expect(res.status).toBe(200);
  const b = (await res.json()) as { ok: boolean; user_id: string; site_id: string; site_key: string };
  expect(b.ok).toBe(true);
  return { user_id: b.user_id, site_id: b.site_id, site_key: b.site_key };
}

async function bindAccount(userId: string, chatId: number): Promise<void> {
  const res = await SELF.fetch('https://example.com/api/telegram-shared-webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET },
    body: JSON.stringify({
      update_id: 950000 + chatId,
      message: {
        message_id: 2000 + chatId,
        from: { id: chatId, username: 'owner' },
        chat: { id: chatId, type: 'private' },
        date: Math.floor(Date.now() / 1000),
        text: userId,
      },
    }),
  });
  expect(res.status).toBe(200);
}

function payRequest(opts: { eventId: string; userId: string; secret?: string; note?: string }): Promise<Response> {
  return SELF.fetch('https://example.com/api/payments/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Payment-Secret': opts.secret ?? PAY_SECRET },
    body: JSON.stringify({ event_id: opts.eventId, user_id: opts.userId, note: opts.note }),
  });
}

describe('Pass 10 — payments webhook', () => {
  it('PW1: a bad secret is refused; the right one passes the gate', async () => {
    const reg = await registerAccount();
    const bad = await payRequest({ eventId: 'evt_bad1', userId: reg.user_id, secret: 'wrong-secret' });
    expect(bad.status).toBe(403);

    const good = await payRequest({ eventId: 'evt_good1', userId: reg.user_id });
    expect(good.status).toBe(200);
    const body = (await good.json()) as { ok: boolean; plan: string };
    expect(body.plan).toBe('premium');
  });

  it('PW2: an unknown user id → 404 (the provider surfaces the misconfiguration)', async () => {
    const r = await payRequest({ eventId: 'evt_404', userId: 'sb-zzzzzzzzz' });
    expect(r.status).toBe(404);
    const events = await env.DB.prepare(`SELECT COUNT(*) AS c FROM payment_events`).first<{ c: number }>();
    expect(events?.c).toBe(0);
  });

  it('PW3: a valid purchase upgrades, records the event, and mints a spent ledger code', async () => {
    const reg = await registerAccount();
    await bindAccount(reg.user_id, 8101);

    const r = await payRequest({ eventId: 'evt_1001', userId: reg.user_id, note: 'invoice 77' });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { ok: boolean; plan: string };
    expect(body.plan).toBe('premium');

    const acct = await env.DB.prepare(`SELECT plan FROM accounts WHERE user_id = ?`).bind(reg.user_id).first<any>();
    expect(acct.plan).toBe('premium');
    const ev = await env.DB.prepare(`SELECT * FROM payment_events WHERE event_id = 'evt_1001'`).first<any>();
    expect(ev.user_id).toBe(reg.user_id);

    // The ledger row is PRE-redeemed: a payment-minted code can never be
    // redeemed again by anyone.
    const code = await env.DB.prepare(`SELECT code, note, redeemed_at, redeemed_by FROM premium_codes WHERE redeemed_by = ?`)
      .bind(reg.user_id)
      .first<any>();
    expect(code).toBeTruthy();
    expect(code.note).toContain('invoice 77');
    expect(code.note).toContain('payment:evt_1001');
    expect(code.redeemed_at).toBeTruthy();
  });

  it('PW4: a provider retry (same event_id) acks as duplicate and re-applies nothing', async () => {
    const reg = await registerAccount();
    await payRequest({ eventId: 'evt_2001', userId: reg.user_id });
    const before = await env.DB.prepare(
      `SELECT COUNT(*) AS c FROM premium_codes WHERE redeemed_by = ?`,
    ).bind(reg.user_id).first<{ c: number }>();

    const retry = await payRequest({ eventId: 'evt_2001', userId: reg.user_id });
    expect(retry.status).toBe(200);
    expect(((await retry.json()) as { duplicate?: boolean }).duplicate).toBe(true);

    const after = await env.DB.prepare(
      `SELECT COUNT(*) AS c FROM premium_codes WHERE redeemed_by = ?`,
    ).bind(reg.user_id).first<{ c: number }>();
    expect(after?.c).toBe(before?.c); // no second ledger row
    const events = await env.DB.prepare(`SELECT COUNT(*) AS c FROM payment_events WHERE event_id = 'evt_2001'`).first<{ c: number }>();
    expect(events?.c).toBe(1); // one ledger row, not two
  });

  it('PW5: body validation — event id and user id shapes', async () => {
    const reg = await registerAccount();
    const badEvent = await payRequest({ eventId: 'not a valid id!', userId: reg.user_id });
    expect(badEvent.status).toBe(400);
    const badUser = await payRequest({ eventId: 'evt_3001', userId: 'nope' });
    expect(badUser.status).toBe(400);
    const rows = await env.DB.prepare(`SELECT COUNT(*) AS c FROM payment_events`).first<{ c: number }>();
    expect(rows?.c).toBe(0); // nothing recorded from rejected bodies
  });

  it('PW6: a second payment for an already-premium business is recorded, not re-applied', async () => {
    const reg = await registerAccount();
    await payRequest({ eventId: 'evt_4001', userId: reg.user_id });

    const second = await payRequest({ eventId: 'evt_4002', userId: reg.user_id });
    expect(second.status).toBe(200);
    expect(((await second.json()) as { already?: boolean }).already).toBe(true);

    // Event ledger has both payments; the code ledger has exactly one row.
    const events = await env.DB.prepare(`SELECT COUNT(*) AS c FROM payment_events WHERE user_id = ?`).bind(reg.user_id).first<{ c: number }>();
    expect(events?.c).toBe(2);
    const codes = await env.DB.prepare(`SELECT COUNT(*) AS c FROM premium_codes WHERE redeemed_by = ?`).bind(reg.user_id).first<{ c: number }>();
    expect(codes?.c).toBe(1);
  });

  it('PW7: only POST routes to the handler — GET falls through to the 404 page', async () => {
    const r = await SELF.fetch('https://example.com/api/payments/webhook', {
      headers: { 'X-Payment-Secret': PAY_SECRET },
    });
    expect(r.status).toBe(404);
  });
});

describe('Pass 10 — contact details in the customers list', () => {
  it('CD1: customers API returns email/phone; the CSV export carries the columns', async () => {
    const reg = await registerAccount();
    await bindAccount(reg.user_id, 8201);
    const login = await SELF.fetch('https://example.com/api/mini/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextLoginIp() },
      body: JSON.stringify({ user_id: reg.user_id, password: 'owner-pass-123' }),
    });
    expect(login.status).toBe(200);
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;

    // A visitor sends a message with lead details (same path as the widget).
    const send = await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        site_key: reg.site_key,
        session_id: 'cd-1',
        client_message_id: 'cd-1',
        text: 'hello, do you ship to Dhaka?',
        name: 'Karim',
        email: 'karim@shop.com',
        phone: '+8801711',
      }),
    });
    expect(send.status).toBe(200);

    const list = await SELF.fetch(`https://example.com/admin/api/customers?site_id=${reg.site_id}`, {
      headers: { cookie },
    });
    expect(list.status).toBe(200);
    const lb = (await list.json()) as { customers: Array<{ display_name: string; email: string | null; phone: string | null }> };
    expect(lb.customers.length).toBe(1);
    expect(lb.customers[0]!.email).toBe('karim@shop.com');
    expect(lb.customers[0]!.phone).toBe('+8801711');

    const csv = await SELF.fetch(`https://example.com/admin/api/customers.csv?site_id=${reg.site_id}`, {
      headers: { cookie },
    });
    const text = await csv.text();
    expect(text.split('\n')[0]).toBe('id,display_name,email,phone,first_seen,last_active,total_messages');
    expect(text).toContain('karim@shop.com');
    expect(text).toContain('+8801711');
  });

  it('CD2: another owner still gets 404 on someone else\'s customers list', async () => {
    const a = await registerAccount({ password: 'a-pass-12345' });
    await bindAccount(a.user_id, 8210);
    const b = await registerAccount({ password: 'b-pass-12345' });
    await bindAccount(b.user_id, 8211);

    const loginB = await SELF.fetch('https://example.com/api/mini/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextLoginIp() },
      body: JSON.stringify({ user_id: b.user_id, password: 'b-pass-12345' }),
    });
    const cookieB = (loginB.headers.get('set-cookie') ?? '').split(';')[0]!;

    const r = await SELF.fetch(`https://example.com/admin/api/customers?site_id=${a.site_id}`, {
      headers: { cookie: cookieB },
    });
    expect(r.status).toBe(404);
  });
});
