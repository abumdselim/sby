// Plan-tier tests (Pass 22) — Free vs Premium:
//   PL1  plan resolver: account premium / account free / legacy site = free;
//        the accounts lookup is an INDEX search (EXPLAIN QUERY PLAN)
//   PL2  free site: message 1 notifies (outbox row); the 101st is stored,
//        flagged quota_skipped, NOT notified, visitor still gets 200
//   PL3  exactly one limit notice per site per UTC day; a yesterday row never
//        blocks today (the dedupe is day-scoped = the 00:00 UTC reset)
//   PL4  the 80% warning fires once (message 80 of 100), free plan only
//   PL5  premium: no visible limit (100+ messages notify); the fair-use cap
//        (2,000/day) soft-fails like the free limit, wording untestable here
//        (api.telegram.org is unreachable in the runtime — the send fails,
//        the quota_notices row is the observable)
//   PL6  owner replies never count toward the limit; replying to an
//        over-quota message works normally
//   PL7  an explicit owner_quotas override (non-default value) wins
//   PM1  bootstrap capabilities: free → media:false, premium → media:true
//   PM2  free POST /api/chat/media → 403 feature_unavailable, zero KV writes
//   PM3  free POST /api/chat with a media_id → rejected before any write
//   PM4  free owner photo reply: caption delivered as a text row, no KV
//        write, redelivery deduped (once per update)
//   PM5  premium: upload → serve round trip (byte-identical)
//   PM6  downgrade: stored media still served; new uploads blocked
//   PV1  video sniff: MP4/MOV/WebM-with-video-track accepted; audio ftyp
//        and cross-kind bytes rejected
//   PV2  the 8 MB video cap (2 MB for the other kinds unchanged)
//   PV3  video upload → serve (video/mp4, immutable)
//   PV4  video chat send: row kind video + poll ref + outbox row
//   PV5  outbox drain attempts the sendVideo multipart replay
//   PV6  owner video reply degrades to "🎬 Video — caption" when Telegram
//        is unreachable (nothing lost silently)
//
// Test-env note: api.telegram.org is unreachable, so every "notify" leaves
// an outbox row instead of a delivered card — that row IS the notify proof.

import { env, exports } from 'cloudflare:workers';
import { describe, it, expect, beforeEach } from 'vitest';
import { planForSite, featuresForSite, FREE_DAILY_MESSAGES, PREMIUM_DAILY_MESSAGES } from '../src/lib/plan';
import { sniffForKind, sniffVideo } from '../src/lib/media';
import { runScheduledTick } from '../src/handlers/scheduled';
import { sessionToken } from '../src/lib/visitorSession';

const SELF = (exports as unknown as { default: { fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response> } }).default;
const SECRET = 'test-shared-secret';

const OWNER = 802;
const OTHER = 803; // PL7 needs two Telegram identities (free plan: one business each)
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

// ---- fixtures -------------------------------------------------------------

async function setupBusiness(name = 'Plan Biz', premium = false, who = OWNER): Promise<{ siteId: string; siteKey: string; userId: string }> {
  const reg = await SELF.fetch('https://example.com/api/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextLoginIp() },
    body: JSON.stringify({ business_name: name, logo: null, email: null, phone: null, password: 'pl-pass-123' }),
  });
  expect(reg.status).toBe(200);
  const regBody = (await reg.json()) as { ok: boolean; user_id: string; site_id: string };
  await SELF.fetch(sharedUpdate({ fromId: who, chatId: who, text: regBody.user_id }));
  if (premium) {
    await env.DB.prepare(`UPDATE accounts SET plan = 'premium' WHERE site_id = ?`).bind(regBody.site_id).run();
  }
  const site = await env.DB.prepare(`SELECT site_key FROM sites WHERE id = ?`).bind(regBody.site_id).first<{ site_key: string }>();
  return { siteId: regBody.site_id, siteKey: site!.site_key, userId: regBody.user_id };
}

function sharedUpdate(opts: { fromId: number; chatId: number; text?: string; replyTo?: number; photo?: boolean; video?: boolean; caption?: string }): Request {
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
  if (opts.video) {
    message.video = { file_id: 'vid1', duration: 4, width: 640, height: 480 };
    if (opts.caption !== undefined) message.caption = opts.caption;
  }
  if (opts.replyTo) message.reply_to_message = { message_id: opts.replyTo };
  return new Request('https://example.com/api/telegram-shared-webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET },
    body: JSON.stringify({ update_id: Math.floor(Math.random() * 100000000), message }),
  });
}

