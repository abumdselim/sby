// Retention tests (Pass 23):
//   RT1  Free: a 16-day-old message/lead/session is pruned, a 14-day-old
//        kept; an 8-day-old photo is pruned (D1 row + R2 object) and
//        /api/media/:id → 404
//   RT2  Premium: 364 days kept, 366 pruned; the R2 object is deleted with
//        its row
//   RT3  the pruner is batched and bounded: >1 tick of backlog continues
//        next tick; the delete rides an INDEX (EXPLAIN)
//   RT4  the pre-deletion owner warning fires at most once per 7 days
//   RT5  upgrade keeps everything stored; downgrade grace = 14 days of
//        Premium windows, then Free windows; the grace-end notice fires once
//
// Test-env note: api.telegram.org is unreachable — notices are observable
// through their quota_notices dedupe rows (the INSERT OR IGNORE is the send
// gate), never through actual Telegram deliveries.

import { env, exports } from 'cloudflare:workers';
import { describe, it, expect, beforeEach } from 'vitest';
import { runScheduledTick, reconcileOrphans } from '../src/handlers/scheduled';
import { featuresForSite, DOWNGRADE_GRACE_DAYS, FREE_RETENTION_DAYS, FREE_PHOTO_RETENTION_DAYS, PREMIUM_RETENTION_DAYS } from '../src/lib/plan';

const SELF = (exports as unknown as { default: { fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response> } }).default;
const SECRET = 'test-shared-secret';
let ownerSeq = 820;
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

async function setupBusiness(name = 'Retention Biz', premium = false): Promise<{ siteId: string; siteKey: string }> {
  const OWNER = ownerSeq++;
  const reg = await SELF.fetch('https://example.com/api/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextLoginIp() },
    body: JSON.stringify({ business_name: name, logo: null, email: null, phone: null, password: 'rt-pass-123' }),
  });
  expect(reg.status).toBe(200);
  const regBody = (await reg.json()) as { ok: boolean; user_id: string; site_id: string };
  await SELF.fetch(sharedUpdate({ fromId: OWNER, chatId: OWNER, text: regBody.user_id }));
  if (premium) {
    await env.DB.prepare(`UPDATE accounts SET plan = 'premium' WHERE site_id = ?`).bind(regBody.site_id).run();
  }
  const site = await env.DB.prepare(`SELECT site_key FROM sites WHERE id = ?`).bind(regBody.site_id).first<{ site_key: string }>();
  return { siteId: regBody.site_id, siteKey: site!.site_key };
}

function sharedUpdate(opts: { fromId: number; chatId: number; text: string }): Request {
  const message = {
    message_id: Math.floor(Math.random() * 100000),
    from: { id: opts.fromId, username: `u${opts.fromId}` },
    chat: { id: opts.chatId, type: 'private' },
    date: Math.floor(Date.now() / 1000),
    text: opts.text,
  };
  return new Request('https://example.com/api/telegram-shared-webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET },
    body: JSON.stringify({ update_id: Math.floor(Math.random() * 100000000), message }),
  });
}

function png1x1(): Uint8Array {
  const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const bin = atob(b64);
  return new Uint8Array([...bin].map((c) => c.charCodeAt(0)));
}

