// Standby — visitor-facing chat API.
//   GET  /api/chat/bootstrap?site_key=...  → config + history + session cookie
//   POST /api/chat                          → send (idempotent by client_message_id)
//   GET  /api/chat/poll?session&after        → messages after cursor, capped 25
// Order of defenses (cheapest first, all BEFORE any D1 write):
// honeypot → schema/length → per-session DO limits → per-IP DO limits →
// new-session cooldown → owner quota. Commit point = the D1 batch; after
// that everything (Telegram send) is reconciliation via the outbox.

import type { Env, SiteRow, SiteConfigRow, SessionRow, ChatMessageRow, VisitorRow } from '../lib/types';
import { ApiError, jsonOk, jsonErr, newId, newSiteKey, nowIso } from '../lib/types';
import { ipHash, sealSecret } from '../lib/crypto';
import { sanitizeText, CLIENT_TEXT_CAP } from '../lib/sanitize';
import { sendOwnerNotification, sendOwnerMediaNotification, callBotApi, type OwnerMediaPayload } from '../lib/telegram';
import { checkLimits, SESSION_LIMITS, IP_LIMITS, NEW_SESSION_COOLDOWN, MEDIA_SESSION_LIMITS, MEDIA_IP_LIMITS } from '../lib/ratelimit';
import type { RoomApi, RateLimiter } from '../lib/ratelimit';
import { enqueueOutbox, enqueueOutboxStmt } from '../lib/outbox';
import { MEDIA_ID_RE, MEDIA_MAX_BYTES, maxBytesForKind, mediaKey, sniffForKind, clampDim, clampDur, putMedia, sanitizeMediaName, kindFromMeta, type MediaMeta, type MediaKind } from '../lib/media';
import { planForSite, dailyLimitFor, warnThreshold, FREE_DAILY_MESSAGES } from '../lib/plan';
import { tokenFor } from './telegramWebhook';

const HISTORY_CAP = 25;
const SESSION_COOKIE = 'standby_session';

interface ChatPostBody {
  site_key?: string;
  session_id?: string;
  client_message_id?: string;
  name?: string;
  text?: string;
  page_url?: string;
  email?: string; // optional lead details (shown in dashboard/Mini App)
  phone?: string;
  website?: string; // honeypot — any value = bot
  media_id?: string; // media exchange: uploaded via POST /api/chat/media (photo/voice/file)
}