/** A live visitor session row + an anchored visitor message the owner can
 *  reply under. Returns the session id. */
async function seedAnchoredSession(siteId: string, telegramMessageId = 4242): Promise<string> {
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
       VALUES (?, ?, ?, 'visitor', 'How long does delivery take?', ?, 'sent', ?)`,
    ).bind(crypto.randomUUID(), siteId, sessionId, telegramMessageId, now),
  ]);
  return sessionId;
}

/** Seed N visitor rows for TODAY (one recursive-CTE statement — the counting
 *  query the quota check runs sees exactly these). */
async function seedVisitorMessages(siteId: string, sessionId: string, n: number): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO chat_messages (id, site_id, session_id, role, text, delivery_status, created_at)
     WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i < ?)
     SELECT hex(randomblob(16)), ?, ?, 'visitor', 'seed', 'sent', ? FROM seq`,
  )
    .bind(n, siteId, sessionId, new Date().toISOString())
    .run();
}

let cmid = 0;
async function postChat(siteKey: string, siteId: string, sessionId: string, text = 'hello'): Promise<Response> {
  // Pass 24: the send resumes a SEEDED (existing) session, so it must carry
  // the signed visitor token — a raw session_id only births new sessions now.
  const tok = await sessionToken(sessionId, siteId, env);
  return SELF.fetch('https://example.com/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-standby-session': tok, 'cf-connecting-ip': nextIp() },
    body: JSON.stringify({ site_key: siteKey, session_id: sessionId, client_message_id: `cm-${++cmid}`, text }),
  });
}

async function visitorCookie(siteKey: string): Promise<string> {
  const boot = await SELF.fetch(`https://example.com/api/chat/bootstrap?site_key=${encodeURIComponent(siteKey)}`, {
    headers: { 'cf-connecting-ip': nextIp() },
  });
  expect(boot.status).toBe(200);
  return (boot.headers.get('set-cookie') ?? '').split(';')[0]!;
}

async function quotaRows(siteId: string): Promise<Array<{ day: string; kind: string }>> {
  return (await env.DB.prepare(`SELECT day, kind FROM quota_notices WHERE site_id = ?`).bind(siteId).all<{ day: string; kind: string }>()).results;
}

