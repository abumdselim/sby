// Standby — POST /api/telegram-webhook/:siteKey
// The Telegram spine. Verify → dedupe → route → commit → push.
// ALWAYS return 200 to Telegram (it retries non-2xx aggressively);
// log a structured line {route, site_id, ms, status} instead.

import type { Env, SiteRow, ChatMessageRow } from '../lib/types';
import { timingSafeEqual } from '../lib/crypto';
import { callBotApi, sanitizeForTelegram, type TgUpdate, type TgMessage } from '../lib/telegram';
import { nowIso, newId } from '../lib/types';
import type { OwnerPusher } from '../lib/ratelimit';
import { jsonErr } from '../lib/types';

const START_TTL_MS = 15 * 60 * 1000;

export async function handleTelegramWebhook(
  request: Request,
  env: Env,
  siteKey: string,
): Promise<Response> {
  const started = Date.now();
  const site = await lookupSite(env, siteKey);
  if (!site) {
    console.log(JSON.stringify({ route: 'webhook', site_id: null, ms: 0, status: 403 }));
    return jsonErr(403, 'forbidden', 'unknown site');
  }

  // Secret-token verification per site, constant-time compare.
  const secret = request.headers.get('X-Telegram-Bot-Api-Secret-Token') ?? '';
  if (!site.webhook_secret || !(await timingSafeEqual(secret, site.webhook_secret))) {
    console.log(JSON.stringify({ route: 'webhook', site_id: site.id, ms: 0, status: 403 }));
    return jsonErr(403, 'forbidden', 'bad secret');
  }

  const update = (await request.json().catch(() => null)) as TgUpdate | null;
  if (!update || typeof update.update_id !== 'number') {
    console.log(JSON.stringify({ route: 'webhook', site_id: site.id, ms: 0, status: 200 }));
    return Response.json({ ok: true });
  }

  // Deduplicate FIRST, before any write: INSERT OR IGNORE; changes=0 means
  // Telegram redelivered an update we already handled → 200 and stop.
  const seen = await env.DB.prepare(
    `INSERT OR IGNORE INTO processed_updates (site_id, update_id, seen_at) VALUES (?, ?, ?)`,
  )
    .bind(site.id, update.update_id, nowIso())
    .run();
  if ((seen.meta?.changes ?? 1) === 0) {
    console.log(JSON.stringify({ route: 'webhook', site_id: site.id, ms: Date.now() - started, status: 200, dedup: true }));
    return Response.json({ ok: true });
  }

  const msg = update.message;
  if (msg?.text) {
    try {
      await routeMessage(env, site, msg);
    } catch (e) {
      console.log(JSON.stringify({ route: 'webhook', site_id: site.id, ms: Date.now() - started, status: 200, err: String(e) }));
    }
  }
  console.log(JSON.stringify({ route: 'webhook', site_id: site.id, ms: Date.now() - started, status: 200 }));
  return Response.json({ ok: true });
}

/**
 * SHARED-BOT webhook: POST /api/telegram-shared-webhook
 *
 * One deployment bot (@standbyimbot) serves every owner on the platform.
 * The chat id IS the tenant key: a message from chat X can only belong to
 * sites whose owner_chat_id = X, so an owner can never see or route
 * another owner's traffic. The site bot's own webhook (above) stays
 * first-class for "bring your own bot" sites.
 *
 * /start handling on the shared bot:
 *   - /start <site_key>     → claim that specific site for this chat
 *   - bare /start           → welcome + onboarding hint (no binding)
 * Replies route by anchor within THIS owner's sites only.
 */