// ---- bootstrap ----
export async function handleBootstrap(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const siteKey = url.searchParams.get('site_key') ?? '';
  const site = await lookupSite(env, siteKey);
  if (!site || !site.is_active) throw new ApiError(404, 'invalid_site_key', 'unknown site');

  const cfg = await lookupConfig(env, site.id);
  const offline = isOfflineNow(cfg);

  // Plan capability (Pass 22): media buttons exist only on premium sites.
  // Nothing else about the plan reaches the visitor — no limit, no wording.
  const media = (await planForSite(env, site.id)) === 'premium';

  // Session restored from a signed cookie set HERE — never from a client-sent
  // session id, so sessions can't be hijacked by guessing.
  let sessionId: string | null | undefined = await readSessionCookie(request, site.id, env);
  let history: ChatMessageRow[] = [];
  let visitorName: string | null = null;
  if (sessionId) {
    const sess = await env.DB.prepare(`SELECT * FROM sessions WHERE id = ? AND site_id = ?`)
      .bind(sessionId, site.id)
      .first<SessionRow>();
    if (sess) {
      history = await env.DB.prepare(
        `SELECT * FROM chat_messages WHERE session_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
        .bind(sessionId, HISTORY_CAP)
        .all<ChatMessageRow>()
        .then((r) => r.results.reverse());
      const v = await env.DB.prepare(`SELECT display_name FROM visitors WHERE id = ?`)
        .bind(sess.visitor_id)
        .first<{ display_name: string | null }>();
      visitorName = v?.display_name ?? null;
    } else {
      sessionId = undefined;
    }
  }

  const res = jsonOk({
    greeting: cfg.greeting,
    color: cfg.accent_color,
    position: cfg.position,
    offline,
    capabilities: { media },
    session_id: sessionId ?? null,
    visitor_name: visitorName,
    history: history.map(serializeMessage),
  });
  if (!sessionId) {
    // Provision the session + visitor lazily on first send; here we only
    // promise a cookie with a fresh (not-yet-created) session id.
    const sid = newId();
    res.headers.append('set-cookie', await sessionCookie(sid, site.id, env));
    // Do not persist yet — POST /api/chat creates the rows atomically.
  }
  return res;
}

// ---- send ----
export async function handleChatPost(request: Request, env: Env): Promise<Response> {
  const started = Date.now();
  const body = (await request.json().catch(() => null)) as ChatPostBody | null;
  // text OR media — a photo may travel without a caption.
  if (!body?.site_key || (!body.text && !body.media_id)) throw new ApiError(400, 'bad_request', 'site_key and text required');

  // Honeypot: any value → respond { ok: true } and store nothing.
  if (body.website) {
    return jsonOk({ delivered: false, silent: true });
  }

  const site = await lookupSite(env, body.site_key);
  if (!site || !site.is_active) throw new ApiError(404, 'invalid_site_key', 'unknown site');
  const cfg = await lookupConfig(env, site.id);

  // Media is Premium-only (Pass 22): a media_id on a free site is rejected
  // BEFORE any write, with a generic error — the visitor is the business's
  // customer, never our buyer, so the words carry no plan wording. A cached
  // old widget that still shows the buttons simply fails the upload; text
  // keeps working.
  if (body.media_id && (await planForSite(env, site.id)) !== 'premium') {
    throw new ApiError(403, 'feature_unavailable', 'feature unavailable');
  }

  // Text hygiene (schema/length layer). A photo may travel without a
  // caption; a text-only message still needs text.
  if (body.media_id !== undefined && !MEDIA_ID_RE.test(body.media_id)) {
    throw new ApiError(400, 'bad_request', 'bad media id');
  }
  const text = sanitizeText(body.text ?? '');
  if (!body.media_id && (!text || text.length > CLIENT_TEXT_CAP + 1500)) throw new ApiError(400, 'bad_request', 'bad text');

  // Optional lead details — validated loosely, stored with the visitor.
  const email = body.email ? body.email.trim().slice(0, 120) : null;
  if (email && !/^[^\s@]{1,64}@[^\s@]{1,64}\.[^\s@]{2,}$/.test(email)) throw new ApiError(400, 'bad_request', 'bad email');
  const phone = body.phone ? body.phone.trim().slice(0, 24) : null;
  if (phone && !/^[+0-9 ()-]{5,24}$/.test(phone)) throw new ApiError(400, 'bad_request', 'bad phone');

  // Session: from signed cookie (preferred), else the client-sent session id
  // (the cookie will be set on this response so later requests upgrade to the
  // signed path — the client-sent id is only accepted once, at session birth).
  let sessionId = await readSessionCookie(request, site.id, env);
  if (!sessionId && body.session_id && /^[A-Za-z0-9_-]{8,64}$/.test(body.session_id)) {
    sessionId = body.session_id;
  }
  const creating = !sessionId;
  if (!sessionId) {
    sessionId = newId();
  }

  // Idempotency: same client_message_id → same row, no duplicate.
  if (body.client_message_id) {
    const existing = await env.DB.prepare(
      `SELECT id, created_at, delivery_status FROM chat_messages
       WHERE session_id = ? AND client_message_id = ?`,
    )
      .bind(sessionId, body.client_message_id)
      .first<{ id: string; created_at: string; delivery_status: string }>();
    if (existing) {
      return jsonOk({ message_id: existing.id, created_at: existing.created_at, delivered: existing.delivery_status !== 'sent', duplicate: true });
    }
  }

  // Rate limits — all in DOs (KV is never a counter).
  const ip = request.headers.get('cf-connecting-ip') ?? '0.0.0.0';
  const ipKey = await ipHash(env.IP_PEPPER, ip);

  const room = env.SESSION_ROOM.get(env.SESSION_ROOM.idFromName(sessionId)) as unknown as RoomApi;
  const sessRes = await checkLimits(room, 'msg', SESSION_LIMITS);
  if (!sessRes.allowed) throw new ApiError(429, 'rate_limited', 'Too many messages', sessRes.retryAfterMs);

  const guard = env.IP_GUARD.get(env.IP_GUARD.idFromName(`${site.id}:${ipKey}`)) as unknown as RateLimiter;
  const ipRes = await checkLimits(guard, 'msg', IP_LIMITS);
  if (!ipRes.allowed) throw new ApiError(429, 'rate_limited', 'Too many messages from your network', ipRes.retryAfterMs);

  // New-session cooldown: max 3 messages in the session's first 30 s.
  if (creating) {
    const cd = await room.cooldownCheck(NEW_SESSION_COOLDOWN.limit, NEW_SESSION_COOLDOWN.windowMs);
    if (!cd.allowed) throw new ApiError(429, 'rate_limited', 'Slow down a little', cd.retryAfterMs);
  }

  // Daily visitor-message limit by plan (Pass 22) — enforced BEFORE any
  // write; the visitor never sees billing state. Operator override: an
  // owner_quotas row with an explicit non-default value wins (see plan.ts).
  const { plan, limit } = await dailyLimitFor(env, site);
  const day = nowIso().slice(0, 10);
  const usedToday = await env.DB.prepare(
    `SELECT COUNT(*) AS c FROM chat_messages WHERE site_id = ? AND role = 'visitor' AND created_at >= ?`,
  )
    .bind(site.id, `${day}T00:00:00`)
    .first<{ c: number }>();
  const used = usedToday?.c ?? 0;

  if (used >= limit) {
    // Over the limit: the message is still STORED (nothing is ever lost) and
    // flagged quota_skipped so the dashboards show "not notified — daily
    // limit"; the visitor still gets a normal 200. The owner gets exactly
    // ONE notice per site per UTC day (dedupe: quota_notices, never KV).
    await insertVisitorMessage(env, site, cfg, { sessionId, text, clientMessageId: body.client_message_id ?? null, name: body.name ?? null, email, phone, pageUrl: body.page_url ?? null, mediaId: body.media_id ?? null, notify: false, quotaSkipped: true });
    await quotaNotice(env, site, plan, limit, day, 'limit');
    return jsonOk({ delivered: false, soft_fail: true });
  }

  const stored = await insertVisitorMessage(env, site, cfg, {
    sessionId,
    text,
    clientMessageId: body.client_message_id ?? null,
    name: body.name ?? null,
    email,
    phone,
    pageUrl: body.page_url ?? null,
    mediaId: body.media_id ?? null,
    notify: true,
  });

  // One-time 80% warning on the Free plan (message 80 of 100): fires when
  // THIS message crosses the threshold, deduped per site per day. The write
  // only happens on that exact message, so the per-message budgets hold.
  const threshold = warnThreshold(limit, plan);
  if (threshold !== null && used + 1 === threshold) {
    await quotaNotice(env, site, plan, limit, day, 'warn80');
  }

  const res = jsonOk({
    message_id: stored.messageId,
    created_at: stored.createdAt,
    delivered: stored.notified,
    session_id: sessionId,
  });
  if (creating) {
    res.headers.append('set-cookie', await sessionCookie(sessionId, site.id, env));
  }
  console.log(JSON.stringify({ route: 'chat_post', site_id: site.id, ms: Date.now() - started, status: 200 }));
  return res;
}

interface InsertArgs {
  sessionId: string;
  text: string;
  clientMessageId: string | null;
  name: string | null;
  email: string | null;
  phone: string | null;
  pageUrl: string | null;
  mediaId: string | null; // media message (photo / voice / file / video)
  notify: boolean;
  quotaSkipped?: boolean; // stored over the daily limit — flagged, never lost
}

interface LoadedMedia {
  bytes: Uint8Array;
  mime: string;
  w: number;
  h: number;
  kind: MediaKind;
  name: string | null;
  dur: number | null;
}

/** Media bytes for a media_id, from KV. null → degrade to the text card.
 *  The row's kind/name come from the KV metadata written at upload time. */
async function loadMedia(env: Env, mediaId: string | null): Promise<LoadedMedia | null> {
  if (!mediaId || !MEDIA_ID_RE.test(mediaId)) return null;
  const got = await env.CACHE.getWithMetadata<MediaMeta>(mediaKey(mediaId), 'arrayBuffer');
  if (!got.value || !got.metadata) return null;
  const bytes = new Uint8Array(got.value);
  const meta = got.metadata;
  const kind = kindFromMeta(meta);
  // Re-sniff the bytes with the STORED kind — never trust stored bytes over
  // the same allowlist the upload path enforced.
  const mime = sniffForKind(bytes, kind);
  if (!mime) return null;
  return { bytes, mime, w: meta.w ?? 0, h: meta.h ?? 0, kind, name: meta.n ?? null, dur: meta.d ?? null };
}

/** Commit point: the visitor message is durable in D1 BEFORE Telegram is
 *  called. If the send fails, the row stays and the outbox reconciles.
 *  Exported for the agent test-message path (Pass 18) — same real flow. */
export async function insertVisitorMessage(
  env: Env,
  site: SiteRow,
  cfg: SiteConfigRow,
  args: InsertArgs,
): Promise<{ messageId: string; createdAt: string; notified: boolean }> {
  const now = nowIso();
  const visitorId = newId();
  const messageId = newId();

  // Media bytes ride KV (one read; a miss degrades to the text card).
  const media = await loadMedia(env, args.mediaId);

  // Ensure visitor + session rows exist (idempotent re-send path).
  const sess = await env.DB.prepare(`SELECT visitor_id FROM sessions WHERE id = ?`)
    .bind(args.sessionId)
    .first<{ visitor_id: string }>();

  const stmts: D1PreparedStatement[] = [];
  if (!sess) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO visitors (id, site_id, display_name, email, phone, first_seen, last_active)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).bind(visitorId, site.id, args.name, args.email, args.phone, now, now),
      env.DB.prepare(
        `INSERT INTO sessions (id, site_id, visitor_id, page_url, last_message_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(args.sessionId, site.id, visitorId, args.pageUrl, now, now),
    );
  } else if (args.name || args.email || args.phone) {
    // Lead details a visitor volunteers later land on the same visitor row.
    const sets: string[] = ['last_active = ?'];
    const vals: unknown[] = [now];
    if (args.name) { sets.push('display_name = ?'); vals.push(args.name); }
    if (args.email) { sets.push('email = ?'); vals.push(args.email); }
    if (args.phone) { sets.push('phone = ?'); vals.push(args.phone); }
    stmts.push(
      env.DB.prepare(`UPDATE visitors SET ${sets.join(', ')} WHERE id = ?`).bind(...vals, sess.visitor_id),
    );
  }

  stmts.push(
    env.DB.prepare(
      `INSERT INTO chat_messages
       (id, site_id, session_id, role, text, client_message_id, telegram_message_id, delivery_status, media_id, media_w, media_h, media_kind, media_name, quota_skipped, created_at)
       VALUES (?, ?, ?, 'visitor', ?, ?, NULL, 'sent', ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(messageId, site.id, args.sessionId, args.text, args.clientMessageId, args.mediaId, media?.w ?? null, media?.h ?? null, media?.kind ?? null, media?.name ?? null, args.quotaSkipped ? 1 : 0, now),
    env.DB.prepare(`UPDATE sessions SET last_message_at = ? WHERE id = ?`).bind(now, args.sessionId),
  );
  await env.DB.batch(stmts);

  if (!args.notify) {
    return { messageId, createdAt: now, notified: false };
  }

  if (site.owner_chat_id === null) {
    // Unclaimed site: the message is durable, but there is no owner to notify
    // YET. Queue it — the cron drain delivers it after the /start claim.
    await enqueueOutbox(env.DB, {
      id: newId(),
      site_id: site.id,
      session_id: args.sessionId,
      chat_message_id: messageId,
      error: 'site unclaimed',
    });
    return { messageId, createdAt: now, notified: false };
  }

  // Shared-bot sites notify through the deployment bot's token; bring-your-
  // own-bot sites decrypt their sealed token. Same R1 anchor either way.
  const token = site.is_shared ? env.AUTH_BOT_TOKEN : await tokenFor(env, site);
  if (!token) return { messageId, createdAt: now, notified: false };

  const displayName = args.name ?? 'Visitor';
  const mediaPayload: OwnerMediaPayload | null = media
    ? { bytes: media.bytes, mime: media.mime, kind: media.kind, name: media.name, dur: media.dur }
    : null;
  const r = mediaPayload
    ? await sendOwnerMediaNotification(token, site.owner_chat_id, displayName, args.pageUrl, args.text, now, mediaPayload)
    : await sendOwnerNotification(token, site.owner_chat_id, displayName, args.pageUrl, args.text || '📷', now);
  if (r.ok && r.messageId) {
    // R1: THIS id is the routing anchor.
    await env.DB.prepare(`UPDATE chat_messages SET telegram_message_id = ? WHERE id = ?`)
      .bind(r.messageId, messageId)
      .run();
    await fanOutToTeam(env, site, messageId, args.sessionId, displayName, args.pageUrl, args.text, now, mediaPayload);
    return { messageId, createdAt: now, notified: true };
  }
  // Telegram failed (down/429/5xx): row stays; outbox reconciles for 24 h.
  await enqueueOutbox(env.DB, {
    id: newId(),
    site_id: site.id,
    session_id: args.sessionId,
    chat_message_id: messageId,
    error: r.error ?? 'unknown',
  });
  await fanOutToTeam(env, site, messageId, args.sessionId, displayName, args.pageUrl, args.text, now, mediaPayload);
  return { messageId, createdAt: now, notified: false };
}

/** Team fan-out (premium): every active member of this business receives the
 *  same notification card with their OWN reply anchor (message_anchors).
 *  Free sites have no members — this is one indexed read that returns empty,
 *  so the free-path write budget measured by the load test is unchanged.
 *  Sends run in parallel; anchors + outbox rows commit in ONE batch. */
async function fanOutToTeam(
  env: Env,
  site: SiteRow,
  chatMessageId: string,
  sessionId: string,
  visitorName: string,
  pageUrl: string | null,
  text: string,
  now: string,
  media?: OwnerMediaPayload | null,
): Promise<void> {
  if (!site.is_shared) return; // teams exist only on hosted (account) sites
  const members = await env.DB.prepare(
    `SELECT m.telegram_chat_id AS chat_id FROM team_members m
     JOIN accounts a ON a.site_id = m.site_id
     WHERE m.site_id = ? AND a.plan = 'premium'`,
  )
    .bind(site.id)
    .all<{ chat_id: number }>();
  if (!members.results.length) return;

  const sends = await Promise.all(
    members.results.map((m) =>
      (media
        ? sendOwnerMediaNotification(env.AUTH_BOT_TOKEN, m.chat_id, visitorName, pageUrl, text, now, media)
        : sendOwnerNotification(env.AUTH_BOT_TOKEN, m.chat_id, visitorName, pageUrl, text || '📷', now)
      ).then((r) => ({ chat_id: m.chat_id, r })),
    ),
  );
  const stmts: D1PreparedStatement[] = [];
  for (const { chat_id, r } of sends) {
    if (r.ok && r.messageId) {
      stmts.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO message_anchors
           (chat_message_id, site_id, session_id, member_chat_id, telegram_message_id)
           VALUES (?, ?, ?, ?, ?)`,
        ).bind(chatMessageId, site.id, sessionId, chat_id, r.messageId),
      );
    } else {
      stmts.push(
        enqueueOutboxStmt(env.DB, {
          id: newId(),
          site_id: site.id,
          session_id: sessionId,
          chat_message_id: chatMessageId,
          error: r.error ?? 'unknown',
          memberChatId: chat_id,
        }),
      );
    }
  }
  if (stmts.length) await env.DB.batch(stmts);
}