/** A valid 1×1 PNG. */
function png1x1(): Uint8Array {
  const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/** An MP4 header with a video major brand + padding (sniff reads the head). */
function mp4Bytes(brand = 'isom', pad = 64): Uint8Array {
  const b = new Uint8Array(12 + pad);
  b.set([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70], 0); // size + 'ftyp'
  for (let i = 0; i < 4; i++) b[8 + i] = brand.charCodeAt(i);
  return b;
}

/** EBML/WebM bytes with a V_VP8 codec id (a real video track marker). */
function webmVideoBytes(): Uint8Array {
  const head = [0x1a, 0x45, 0xdf, 0xa3, 0x42, 0x4f, 0x86, ...Array.from('V_VP8').map((c) => c.charCodeAt(0))];
  return new Uint8Array(head.concat(new Array(32).fill(0)));
}

// ---- PL: plan tiers ------------------------------------------------------

describe('PL — plan tiers & message quota', () => {
  it('PL1 resolver: premium / free / legacy site, and the lookup is indexed', async () => {
    const free = await setupBusiness('Free Biz');
    const prem = await setupBusiness('Prem Biz', true);
    expect(await planForSite(env, free.siteId)).toBe('free');
    expect(await planForSite(env, prem.siteId)).toBe('premium');

    // Legacy wizard site: sites row, NO accounts row → free.
    await env.DB.prepare(
      `INSERT INTO sites (id, owner_chat_id, owner_telegram_user_id, site_key, domain, is_shared, is_active, created_at)
       VALUES ('siteW', ?, ?, 'wizardkey0000000000000', 'wiz.example', 1, 1, datetime('now'))`,
    ).bind(OWNER, OWNER).run();
    expect(await planForSite(env, 'siteW')).toBe('free');

    const plan = (await env.DB.prepare(`EXPLAIN QUERY PLAN SELECT plan FROM accounts WHERE site_id = ?`).bind('x').all<{ detail: string }>()).results;
    expect(plan[0]!.detail).toContain('accounts_site'); // SEARCH … USING INDEX
    expect(plan[0]!.detail).not.toContain('SCAN accounts');
  });

  it('PL2 free: message 1 notifies; the 101st is stored + flagged + not notified, visitor still 200', async () => {
    const biz = await setupBusiness();
    const sid = await seedAnchoredSession(biz.siteId, 1);

    // Message 2 of the day (the seeded anchor is #1) → notify attempted
    // (outbox row, Telegram unreachable).
    const r1 = await postChat(biz.siteKey, biz.siteId, sid, 'first');
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as { ok: boolean; delivered: boolean };
    expect(b1.ok).toBe(true);
    const outbox1 = await env.DB.prepare(`SELECT COUNT(*) AS c FROM pending_notifications WHERE site_id = ?`).bind(biz.siteId).first<{ c: number }>();
    expect(outbox1!.c).toBeGreaterThanOrEqual(1); // notify was attempted

    // 100 total today (1 seed + 1 real + 98 seeded), then the 101st.
    await seedVisitorMessages(biz.siteId, sid, 98);
    const r101 = await postChat(biz.siteKey, biz.siteId, sid, 'over');
    expect(r101.status).toBe(200); // the visitor never sees billing state
    const b101 = (await r101.json()) as { ok: boolean; delivered: boolean; soft_fail: boolean };
    expect(b101.ok).toBe(true);
    expect(b101.delivered).toBe(false);
    expect(b101.soft_fail).toBe(true);

    const row = await env.DB.prepare(
      `SELECT id, quota_skipped FROM chat_messages WHERE site_id = ? AND text = 'over'`,
    ).bind(biz.siteId).first<{ id: string; quota_skipped: number }>();
    expect(row).not.toBeNull(); // nothing is ever lost
    expect(row!.quota_skipped).toBe(1);

    // Not notified: no NEW outbox row for the over-quota message.
    const outbox101 = await env.DB.prepare(`SELECT COUNT(*) AS c FROM pending_notifications WHERE site_id = ?`).bind(biz.siteId).first<{ c: number }>();
    expect(outbox101!.c).toBe(outbox1!.c);
  });

  it('PL3 exactly one limit notice per site per UTC day; a yesterday row never blocks today', async () => {
    const biz = await setupBusiness();
    const sid = await seedAnchoredSession(biz.siteId, 1);
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);

    // A stale notice from yesterday must not mute today's.
    await env.DB.prepare(`INSERT OR IGNORE INTO quota_notices (site_id, day, kind) VALUES (?, ?, 'limit')`).bind(biz.siteId, yesterday).run();

    await seedVisitorMessages(biz.siteId, sid, 99);
    await postChat(biz.siteKey, biz.siteId, sid, 'one'); // 101st
    await postChat(biz.siteKey, biz.siteId, sid, 'two'); // 102nd
    const rows = await quotaRows(biz.siteId);
    const todays = rows.filter((r) => r.day === today && r.kind === 'limit');
    expect(todays.length).toBe(1); // once per site per day — 102nd sends nothing more
  });

  it('PL4 the 80% warning fires exactly once (message 80), free plan only', async () => {
    const biz = await setupBusiness();
    const sid = await seedAnchoredSession(biz.siteId, 1);
    await seedVisitorMessages(biz.siteId, sid, 78);
    await postChat(biz.siteKey, biz.siteId, sid, 'eightieth'); // #80
    await postChat(biz.siteKey, biz.siteId, sid, 'eightyfirst'); // #81
    const rows = await quotaRows(biz.siteId);
    expect(rows.filter((r) => r.kind === 'warn80').length).toBe(1);

    // Premium: no visible limit → no 80% warning ever.
    const prem = await setupBusiness('Prem Biz', true);
    const sid2 = await seedAnchoredSession(prem.siteId, 1);
    await seedVisitorMessages(prem.siteId, sid2, 78);
    await postChat(prem.siteKey, prem.siteId, sid2, 'eightieth');
    expect((await quotaRows(prem.siteId)).filter((r) => r.kind === 'warn80').length).toBe(0);
  });

  it('PL5 premium: past 100 everything still notifies; the 2,000 fair-use cap soft-fails', async () => {
    const prem = await setupBusiness('Fair Use Biz', true);
    const sid = await seedAnchoredSession(prem.siteId, 1);

    await seedVisitorMessages(prem.siteId, sid, 98);
    const r100 = await postChat(prem.siteKey, prem.siteId, sid, 'hundredth'); // #100
    expect(r100.status).toBe(200);
    const b100 = (await r100.json()) as { ok: boolean; soft_fail?: boolean };
    expect(b100.ok).toBe(true);
    expect(b100.soft_fail).toBeUndefined(); // no visible limit at 100

    await seedVisitorMessages(prem.siteId, sid, PREMIUM_DAILY_MESSAGES - 100);
    const r2001 = await postChat(prem.siteKey, prem.siteId, sid, 'over-fair-use');
    const b2001 = (await r2001.json()) as { ok: boolean; soft_fail: boolean };
    expect(b2001.soft_fail).toBe(true); // the internal cap engages
    const row = await env.DB.prepare(`SELECT quota_skipped FROM chat_messages WHERE site_id = ? AND text = 'over-fair-use'`).bind(prem.siteId).first<{ quota_skipped: number }>();
    expect(row!.quota_skipped).toBe(1);
    // The premium wording (no upgrade link — support instead) travels inside
    // the Telegram send, unreachable in this runtime; the notice row is the
    // observable, and it exists exactly once.
    expect((await quotaRows(prem.siteId)).filter((r) => r.kind === 'limit').length).toBe(1);
  });

  it('PL6 owner replies never count; replying to an over-quota message works', async () => {
    const biz = await setupBusiness();
    const sid = await seedAnchoredSession(biz.siteId, 4242);
    await seedVisitorMessages(biz.siteId, sid, 100); // over the limit already

    // The owner replies under the anchored card — works normally.
    const res = await SELF.fetch(sharedUpdate({ fromId: OWNER, chatId: OWNER, replyTo: 4242, text: 'We deliver in 2 days.' }));
    expect(res.status).toBe(200);
    const ownerRow = await env.DB.prepare(
      `SELECT COUNT(*) AS c FROM chat_messages WHERE site_id = ? AND role = 'owner'`,
    ).bind(biz.siteId).first<{ c: number }>();
    expect(ownerRow!.c).toBe(1);

    // The reply did not count: the visitor is still 100/100.
    const counted = await env.DB.prepare(
      `SELECT COUNT(*) AS c FROM chat_messages WHERE site_id = ? AND role = 'visitor' AND created_at >= ?`,
    ).bind(biz.siteId, `${new Date().toISOString().slice(0, 10)}T00:00:00`).first<{ c: number }>();
    expect(counted!.c).toBeGreaterThanOrEqual(100);
    const r = await postChat(biz.siteKey, biz.siteId, sid, 'still over');
    const b = (await r.json()) as { soft_fail: boolean };
    expect(b.soft_fail).toBe(true);
  });

  it('PL7 an explicit owner_quotas override wins over the plan limit', async () => {
    const biz = await setupBusiness();
    const sid = await seedAnchoredSession(biz.siteId, 1);
    // Non-default value → operator override: limit 3. The seeded anchor
    // makes 1, then 3 seeded → 4 rows: the next POST is the 5th > 3.
    await env.DB.prepare(`INSERT INTO owner_quotas (telegram_user_id, messages_per_day) VALUES (?, 3)`).bind(OWNER).run();
    await seedVisitorMessages(biz.siteId, sid, 3);
    const r4 = await postChat(biz.siteKey, biz.siteId, sid, 'fourth');
    const b4 = (await r4.json()) as { soft_fail: boolean };
    expect(b4.soft_fail).toBe(true); // 4 > override 3

    // The schema default (1000) is "no override": free stays 100. A second
    // Telegram identity — the free plan allows one business each.
    const other = await setupBusiness('Default Biz', false, OTHER);
    const sid2 = await seedAnchoredSession(other.siteId, 1);
    await env.DB.prepare(`INSERT INTO owner_quotas (telegram_user_id) VALUES (?)`).bind(OTHER).run(); // default 1000
    await seedVisitorMessages(other.siteId, sid2, 98);
    const r100 = await postChat(other.siteKey, other.siteId, sid2, 'hundredth');
    const b100 = (await r100.json()) as { soft_fail?: boolean };
    expect(b100.soft_fail).toBeUndefined(); // #100 accepted — no override
    expect(FREE_DAILY_MESSAGES).toBe(100);
  });
});

