// Standby — premium checkout config (Pass 11): the buy half of Pass 10's
// webhook. The last Deferred item said it plainly: "the webhook that
// auto-upgrades is deployed; what remains is provider configuration + the
// buy button."
//
//   GET /api/premium/checkout
//   → { ok: true, url: string|null, price: string|null }
//
// The operator points the Worker at their provider's hosted checkout by
// setting ONE non-secret var (PREMIUM_CHECKOUT_URL) — the /premium/ page and
// the Mini App's Team tab read this endpoint and render the Buy button.
// No DB, no session, no secrets: a public config read that costs one row
// nowhere. A malformed or non-HTTPS URL is served as null (the page then
// shows the graceful fallback) — a checkout link must never open an
// arbitrary scheme like javascript: or data:.

import type { Env } from '../lib/types';
import { jsonOk } from '../lib/types';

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
  return jsonOk({ url, price });
}
