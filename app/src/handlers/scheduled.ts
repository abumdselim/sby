// Standby — the cron drain (P5): [triggers] crons = ["*/1 * * * *"], one
// trigger (free plan allows 5; we use 1). 1,440 invocations/day count
// against the 100k/day Worker request budget — negligible. Each tick reads
// ≤100 outbox rows and writes ≤100 — well inside D1's 100k/day rows-written.
// The same tick aggregates message_stats per site (never per message).

import type { Env, SiteRow } from '../lib/types';
import { newId, nowIso } from '../lib/types';
import { openSecret } from '../lib/crypto';
import { sendOwnerNotification, sendOwnerMediaNotification, callBotApi } from '../lib/telegram';
import { sniffForKind, type MediaKind } from '../lib/media';
import { getMediaObject, deleteMediaAsset } from '../lib/mediaStore';
import { featuresForSite, retentionCutoffs, DOWNGRADE_GRACE_DAYS, FREE_RETENTION_DAYS, FREE_PHOTO_RETENTION_DAYS, PREMIUM_RETENTION_DAYS } from '../lib/plan';
import { enqueueMonthlyReports, processReportJobs } from '../lib/reports';
import { markDelivered, markAttemptFailed, MAX_ATTEMPTS } from '../lib/outbox';

const DRAIN_BATCH = 100;

// Pass 23 pruner constants — every deleted row is a D1 write (free tier:
// 100k rows written/day), so the worst case is MEASURED and DOCUMENTED in
// the load test: with both caps exhausted a tick deletes ≤2,000 rows across
// ≤10 statements; a site that churns that much catches up within minutes.
const PRUNE_ROWS_PER_STMT = 200; // ids per DELETE
const PRUNE_MAX_ROWS_PER_TICK = 2_000; // total rows deleted per tick

// Pass 23 nudge constants — the "visitor is still waiting" reminder.
const NUDGE_AFTER_MIN = 10; // unanswered visitor message age before the owner is nudged
const NUDGE_MAX_PER_TICK = 20;
const NUDGE_WINDOW_MIN = 120; // only sessions active in the last 2 h are considered

