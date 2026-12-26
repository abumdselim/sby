// Standby — the cron drain (P5): [triggers] crons = ["*/1 * * * *"], one
// trigger (free plan allows 5; we use 1). 1,440 invocations/day count
// against the 100k/day Worker request budget — negligible. Each tick reads
// ≤100 outbox rows and writes ≤100 — well inside D1's 100k/day rows-written.
// The same tick aggregates message_stats per site (never per message).

import type { Env } from '../lib/types';
import { newId, nowIso } from '../lib/types';
import { openSecret } from '../lib/crypto';
import { sendOwnerNotification, sendOwnerMediaNotification } from '../lib/telegram';
import { mediaKey, sniffForKind, kindFromMeta, type MediaMeta, type MediaKind } from '../lib/media';
import { markDelivered, markAttemptFailed, MAX_ATTEMPTS } from '../lib/outbox';

const DRAIN_BATCH = 100;

export interface PendingRow {
  id: string;
  site_id: string;
  session_id: string;
  chat_message_id: string;
  attempts: number;
  last_error: string | null;
  created_at: string;
  member_chat_id: number | null; // set → a TEAM member's copy (fan-out)
}

/** The site columns a delivery attempt needs (drain SELECT joins these in). */
export interface PendingRowWithSite extends PendingRow {
  telegram_bot_token: string | null;
  is_shared: number;
  owner_chat_id: number | null;
}

export async function runScheduledTick(env: Env): Promise<void> {
  await drainOutbox(env);
  await rollupStats(env);
  await pruneProcessedUpdates(env);
  await pruneQuotaNotices(env);
}

async function drainOutbox(env: Env): Promise<void> {
  const now = nowIso();
  const rows = await env.DB.prepare(
    `SELECT p.*, s.telegram_bot_token, s.is_shared, s.owner_chat_id
     FROM pending_notifications p
     JOIN sites s ON s.id = p.site_id
     WHERE p.next_attempt_at <= ? AND p.attempts < ?
     ORDER BY p.created_at ASC LIMIT ?`,
  )
    .bind(now, MAX_ATTEMPTS, DRAIN_BATCH)
    .all<PendingRowWithSite>();
  if (rows.results.length === 0) return;

  for (const row of rows.results) {
    await attemptPendingRow(env, row);
  }
}

/** ONE delivery attempt for a single outbox row — the shared engine of the
 *  cron drain AND the owner's dashboard one-click replay (Pass 7), so a
 *  manual replay can never diverge from what the cron would have done:
 *  member copies re-verify membership+plan, unclaimed sites keep their
 *  gentle cadence (24 h park), and a failure keeps the backoff schedule.
 *  Idle for free sites: this runs only when a row exists. */
export async function attemptPendingRow(env: Env, row: PendingRowWithSite): Promise<void> {
  // TEAM member copy: deliver to member_chat_id with its own anchor.
  if (row.member_chat_id !== null) {
    await drainMemberCopy(env, row);
    return;
  }
  if (!row.is_shared && !row.telegram_bot_token) {
    // Bring-your-own-bot site deleted mid-flight: park it.
    await markAttemptFailed(env.DB, row.id, row.attempts, 'site gone');
    return;
  }
  if (row.owner_chat_id === null) {
    // Unclaimed site: retry at a gentle cadence (5 min) so the message
    // lands soon after the owner presses Start; park after 24 h so the
    // row stays dashboard-visible instead of silently dropped.
    if (Date.parse(row.created_at) < Date.now() - 24 * 3600 * 1000) {
      await markAttemptFailed(env.DB, row.id, MAX_ATTEMPTS - 1, 'site unclaimed 24h');
    } else {
      await env.DB.prepare(
        `UPDATE pending_notifications SET next_attempt_at = ?, last_error = 'site unclaimed' WHERE id = ?`,
      )
        .bind(new Date(Date.now() + 5 * 60 * 1000).toISOString(), row.id)
        .run();
    }
    return;
  }
  try {
    const token = row.is_shared
      ? env.AUTH_BOT_TOKEN
      : await openSecret(env.MASTER_SECRET, row.telegram_bot_token!);
    const msg = await loadPendingMessage(env, row.chat_message_id);
    if (!msg) {
      await markDelivered(env.DB, row.id); // message deleted; nothing to send
      return;
    }
    const r = await sendPendingNotification(env, token, row.owner_chat_id!, msg);
    if (r.ok && r.messageId) {
      await env.DB.batch([
        env.DB.prepare(`UPDATE chat_messages SET telegram_message_id = ? WHERE id = ?`).bind(r.messageId, row.chat_message_id),
        env.DB.prepare(`DELETE FROM pending_notifications WHERE id = ?`).bind(row.id),
      ]);
    } else {
      await markAttemptFailed(env.DB, row.id, row.attempts, r.error ?? 'send failed', r.retryAfter);
    }
  } catch (e) {
    await markAttemptFailed(env.DB, row.id, row.attempts, String(e));
  }
}

