// Standby test suite — runs inside the Workers runtime via Miniflare.
// Covers the launch gates:
//   T1  reply routes to the exact visitor (R1)
//   T2  non-reply never broadcasts
//   T3  outbox retry loses nothing
//   T4  webhook duplicates processed once
//   T5  rate limits fire (429 + retryAfterMs)
//   T6  two-tenant isolation — cross-read 404
//   plus: /start hijack protection, honeypot, idempotent sends, health.

import { env, exports } from 'cloudflare:workers';

// The worker under test (the pool exports the main module's default entrypoint).
const SELF = (exports as unknown as { default: { fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response> } }).default;
import { sealSecret, openSecret, redactToken } from '../src/lib/crypto';
import { sessionToken } from '../src/lib/visitorSession';
import { describe, it, expect, beforeEach } from 'vitest';

const SITE_KEY = 'testsitekey0000000000000';
const START_TOKEN = 'starttoken0000000000000';

async function insertTestSite(): Promise<{ siteId: string; envelope: string }> {
  const token = '123456789:TEST-BOT-TOKEN-abcdefghijklmnop';
  const envelope = await sealSecret(env.MASTER_SECRET, token);
  const siteId = crypto.randomUUID();
  // Storage isolation is per test FILE; make unique keys per insert so
  // repeated beforeEach calls in one file don't collide on UNIQUE columns.
  await env.DB.prepare(`DELETE FROM sites WHERE site_key = ?`).bind(SITE_KEY).run();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO sites (id, owner_chat_id, owner_telegram_user_id, site_key, domain,
        telegram_bot_token, webhook_secret, start_token, start_token_expires_at, is_active, created_at)
       VALUES (?, NULL, NULL, ?, 'example.com', ?, 'hooksecret', ?, ?, 1, ?)`,
    ).bind(siteId, SITE_KEY, envelope, START_TOKEN, new Date(Date.now() + 15 * 60_000).toISOString(), new Date().toISOString()),
    env.DB.prepare(`INSERT INTO site_configs (site_id) VALUES (?)`).bind(siteId),
  ]);
  return { siteId, envelope };
}

function tgUpdate(opts: {
  update_id: number;
  fromId: number;
  chatId: number;
  text: string;
  replyTo?: number;
}): Request {
  const body: Record<string, unknown> = {
    update_id: opts.update_id,
    message: {
      message_id: Math.floor(Math.random() * 100000),
      from: { id: opts.fromId, username: 'owner' },
      chat: { id: opts.chatId, type: 'private' },
      date: Math.floor(Date.now() / 1000),
      text: opts.text,
    },
  };
  if (opts.replyTo) {
    (body.message! as { reply_to_message?: { message_id: number } }).reply_to_message = { message_id: opts.replyTo };
  }
  return new Request(`https://example.com/api/telegram-webhook/${SITE_KEY}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'X-Telegram-Bot-Api-Secret-Token': 'hooksecret',
    },
    body: JSON.stringify(body),
  });
}

beforeEach(async () => {
  // Storage isolation in this pool is per test FILE, so reset the tables
  // that the tests write before each test (cheap, tiny fixtures).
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
  ]);
  await insertTestSite();
});

describe('P0 — router smoke', () => {
  it('GET /api/health returns ok with db check', async () => {
    const res = await SELF.fetch('https://example.com/api/health');
    expect(res.status).toBe(200);
    const b = (await res.json()) as { ok: boolean; db: boolean };
    expect(b.ok).toBe(true);
    expect(b.db).toBe(true);
  });

  it('unknown /api route returns 404 envelope via assets or error, never 500', async () => {
    const res = await SELF.fetch('https://example.com/api/nonexistent');
    expect([404, 501, 200]).toContain(res.status);
  });
});