export async function handleSharedWebhook(request: Request, env: Env): Promise<Response> {
  const started = Date.now();
  const secret = request.headers.get('X-Telegram-Bot-Api-Secret-Token') ?? '';
  if (!env.SHARED_WEBHOOK_SECRET || !(await timingSafeEqual(secret, env.SHARED_WEBHOOK_SECRET))) {
    console.log(JSON.stringify({ route: 'shared-webhook', site_id: null, ms: 0, status: 403 }));
    return jsonErr(403, 'forbidden', 'bad secret');
  }

  const update = (await request.json().catch(() => null)) as TgUpdate | null;
  if (!update || typeof update.update_id !== 'number') {
    return Response.json({ ok: true });
  }

  const msg = update.message;
  const chatId = msg?.chat.id ?? null;
  const fromId = msg?.from?.id ?? null;

  // /start on the shared bot
  if (msg?.text?.startsWith('/start')) {
    const arg = msg.text.slice('/start'.length).trim();
    await handleSharedStart(env, arg, msg, chatId, fromId);
    console.log(JSON.stringify({ route: 'shared-webhook', site_id: null, ms: Date.now() - started, status: 200 }));
    return Response.json({ ok: true });
  }

  if (!msg?.text || !chatId || !fromId) {
    return Response.json({ ok: true });
  }

  // Dedupe keyed by the CHAT (owner), not a site: the shared bot's update
  // ids are unique per bot, and chat id scopes the tenant.
  const seen = await env.DB.prepare(
    `INSERT OR IGNORE INTO processed_updates (site_id, update_id, seen_at) VALUES (?, ?, ?)`,
  )
    .bind(`shared:${chatId}`, update.update_id, nowIso())
    .run();
  if ((seen.meta?.changes ?? 1) === 0) {
    return Response.json({ ok: true });
  }

  try {
    await routeSharedMessage(env, msg, chatId, fromId);
  } catch (e) {
    console.log(JSON.stringify({ route: 'shared-webhook', site_id: null, ms: Date.now() - started, status: 200, err: String(e) }));
  }
  console.log(JSON.stringify({ route: 'shared-webhook', site_id: null, ms: Date.now() - started, status: 200 }));
  return Response.json({ ok: true });
}

async function handleSharedStart(
  env: Env,
  arg: string,
  msg: TgMessage,
  chatId: number | null,
  fromId: number | null,
): Promise<void> {
  if (!chatId || !fromId) return;
  const token = env.AUTH_BOT_TOKEN;

  if (!arg) {
    // Bare /start: welcome onboarding. Never binds anything.
    await callBotApi('sendMessage', token, {
      chat_id: chatId,
      text: '👋 Welcome to Standby! Your website chat lands right here in Telegram.\n\nAdd a site from the dashboard (https://try.standby.im/admin/), then open its setup link — or send /start <site-key> with the key the dashboard shows.',
    });
    return;
  }

  // /start <site_key>: claim for THIS chat. Site keys are 26-char unguessable,
  // so possession of the key = authorization. Ownership guards below.
  const site = await env.DB.prepare(`SELECT * FROM sites WHERE site_key = ?`)
    .bind(arg)
    .first<SiteRow>();
  if (!site) {
    await callBotApi('sendMessage', token, {
      chat_id: chatId,
      text: "I don't recognize that site key. Copy it again from the dashboard.",
    });
    return;
  }
  if (site.owner_chat_id !== null && site.owner_chat_id !== chatId) {
    // Already claimed by a different chat: never reveal, never rebind.
    await callBotApi('sendMessage', token, {
      chat_id: chatId,
      text: 'This site is already connected to another Telegram account.',
    });
    return;
  }
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE sites SET owner_chat_id = ?, owner_telegram_user_id = ?, is_shared = 1,
       start_token = NULL, start_token_expires_at = NULL WHERE id = ?`,
    ).bind(chatId, fromId, site.id),
    env.DB.prepare(
      `INSERT INTO admin_users (telegram_user_id, handle, created_at)
       VALUES (?, ?, ?)
       ON CONFLICT(telegram_user_id) DO UPDATE SET handle = excluded.handle`,
    ).bind(fromId, msg.from?.username ?? msg.from?.first_name ?? 'owner', nowIso()),
  ]);
  await callBotApi('sendMessage', token, {
    chat_id: chatId,
    text: `✅ ${site.domain ?? site.site_key} is connected. Customer messages arrive here — reply under any notification and your reply goes straight to that visitor.`,
  });
}

async function routeSharedMessage(
  env: Env,
  msg: TgMessage,
  chatId: number,
  fromId: number,
): Promise<void> {
  // Tenant scope: ONLY this chat's sites. A reply anchor in another owner's
  // chat simply doesn't exist in this scope (cross-tenant read = impossible
  // by construction).
  const mySite = await env.DB.prepare(
    `SELECT id FROM sites WHERE owner_chat_id = ? AND is_shared = 1 AND is_active = 1 LIMIT 1`,
  )
    .bind(chatId)
    .first<{ id: string }>();
  if (!mySite) return; // no shared site claimed: stay silent

  // Ownership check: chat must belong to the claimed user.
  const owner = await env.DB.prepare(
    `SELECT owner_telegram_user_id FROM sites WHERE owner_chat_id = ? LIMIT 1`,
  )
    .bind(chatId)
    .first<{ owner_telegram_user_id: number | null }>();
  if (!owner?.owner_telegram_user_id || owner.owner_telegram_user_id !== fromId) return;

  if (!msg.reply_to_message) {
    // Non-reply from an owner with a claimed shared site: gentle guidance,
    // never a broadcast.
    await callBotApi('sendMessage', env.AUTH_BOT_TOKEN, {
      chat_id: chatId,
      text: 'Reply under a customer\u2019s message so Standby knows where to send it.',
    });
    return;
  }

  // R1: the reply anchors to one notification. telegram_message_id is
  // unique only within one chat, and this chat is the tenant scope.
  const anchor = msg.reply_to_message.message_id;
  const target = await env.DB.prepare(
    `SELECT m.id AS message_id, m.session_id, m.site_id
     FROM chat_messages m JOIN sites s ON s.id = m.site_id
     WHERE s.owner_chat_id = ? AND s.is_shared = 1 AND m.telegram_message_id = ?`,
  )
    .bind(chatId, anchor)
    .first<{ message_id: string; session_id: string; site_id: string }>();
  if (!target) {
    await callBotApi('sendMessage', env.AUTH_BOT_TOKEN, {
      chat_id: chatId,
      text: "I couldn't match that reply to a customer's message. Reply directly under a customer notification so Standby knows where to send it.",
    });
    return;
  }

  const clean = sanitizeForTelegram(msg.text ?? '');
  const id = newId();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO chat_messages
       (id, site_id, session_id, role, text, telegram_message_id, delivery_status, created_at)
       VALUES (?, ?, ?, 'owner', ?, NULL, 'read', ?)`,
    ).bind(id, target.site_id, target.session_id, clean, nowIso()),
    env.DB.prepare(
      `UPDATE chat_messages SET delivery_status = 'read'
       WHERE site_id = ? AND session_id = ? AND role = 'visitor' AND delivery_status IN ('sent','delivered')`,
    ).bind(target.site_id, target.session_id),
    env.DB.prepare(`UPDATE sessions SET last_message_at = ? WHERE id = ?`).bind(nowIso(), target.session_id),
  ]);
  const stub = env.SESSION_ROOM.get(env.SESSION_ROOM.idFromName(target.session_id)) as unknown as OwnerPusher;
  await stub.pushOwnerMessage(clean, id, null).catch(() => undefined);
}