/** One delivery attempt for a pending message — the stored media kind
 *  decides the send method (photo / voice / audio / document); a KV miss
 *  (90-day TTL outlives the 24 h park, but belt-and-braces) degrades to the
 *  text card with the kind's emoji. The caption is never dropped. */
async function sendPendingNotification(
  env: Env,
  token: string,
  chatId: number,
  msg: { text: string; created_at: string; page_url: string | null; display_name: string | null; media_id: string | null; media_kind: MediaKind | null; media_name: string | null },
): Promise<{ ok: boolean; messageId?: number; error?: string; retryAfter?: number }> {
  const name = msg.display_name ?? 'Visitor';
  if (msg.media_id) {
    const got = await env.CACHE.getWithMetadata<MediaMeta>(mediaKey(msg.media_id), 'arrayBuffer');
    if (got.value && got.metadata) {
      const bytes = new Uint8Array(got.value);
      const kind: MediaKind = msg.media_kind ?? kindFromMeta(got.metadata);
      const mime = sniffForKind(bytes, kind);
      if (mime) {
        return sendOwnerMediaNotification(token, chatId, name, msg.page_url, msg.text, msg.created_at, {
          bytes, mime, kind, name: msg.media_name ?? got.metadata.n ?? null, dur: got.metadata.d ?? null,
        });
      }
    }
    const emoji = (msg.media_kind ?? 'photo') === 'voice'
      ? '🎙 Voice message'
      : msg.media_kind === 'file' ? `📎 ${msg.media_name ?? 'File'}`
      : msg.media_kind === 'video' ? '🎬 Video'
      : '📷';
    return sendOwnerNotification(token, chatId, name, msg.page_url, msg.text || emoji, msg.created_at);
  }
  return sendOwnerNotification(token, chatId, name, msg.page_url, msg.text, msg.created_at);
}

/** Drain one TEAM member copy. Idempotent by construction: if the anchor
 *  already exists (inline send won a race), the row is simply cleared. If
 *  the member was removed or the business downgraded since enqueue, the
 *  notification is moot — clear it too, never send. */
async function drainMemberCopy(env: Env, row: PendingRow & { owner_chat_id: number | null }): Promise<void> {
  const memberChatId = row.member_chat_id!; // caller checked: member copy
  try {
    const already = await env.DB.prepare(
      `SELECT 1 AS x FROM message_anchors WHERE chat_message_id = ? AND member_chat_id = ?`,
    )
      .bind(row.chat_message_id, memberChatId)
      .first();
    if (already) {
      await markDelivered(env.DB, row.id); // delivered inline after all
      return;
    }
    // Still a member AND the business still premium? Both can change while
    // the row sits in the outbox — re-verify, don't assume.
    const live = await env.DB.prepare(
      `SELECT 1 AS x FROM team_members m
       JOIN accounts a ON a.site_id = m.site_id
       WHERE m.site_id = ? AND m.telegram_chat_id = ? AND a.plan = 'premium'`,
    )
      .bind(row.site_id, memberChatId)
      .first();
    if (!live) {
      await markDelivered(env.DB, row.id); // member removed / plan lapsed
      return;
    }
    const msg = await loadPendingMessage(env, row.chat_message_id);
    if (!msg) {
      await markDelivered(env.DB, row.id); // message deleted; nothing to send
      return;
    }
    const r = await sendPendingNotification(env, env.AUTH_BOT_TOKEN, memberChatId, msg);
    if (r.ok && r.messageId) {
      await env.DB.batch([
        env.DB.prepare(
          `INSERT OR IGNORE INTO message_anchors
           (chat_message_id, site_id, session_id, member_chat_id, telegram_message_id)
           VALUES (?, ?, ?, ?, ?)`,
        ).bind(row.chat_message_id, row.site_id, row.session_id, memberChatId, r.messageId),
        env.DB.prepare(`DELETE FROM pending_notifications WHERE id = ?`).bind(row.id),
      ]);
    } else {
      await markAttemptFailed(env.DB, row.id, row.attempts, r.error ?? 'send failed', r.retryAfter);
    }
  } catch (e) {
    await markAttemptFailed(env.DB, row.id, row.attempts, String(e));
  }
}