// ---- poll ----
export async function handlePoll(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const siteKey = url.searchParams.get('site_key') ?? '';
  const after = url.searchParams.get('after') ?? '';
  const site = await lookupSite(env, siteKey);
  if (!site) throw new ApiError(404, 'invalid_site_key', 'unknown site');
  const sessionId = await readSessionCookie(request, site.id, env);
  if (!sessionId) throw new ApiError(404, 'not_found', 'no session');

  const rows = await env.DB.prepare(
    `SELECT * FROM chat_messages
     WHERE session_id = ? AND created_at > ? ORDER BY created_at ASC, id ASC LIMIT ?`,
  )
    .bind(sessionId, after, HISTORY_CAP)
    .all<ChatMessageRow>()
    .then((r) => r.results);
  return jsonOk({ messages: rows.map(serializeMessage) });
}

// ---- helpers ----

function serializeMessage(m: ChatMessageRow): Record<string, unknown> {
  return {
    id: m.id,
    role: m.role,
    text: m.text,
    status: m.delivery_status,
    media: m.media_id ? { id: m.media_id, w: m.media_w ?? 0, h: m.media_h ?? 0, kind: m.media_kind ?? 'photo', name: m.media_name ?? null } : null,
    created_at: m.created_at,
  };
}

// ---- media upload + serve (Pass 17 photos, Pass 19 voice + files, Pass 22 video) ----
// POST /api/chat/media?site_key=…&kind=photo|voice|file|video&w=…&h=…&name=…&dur=…
//   body = RAW bytes (≤2 MB; video ≤8 MB). kind defaults to photo — a Pass 17
//   widget still cached in a visitor's page keeps working unchanged.
//   photo → sniff JPEG/PNG/WebP (widget pre-resizes to ≤1280px JPEG)
//   voice → sniff OggS/EBML/MP3/WAV/ftyp (MediaRecorder output)
//   file  → sniff %PDF- … the one document kind
//   video → sniff MP4/MOV (ftyp video brands) / WebM with a video track
// PREMIUM ONLY (Pass 22): a free site is rejected with a generic 403 BEFORE
// any KV write or D1 row — the visitor never sees plan wording.
// Raw body keeps the handler tiny. Auth = the signed session cookie
// (bootstrap sets it), rate limits live in the same DOs as text messages.
export async function handleMediaUpload(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const siteKey = url.searchParams.get('site_key') ?? '';
  const site = await lookupSite(env, siteKey);
  if (!site || !site.is_active) throw new ApiError(404, 'invalid_site_key', 'unknown site');

  const sessionId = await readSessionCookie(request, site.id, env);
  if (!sessionId) throw new ApiError(401, 'unauthorized', 'no session');

  // Media is Premium-only: gate BEFORE any KV/D1 write and before the DO
  // limits. Generic error, no plan wording — the visitor is the business's
  // customer, not our buyer.
  if ((await planForSite(env, site.id)) !== 'premium') {
    throw new ApiError(403, 'feature_unavailable', 'feature unavailable');
  }

  const room = env.SESSION_ROOM.get(env.SESSION_ROOM.idFromName(sessionId)) as unknown as RoomApi;
  const sessRes = await checkLimits(room, 'media', MEDIA_SESSION_LIMITS);
  if (!sessRes.allowed) throw new ApiError(429, 'rate_limited', 'Too many attachments', sessRes.retryAfterMs);
  const ip = request.headers.get('cf-connecting-ip') ?? '0.0.0.0';
  const guard = env.IP_GUARD.get(env.IP_GUARD.idFromName(`${site.id}:${await ipHash(env.IP_PEPPER, ip)}`)) as unknown as RateLimiter;
  const ipRes = await checkLimits(guard, 'media', MEDIA_IP_LIMITS);
  if (!ipRes.allowed) throw new ApiError(429, 'rate_limited', 'Too many attachments from your network', ipRes.retryAfterMs);

  const kindParam = url.searchParams.get('kind') ?? 'photo';
  const kind: MediaKind =
    kindParam === 'voice' ? 'voice' : kindParam === 'file' ? 'file' : kindParam === 'video' ? 'video' : 'photo';

  const bytes = new Uint8Array(await request.arrayBuffer());
  if (!bytes.length) throw new ApiError(400, 'bad_request', 'empty body');
  const cap = maxBytesForKind(kind);
  if (bytes.length > cap) {
    throw new ApiError(400, 'bad_request', `attachment too large (max ${Math.round(cap / (1024 * 1024))} MB)`);
  }
  const mime = sniffForKind(bytes, kind);
  if (!mime) {
    const hint = kind === 'photo'
      ? 'unsupported type (JPEG, PNG or WebP only)'
      : kind === 'voice' ? 'unsupported audio (Ogg, WebM, MP3, WAV or M4A only)'
      : kind === 'video' ? 'unsupported video (MP4, MOV or WebM only)'
      : 'unsupported type (PDF only)';
    throw new ApiError(400, 'bad_request', hint);
  }

  const w = clampDim(Number(url.searchParams.get('w')));
  const h = clampDim(Number(url.searchParams.get('h')));
  const name = sanitizeMediaName(url.searchParams.get('name'));
  const dur = clampDur(Number(url.searchParams.get('dur')));
  const id = await putMedia(env, bytes, mime, w, h, { kind, name, dur });
  console.log(JSON.stringify({ route: 'media_upload', site_id: site.id, ms: 0, status: 200, kind }));
  return jsonOk({ media_id: id, kind, w, h, name: kind === 'file' ? name : null, dur: kind === 'voice' ? dur : null });
}

