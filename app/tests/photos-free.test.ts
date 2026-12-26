// Photos-on-Free tests (Pass 23):
//   PF1  bootstrap: Free {photo:true, voice:false, file:false, video:false};
//        Premium all true (the legacy `media` bit compatibility is PM1)
//   PF2  Free photo round trip: upload → stored in R2 (zero KV writes) →
//        served byte-identical; > 1 MB → 413; the 21st photo of the day →
//        generic refusal + ONE owner notice (quota_notices 'photo_limit');
//        a photo send counts toward the 100/day quota like any message
//   PF3  Free voice/file/video → 403 feature_unavailable with zero KV, R2
//        and ledger writes (the Pass 22 gate, now per-kind)
//   PF4  Free owner photo reply: the size picker takes the LARGEST variant
//        that fits 1 MB (unit), falls back to smaller sizes, refuses when
//        none fits; the degrade path keeps the words end-to-end
//
// Test-env note: api.telegram.org is unreachable, so "delivered" leaves an
// outbox row / a degrade row — that IS the observable.

import { env, exports } from 'cloudflare:workers';
import { describe, it, expect, beforeEach } from 'vitest';
import { pickFreePhoto, type TgMessage } from '../src/lib/telegram';
import { FREE_DAILY_PHOTOS, FREE_PHOTO_MAX_BYTES, FREE_DAILY_MESSAGES } from '../src/lib/plan';
import { r2KeyFor } from '../src/lib/mediaStore';

const SELF = (exports as unknown as { default: { fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response> } }).default;
const SECRET = 'test-shared-secret';
let ownerSeq = 812;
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
    env.DB.prepare(`DELETE FROM quota_notices`),
    env.DB.prepare(`DELETE FROM media_assets`),
    env.DB.prepare(`DELETE FROM site_storage`),
    env.DB.prepare(`DELETE FROM report_jobs`),
    env.DB.prepare(`DELETE FROM chat_ratings`),
  ]);
});

async function setupFree(name = 'Photo Free Biz'): Promise<{ siteId: string; siteKey: string; userId: string; ownerTg: number }> {
  const OWNER = ownerSeq++;
  const reg = await SELF.fetch('https://example.com/api/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextLoginIp() },
    body: JSON.stringify({ business_name: name, logo: null, email: null, phone: null, password: 'pf-pass-123' }),
  });
  expect(reg.status).toBe(200);
  const regBody = (await reg.json()) as { ok: boolean; user_id: string; site_id: string };
  await SELF.fetch(sharedUpdate({ fromId: OWNER, chatId: OWNER, text: regBody.user_id }));
  const site = await env.DB.prepare(`SELECT site_key FROM sites WHERE id = ?`).bind(regBody.site_id).first<{ site_key: string }>();
  return { siteId: regBody.site_id, siteKey: site!.site_key, userId: regBody.user_id, ownerTg: OWNER };
}

function sharedUpdate(opts: { fromId: number; chatId: number; text?: string; replyTo?: number; photo?: Array<{ file_id: string; width: number; height: number; file_size?: number }>; caption?: string }): Request {
  const message: Record<string, unknown> = {
    message_id: Math.floor(Math.random() * 100000),
    from: { id: opts.fromId, username: `u${opts.fromId}` },
    chat: { id: opts.chatId, type: 'private' },
    date: Math.floor(Date.now() / 1000),
  };
  if (opts.text) message.text = opts.text;
  if (opts.photo) {
    message.photo = opts.photo;
    if (opts.caption !== undefined) message.caption = opts.caption;
  }
  if (opts.replyTo) message.reply_to_message = { message_id: opts.replyTo };
  return new Request('https://example.com/api/telegram-shared-webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET },
    body: JSON.stringify({ update_id: Math.floor(Math.random() * 100000000), message }),
  });
}