export async function runScheduledTick(env: Env): Promise<void> {
  await drainOutbox(env);
  await rollupStats(env);
  await pruneProcessedUpdates(env);
  await pruneQuotaNotices(env);
  await pruneRetention(env);
  await nudgeWaitingVisitors(env);
  await enqueueMonthlyReports(env);
  await processReportJobs(env);
  await reconcileOrphans(env);
}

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
  msg: { text: string; created_at: string; page_url: string | null; display_name: string | null; country: string | null; device: string | null; media_id: string | null; media_kind: MediaKind | null; media_name: string | null },
): Promise<{ ok: boolean; messageId?: number; error?: string; retryAfter?: number }> {
  const name = msg.display_name ?? 'Visitor';
  if (msg.media_id) {
    // MediaStore (Pass 23): the ledger row decides — R2 first, legacy KV
    // fallback. A miss (pruned/expired) degrades to the text card with the
    // kind's emoji; the caption is never dropped.
    const got = await getMediaObject(env, msg.media_id);
    if (got) {
      const kind: MediaKind = msg.media_kind ?? got.kind;
      const mime = sniffForKind(got.bytes, kind);
      if (mime) {
        return sendOwnerMediaNotification(token, chatId, name, msg.page_url, msg.text, msg.created_at, {
          bytes: got.bytes, mime, kind, name: msg.media_name ?? got.name, dur: got.dur,
        }, { country: msg.country, device: msg.device });
      }
    }
    const emoji = (msg.media_kind ?? 'photo') === 'voice'
      ? '🎙 Voice message'
      : msg.media_kind === 'file' ? `📎 ${msg.media_name ?? 'File'}`
      : msg.media_kind === 'video' ? '🎬 Video'
      : '📷';
    return sendOwnerNotification(token, chatId, name, msg.page_url, msg.text || emoji, msg.created_at, { country: msg.country, device: msg.device });
  }
  return sendOwnerNotification(token, chatId, name, msg.page_url, msg.text, msg.created_at, { country: msg.country, device: msg.device });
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
): Promise<{ text: string; created_at: string; page_url: string | null; display_name: string | null; country: string | null; device: string | null; media_id: string | null; media_kind: MediaKind | null; media_name: string | null } | null> {
  return env.DB.prepare(
    `SELECT m.text, m.created_at, s.page_url, v.display_name, v.country, v.device, m.media_id, m.media_kind, m.media_name
     FROM chat_messages m
     JOIN sessions s ON s.id = m.session_id
     JOIN visitors v ON v.id = s.visitor_id
     WHERE m.id = ?`,
  )
    .bind(chatMessageId)
    .first<{ text: string; created_at: string; page_url: string | null; display_name: string | null; country: string | null; device: string | null; media_id: string | null; media_kind: MediaKind | null; media_name: string | null }>();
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
 *  can never collide with a live day key again (Pass 22). Retention notices
 *  key their day as the ISO WEEK-START date (always ≥7 days apart), so the
 *  same purge keeps the table bounded (Pass 23). */
async function pruneQuotaNotices(env: Env): Promise<void> {
  await env.DB.prepare(
    `DELETE FROM quota_notices WHERE day < strftime('%Y-%m-%d', 'now', '-8 day')`,
  ).run();
}

// ---- Pass 23: plan-aware retention pruner ----------------------------------
// Per site, using the plan's windows AT PRUNE TIME (so an upgrade immediately
// widens the window and a downgrade's 14-day grace keeps Premium windows):
//   chat messages → sessions left empty → visitors/leads → reply anchors →
//   media ledger rows (+ their R2 objects).
// Batched and bounded: PRUNE_MAX_ROWS_PER_TICK per tick, chunked by
// PRUNE_ROWS_PER_STMT ids per statement — whatever doesn't finish this tick
// continues next tick (RT3). Legacy KV media has no ledger row and expires
// by its own TTL. Aggregates (message_stats) keep their numbers.
// EXPLAIN: every DELETE drives off an index — chat_msg_site_time (Pass 23),
// sessions_site, visitors_site, media_site_time. The anchors delete is keyed
// by the same batch of message ids (PK lookup).
async function pruneRetention(env: Env): Promise<void> {
  const sites = await env.DB.prepare(
    `SELECT s.id, s.owner_chat_id, s.is_shared,
            a.plan, a.plan_changed_at, a.previous_plan, a.user_id
     FROM sites s LEFT JOIN accounts a ON a.site_id = s.id
     WHERE s.is_active = 1`,
  ).all<{ id: string; owner_chat_id: number | null; is_shared: number; plan: string | null; plan_changed_at: string | null; previous_plan: string | null; user_id: string | null }>();
  const nowMs = Date.now();

  for (const s of sites.results) {
    // Grace-aware windows (Pass 20 resolver, Pass 23 grace rule).
    const plan = (s.plan as 'free' | 'premium' | null) ?? 'free';
    const grace = plan === 'free' && s.previous_plan === 'premium' && s.plan_changed_at
      ? nowMs - Date.parse(s.plan_changed_at) < DOWNGRADE_GRACE_DAYS * 86_400_000
      : false;
    const retention = grace || plan === 'premium' ? PREMIUM_RETENTION_DAYS : FREE_RETENTION_DAYS;
    const photoRetention = grace || plan === 'premium' ? PREMIUM_RETENTION_DAYS : FREE_PHOTO_RETENTION_DAYS;
    const chatCutoff = new Date(nowMs - retention * 86_400_000).toISOString();
    const photoCutoff = new Date(nowMs - photoRetention * 86_400_000).toISOString();

    await preDeletionNotice(env, s, { plan, grace, retention, photoRetention, chatCutoff, photoCutoff });
    await graceEndNotice(env, s, { plan, grace, planChangedAt: s.plan_changed_at, user: s.user_id });

    // 1. reply anchors of the doomed messages FIRST (they die with the
    //    messages — one index-driven statement keyed by the same cutoff;
    //    anchors ≤ members × messages, and every deleted anchor is a D1
    //    write counted in the worklog's tick budget)
    await env.DB.prepare(
      `DELETE FROM message_anchors WHERE site_id = ? AND chat_message_id IN
         (SELECT id FROM chat_messages WHERE site_id = ? AND created_at < ?)`,
    ).bind(s.id, s.id, chatCutoff).run();

    // 2. chat messages (site + created_at index, chunked by ids)
    await deleteChunked(
      env,
      `SELECT id FROM chat_messages WHERE site_id = ? AND created_at < ? ORDER BY created_at ASC LIMIT ?`,
      [s.id, chatCutoff, PRUNE_MAX_ROWS_PER_TICK],
      `DELETE FROM chat_messages WHERE id IN`,
      PRUNE_MAX_ROWS_PER_TICK,
    );

    // 3. sessions left with no messages (site + last_message_at index)
    await env.DB.prepare(
      `DELETE FROM sessions WHERE site_id = ? AND last_message_at < ?`,
    ).bind(s.id, chatCutoff).run();

    // 4. leads/visitors (site + last_active index)
    await env.DB.prepare(
      `DELETE FROM visitors WHERE site_id = ? AND last_active < ?`,
    ).bind(s.id, chatCutoff).run();

    // 5. media: photos on the photo window, other kinds on the chat window.
    //    D1 row FIRST, then the R2 object (R2 deletes are free; the weekly
    //    reconcile sweep catches a crash between the two).
    const mediaRows = await env.DB.prepare(
      `SELECT id, site_id, kind, storage, r2_key, bytes FROM media_assets
       WHERE site_id = ? AND created_at <
         CASE WHEN kind = 'photo' THEN ? ELSE ? END
       LIMIT ?`,
    )
      .bind(s.id, photoCutoff, chatCutoff, PRUNE_ROWS_PER_STMT)
      .all<{ id: string; site_id: string; kind: MediaKind; storage: string; r2_key: string | null; bytes: number }>();
    for (const row of mediaRows.results) {
      await deleteMediaAsset(env, row);
    }
    if (mediaRows.results.length >= PRUNE_ROWS_PER_STMT) return; // out of tick budget
  }
}

/** Chunked id-keyed delete with a hard per-tick budget: select ids
 *  (bounded), delete by PK in slices (D1 caps SQL variables — the DELETE IN
 *  lists stay at DELETE_SLICE keys), repeat while a full page came back AND
 *  the cumulative deletion budget holds — whatever remains continues next
 *  tick. Returns true when at least one row was deleted. */
const DELETE_SLICE = 90; // D1 caps bound variables at 100 — stay under it
async function deleteChunked(
  env: Env,
  selectSql: string,
  selectArgs: unknown[],
  deletePrefix: string,
  budgetRows: number,
): Promise<boolean> {
  let deletedAny = false;
  let deleted = 0;
  for (;;) {
    const page = await env.DB.prepare(selectSql).bind(...selectArgs).all<{ id?: string; rid?: number }>();
    const keys = page.results.map((r) => r.id ?? r.rid).filter((k): k is string | number => k !== undefined);
    if (!keys.length) break;
    for (let i = 0; i < keys.length; i += DELETE_SLICE) {
      const slice = keys.slice(i, i + DELETE_SLICE);
      const placeholders = slice.map(() => '?').join(',');
      const res = await env.DB.prepare(`${deletePrefix} (${placeholders})`).bind(...slice).run();
      deletedAny = deletedAny || (res.meta?.changes ?? 0) > 0;
    }
    deleted += keys.length;
    console.log(JSON.stringify({ route: 'debug_chunk', pageLen: page.results.length, deleted, budget: budgetRows, limitArg: selectArgs[selectArgs.length - 1] }));
    if (page.results.length < (selectArgs[selectArgs.length - 1] as number)) break; // short page → done
    if (deleted >= budgetRows) break; // tick budget exhausted → resume next tick
  }
  return deletedAny;
}

/** B3 — the owner's pre-deletion warning: at most ONCE per 7 days (the
 *  dedupe key is the ISO week-start date, so the PK makes it weekly), when
 *  content will be deleted within 2 days. Owner only, never members. */
async function preDeletionNotice(
  env: Env,
  s: { id: string; owner_chat_id: number | null; is_shared: number },
  w: { plan: string; grace: boolean; retention: number; photoRetention: number; chatCutoff: string; photoCutoff: string },
): Promise<void> {
  if (s.owner_chat_id === null) return;
  if (w.plan === 'premium' || w.grace) return; // 365-day windows: nothing is "about to be deleted"
  // Content older than (window − 2 days) → deletion happens within 2 days.
  const soonChats = new Date(Date.parse(w.chatCutoff) + 2 * 86_400_000).toISOString();
  const soonPhotos = new Date(Date.parse(w.photoCutoff) + 2 * 86_400_000).toISOString();
  const oldChats = await env.DB.prepare(
    `SELECT 1 AS x FROM chat_messages WHERE site_id = ? AND created_at < ? LIMIT 1`,
  ).bind(s.id, soonChats).first();
  const oldPhotos = await env.DB.prepare(
    `SELECT 1 AS x FROM media_assets WHERE site_id = ? AND kind = 'photo' AND created_at < ? LIMIT 1`,
  ).bind(s.id, soonPhotos).first();
  if (!oldChats && !oldPhotos) return;

  // Weekly dedupe: the day key is THIS week's Monday (UTC) — re-running the
  // same INSERT OR IGNORE within the week changes nothing.
  const now = new Date();
  const monday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - ((now.getUTCDay() + 6) % 7)));
  const weekKey = monday.toISOString().slice(0, 10);
  const seen = await env.DB.prepare(
    `INSERT OR IGNORE INTO quota_notices (site_id, day, kind) VALUES (?, ?, 'retention')`,
  ).bind(s.id, weekKey).run();
  if ((seen.meta?.changes ?? 0) === 0) return; // already warned this week

  const host = env.WORKER_HOST ?? 'https://standby.im';
  const acct = await env.DB.prepare(`SELECT user_id FROM accounts WHERE site_id = ?`).bind(s.id).first<{ user_id: string | null }>();
  const upgrade = acct?.user_id ? `${host}/premium/?user=${encodeURIComponent(acct.user_id)}` : `${host}/premium/`;
  const token = s.is_shared ? env.AUTH_BOT_TOKEN : await tokenForSite(env, s.id);
  if (!token) return;
  await callBotApi('sendMessage', token, {
    chat_id: s.owner_chat_id,
    text:
      `Chats older than ${w.retention} days and photos older than ${w.photoRetention} days are removed automatically on the Free plan. ` +
      `Your Telegram messages stay in this chat. ` +
      `Keep 365 days of history and get a monthly report → ${upgrade}`,
    disable_web_page_preview: true,
  });
}

