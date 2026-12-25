// Shared-bot mode tests. The deployment bot (@standbyimbot) serves every
// tenant; chat id IS the tenant scope.
//   S1  /start <site_key> claims the site for that chat (is_shared=1)
//   S2  bare /start binds nothing
//   S3  reply from owner routes to the exact visitor session
//   S4  reply from ANOTHER chat never crosses tenants
//   S5  unknown site key → claim refused
//   S6  double-claim by a different chat → refused, ownership intact
//   S7  non-reply from owner inserts nothing

import { env, exports } from 'cloudflare:workers';
import { describe, it, expect, beforeEach } from 'vitest';

const SELF = (exports as unknown as { default: { fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response> } }).default;

const SHARED_KEY_A = 'sharedkeyaaaaaaaaaaaaaaaaa0';
const SHARED_KEY_B = 'sharedkeybbbbbbbbbbbbbbbbb0';
const SECRET = 'test-shared-secret';

beforeEach(async () => {
  // wipe + seed two shared sites (unclaimed)
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM chat_messages`),
    env.DB.prepare(`DELETE FROM sessions`),
    env.DB.prepare(`DELETE FROM visitors`),
    env.DB.prepare(`DELETE FROM pending_notifications`),
    env.DB.prepare(`DELETE FROM processed_updates`),
    env.DB.prepare(`DELETE FROM sites`),
    env.DB.prepare(`DELETE FROM site_configs`),
    env.DB.prepare(`DELETE FROM admin_users`),
    env.DB.prepare(`DELETE FROM owner_quotas`),
  ]);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO sites (id, site_key, domain, is_shared, is_active, created_at)
       VALUES ('siteA', ?, 'a.example', 1, 1, datetime('now'))`,
    ).bind(SHARED_KEY_A),
    env.DB.prepare(`INSERT INTO site_configs (site_id) VALUES ('siteA')`),
    env.DB.prepare(
      `INSERT INTO sites (id, site_key, domain, is_shared, is_active, created_at)
       VALUES ('siteB', ?, 'b.example', 1, 1, datetime('now'))`,
    ).bind(SHARED_KEY_B),
    env.DB.prepare(`INSERT INTO site_configs (site_id) VALUES ('siteB')`),
  ]);
});

function sharedUpdate(opts: {
  update_id: number;
  fromId: number;
  chatId: number;
  text: string;
  replyTo?: number;
}): Request {
  const message: Record<string, unknown> = {
    message_id: Math.floor(Math.random() * 100000),
    from: { id: opts.fromId, username: 'tester' },
    chat: { id: opts.chatId, type: 'private' },
    date: Math.floor(Date.now() / 1000),
    text: opts.text,
  };
  if (opts.replyTo) message.reply_to_message = { message_id: opts.replyTo };
  return new Request('https://example.com/api/telegram-shared-webhook', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'X-Telegram-Bot-Api-Secret-Token': SECRET,
    },
    body: JSON.stringify({ update_id: opts.update_id, message }),
  });
}

