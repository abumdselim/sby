// Photo exchange tests (Pass 17) — the web chat can carry images both ways:
//   MD1  upload without a session cookie → 401 (capability = signed cookie)
//   MD2  upload with non-image bytes → 400 (magic-byte sniff, never headers)
//   MD3  upload over the 2 MB cap → 400
//   MD4  upload+serve round trip: bytes identical, sniffed content-type,
//        immutable cache header, KV metadata (w/h); unknown/bad ids → 404
//   MD5  chat send with media_id → D1 row carries media + dims (from KV
//        metadata), poll history returns the media ref, outbox row enqueued
//        (api.telegram.org unreachable in tests — the parked path)
//   MD6  outbox replay of a photo row → drain loads the bytes from KV and
//        attempts the multipart sendPhoto (network error, attempts+1)
//   MD7  owner photo reply (shared bot) → Telegram unreachable → graceful
//        degradation: caption arrives as text with 📷 prefix, media_id null
//   MD8  owner non-reply photo → NO message row (never broadcast), dedupe
//        keeps a redelivered photo update at exactly one attempt
//
// Test-env note (same as every suite): api.telegram.org is unreachable, so
// real sends fail with 'network error' — exactly the degradation/parked
// paths the photo feature must survive.

import { env, exports } from 'cloudflare:workers';
import { describe, it, expect, beforeEach } from 'vitest';

const SELF = (exports as unknown as { default: { fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response> } }).default;
const SECRET = 'test-shared-secret';

const OWNER = 700;
let ipOctet = 1;
const nextIp = (): string => `203.0.113.${ipOctet++ % 200 + 5}`;
const nextLoginIp = (): string => `198.51.100.${ipOctet++ % 200 + 5}`;

/** A valid 1×1 transparent PNG (signature-checked by the sniffer, and a real
 *  decodable image so any tooling that parses it stays happy). */
function png1x1(): Uint8Array {
  const b64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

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
    env.DB.prepare(`DELETE FROM media_assets`),
    env.DB.prepare(`DELETE FROM site_storage`),
    env.DB.prepare(`DELETE FROM report_jobs`),
    env.DB.prepare(`DELETE FROM chat_ratings`),
    env.DB.prepare(`DELETE FROM quota_notices`),
  ]);
});

/** Register a business, bind the owner on the shared bot. */
async function setupBusiness(): Promise<{ userId: string; siteId: string; siteKey: string; ownerCookie: string }> {
  const reg = await SELF.fetch('https://example.com/api/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextLoginIp() },
    body: JSON.stringify({ business_name: 'Media Biz', logo: null, email: null, phone: null, password: 'md-pass-123' }),
  });
  expect(reg.status).toBe(200);
  const regBody = (await reg.json()) as { ok: boolean; user_id: string; site_id: string };
  await SELF.fetch(sharedUpdate({ fromId: OWNER, chatId: OWNER, text: regBody.user_id }));
  const login = await SELF.fetch('https://example.com/api/mini/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextLoginIp() },
    body: JSON.stringify({ user_id: regBody.user_id, password: 'md-pass-123' }),
  });
  expect(login.status).toBe(200);
  const ownerCookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
  // Pass 22 fixture change: media exchange is premium-only now — the
  // business is flipped to premium right after binding. Every assertion in
  // this suite is unchanged; only the fixture plan moved.
  await env.DB.prepare(`UPDATE accounts SET plan = 'premium' WHERE site_id = ?`).bind(regBody.site_id).run();
  const site = await env.DB.prepare(`SELECT site_key FROM sites WHERE id = ?`).bind(regBody.site_id).first<{ site_key: string }>();
  return { userId: regBody.user_id, siteId: regBody.site_id, siteKey: site!.site_key, ownerCookie };
}