/** B4 — downgrade grace notices: at the grace END minus 2 days, once (the
 *  same weekly-ish dedupe keyed on the grace window). The downgrade itself
 *  is noticed at the flip (setPlan in lib/premium.ts). */
async function graceEndNotice(
  env: Env,
  s: { id: string; owner_chat_id: number | null; is_shared: number },
  w: { plan: string; grace: boolean; planChangedAt: string | null; user: string | null },
): Promise<void> {
  if (s.owner_chat_id === null || w.plan !== 'free' || !w.grace || !w.planChangedAt) return;
  const graceEndsAt = Date.parse(w.planChangedAt) + DOWNGRADE_GRACE_DAYS * 86_400_000;
  if (graceEndsAt - Date.now() > 2 * 86_400_000) return; // more than 2 days left
  const seen = await env.DB.prepare(
    `INSERT OR IGNORE INTO quota_notices (site_id, day, kind) VALUES (?, ?, 'grace_end')`,
  ).bind(s.id, w.planChangedAt.slice(0, 10)).run(); // keyed on the flip day: fires once per grace
  if ((seen.meta?.changes ?? 0) === 0) return;

  const host = env.WORKER_HOST ?? 'https://standby.im';
  const upgrade = w.user ? `${host}/premium/?user=${encodeURIComponent(w.user)}` : `${host}/premium/`;
  const token = s.is_shared ? env.AUTH_BOT_TOKEN : await tokenForSite(env, s.id);
  if (!token) return;
  await callBotApi('sendMessage', token, {
    chat_id: s.owner_chat_id,
    text:
      `Your Premium history grace ends in about 2 days (${new Date(graceEndsAt).toISOString().slice(0, 10)}). ` +
      `After that, Free retention applies: chats and leads 15 days, photos 7 — and monthly reports pause. ` +
      `Keep 365 days of history and the reports → ${upgrade}`,
    disable_web_page_preview: true,
  });
}