// GET /api/media/:id — capability-URL access (unguessable 32-hex id), served
// immutable so repeat views are answered by Cloudflare's edge cache and cost
// zero KV reads. Content-type comes from the stored magic-byte sniff.
export async function handleMediaGet(request: Request, env: Env, id: string): Promise<Response> {
  if (!MEDIA_ID_RE.test(id)) throw new ApiError(404, 'not_found', 'no media');
  const got = await env.CACHE.getWithMetadata<MediaMeta>(mediaKey(id), 'arrayBuffer');
  if (!got.value) throw new ApiError(404, 'not_found', 'no media');
  const meta = got.metadata;
  const mime = meta?.t ?? 'application/octet-stream';
  const headers: Record<string, string> = {
    'content-type': mime,
    'cache-control': 'public, max-age=31536000, immutable',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
  };
  if (mime === 'application/pdf') headers['content-disposition'] = 'inline'; // PDFs open in a viewer; audio plays in place
  return new Response(got.value, { headers });
}

export async function lookupSite(env: Env, siteKey: string): Promise<SiteRow | null> {
  const r = await env.DB.prepare(`SELECT * FROM sites WHERE site_key = ?`).bind(siteKey).first<SiteRow>();
  return r ?? null;
}

export async function lookupConfig(env: Env, siteId: string): Promise<SiteConfigRow> {
  const r = await env.DB.prepare(`SELECT * FROM site_configs WHERE site_id = ?`).bind(siteId).first<SiteConfigRow>();
  if (r) return r;
  // default config row if missing
  return {
    site_id: siteId,
    greeting: '',
    accent_color: '#1B7CF7',
    position: 'bottom-right',
    offline_hours: null,
    is_active: 1,
  };
}