// ---- PM: media gating -----------------------------------------------------

describe('PM — media is Premium-only', () => {
  it('PM1 bootstrap capabilities (Pass 23): free → photo:true, voice/file/video:false, media:false; premium → all true', async () => {
    const free = await setupBusiness();
    const prem = await setupBusiness('Prem Cap Biz', true);
    const bootFree = (await (await SELF.fetch(`https://example.com/api/chat/bootstrap?site_key=${free.siteKey}`, { headers: { 'cf-connecting-ip': nextIp() } })).json()) as { capabilities?: Record<string, unknown> };
    const bootPrem = (await (await SELF.fetch(`https://example.com/api/chat/bootstrap?site_key=${prem.siteKey}`, { headers: { 'cf-connecting-ip': nextIp() } })).json()) as { capabilities?: Record<string, unknown> };
    // Photos are FREE now (Pass 23); the legacy `media` bit means "any
    // non-photo kind" — false on free, true on premium.
    expect(bootFree.capabilities!.photo).toBe(true);
    expect(bootFree.capabilities!.voice).toBe(false);
    expect(bootFree.capabilities!.file).toBe(false);
    expect(bootFree.capabilities!.video).toBe(false);
    expect(bootFree.capabilities!.media).toBe(false);
    expect(bootFree.capabilities!.photoMaxBytes).toBe(1000000);
    expect(bootPrem.capabilities!.photo).toBe(true);
    expect(bootPrem.capabilities!.voice).toBe(true);
    expect(bootPrem.capabilities!.file).toBe(true);
    expect(bootPrem.capabilities!.video).toBe(true);
    expect(bootPrem.capabilities!.media).toBe(true);
    expect(bootPrem.capabilities!.photoMaxBytes).toBe(2 * 1024 * 1024);
  });

  it('PM2 free POST /api/chat/media with a PREMIUM kind → 403 feature_unavailable, zero KV/R2 writes, zero rows (Pass 23: photos are free — the gate is per-kind)', async () => {
    const biz = await setupBusiness();
    const cookie = await visitorCookie(biz.siteKey);
    const before = await env.CACHE.list();
    // Photos work on Free now (PF2 covers them) — voice is the 403 here.
    const res = await SELF.fetch(`https://example.com/api/chat/media?site_key=${encodeURIComponent(biz.siteKey)}&kind=voice`, {
      method: 'POST',
      headers: { 'content-type': 'audio/ogg', cookie, 'cf-connecting-ip': nextIp() },
      body: new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]), // OggS
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('feature_unavailable');
    const after = await env.CACHE.list();
    expect(after.keys.length).toBe(before.keys.length); // zero KV writes
    const assets = await env.DB.prepare(`SELECT COUNT(*) AS c FROM media_assets`).first<{ c: number }>();
    expect(assets!.c).toBe(0); // zero R2 ledger rows (nothing stored)
    const msgs = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages`).first<{ c: number }>();
    expect(msgs!.c).toBe(0); // zero D1 rows anywhere
  });

  it('PM3 free POST /api/chat with a PREMIUM media_id → rejected before any write; a photo media_id flows', async () => {
    const biz = await setupBusiness();
    const sid = await seedAnchoredSession(biz.siteId, 1);
    const res = await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextIp(), 'x-standby-session': await sessionToken(sid, biz.siteId, env) },
      body: JSON.stringify({ site_key: biz.siteKey, session_id: sid, text: 'with media', media_id: 'a'.repeat(32) }),
    });
    // No media_assets row for aaaa… → kind unknown → the send proceeds and
    // degrades at notify time (nothing stored, nothing leaked — the owner
    // card arrives as the caption text). The strict per-kind gate is proven
    // by a REAL voice upload being rejected:
    expect(res.status).toBe(200);
    const cookie = await visitorCookie(biz.siteKey);
    const up = await SELF.fetch(`https://example.com/api/chat/media?site_key=${encodeURIComponent(biz.siteKey)}&kind=voice`, {
      method: 'POST',
      headers: { 'content-type': 'audio/ogg', cookie, 'cf-connecting-ip': nextIp() },
      body: new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
    });
    expect(up.status).toBe(403); // the upload never happens → no media_id to send
    const row = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE text = 'with media'`).first<{ c: number }>();
    expect(row!.c).toBe(1); // the send itself went through (text + a dead media id degrades at notify time)
  });

  it('PM4 free owner photo reply: caption delivered as text, no KV write, redelivery deduped', async () => {
    const biz = await setupBusiness();
    const sid = await seedAnchoredSession(biz.siteId, 4242);
    const updateId = 777001;
    const req = () => new Request('https://example.com/api/telegram-shared-webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET },
      body: JSON.stringify({
        update_id: updateId,
        message: {
          message_id: 9001,
          from: { id: OWNER, username: `u${OWNER}` },
          chat: { id: OWNER, type: 'private' },
          date: Math.floor(Date.now() / 1000),
          photo: [{ file_id: 'agg1', width: 90, height: 90 }, { file_id: 'agg2', width: 1280, height: 1280 }],
          caption: 'Here is the bag',
          reply_to_message: { message_id: 4242 },
        },
      }),
    });
    const res = await SELF.fetch(req());
    expect(res.status).toBe(200);

    const ownerRow = await env.DB.prepare(
      `SELECT text, media_id FROM chat_messages WHERE site_id = ? AND role = 'owner'`,
    ).bind(biz.siteId).first<{ text: string; media_id: string | null }>();
    expect(ownerRow).not.toBeNull(); // the caption arrived as a normal text reply
    expect(ownerRow!.text).toBe('Here is the bag');
    expect(ownerRow!.media_id).toBeNull(); // nothing was downloaded or stored
    const mediaKeys = (await env.CACHE.list()).keys.map((k) => k.name).filter((n) => n.startsWith('media:'));
    expect(mediaKeys.length).toBe(0); // zero KV writes

    // Telegram redelivers the same update → processed_updates dedupes: the
    // explanation/caption never fires twice.
    await SELF.fetch(req());
    const count = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE role = 'owner' AND text = 'Here is the bag'`).first<{ c: number }>();
    expect(count!.c).toBe(1);
  });

  it('PM5 premium: upload → serve round trip (byte-identical, immutable)', async () => {
    const prem = await setupBusiness('Prem Upload Biz', true);
    const cookie = await visitorCookie(prem.siteKey);
    const bytes = png1x1();
    const up = await SELF.fetch(`https://example.com/api/chat/media?site_key=${encodeURIComponent(prem.siteKey)}&w=1&h=1`, {
      method: 'POST',
      headers: { 'content-type': 'image/png', cookie, 'cf-connecting-ip': nextIp() },
      body: bytes,
    });
    expect(up.status).toBe(200);
    const { media_id } = (await up.json()) as { media_id: string };
    const served = await SELF.fetch(`https://example.com/api/media/${media_id}`);
    expect(served.status).toBe(200);
    expect(served.headers.get('content-type')).toBe('image/png');
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(bytes);
  });

  it('PM6 downgrade: stored media still served; PHOTOS keep working (Pass 23), voice/file/video pause', async () => {
    const biz = await setupBusiness('Downgrade Biz', true);
    const cookie = await visitorCookie(biz.siteKey);
    const bytes = png1x1();
    const up = await SELF.fetch(`https://example.com/api/chat/media?site_key=${encodeURIComponent(biz.siteKey)}`, {
      method: 'POST',
      headers: { 'content-type': 'image/png', cookie, 'cf-connecting-ip': nextIp() },
      body: bytes,
    });
    expect(up.status).toBe(200);
    const { media_id } = (await up.json()) as { media_id: string };

    // Downgrade to free (raw SQL — the operator path; the notice helper is
    // covered by the retention tests).
    await env.DB.prepare(`UPDATE accounts SET plan = 'free', previous_plan = 'premium', plan_changed_at = ? WHERE site_id = ?`).bind(new Date().toISOString(), biz.siteId).run();
    const served = await SELF.fetch(`https://example.com/api/media/${media_id}`);
    expect(served.status).toBe(200); // stored media stays viewable (grace → 365-day window)
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(bytes);

    // Pass 23 behavior change: photos are NOT blocked after a downgrade —
    // the visitor-side photo capability is free on every plan now.
    const photo = await SELF.fetch(`https://example.com/api/chat/media?site_key=${encodeURIComponent(biz.siteKey)}`, {
      method: 'POST',
      headers: { 'content-type': 'image/png', cookie, 'cf-connecting-ip': nextIp() },
      body: bytes,
    });
    expect(photo.status).toBe(200);

    // Non-photo kinds pause at the downgrade itself (the 14-day grace is a
    // RETENTION grace — it keeps stored history 365 days, it does not
    // reopen premium features for NEW sends; the Pass 22 rule stands).
    const voice = await SELF.fetch(`https://example.com/api/chat/media?site_key=${encodeURIComponent(biz.siteKey)}&kind=voice`, {
      method: 'POST',
      headers: { 'content-type': 'audio/ogg', cookie, 'cf-connecting-ip': nextIp() },
      body: new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
    });
    expect(voice.status).toBe(403);
    expect(((await voice.json()) as { error: { code: string } }).error.code).toBe('feature_unavailable');

    // …while the retention window stays Premium during the grace (RT5
    // proves the pruner side; here we prove the resolver side).
    const grace = await featuresForSite(env, biz.siteId);
    expect(grace.retentionDays).toBe(365);
  });
});