async function tokenForSite(env: Env, siteId: string): Promise<string | null> {
  const site = await env.DB.prepare(`SELECT telegram_bot_token FROM sites WHERE id = ?`).bind(siteId).first<{ telegram_bot_token: string | null }>();
  if (!site?.telegram_bot_token) return null;
  return openSecret(env.MASTER_SECRET, site.telegram_bot_token);
}

// ---- Pass 23: the "visitor is still waiting" nudge -------------------------
// A visitor message unanswered for NUDGE_AFTER_MIN minutes gets the owner ONE
// reminder per session (sessions.nudged_at is the dedupe). Free on every
// plan — this is what makes the Telegram inbox trustworthy at volume.
// Bounded: NUDGE_MAX_PER_TICK candidates, each verified to actually END with
// an unanswered visitor message (indexed by chat_msg_session).
async function nudgeWaitingVisitors(env: Env): Promise<void> {
  const nowMs = Date.now();
  const olderThan = new Date(nowMs - NUDGE_AFTER_MIN * 60_000).toISOString();
  const newerThan = new Date(nowMs - NUDGE_WINDOW_MIN * 60_000).toISOString();
  const candidates = await env.DB.prepare(
    `SELECT s.id AS session_id, s.site_id, s.last_message_at,
            st.owner_chat_id, st.is_shared, st.domain,
            v.display_name, v.country, v.device
     FROM sessions s
     JOIN sites st ON st.id = s.site_id
     JOIN visitors v ON v.id = s.visitor_id
     WHERE st.owner_chat_id IS NOT NULL AND st.is_active = 1
       AND s.nudged_at IS NULL AND s.last_message_at >= ? AND s.last_message_at <= ?
     LIMIT ?`,
  )
    .bind(newerThan, olderThan, NUDGE_MAX_PER_TICK)
    .all<{ session_id: string; site_id: string; last_message_at: string; owner_chat_id: number; is_shared: number; domain: string | null; display_name: string | null; country: string | null; device: string | null }>();
  if (!candidates.results.length) return;

  for (const c of candidates.results) {
    // The LAST message of the session must be a visitor message (otherwise
    // the owner already answered — check per candidate, indexed).
    const last = await env.DB.prepare(
      `SELECT role FROM chat_messages WHERE session_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`,
    ).bind(c.session_id).first<{ role: string }>();
    if (!last || last.role !== 'visitor') continue;

    const token = c.is_shared ? env.AUTH_BOT_TOKEN : await tokenForSite(env, c.site_id);
    if (!token) continue;
    const minutes = Math.max(1, Math.round((nowMs - Date.parse(c.last_message_at)) / 60_000));
    const flag = c.country ? countryFlagOf(c.country) : '';
    const ctx = [flag, c.device ?? ''].filter(Boolean).join(' ');
    await callBotApi('sendMessage', token, {
      chat_id: c.owner_chat_id,
      text: `⏰ ${c.display_name ?? 'A visitor'}${ctx ? ` (${ctx})` : ''} is still waiting — no reply for ${minutes} minute${minutes === 1 ? '' : 's'}. Reply under their message in this chat and the answer reaches them instantly.`,
      disable_web_page_preview: true,
    });
    await env.DB.prepare(`UPDATE sessions SET nudged_at = ? WHERE id = ?`).bind(nowIso(), c.session_id).run();
  }
}