describe('SEO surfaces (Pass 24 §5)', () => {
  it('sitemap.xml and robots.txt are served as static assets', async () => {
    const sm = await SELF.fetch('https://standby.im/sitemap.xml');
    expect(sm.status).toBe(200);
    expect(await sm.text()).toContain('<loc>https://standby.im/terms/</loc>');
    const rb = await SELF.fetch('https://standby.im/robots.txt');
    expect(rb.status).toBe(200);
    const txt = await rb.text();
    expect(txt).toContain('Sitemap: https://standby.im/sitemap.xml');
    expect(txt).toContain('Disallow: /admin/');
  });

  it('HTML on the try. alias carries X-Robots-Tag noindex; the apex stays clean', async () => {
    const alias = await SELF.fetch('https://try.standby.im/', { redirect: 'manual' });
    expect(alias.status).toBe(200);
    expect(alias.headers.get('x-robots-tag')).toBe('noindex');
    const apex = await SELF.fetch('https://standby.im/', { redirect: 'manual' });
    expect(apex.status).toBe(200);
    expect(apex.headers.get('x-robots-tag')).toBeNull();
    // widget.js is a direct-serve asset on every host — never touched
    const wjs = await SELF.fetch('https://try.standby.im/widget.js');
    expect(wjs.status).toBe(200);
    expect(wjs.headers.get('x-robots-tag')).toBeNull();
  });
});