async function lookupSite(env: Env, siteKey: string): Promise<SiteRow | null> {
  const r = await env.DB.prepare(`SELECT * FROM sites WHERE site_key = ?`).bind(siteKey).first<SiteRow>();
  return r ?? null;
}

async function routeMessage(env: Env, site: SiteRow, msg: TgMessage): Promise<void> {
  const fromId = msg.from?.id ?? null;
  const text = msg.text ?? '';

  // /start — the anti-hijack rule. A bare /start from ANYONE binds NOTHING
  // (no owner_chat_id, no sites row). It only captures the sender's identity
  // in admin_users so the dashboard can later DM them a magic link.
  // Only /start <start_token> with a live token claims the site, and this
  // is the ONLY path that ever writes owner_chat_id.
  if (text.startsWith('/start')) {
    const arg = text.slice('/start'.length).trim();
    if (arg && site.start_token && arg === site.start_token) {
      if (!site.start_token_expires_at || Date.parse(site.start_token_expires_at) < Date.now()) {
        await replyOwnerNotice(env, site, msg.chat.id, 'expired');
        return;
      }
      await env.DB.batch([
        env.DB.prepare(
          `UPDATE sites SET owner_chat_id = ?, owner_telegram_user_id = ?,
           start_token = NULL, start_token_expires_at = NULL WHERE id = ?`,
        ).bind(msg.chat.id, fromId, site.id),
        env.DB.prepare(
          `INSERT INTO admin_users (telegram_user_id, handle, created_at)
           VALUES (?, ?, ?)
           ON CONFLICT(telegram_user_id) DO UPDATE SET handle = excluded.handle`,
        ).bind(fromId ?? 0, msg.from?.username ?? msg.from?.first_name ?? 'owner', nowIso()),
      ]);
      await callBotApi('sendMessage', (await tokenFor(env, site)) ?? '', {
        chat_id: msg.chat.id,
        text: '✅ This site is now connected. Customer messages will arrive here — reply under any notification and your reply goes straight to that visitor.',
      });
      return;
    }
    // Bare /start (or wrong arg): identity capture only — safe to upsert.
    if (fromId) {
      await env.DB.prepare(
        `INSERT INTO admin_users (telegram_user_id, handle, created_at)
         VALUES (?, ?, ?)
         ON CONFLICT(telegram_user_id) DO UPDATE SET handle = excluded.handle`,
      )
        .bind(fromId, msg.from?.username ?? msg.from?.first_name ?? 'owner', nowIso())
        .run();
    }
    await replyOwnerNotice(env, site, msg.chat.id, 'unclaimed');
    return;
  }

  // Everything below only matters once the site is claimed.
  if (site.owner_chat_id === null || site.owner_telegram_user_id === null) {
    return; // unclaimed site: stay silent to strangers
  }
  const isOwner = fromId === site.owner_telegram_user_id && msg.chat.id === site.owner_chat_id;
  if (!isOwner) return; // replies from anyone else: ignore silently

  // A reply: route by the anchor (R1). SITE-SCOPED on purpose — Telegram
  // message ids are unique only within one chat, so another site's messages
  // can never collide. reply_to_message.message_id → chat_messages.telegram_message_id.
  if (msg.reply_to_message) {
    const anchor = msg.reply_to_message.message_id;
    const target = await env.DB.prepare(
      `SELECT m.id AS message_id, m.session_id, s.id AS site_id
       FROM chat_messages m JOIN sessions s ON s.id = m.session_id
       WHERE m.site_id = ? AND m.telegram_message_id = ?`,
    )
      .bind(site.id, anchor)
      .first<{ message_id: string; session_id: string; site_id: string }>();
    if (!target) {
      // Forwarded/deleted notification: explain, never guess (no broadcast).
      await callBotApi('sendMessage', (await tokenFor(env, site)) ?? '', {
        chat_id: site.owner_chat_id,
        text: "I couldn't match that reply to a customer's message. Reply directly under a customer notification so Standby knows where to send it.",
      });
      return;
    }
    const clean = sanitizeForTelegram(text);
    const id = newId();
    // The reply itself proves the owner read the thread: mark the visitor
    // message 'read' AND insert role='owner' in one atomic batch.
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO chat_messages
         (id, site_id, session_id, role, text, telegram_message_id, delivery_status, created_at)
         VALUES (?, ?, ?, 'owner', ?, NULL, 'read', ?)`,
      ).bind(id, site.id, target.session_id, clean, nowIso()),
      env.DB.prepare(
        `UPDATE chat_messages SET delivery_status = 'read'
         WHERE site_id = ? AND session_id = ? AND role = 'visitor' AND delivery_status IN ('sent','delivered')`,
      ).bind(site.id, target.session_id),
      env.DB.prepare(`UPDATE sessions SET last_message_at = ? WHERE id = ?`).bind(nowIso(), target.session_id),
    ]);
    // Push to the widget through the DO fan-out (D1 is the ledger).
    const stub = env.SESSION_ROOM.get(env.SESSION_ROOM.idFromName(target.session_id)) as unknown as OwnerPusher;
    await stub.pushOwnerMessage(clean, id, null).catch(() => undefined);
    return;
  }

  // A NON-reply text from the bound owner: rule reminder, never broadcast.
  await callBotApi('sendMessage', (await tokenFor(env, site)) ?? '', {
    chat_id: site.owner_chat_id,
    text: 'Reply under a customer\u2019s message so Standby knows where to send it.',
  });
}

async function replyOwnerNotice(env: Env, site: SiteRow, chatId: number, kind: 'unclaimed' | 'expired'): Promise<void> {
  const token = await tokenFor(env, site);
  if (!token) return;
  const t = kind === 'expired'
    ? 'This setup link has expired. Ask the site owner to generate a new one from the dashboard.'
    : `This bot serves ${site.domain ?? 'a website'}. The owner must open the setup link from the dashboard.`;
  await callBotApi('sendMessage', token, { chat_id: chatId, text: t });
}

export async function tokenFor(env: Env, site: SiteRow): Promise<string | null> {
  if (!site.telegram_bot_token) return null;
  const { openSecret } = await import('../lib/crypto');
  return openSecret(env.MASTER_SECRET, site.telegram_bot_token);
}