function countryFlagOf(cc: string): string {
  if (!/^[A-Z]{2}$/.test(cc)) return '';
  return String.fromCodePoint(...[...cc].map((ch) => 0x1f1e6 + ch.charCodeAt(0) - 65));
}

// ---- Pass 23 (D3): weekly R2 reconciliation sweep --------------------------
// A crash between "D1 row deleted" and "R2 object deleted" leaves an orphan
// object the pruner never revisits. Once a week (Sunday's first tick, UTC)
// a BOUNDED list-by-prefix per site removes objects with no media_assets
// row. R2 Class A budget: list = 1 op, delete = 1 op — bounded to 200 list
// entries per site per sweep (a bigger backlog continues next week; the
// 400-day lifecycle rule is the ultimate safety net).
const RECONCILE_LIST_CAP = 200;
export async function reconcileOrphans(env: Env, now: Date = new Date()): Promise<void> {
  if (!env.MEDIA_BUCKET) return;
  // First tick of Sunday 00:00 UTC window (runs ≤ 2 ticks/week).
  if (now.getUTCDay() !== 0 || !(now.getUTCHours() === 0 && now.getUTCMinutes() < 2)) return;
  const sites = await env.DB.prepare(`SELECT id FROM sites`).all<{ id: string }>();
  for (const s of sites.results) {
    const prefix = `site/${s.id}/`;
    const listed = await env.MEDIA_BUCKET.list({ prefix, limit: RECONCILE_LIST_CAP });
    if (!listed.objects.length) continue;
    for (const o of listed.objects) {
      const id = o.key.split('/').pop() ?? '';
      const row = await env.DB.prepare(`SELECT 1 AS x FROM media_assets WHERE id = ?`).bind(id).first();
      if (!row) await env.MEDIA_BUCKET.delete(o.key);
    }
    if (listed.truncated) break; // continue next week's sweep
  }
}
