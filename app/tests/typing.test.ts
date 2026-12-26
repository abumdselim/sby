// Typing presence tests (Pass 20) — the visitor's widget shows a live
// "typing…" indicator while the answering side composes:
//   TY1  POST /admin/api/typing without a session cookie → 401
//   TY2  owner typing on a session of THEIR site → 200 {typing:true}; the
//        DO broadcast itself is exercised directly (pushTyping on the real
//        SessionRoom) and never lands a row anywhere (no D1 writes, and
//        nothing in the durable event log — presence is ephemeral)
//   TY3  the same owner naming a session of ANOTHER site → 404 (no oracle,
//        same rule as every admin route)
//   TY4  garbage session id → 400
//   TY5  the rate window: 30 broadcasts/minute per session — the 31st
//        returns {typing:false,throttled:true}, still 200 (presence is
//        best-effort and must never error at a visitor-facing surface)
//   TY6  a premium TEAM MEMBER typing on their site's session → allowed
//        (members answer chats; the typing signal is part of answering)
//
// Test-env note (same as every suite): api.telegram.org is unreachable,
// which doesn't matter here — typing is pure Worker→DO traffic.

import { env, exports } from 'cloudflare:workers';
import { describe, it, expect, beforeEach } from 'vitest';

const SELF = (exports as unknown as { default: { fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response> } }).default;
const SECRET = 'test-shared-secret';

const OWNER = 702;
const OTHER = 703;
let ipOctet = 1;
const nextIp = (): string => `203.0.113.${ipOctet++ % 200 + 5}`;
const nextLoginIp = (): string => `198.51.100.${ipOctet++ % 200 + 5}`;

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
    env.DB.prepare(`DELETE FROM team_members`),
    env.DB.prepare(`DELETE FROM team_invites`),
    env.DB.prepare(`DELETE FROM message_anchors`),
  ]);
});

/** Register a business, bind the owner on the shared bot, log in. `who`
 *  picks the Telegram identity that binds it (the free plan allows one
 *  business per Telegram account — two businesses need two accounts). */
async function setupBusiness(name = 'Typing Biz', who = OWNER): Promise<{ siteId: string; siteKey: string; ownerCookie: string; userId: string }> {
  const reg = await SELF.fetch('https://example.com/api/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextLoginIp() },
    body: JSON.stringify({ business_name: name, logo: null, email: null, phone: null, password: 'ty-pass-123' }),
  });
  expect(reg.status).toBe(200);
  const regBody = (await reg.json()) as { ok: boolean; user_id: string; site_id: string };
  await SELF.fetch(sharedUpdate({ fromId: who, chatId: who, text: regBody.user_id }));
  const login = await SELF.fetch('https://example.com/api/mini/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextLoginIp() },
    body: JSON.stringify({ user_id: regBody.user_id, password: 'ty-pass-123' }),
  });
  expect(login.status).toBe(200);
  const ownerCookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
  const site = await env.DB.prepare(`SELECT site_key FROM sites WHERE id = ?`).bind(regBody.site_id).first<{ site_key: string }>();
  return { siteId: regBody.site_id, siteKey: site!.site_key, ownerCookie, userId: regBody.user_id };
}

