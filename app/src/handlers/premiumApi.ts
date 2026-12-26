// Standby — premium checkout config (Pass 11) + manual bKash config (Pass 21).
//   GET /api/premium/checkout
//   → { ok: true, url: string|null, price: string|null, bkash: {number,type}|null }
//
// Two ways to sell premium, one public endpoint, zero D1 reads:
//   * Provider checkout (Pass 11) — PREMIUM_CHECKOUT_URL + PREMIUM_PRICE_LABEL
//     vars; the /premium/ page renders the Buy button.
//   * Manual bKash (Pass 21) — BKASH_NUMBER + BKASH_TYPE (+ OPERATOR_CHAT_ID for
//     claim cards); the page renders the send-money instructions + the
//     TrxID/time claim form. The owner's call: no provider account, buyers
//     Send Money to the bKash number by hand, submit the transaction id +
//     time, and the operator verifies from Telegram.
// Both halves are independent and optional; unset vars are a normal state
// (null), never an error, and the page falls back to redeem-a-code.

import type { Env } from '../lib/types';
import { jsonOk } from '../lib/types';
import { bkashConfigFor } from './bkash';

export function premiumCheckoutFor(env: Env): { url: string | null; price: string | null } {
  const raw = (env.PREMIUM_CHECKOUT_URL ?? '').trim();
  let url: string | null = null;
  if (raw) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'https:') url = parsed.toString();
    } catch {
      // operator typo — served as null, never thrown
    }
  }
  const price = (env.PREMIUM_PRICE_LABEL ?? '').trim().slice(0, 60) || null;
  return { url, price };
}

export async function handlePremiumCheckout(env: Env): Promise<Response> {
  const { url, price } = premiumCheckoutFor(env);
  return jsonOk({ url, price, bkash: bkashConfigFor(env) });
}
