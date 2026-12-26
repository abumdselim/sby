// Standby — manual bKash verification (Pass 21): the Bangladesh-native way to
// buy premium, per the owner's instruction. No payment provider, no external
// account, no fees: the buyer "Send Money"s the fee to the operator's bKash
// number by hand, then submits the transaction id + time here; the operator
// checks their own bKash statement (TrxID, amount, time, sender) and approves
// from Telegram — one tap on the claim card's buttons.
//
//   POST /api/premium/bkash-claim     {user_id, trx_id, amount?, sender?, sent_at}
//   GET  /api/premium/bkash-status?user_id=sb-…
//
// The claim card lands in the OPERATOR's Telegram (shared bot, inline keyboard
// ✅/❌ buttons, callback_data `bkc:<id>` / `bkx:<id>`); `/bkash` from the
// operator lists whatever is still pending. Anti-replay: trx_id is UNIQUE in
// the schema (one bKash transaction upgrades once — a replayed screenshot
// 409s), one live pending claim per user, and the review flip is a conditional
// UPDATE so a double tap or Telegram redelivery can never double-grant.
//
// Config is three optional non-secret vars (wrangler vars / dashboard):
//   BKASH_NUMBER       e.g. "01712345678"   — the number buyers send money to
//   BKASH_TYPE         "personal" (default) | "agent" — Send Money vs Cash Out
//   OPERATOR_CHAT_ID   numeric Telegram chat id — where claim cards arrive
//   PREMIUM_PRICE_LABEL (existing Pass 11 var) — the fee line shown everywhere
// Unset BKASH_NUMBER → the whole flow stays dormant (checkout serves
// bkash:null, the /premium/ page keeps its provider/fallback path).
//
// Message-path cost: zero — nothing here touches chat_messages, the outbox or
// the cron; a claim is one D1 row, written only after validation.

import type { Env } from '../lib/types';
import { ApiError, jsonOk, newId, nowIso, ACCOUNT_USER_ID_RE } from '../lib/types';
import { callBotApi } from '../lib/telegram';
import { grantPremium } from '../lib/premium';
import type { RateLimiter } from '../lib/ratelimit';
import { checkLimits } from '../lib/ratelimit';
import { ipHash } from '../lib/crypto';

/** bKash TrxIDs are 10-char uppercase alphanumeric; 8–12 is the tolerant band. */
export const BKASH_TRX_RE = /^[A-Z0-9]{8,12}$/;

/** The buyer's local date-time as the HTML form produces it (or space form). */
const SENT_AT_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}$/;

/** BD mobile numbers: 01[3-9] + 8 digits. Optional field, aids verification. */
const SENDER_RE = /^01[3-9]\d{8}$/;

/** Amount the buyer says they sent: digits only, ≤6. */
const AMOUNT_RE = /^\d{1,6}$/;

/** Claim cards expire from consideration after this age (7 days). */
const SENT_AT_MAX_AGE_MS = 8 * 86_400_000; // generous vs any timezone offset

/** Accept up to ~a day of "future" local time (BD is UTC+6; workers run UTC). */
const SENT_AT_FUTURE_MS = 86_400_000;

export interface BkashConfig {
  number: string;
  type: 'personal' | 'agent';
}