/** Seed one visitor + session + message with a custom created_at. */
async function seedOldMessage(siteId: string, ageDays: number): Promise<{ sessionId: string; messageId: string }> {
  const sessionId = crypto.randomUUID();
  const visitorId = crypto.randomUUID();
  const messageId = crypto.randomUUID();
  const ts = new Date(Date.now() - ageDays * 86_400_000).toISOString();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO visitors (id, site_id, display_name, email, first_seen, last_active) VALUES (?, ?, 'Old Lead', 'old@x.com', ?, ?)`)
      .bind(visitorId, siteId, ts, ts),
    env.DB.prepare(`INSERT INTO sessions (id, site_id, visitor_id, page_url, last_message_at, created_at) VALUES (?, ?, ?, '/old', ?, ?)`)
      .bind(sessionId, siteId, visitorId, ts, ts),
    env.DB.prepare(
      `INSERT INTO chat_messages (id, site_id, session_id, role, text, delivery_status, created_at)
       VALUES (?, ?, ?, 'visitor', 'old message', 'sent', ?)`,
    ).bind(messageId, siteId, sessionId, ts),
  ]);
  return { sessionId, messageId };
}

/** Store a photo directly through the MediaStore (bypasses the upload HTTP
 *  path so age can be back-dated in the ledger). */
async function seedOldPhoto(siteId: string, ageDays: number): Promise<{ id: string; r2Key: string }> {
  const { putMediaObject } = await import('../src/lib/mediaStore');
  const ref = await putMediaObject(env, siteId, png1x1(), 'image/png', { kind: 'photo', w: 1, h: 1 });
  const created = new Date(Date.now() - ageDays * 86_400_000).toISOString();
  await env.DB.prepare(`UPDATE media_assets SET created_at = ? WHERE id = ?`).bind(created, ref.id).run();
  return { id: ref.id, r2Key: ref.key! };
}

describe('RT — retention (Pass 23)', () => {
  it('RT1 Free: 16-day-old chat/lead/session pruned, 14-day-old kept; 8-day-old photo pruned (row + R2 object) and /api/media → 404', async () => {
    const biz = await setupBusiness('Free Retention', false);
    const old16 = await seedOldMessage(biz.siteId, 16);
    const kept14 = await seedOldMessage(biz.siteId, 14);
    const oldPhoto = await seedOldPhoto(biz.siteId, FREE_PHOTO_RETENTION_DAYS + 1); // 8 days
    const newPhoto = await seedOldPhoto(biz.siteId, FREE_PHOTO_RETENTION_DAYS - 1); // 6 days

    await runScheduledTick(env);

    const gone = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE id = ?`).bind(old16.messageId).first<{ c: number }>();
    expect(gone!.c).toBe(0);
    const kept = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE id = ?`).bind(kept14.messageId).first<{ c: number }>();
    expect(kept!.c).toBe(1);
    // The emptied session + its lead go too.
    const sess = await env.DB.prepare(`SELECT COUNT(*) AS c FROM sessions WHERE id = ?`).bind(old16.sessionId).first<{ c: number }>();
    expect(sess!.c).toBe(0);
    const keptSess = await env.DB.prepare(`SELECT COUNT(*) AS c FROM sessions WHERE id = ?`).bind(kept14.sessionId).first<{ c: number }>();
    expect(keptSess!.c).toBe(1);

    // The photo: row AND R2 object gone; the serve path 404s.
    const photoRow = await env.DB.prepare(`SELECT COUNT(*) AS c FROM media_assets WHERE id = ?`).bind(oldPhoto.id).first<{ c: number }>();
    expect(photoRow!.c).toBe(0);
    const obj = await env.MEDIA_BUCKET.get(oldPhoto.r2Key);
    expect(obj).toBeNull();
    const served = await SELF.fetch(`https://example.com/api/media/${oldPhoto.id}`);
    expect(served.status).toBe(404);
    // The 6-day photo is untouched.
    const keptPhoto = await SELF.fetch(`https://example.com/api/media/${newPhoto.id}`);
    expect(keptPhoto.status).toBe(200);
    // The byte counter decremented by exactly the deleted photo's size.
    const counter = await env.DB.prepare(`SELECT media_bytes FROM site_storage WHERE site_id = ?`).bind(biz.siteId).first<{ media_bytes: number }>();
    expect(counter!.media_bytes).toBe(png1x1().byteLength); // one photo's bytes remain
  });

  it('RT2 Premium: 364 days kept, 366 pruned; the R2 object is deleted with its row', async () => {
    const biz = await setupBusiness('Prem Retention', true);
    const kept = await seedOldMessage(biz.siteId, 364);
    const gone = await seedOldMessage(biz.siteId, 366);
    const oldPhoto = await seedOldPhoto(biz.siteId, PREMIUM_RETENTION_DAYS + 1);

    await runScheduledTick(env);

    expect((await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE id = ?`).bind(kept.messageId).first<{ c: number }>())!.c).toBe(1);
    expect((await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE id = ?`).bind(gone.messageId).first<{ c: number }>())!.c).toBe(0);
    expect((await env.DB.prepare(`SELECT COUNT(*) AS c FROM media_assets WHERE id = ?`).bind(oldPhoto.id).first<{ c: number }>())!.c).toBe(0);
    expect(await env.MEDIA_BUCKET.get(oldPhoto.r2Key)).toBeNull();
  });

  it('RT3 the pruner is batched and bounded — a backlog continues next tick — and deletes ride an index', async () => {
    const biz = await setupBusiness('Batch Retention', false);
    // The session must SURVIVE the tick (fresh last_message_at — e.g. an
    // active conversation) while carrying a huge OLD backlog: chat_messages
    // cascade-deletes with its session, so only a live session makes the
    // per-tick row budget for messages observable.
    const sid = crypto.randomUUID();
    const vid = crypto.randomUUID();
    const now = new Date().toISOString();
    const oldTs = new Date(Date.now() - 30 * 86_400_000).toISOString();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO visitors (id, site_id, display_name, first_seen, last_active) VALUES (?, ?, 'Bulk', ?, ?)`).bind(vid, biz.siteId, now, now),
      env.DB.prepare(`INSERT INTO sessions (id, site_id, visitor_id, page_url, last_message_at, created_at) VALUES (?, ?, ?, '/', ?, ?)`).bind(sid, biz.siteId, vid, now, now),
      env.DB.prepare(`INSERT INTO chat_messages (id, site_id, session_id, role, text, delivery_status, created_at) VALUES (?, ?, ?, 'visitor', 'live', 'sent', ?)`)
        .bind(crypto.randomUUID(), biz.siteId, sid, now),
    ]);
    await env.DB.prepare(
      `INSERT INTO chat_messages (id, site_id, session_id, role, text, delivery_status, created_at)
       WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i < ?)
       SELECT hex(randomblob(16)), ?, ?, 'visitor', 'bulk', 'sent', ? FROM seq`,
    ).bind(2200, biz.siteId, sid, oldTs).run();

    await runScheduledTick(env); // tick 1: deletes at most PRUNE_MAX_ROWS_PER_TICK
    const after1 = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE site_id = ? AND text = 'bulk'`).bind(biz.siteId).first<{ c: number }>();
    expect(after1!.c).toBeGreaterThan(0); // bounded — not everything in one tick
    expect(after1!.c).toBeLessThanOrEqual(220); // the cap's tail (2200 seeded − 2000 deleted)

    await runScheduledTick(env); // tick 2: continues
    await runScheduledTick(env);
    const after3 = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE site_id = ? AND text = 'bulk'`).bind(biz.siteId).first<{ c: number }>();
    expect(after3!.c).toBe(0); // resumed to completion, nothing skipped
    // The live message survived all of it.
    const live = await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE site_id = ? AND text = 'live'`).bind(biz.siteId).first<{ c: number }>();
    expect(live!.c).toBe(1);

    // The delete plan is an index search on (site_id, created_at).
    const plan = await env.DB.prepare(
      `EXPLAIN QUERY PLAN SELECT id FROM chat_messages WHERE site_id = ? AND created_at < ?`,
    ).bind(biz.siteId, oldTs).all<{ detail: string }>();
    const detail = plan.results.map((x) => x.detail).join(' | ');
    expect(detail).toContain('SEARCH chat_messages USING INDEX chat_msg_site_time');
  });

  it('RT4 the pre-deletion warning fires at most once per 7 days (dedupe row, owner only)', async () => {
    const biz = await setupBusiness('Warn Retention', false);
    // Content older than (window − 2 days) = 13 days → deletion within 2 days.
    await seedOldMessage(biz.siteId, 14);

    await runScheduledTick(env);
    const rows1 = await env.DB.prepare(`SELECT day, kind FROM quota_notices WHERE site_id = ? AND kind = 'retention'`).bind(biz.siteId).all<{ day: string; kind: string }>();
    expect(rows1.results).toHaveLength(1);

    await runScheduledTick(env); // same week → no second warning
    const rows2 = await env.DB.prepare(`SELECT COUNT(*) AS c FROM quota_notices WHERE site_id = ? AND kind = 'retention'`).bind(biz.siteId).first<{ c: number }>();
    expect(rows2!.c).toBe(1);

    // Nothing to delete soon → no row at all.
    const fresh = await setupBusiness('Fresh Retention', false);
    await seedOldMessage(fresh.siteId, 1);
    await runScheduledTick(env);
    const rows3 = await env.DB.prepare(`SELECT COUNT(*) AS c FROM quota_notices WHERE site_id = ? AND kind = 'retention'`).bind(fresh.siteId).first<{ c: number }>();
    expect(rows3!.c).toBe(0);
  });

  it('RT5 upgrade keeps everything stored; downgrade grace = 14 days of Premium windows, then Free windows; grace-end notice once', async () => {
    const biz = await setupBusiness('Grace Biz', false);
    const msg = await seedOldMessage(biz.siteId, 60); // older than the Free window
    await runScheduledTick(env);
    expect((await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE id = ?`).bind(msg.messageId).first<{ c: number }>())!.c).toBe(0);
    expect((await env.DB.prepare(`SELECT COUNT(*) AS c FROM sessions WHERE id = ?`).bind(msg.sessionId).first<{ c: number }>())!.c).toBe(0);

    // UPGRADE: 365-day retention applies immediately to whatever is stored.
    const msg2 = await seedOldMessage(biz.siteId, 300);
    await env.DB.prepare(`UPDATE accounts SET plan = 'premium', previous_plan = 'free', plan_changed_at = ? WHERE site_id = ?`).bind(new Date().toISOString(), biz.siteId).run();
    await runScheduledTick(env);
    expect((await env.DB.prepare(`SELECT COUNT(*) AS c FROM chat_messages WHERE id = ?`).bind(msg2.messageId).first<{ c: number }>())!.c).toBe(1);

    // DOWNGRADE: the grace keeps Premium windows for 14 days.
    await env.DB.prepare(`UPDATE accounts SET plan = 'free', previous_plan = 'premium', plan_changed_at = ? WHERE site_id = ?`).bind(new Date().toISOString(), biz.siteId).run();
    const graceFeatures = await featuresForSite(env, biz.siteId);
    expect(graceFeatures.retentionDays).toBe(PREMIUM_RETENTION_DAYS);
    expect(graceFeatures.photoRetentionDays).toBe(PREMIUM_RETENTION_DAYS);
    expect(graceFeatures.monthlyReport).toBe(false); // reports stop at the flip

    // The grace-END warning fires once when ≤2 days remain.
    await env.DB.prepare(`UPDATE accounts SET plan_changed_at = ? WHERE site_id = ?`)
      .bind(new Date(Date.now() - (DOWNGRADE_GRACE_DAYS - 2) * 86_400_000).toISOString(), biz.siteId).run();
    await runScheduledTick(env);
    const g1 = await env.DB.prepare(`SELECT COUNT(*) AS c FROM quota_notices WHERE site_id = ? AND kind = 'grace_end'`).bind(biz.siteId).first<{ c: number }>();
    expect(g1!.c).toBe(1);
    await runScheduledTick(env);
    const g2 = await env.DB.prepare(`SELECT COUNT(*) AS c FROM quota_notices WHERE site_id = ? AND kind = 'grace_end'`).bind(biz.siteId).first<{ c: number }>();
    expect(g2!.c).toBe(1);

    // After the grace: Free windows return.
    await env.DB.prepare(`UPDATE accounts SET plan_changed_at = ? WHERE site_id = ?`)
      .bind(new Date(Date.now() - (DOWNGRADE_GRACE_DAYS + 1) * 86_400_000).toISOString(), biz.siteId).run();
    const freeFeatures = await featuresForSite(env, biz.siteId);
    expect(freeFeatures.retentionDays).toBe(FREE_RETENTION_DAYS);
    expect(freeFeatures.photoRetentionDays).toBe(FREE_PHOTO_RETENTION_DAYS);
  });

  it('R2-1 legacy KV media (no ledger row) still serves; the reconcile sweep removes an orphan object', async () => {
    const biz = await setupBusiness('Legacy KV', false);
    // A Pass 17–22 style object: KV only, no media_assets row.
    const id = 'a'.repeat(32);
    await env.CACHE.put(`media:${id}`, png1x1(), { metadata: { t: 'image/png', w: 1, h: 1, k: 'photo' } });
    const served = await SELF.fetch(`https://example.com/api/media/${id}`);
    expect(served.status).toBe(200);
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(png1x1());

    // An orphan R2 object (row deleted mid-crash) → the weekly sweep removes it.
    const { putMediaObject } = await import('../src/lib/mediaStore');
    const ref = await putMediaObject(env, biz.siteId, png1x1(), 'image/png', { kind: 'photo' });
    await env.DB.prepare(`DELETE FROM media_assets WHERE id = ?`).bind(ref.id).run();
    // A Sunday 00:00 UTC clock for the sweep gate.
    const sunday = new Date(Date.UTC(2026, 11, 20, 0, 0, 0)); // 2026-12-20 is a Sunday
    await reconcileOrphans(env, sunday);
    expect(await env.MEDIA_BUCKET.get(ref.key!)).toBeNull();

    // Range request → 206 with the exact window.
    const up = await putMediaObject(env, biz.siteId, png1x1(), 'image/png', { kind: 'photo' });
    const range = await SELF.fetch(`https://example.com/api/media/${up.id}`, { headers: { range: 'bytes=0-9' } });
    expect(range.status).toBe(206);
    expect(range.headers.get('content-range')).toContain(`/`);
    expect(new Uint8Array(await range.arrayBuffer()).byteLength).toBe(10);
  });
});
