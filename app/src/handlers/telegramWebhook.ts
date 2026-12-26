// Standby — POST /api/telegram-webhook/:siteKey
// The Telegram spine. Verify → dedupe → route → commit → push.
// ALWAYS return 200 to Telegram (it retries non-2xx aggressively);
// log a structured line {route, site_id, ms, status} instead.

import type { Env, SiteRow, AccountRow, ChatMessageRow } from '../lib/types';
import { timingSafeEqual } from '../lib/crypto';
import { callBotApi, sanitizeForTelegram, escapeHtml, pickTelegramPhoto, isImageDocument, downloadTelegramFile, hasSupportedContent, hasUnsupportedMedia, pickOwnerMedia, pickFreePhoto, type TgUpdate, type TgMessage, type OwnerMedia } from '../lib/telegram';
import { MEDIA_MAX_BYTES, VIDEO_MAX_BYTES, maxBytesForKind, sniffForKind, sanitizeMediaName, type MediaRef, type MediaKind } from '../lib/media';
import { putMediaObject } from '../lib/mediaStore';
import { nowIso, newId, ACCOUNT_USER_ID_RE, TEAM_INVITE_CODE_RE, MAX_TEAM_MEMBERS } from '../lib/types';
import { planForSite, FREE_PHOTO_MAX_BYTES } from '../lib/plan';
import { handleBkashCallback, listPendingBkashClaims, operatorChatId } from './bkash';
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
  if (msg && (hasSupportedContent(msg) || hasUnsupportedMedia(msg))) {
    try {
      await routeMessage(env, site, msg!);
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
 *   - /start <user_id>       → authenticate a REGISTERED account (hosted flow)
 *   - /start <invite_code>   → join a business's team as an operator (premium)
 *   - /start <site_key>      → claim that specific site for this chat (wizard flow)
 *   - bare /start            → welcome + onboarding hint (no binding)
 * A bare message that is exactly a user ID (sb-…) or a team invite code
 * (tm-…) also authenticates / joins.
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

  // Pass 21 — the operator's ✅/❌ button on a bKash claim card. Handled before
  // anything else: a button press carries no message, and the review is
  // idempotent by construction (conditional UPDATE), so a Telegram
  // redelivery cannot double-grant. Non-operator presses are answered and
  // ignored.
  if (update.callback_query?.data?.startsWith('bk')) {
    await handleBkashCallback(env, update.callback_query);
    console.log(JSON.stringify({ route: 'shared-webhook', site_id: null, ms: Date.now() - started, status: 200, bkash_review: true }));
    return Response.json({ ok: true });
  }

  const msg = update.message;
  const chatId = msg?.chat.id ?? null;
  const fromId = msg?.from?.id ?? null;

  // /bkash (Pass 21): the operator's pending-claim queue. Operator chats only;
  // a stranger's /bkash falls through to nothing (no oracle).
  if (msg?.text?.startsWith('/bkash')) {
    const op = operatorChatId(env);
    if (op !== null && (chatId === op || fromId === op)) {
      await listPendingBkashClaims(env);
    }
    console.log(JSON.stringify({ route: 'shared-webhook', site_id: null, ms: Date.now() - started, status: 200, bkash_list: true }));
    return Response.json({ ok: true });
  }

  // /start on the shared bot
  if (msg?.text?.startsWith('/start')) {
    const arg = msg.text.slice('/start'.length).trim();
    await handleSharedStart(env, arg, msg, chatId, fromId);
    console.log(JSON.stringify({ route: 'shared-webhook', site_id: null, ms: Date.now() - started, status: 200 }));
    return Response.json({ ok: true });
  }

  if (!msg || !chatId || !fromId) {
    return Response.json({ ok: true });
  }

  // A bare message that is exactly a registered user ID authenticates the
  // account (hosted flow: register on the site → copy the sb-… ID → send it);
  // one that is exactly a team invite code joins that business's team.
  const trimmed = msg.text?.trim() ?? '';
  if (ACCOUNT_USER_ID_RE.test(trimmed)) {
    await handleAccountAuth(env, trimmed, chatId, fromId, msg);
    console.log(JSON.stringify({ route: 'shared-webhook', site_id: null, ms: Date.now() - started, status: 200, auth: true }));
    return Response.json({ ok: true });
  }
  if (TEAM_INVITE_CODE_RE.test(trimmed)) {
    await handleTeamJoin(env, trimmed, chatId, fromId, msg);
    console.log(JSON.stringify({ route: 'shared-webhook', site_id: null, ms: Date.now() - started, status: 200, team_join: true }));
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
    if (hasSupportedContent(msg)) {
      await routeSharedMessage(env, msg, chatId, fromId);
    } else if (hasUnsupportedMedia(msg)) {
      // Video / sticker / animation / video note: silence for strangers,
      // an honest explanation card for owners and members (Pass 19 —
      // previously this was dropped at the gate with NO feedback, the
      // owner never learning why the reply didn't reach the visitor).
      // Dedupe above guarantees the explanation fires once per update.
      await explainUnsupportedReply(env, chatId, fromId);
    }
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
      text: '👋 Welcome to Standby! Your website chat lands right here in Telegram.\n\nNew here? Create your business at https://standby.im/register/ — you get a user ID (sb-…). Send it to this chat and you\'re connected.\n\nAlready registered? Just send your user ID.',
    });
    return;
  }

  // /start <user_id>: authenticate a REGISTERED account (hosted flow).
  if (ACCOUNT_USER_ID_RE.test(arg)) {
    await handleAccountAuth(env, arg, chatId, fromId, msg);
    return;
  }

  // /start <invite_code>: join a business's team (premium team answering).
  if (TEAM_INVITE_CODE_RE.test(arg)) {
    await handleTeamJoin(env, arg, chatId, fromId, msg);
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
  if (mySite) {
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

    // Photo / voice / PDF / video reply (Pass 17 + 19 + 22 + 23): PHOTOS are
    // Free now — the owner's photo reply is delivered (the largest Telegram
    // variant that fits the Free 1 MB cap). Voice, files and video stay
    // Premium: the caption (if any) is delivered as a normal text reply and
    // the owner gets one explanation card, nothing is downloaded, no write.
    const media = pickOwnerMedia(msg);
    if (media) {
      if ((await planForSite(env, target.site_id)) === 'premium') {
        await storeOwnerMedia(env, { siteId: target.site_id, sessionId: target.session_id, chatId, msg, token: env.AUTH_BOT_TOKEN, media });
        return;
      }
      await routeFreeMediaReply(env, { siteId: target.site_id, sessionId: target.session_id, chatId, msg, token: env.AUTH_BOT_TOKEN, media });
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
    return;
  }

  // Not an owner chat: maybe a TEAM MEMBER of some business (premium).
  await routeTeamMemberMessage(env, msg, chatId, fromId);
}

/** Team member routing (premium team answering). The member's OWN chat id is
 *  the tenant scope: message_anchors keys every anchor to member_chat_id, so
 *  a member can only resolve notifications delivered to their own chat —
 *  cross-tenant and cross-member misrouting is structurally impossible.
 *  Membership AND plan are re-verified at reply time, so removal or a
 *  downgrade pauses the member instantly. */
async function routeTeamMemberMessage(
  env: Env,
  msg: TgMessage,
  chatId: number,
  fromId: number,
): Promise<void> {
  const token = env.AUTH_BOT_TOKEN;

  if (msg.reply_to_message) {
    // R1 for teams: the anchor lookup is keyed by THIS member's chat.
    const anchor = msg.reply_to_message.message_id;
    const target = await env.DB.prepare(
      `SELECT site_id, session_id FROM message_anchors
       WHERE member_chat_id = ? AND telegram_message_id = ?`,
    )
      .bind(chatId, anchor)
      .first<{ site_id: string; session_id: string }>();

    if (target) {
      // Re-verify at reply time: still a member AND the business still premium.
      const member = await env.DB.prepare(
        `SELECT m.display_name FROM team_members m
         JOIN accounts a ON a.site_id = m.site_id
         WHERE m.site_id = ? AND m.telegram_chat_id = ? AND m.telegram_user_id = ?
           AND a.plan = 'premium'`,
      )
        .bind(target.site_id, chatId, fromId)
        .first<{ display_name: string | null }>();
      if (!member) return; // removed or plan lapsed: silent

      // Photo / voice / PDF reply from a team member (Pass 17 + 19) —
      // same member-scoped anchor.
      const media = pickOwnerMedia(msg);
      if (media) {
        await storeOwnerMedia(env, {
          siteId: target.site_id, sessionId: target.session_id, chatId, msg,
          token: env.AUTH_BOT_TOKEN, viaMember: member.display_name, media,
        });
        return;
      }

      const clean = sanitizeForTelegram(msg.text ?? '');
      const id = newId();
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO chat_messages
           (id, site_id, session_id, role, text, telegram_message_id, delivery_status, via_member, created_at)
           VALUES (?, ?, ?, 'owner', ?, NULL, 'read', ?, ?)`,
        ).bind(id, target.site_id, target.session_id, clean, member.display_name, nowIso()),
        env.DB.prepare(
          `UPDATE chat_messages SET delivery_status = 'read'
           WHERE site_id = ? AND session_id = ? AND role = 'visitor' AND delivery_status IN ('sent','delivered')`,
        ).bind(target.site_id, target.session_id),
        env.DB.prepare(`UPDATE sessions SET last_message_at = ? WHERE id = ?`).bind(nowIso(), target.session_id),
      ]);
      const stub = env.SESSION_ROOM.get(env.SESSION_ROOM.idFromName(target.session_id)) as unknown as OwnerPusher;
      await stub.pushOwnerMessage(clean, id, null).catch(() => undefined);
      return;
    }

    // No anchor in THIS chat: if they're a member anywhere, explain — else
    // stay silent (strangers must learn nothing about teams that exist).
    const memberAnywhere = await memberScopeExists(env, chatId, fromId);
    if (memberAnywhere) {
      await callBotApi('sendMessage', token, {
        chat_id: chatId,
        text: "I couldn't match that reply to a customer's message. Reply directly under a customer notification so Standby knows where to send it.",
      });
    }
    return;
  }

  // Non-reply from a member: gentle guidance, never a broadcast.
  const memberAnywhere = await memberScopeExists(env, chatId, fromId);
  if (memberAnywhere) {
    await callBotApi('sendMessage', token, {
      chat_id: chatId,
      text: 'Reply under a customer\u2019s message so Standby knows where to send it.',
    });
  }
}

/** Does this chat + user form a live (premium) membership anywhere? Used only
 *  to decide whether the bot may explain itself — never for routing. */
async function memberScopeExists(env: Env, chatId: number, fromId: number): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS x FROM team_members m
     JOIN accounts a ON a.site_id = m.site_id
     WHERE m.telegram_chat_id = ? AND m.telegram_user_id = ? AND a.plan = 'premium'
     LIMIT 1`,
  )
    .bind(chatId, fromId)
    .first<{ x: number }>();
  return !!row;
}

/** An owner/member sent something Standby can't deliver (sticker,
 *  animation). One honest explanation card — no row, no
 *  broadcast, and silence for strangers (they must learn nothing). */
async function explainUnsupportedReply(env: Env, chatId: number, fromId: number): Promise<void> {
  const owner = await env.DB.prepare(
    `SELECT 1 AS x FROM sites WHERE owner_chat_id = ? LIMIT 1`,
  )
    .bind(chatId)
    .first<{ x: number }>();
  const member = owner ? null : await memberScopeExists(env, chatId, fromId);
  if (!owner && !member) return;
  await callBotApi('sendMessage', env.AUTH_BOT_TOKEN, {
    chat_id: chatId,
    text: "Standby delivers text, photos, voice notes, PDF files and videos through the chat — stickers and animations can't be forwarded to the visitor. Reply with text, a photo, a voice note, a PDF or a video and it goes straight through.",
  });
}

/** Join a business's team with an owner-issued invite code (premium).
 *  Possession of the unguessable code = authorization (same rule as site
 *  keys and user ids). Single use, 24 h TTL, member cap enforced. */
async function handleTeamJoin(
  env: Env,
  code: string,
  chatId: number,
  fromId: number,
  msg: TgMessage,
): Promise<void> {
  const token = env.AUTH_BOT_TOKEN;
  const invite = await env.DB.prepare(
    `SELECT i.*, a.plan, a.business_name
     FROM team_invites i JOIN accounts a ON a.site_id = i.site_id
     WHERE i.code = ?`,
  )
    .bind(code)
    .first<{ site_id: string; plan: string; business_name: string; expires_at: string; used_at: string | null }>();

  if (!invite) {
    await callBotApi('sendMessage', token, {
      chat_id: chatId,
      text: "I don't recognize that invite code. Ask the business owner for a fresh one from their dashboard.",
    });
    return;
  }
  if (invite.used_at) {
    await callBotApi('sendMessage', token, {
      chat_id: chatId,
      text: 'This invite has already been used. Ask the owner to create a new one in their dashboard (Team tab).',
    });
    return;
  }
  if (Date.parse(invite.expires_at) < Date.now()) {
    await callBotApi('sendMessage', token, {
      chat_id: chatId,
      text: 'This invite has expired. Ask the owner to create a new one in their dashboard (Team tab).',
    });
    return;
  }
  if (invite.plan !== 'premium') {
    // The plan was downgraded after the invite was issued.
    await callBotApi('sendMessage', token, {
      chat_id: chatId,
      text: 'Team answering is a premium feature and this business is no longer premium. 📈 The owner can upgrade at https://standby.im/register/ (or contact support).',
    });
    return;
  }

  // The owner clicking their own invite would double-notify them.
  const site = await env.DB.prepare(`SELECT owner_telegram_user_id FROM sites WHERE id = ?`)
    .bind(invite.site_id)
    .first<{ owner_telegram_user_id: number | null }>();
  if (site?.owner_telegram_user_id === fromId) {
    await callBotApi('sendMessage', token, {
      chat_id: chatId,
      text: 'You already own this business — its customer messages arrive right here. ✅',
    });
    return;
  }

  // Member cap: owner + MAX_TEAM_MEMBERS operators.
  const count = await env.DB.prepare(`SELECT COUNT(*) AS c FROM team_members WHERE site_id = ?`)
    .bind(invite.site_id)
    .first<{ c: number }>();
  if ((count?.c ?? 0) >= MAX_TEAM_MEMBERS) {
    await callBotApi('sendMessage', token, {
      chat_id: chatId,
      text: `This team is full (owner + ${MAX_TEAM_MEMBERS} members). The owner can remove a member in the dashboard's Team tab first.`,
    });
    return;
  }

  // Bind the member + consume the invite + capture identity — one atomic
  // batch. UNIQUE(site_id, telegram_user_id) keeps a re-join idempotent
  // (an invite is single-use, so this only fires on a live second invite).
  const handle = msg.from?.username ?? msg.from?.first_name ?? 'member';
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO team_members (id, site_id, telegram_user_id, telegram_chat_id, display_name, joined_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(site_id, telegram_user_id) DO NOTHING`,
    ).bind(newId(), invite.site_id, fromId, chatId, handle, nowIso()),
    env.DB.prepare(`UPDATE team_invites SET used_at = ? WHERE site_id = ?`).bind(nowIso(), invite.site_id),
    env.DB.prepare(
      `INSERT INTO admin_users (telegram_user_id, handle, created_at)
       VALUES (?, ?, ?)
       ON CONFLICT(telegram_user_id) DO UPDATE SET handle = excluded.handle`,
    ).bind(fromId, handle, nowIso()),
  ]);

  const host = env.WORKER_HOST ?? 'https://standby.im';
  await callBotApi('sendMessage', token, {
    chat_id: chatId,
    text:
      `✅ You're now answering for <b>${escapeHtml(invite.business_name)}</b>!\n\n` +
      `Customer messages from their website arrive here too — reply under any notification and your answer goes straight to that visitor.\n\n` +
      `You can also open the dashboard below to see chats and customers from your phone.`,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: { inline_keyboard: [[{ text: '📊 Open dashboard', web_app: { url: `${host}/mini/` } }]] },
  });
  // Same menu-button install the owner gets: the dashboard lives one tap
  // away in this chat's ☰ menu for the member too.
  await callBotApi('setChatMenuButton', token, {
    chat_id: chatId,
    menu_button: { type: 'web_app', text: 'Dashboard', web_app: { url: `${host}/mini/` } },
  });
}

/** Authenticate a REGISTERED account inside the shared bot: binds this
 *  Telegram chat to the account's business, sends the branded welcome, and
 *  installs the Mini App as the chat's menu button. Idempotent: re-sending
 *  the user ID re-sends the welcome. Anti-hijack mirrors the site-claim
 *  rules: a claimed account can never be stolen by a second chat, and on the
 *  free plan one Telegram account can only manage one business. */
async function handleAccountAuth(
  env: Env,
  userId: string,
  chatId: number,
  fromId: number,
  msg: TgMessage,
): Promise<void> {
  const token = env.AUTH_BOT_TOKEN;
  const account = await env.DB.prepare(`SELECT * FROM accounts WHERE user_id = ?`)
    .bind(userId.toLowerCase())
    .first<AccountRow>();
  if (!account) {
    await callBotApi('sendMessage', token, {
      chat_id: chatId,
      text: "I don't recognize that user ID. Copy it again from your registration confirmation (it looks like sb-xxxx).",
    });
    return;
  }

  // The account's site must be free (or already bound to THIS chat).
  const site = await env.DB.prepare(`SELECT owner_chat_id FROM sites WHERE id = ?`)
    .bind(account.site_id)
    .first<{ owner_chat_id: number | null }>();
  if (site && site.owner_chat_id !== null && site.owner_chat_id !== chatId) {
    await callBotApi('sendMessage', token, {
      chat_id: chatId,
      text: 'This user ID is already connected to another Telegram account.',
    });
    return;
  }

  // Free plan: one Telegram account manages one business. (Premium may bind
  // the same Telegram account to several businesses.)
  const other = await env.DB.prepare(
    `SELECT plan FROM accounts WHERE telegram_user_id = ? AND id != ? LIMIT 1`,
  )
    .bind(fromId, account.id)
    .first<{ plan: string }>();
  if (other && (other.plan === 'free' || account.plan === 'free')) {
    await callBotApi('sendMessage', token, {
      chat_id: chatId,
      text: 'One Telegram account manages one business on the free plan. 📈 Premium unlocks more businesses and team members — upgrade at https://standby.im/register/ (or contact support).',
    });
    return;
  }

  // Bind: the account, its site, and the identity row — one atomic batch.
  const handle = msg.from?.username ?? msg.from?.first_name ?? 'owner';
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE accounts SET telegram_user_id = ?, telegram_chat_id = ? WHERE id = ?`,
    ).bind(fromId, chatId, account.id),
    env.DB.prepare(
      `UPDATE sites SET owner_chat_id = ?, owner_telegram_user_id = ?, is_shared = 1,
       start_token = NULL, start_token_expires_at = NULL WHERE id = ?`,
    ).bind(chatId, fromId, account.site_id),
    env.DB.prepare(
      `INSERT INTO admin_users (telegram_user_id, handle, created_at)
       VALUES (?, ?, ?)
       ON CONFLICT(telegram_user_id) DO UPDATE SET handle = excluded.handle`,
    ).bind(fromId, handle, nowIso()),
  ]);

  await sendBusinessWelcome(env, { ...account, telegram_user_id: fromId, telegram_chat_id: chatId }, chatId);
}

/** Branded welcome: business logo as the photo, the caption confirms the
 *  connection, and one button opens the Mini App dashboard. Also installs
 *  the dashboard as the chat's ☰ menu button so it is always one tap away. */
async function sendBusinessWelcome(env: Env, account: AccountRow, chatId: number): Promise<void> {
  const host = env.WORKER_HOST ?? 'https://standby.im';
  const caption =
    `✅ <b>${escapeHtml(account.business_name)}</b> is connected!\n\n` +
    `Customer messages from your site arrive right here — reply under any notification and your answer reaches that visitor instantly.\n\n` +
    `Your user ID: <code>${account.user_id}</code> — keep it; it signs you into the dashboard below.`;
  const keyboard = {
    inline_keyboard: [[{ text: '📊 Open dashboard', web_app: { url: `${host}/mini/` } }]],
  };

  let sent = false;
  if (account.logo) {
    const r = await callBotApi('sendPhoto', env.AUTH_BOT_TOKEN, {
      chat_id: chatId,
      photo: `${host}/api/logo/${account.user_id}`,
      caption,
      parse_mode: 'HTML',
      reply_markup: keyboard,
    });
    sent = r.ok;
  }
  if (!sent) {
    await callBotApi('sendMessage', env.AUTH_BOT_TOKEN, {
      chat_id: chatId,
      text: caption,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: keyboard,
    });
  }

  await callBotApi('setChatMenuButton', env.AUTH_BOT_TOKEN, {
    chat_id: chatId,
    menu_button: { type: 'web_app', text: 'Dashboard', web_app: { url: `${host}/mini/` } },
  });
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
    // Photo / voice / PDF / video reply (Pass 17 + 19 + 22 + 23) — bytes land
    // in R2, the caption in D1. Photos are Free now: the free path picks the
    // largest Telegram variant that fits the 1 MB cap; voice/file/video stay
    // Premium (caption-as-text + explanation card).
    const media = pickOwnerMedia(msg);
    if (media) {
      const siteToken = (await tokenFor(env, site)) ?? '';
      if ((await planForSite(env, site.id)) === 'premium') {
        await storeOwnerMedia(env, {
          siteId: site.id, sessionId: target.session_id, chatId: site.owner_chat_id!, msg,
          token: siteToken, media,
        });
        return;
      }
      await routeFreeMediaReply(env, { siteId: site.id, sessionId: target.session_id, chatId: site.owner_chat_id!, msg, token: siteToken, media });
      return;
    }
    if (!hasSupportedContent(msg)) {
      // Unsupported kind on this site's bot: same honest explanation.
      await callBotApi('sendMessage', (await tokenFor(env, site)) ?? '', {
        chat_id: site.owner_chat_id,
        text: "Standby delivers text, photos, voice notes, PDF files and videos through the chat — that message type can't be forwarded to the visitor. Reply with text, a photo, a voice note, a PDF or a video and it goes straight through.",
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

  // A NON-reply from the bound owner (text or media): rule reminder, never
  // broadcast.
  if (hasSupportedContent(msg) || hasUnsupportedMedia(msg)) {
    await callBotApi('sendMessage', (await tokenFor(env, site)) ?? '', {
      chat_id: site.owner_chat_id,
      text: 'Reply under a customer\u2019s message so Standby knows where to send it.',
    });
  }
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

/** FREE-site media reply routing (Pass 23). PHOTOS are Free: pick the
 *  largest Telegram variant that fits the 1 MB Free cap (progressive sizes
 *  make this almost always possible) and deliver it through the normal
 *  store path. Voice, files and video stay Premium: no download, no write —
 *  the caption (if any) is delivered as a normal text reply (the words
 *  always survive) and the owner gets ONE explanation card. Once per update
 *  is guaranteed by the webhook's own processed_updates dedupe. */
async function routeFreeMediaReply(
  env: Env,
  args: { siteId: string; sessionId: string; chatId: number; msg: TgMessage; token: string; media: OwnerMedia },
): Promise<void> {
  if (args.media.kind === 'photo') {
    const fit = pickFreePhoto(args.msg, FREE_PHOTO_MAX_BYTES);
    if (fit) {
      // Photos work on Free — deliver through the same store path as
      // premium, capped at the fitting variant.
      await storeOwnerMedia(env, {
        siteId: args.siteId,
        sessionId: args.sessionId,
        chatId: args.chatId,
        msg: args.msg,
        token: args.token,
        media: { kind: 'photo', fileId: fit.file_id, w: fit.width, h: fit.height, name: null },
        capBytes: FREE_PHOTO_MAX_BYTES,
        capExplainsFree: true,
      });
      return;
    }
    // No declared variant fits (rare): degrade honestly — caption-as-text.
    await deliverFreeMediaReply(env, { ...args, kind: 'photo', reason: 'size' });
    return;
  }
  await deliverFreeMediaReply(env, { ...args, kind: args.media.kind, reason: 'plan' });
}

/** The explanation + caption-as-text degrade for a Premium-only reply kind
 *  (voice / file / video) — or a free photo too large for every declared
 *  variant. Updated for Pass 23: the wording leads with what DOES work
 *  ("Photos work on the Free plan"). */
async function deliverFreeMediaReply(
  env: Env,
  args: { siteId: string; sessionId: string; chatId: number; msg: TgMessage; token: string; kind: MediaKind; reason: 'plan' | 'size' },
): Promise<void> {
  const host = env.WORKER_HOST ?? 'https://standby.im';
  const acct = await env.DB.prepare(`SELECT user_id FROM accounts WHERE site_id = ?`)
    .bind(args.siteId)
    .first<{ user_id: string }>();
  const upgrade = acct ? `${host}/premium/?user=${encodeURIComponent(acct.user_id)}` : `${host}/premium/`;

  const caption = sanitizeForTelegram(args.msg.caption ?? '');
  if (caption) {
    const id = newId();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO chat_messages
         (id, site_id, session_id, role, text, telegram_message_id, delivery_status, created_at)
         VALUES (?, ?, ?, 'owner', ?, NULL, 'read', ?)`,
      ).bind(id, args.siteId, args.sessionId, caption, nowIso()),
      env.DB.prepare(
        `UPDATE chat_messages SET delivery_status = 'read'
         WHERE site_id = ? AND session_id = ? AND role = 'visitor' AND delivery_status IN ('sent','delivered')`,
      ).bind(args.siteId, args.sessionId),
      env.DB.prepare(`UPDATE sessions SET last_message_at = ? WHERE id = ?`).bind(nowIso(), args.sessionId),
    ]);
    const stub = env.SESSION_ROOM.get(env.SESSION_ROOM.idFromName(args.sessionId)) as unknown as OwnerPusher;
    await stub.pushOwnerMessage(caption, id, null).catch(() => undefined);
  }

  const kindWord = args.kind === 'voice' ? 'Voice notes' : args.kind === 'video' ? 'Videos' : 'Files';
  const explanation =
    args.kind === 'photo'
      ? `That photo is over the 1 MB the Free plan can relay and Telegram offered no smaller copy. The caption was delivered as text. Photos work on the Free plan up to 1 MB; Premium relays full quality → ${upgrade}`
      : caption
        ? `${kindWord} are a Premium feature — photos work on the Free plan. Your text reply was delivered.\nUpgrade → ${upgrade}`
        : `Nothing was delivered — ${kindWord.toLowerCase()} are a Premium feature. Photos and text work on the Free plan.\nReply with text or a photo, or upgrade → ${upgrade}`;
  await callBotApi('sendMessage', args.token, {
    chat_id: args.chatId,
    text: explanation,
    disable_web_page_preview: true,
  });
}

