// Voice notes & PDF file exchange tests (Pass 19) — the web chat carries
// audio and documents both ways on the same spine as Pass 17's photos:
//   VA1  voice upload → serve round trip (OggS sniff, audio/ogg content-type,
//        KV metadata kind+duration, immutable cache)
//   VA2  cross-kind bytes rejected: a PNG claimed as voice → 400; OGG bytes
//        with no kind (defaults photo) → 400 — the sniff follows the kind
//   VA3  PDF upload with a display name → serve application/pdf + inline;
//        the name is sanitized (control chars stripped, capped)
//   VA4  chat send with a voice media_id → D1 row carries media_kind='voice',
//        poll returns the media ref with kind, outbox row enqueued
//        (api.telegram.org unreachable in tests — the parked path)
//   VA5  chat send with a PDF media_id → row media_kind='file' + media_name,
//        poll ref carries kind + name
//   VA6  outbox replay of a voice row → drain loads the bytes from KV and
//        attempts the multipart sendVoice/sendAudio (network error, attempts+1)
//   VA7  owner VOICE reply (shared bot) → Telegram unreachable → graceful
//        degradation: '🎙 Voice message' text, media_id null — words survive
//   VA8  owner PDF document reply → degradation '📎 <name>' text, no broadcast
//   VA9  owner AUDIO reply (msg.audio, an mp3) → '🎙 Voice message' degrade
//   VA10 unsupported reply (video) from the owner → NO message row (the
//        explanation card can't be asserted offline, the no-row property is
//        the one that matters — nothing ever broadcasts)
//   VA11 unsupported media (sticker) from a stranger → no row, and the
//        redelivered update dedupes to exactly one processed row
//   VA12 a Pass 17 upload with NO kind param still works (photo default —
//        back-compat for a cached widget)
//
// Test-env note (same as every suite): api.telegram.org is unreachable, so
// real sends fail with 'network error' — exactly the degradation/parked
// paths the media feature must survive.

import { env, exports } from 'cloudflare:workers';
import { describe, it, expect, beforeEach } from 'vitest';

const SELF = (exports as unknown as { default: { fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response> } }).default;
const SECRET = 'test-shared-secret';

const OWNER = 701;
let ipOctet = 1;
const nextIp = (): string => `203.0.113.${ipOctet++ % 200 + 5}`;
const nextLoginIp = (): string => `198.51.100.${ipOctet++ % 200 + 5}`;

/** Minimal Ogg container header — the sniffer checks the OggS magic, and the
 *  bytes are structurally plausible for any tooling that parses further. */
function oggBytes(): Uint8Array {
  const b = new Uint8Array(27);
  b.set([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], 0);
  b[0] = 0x4f; b[1] = 0x67; b[2] = 0x67; b[3] = 0x53; // OggS
  return b;
}