/** The message body + visitor context for a pending notification. */
async function loadPendingMessage(
  env: Env,
  chatMessageId: string,
): Promise<{ text: string; created_at: string; page_url: string | null; display_name: string | null; media_id: string | null; media_kind: MediaKind | null; media_name: string | null } | null> {
  return env.DB.prepare(
    `SELECT m.text, m.created_at, s.page_url, v.display_name, m.media_id, m.media_kind, m.media_name
     FROM chat_messages m
     JOIN sessions s ON s.id = m.session_id
     JOIN visitors v ON v.id = s.visitor_id
     WHERE m.id = ?`,
  )
    .bind(chatMessageId)
    .first<{ text: string; created_at: string; page_url: string | null; display_name: string | null; media_id: string | null; media_kind: MediaKind | null; media_name: string | null }>();
}

/** Per-site daily rollup in ONE upsert per site — never per message, never KV
 *  (1,000 writes/day cap). The DO UPDATE carries a change guard: ticks where
 *  nothing changed write zero rows (otherwise 1,440 no-op upserts/day/site
 *  burned ~2,880 rows of the D1 write budget — the load test caught this).
 *  CSV/exports count as D1 rows-read on read paths. */
async function rollupStats(env: Env): Promise<void> {
  const day = nowIso().slice(0, 10);
  const sites = await env.DB.prepare(`SELECT id FROM sites`).all<{ id: string }>();
  const stmts: D1PreparedStatement[] = [];
  for (const s of sites.results) {
    const agg = await env.DB.prepare(
      `SELECT
        SUM(CASE WHEN role='visitor' THEN 1 ELSE 0 END) AS inbound,
        SUM(CASE WHEN role='owner' THEN 1 ELSE 0 END) AS outbound,
        SUM(CASE WHEN role='visitor' AND delivery_status='read' THEN 1 ELSE 0 END) AS replies
       FROM chat_messages WHERE site_id = ? AND created_at >= ?`,
    )
      .bind(s.id, `${day}T00:00:00`)
      .first<{ inbound: number | null; outbound: number | null; replies: number | null }>();
    if ((agg?.inbound ?? 0) === 0 && (agg?.outbound ?? 0) === 0) continue;
    stmts.push(
      env.DB.prepare(
        `INSERT INTO message_stats (site_id, day, inbound, outbound, replies) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(site_id, day) DO UPDATE SET
           inbound = excluded.inbound, outbound = excluded.outbound, replies = excluded.replies
         WHERE message_stats.inbound != excluded.inbound
            OR message_stats.outbound != excluded.outbound
            OR message_stats.replies != excluded.replies`,
      ).bind(s.id, day, agg?.inbound ?? 0, agg?.outbound ?? 0, agg?.replies ?? 0),
    );
  }
  if (stmts.length) await env.DB.batch(stmts);
}

/** The dedupe seen-set grows forever otherwise; keep 7 days (replays beyond
 *  that are impossible — Telegram's own redelivery window is minutes). */
async function pruneProcessedUpdates(env: Env): Promise<void> {
  await env.DB.prepare(
    `DELETE FROM processed_updates WHERE seen_at < datetime('now', '-7 day')`,
  ).run();
}

/** quota_notices dedupes per site per UTC DAY — anything older than 8 days
 *  can never collide with a live day key again (Pass 22). */
async function pruneQuotaNotices(env: Env): Promise<void> {
  await env.DB.prepare(
    `DELETE FROM quota_notices WHERE day < strftime('%Y-%m-%d', 'now', '-8 day')`,
  ).run();
}
