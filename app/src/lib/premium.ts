// Standby — shared premium grant (Pass 21).
//
// One place for "this business is now premium": the payment-provider webhook
// (Pass 10) and the manual bKash review (Pass 21) both call it. The flip and
// the ledger row commit in ONE D1 batch, and the owner DM is best-effort —
// the plan is already active and the dashboard shows it, so a failed DM
// (blocked bot, network) changes nothing.
//
// The ledger discipline is the point: every grant mints a premium_codes row
// that is PRE-redeemed (`redeemed_at` set at insert), so a payment/bKash-minted
// code can never be re-redeemed by anyone — the premium_codes table stays the
// single audit trail of how every business went premium.

import type { Env } from './types';
import { newPremiumCode, nowIso } from './types';
import { callBotApi } from './telegram';

export interface PremiumAccountRef {
  id: string;
  user_id: string;
  business_name: string;
  plan: string;
  telegram_chat_id: number | null;
}

/** Flip the account to premium + write the pre-redeemed ledger row (ONE batch)
 * + best-effort welcome DM. Caller decides whether "already premium" is a
 * no-op (payments webhook: record-only) or a skip (bKash review). */
export async function grantPremium(env: Env, account: PremiumAccountRef, ledgerNote: string): Promise<void> {
  let code = newPremiumCode();
  for (let i = 0; i < 5; i++) {
    const clash = await env.DB.prepare(`SELECT 1 AS x FROM premium_codes WHERE code = ?`).bind(code).first();
    if (!clash) break;
    code = newPremiumCode();
  }
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE accounts SET plan = 'premium', previous_plan = plan, plan_changed_at = ? WHERE id = ? AND plan != 'premium'`,
    ).bind(nowIso(), account.id),
    env.DB.prepare(
      `INSERT INTO premium_codes (code, note, created_at, redeemed_at, redeemed_by)
       VALUES (?, ?, ?, ?, ?)`,
    ).bind(code, ledgerNote.slice(0, 120), nowIso(), nowIso(), account.user_id),
  ]);

  if (account.telegram_chat_id) {
    await callBotApi('sendMessage', env.AUTH_BOT_TOKEN, {
      chat_id: account.telegram_chat_id,
      text:
        `🎉 Premium activated\n\n${account.business_name} is now premium — ` +
        `unlimited messages, full-quality photos, voice notes, files and video, ` +
        `365 days of history, team answering (owner + up to 9 members) and your monthly report in Telegram. ` +
        `Open the dashboard for the Team tab.`,
    });
  }
}

/** Flip the account to free (Pass 23 B4): stamps plan_changed_at +
 *  previous_plan so the pruner runs the 14-day Premium grace, and notifies
 *  the owner ONCE at the flip (windows kept 14 days, reports pause after).
 *  The conditional UPDATE keeps the flip single-live-row like every other
 *  plan write. Downgrades arrive from operator action (bKash refund, manual
 *  SQL) — this helper is the ONE canonical path so notices can never be
 *  forgotten. */
export async function downgradeToFree(env: Env, account: PremiumAccountRef, reason: string): Promise<boolean> {
  const res = await env.DB.prepare(
    `UPDATE accounts SET plan = 'free', previous_plan = 'premium', plan_changed_at = ? WHERE id = ? AND plan = 'premium'`,
  )
    .bind(nowIso(), account.id)
    .run();
  if ((res.meta?.changes ?? 0) === 0) return false; // already free

  if (account.telegram_chat_id) {
    const host = env.WORKER_HOST ?? 'https://standby.im';
    const graceEnds = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);
    await callBotApi('sendMessage', env.AUTH_BOT_TOKEN, {
      chat_id: account.telegram_chat_id,
      text:
        `Your business ${account.business_name} moved to the Free plan${reason ? ` (${reason})` : ''}.\n\n` +
        `Your Premium history window stays until ${graceEnds} — nothing is deleted yet. ` +
        `After that, Free retention applies: chats and leads 15 days, photos 7 days, and the monthly report pauses. ` +
        `Keep 365 days of history and the reports → ${host}/premium/?user=${encodeURIComponent(account.user_id)}`,
      disable_web_page_preview: true,
    }).catch(() => undefined);
  }
  return true;
}