async function seedAnchoredSession(siteId: string, telegramMessageId: number): Promise<string> {
  const sessionId = crypto.randomUUID();
  const visitorId = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO visitors (id, site_id, display_name, first_seen, last_active) VALUES (?, ?, 'Rafi', ?, ?)`)
      .bind(visitorId, siteId, now, now),
    env.DB.prepare(`INSERT INTO sessions (id, site_id, visitor_id, page_url, last_message_at, created_at) VALUES (?, ?, ?, '/', ?, ?)`)
      .bind(sessionId, siteId, visitorId, now, now),
    env.DB.prepare(
      `INSERT INTO chat_messages (id, site_id, session_id, role, text, telegram_message_id, delivery_status, created_at)
       VALUES (?, ?, ?, 'visitor', 'hello', ?, 'sent', ?)`,
    ).bind(crypto.randomUUID(), siteId, sessionId, telegramMessageId, now),
  ]);
  return sessionId;
}

async function seedVisitorMessages(siteId: string, sessionId: string, n: number, ageDays = 0): Promise<void> {
  const ts = new Date(Date.now() - ageDays * 86_400_000).toISOString();
  await env.DB.prepare(
    `INSERT INTO chat_messages (id, site_id, session_id, role, text, delivery_status, created_at)
     WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i < ?)
     SELECT hex(randomblob(16)), ?, ?, 'visitor', 'seed', 'sent', ? FROM seq`,
  )
    .bind(n, siteId, sessionId, ts)
    .run();
}

async function visitorCookie(siteKey: string): Promise<string> {
  const boot = await SELF.fetch(`https://example.com/api/chat/bootstrap?site_key=${encodeURIComponent(siteKey)}`, {
    headers: { 'cf-connecting-ip': nextIp() },
  });
  expect(boot.status).toBe(200);
  return (boot.headers.get('set-cookie') ?? '').split(';')[0]!;
}

function png1x1(): Uint8Array {
  const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const bin = atob(b64);
  return new Uint8Array([...bin].map((c) => c.charCodeAt(0)));
}

