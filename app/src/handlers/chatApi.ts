// Standby — visitor-facing chat API.
//   GET  /api/chat/bootstrap?site_key=...  → config + history + session (cookie + signed token, Pass 24)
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
import { MEDIA_ID_RE, MEDIA_MAX_BYTES, maxBytesForKind, sniffForKind, clampDim, clampDur, sanitizeMediaName, type MediaMeta, type MediaKind } from '../lib/media';
import { putMediaObject, getMediaObject, getMediaObjectRange, checkStorageBudget } from '../lib/mediaStore';
import { planForSite, featuresForSite, dailyLimitFor, warnThreshold, FREE_DAILY_MESSAGES, FREE_DAILY_PHOTOS, FREE_PHOTO_MAX_BYTES } from '../lib/plan';
import { sessionCookie, sessionToken, readVisitorSession } from '../lib/visitorSession';
import { tokenFor } from './telegramWebhook';

const HISTORY_CAP = 25;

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
  media_id?: string; // media exchange: uploaded via POST /api/chat/media (photo/voice/file/video)
  rating?: number; // Pass 23: visitor chat rating (±1) — own endpoint, never rides a message
}

/** The media_assets kind for an id (PK lookup), or null when unknown —
 *  legacy Pass 17–22 media has no ledger row; its KV metadata still tells
 *  the kind to the store path. Used to gate the SEND by kind. */
async function mediaKindFor(env: Env, mediaId: string): Promise<MediaKind | null> {
  const row = await env.DB.prepare(`SELECT kind FROM media_assets WHERE id = ?`)
    .bind(mediaId)
    .first<{ kind: MediaKind }>();
  if (row) return row.kind;
  const meta = await env.CACHE.getWithMetadata<MediaMeta>(`media:${mediaId}`);
  return meta.metadata?.k ?? (meta.value !== null ? 'photo' : null); // Pass 17 rows without kind = photo
}

