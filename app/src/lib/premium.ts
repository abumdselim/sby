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
    env.DB.prepare(`UPDATE accounts SET plan = 'premium' WHERE id = ?`).bind(account.id),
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
        `team answering (owner + up to 9 members) and more businesses per Telegram account. ` +
        `Open the dashboard for the Team tab.`,
    });
  }
}