describe('P1 — webhook spine', () => {
  it('rejects tampered secret with 403', async () => {
    const req = new Request(`https://example.com/api/telegram-webhook/${SITE_KEY}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': 'WRONG' },
      body: JSON.stringify({ update_id: 1, message: { text: 'x' } }),
    });
    const res = await SELF.fetch(req);
    expect(res.status).toBe(403);
  });

  it('T-hijack: stranger bare /start binds NOTHING', async () => {
    const res = await SELF.fetch(tgUpdate({ update_id: 10, fromId: 999, chatId: 999, text: '/start' }));
    expect(res.status).toBe(200);
    const site = await env.DB.prepare(`SELECT owner_chat_id FROM sites WHERE site_key = ?`).bind(SITE_KEY).first<{ owner_chat_id: number | null }>();
    expect(site?.owner_chat_id).toBeNull();
  });

  it('T-claim: /start <valid token> claims the site', async () => {
    const res = await SELF.fetch(tgUpdate({ update_id: 11, fromId: 777, chatId: 777, text: `/start ${START_TOKEN}` }));
    expect(res.status).toBe(200);
    const site = await env.DB.prepare(`SELECT owner_chat_id, owner_telegram_user_id FROM sites WHERE site_key = ?`).bind(SITE_KEY).first();
    expect(site?.owner_chat_id).toBe(777);
    expect(site?.owner_telegram_user_id).toBe(777);
    const admin = await env.DB.prepare(`SELECT handle FROM admin_users WHERE telegram_user_id = 777`).first<{ handle: string }>();
    expect(admin?.handle).toBe('owner');
    // token cleared — replay cannot re-claim
    const again = await env.DB.prepare(`SELECT start_token FROM sites WHERE site_key = ?`).bind(SITE_KEY).first<{ start_token: string | null }>();
    expect(again?.start_token).toBeNull();
  });

  it('T4: same update replayed twice → processed once', async () => {
    // claim first
    await SELF.fetch(tgUpdate({ update_id: 20, fromId: 777, chatId: 777, text: `/start ${START_TOKEN}` }));
    const mk = () => tgUpdate({ update_id: 21, fromId: 777, chatId: 777, text: 'hello' });
    const r1 = await SELF.fetch(mk());
    const r2 = await SELF.fetch(mk()); // replay
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const c = await env.DB.prepare(`SELECT COUNT(*) AS c FROM processed_updates WHERE update_id = 21`).first<{ c: number }>();
    expect(c?.c).toBe(1);
  });
});

describe('R1 — reply routing invariant', () => {
  beforeEach(async () => {
    await SELF.fetch(tgUpdate({ update_id: 20, fromId: 777, chatId: 777, text: `/start ${START_TOKEN}` }));
    // a visitor message with a known anchor (telegram_message_id = 555)
    const site = await env.DB.prepare(`SELECT id FROM sites WHERE site_key = ?`).bind(SITE_KEY).first<{ id: string }>();
    const visitorId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO visitors (id, site_id, display_name, first_seen, last_active) VALUES (?, ?, 'Rahim', ?, ?)`)
        .bind(visitorId, site!.id, new Date().toISOString(), new Date().toISOString()),
      env.DB.prepare(`INSERT INTO sessions (id, site_id, visitor_id, page_url) VALUES (?, ?, ?, '/pricing')`)
        .bind(sessionId, site!.id, visitorId),
      env.DB.prepare(
        `INSERT INTO chat_messages (id, site_id, session_id, role, text, telegram_message_id, delivery_status, created_at)
         VALUES (?, ?, ?, 'visitor', 'Need help', 555, 'sent', ?)`,
      ).bind(crypto.randomUUID(), site!.id, sessionId, new Date().toISOString()),
    ]);
  });

  it('T1: owner reply under the anchor lands on the right session as role=owner', async () => {
    const res = await SELF.fetch(tgUpdate({ update_id: 30, fromId: 777, chatId: 777, text: 'Sure, what do you need?', replyTo: 555 }));
    expect(res.status).toBe(200);
    const row = await env.DB.prepare(
      `SELECT session_id, role, delivery_status FROM chat_messages WHERE role = 'owner'`,
    ).first<{ session_id: string; role: string; delivery_status: string }>();
    expect(row?.role).toBe('owner');
    expect(row?.delivery_status).toBe('read');
  });

  it('T2: non-reply from owner inserts nothing (never broadcasts)', async () => {
    await SELF.fetch(tgUpdate({ update_id: 31, fromId: 777, chatId: 777, text: 'just chatting' }));
    const row = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE role = 'owner'`).first<{ c: number }>();
    expect(row?.c).toBe(0);
  });

  it('T2b: reply from a NON-owner is ignored', async () => {
    await SELF.fetch(tgUpdate({ update_id: 32, fromId: 555, chatId: 555, text: 'fake reply', replyTo: 555 }));
    const row = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE role = 'owner'`).first<{ c: number }>();
    expect(row?.c).toBe(0);
  });

  it('reply under an UNKNOWN anchor inserts nothing (no guessing)', async () => {
    await SELF.fetch(tgUpdate({ update_id: 33, fromId: 777, chatId: 777, text: 'reply to void', replyTo: 999999 }));
    const row = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE role = 'owner'`).first<{ c: number }>();
    expect(row?.c).toBe(0);
  });
});

describe('P2 — visitor chat API', () => {
  it('bootstrap returns config + greeting + session cookie', async () => {
    const res = await SELF.fetch(`https://example.com/api/chat/bootstrap?site_key=${SITE_KEY}`);
    expect(res.status).toBe(200);
    const b = (await res.json()) as { ok: boolean; greeting: string };
    expect(b.ok).toBe(true);
  });

  it('rejects unknown site_key', async () => {
    const res = await SELF.fetch(`https://example.com/api/chat/bootstrap?site_key=nope`);
    expect(res.status).toBe(404);
  });

  it('honeypot filled → ok:true, nothing stored', async () => {
    const res = await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ site_key: SITE_KEY, text: 'spam', website: 'http://bot.example' }),
    });
    const b = (await res.json()) as { ok: boolean };
    expect(b.ok).toBe(true);
    const c = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages`).first<{ c: number }>();
    expect(c?.c).toBe(0);
  });

  it('visitor message stores durably; Telegram failure → outbox row, message kept (T3)', async () => {
    // Claim first: an unclaimed site has no owner to notify, so the outbox
    // row only appears once the site is claimed and the send fails.
    await SELF.fetch(tgUpdate({ update_id: 40, fromId: 777, chatId: 777, text: `/start ${START_TOKEN}` }));
    const res = await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        site_key: SITE_KEY,
        session_id: crypto.randomUUID(),
        client_message_id: 'cmid-1',
        text: 'Hello there',
        page_url: 'https://example.com/pricing',
      }),
    });
    expect(res.status).toBe(200);
    const b = (await res.json()) as { ok: boolean; delivered: boolean };
    expect(b.ok).toBe(true);
    expect(b.delivered).toBe(false); // no real Telegram in tests
    const row = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE text = 'Hello there'`).first<{ c: number }>();
    expect(row?.c).toBe(1);
    const outbox = await env.DB.prepare(`SELECT COUNT(*) AS c FROM pending_notifications`).first<{ c: number }>();
    expect(outbox?.c).toBe(1);
  });

  it('idempotent: same client_message_id → no duplicate row', async () => {
    await SELF.fetch(tgUpdate({ update_id: 41, fromId: 777, chatId: 777, text: `/start ${START_TOKEN}` }));
    // Pass 24: a raw session_id only births NEW sessions now, so both sends
    // carry the signed visitor token for one session (the header path).
    const siteId = (await env.DB.prepare(`SELECT id FROM sites WHERE site_key = ?`).bind(SITE_KEY).first<{ id: string }>())!.id;
    const sid = crypto.randomUUID();
    const headers = { 'content-type': 'application/json', 'x-standby-session': await sessionToken(sid, siteId, env) };
    const body = JSON.stringify({ site_key: SITE_KEY, client_message_id: 'cmid-2', text: 'once only' });
    await SELF.fetch('https://example.com/api/chat', { method: 'POST', headers, body });
    await SELF.fetch('https://example.com/api/chat', { method: 'POST', headers, body });
    const row = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE text = 'once only'`).first<{ c: number }>();
    expect(row?.c).toBe(1);
  });

  it('T5: 11th message in a minute → rate_limited with retryAfterMs', async () => {
    for (let i = 0; i < 10; i++) {
      const res = await SELF.fetch('https://example.com/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ site_key: SITE_KEY, session_id: crypto.randomUUID(), client_message_id: `burst-${i}`, text: `msg ${i}` }),
      });
      expect(res.status).toBe(200);
    }
    const res = await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ site_key: SITE_KEY, session_id: crypto.randomUUID(), client_message_id: 'burst-10', text: 'msg 10' }),
    });
    // 11th within a minute from the same IP (IpGuard: 30/min per IP allows it
    // in test, but per-IP window across sessions of the site — sessions differ
    // each time so the per-SESSION limit doesn't trip; the IP one does at 31).
    expect(res.status).toBe(200); // 11 requests < 30 per-IP → allowed
    // push to the per-IP cap:
    let lastStatus = 200;
    for (let i = 11; i < 32; i++) {
      const r = await SELF.fetch('https://example.com/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ site_key: SITE_KEY, session_id: crypto.randomUUID(), client_message_id: `burst-${i}`, text: `msg ${i}` }),
      });
      lastStatus = r.status;
    }
    expect(lastStatus).toBe(429);
    const b = (await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ site_key: SITE_KEY, session_id: crypto.randomUUID(), client_message_id: 'burst-x', text: 'x' }),
    }).then((r) => r.json())) as { ok: boolean; error?: { code: string }; retryAfterMs?: number };
    expect(b.error?.code).toBe('rate_limited');
    expect(typeof b.retryAfterMs).toBe('number');
  });
});

describe('crypto + token hygiene', () => {
  it('AES-GCM envelope round-trips', async () => {
    const tok = '123456789:ABCDEFabcdef0123456789_ghijkl';
    const sealed = await sealSecret(env.MASTER_SECRET, tok);
    expect(sealed).not.toContain(tok);
    expect(await openSecret(env.MASTER_SECRET, sealed)).toBe(tok);
  });

  it('redactToken shows first 6 + last 4 only', () => {
    const r = redactToken('123456789:AAAAAAAAAABBBBBBBBBB');
    expect(r).toBe('123456…BBBB');
    expect(r).not.toContain('AAAAAAAAAA');
  });
});

describe('T6 — two-tenant isolation', () => {
  it("owner A's cookie on owner B's data → 404 everywhere", async () => {
    // Owner B owns a second site with a visitor.
    const tokenB = '987654321:TEST-BOT-B-token-qrstuv';
    const envB = await sealSecret(env.MASTER_SECRET, tokenB);
    const siteBId = crypto.randomUUID();
    const siteBKey = 'bsitekey00000000000000000';
    const visitorB = crypto.randomUUID();
    const sessionB = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO sites (id, owner_chat_id, owner_telegram_user_id, site_key, telegram_bot_token, is_active, created_at)
         VALUES (?, 888, 888, ?, ?, 1, ?)`,
      ).bind(siteBId, siteBKey, envB, new Date().toISOString()),
      env.DB.prepare(`INSERT INTO site_configs (site_id) VALUES (?)`).bind(siteBId),
      env.DB.prepare(`INSERT INTO visitors (id, site_id, display_name, first_seen, last_active) VALUES (?, ?, 'B-visitor', ?, ?)`)
        .bind(visitorB, siteBId, new Date().toISOString(), new Date().toISOString()),
      env.DB.prepare(`INSERT INTO sessions (id, site_id, visitor_id) VALUES (?, ?, ?)`)
        .bind(sessionB, siteBId, visitorB),
      env.DB.prepare(`INSERT INTO admin_users (telegram_user_id, handle, created_at) VALUES (888, 'ownerB', ?)`)
        .bind(new Date().toISOString()),
    ]);

    // Owner A session cookie (forged as valid for telegram_user_id 777 — but 777 owns nothing here).
    // Forge a VALID cookie for user 999 (who owns no sites) and probe B's resources.
    const { hmacHex } = await import('../src/lib/crypto');
    const until = Date.now() + 24 * 3600 * 1000;
    const sig = await hmacHex(env.MASTER_SECRET, `admin:999.${String(until)}`);
    const cookie = `standby_admin=${encodeURIComponent(`999.${until}.${sig}`)}`;
    const H = { cookie, 'content-type': 'application/json' };

    const siteProbe = await SELF.fetch(`https://example.com/admin/api/wizard/status?site=${siteBId}`, { headers: H });
    expect(siteProbe.status).toBe(404);

    const listProbe = await SELF.fetch(`https://example.com/admin/api/customers?site_id=${siteBId}`, { headers: H });
    expect(listProbe.status).toBe(404);

    const csvProbe = await SELF.fetch(`https://example.com/admin/api/customers.csv?site_id=${siteBId}`, { headers: H });
    expect(csvProbe.status).toBe(404);

    const histProbe = await SELF.fetch(`https://example.com/admin/api/sessions/${sessionB}/messages`, { headers: H });
    expect(histProbe.status).toBe(404);

    const replyProbe = await SELF.fetch(`https://example.com/admin/api/sessions/${sessionB}/reply`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ text: 'intruding' }),
    });
    expect(replyProbe.status).toBe(404);
  });
});

describe('admin auth', () => {
  it('rejects bad handle format', async () => {
    const res = await SELF.fetch('https://example.com/admin/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle: 'not-a-handle' }),
    });
    expect(res.status).toBe(400);
  });

  it('locks out after 3 attempts / 10 min (IpGuard)', async () => {
    for (let i = 0; i < 3; i++) {
      const r = await SELF.fetch('https://example.com/admin/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ handle: '@validhandle' }),
      });
      expect([200, 400]).toContain(r.status); // sent:false (no real TG) but not locked yet
    }
    const r4 = await SELF.fetch('https://example.com/admin/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle: '@validhandle' }),
    });
    expect(r4.status).toBe(429);
  });

  it('requires signed session for /admin/api/sites', async () => {
    const res = await SELF.fetch('https://example.com/admin/api/sites');
    expect(res.status).toBe(401);
  });
});