function sharedUpdate(opts: { fromId: number; chatId: number; text?: string; replyTo?: number; photo?: boolean; caption?: string }): Request {
  const message: Record<string, unknown> = {
    message_id: Math.floor(Math.random() * 100000),
    from: { id: opts.fromId, username: `u${opts.fromId}` },
    chat: { id: opts.chatId, type: 'private' },
    date: Math.floor(Date.now() / 1000),
  };
  if (opts.text) message.text = opts.text;
  if (opts.photo) {
    message.photo = [{ file_id: 'agg1', width: 90, height: 90 }, { file_id: 'agg2', width: 1280, height: 1280 }];
    if (opts.caption !== undefined) message.caption = opts.caption;
  }
  if (opts.replyTo) message.reply_to_message = { message_id: opts.replyTo };
  return new Request('https://example.com/api/telegram-shared-webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET },
    body: JSON.stringify({ update_id: Math.floor(Math.random() * 1000000), message }),
  });
}

/** A visitor session: bootstrap sets the signed session cookie. */
async function visitorCookie(siteKey: string): Promise<string> {
  const boot = await SELF.fetch(`https://example.com/api/chat/bootstrap?site_key=${encodeURIComponent(siteKey)}`, {
    headers: { 'cf-connecting-ip': nextIp() },
  });
  expect(boot.status).toBe(200);
  const raw = boot.headers.get('set-cookie') ?? '';
  return raw.split(';')[0]!;
}

describe('MD — photo exchange: upload & serve', () => {
  it('MD1 rejects an upload without a session cookie', async () => {
    const biz = await setupBusiness();
    const res = await SELF.fetch(`https://example.com/api/chat/media?site_key=${biz.siteKey}`, {
      method: 'POST',
      headers: { 'content-type': 'image/png', 'cf-connecting-ip': nextIp() },
      body: png1x1(),
    });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('unauthorized');
  });

  it('MD2 rejects non-image bytes (magic-byte sniff, not headers)', async () => {
    const biz = await setupBusiness();
    const cookie = await visitorCookie(biz.siteKey);
    const res = await SELF.fetch(`https://example.com/api/chat/media?site_key=${biz.siteKey}`, {
      method: 'POST',
      headers: { 'content-type': 'image/png', cookie, 'cf-connecting-ip': nextIp() },
      body: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 1, 2, 3, 4, 5, 6, 7]), // %PDF…
    });
    expect(res.status).toBe(400);
  });

  it('MD3 rejects an upload over the 2 MB cap', async () => {
    const biz = await setupBusiness();
    const cookie = await visitorCookie(biz.siteKey);
    const res = await SELF.fetch(`https://example.com/api/chat/media?site_key=${biz.siteKey}`, {
      method: 'POST',
      headers: { 'content-type': 'image/jpeg', cookie, 'cf-connecting-ip': nextIp() },
      body: new Uint8Array(2 * 1024 * 1024 + 1),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain('too large');
  });

  it('MD4 upload → serve round trip (bytes, type, cache, metadata, 404s)', async () => {
    const biz = await setupBusiness();
    const cookie = await visitorCookie(biz.siteKey);
    const up = await SELF.fetch(`https://example.com/api/chat/media?site_key=${biz.siteKey}&w=640&h=480`, {
      method: 'POST',
      headers: { 'content-type': 'image/png', cookie, 'cf-connecting-ip': nextIp() },
      body: png1x1(),
    });
    expect(up.status).toBe(200);
    const body = (await up.json()) as { ok: boolean; media_id: string; w: number; h: number };
    expect(body.ok).toBe(true);
    expect(body.media_id).toMatch(/^[0-9a-f]{32}$/);
    expect(body.w).toBe(640);
    expect(body.h).toBe(480);

    // Pass 23: bytes live in R2 (media_assets is the ledger); the KV copy is
    // gone for new media. The D1 row carries the sniffed type + dimensions.
    const ledger = await env.DB.prepare(
      `SELECT site_id, kind, mime, bytes, w, h, storage, r2_key FROM media_assets WHERE id = ?`,
    ).bind(body.media_id).first<{ site_id: string; kind: string; mime: string; bytes: number; w: number; h: number; storage: string; r2_key: string | null }>();
    expect(ledger).toMatchObject({ site_id: biz.siteId, kind: 'photo', mime: 'image/png', w: 640, h: 480, storage: 'r2' });
    expect(ledger!.r2_key).toContain(`site/${biz.siteId}/`);
    expect((await env.CACHE.getWithMetadata(`media:${body.media_id}`, 'arrayBuffer')).value).toBeNull(); // zero KV writes
    const obj = await env.MEDIA_BUCKET.get(ledger!.r2_key!);
    expect(obj).not.toBeNull();
    expect(obj!.customMetadata).toMatchObject({ kind: 'photo', mime: 'image/png', site_id: biz.siteId });

    // Serve: same bytes, sniffed content-type, immutable cache.
    const get = await SELF.fetch(`https://example.com/api/media/${body.media_id}`);
    expect(get.status).toBe(200);
    expect(get.headers.get('content-type')).toBe('image/png');
    expect(get.headers.get('cache-control')).toContain('immutable');
    const served = new Uint8Array(await get.arrayBuffer());
    expect(served).toEqual(png1x1());

    // Unknown and malformed ids → 404.
    expect((await SELF.fetch(`https://example.com/api/media/${'0'.repeat(32)}`)).status).toBe(404);
    expect((await SELF.fetch('https://example.com/api/media/not-a-valid-id')).status).toBe(404);
  });
});

