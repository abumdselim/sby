// Standby — the single source of truth for message delivery is D1; this
// module is the outbox enqueue/drain helpers around pending_notifications.

import { nowIso } from './types';

export interface OutboxRow {
  id: string;
  site_id: string;
  session_id: string;
  chat_message_id: string;
  attempts: number;
  next_attempt_at: string;
  last_error: string | null;
  created_at: string;
}

/** Exponential backoff: 60s → 24h cap (2^n minutes style, capped).
 *  429 uses Telegram's retry_after verbatim. */
export function nextAttemptDelayMs(attempts: number, retryAfterSec?: number): number {
  if (retryAfterSec && retryAfterSec > 0) return retryAfterSec * 1000;
  const base = 60 * 1000 * Math.pow(2, Math.min(attempts, 12)); // 1,2,4…96 min
  return Math.min(base, 24 * 60 * 60 * 1000);
}

export function nextAttemptAt(attempts: number, retryAfterSec?: number): string {
  return new Date(Date.now() + nextAttemptDelayMs(attempts, retryAfterSec)).toISOString();
}

export const MAX_ATTEMPTS = 12; // ≈24h; older than that = parked, dashboard-visible

/** Enqueue a failed notification. Called only AFTER the chat_messages row is
 *  durable in D1 (commit-then-side-effect). `memberChatId` set → a TEAM
 *  member's copy (the drain sends to that chat, not the owner's). */
export async function enqueueOutbox(
  db: D1Database,
  row: { id: string; site_id: string; session_id: string; chat_message_id: string; error?: string; memberChatId?: number | null },
): Promise<void> {
  await db
    .prepare(
      `INSERT OR IGNORE INTO pending_notifications
       (id, site_id, session_id, chat_message_id, attempts, next_attempt_at, last_error, member_chat_id, created_at)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    )
    .bind(row.id, row.site_id, row.session_id, row.chat_message_id, nextAttemptAt(0), row.error ?? null, row.memberChatId ?? null, nowIso())
    .run();
}

/** Statement form of enqueueOutbox for D1 batches (team fan-out batches one
 *  statement per failed member send together with the anchor inserts). */
export function enqueueOutboxStmt(
  db: D1Database,
  row: { id: string; site_id: string; session_id: string; chat_message_id: string; error?: string; memberChatId?: number | null },
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR IGNORE INTO pending_notifications
       (id, site_id, session_id, chat_message_id, attempts, next_attempt_at, last_error, member_chat_id, created_at)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    )
    .bind(row.id, row.site_id, row.session_id, row.chat_message_id, nextAttemptAt(0), row.error ?? null, row.memberChatId ?? null, nowIso());
}

/** Mark a notification delivered (delete row — the anchor is already stored
 *  on chat_messages). */
export async function markDelivered(db: D1Database, id: string): Promise<void> {
  await db.prepare(`DELETE FROM pending_notifications WHERE id = ?`).bind(id).run();
}

/** Record a failed attempt; returns false when the row is parked (≥12). */
export async function markAttemptFailed(
  db: D1Database,
  id: string,
  attempts: number,
  error: string,
  retryAfterSec?: number,
): Promise<boolean> {
  if (attempts + 1 >= MAX_ATTEMPTS) {
    await db
      .prepare(
        `UPDATE pending_notifications SET attempts = attempts + 1, last_error = ?,
         next_attempt_at = '9999-12-31T00:00:00Z' WHERE id = ?`,
      )
      .bind(error.slice(0, 200), id)
      .run();
    return false;
  }
  await db
      .prepare(
        `UPDATE pending_notifications SET attempts = attempts + 1, last_error = ?,
         next_attempt_at = ? WHERE id = ?`,
      )
      .bind(error.slice(0, 200), nextAttemptAt(attempts, retryAfterSec), id)
      .run();
  return true;
}