/** Seed a visitor message with a known anchor inside site X. */
async function seedVisitorMsg(siteId: string, anchor: number): Promise<string> {
  const sessionId = crypto.randomUUID();
  const visitorId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO visitors (id, site_id, display_name, first_seen, last_active) VALUES (?, ?, 'Visitor', ?, ?)`,
    ).bind(visitorId, siteId, new Date().toISOString(), new Date().toISOString()),
    env.DB.prepare(
      `INSERT INTO sessions (id, site_id, visitor_id, page_url) VALUES (?, ?, ?, '/x')`,
    ).bind(sessionId, siteId, visitorId),
    env.DB.prepare(
      `INSERT INTO chat_messages (id, site_id, session_id, role, text, telegram_message_id, delivery_status, created_at)
       VALUES (?, ?, ?, 'visitor', 'need help', ?, 'sent', ?)`,
    ).bind(crypto.randomUUID(), siteId, sessionId, anchor, new Date().toISOString()),
  ]);
  return sessionId;
}

describe('shared bot — claim flow', () => {
  it('S1: /start <site_key> claims the site for that chat', async () => {
    const res = await SELF.fetch(sharedUpdate({ update_id: 1, fromId: 500, chatId: 500, text: `/start ${SHARED_KEY_A}` }));
    expect(res.status).toBe(200);
    const site = await env.DB.prepare(`SELECT owner_chat_id, owner_telegram_user_id, is_shared FROM sites WHERE id = 'siteA'`).first<{
      owner_chat_id: number | null; owner_telegram_user_id: number | null; is_shared: number;
    }>();
    expect(site?.owner_chat_id).toBe(500);
    expect(site?.owner_telegram_user_id).toBe(500);
    expect(site?.is_shared).toBe(1);
  });

  it('S2: bare /start binds nothing', async () => {
    const res = await SELF.fetch(sharedUpdate({ update_id: 2, fromId: 501, chatId: 501, text: '/start' }));
    expect(res.status).toBe(200);
    const sites = await env.DB.prepare(`SELECT COUNT(*) AS c FROM sites WHERE owner_chat_id IS NOT NULL`).first<{ c: number }>();
    expect(sites?.c).toBe(0);
  });

  it('S5: unknown site key refused', async () => {
    const res = await SELF.fetch(sharedUpdate({ update_id: 3, fromId: 502, chatId: 502, text: '/start notarealsitekey0000000' }));
    expect(res.status).toBe(200);
    const sites = await env.DB.prepare(`SELECT COUNT(*) AS c FROM sites WHERE owner_chat_id IS NOT NULL`).first<{ c: number }>();
    expect(sites?.c).toBe(0);
  });

  it('S6: second chat cannot steal a claimed site', async () => {
    await SELF.fetch(sharedUpdate({ update_id: 4, fromId: 500, chatId: 500, text: `/start ${SHARED_KEY_A}` }));
    await SELF.fetch(sharedUpdate({ update_id: 5, fromId: 666, chatId: 666, text: `/start ${SHARED_KEY_A}` }));
    const site = await env.DB.prepare(`SELECT owner_chat_id FROM sites WHERE id = 'siteA'`).first<{ owner_chat_id: number }>();
    expect(site?.owner_chat_id).toBe(500);
  });
});

describe('shared bot — reply routing (R1)', () => {
  beforeEach(async () => {
    // owner 500 claims site A; owner 700 claims site B
    await SELF.fetch(sharedUpdate({ update_id: 10, fromId: 500, chatId: 500, text: `/start ${SHARED_KEY_A}` }));
    await SELF.fetch(sharedUpdate({ update_id: 11, fromId: 700, chatId: 700, text: `/start ${SHARED_KEY_B}` }));
  });

  it('S3: reply under anchor routes to the exact visitor session', async () => {
    const sessionId = await seedVisitorMsg('siteA', 9001);
    const res = await SELF.fetch(sharedUpdate({
      update_id: 12, fromId: 500, chatId: 500,
      text: 'here to help', replyTo: 9001,
    }));
    expect(res.status).toBe(200);
    const row = await env.DB.prepare(
      `SELECT session_id, role FROM chat_messages WHERE role = 'owner'`,
    ).first<{ session_id: string; role: string }>();
    expect(row?.session_id).toBe(sessionId);
    expect(row?.role).toBe('owner');
  });

  it('S4: anchor from ANOTHER tenant is invisible (no cross-tenant routing)', async () => {
    // site A (owner 500) holds anchor 9100; owner 700 tries to reply to it.
    await seedVisitorMsg('siteA', 9100);
    await SELF.fetch(sharedUpdate({
      update_id: 13, fromId: 700, chatId: 700,
      text: 'intruding reply', replyTo: 9100,
    }));
    const rows = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE role = 'owner'`).first<{ c: number }>();
    expect(rows?.c).toBe(0);
  });

  it('S7: non-reply from an owner inserts nothing (never broadcasts)', async () => {
    await seedVisitorMsg('siteA', 9200);
    await SELF.fetch(sharedUpdate({ update_id: 14, fromId: 500, chatId: 500, text: 'just talking' }));
    const rows = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE role = 'owner'`).first<{ c: number }>();
    expect(rows?.c).toBe(0);
  });

  it('S4b: wrong from-id under a claimed chat is ignored', async () => {
    await seedVisitorMsg('siteA', 9300);
    // chat 500 is claimed by user 500; user 999 speaks in "their" name
    await SELF.fetch(sharedUpdate({
      update_id: 15, fromId: 999, chatId: 500,
      text: 'spoofed reply', replyTo: 9300,
    }));
    const rows = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE role = 'owner'`).first<{ c: number }>();
    expect(rows?.c).toBe(0);
  });

  it('shared webhook rejects bad secret with 403', async () => {
    const req = new Request('https://example.com/api/telegram-shared-webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': 'WRONG' },
      body: JSON.stringify({ update_id: 99, message: { text: 'x', chat: { id: 1 } } }),
    });
    const res = await SELF.fetch(req);
    expect(res.status).toBe(403);
  });
});