describe('MD — photo exchange: chat + outbox + telegram receive', () => {
  it('MD5 chat send with media_id → row + dims + history media ref + outbox row', async () => {
    const biz = await setupBusiness();
    const cookie = await visitorCookie(biz.siteKey);
    const up = await SELF.fetch(`https://example.com/api/chat/media?site_key=${biz.siteKey}&w=800&h=600`, {
      method: 'POST',
      headers: { 'content-type': 'image/png', cookie, 'cf-connecting-ip': nextIp() },
      body: png1x1(),
    });
    const { media_id } = (await up.json()) as { media_id: string };

    const send = await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, 'cf-connecting-ip': nextIp() },
      body: JSON.stringify({ site_key: biz.siteKey, client_message_id: 'cm-md5', text: 'check this out', media_id }),
    });
    expect(send.status).toBe(200);
    const sent = (await send.json()) as { ok: boolean; delivered: boolean; message_id: string };
    expect(sent.ok).toBe(true);
    expect(sent.delivered).toBe(false); // api.telegram.org unreachable in tests

    const row = await env.DB.prepare(
      `SELECT media_id, media_w, media_h, role, text FROM chat_messages WHERE id = ?`,
    ).bind(sent.message_id).first<{ media_id: string; media_w: number; media_h: number; role: string; text: string }>();
    expect(row!.media_id).toBe(media_id);
    expect(row!.media_w).toBe(800);
    expect(row!.media_h).toBe(600);
    expect(row!.text).toBe('check this out');

    // Poll history carries the media ref for the widget.
    const poll = await SELF.fetch(`https://example.com/api/chat/poll?site_key=${biz.siteKey}&after=`, {
      headers: { cookie },
    });
    const polled = (await poll.json()) as { messages: Array<{ media: { id: string; w: number; h: number } | null; text: string }> };
    expect(polled.messages.some((m) => m.media && m.media.id === media_id && m.media.w === 800)).toBe(true);

    // Delivered:false on Telegram → the outbox reconciles (parked path).
    const ob = await env.DB.prepare(
      `SELECT chat_message_id FROM pending_notifications WHERE site_id = ?`,
    ).bind(biz.siteId).first<{ chat_message_id: string }>();
    expect(ob!.chat_message_id).toBe(sent.message_id);
  });

  it('MD6 outbox replay of a photo row → loads bytes from KV, attempts multipart sendPhoto', async () => {
    const biz = await setupBusiness();
    const cookie = await visitorCookie(biz.siteKey);
    const up = await SELF.fetch(`https://example.com/api/chat/media?site_key=${biz.siteKey}`, {
      method: 'POST',
      headers: { 'content-type': 'image/png', cookie, 'cf-connecting-ip': nextIp() },
      body: png1x1(),
    });
    const { media_id } = (await up.json()) as { media_id: string };
    const send = await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, 'cf-connecting-ip': nextIp() },
      body: JSON.stringify({ site_key: biz.siteKey, client_message_id: 'cm-md6', text: '', media_id }),
    });
    const sent = (await send.json()) as { message_id: string };

    const ob = await env.DB.prepare(`SELECT id, attempts FROM pending_notifications WHERE chat_message_id = ?`)
      .bind(sent.message_id).first<{ id: string; attempts: number }>();
    expect(ob).not.toBeNull();

    const replay = await SELF.fetch(`https://example.com/admin/api/outbox/${ob!.id}/replay?site_id=${biz.siteId}`, {
      method: 'POST',
      headers: { cookie: biz.ownerCookie },
    });
    expect(replay.status).toBe(200);
    const rb = (await replay.json()) as { delivered: boolean };
    expect(rb.delivered).toBe(false); // network error on the multipart sendPhoto

    const row = await env.DB.prepare(`SELECT attempts, last_error FROM pending_notifications WHERE id = ?`)
      .bind(ob!.id).first<{ attempts: number; last_error: string | null }>();
    expect(row!.attempts).toBe(1); // the KV load + multipart attempt really ran
    expect(row!.last_error).not.toBeNull();
  });

  it('MD7 owner photo reply (shared bot) → caption degrades to 📷 text when Telegram is unreachable', async () => {
    const biz = await setupBusiness();
    // Seed a visitor message with a live anchor, like the notification card would have.
    const sessionId = crypto.randomUUID();
    const visitorId = crypto.randomUUID();
    const msgId = crypto.randomUUID();
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO visitors (id, site_id, display_name, first_seen, last_active) VALUES (?, ?, 'Rahim', ?, ?)`)
        .bind(visitorId, biz.siteId, now, now),
      env.DB.prepare(`INSERT INTO sessions (id, site_id, visitor_id, page_url) VALUES (?, ?, ?, '/products')`)
        .bind(sessionId, biz.siteId, visitorId),
      env.DB.prepare(
        `INSERT INTO chat_messages (id, site_id, session_id, role, text, telegram_message_id, delivery_status, created_at)
         VALUES (?, ?, ?, 'visitor', 'How much is shipping?', 4242, 'sent', ?)`,
      ).bind(msgId, biz.siteId, sessionId, now),
    ]);

    const res = await SELF.fetch(sharedUpdate({ fromId: OWNER, chatId: OWNER, photo: true, caption: 'Here is the price list', replyTo: 4242 }));
    expect(res.status).toBe(200);

    const row = await env.DB.prepare(
      `SELECT role, text, media_id, via_member FROM chat_messages WHERE session_id = ? AND role = 'owner'`,
    ).bind(sessionId).first<{ role: string; text: string; media_id: string | null; via_member: string | null }>();
    expect(row).not.toBeNull();
    expect(row!.role).toBe('owner');
    expect(row!.text).toBe('📷 Here is the price list');
    expect(row!.media_id).toBeNull(); // getFile/download failed — words survive
    // The photo reply proves the thread was read.
    const visitor = await env.DB.prepare(`SELECT delivery_status FROM chat_messages WHERE id = ?`).bind(msgId).first<{ delivery_status: string }>();
    expect(visitor!.delivery_status).toBe('read');
  });

  it('MD8 owner non-reply photo → no message row; redelivery is deduped', async () => {
    const biz = await setupBusiness();
    const updateId = 990001;
    const message: Record<string, unknown> = {
      message_id: 555,
      from: { id: OWNER, username: 'u700' },
      chat: { id: OWNER, type: 'private' },
      date: Math.floor(Date.now() / 1000),
      photo: [{ file_id: 'agg9', width: 100, height: 100 }],
      caption: 'random picture',
    };
    const req = () =>
      new Request('https://example.com/api/telegram-shared-webhook', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET },
        body: JSON.stringify({ update_id: updateId, message }),
      });
    const first = await SELF.fetch(req());
    expect(first.status).toBe(200);
    const again = await SELF.fetch(req());
    expect(again.status).toBe(200);

    const count = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE site_id = ?`)
      .bind(biz.siteId).first<{ c: number }>();
    expect(count!.c).toBe(0); // never broadcast
    const seen = await env.DB.prepare(`SELECT COUNT(*) AS c FROM processed_updates WHERE site_id = ?`)
      .bind(`shared:${OWNER}`).first<{ c: number }>();
    expect(seen!.c).toBe(1); // redelivery deduped
  });
});