/** Minimal valid PDF — the %PDF- magic plus a bare body. */
function pdfBytes(): Uint8Array {
  const head = '%PDF-1.4\n';
  const body = '1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF';
  const b = new Uint8Array(head.length + body.length);
  head.split('').forEach((c, i) => (b[i] = c.charCodeAt(0)));
  body.split('').forEach((c, i) => (b[head.length + i] = c.charCodeAt(0)));
  return b;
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
    body: JSON.stringify({ business_name: 'Voice Biz', logo: null, email: null, phone: null, password: 'va-pass-123' }),
  });
  expect(reg.status).toBe(200);
  const regBody = (await reg.json()) as { ok: boolean; user_id: string; site_id: string };
  await SELF.fetch(sharedUpdate({ fromId: OWNER, chatId: OWNER, text: regBody.user_id }));
  const login = await SELF.fetch('https://example.com/api/mini/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextLoginIp() },
    body: JSON.stringify({ user_id: regBody.user_id, password: 'va-pass-123' }),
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

/** A shared-bot update with arbitrary message shape (voice/audio/document/video). */
function sharedUpdate(opts: { fromId: number; chatId: number; text?: string; replyTo?: number; voice?: boolean; audio?: boolean; document?: { file_name?: string; mime_type?: string }; video?: boolean; sticker?: boolean; caption?: string }): Request {
  const message: Record<string, unknown> = {
    message_id: Math.floor(Math.random() * 100000),
    from: { id: opts.fromId, username: `u${opts.fromId}` },
    chat: { id: opts.chatId, type: 'private' },
    date: Math.floor(Date.now() / 1000),
  };
  if (opts.text) message.text = opts.text;
  if (opts.voice) {
    message.voice = { file_id: 'vgg1', duration: 8, mime_type: 'audio/ogg' };
    if (opts.caption !== undefined) message.caption = opts.caption;
  }
  if (opts.audio) {
    message.audio = { file_id: 'agg1', duration: 42, title: 'Song', mime_type: 'audio/mpeg' };
    if (opts.caption !== undefined) message.caption = opts.caption;
  }
  if (opts.document) {
    message.document = { file_id: 'dgg1', ...(opts.document as Record<string, string>) };
    if (opts.caption !== undefined) message.caption = opts.caption;
  }
  if (opts.video) {
    message.video = { file_id: 'vid1', duration: 9, width: 640, height: 480 };
    if (opts.caption !== undefined) message.caption = opts.caption;
  }
  if (opts.sticker) message.sticker = { file_id: 'stk1' };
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
  return (boot.headers.get('set-cookie') ?? '').split(';')[0]!;
}

async function upload(siteKey: string, cookie: string, bytes: Uint8Array, qs: string): Promise<{ media_id: string; kind?: string; name?: string | null; dur?: number | null }> {
  const res = await SELF.fetch(`https://example.com/api/chat/media?site_key=${encodeURIComponent(siteKey)}&${qs}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', cookie, 'cf-connecting-ip': nextIp() },
    body: bytes,
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { media_id: string; kind?: string; name?: string | null; dur?: number | null };
}

/** A visitor message with a live anchor, like a notification card would have. */
async function seedVisitorMessage(biz: { siteId: string }, anchor = 4242): Promise<string> {
  const sessionId = crypto.randomUUID();
  const visitorId = crypto.randomUUID();
  const msgId = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO visitors (id, site_id, display_name, first_seen, last_active) VALUES (?, ?, 'Karim', ?, ?)`)
      .bind(visitorId, biz.siteId, now, now),
    env.DB.prepare(`INSERT INTO sessions (id, site_id, visitor_id, page_url) VALUES (?, ?, ?, '/pricing')`)
      .bind(sessionId, biz.siteId, visitorId),
    env.DB.prepare(
      `INSERT INTO chat_messages (id, site_id, session_id, role, text, telegram_message_id, delivery_status, created_at)
       VALUES (?, ?, ?, 'visitor', 'Can you send the invoice?', ?, 'sent', ?)`,
    ).bind(msgId, biz.siteId, sessionId, anchor, now),
  ]);
  return sessionId;
}

