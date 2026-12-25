// Outbox visibility & one-click replay tests (Pass 7) — the blueprint's
// reliability promise: a parked notification is never silently dropped; it
// is counted on the dashboard card with its reason and can be replayed
// with one tap.
//   OB1  owner lists outbox rows — reason, attempts, parked flag, target
//   OB2  owner-scoping: cross-owner site_id → 404; a foreign row id → 404
//   OB3  member sessions are 403 (delivery health is the owner's surface)
//   OB4  replay of a parked row, send still failing → row retained,
//        attempts+1, fresh reason, response delivered:false + error
//   OB5  replay of a row whose chat message was deleted → cleared without
//        a send; response delivered:true
//   OB6  replay of a member copy whose anchor already exists → cleared
//        without sending (idempotent by construction)
//   OB7  replay of a member copy for a REMOVED member → cleared, never sent
//   OB8  replay on an unclaimed site (< 24 h) → stays pending at the gentle
//        5-min cadence, error 'site unclaimed', NOT parked
//   OB9  dismiss → row gone; second dismiss 404; the chat message survives
//   OB10 healthy site → empty list, zero counts (no false alarm card)
//
// Test-env note (same as every suite): api.telegram.org is unreachable, so
// real sends fail with 'network error' — exactly the parked/failure paths
// Pass 7 makes visible. The send-success path (clear + anchor) is the same
// code the cron drain runs every minute in production.

import { env, exports } from 'cloudflare:workers';
import { describe, it, expect, beforeEach } from 'vitest';

const SELF = (exports as unknown as { default: { fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response> } }).default;
const SECRET = 'test-shared-secret';

const OWNER = 500; // owner telegram user + chat
const OWNER_B = 501; // a second, independent owner (OB2 cross-owner probes)
const MEMBER = 600; // team member telegram user + chat
const MEMBER2 = 601;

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

/** Register a business (hosted flow), bind the owner, return session
 *  material + ids. `claim:false` binds nothing — for tests that never call
 *  the owner API (the Mini App login refuses unbound accounts by design). */
async function setupBusiness(opts?: { plan?: 'free' | 'premium'; claim?: boolean; owner?: number }): Promise<{
  userId: string; siteId: string; cookie: string; ownerId: number;
}> {
  const owner = opts?.owner ?? OWNER;
  const regIp = nextIp();
  const reg = await SELF.fetch('https://example.com/api/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': regIp },
    body: JSON.stringify({
      business_name: 'Outbox Biz',
      logo: null, email: null, phone: null,
      password: 'ob-pass-123',
    }),
  });
  expect(reg.status).toBe(200);
  const regBody = (await reg.json()) as { ok: boolean; user_id: string; site_id: string };
  expect(regBody.ok).toBe(true);
  if (opts?.plan === 'premium') {
    await env.DB.prepare(`UPDATE accounts SET plan = 'premium' WHERE user_id = ?`).bind(regBody.user_id).run();
  }
  if (opts?.claim !== false) {
    await SELF.fetch(sharedUpdate({ fromId: owner, chatId: owner, text: regBody.user_id }));
  }
  const login = await SELF.fetch('https://example.com/api/mini/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextLoginIp() },
    body: JSON.stringify({ user_id: regBody.user_id, password: 'ob-pass-123' }),
  });
  expect(login.status).toBe(200);
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
  return { userId: regBody.user_id, siteId: regBody.site_id, cookie, ownerId: OWNER };
}

function sharedUpdate(opts: { fromId: number; chatId: number; text: string; replyTo?: number }): Request {
  const message: Record<string, unknown> = {
    message_id: Math.floor(Math.random() * 100000),
    from: { id: opts.fromId, username: `u${opts.fromId}` },
    chat: { id: opts.chatId, type: 'private' },
    date: Math.floor(Date.now() / 1000),
    text: opts.text,
  };
  if (opts.replyTo) message.reply_to_message = { message_id: opts.replyTo };
  return new Request('https://example.com/api/telegram-shared-webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET },
    body: JSON.stringify({ update_id: Math.floor(Math.random() * 1000000), message }),
  });
}