/** Owner sent a PHOTO, VOICE note, audio file, DOCUMENT or VIDEO anchored
 *  to a customer message (Pass 17 + 19 + 22 + 23):
 *  getFile → download → re-sniff by kind → MediaStore (R2 + the D1 ledger
 *  row + the byte counter) → D1 message row → widget push with the media
 *  ref. Degradation keeps the words: download fails / oversized / bytes
 *  don't match the kind → the caption still arrives as text with an emoji
 *  prefix. Video cap 8 MB (Telegram's bot download limit is 20 MB — the
 *  refusal is ours, stated honestly to the owner). Free-plan photo replies
 *  are capped at 1 MB (routeFreeMediaReply passes capBytes + a variant that
 *  already fits; a post-download overflow degrades honestly). A non-PDF
 *  document can't be delivered at all: explanation to the owner, no row. */
async function storeOwnerMedia(
  env: Env,
  args: {
    siteId: string;
    sessionId: string;
    chatId: number; // where the reply came from — explanations go here
    msg: TgMessage;
    token: string;
    viaMember?: string | null;
    media: OwnerMedia;
    capBytes?: number; // Pass 23: Free photo replies cap at 1 MB
    capExplainsFree?: boolean; // the oversize explanation names the Free cap
  },
): Promise<void> {
  const m = args.media;
  let stored: { id: string; w: number; h: number; kind: 'photo' | 'voice' | 'file' | 'video'; name: string | null; dur: number | null } | null = null;

  // Genuine typing signal (Pass 20): media replies take real work (getFile →
  // download → store) — the visitor's widget shows the typing indicator for
  // exactly the duration that work is in flight, then the message lands.
  // Telegram's Bot API never tells bots when a user starts typing, so this
  // is the only honest "typing from the Telegram side" there can be.
  const roomStub = env.SESSION_ROOM.get(env.SESSION_ROOM.idFromName(args.sessionId)) as unknown as OwnerPusher;
  await roomStub.pushTyping().catch(() => undefined);

  const cap = args.capBytes ?? maxBytesForKind(m.kind);
  const capLabel = args.capExplainsFree ? '1 MB (Free plan)' : m.kind === 'video' ? '8 MB' : '2 MB';
  const d = await downloadTelegramFile(args.token, m.fileId);
  if (d.ok && d.bytes && d.bytes.byteLength > cap && m.kind === 'video') {
    // Oversized video: Telegram would fetch up to 20 MB — our store caps
    // video at 8 MB so the storage budget stays bounded. Refuse the bytes,
    // keep the words (the degrade below delivers the caption), explain once.
    await callBotApi('sendMessage', args.token, {
      chat_id: args.chatId,
      text: `That video is over the 8 MB limit Standby can relay — the caption (if any) was delivered as text. Try a shorter clip, or describe it in a reply.`,
    });
  }
  if (d.ok && d.bytes && d.bytes.byteLength <= cap) {
    const mime = sniffForKind(d.bytes, m.kind);
    if (mime) {
      const w = m.kind === 'photo' ? m.w : 0;
      const h = m.kind === 'photo' ? m.h : 0;
      const name = m.kind === 'file' ? sanitizeMediaName(m.name) : null;
      const ref = await putMediaObject(env, args.siteId, d.bytes, mime, { kind: m.kind, w, h, name, dur: m.kind === 'voice' || m.kind === 'video' ? m.dur : undefined });
      stored = { id: ref.id, w: ref.w, h: ref.h, kind: m.kind, name: ref.name, dur: m.kind === 'voice' || m.kind === 'video' ? m.dur : null };
    } else if (m.kind === 'file') {
      // The document's bytes are not a PDF — undeliverable, no row, explain.
      await callBotApi('sendMessage', args.token, {
        chat_id: args.chatId,
        text: "Standby forwards PDF files only — that document can't go through the chat. Export it as PDF (or describe it in text) and it reaches the visitor.",
      });
      return;
    }
  } else if (d.ok && d.bytes && d.bytes.byteLength > cap && m.kind === 'photo' && args.capExplainsFree) {
    // Free photo reply whose downloaded bytes still overflow the cap (the
    // declared file_size lied): keep the words, explain the cap honestly.
    await callBotApi('sendMessage', args.token, {
      chat_id: args.chatId,
      text: `That photo is over the ${capLabel} the Free plan can relay — the caption (if any) was delivered as text. Premium relays full-quality photos.`,
    });
  }

  const caption = sanitizeForTelegram(args.msg.caption ?? '');
  const degrade = m.kind === 'voice'
    ? `🎙 Voice message${caption ? ` — ${caption}` : ''}`
    : m.kind === 'file'
      ? `📎 ${sanitizeMediaName(m.name) ?? 'File'}${caption ? ` — ${caption}` : ''}`
      : m.kind === 'video'
        ? `🎬 Video${caption ? ` — ${caption}` : ''}`
        : `📷 ${caption}`.trim();
  const text = stored ? caption : degrade;
  const id = newId();
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO chat_messages
       (id, site_id, session_id, role, text, telegram_message_id, delivery_status, media_id, media_w, media_h, media_kind, media_name, via_member, created_at)
       VALUES (?, ?, ?, 'owner', ?, NULL, 'read', ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, args.siteId, args.sessionId, text, stored?.id ?? null, stored?.w ?? null, stored?.h ?? null, stored?.kind ?? null, stored?.name ?? null, args.viaMember ?? null, now),
    env.DB.prepare(
      `UPDATE chat_messages SET delivery_status = 'read'
       WHERE site_id = ? AND session_id = ? AND role = 'visitor' AND delivery_status IN ('sent','delivered')`,
    ).bind(args.siteId, args.sessionId),
    env.DB.prepare(`UPDATE sessions SET last_message_at = ? WHERE id = ?`).bind(now, args.sessionId),
  ]);
  const mediaRef: MediaRef | null = stored
    ? { id: stored.id, w: stored.w, h: stored.h, kind: stored.kind, name: stored.name, dur: stored.dur }
    : null;
  const stub = env.SESSION_ROOM.get(env.SESSION_ROOM.idFromName(args.sessionId)) as unknown as OwnerPusher;
  await stub.pushOwnerMessage(text, id, null, mediaRef).catch(() => undefined);
}