describe('VA — voice & file exchange: upload & serve', () => {
  it('VA1 voice upload → serve round trip (OggS sniff, metadata kind+duration)', async () => {
    const biz = await setupBusiness();
    const cookie = await visitorCookie(biz.siteKey);
    const up = await upload(biz.siteKey, cookie, oggBytes(), 'kind=voice&dur=12');
    expect(up.media_id).toMatch(/^[0-9a-f]{32}$/);
    expect(up.kind).toBe('voice');
    expect(up.dur).toBe(12);

    // Pass 23: bytes live in R2; the ledger row carries kind/duration/name.
    const ledger = await env.DB.prepare(
      `SELECT kind, mime, dur, bytes, storage, r2_key FROM media_assets WHERE id = ?`,
    ).bind(up.media_id).first<{ kind: string; mime: string; dur: number | null; bytes: number; storage: string; r2_key: string | null }>();
    expect(ledger).toMatchObject({ kind: 'voice', mime: 'audio/ogg', dur: 12, storage: 'r2' });
    expect((await env.CACHE.getWithMetadata(`media:${up.media_id}`, 'arrayBuffer')).value).toBeNull(); // zero KV writes
    const obj = await env.MEDIA_BUCKET.get(ledger!.r2_key!);
    expect(obj).not.toBeNull();
    expect(obj!.customMetadata).toMatchObject({ kind: 'voice', mime: 'audio/ogg' });

    // Serve: same bytes, audio content-type, immutable cache, no forced download.
    const get = await SELF.fetch(`https://example.com/api/media/${up.media_id}`);
    expect(get.status).toBe(200);
    expect(get.headers.get('content-type')).toBe('audio/ogg');
    expect(get.headers.get('cache-control')).toContain('immutable');
    expect(get.headers.get('content-disposition')).toBeNull();
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(oggBytes());
  });

  it('VA2 cross-kind bytes are rejected (the sniff follows the declared kind)', async () => {
    const biz = await setupBusiness();
    const cookie = await visitorCookie(biz.siteKey);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0]);
    const asVoice = await SELF.fetch(`https://example.com/api/chat/media?site_key=${biz.siteKey}&kind=voice`, {
      method: 'POST',
      headers: { 'content-type': 'audio/ogg', cookie, 'cf-connecting-ip': nextIp() },
      body: png,
    });
    expect(asVoice.status).toBe(400);

    // OGG bytes with no kind param default to photo → also rejected.
    const asPhoto = await SELF.fetch(`https://example.com/api/chat/media?site_key=${biz.siteKey}`, {
      method: 'POST',
      headers: { 'content-type': 'audio/ogg', cookie, 'cf-connecting-ip': nextIp() },
      body: oggBytes(),
    });
    expect(asPhoto.status).toBe(400);

    // An OGG claimed as a file (PDF) → rejected too.
    const asFile = await SELF.fetch(`https://example.com/api/chat/media?site_key=${biz.siteKey}&kind=file&name=x.ogg`, {
      method: 'POST',
      headers: { 'content-type': 'audio/ogg', cookie, 'cf-connecting-ip': nextIp() },
      body: oggBytes(),
    });
    expect(asFile.status).toBe(400);
  });

  it('VA3 PDF upload with a display name → serve application/pdf + inline; name sanitized', async () => {
    const biz = await setupBusiness();
    const cookie = await visitorCookie(biz.siteKey);
    const rawName = 'quotation   v2.pdf\u0000<script>';
    const up = await upload(biz.siteKey, cookie, pdfBytes(), `kind=file&name=${encodeURIComponent(rawName)}`);
    expect(up.kind).toBe('file');
    expect(up.name).toBe('quotation   v2.pdf<script>'); // control chars gone, rest intact

    const ledger = await env.DB.prepare(
      `SELECT kind, mime, name, storage, r2_key FROM media_assets WHERE id = ?`,
    ).bind(up.media_id).first<{ kind: string; mime: string; name: string | null; storage: string; r2_key: string | null }>();
    expect(ledger).toMatchObject({ kind: 'file', mime: 'application/pdf', name: 'quotation   v2.pdf<script>', storage: 'r2' });
    const obj = await env.MEDIA_BUCKET.get(ledger!.r2_key!);
    expect(obj?.customMetadata?.kind).toBe('file');

    const get = await SELF.fetch(`https://example.com/api/media/${up.media_id}`);
    expect(get.status).toBe(200);
    expect(get.headers.get('content-type')).toBe('application/pdf');
    expect(get.headers.get('content-disposition')).toBe('inline');
    expect(get.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('VA12 back-compat: an upload with no kind param is still a photo', async () => {
    const biz = await setupBusiness();
    const cookie = await visitorCookie(biz.siteKey);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0]);
    const up = await upload(biz.siteKey, cookie, png, 'w=320&h=240');
    expect(up.kind).toBe('photo');
    const ledger = await env.DB.prepare(
      `SELECT kind, mime, w, h FROM media_assets WHERE id = ?`,
    ).bind(up.media_id).first<{ kind: string; mime: string; w: number | null; h: number | null }>();
    expect(ledger).toMatchObject({ kind: 'photo', mime: 'image/png', w: 320, h: 240 });
  });
});