/** Operator's Telegram chat id (a wrangler STRING var in production; parse). */
export function operatorChatId(env: Env): number | null {
  const raw = String(env.OPERATOR_CHAT_ID ?? '').trim();
  if (!/^\d{1,15}$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

/** The bKash receiving config, or null when dormant. Number is display-only
 * (buyers need it to send money — that is the point), type picks the bKash
 * app action shown: personal → Send Money, agent → Cash Out. */
export function bkashConfigFor(env: Env): BkashConfig | null {
  const number = String(env.BKASH_NUMBER ?? '').trim();
  if (!number || number.length > 20 || !/^[0-9+\-\s]{6,20}$/.test(number)) return null;
  const type = String(env.BKASH_TYPE ?? '').trim().toLowerCase() === 'agent' ? 'agent' : 'personal';
  return { number, type };
}

// ---- public endpoints ----

export async function handleBkashClaim(request: Request, env: Env): Promise<Response> {
  // Same IpGuard shape as register/login: throttle before touching D1.
  const ip = request.headers.get('cf-connecting-ip') ?? '0.0.0.0';
  const ipKey = await ipHash(env.IP_PEPPER, ip);
  const guard = env.IP_GUARD.get(env.IP_GUARD.idFromName(`bkash:${ipKey}`)) as unknown as RateLimiter;
  const rl = await checkLimits(guard, 'bkashclaim', [{ limit: 5, windowMs: 3_600_000 }]);
  if (!rl.allowed) throw new ApiError(429, 'rate_limited', 'Too many claims from this network; wait an hour', rl.retryAfterMs);

  const body = (await request.json().catch(() => null)) as
    | { user_id?: string; trx_id?: string; amount?: string; sender?: string; sent_at?: string }
    | null;

  const userId = (body?.user_id ?? '').trim().toLowerCase();
  if (!ACCOUNT_USER_ID_RE.test(userId)) throw new ApiError(400, 'bad_request', 'user ID must look like sb-xxxxxxxxx');

  const trx = (body?.trx_id ?? '').trim().toUpperCase();
  if (!BKASH_TRX_RE.test(trx)) {
    throw new ApiError(400, 'bad_request', 'trx_id must be 8-12 letters/digits as shown in the bKash confirmation SMS');
  }

  const amount = (body?.amount ?? '').trim();
  if (amount && !AMOUNT_RE.test(amount)) throw new ApiError(400, 'bad_request', 'amount must be digits only, e.g. 500');

  const sender = (body?.sender ?? '').replace(/[\s-]/g, '');
  if (sender && !SENDER_RE.test(sender)) throw new ApiError(400, 'bad_request', 'sender number must be a BD mobile like 01712345678');

  const sentRaw = (body?.sent_at ?? '').trim();
  if (!SENT_AT_RE.test(sentRaw)) throw new ApiError(400, 'bad_request', 'sent_at must be the date-time from the bKash confirmation, e.g. 2026-12-26 14:32');
  const sentMs = Date.parse(sentRaw.replace(' ', 'T') + ':00Z'); // compare in UTC; window is days-wide so the tz offset never bites
  if (Number.isNaN(sentMs)) throw new ApiError(400, 'bad_request', 'sent_at is not a valid date-time');
  const now = Date.now();
  if (now - sentMs > SENT_AT_MAX_AGE_MS) throw new ApiError(400, 'bad_request', 'that transaction is too old — only claims from the last 7 days can be verified');
  if (sentMs - now > SENT_AT_FUTURE_MS) throw new ApiError(400, 'bad_request', 'sent_at cannot be in the future');

  const account = await env.DB.prepare(
    `SELECT id, user_id, business_name, plan, telegram_chat_id FROM accounts WHERE user_id = ?`,
  )
    .bind(userId)
    .first<{ id: string; user_id: string; business_name: string; plan: string; telegram_chat_id: number | null }>();
  if (!account) throw new ApiError(404, 'not_found', 'no business for that user id');

  if (account.plan === 'premium') throw new ApiError(400, 'bad_request', 'this business is already premium');

  // One live claim per buyer: stacking claims only muddies the queue.
  const pending = await env.DB.prepare(
    `SELECT id FROM bkash_claims WHERE user_id = ? AND status = 'pending' LIMIT 1`,
  )
    .bind(userId)
    .first<{ id: string }>();
  if (pending) throw new ApiError(400, 'bad_request', 'you already have a claim under review — it is being checked');

  const id = newId();
  const sentAt = sentRaw.replace(' ', 'T'); // stored verbatim (buyer's local time)
  const ins = await env.DB.prepare(
    `INSERT INTO bkash_claims (id, user_id, trx_id, amount, sender, sent_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(trx_id) DO NOTHING`,
  )
    .bind(id, userId, trx, amount || null, sender || null, sentAt, nowIso())
    .run();
  if ((ins.meta?.changes ?? 0) === 0) {
    // Someone (anyone) already submitted this exact transaction id: under
    // review, approved or rejected — never revealed which.
    throw new ApiError(409, 'bad_request', 'this transaction id was already submitted');
  }

  // Best-effort claim card to the operator (skipped silently when
  // OPERATOR_CHAT_ID is unset — /bkash still lists everything later).
  await notifyOperatorClaim(env, { id, user_id: userId, trx_id: trx, amount: amount || null, sender: sender || null, sent_at: sentAt }, account.business_name);

  return jsonOk({ claim_id: id, status: 'pending' });
}

export async function handleBkashStatus(request: Request, env: Env): Promise<Response> {
  const ip = request.headers.get('cf-connecting-ip') ?? '0.0.0.0';
  const ipKey = await ipHash(env.IP_PEPPER, ip);
  const guard = env.IP_GUARD.get(env.IP_GUARD.idFromName(`bkashst:${ipKey}`)) as unknown as RateLimiter;
  const rl = await checkLimits(guard, 'bkashst', [{ limit: 30, windowMs: 10 * 60_000 }]);
  if (!rl.allowed) throw new ApiError(429, 'rate_limited', 'Too many checks; wait a few minutes', rl.retryAfterMs);

  const url = new URL(request.url);
  const userId = (url.searchParams.get('user_id') ?? '').trim().toLowerCase();
  if (!ACCOUNT_USER_ID_RE.test(userId)) throw new ApiError(400, 'bad_request', 'user_id must look like sb-xxxxxxxxx');

  const claim = await env.DB.prepare(
    `SELECT status, trx_id, created_at, reviewed_at FROM bkash_claims WHERE user_id = ? ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(userId)
    .first<{ status: string; trx_id: string; created_at: string; reviewed_at: string | null }>();
  if (!claim) return jsonOk({ status: null });
  return jsonOk({ status: claim.status, trx_id: claim.trx_id, created_at: claim.created_at, reviewed_at: claim.reviewed_at });
}

// ---- operator side (shared bot) ----

interface ClaimRow {
  id: string;
  user_id: string;
  trx_id: string;
  amount: string | null;
  sender: string | null;
  sent_at: string;
  status: string;
  created_at: string;
}

/** What a claim card renders — the subset the insert path already has. */
type ClaimCardData = Pick<ClaimRow, 'user_id' | 'trx_id' | 'amount' | 'sender' | 'sent_at'>;

function claimCard(claim: ClaimCardData, businessName: string | null, price: string | null): string {
  const amount = claim.amount ? `৳${claim.amount}` : 'not stated';
  const priceLine = price ? `\nExpected: ${price}` : '';
  return (
    `🧾 bKash claim — Standby Premium\n` +
    `Business: ${businessName ?? 'unknown'} (${claim.user_id})\n` +
    `TrxID: ${claim.trx_id}\n` +
    `Amount stated: ${amount}${priceLine}\n` +
    `Sent at: ${claim.sent_at}${claim.sender ? `\nFrom: ${claim.sender}` : ''}\n\n` +
    `Check your bKash statement — if the money landed, approve.`
  );
}

function claimKeyboard(claimId: string): { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } {
  return {
    inline_keyboard: [[
      { text: '✅ Approve', callback_data: `bkc:${claimId}` },
      { text: '❌ Reject', callback_data: `bkx:${claimId}` },
    ]],
  };
}

/** DM the operator a fresh claim card with the ✅/❌ buttons. Best-effort by
 * construction (callBotApi never throws); no card when OPERATOR_CHAT_ID unset. */
export async function notifyOperatorClaim(
  env: Env,
  claim: Pick<ClaimRow, 'id' | 'user_id' | 'trx_id' | 'amount' | 'sender' | 'sent_at'>,
  businessName: string,
): Promise<void> {
  const op = operatorChatId(env);
  if (op === null) return;
  await callBotApi('sendMessage', env.AUTH_BOT_TOKEN, {
    chat_id: op,
    text: claimCard(claim, businessName, (env.PREMIUM_PRICE_LABEL ?? '').trim() || null),
    reply_markup: claimKeyboard(claim.id),
  });
}

/** `/bkash` from the operator: re-list the pending queue (≤5, oldest first). */
export async function listPendingBkashClaims(env: Env): Promise<void> {
  const op = operatorChatId(env);
  if (op === null) return;
  const rows = await env.DB.prepare(
    `SELECT c.*, a.business_name FROM bkash_claims c
     LEFT JOIN accounts a ON a.user_id = c.user_id
     WHERE c.status = 'pending' ORDER BY c.created_at LIMIT 5`,
  ).all<ClaimRow & { business_name: string | null }>();
  if (!rows.results?.length) {
    await callBotApi('sendMessage', env.AUTH_BOT_TOKEN, {
      chat_id: op,
      text: 'No pending bKash claims 🎉',
    });
    return;
  }
  for (const c of rows.results) {
    await callBotApi('sendMessage', env.AUTH_BOT_TOKEN, {
      chat_id: op,
      text: claimCard(c, c.business_name, (env.PREMIUM_PRICE_LABEL ?? '').trim() || null),
      reply_markup: claimKeyboard(c.id),
    });
  }
}

/** The ✅/❌ button press. `bkc:<id>` approves, `bkx:<id>` rejects. Idempotent:
 * a second press or a Telegram redelivery lands on the conditional UPDATE and
 * changes nothing. Non-operator presses get a toast and no state change. */
export async function handleBkashCallback(
  env: Env,
  cb: { id: string; from: { id: number }; message?: { message_id: number; chat: { id: number; type: string } }; data?: string },
): Promise<void> {
  const data = cb.data ?? '';
  if (!/^(bkc|bkx):[0-9a-f]{32}$/.test(data)) {
    await callBotApi('answerCallbackQuery', env.AUTH_BOT_TOKEN, { callback_query_id: cb.id, text: 'Unknown action' });
    return;
  }
  const op = operatorChatId(env);
  const isOperator = op !== null && (cb.from.id === op || cb.message?.chat.id === op);
  if (!isOperator) {
    await callBotApi('answerCallbackQuery', env.AUTH_BOT_TOKEN, {
      callback_query_id: cb.id,
      text: 'Operators only',
      show_alert: false,
    });
    return;
  }

  const approve = data.startsWith('bkc:');
  const claimId = data.slice(4);
  const result = await reviewClaim(env, claimId, approve);

  const toast =
    result === 'approved'
      ? '✅ Premium granted'
      : result === 'rejected'
        ? 'Claim rejected'
        : result === 'gone'
          ? 'Claim not found'
          : 'Already reviewed';
  await callBotApi('answerCallbackQuery', env.AUTH_BOT_TOKEN, {
    callback_query_id: cb.id,
    text: toast,
    show_alert: result === 'gone',
  });

  // Fold the card into its final state so the queue stays readable. Fails
  // quietly on messages too old to edit — the toast already said it.
  if (cb.message) {
    const claim = await env.DB.prepare(
      `SELECT c.*, a.business_name, a.plan FROM bkash_claims c
       LEFT JOIN accounts a ON a.user_id = c.user_id WHERE c.id = ?`,
    )
      .bind(claimId)
      .first<ClaimRow & { business_name: string | null; plan: string | null }>();
    if (claim) {
      const verdict =
        claim.status === 'approved'
          ? `✅ Approved — premium ${claim.plan === 'premium' ? 'active' : 'granted'} for ${claim.user_id}`
          : claim.status === 'rejected'
            ? `❌ Rejected`
            : `⏳ Still pending`;
      await callBotApi('editMessageText', env.AUTH_BOT_TOKEN, {
        chat_id: cb.message.chat.id,
        message_id: cb.message.message_id,
        text: claimCard(claim, claim.business_name, (env.PREMIUM_PRICE_LABEL ?? '').trim() || null) + `\n\n${verdict}`,
        reply_markup: claim.status === 'pending' ? claimKeyboard(claim.id) : { inline_keyboard: [] },
      });
    }
  }
}

/** Flip a pending claim to its verdict; grant premium on approve. Conditional
 * UPDATE = exactly one winner even if two operators race. */
export async function reviewClaim(
  env: Env,
  claimId: string,
  approve: boolean,
): Promise<'approved' | 'rejected' | 'gone' | 'conflict'> {
  const claim = await env.DB.prepare(`SELECT * FROM bkash_claims WHERE id = ?`)
    .bind(claimId)
    .first<ClaimRow>();
  if (!claim) return 'gone';
  if (claim.status !== 'pending') return 'conflict';

  const upd = await env.DB.prepare(
    `UPDATE bkash_claims SET status = ?, reviewed_at = ? WHERE id = ? AND status = 'pending'`,
  )
    .bind(approve ? 'approved' : 'rejected', nowIso(), claimId)
    .run();
  if ((upd.meta?.changes ?? 0) === 0) return 'conflict';

  if (!approve) {
    // Best-effort decline DM — the buyer can fix a typo and re-submit.
    const account = await env.DB.prepare(
      `SELECT telegram_chat_id FROM accounts WHERE user_id = ?`,
    )
      .bind(claim.user_id)
      .first<{ telegram_chat_id: number | null }>();
    if (account?.telegram_chat_id) {
      await callBotApi('sendMessage', env.AUTH_BOT_TOKEN, {
        chat_id: account.telegram_chat_id,
        text:
          'Your bKash verification request was not approved. Double-check the TrxID, amount and time (copy the TrxID from the bKash confirmation SMS) and submit again at /premium/ — or message this bot.',
      });
    }
    return 'rejected';
  }

  const account = await env.DB.prepare(
    `SELECT id, user_id, business_name, plan, telegram_chat_id FROM accounts WHERE user_id = ?`,
  )
    .bind(claim.user_id)
    .first<{ id: string; user_id: string; business_name: string; plan: string; telegram_chat_id: number | null }>();
  if (!account) return 'approved'; // account deleted since the claim: the claim is closed, nothing to grant

  if (account.plan !== 'premium') {
    await grantPremium(env, account, `bkash:${claim.trx_id}`);
  } else {
    // Went premium by other means (code/webhook) while the claim sat in the
    // queue — the claim is approved and that is all; no second ledger row.
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO payment_events (event_id, user_id, created_at) VALUES (?, ?, ?)
         ON CONFLICT(event_id) DO NOTHING`,
      ).bind(`bkash:${claim.trx_id}`, claim.user_id, nowIso()),
    ]);
  }
  return 'approved';
}