/** A live visitor session row (the transcript target). */
async function seedSession(siteId: string): Promise<string> {
  const sessionId = crypto.randomUUID();
  const visitorId = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO visitors (id, site_id, display_name, first_seen, last_active) VALUES (?, ?, 'Salam', ?, ?)`)
      .bind(visitorId, siteId, now, now),
    env.DB.prepare(`INSERT INTO sessions (id, site_id, visitor_id, page_url) VALUES (?, ?, ?, '/')`)
      .bind(sessionId, siteId, visitorId),
  ]);
  return sessionId;
}

function sharedUpdate(opts: { fromId: number; chatId: number; text: string }): Request {
  return new Request('https://example.com/api/telegram-shared-webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET },
    body: JSON.stringify({
      update_id: Math.floor(Math.random() * 1000000),
      message: {
        message_id: Math.floor(Math.random() * 100000),
        from: { id: opts.fromId, username: `u${opts.fromId}` },
        chat: { id: opts.chatId, type: 'private' },
        date: Math.floor(Date.now() / 1000),
        text: opts.text,
      },
    }),
  });
}

async function postTyping(cookie: string, siteId: string, sessionId: string): Promise<Response> {
  return SELF.fetch('https://example.com/admin/api/typing', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie, 'cf-connecting-ip': nextIp() },
    body: JSON.stringify({ site_id: siteId, session_id: sessionId }),
  });
}

describe('TY — typing presence', () => {
  it('TY1 rejects typing without a session cookie', async () => {
    const biz = await setupBusiness();
    const sid = await seedSession(biz.siteId);
    const res = await postTyping('', biz.siteId, sid);
    expect(res.status).toBe(401);
  });

  it('TY2 owner typing → broadcast; zero D1 writes, nothing in the event log', async () => {
    const biz = await setupBusiness();
    const sid = await seedSession(biz.siteId);

    // The DO itself: pushTyping on the real SessionRoom must not throw and
    // must not append to the durable event log (presence ≠ message).
    const stub = env.SESSION_ROOM.get(env.SESSION_ROOM.idFromName(sid)) as unknown as { pushTyping(): Promise<void>; eventsAfter(seq: number): Promise<Array<{ seq: number }>> };
    const before = (await stub.eventsAfter(0)).length;
    await stub.pushTyping();
    const after = (await stub.eventsAfter(0)).length;
    expect(after).toBe(before); // ephemeral by construction

    const messagesBefore = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages`).first<{ c: number }>();

    const res = await postTyping(biz.ownerCookie, biz.siteId, sid);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; typing: boolean };
    expect(body.typing).toBe(true);

    const messagesAfter = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages`).first<{ c: number }>();
    expect(messagesAfter!.c).toBe(messagesBefore!.c); // zero D1 writes anywhere
  });

  it('TY3 naming another site\'s session → 404 (no oracle)', async () => {
    const mine = await setupBusiness('My Typing Biz', OWNER);
    const other = await setupBusiness('Other Typing Biz', OTHER);
    const otherSid = await seedSession(other.siteId);
    const res = await postTyping(mine.ownerCookie, other.siteId, otherSid);
    expect(res.status).toBe(404);
  });

  it('TY4 garbage session id → 400', async () => {
    const biz = await setupBusiness();
    const res = await postTyping(biz.ownerCookie, biz.siteId, 'not a session id!');
    expect(res.status).toBe(400);
  });

  it('TY5 the 31st broadcast in a minute is throttled, never an error', async () => {
    const biz = await setupBusiness();
    const sid = await seedSession(biz.siteId);
    let throttled = false;
    for (let i = 0; i < 32; i++) {
      const res = await postTyping(biz.ownerCookie, biz.siteId, sid);
      expect(res.status).toBe(200); // presence is best-effort: always 200
      const body = (await res.json()) as { typing: boolean; throttled?: boolean };
      if (body.throttled) throttled = true;
    }
    expect(throttled).toBe(true); // the rate window really engaged
  });

  it('TY6 a premium team member can type on their site\'s session', async () => {
    const biz = await setupBusiness('Team Typing Biz');
    // Premium + a member, then the member's initData session.
    await env.DB.prepare(`UPDATE accounts SET plan = 'premium' WHERE site_id = ?`).bind(biz.siteId).run();
    const code = 'tm-abcdefghj'; // regex-valid (lookalike-free alphabet)
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO team_invites (code, site_id, created_at, expires_at) VALUES (?, ?, ?, ?)`)
        .bind(code, biz.siteId, new Date().toISOString(), new Date(Date.now() + 3600_000).toISOString()),
    ]);
    await SELF.fetch(sharedUpdate({ fromId: OTHER, chatId: OTHER, text: code }));
    const member = await env.DB.prepare(`SELECT telegram_chat_id, telegram_user_id FROM team_members WHERE site_id = ?`)
      .bind(biz.siteId).first<{ telegram_chat_id: number; telegram_user_id: number }>();
    expect(member).not.toBeNull();

    // Build the member's initData login (WebApp HMAC, same as team.test.ts).
    const botToken = '123456:TEST-AUTH-BOT-TOKEN';
    const enc = new TextEncoder();
    const secretKey = await crypto.subtle.importKey('raw', enc.encode('WebAppData'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const secret = new Uint8Array(await crypto.subtle.sign('HMAC', secretKey, enc.encode(botToken)));
    const params = new URLSearchParams({
      auth_date: String(Math.floor(Date.now() / 1000)),
      user: JSON.stringify({ id: member!.telegram_user_id, username: 'member2', first_name: 'Member Two' }),
    });
    const dcs = [...params.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
    const hmacKey = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const hash = Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, enc.encode(dcs))), (x) => x.toString(16).padStart(2, '0')).join('');
    params.set('hash', hash);
    const initData = params.toString();

    const login = await SELF.fetch('https://example.com/api/mini/initdata', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextLoginIp() },
      body: JSON.stringify({ init_data: initData }),
    });
    expect(login.status).toBe(200);
    const memberCookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;

    const sid = await seedSession(biz.siteId);
    const res = await postTyping(memberCookie, biz.siteId, sid);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { typing: boolean };
    expect(body.typing).toBe(true);
  });
});