describe('VA — voice & file exchange: chat send + outbox', () => {
  it('VA4 chat send with a voice media_id → row kind + poll ref + outbox row', async () => {
    const biz = await setupBusiness();
    const cookie = await visitorCookie(biz.siteKey);
    const up = await upload(biz.siteKey, cookie, oggBytes(), 'kind=voice&dur=9');

    const send = await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, 'cf-connecting-ip': nextIp() },
      body: JSON.stringify({ site_key: biz.siteKey, client_message_id: 'cm-va4', text: 'listen to this', media_id: up.media_id }),
    });
    expect(send.status).toBe(200);
    const sent = (await send.json()) as { ok: boolean; delivered: boolean; message_id: string };
    expect(sent.ok).toBe(true);
    expect(sent.delivered).toBe(false); // api.telegram.org unreachable in tests

    const row = await env.DB.prepare(
      `SELECT media_id, media_kind, media_w, media_h, role, text FROM chat_messages WHERE id = ?`,
    ).bind(sent.message_id).first<{ media_id: string; media_kind: string; media_w: number; media_h: number; role: string; text: string }>();
    expect(row!.media_id).toBe(up.media_id);
    expect(row!.media_kind).toBe('voice');
    expect(row!.text).toBe('listen to this');

    // Poll history carries the media ref with the kind for the widget.
    const poll = await SELF.fetch(`https://example.com/api/chat/poll?site_key=${biz.siteKey}&after=`, { headers: { cookie } });
    const polled = (await poll.json()) as { messages: Array<{ media: { id: string; kind: string } | null }> };
    expect(polled.messages.some((m) => m.media && m.media.id === up.media_id && m.media.kind === 'voice')).toBe(true);

    // Telegram unreachable → the outbox reconciles.
    const ob = await env.DB.prepare(
      `SELECT chat_message_id FROM pending_notifications WHERE site_id = ?`,
    ).bind(biz.siteId).first<{ chat_message_id: string }>();
    expect(ob!.chat_message_id).toBe(sent.message_id);
  });

  it('VA5 chat send with a PDF media_id → row kind file + name + poll ref', async () => {
    const biz = await setupBusiness();
    const cookie = await visitorCookie(biz.siteKey);
    const up = await upload(biz.siteKey, cookie, pdfBytes(), 'kind=file&name=invoice-2026-12.pdf');

    const send = await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, 'cf-connecting-ip': nextIp() },
      body: JSON.stringify({ site_key: biz.siteKey, client_message_id: 'cm-va5', text: 'invoice attached', media_id: up.media_id }),
    });
    const sent = (await send.json()) as { message_id: string };

    const row = await env.DB.prepare(
      `SELECT media_kind, media_name, role FROM chat_messages WHERE id = ?`,
    ).bind(sent.message_id).first<{ media_kind: string; media_name: string; role: string }>();
    expect(row!.media_kind).toBe('file');
    expect(row!.media_name).toBe('invoice-2026-12.pdf');

    const poll = await SELF.fetch(`https://example.com/api/chat/poll?site_key=${biz.siteKey}&after=`, { headers: { cookie } });
    const polled = (await poll.json()) as { messages: Array<{ media: { id: string; kind: string; name: string | null } | null }> };
    expect(polled.messages.some((m) => m.media && m.media.id === up.media_id && m.media.kind === 'file' && m.media.name === 'invoice-2026-12.pdf')).toBe(true);
  });

  it('VA6 outbox replay of a voice row → loads bytes from KV, attempts the multipart send', async () => {
    const biz = await setupBusiness();
    const cookie = await visitorCookie(biz.siteKey);
    const up = await upload(biz.siteKey, cookie, oggBytes(), 'kind=voice&dur=5');
    const send = await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, 'cf-connecting-ip': nextIp() },
      body: JSON.stringify({ site_key: biz.siteKey, client_message_id: 'cm-va6', text: '', media_id: up.media_id }),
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
    expect(rb.delivered).toBe(false); // network error on the multipart send

    const row = await env.DB.prepare(`SELECT attempts, last_error FROM pending_notifications WHERE id = ?`)
      .bind(ob!.id).first<{ attempts: number; last_error: string | null }>();
    expect(row!.attempts).toBe(1); // the KV load + multipart attempt really ran
    expect(row!.last_error).not.toBeNull();
  });
});