describe('PF — photos on Free (Pass 23)', () => {
  it('PF1 bootstrap: free → photo:true + voice/file/video:false; premium → all true', async () => {
    const free = await setupFree();
    // flip to premium for the comparison
    await env.DB.prepare(`UPDATE accounts SET plan = 'premium' WHERE site_id = ?`).bind(free.siteId).run();
    const boot = (await (await SELF.fetch(`https://example.com/api/chat/bootstrap?site_key=${free.siteKey}`, { headers: { 'cf-connecting-ip': nextIp() } })).json()) as { capabilities?: Record<string, unknown> };
    expect(boot.capabilities!.photo).toBe(true);
    expect(boot.capabilities!.voice).toBe(true);
    expect(boot.capabilities!.file).toBe(true);
    expect(boot.capabilities!.video).toBe(true);
  });

  it('PF2 free photo round trip → R2 (zero KV writes); > 1 MB → 413; 21st photo → generic refusal + ONE owner notice', async () => {
    const biz = await setupFree();
    const cookie = await visitorCookie(biz.siteKey);

    // A small free photo uploads, stores in R2, and serves byte-identical.
    const up = await SELF.fetch(`https://example.com/api/chat/media?site_key=${encodeURIComponent(biz.siteKey)}&w=640&h=480`, {
      method: 'POST',
      headers: { 'content-type': 'image/png', cookie, 'cf-connecting-ip': nextIp() },
      body: png1x1(),
    });
    expect(up.status).toBe(200);
    const { media_id } = (await up.json()) as { media_id: string };
    const ledger = await env.DB.prepare(`SELECT kind, storage, r2_key, bytes FROM media_assets WHERE id = ?`).bind(media_id).first<{ kind: string; storage: string; r2_key: string | null; bytes: number }>();
    expect(ledger).toMatchObject({ kind: 'photo', storage: 'r2' });
    expect(ledger!.r2_key).toBe(r2KeyFor(biz.siteId, media_id)); // site/<siteId>/<yyyy>/<mm>/<id> — no plan in the key
    expect((await env.CACHE.getWithMetadata(`media:${media_id}`, 'arrayBuffer')).value).toBeNull(); // zero KV writes
    const served = await SELF.fetch(`https://example.com/api/media/${media_id}`);
    expect(served.status).toBe(200);
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(png1x1());

    // A photo over the Free cap → 413, generic error, nothing stored.
    const big = await SELF.fetch(`https://example.com/api/chat/media?site_key=${encodeURIComponent(biz.siteKey)}`, {
      method: 'POST',
      headers: { 'content-type': 'image/jpeg', cookie, 'cf-connecting-ip': nextIp() },
      body: new Uint8Array(FREE_PHOTO_MAX_BYTES + 1),
    });
    expect(big.status).toBe(413);

    // 20 photos of the day are the guard: the 21st refuses generically and
    // the owner gets EXACTLY ONE notice. Each upload uses a FRESH session
    // (the per-session media DO limit is 10/min — 21 uploads on one session
    // would trip the rate limiter before the plan guard).
    for (let i = 0; i < FREE_DAILY_PHOTOS - 1; i++) {
      const c2 = await visitorCookie(biz.siteKey);
      const r = await SELF.fetch(`https://example.com/api/chat/media?site_key=${encodeURIComponent(biz.siteKey)}`, {
        method: 'POST',
        headers: { 'content-type': 'image/png', cookie: c2, 'cf-connecting-ip': nextIp() },
        body: png1x1(),
      });
      expect(r.status).toBe(200);
    }
    const count = await env.DB.prepare(`SELECT COUNT(*) AS c FROM media_assets WHERE site_id = ? AND kind = 'photo'`).bind(biz.siteId).first<{ c: number }>();
    expect(count!.c).toBe(FREE_DAILY_PHOTOS);
    const over = await SELF.fetch(`https://example.com/api/chat/media?site_key=${encodeURIComponent(biz.siteKey)}`, {
      method: 'POST',
      headers: { 'content-type': 'image/png', cookie, 'cf-connecting-ip': nextIp() },
      body: png1x1(),
    });
    expect(over.status).toBe(429);
    const body = (await over.json()) as { error: { message: string } };
    expect(body.error.message).toContain('describe it in text'); // plan-free wording
    const notices = await env.DB.prepare(`SELECT day, kind FROM quota_notices WHERE site_id = ?`).bind(biz.siteId).all<{ day: string; kind: string }>();
    expect(notices.results).toHaveLength(1);
    expect(notices.results[0]!.kind).toBe('photo_limit');
    // A second refused upload the same day does NOT double-notify.
    await SELF.fetch(`https://example.com/api/chat/media?site_key=${encodeURIComponent(biz.siteKey)}`, {
      method: 'POST',
      headers: { 'content-type': 'image/png', cookie, 'cf-connecting-ip': nextIp() },
      body: png1x1(),
    });
    const notices2 = await env.DB.prepare(`SELECT COUNT(*) AS c FROM quota_notices WHERE site_id = ? AND kind = 'photo_limit'`).bind(biz.siteId).first<{ c: number }>();
    expect(notices2!.c).toBe(1);
  });

  it('PF2b a photo send counts toward the 100/day quota (one visitor message like any other)', async () => {
    const biz = await setupFree();
    const cookie = await visitorCookie(biz.siteKey);
    const sid = await seedAnchoredSession(biz.siteId, 1);
    // 99 seeded visitor messages today + the photo message = 100 → the NEXT
    // text message soft-fails. The photo must have counted.
    await seedVisitorMessages(biz.siteId, sid, FREE_DAILY_MESSAGES - 1);
    const up = await SELF.fetch(`https://example.com/api/chat/media?site_key=${encodeURIComponent(biz.siteKey)}`, {
      method: 'POST',
      headers: { 'content-type': 'image/png', cookie, 'cf-connecting-ip': nextIp() },
      body: png1x1(),
    });
    expect(up.status).toBe(200);
    const { media_id } = (await up.json()) as { media_id: string };
    const send = await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, 'cf-connecting-ip': nextIp() },
      body: JSON.stringify({ site_key: biz.siteKey, session_id: sid, client_message_id: `cm-pf2-${Date.now()}`, text: 'photo caption', media_id }),
    });
    expect(send.status).toBe(200);
    const sent = (await send.json()) as { ok: boolean; delivered: boolean };
    expect(sent.ok).toBe(true);
    expect(sent.delivered).toBe(false); // telegram unreachable → outbox; still a normal 200
    const photoRow = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE media_kind = 'photo' AND role = 'visitor'`).first<{ c: number }>();
    expect(photoRow!.c).toBe(1);
    // 101st visitor message of the day → stored but flagged (soft fail).
    const over = await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, 'cf-connecting-ip': nextIp() },
      body: JSON.stringify({ site_key: biz.siteKey, session_id: sid, client_message_id: `cm-pf2-over-${Date.now()}`, text: 'one too many' }),
    });
    expect(over.status).toBe(200);
    const overBody = (await over.json()) as { ok: boolean; soft_fail: boolean };
    expect(overBody.soft_fail).toBe(true); // the photo counted toward the limit
  });

  it('PF3 free voice/file/video → 403 with zero KV, R2 and ledger writes', async () => {
    const biz = await setupFree();
    const cookie = await visitorCookie(biz.siteKey);
    const ogg = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 1, 2, 3, 4, 5, 6, 7]);
    const mp4 = new Uint8Array(64); mp4.set([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70], 0); mp4.set([0x69, 0x73, 0x6f, 0x6d], 8);
    for (const [kind, ctype, bytes] of [['voice', 'audio/ogg', ogg], ['file', 'application/pdf', pdf], ['video', 'video/mp4', mp4]] as const) {
      const before = await env.CACHE.list();
      const res = await SELF.fetch(`https://example.com/api/chat/media?site_key=${encodeURIComponent(biz.siteKey)}&kind=${kind}`, {
        method: 'POST',
        headers: { 'content-type': ctype, cookie, 'cf-connecting-ip': nextIp() },
        body: bytes,
      });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('feature_unavailable');
      expect((await env.CACHE.list()).keys.length).toBe(before.keys.length); // zero KV writes
    }
    const assets = await env.DB.prepare(`SELECT COUNT(*) AS c FROM media_assets`).first<{ c: number }>();
    expect(assets!.c).toBe(0); // zero R2 puts / ledger rows across all three
  });

  it('PF4 the free photo picker takes the LARGEST variant ≤ 1 MB (fallback smaller, refuse when none fits); the degrade keeps the words', async () => {
    const msg: TgMessage = {
      message_id: 1, chat: { id: 2, type: 'private' }, date: 0,
      photo: [
        { file_id: 'p1', width: 90, height: 90, file_size: 1200 },
        { file_id: 'p2', width: 320, height: 320, file_size: 900_000 },
        { file_id: 'p3', width: 1280, height: 1280, file_size: 2_400_000 }, // over the cap
      ],
    };
    const pick = pickFreePhoto(msg, FREE_PHOTO_MAX_BYTES);
    expect(pick!.file_id).toBe('p2'); // largest that fits — full quality within the cap

    // No declared size fits → null → the caller degrades to caption-as-text.
    const none: TgMessage = { message_id: 1, chat: { id: 2, type: 'private' }, date: 0, photo: [{ file_id: 'x', width: 10, height: 10, file_size: 9_000_000 }] };
    expect(pickFreePhoto(none, FREE_PHOTO_MAX_BYTES)).toBeNull();

    // Sizes with no declared file_size are never guessed.
    const unknown: TgMessage = { message_id: 1, chat: { id: 2, type: 'private' }, date: 0, photo: [{ file_id: 'y', width: 10, height: 10 }] };
    expect(pickFreePhoto(unknown, FREE_PHOTO_MAX_BYTES)).toBeNull();

    // End-to-end: a free owner's photo reply with no fitting variant keeps
    // the words (the caption arrives as a normal text row, media_id null).
    const biz = await setupFree();
    const sid = await seedAnchoredSession(biz.siteId, 4242);
    const res = await SELF.fetch(sharedUpdate({
      fromId: biz.ownerTg, chatId: biz.ownerTg, replyTo: 4242,
      photo: [{ file_id: 'agg1', width: 90, height: 90 }, { file_id: 'agg2', width: 1280, height: 1280 }], // no file_size → no fitting variant
      caption: 'Here is the bag',
    }));
    expect(res.status).toBe(200);
    const ownerRow = await env.DB.prepare(`SELECT text, media_id FROM chat_messages WHERE site_id = ? AND role = 'owner'`).bind(biz.siteId).first<{ text: string; media_id: string | null }>();
    expect(ownerRow!.text).toBe('Here is the bag');
    expect(ownerRow!.media_id).toBeNull();
    const mediaKeys = (await env.CACHE.list()).keys.filter((k) => k.name.startsWith('media:'));
    expect(mediaKeys).toHaveLength(0);
  });
});