/** offline_hours format: "23:00-07:00" (site-local == UTC for v1). */
export function isOfflineNow(cfg: SiteConfigRow): boolean {
  if (!cfg.offline_hours) return false;
  const m = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(cfg.offline_hours);
  if (!m) return false;
  const now = new Date();
  const cur = now.getUTCHours() * 60 + now.getUTCMinutes();
  const a = Number(m[1]) * 60 + Number(m[2]);
  const b = Number(m[3]) * 60 + Number(m[4]);
  return a <= b ? cur >= a && cur < b : cur >= a || cur < b;
}

/** The plan-tier limit notices (Pass 22). Deduped per site per UTC day
 *  with quota_notices (INSERT OR IGNORE, changes==1 is the send gate) —
 *  NEVER KV. The write only happens on the 80th message (warn80, free
 *  only) and on the first over-limit message (limit), so the L1–L7
 *  per-message write budgets are untouched. Free wording points at
 *  Premium; premium wording (fair-use cap) never mentions upgrading.
 *  Notices go to the owner chat only (premium teams: the owner, not
 *  members). */
async function quotaNotice(
  env: Env,
  site: SiteRow,
  plan: 'free' | 'premium',
  limit: number,
  day: string,
  kind: 'warn80' | 'limit',
): Promise<void> {
  if (site.owner_chat_id === null) return; // unclaimed site: no chat to notify
  const seen = await env.DB.prepare(
    `INSERT OR IGNORE INTO quota_notices (site_id, day, kind) VALUES (?, ?, ?)`,
  )
    .bind(site.id, day, kind)
    .run();
  if ((seen.meta?.changes ?? 0) === 0) return; // already notified today

  const token = site.is_shared ? env.AUTH_BOT_TOKEN : await tokenFor(env, site);
  if (!token) return;
  const host = env.WORKER_HOST ?? 'https://try.standby.im';
  const acct = await env.DB.prepare(`SELECT user_id FROM accounts WHERE site_id = ?`)
    .bind(site.id)
    .first<{ user_id: string }>();
  const upgrade = acct ? `${host}/premium/?user=${encodeURIComponent(acct.user_id)}` : `${host}/premium/`;

  let text: string;
  if (kind === 'warn80') {
    // Free only, message 80 of 100 — professional and short.
    text =
      `You've used 80 of today's ${limit} messages on the Free plan. ` +
      `At ${limit + 1} new messages stop arriving in Telegram until 00:00 UTC — everything is still saved in your dashboard. ` +
      `Upgrade to Premium for unlimited messages → ${upgrade}`;
  } else if (plan === 'free') {
    text =
      `You've reached today's ${limit}-message limit on the Free plan. ` +
      `New messages are saved — read and reply to them in your dashboard. ` +
      `The limit resets at 00:00 UTC. ` +
      `Upgrade to Premium for unlimited messages → ${upgrade}`;
  } else {
    // Premium fair-use cap: NO upgrade wording — support instead.
    text =
      `You've reached today's fair-use message cap for this business (${limit}). ` +
      `New messages are saved — read and reply to them in your dashboard; the cap resets at 00:00 UTC. ` +
      `If this is your normal daily volume, contact support so we can look at it with you.`;
  }
  // A plain sendMessage, not the notification card: there is no visitor
  // message to reply under — the ↩ anchor line would be a lie here.
  await callBotApi('sendMessage', token, { chat_id: site.owner_chat_id, text, disable_web_page_preview: true });
}