/** Seed one visitor message (no Telegram anchor — as if the send failed)
 *  and return the chat_message id. */
async function seedVisitorMessage(siteId: string, text: string): Promise<string> {
  const sessionId = crypto.randomUUID();
  const visitorId = crypto.randomUUID();
  const msgId = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO visitors (id, site_id, display_name, first_seen, last_active) VALUES (?, ?, 'Rahim', ?, ?)`)
      .bind(visitorId, siteId, now, now),
    env.DB.prepare(`INSERT INTO sessions (id, site_id, visitor_id, page_url) VALUES (?, ?, ?, '/pricing')`)
      .bind(sessionId, siteId, visitorId),
    env.DB.prepare(
      `INSERT INTO chat_messages (id, site_id, session_id, role, text, telegram_message_id, delivery_status, created_at)
       VALUES (?, ?, ?, 'visitor', ?, NULL, 'sent', ?)`,
    ).bind(msgId, siteId, sessionId, text, now),
  ]);
  return msgId;
}

/** Seed one pending_notifications row for a chat message. */
async function seedOutboxRow(opts: {
  siteId: string; sessionId: string; chatMessageId: string; rowId?: string;
  attempts?: number; error?: string; memberChatId?: number | null; createdAt?: string;
}): Promise<string> {
  const id = opts.rowId ?? crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO pending_notifications (id, site_id, session_id, chat_message_id, attempts, next_attempt_at, last_error, member_chat_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id, opts.siteId, opts.sessionId, opts.chatMessageId,
      opts.attempts ?? 0, new Date(Date.now() - 60_000).toISOString(),
      opts.error ?? 'network error', opts.memberChatId ?? null,
      opts.createdAt ?? new Date().toISOString(),
    )
    .run();
  return id;
}

/** The sessionId behind a chat message. */
async function sessionIdOf(chatMessageId: string): Promise<string> {
  const r = await env.DB.prepare(`SELECT session_id FROM chat_messages WHERE id = ?`).bind(chatMessageId).first<{ session_id: string }>();
  return r!.session_id;
}

const getOutbox = (cookie: string, siteId: string) =>
  SELF.fetch(`https://example.com/admin/api/outbox?site_id=${siteId}`, { headers: { cookie } });

const replay = (cookie: string, siteId: string, rowId: string) =>
  SELF.fetch(`https://example.com/admin/api/outbox/${rowId}/replay?site_id=${siteId}`, { method: 'POST', headers: { cookie } });

const dismiss = (cookie: string, siteId: string, rowId: string) =>
  SELF.fetch(`https://example.com/admin/api/outbox/${rowId}/dismiss?site_id=${siteId}`, { method: 'POST', headers: { cookie } });

describe('Pass 7 — outbox visibility & one-click replay', () => {
  it('OB1: owner lists pending rows with reason, attempts, parked flag and target', async () => {
    const biz = await setupBusiness();
    const msg = await seedVisitorMessage(biz.siteId, 'hello, is anyone there?');
    const sess = await sessionIdOf(msg);
    await seedOutboxRow({ siteId: biz.siteId, sessionId: sess, chatMessageId: msg, attempts: 12, error: 'Forbidden: bot was blocked by the user' });

    const res = await getOutbox(biz.cookie, biz.siteId);
    expect(res.status).toBe(200);
    const b = (await res.json()) as {
      ok: boolean;
      counts: { total: number; parked: number; retrying: number };
      pending: Array<{ visitor_name: string; snippet: string; attempts: number; parked: boolean; last_error: string; target: string }>;
    };
    expect(b.ok).toBe(true);
    expect(b.counts).toEqual({ total: 1, parked: 1, retrying: 0 });
    expect(b.pending).toHaveLength(1);
    const row = b.pending[0]!;
    expect(row.visitor_name).toBe('Rahim');
    expect(row.snippet).toContain('hello');
    expect(row.attempts).toBe(12);
    expect(row.parked).toBe(true);
    expect(row.last_error).toBe('Forbidden: bot was blocked by the user');
    expect(row.target).toBe('owner'); // no member_chat_id on this row
  });

  it('OB2: owner-scoping — foreign site_id 404s; a foreign row id 404s', async () => {
    const a = await setupBusiness();
    const b2 = await setupBusiness({ owner: OWNER_B }); // second owner, second site
    const msg = await seedVisitorMessage(b2.siteId, 'hi');
    const sess = await sessionIdOf(msg);
    const rowId = await seedOutboxRow({ siteId: b2.siteId, sessionId: sess, chatMessageId: msg });

    // owner A naming owner B's site
    const r1 = await getOutbox(a.cookie, b2.siteId);
    expect(r1.status).toBe(404);
    // owner A replaying owner B's row through their OWN site id
    const r2 = await replay(a.cookie, a.siteId, rowId);
    expect(r2.status).toBe(404);
    const r3 = await dismiss(a.cookie, a.siteId, rowId);
    expect(r3.status).toBe(404);
    // the row is untouched
    const still = await env.DB.prepare(`SELECT attempts FROM pending_notifications WHERE id = ?`).bind(rowId).first<{ attempts: number }>();
    expect(still?.attempts).toBe(0);
  });

  it('OB3: member sessions get 403 member_forbidden (answer-only role)', async () => {
    const biz = await setupBusiness({ plan: 'premium' });
    // owner invites; MEMBER joins via the shared bot
    const inv = await SELF.fetch(`https://example.com/admin/api/team/invite?site_id=${biz.siteId}`, {
      method: 'POST', headers: { cookie: biz.cookie },
    });
    expect(inv.status).toBe(200);
    const code = ((await inv.json()) as { code: string }).code;
    await SELF.fetch(sharedUpdate({ fromId: MEMBER, chatId: MEMBER, text: `/start ${code}` }));
    // member opens the Mini App via initData → member session
    const init = await SELF.fetch('https://example.com/api/mini/initdata', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ init_data: await makeInitData({ id: MEMBER, username: `u${MEMBER}` }) }),
    });
    expect(init.status).toBe(200);
    const memberCookie = (init.headers.get('set-cookie') ?? '').split(';')[0]!;

    const r = await getOutbox(memberCookie, biz.siteId);
    expect(r.status).toBe(403);
    const body = (await r.json()) as { error: { code: string } };
    expect(body.error.code).toBe('member_forbidden');
  });

  it('OB4: replay of a parked row while the send still fails → retained, attempts+1, fresh reason', async () => {
    const biz = await setupBusiness();
    const msg = await seedVisitorMessage(biz.siteId, 'still need help');
    const sess = await sessionIdOf(msg);
    const rowId = await seedOutboxRow({ siteId: biz.siteId, sessionId: sess, chatMessageId: msg, attempts: 12, error: 'old error' });

    const res = await replay(biz.cookie, biz.siteId, rowId);
    expect(res.status).toBe(200);
    const b = (await res.json()) as { ok: boolean; delivered: boolean; error: string; parked: boolean };
    expect(b.ok).toBe(true);
    expect(b.delivered).toBe(false); // api.telegram.org unreachable in tests
    expect(b.parked).toBe(true);
    expect(b.error).not.toBe('old error'); // fresh reason surfaced
    expect(b.error).not.toBe('');

    const row = await env.DB.prepare(`SELECT attempts, last_error, next_attempt_at FROM pending_notifications WHERE id = ?`).bind(rowId).first<any>();
    expect(row?.attempts).toBe(13); // one more manual attempt, still parked
    expect(row?.next_attempt_at.startsWith('9999')).toBe(true); // stays parked
  });

  it('OB5: replay of a row whose message was deleted → cleared without a send, delivered:true', async () => {
    const biz = await setupBusiness();
    const msg = await seedVisitorMessage(biz.siteId, 'gone soon');
    const sess = await sessionIdOf(msg);
    const rowId = await seedOutboxRow({ siteId: biz.siteId, sessionId: sess, chatMessageId: msg, attempts: 5 });
    await env.DB.prepare(`DELETE FROM chat_messages WHERE id = ?`).bind(msg).run(); // cascade cleanup mid-flight

    const res = await replay(biz.cookie, biz.siteId, rowId);
    expect(res.status).toBe(200);
    const b = (await res.json()) as { delivered: boolean };
    expect(b.delivered).toBe(true);
    const row = await env.DB.prepare(`SELECT COUNT(*) AS c FROM pending_notifications WHERE id = ?`).bind(rowId).first<{ c: number }>();
    expect(row?.c).toBe(0);
  });

  it('OB6: replay of a member copy whose anchor already exists → cleared without sending', async () => {
    const biz = await setupBusiness({ plan: 'premium' });
    const inv = await SELF.fetch(`https://example.com/admin/api/team/invite?site_id=${biz.siteId}`, {
      method: 'POST', headers: { cookie: biz.cookie },
    });
    const code = ((await inv.json()) as { code: string }).code;
    await SELF.fetch(sharedUpdate({ fromId: MEMBER, chatId: MEMBER, text: `/start ${code}` }));

    const msg = await seedVisitorMessage(biz.siteId, 'team hello');
    const sess = await sessionIdOf(msg);
    // anchor already delivered inline (race the outbox wins in prod tests)
    await env.DB.prepare(
      `INSERT INTO message_anchors (chat_message_id, site_id, session_id, member_chat_id, telegram_message_id)
       VALUES (?, ?, ?, ?, ?)`,
    ).bind(msg, biz.siteId, sess, MEMBER, 4242).run();
    const rowId = await seedOutboxRow({ siteId: biz.siteId, sessionId: sess, chatMessageId: msg, memberChatId: MEMBER });

    const res = await replay(biz.cookie, biz.siteId, rowId);
    const b = (await res.json()) as { delivered: boolean };
    expect(b.delivered).toBe(true); // cleared — idempotent by construction
    const row = await env.DB.prepare(`SELECT COUNT(*) AS c FROM pending_notifications WHERE id = ?`).bind(rowId).first<{ c: number }>();
    expect(row?.c).toBe(0);
  });

  it('OB7: replay of a member copy for a REMOVED member → cleared, never sent', async () => {
    const biz = await setupBusiness({ plan: 'premium' });
    const inv = await SELF.fetch(`https://example.com/admin/api/team/invite?site_id=${biz.siteId}`, {
      method: 'POST', headers: { cookie: biz.cookie },
    });
    const code = ((await inv.json()) as { code: string }).code;
    await SELF.fetch(sharedUpdate({ fromId: MEMBER2, chatId: MEMBER2, text: `/start ${code}` }));
    const memberRow = await env.DB.prepare(`SELECT id FROM team_members WHERE site_id = ?`).bind(biz.siteId).first<{ id: string }>();

    const msg = await seedVisitorMessage(biz.siteId, 'member gone');
    const sess = await sessionIdOf(msg);
    const rowId = await seedOutboxRow({ siteId: biz.siteId, sessionId: sess, chatMessageId: msg, memberChatId: MEMBER2 });

    // owner removes the member, then replays the parked copy
    const rm = await SELF.fetch(`https://example.com/admin/api/team/${memberRow!.id}?site_id=${biz.siteId}`, {
      method: 'DELETE', headers: { cookie: biz.cookie },
    });
    expect(rm.status).toBe(200);

    const res = await replay(biz.cookie, biz.siteId, rowId);
    const b = (await res.json()) as { delivered: boolean };
    expect(b.delivered).toBe(true); // moot: membership re-verified at attempt time
    const row = await env.DB.prepare(`SELECT COUNT(*) AS c FROM pending_notifications WHERE id = ?`).bind(rowId).first<{ c: number }>();
    expect(row?.c).toBe(0);
    // and no anchor appeared (nothing was sent)
    const anchor = await env.DB.prepare(`SELECT COUNT(*) AS c FROM message_anchors WHERE chat_message_id = ?`).bind(msg).first<{ c: number }>();
    expect(anchor?.c).toBe(0);
  });

  it('OB8: replay on an unclaimed site (< 24 h) → stays pending, gentle cadence, NOT parked', async () => {
    // The reachable state: an authenticated owner (ownership sits on
    // owner_telegram_user_id, set at creation) whose site has no bot binding
    // yet — the wizard-before-Start case. Notifications park as
    // 'site unclaimed' until the owner presses Start.
    const biz = await setupBusiness();
    await env.DB.prepare(`UPDATE sites SET owner_chat_id = NULL WHERE id = ?`).bind(biz.siteId).run();
    const msg = await seedVisitorMessage(biz.siteId, 'anyone?');
    const sess = await sessionIdOf(msg);
    const rowId = await seedOutboxRow({ siteId: biz.siteId, sessionId: sess, chatMessageId: msg, attempts: 3 });

    const res = await replay(biz.cookie, biz.siteId, rowId);
    expect(res.status).toBe(200);
    const b = (await res.json()) as { delivered: boolean; error: string; parked: boolean };
    expect(b.delivered).toBe(false);
    expect(b.parked).toBe(false); // young row: still in the 24 h window
    expect(b.error).toBe('site unclaimed');

    const row = await env.DB.prepare(`SELECT attempts, last_error, next_attempt_at FROM pending_notifications WHERE id = ?`).bind(rowId).first<any>();
    expect(row?.attempts).toBe(3); // unclaimed ≠ a failed send attempt
    expect(row?.last_error).toBe('site unclaimed');
    expect(Date.parse(row?.next_attempt_at)).toBeGreaterThan(Date.now() - 1000); // ~5 min out, not parked '9999'
  });

  it('OB9: dismiss clears the row, 404s the second time, keeps the chat message', async () => {
    const biz = await setupBusiness();
    const msg = await seedVisitorMessage(biz.siteId, 'dismiss me');
    const sess = await sessionIdOf(msg);
    const rowId = await seedOutboxRow({ siteId: biz.siteId, sessionId: sess, chatMessageId: msg, attempts: 12, error: 'Forbidden' });

    const r1 = await dismiss(biz.cookie, biz.siteId, rowId);
    expect(r1.status).toBe(200);
    expect(((await r1.json()) as { dismissed: boolean }).dismissed).toBe(true);

    const r2 = await dismiss(biz.cookie, biz.siteId, rowId);
    expect(r2.status).toBe(404);

    const row = await env.DB.prepare(`SELECT COUNT(*) AS c FROM pending_notifications WHERE id = ?`).bind(rowId).first<{ c: number }>();
    expect(row?.c).toBe(0);
    // the visitor's message is durable — only the notification retry stops
    const message = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE id = ?`).bind(msg).first<{ c: number }>();
    expect(message?.c).toBe(1);
  });

  it('OB10: healthy site → zero counts, empty list (no false-alarm card)', async () => {
    const biz = await setupBusiness();
    const res = await getOutbox(biz.cookie, biz.siteId);
    expect(res.status).toBe(200);
    const b = (await res.json()) as { counts: { total: number; parked: number; retrying: number }; pending: unknown[] };
    expect(b.counts).toEqual({ total: 0, parked: 0, retrying: 0 });
    expect(b.pending).toEqual([]);
  });
});

/** Telegram's client-side initData computation, verbatim (same helper as
 *  initdata.test.ts; secret_key = HMAC-SHA256("WebAppData", bot_token)). */
async function makeInitData(user: { id: number; username?: string }): Promise<string> {
  const BOT_TOKEN = '123456:TEST-AUTH-BOT-TOKEN';
  const params: Record<string, string> = {
    auth_date: String(Math.floor(Date.now() / 1000)),
    query_id: `AAF${Math.random().toString(36).slice(2, 12)}`,
    user: JSON.stringify(user),
  };
  const enc = new TextEncoder();
  const secretKey = await crypto.subtle.importKey(
    'raw', enc.encode('WebAppData'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const secret = await crypto.subtle.sign('HMAC', secretKey, enc.encode(BOT_TOKEN));
  const hmacKey = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const checkString = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('\n');
  const hash = Array.from(
    new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, enc.encode(checkString))),
    (x) => x.toString(16).padStart(2, '0'),
  ).join('');
  return new URLSearchParams({ ...params, hash }).toString();
}