describe('VA — owner media replies (shared bot)', () => {
  it('VA7 owner VOICE reply → Telegram unreachable → degrades to 🎙 text, no media row', async () => {
    const biz = await setupBusiness();
    const sessionId = await seedVisitorMessage(biz);

    const res = await SELF.fetch(sharedUpdate({ fromId: OWNER, chatId: OWNER, voice: true, caption: 'answer for you', replyTo: 4242 }));
    expect(res.status).toBe(200);

    const row = await env.DB.prepare(
      `SELECT role, text, media_id, media_kind FROM chat_messages WHERE session_id = ? AND role = 'owner'`,
    ).bind(sessionId).first<{ role: string; text: string; media_id: string | null; media_kind: string | null }>();
    expect(row).not.toBeNull();
    expect(row!.text).toBe('🎙 Voice message — answer for you');
    expect(row!.media_id).toBeNull(); // getFile failed — the words survive
    expect(row!.media_kind).toBeNull();
  });

  it('VA8 owner PDF document reply → degrades to 📎 <name> text', async () => {
    const biz = await setupBusiness();
    const sessionId = await seedVisitorMessage(biz);

    const res = await SELF.fetch(sharedUpdate({
      fromId: OWNER, chatId: OWNER, replyTo: 4242,
      document: { file_name: 'price-list.pdf', mime_type: 'application/pdf' }, caption: 'prices inside',
    }));
    expect(res.status).toBe(200);

    const row = await env.DB.prepare(
      `SELECT role, text, media_id FROM chat_messages WHERE session_id = ? AND role = 'owner'`,
    ).bind(sessionId).first<{ role: string; text: string; media_id: string | null }>();
    expect(row!.text).toBe('📎 price-list.pdf — prices inside');
    expect(row!.media_id).toBeNull();
  });

  it('VA9 owner AUDIO reply (an mp3 file) → same voice degradation', async () => {
    const biz = await setupBusiness();
    const sessionId = await seedVisitorMessage(biz);

    const res = await SELF.fetch(sharedUpdate({ fromId: OWNER, chatId: OWNER, audio: true, caption: 'a recording', replyTo: 4242 }));
    expect(res.status).toBe(200);

    const row = await env.DB.prepare(
      `SELECT text, media_id FROM chat_messages WHERE session_id = ? AND role = 'owner'`,
    ).bind(sessionId).first<{ text: string; media_id: string | null }>();
    expect(row!.text).toBe('🎙 Voice message — a recording');
    expect(row!.media_id).toBeNull();
  });

  it('VA10 owner VIDEO reply (Pass 22: video is a supported premium kind) → degrade row keeps the caption', async () => {
    const biz = await setupBusiness();
    const sessionId = await seedVisitorMessage(biz);

    const res = await SELF.fetch(sharedUpdate({ fromId: OWNER, chatId: OWNER, video: true, caption: 'a tour', replyTo: 4242 }));
    expect(res.status).toBe(200);

    // Telegram is unreachable here → the download degrades; the words survive
    // with the 🎬 prefix (nothing lost silently). Before Pass 22 video was
    // unsupported and produced NO row — that behavior intentionally changed
    // when video became a premium media kind; stickers/animation still make
    // no row (VA11).
    const row = await env.DB.prepare(
      `SELECT text, media_id FROM chat_messages WHERE session_id = ? AND role = 'owner'`,
    ).bind(sessionId).first<{ text: string; media_id: string | null }>();
    expect(row).not.toBeNull();
    expect(row!.text).toBe('🎬 Video — a tour');
    expect(row!.media_id).toBeNull();
  });

  it('VA11 unsupported media from a stranger → no rows, redelivery deduped', async () => {
    const biz = await setupBusiness();
    const updateId = 991001;
    const message: Record<string, unknown> = {
      message_id: 556,
      from: { id: 888, username: 'stranger' },
      chat: { id: 888, type: 'private' },
      date: Math.floor(Date.now() / 1000),
      sticker: { file_id: 'stk9' },
    };
    const req = () =>
      new Request('https://example.com/api/telegram-shared-webhook', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET },
        body: JSON.stringify({ update_id: updateId, message }),
      });
    expect((await SELF.fetch(req())).status).toBe(200);
    expect((await SELF.fetch(req())).status).toBe(200);

    const rows = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE site_id = ?`)
      .bind(biz.siteId).first<{ c: number }>();
    expect(rows!.c).toBe(0);
    const seen = await env.DB.prepare(`SELECT COUNT(*) AS c FROM processed_updates WHERE site_id = ?`)
      .bind('shared:888').first<{ c: number }>();
    expect(seen!.c).toBe(1); // redelivery deduped exactly once
  });
});