// ---- session cookie (HMAC-signed, per-site namespaced) ----

interface CookieSigner {
  hmacHex: (secret: string, msg: string) => Promise<string>;
}

function cookieSigner(env: Env): CookieSigner {
  // Lazy import keeps crypto.ts tree-shakeable in tests; env carries the secret.
  return {
    hmacHex: (secret: string, msg: string) =>
      import('../lib/crypto').then((c) => c.hmacHex(secret, msg)),
  };
}

async function sessionCookie(sessionId: string, siteId: string, env: Env): Promise<string> {
  const sig = (await cookieSigner(env).hmacHex(env.MASTER_SECRET, `sess:${sessionId}:${siteId}`)).slice(0, 32);
  const until = Date.now() + 30 * 24 * 3600 * 1000;
  return `${SESSION_COOKIE}=${sessionId}.${sig}; Path=/; Max-Age=${Math.floor((until - Date.now()) / 1000)}; HttpOnly; Secure; SameSite=Lax`;
}

async function readSessionCookie(request: Request, siteId: string, env: Env): Promise<string | null> {
  const raw = request.headers.get('cookie') ?? '';
  const m = /(?:^|;\s*)standby_session=([^;]+)/.exec(raw);
  if (!m) return null;
  const [sid, sig] = m[1]!.split('.');
  if (!sid || !sig) return null;
  const expect = (await cookieSigner(env).hmacHex(env.MASTER_SECRET, `sess:${sid}:${siteId}`)).slice(0, 32);
  return expect === sig ? sid : null;
}