// ---- bootstrap ----
export async function handleBootstrap(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const siteKey = url.searchParams.get('site_key') ?? '';
  const site = await lookupSite(env, siteKey);
  if (!site || !site.is_active) throw new ApiError(404, 'invalid_site_key', 'unknown site');

  const cfg = await lookupConfig(env, site.id);
  const offline = isOfflineNow(cfg);

  // Plan capabilities (Pass 23, per kind): photos are FREE now; voice, files
  // and video stay Premium. `media` is the Pass 22 back-compat bit — old
  // cached widgets key their buttons off it, so it means "any non-photo kind
  // allowed" and stays false on Free (an old widget keeps its Pass 22
  // behavior instead of flashing buttons that 403). Visitors still never
  // see plan wording — these are capability bits, not labels.
  const features = await featuresForSite(env, site.id);
  const media = features.voice || features.file || features.video;
  const capabilities: Record<string, unknown> = {
    photo: features.photo,
    voice: features.voice,
    file: features.file,
    video: features.video,
    media,
  };
  if (features.photo) capabilities.photoMaxBytes = media ? MEDIA_MAX_BYTES : FREE_PHOTO_MAX_BYTES;

  // Session restored from the signed cookie OR the X-Standby-Session token
  // (Pass 24) — never from a client-sent raw session id, so existing sessions
  // can't be hijacked by guessing. The response ALWAYS carries a signed token:
  // restored → same session, sliding 30-day expiry; no session → a freshly
  // PROVISIONED id + token (still no row — POST /api/chat creates it).
  // Provisioning in the JSON is what lets a first-time visitor send at all:
  // the widget's composer no longer waits for a session that only existed in
  // a cookie the cross-site iframe could never keep (Pass 24 first-send fix).
  let sessionId: string | null | undefined = await readVisitorSession(request, site.id, env);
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

  const provisioned = !sessionId ? newId() : null;
  const bodySession = sessionId ?? provisioned!;
  const res = jsonOk({
    greeting: cfg.greeting,
    color: cfg.accent_color,
    position: cfg.position,
    offline,
    capabilities,
    hide_branding: !!cfg.hide_branding, // premium-only footer removal (enforced at the config write)
    session_id: bodySession,
    session_token: await sessionToken(bodySession, site.id, env),
    visitor_name: visitorName,
    history: history.map(serializeMessage),
  });
  if (provisioned) {
    // The session + visitor rows are provisioned lazily on first send;
    // here we only hand out the identity (cookie + signed token).
    res.headers.append('set-cookie', await sessionCookie(provisioned, site.id, env));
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

  // Media capability by KIND (Pass 23 — photos are Free): the uploaded
  // media's own kind decides, so a free site carries photos while voice,
  // files and video are still rejected BEFORE any write, with a generic
  // error — the visitor is the business's customer, never our buyer.
  if (body.media_id) {
    const kind = await mediaKindFor(env, body.media_id);
    if (kind) {
      const f = await featuresForSite(env, site.id);
      const allowed = kind === 'photo' ? f.photo : kind === 'voice' ? f.voice : kind === 'file' ? f.file : f.video;
      if (!allowed) throw new ApiError(403, 'feature_unavailable', 'feature unavailable');
    }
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

  // Session (Pass 24): signed cookie or X-Standby-Session token first. A RAW
  // client-sent session_id is accepted ONLY at true birth — no session row
  // with that id may exist (an old cached widget's very first send). A raw id
  // for an EXISTING session is ignored without comment (treated exactly like
  // a missing id → a brand-new session; no error, no oracle about the id),
  // because once cookies can't be relied on cross-site, the raw id is a
  // bearer credential and it appears in WebSocket URLs.
  let sessionId = await readVisitorSession(request, site.id, env);
  let rawBirth = false;
  if (!sessionId && body.session_id && /^[A-Za-z0-9_-]{8,64}$/.test(body.session_id)) {
    const exists = await env.DB.prepare(`SELECT id FROM sessions WHERE id = ?`)
      .bind(body.session_id)
      .first<{ id: string }>();
    if (!exists) {
      sessionId = body.session_id;
      rawBirth = true; // true birth — the new-session cooldown applies
    }
  }
  const creating = !sessionId; // server-generated id birth
  if (!sessionId) {
    sessionId = newId();
  }
  const isNewSession = creating || rawBirth;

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

  // New-session cooldown: max 3 messages in the session's first 30 s —
  // applies to BOTH kinds of birth (server-generated and raw-accepted).
  if (isNewSession) {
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
    await insertVisitorMessage(env, site, cfg, { sessionId, text, clientMessageId: body.client_message_id ?? null, name: body.name ?? null, email, phone, pageUrl: body.page_url ?? null, mediaId: body.media_id ?? null, notify: false, quotaSkipped: true, country: visitorCountry(request), device: deviceFromUA(request) });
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
    country: visitorCountry(request),
    device: deviceFromUA(request),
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
    session_token: await sessionToken(sessionId, site.id, env), // Pass 24: the cross-site carrier
  });
  if (isNewSession) {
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
  country?: string | null; // Pass 23: visitor context (cf.country)
  device?: string | null; // Pass 23: coarse platform from the UA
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

/** Media bytes for a media_id, through the MediaStore (R2 first, legacy KV
 *  fallback). null → degrade to the text card. The ledger row's kind/name
 *  are authoritative; legacy KV metadata fills the same role. */
async function loadMedia(env: Env, mediaId: string | null): Promise<LoadedMedia | null> {
  if (!mediaId || !MEDIA_ID_RE.test(mediaId)) return null;
  const got = await getMediaObject(env, mediaId);
  if (!got) return null;
  // Re-sniff the bytes with the STORED kind — never trust stored bytes over
  // the same allowlist the upload path enforced.
  const mime = sniffForKind(got.bytes, got.kind);
  if (!mime) return null;
  return { bytes: got.bytes, mime, w: got.w, h: got.h, kind: got.kind, name: got.name, dur: got.dur };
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

  // Media bytes ride the MediaStore (R2; a miss degrades to the text card).
  const media = await loadMedia(env, args.mediaId);

  // Ensure visitor + session rows exist (idempotent re-send path).
  const sess = await env.DB.prepare(`SELECT visitor_id FROM sessions WHERE id = ?`)
    .bind(args.sessionId)
    .first<{ visitor_id: string }>();

  const stmts: D1PreparedStatement[] = [];
  if (!sess) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO visitors (id, site_id, display_name, email, phone, country, device, first_seen, last_active)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(visitorId, site.id, args.name, args.email, args.phone, args.country ?? null, args.device ?? null, now, now),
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
  const sessionId = await readVisitorSession(request, site.id, env);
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

// ---- media upload + serve (Pass 17 photos, Pass 19 voice + files, Pass 22
// video, Pass 23 photos on Free + R2) ----
// POST /api/chat/media?site_key=…&kind=photo|voice|file|video&w=…&h=…&name=…&dur=…
//   body = RAW bytes (photo: ≤2 MB premium / ≤1 MB free; video ≤8 MB; others
//   ≤2 MB). kind defaults to photo — a Pass 17 widget still cached in a
//   visitor's page keeps working unchanged.
//   photo → sniff JPEG/PNG/WebP (widget pre-resizes to ≤1600px, ≤1 MB on Free)
//   voice → sniff OggS/EBML/MP3/WAV/ftyp (MediaRecorder output)
//   file  → sniff %PDF- … the one document kind
//   video → sniff MP4/MOV (ftyp video brands) / WebM with a video track
// PER-KIND PLAN GATE (Pass 23): photos work on every plan; voice, files and
// video are rejected on a free site with a generic 403 BEFORE any write —
// the visitor never sees plan wording. Free photos have their own guard
// rails: 1 MB (the widget compresses client-side; the server 413s the rest)
// and FREE_DAILY_PHOTOS per site per UTC day (abuse + storage guard —
// counted with one D1 query on the media_assets rows, never a counter
// write). Bytes land in R2 via the MediaStore; the serve path checks the
// D1 ledger row so a pruned photo 404s even if the object lingers.
export async function handleMediaUpload(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const siteKey = url.searchParams.get('site_key') ?? '';
  const site = await lookupSite(env, siteKey);
  if (!site || !site.is_active) throw new ApiError(404, 'invalid_site_key', 'unknown site');

  const sessionId = await readVisitorSession(request, site.id, env);
  if (!sessionId) throw new ApiError(401, 'unauthorized', 'no session');

  const plan = await planForSite(env, site.id);
  const premium = plan === 'premium';

  const kindParam = url.searchParams.get('kind') ?? 'photo';
  const kind: MediaKind =
    kindParam === 'voice' ? 'voice' : kindParam === 'file' ? 'file' : kindParam === 'video' ? 'video' : 'photo';

  // Non-photo kinds stay Premium (Pass 22 rule): gate BEFORE any write and
  // before the DO limits. Generic error, no plan wording.
  if (!premium && kind !== 'photo') {
    throw new ApiError(403, 'feature_unavailable', 'feature unavailable');
  }

  const room = env.SESSION_ROOM.get(env.SESSION_ROOM.idFromName(sessionId)) as unknown as RoomApi;
  const sessRes = await checkLimits(room, 'media', MEDIA_SESSION_LIMITS);
  if (!sessRes.allowed) throw new ApiError(429, 'rate_limited', 'Too many attachments', sessRes.retryAfterMs);
  const ip = request.headers.get('cf-connecting-ip') ?? '0.0.0.0';
  const guard = env.IP_GUARD.get(env.IP_GUARD.idFromName(`${site.id}:${await ipHash(env.IP_PEPPER, ip)}`)) as unknown as RateLimiter;
  const ipRes = await checkLimits(guard, 'media', MEDIA_IP_LIMITS);
  if (!ipRes.allowed) throw new ApiError(429, 'rate_limited', 'Too many attachments from your network', ipRes.retryAfterMs);

  const bytes = new Uint8Array(await request.arrayBuffer());
  if (!bytes.length) throw new ApiError(400, 'bad_request', 'empty body');
  const cap = premium ? maxBytesForKind(kind) : kind === 'photo' ? FREE_PHOTO_MAX_BYTES : maxBytesForKind(kind);
  if (bytes.length > cap) {
    // Free photo over 1 MB: a 413 with a GENERIC message (the widget
    // compresses client-side, so this only fires for an old cached widget).
    // Premium keeps its Pass 22 wording and 400.
    if (!premium && kind === 'photo') {
      throw new ApiError(413, 'payload_too_large', "This photo is too large to send right now — please try a smaller one or describe it in text");
    }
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

  // Free photo daily guard (Pass 23): FREE_DAILY_PHOTOS per site per UTC
  // day, counted with ONE D1 query over the media_assets rows that already
  // exist (never a counter write). Over the cap the visitor gets a generic,
  // plan-free refusal and the owner gets ONE notice per day (quota_notices
  // dedupe — the write happens only on the rejected upload).
  if (!premium && kind === 'photo') {
    const day = nowIso().slice(0, 10);
    const usedPhotos = await env.DB.prepare(
      `SELECT COUNT(*) AS c FROM media_assets WHERE site_id = ? AND kind = 'photo' AND created_at >= ?`,
    )
      .bind(site.id, `${day}T00:00:00`)
      .first<{ c: number }>();
    if ((usedPhotos?.c ?? 0) >= FREE_DAILY_PHOTOS) {
      await photoLimitNotice(env, site);
      throw new ApiError(429, 'rate_limited', "Photo couldn't be sent right now — please describe it in text");
    }
  }

  // Storage budget (Pass 23, soft): at 100% only VIDEO is refused, with a
  // generic temporary error — photos and every other kind keep working.
  if (kind === 'video') {
    const { total, budget, level } = await checkStorageBudget(env);
    if (level === '100' && total >= budget) {
      throw new ApiError(503, 'rate_limited', "Video couldn't be sent right now — please try again later or describe it in text");
    }
  }

  const w = clampDim(Number(url.searchParams.get('w')));
  const h = clampDim(Number(url.searchParams.get('h')));
  const name = sanitizeMediaName(url.searchParams.get('name'));
  const dur = clampDur(Number(url.searchParams.get('dur')));
  const ref = await putMediaObject(env, site.id, bytes, mime, { kind, w, h, name, dur });
  console.log(JSON.stringify({ route: 'media_upload', site_id: site.id, ms: 0, status: 200, kind, storage: ref.storage }));
  return jsonOk({ media_id: ref.id, kind, w, h, name: kind === 'file' ? name : null, dur: kind === 'voice' ? dur : null });
}

/** The once-per-site-per-day owner notice when a visitor's photo hits the
 *  Free daily guard. Deduped through the SAME quota_notices table the Pass
 *  22 notices use (kind 'photo_limit') — never KV, and the D1 write happens
 *  only on the rejected upload. */
async function photoLimitNotice(env: Env, site: SiteRow): Promise<void> {
  if (site.owner_chat_id === null) return;
  const day = nowIso().slice(0, 10);
  const seen = await env.DB.prepare(
    `INSERT OR IGNORE INTO quota_notices (site_id, day, kind) VALUES (?, ?, 'photo_limit')`,
  )
    .bind(site.id, day)
    .run();
  if ((seen.meta?.changes ?? 0) === 0) return; // already notified today

  const token = site.is_shared ? env.AUTH_BOT_TOKEN : await tokenFor(env, site);
  if (!token) return;
  const host = env.WORKER_HOST ?? 'https://standby.im';
  const acct = await env.DB.prepare(`SELECT user_id FROM accounts WHERE site_id = ?`)
    .bind(site.id)
    .first<{ user_id: string }>();
  const upgrade = acct ? `${host}/premium/?user=${encodeURIComponent(acct.user_id)}` : `${host}/premium/`;
  await callBotApi('sendMessage', token, {
    chat_id: site.owner_chat_id,
    text:
      `A visitor hit today's photo guard on the Free plan (20 photos per day per business). ` +
      `Text messages keep working as usual. ` +
      `Premium removes the photo guard and keeps full-quality photos for a year → ${upgrade}`,
    disable_web_page_preview: true,
  });
}

// GET /api/media/:id — capability-URL access (unguessable 32-hex id), served
// immutable so repeat views are answered by Cloudflare's edge cache and cost
// zero KV reads. The media_assets D1 row is the gate (Pass 23): a row the
// pruner deleted → 404 even if the R2 object lingers; legacy Pass 17–22 KV
// media has no row and still serves until its TTL expires it. Content-type
// comes from the sniff at store time; Range requests get 206 (needed for
// <video>/<audio> seeking) and every response is nosniff + sandboxed.
export async function handleMediaGet(request: Request, env: Env, id: string): Promise<Response> {
  if (!MEDIA_ID_RE.test(id)) throw new ApiError(404, 'not_found', 'no media');

  const rangeHeader = request.headers.get('range');
  if (rangeHeader) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (m && (m[1] !== '' || m[2] !== '')) {
      const start = m[1] === '' ? NaN : Number(m[1]);
      const end = m[2] === '' ? undefined : Number(m[2]);
      if (m[1] === '' && end !== undefined) {
        // suffix range: last N bytes
        const got = await getMediaObjectRange(env, id, -end);
        if (!got) throw new ApiError(404, 'not_found', 'no media');
        return mediaResponse(got.ref, got.bytes, {
          status: 206,
          contentRange: `bytes ${got.size - got.bytes.byteLength}-${got.size - 1}/${got.size}`,
        });
      }
      if (Number.isFinite(start)) {
        const got = await getMediaObjectRange(env, id, start, end);
        if (!got || start >= got.size) throw new ApiError(416, 'bad_request', 'range not satisfiable');
        return mediaResponse(got.ref, got.bytes, {
          status: 206,
          contentRange: `bytes ${start}-${start + got.bytes.byteLength - 1}/${got.size}`,
        });
      }
    }
  }

  const got = await getMediaObject(env, id);
  if (!got) throw new ApiError(404, 'not_found', 'no media');
  return mediaResponse(got, got.bytes, { status: 200 });
}

function mediaResponse(
  ref: { mime: string; name: string | null },
  body: Uint8Array,
  opts: { status: number; contentRange?: string },
): Response {
  const headers: Record<string, string> = {
    'content-type': ref.mime,
    'cache-control': 'public, max-age=31536000, immutable',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
  };
  if (opts.contentRange) headers['content-range'] = opts.contentRange;
  if (opts.status === 200 && ref.mime === 'application/pdf') headers['content-disposition'] = 'inline'; // PDFs open in a viewer; audio/video play in place
  if (opts.status === 200 && (ref.mime.startsWith('audio/') || ref.mime.startsWith('video/'))) headers['accept-ranges'] = 'bytes';
  return new Response(body, { status: opts.status, headers });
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
    hide_branding: 0,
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
  const host = env.WORKER_HOST ?? 'https://standby.im';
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

// ---- visitor context (Pass 23) ----
// Coarse, honest context: the ISO country code Cloudflare puts on every
// request (request.cf.country — no lookup service, no new dependency) and a
// coarse platform word from the UA. Surfaced on the visitor row, the Mini
// App chat header and the owner notification cards. Never rendered as a
// fake flag for unknown codes (null → the line is simply omitted).

export function visitorCountry(request: Request): string | null {
  const cf = (request as Request & { cf?: { country?: unknown } }).cf;
  const c = cf?.country;
  return typeof c === 'string' && /^[A-Z]{2}$/.test(c) && c !== 'XX' && c !== 'T1' ? c : null;
}

export function deviceFromUA(request: Request): string | null {
  const ua = request.headers.get('user-agent');
  if (!ua) return null;
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS';
  if (/Android/i.test(ua)) return 'Android';
  if (/Windows/i.test(ua)) return 'Windows';
  if (/Mac OS X|Macintosh/i.test(ua)) return 'Mac';
  if (/Linux/i.test(ua)) return 'Linux';
  return 'Other';
}

/** Country-code → emoji flag (regional indicator symbols). Null for
 *  non-letter codes so unknown values render nothing. */
export function countryFlag(cc: string | null | undefined): string {
  if (!cc || !/^[A-Z]{2}$/.test(cc)) return '';
  return String.fromCodePoint(...[...cc].map((ch) => 0x1f1e6 + ch.charCodeAt(0) - 65));
}

// ---- visitor chat rating (Pass 23) ----
// POST /api/chat/rate  { site_key, rating: 1 | -1 }
// One row per session (INSERT OR REPLACE — the visitor may re-rate). Free on
// every plan; the aggregate feeds the Mini App report (avg + count). The
// session cookie is the authority — no session, no rating.
export async function handleChatRate(request: Request, env: Env): Promise<Response> {
  const body = (await request.json().catch(() => null)) as { site_key?: string; rating?: number } | null;
  if (!body?.site_key || (body.rating !== 1 && body.rating !== -1)) {
    throw new ApiError(400, 'bad_request', 'site_key and rating required');
  }
  const site = await lookupSite(env, body.site_key);
  if (!site || !site.is_active) throw new ApiError(404, 'invalid_site_key', 'unknown site');
  const sessionId = await readVisitorSession(request, site.id, env);
  if (!sessionId) throw new ApiError(401, 'unauthorized', 'no session');
  const sess = await env.DB.prepare(`SELECT id FROM sessions WHERE id = ? AND site_id = ?`)
    .bind(sessionId, site.id)
    .first<{ id: string }>();
  if (!sess) throw new ApiError(404, 'not_found', 'no session');
  await env.DB.prepare(
    `INSERT INTO chat_ratings (session_id, site_id, rating, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET rating = excluded.rating, created_at = excluded.created_at`,
  )
    .bind(sessionId, site.id, body.rating, nowIso())
    .run();
  return jsonOk({ rated: true });
}

// ---- session identity moved to src/lib/visitorSession.ts (Pass 24) —
// one shared module: CHIPS cookie + signed token + the readVisitorSession
// resolver used by bootstrap / chat / poll / media / rate and /api/ws.