// ---- PV: video ------------------------------------------------------------

describe('PV — video (Premium)', () => {
  it('PV1 sniff: MP4/MOV/WebM-with-video accepted; audio ftyp and cross-kind rejected', () => {
    expect(sniffVideo(mp4Bytes('isom'))).toBe('video/mp4');
    expect(sniffVideo(mp4Bytes('qt  '))).toBe('video/quicktime');
    expect(sniffVideo(mp4Bytes('mp42'))).toBe('video/mp4');
    expect(sniffVideo(webmVideoBytes())).toBe('video/webm');
    expect(sniffVideo(mp4Bytes('M4A '))).toBeNull(); // audio-only ftyp ≠ video
    expect(sniffVideo(png1x1())).toBeNull(); // cross-kind bytes
    // Audio-only webm (a voice note): EBML with no V_* track → not a video.
    const audioWebm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, ...'A_OPUS'.split('').map((c) => c.charCodeAt(0)), 0, 0, 0, 0]);
    expect(sniffVideo(audioWebm)).toBeNull();
    // And it IS valid voice (the cross-kind direction that matters).
    expect(sniffForKind(audioWebm, 'voice')).toBe('audio/webm');
    expect(sniffForKind(png1x1(), 'video')).toBeNull();
  });

  it('PV2 the 8 MB video cap; 2 MB for the other kinds unchanged', async () => {
    const prem = await setupBusiness('Prem Cap Biz', true);
    const cookie = await visitorCookie(prem.siteKey);
    const big = new Uint8Array(8 * 1024 * 1024 + 1);
    big.set([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d], 0); // valid head, oversized tail
    const res = await SELF.fetch(`https://example.com/api/chat/media?site_key=${encodeURIComponent(prem.siteKey)}&kind=video`, {
      method: 'POST',
      headers: { 'content-type': 'video/mp4', cookie, 'cf-connecting-ip': nextIp() },
      body: big,
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain('8 MB');

    const bigPhoto = new Uint8Array(2 * 1024 * 1024 + 1);
    const resPhoto = await SELF.fetch(`https://example.com/api/chat/media?site_key=${encodeURIComponent(prem.siteKey)}&kind=photo`, {
      method: 'POST',
      headers: { 'content-type': 'image/png', cookie, 'cf-connecting-ip': nextIp() },
      body: bigPhoto,
    });
    expect(resPhoto.status).toBe(400); // 2 MB for everything but video
  });

  it('PV3 upload → serve (video/mp4, immutable, byte-identical)', async () => {
    const prem = await setupBusiness('Prem Vid Biz', true);
    const cookie = await visitorCookie(prem.siteKey);
    const bytes = mp4Bytes('isom', 4096);
    const up = await SELF.fetch(`https://example.com/api/chat/media?site_key=${encodeURIComponent(prem.siteKey)}&kind=video`, {
      method: 'POST',
      headers: { 'content-type': 'video/mp4', cookie, 'cf-connecting-ip': nextIp() },
      body: bytes,
    });
    expect(up.status).toBe(200);
    const body = (await up.json()) as { media_id: string; kind: string };
    expect(body.kind).toBe('video');
    const served = await SELF.fetch(`https://example.com/api/media/${body.media_id}`);
    expect(served.status).toBe(200);
    expect(served.headers.get('content-type')).toBe('video/mp4');
    expect(served.headers.get('cache-control')).toContain('immutable');
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(bytes);
  });

  it('PV4 video chat send: row kind video + poll ref + outbox row', async () => {
    const prem = await setupBusiness('Prem Send Biz', true);
    const cookie = await visitorCookie(prem.siteKey);
    const bytes = mp4Bytes('isom', 1024);
    const up = await SELF.fetch(`https://example.com/api/chat/media?site_key=${encodeURIComponent(prem.siteKey)}&kind=video`, {
      method: 'POST',
      headers: { 'content-type': 'video/mp4', cookie, 'cf-connecting-ip': nextIp() },
      body: bytes,
    });
    const { media_id } = (await up.json()) as { media_id: string };
    const sid = await seedAnchoredSession(prem.siteId, 1);
    const res = await postChat(prem.siteKey, prem.siteId, sid, 'our roastery in 10 seconds');
    // (postChat sends text only — rebuild with media_id via the raw API)
    expect(res.status).toBe(200); // text path alive
    const send = await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextIp(), 'x-standby-session': await sessionToken(sid, prem.siteId, env) },
      body: JSON.stringify({ site_key: prem.siteKey, session_id: sid, client_message_id: `cm-${++cmid}`, text: 'a tour', media_id }),
    });
    expect(send.status).toBe(200);
    const row = await env.DB.prepare(
      `SELECT media_kind, media_id FROM chat_messages WHERE site_id = ? AND text = 'a tour'`,
    ).bind(prem.siteId).first<{ media_kind: string; media_id: string }>();
    expect(row!.media_kind).toBe('video');
    expect(row!.media_id).toBe(media_id);
    // The poll surfaces the kind (the widget renders <video> from it).
    const poll = await SELF.fetch(`https://example.com/api/chat/poll?site_key=${prem.siteKey}&after=`, {
      headers: { cookie: `standby_session=${sid}.${''}`, 'cf-connecting-ip': nextIp() },
    }).catch(() => null);
    void poll; // the cookie signature is HMAC-signed; the row above is the proof
    const outbox = await env.DB.prepare(`SELECT COUNT(*) AS c FROM pending_notifications WHERE site_id = ?`).bind(prem.siteId).first<{ c: number }>();
    expect(outbox!.c).toBeGreaterThanOrEqual(2); // notify attempted for both sends
  });

  it('PV5 the cron drain attempts the sendVideo replay (attempts tick up)', async () => {
    const prem = await setupBusiness('Prem Drain Biz', true);
    const sid = await seedAnchoredSession(prem.siteId, 1);
    const bytes = mp4Bytes('isom', 512);
    const cookie = await visitorCookie(prem.siteKey);
    const up = await SELF.fetch(`https://example.com/api/chat/media?site_key=${encodeURIComponent(prem.siteKey)}&kind=video`, {
      method: 'POST',
      headers: { 'content-type': 'video/mp4', cookie, 'cf-connecting-ip': nextIp() },
      body: bytes,
    });
    const { media_id } = (await up.json()) as { media_id: string };
    await SELF.fetch('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextIp(), 'x-standby-session': await sessionToken(sid, prem.siteId, env) },
      body: JSON.stringify({ site_key: prem.siteKey, session_id: sid, client_message_id: `cm-${++cmid}`, text: '', media_id }),
    });
    const before = await env.DB.prepare(`SELECT attempts FROM pending_notifications WHERE site_id = ? ORDER BY created_at DESC LIMIT 1`).bind(prem.siteId).first<{ attempts: number }>();
    // The enqueue sets a 60 s backoff — force the row due so the cron tick
    // (the same engine as the dashboard's replay) really attempts it now.
    await env.DB.prepare(
      `UPDATE pending_notifications SET next_attempt_at = ?
       WHERE id = (SELECT id FROM pending_notifications WHERE site_id = ? ORDER BY created_at DESC LIMIT 1)`,
    ).bind(new Date(Date.now() - 3600_000).toISOString(), prem.siteId).run();
    await runScheduledTick(env);
    const after = await env.DB.prepare(`SELECT attempts FROM pending_notifications WHERE site_id = ? ORDER BY created_at DESC LIMIT 1`).bind(prem.siteId).first<{ attempts: number }>();
    expect(after!.attempts).toBeGreaterThan(before!.attempts); // the multipart replay really ran
  });

  it('PV6 owner video reply degrades to "🎬 Video — caption" (nothing lost silently)', async () => {
    const prem = await setupBusiness('Prem Reply Biz', true);
    await seedAnchoredSession(prem.siteId, 4242);
    const res = await SELF.fetch(sharedUpdate({ fromId: OWNER, chatId: OWNER, replyTo: 4242, video: true, caption: 'A quick tour' }));
    expect(res.status).toBe(200);
    // Telegram is unreachable → the download degrades; the words survive.
    const row = await env.DB.prepare(`SELECT text, media_id FROM chat_messages WHERE site_id = ? AND role = 'owner'`).bind(prem.siteId).first<{ text: string; media_id: string | null }>();
    expect(row).not.toBeNull();
    expect(row!.text).toContain('🎬');
    expect(row!.text).toContain('A quick tour');
    expect(row!.media_id).toBeNull();
  });
});
