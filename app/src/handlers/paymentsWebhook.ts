// Standby — payment-provider webhook (Pass 10): auto-premium on purchase.
//
// Contract (provider-agnostic, deliberately minimal):
//   POST /api/payments/webhook
//   header:  X-Payment-Secret: <PAYMENT_WEBHOOK_SECRET>   (constant-time check)
//   body:    { event_id, user_id, note? }
//
// A payment provider (Stripe / Paddle / Telegram Payments) confirms a purchase
// for a registered business; the Worker flips that account to premium,
// records the event, and drops a pre-redeemed ledger row into premium_codes
// (so the payment-minted code can never be re-redeemed by anyone). event_id
// is the idempotency key — providers retry webhooks by contract, and a
// replayed event must never upgrade twice. A payment for an already-premium
// business is recorded, not re-applied.
//
// The checkout page itself lives at the provider; this endpoint is the whole
// receiving half, so wiring any provider is: set PAYMENT_WEBHOOK_SECRET, point
// its webhook here. No Worker changes.
//
// Trust level: the secret carries the same authority as
// SHARED_WEBHOOK_SECRET — whoever holds it can upgrade accounts. Rotate it the
// same way. 404 on an unknown user_id is intentional: the provider retries and
// surfaces the mapping misconfiguration instead of silently eating payments.

import type { Env } from '../lib/types';
import { ApiError, jsonOk, newPremiumCode, ACCOUNT_USER_ID_RE, nowIso } from '../lib/types';
import { timingSafeEqual } from '../lib/crypto';
import { callBotApi } from '../lib/telegram';

export async function handlePaymentsWebhook(request: Request, env: Env): Promise<Response> {
  const secret = request.headers.get('x-payment-secret') ?? '';
  if (!env.PAYMENT_WEBHOOK_SECRET || !(await timingSafeEqual(secret, env.PAYMENT_WEBHOOK_SECRET))) {
    throw new ApiError(403, 'forbidden', 'bad payment secret');
  }

  const body = (await request.json().catch(() => null)) as
    | { event_id?: string; user_id?: string; note?: string }
    | null;
  const eventId = (body?.event_id ?? '').trim();
  const userId = (body?.user_id ?? '').trim().toLowerCase();
  const note = body?.note ? body.note.slice(0, 120) : null;
  if (!eventId || eventId.length > 100 || !/^[A-Za-z0-9:_-]+$/.test(eventId)) {
    throw new ApiError(400, 'bad_request', 'event_id required (the provider event/charge id, 1-100 chars)');
  }
  if (!ACCOUNT_USER_ID_RE.test(userId)) {
    throw new ApiError(400, 'bad_request', 'user_id must look like sb-xxxxxxxxx');
  }

  const account = await env.DB.prepare(
    `SELECT id, user_id, business_name, plan, telegram_chat_id FROM accounts WHERE user_id = ?`,
  )
    .bind(userId)
    .first<{ id: string; user_id: string; business_name: string; plan: string; telegram_chat_id: number | null }>();
  if (!account) throw new ApiError(404, 'not_found', 'no business for that user id');

  // Idempotency: the event row IS the ledger. A provider retry acks here and
  // never re-applies.
  const seen = await env.DB.prepare(
    `INSERT INTO payment_events (event_id, user_id, created_at) VALUES (?, ?, ?)
     ON CONFLICT(event_id) DO NOTHING`,
  )
    .bind(eventId, userId, nowIso())
    .run();
  if ((seen.meta?.changes ?? 0) === 0) return jsonOk({ duplicate: true });

  if (account.plan === 'premium') {
    return jsonOk({ already: true }); // second payment, already premium: recorded only
  }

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
    ).bind(
      code,
      note ? `${note} · payment:${eventId}`.slice(0, 120) : `payment:${eventId}`,
      nowIso(),
      nowIso(),
      userId,
    ),
  ]);

  // Best-effort welcome DM — the plan is already active and the dashboard
  // shows it; the DM failing (bot blocked, network) changes nothing.
  if (account.telegram_chat_id) {
    await callBotApi('sendMessage', env.AUTH_BOT_TOKEN, {
      chat_id: account.telegram_chat_id,
      text:
        `🎉 Premium activated\n\n${account.business_name} is now premium — ` +
        `team answering (owner + up to 9 members) and more businesses per Telegram account. ` +
        `Open the dashboard for the Team tab.`,
    });
  }
  return jsonOk({ plan: 'premium' });
}
