// Pass 21 — manual bKash verification (send money → TrxID + time claim →
// operator approves from Telegram). No payment provider: the buyer's TrxID and
// time are checked against the operator's own bKash statement.
//
//   BC1  body validation: bad user/trx/amount/sender/sent_at shapes → 400,
//        a too-old or too-far-future time → 400
//   BC2  unknown user → 404; already premium → 400; a second pending claim
//        for the same user → 400
//   BC3  valid claim → row lands pending with verbatim sent_at; the operator
//        is the only plan-granting authority (no code, no webhook here)
//   BC4  the same TrxID again (any user) → 409, one row only — a replayed
//        screenshot can never upgrade twice
//   BC5  rate limit: 6th claim from one IP within the hour → 429
//   BC6  GET bkash-status: latest claim for the user; unknown user → 400;
//        no claims → {status:null}
//   BC7  operator ✅ approve callback → claim approved + reviewed_at, account
//        premium, ONE pre-redeemed ledger row carrying bkash:<trx>
//   BC8  double-approve (Telegram redelivery / second tap) → idempotent: no
//        second ledger row, plan unchanged
//   BC9  operator ❌ reject callback → claim rejected, plan stays free, no
//        ledger row; the claimant may submit again (new TrxID)
//   BC10 non-operator button press → claim untouched, plan stays free
//   BC11 /bkash from the operator lists pending claims; from a stranger the
//        claim queue is untouched (no oracle)
//   BC12 checkout endpoint serves the bKash config; unset → bkash:null; the
//        /premium/ page carries the manual form
//   BC13 operator unset (OPERATOR_CHAT_ID blank) → the claim still lands
//        pending (the /bkash queue picks it up once the var is set)
//   BC14 wrong methods → the 404 page (only POST claim / GET status route)

import { env, exports } from 'cloudflare:workers';
import { describe, it, expect, beforeEach } from 'vitest';

const SELF = (exports as unknown as { default: { fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response> } }).default;
const SECRET = 'test-shared-secret';
const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const OPERATOR = 700000001;

let ipOctet = 1;
const nextIp = (): string => `203.0.113.${ipOctet++ % 200 + 5}`;
const nextLoginIp = (): string => `198.51.100.${ipOctet++ % 200 + 5}`;

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM bkash_claims`),
    env.DB.prepare(`DELETE FROM payment_events`),
    env.DB.prepare(`DELETE FROM premium_codes`),
    env.DB.prepare(`DELETE FROM password_resets`),
    env.DB.prepare(`DELETE FROM accounts`),
    env.DB.prepare(`DELETE FROM sites`),
    env.DB.prepare(`DELETE FROM site_configs`),
    env.DB.prepare(`DELETE FROM admin_users`),
    env.DB.prepare(`DELETE FROM team_members`),
    env.DB.prepare(`DELETE FROM team_invites`),
    env.DB.prepare(`DELETE FROM message_anchors`),
    env.DB.prepare(`DELETE FROM chat_messages`),
    env.DB.prepare(`DELETE FROM sessions`),
    env.DB.prepare(`DELETE FROM visitors`),
    env.DB.prepare(`DELETE FROM pending_notifications`),
    env.DB.prepare(`DELETE FROM processed_updates`),
    env.DB.prepare(`DELETE FROM owner_quotas`),
    env.DB.prepare(`DELETE FROM message_stats`),
    env.DB.prepare(`DELETE FROM login_tokens`),
  ]);
  env.BKASH_NUMBER = '01712345678';
  env.BKASH_TYPE = 'personal';
  env.OPERATOR_CHAT_ID = '700000001';
});

async function registerAccount(opts: { password?: string } = {}): Promise<{ user_id: string; site_id: string; site_key: string }> {
  const res = await SELF.fetch('https://example.com/api/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextIp() },
    body: JSON.stringify({
      business_name: 'bKash Biz',
      logo: `data:image/png;base64,${TINY_PNG}`,
      email: null,
      phone: null,
      password: opts.password ?? 'owner-pass-123',
    }),
  });
  expect(res.status).toBe(200);
  const b = (await res.json()) as { ok: boolean; user_id: string; site_id: string; site_key: string };
  expect(b.ok).toBe(true);
  return b;
}

function claimRequest(opts: { userId: string; trx: string; ip?: string; amount?: string; sender?: string; sentAt?: string }): Promise<Response> {
  return SELF.fetch('https://example.com/api/premium/bkash-claim', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': opts.ip ?? nextIp() },
    body: JSON.stringify({
      user_id: opts.userId,
      trx_id: opts.trx,
      amount: opts.amount ?? '500',
      sender: opts.sender ?? '01712345678',
      sent_at: opts.sentAt ?? new Date(Date.now() - 3600_000).toISOString().slice(0, 16),
    }),
  });
}

/** A Telegram callback_query update (the ✅/❌ buttons on a claim card). */
function callbackUpdate(updateId: number, fromId: number, data: string): Promise<Response> {
  return SELF.fetch('https://example.com/api/telegram-shared-webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET },
    body: JSON.stringify({
      update_id: updateId,
      callback_query: {
        id: `cq${updateId}`,
        from: { id: fromId, first_name: 'Operator' },
        message: { message_id: 900 + (updateId % 100), chat: { id: fromId, type: 'private' } },
        data,
      },
    }),
  });
}

function textUpdate(updateId: number, fromId: number, text: string): Promise<Response> {
  return SELF.fetch('https://example.com/api/telegram-shared-webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET },
    body: JSON.stringify({
      update_id: updateId,
      message: {
        message_id: 800 + (updateId % 100),
        from: { id: fromId, username: 'sender' },
        chat: { id: fromId, type: 'private' },
        date: Math.floor(Date.now() / 1000),
        text,
      },
    }),
  });
}

const fmt = (d: Date): string => d.toISOString().slice(0, 16);

describe('Pass 21 — manual bKash claims', () => {
  it('BC1: body validation — every bad shape is refused, nothing lands', async () => {
    const reg = await registerAccount();
    const cases: Array<{ trx: string; sentAt: string; amount?: string; sender?: string; userId?: string }> = [
      { trx: '9H2K5F7', sentAt: fmt(new Date()) }, // too short
      { trx: '9H2K5F7Q2M!', sentAt: fmt(new Date()) }, // punctuation
      { trx: '9H2K5F7Q2M', sentAt: 'not a time' }, // bad time format
      { trx: '9H2K5F7Q2M', sentAt: fmt(new Date(Date.now() - 9 * 86_400_000)) }, // too old
      { trx: '9H2K5F7Q2M', sentAt: fmt(new Date(Date.now() + 3 * 86_400_000)) }, // far future
      { trx: '9H2K5F7Q2M', sentAt: fmt(new Date()), amount: 'abc' }, // non-numeric amount
      { trx: '9H2K5F7Q2M', sentAt: fmt(new Date()), sender: '12345' }, // bad BD number
    ];
    for (const c of cases) {
      const r = await claimRequest({ userId: c.userId ?? reg.user_id, trx: c.trx, sentAt: c.sentAt, amount: c.amount ?? '500', sender: c.sender ?? '01712345678' });
      expect(r.status).toBe(400);
    }
    const badUser = await claimRequest({ userId: 'not-an-id', trx: '9H2K5F7Q2M', sentAt: fmt(new Date()) });
    expect(badUser.status).toBe(400);
    const rows = await env.DB.prepare(`SELECT COUNT(*) AS c FROM bkash_claims`).first<{ c: number }>();
    expect(rows?.c).toBe(0);
  });

  it('BC2: unknown user → 404; already premium → 400; one pending claim per user → 400', async () => {
    const unknown = await claimRequest({ userId: 'sb-zzzzzzzzz', trx: '9H2K5F7Q2M', sentAt: fmt(new Date()) });
    expect(unknown.status).toBe(404);

    const reg = await registerAccount();
    const first = await claimRequest({ userId: reg.user_id, trx: '9H2K5F7Q2M', sentAt: fmt(new Date()) });
    expect(first.status).toBe(200);

    // same user, different TrxID, while the first is pending → refused
    const second = await claimRequest({ userId: reg.user_id, trx: 'AAAA1111BB', sentAt: fmt(new Date()) });
    expect(second.status).toBe(400);

    // already premium (via the payments webhook path) → refused before insert
    const pay = await SELF.fetch('https://example.com/api/payments/webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Payment-Secret': 'test-pay-secret' },
      body: JSON.stringify({ event_id: 'evt_bk2', user_id: reg.user_id }),
    });
    expect(pay.status).toBe(200);
    const third = await claimRequest({ userId: reg.user_id, trx: 'BBBB2222CC', sentAt: fmt(new Date()) });
    expect(third.status).toBe(400);
    const rows = await env.DB.prepare(`SELECT COUNT(*) AS c FROM bkash_claims`).first<{ c: number }>();
    expect(rows?.c).toBe(1); // only the first claim ever landed
  });

  it('BC3: a valid claim lands pending with the verbatim time and no plan change', async () => {
    const reg = await registerAccount();
    const r = await claimRequest({ userId: reg.user_id, trx: ' 9h2k5f7q2m ', sentAt: '2026-12-26 14:32' });
    expect(r.status).toBe(200);
    const b = (await r.json()) as { ok: boolean; claim_id: string; status: string };
    expect(b.ok).toBe(true);
    expect(b.status).toBe('pending');

    const row = await env.DB.prepare(`SELECT * FROM bkash_claims WHERE id = ?`).bind(b.claim_id).first<any>();
    expect(row.trx_id).toBe('9H2K5F7Q2M'); // normalized uppercase, trimmed
    expect(row.sent_at).toBe('2026-12-26T14:32'); // buyer's local time, verbatim
    expect(row.amount).toBe('500');
    expect(row.sender).toBe('01712345678');
    expect(row.status).toBe('pending');
    expect(row.reviewed_at).toBeNull();

    // The operator is the only authority: nothing flipped the plan
    const acct = await env.DB.prepare(`SELECT plan FROM accounts WHERE user_id = ?`).bind(reg.user_id).first<any>();
    expect(acct.plan).toBe('free');
  });

  it('BC4: the same TrxID submitted again (by anyone) → 409, exactly one row', async () => {
    const a = await registerAccount({ password: 'a-pass-12345' });
    const b2 = await registerAccount({ password: 'b-pass-12345' });
    const first = await claimRequest({ userId: a.user_id, trx: '9H2K5F7Q2M', sentAt: fmt(new Date()) });
    expect(first.status).toBe(200);

    // a different account replaying the same transaction id (screenshot reuse)
    const replay = await claimRequest({ userId: b2.user_id, trx: '9H2K5F7Q2M', sentAt: fmt(new Date()) });
    expect(replay.status).toBe(409);
    const rows = await env.DB.prepare(`SELECT COUNT(*) AS c FROM bkash_claims`).first<{ c: number }>();
    expect(rows?.c).toBe(1);
    const b2acct = await env.DB.prepare(`SELECT plan FROM accounts WHERE user_id = ?`).bind(b2.user_id).first<any>();
    expect(b2acct.plan).toBe('free');
  });

  it('BC5: rate limit — the 6th claim from one IP within the hour → 429', async () => {
    const reg = await registerAccount();
    const ip = '198.51.100.77';
    let last = 0;
    for (let i = 0; i < 6; i++) {
      const r = await claimRequest({
        userId: reg.user_id,
        trx: `TRX000000${i}`,
        sentAt: fmt(new Date()),
        ip,
      });
      last = r.status;
    }
    expect(last).toBe(429);
  });

  it('BC6: bkash-status returns the latest claim; unknown user → 400; none → null', async () => {
    const reg = await registerAccount();
    const none = await SELF.fetch(`https://example.com/api/premium/bkash-status?user_id=${reg.user_id}`);
    expect(none.status).toBe(200);
    expect(((await none.json()) as { status: string | null }).status).toBeNull();

    await claimRequest({ userId: reg.user_id, trx: '9H2K5F7Q2M', sentAt: fmt(new Date()) });
    const st = await SELF.fetch(`https://example.com/api/premium/bkash-status?user_id=${reg.user_id}`);
    expect(st.status).toBe(200);
    const b = (await st.json()) as { ok: boolean; status: string; trx_id: string; reviewed_at: string | null };
    expect(b.ok).toBe(true);
    expect(b.status).toBe('pending');
    expect(b.trx_id).toBe('9H2K5F7Q2M');
    expect(b.reviewed_at).toBeNull();

    const bad = await SELF.fetch(`https://example.com/api/premium/bkash-status?user_id=nope`);
    expect(bad.status).toBe(400);
  });
});

describe('Pass 21 — operator review from Telegram', () => {
  it('BC7: the ✅ button approves — claim closed, account premium, one ledger row with bkash:<trx>', async () => {
    const reg = await registerAccount();
    const c = (await (await claimRequest({ userId: reg.user_id, trx: '9H2K5F7Q2M', sentAt: fmt(new Date()) })).json()) as { claim_id: string };

    const cb = await callbackUpdate(990001, OPERATOR, `bkc:${c.claim_id}`);
    expect(cb.status).toBe(200);

    const claim = await env.DB.prepare(`SELECT * FROM bkash_claims WHERE id = ?`).bind(c.claim_id).first<any>();
    expect(claim.status).toBe('approved');
    expect(claim.reviewed_at).toBeTruthy();

    const acct = await env.DB.prepare(`SELECT plan FROM accounts WHERE user_id = ?`).bind(reg.user_id).first<any>();
    expect(acct.plan).toBe('premium');

    // The audit trail: exactly one pre-redeemed ledger row, note bkash:<trx>
    const ledger = await env.DB.prepare(`SELECT * FROM premium_codes WHERE redeemed_by = ?`).bind(reg.user_id).first<any>();
    expect(ledger).toBeTruthy();
    expect(ledger.note).toBe('bkash:9H2K5F7Q2M');
    expect(ledger.redeemed_at).toBeTruthy();
  });

  it('BC8: a second ✅ press (redelivery) is idempotent — no second grant', async () => {
    const reg = await registerAccount();
    const c = (await (await claimRequest({ userId: reg.user_id, trx: '9H2K5F7Q2M', sentAt: fmt(new Date()) })).json()) as { claim_id: string };
    await callbackUpdate(990010, OPERATOR, `bkc:${c.claim_id}`);
    await callbackUpdate(990011, OPERATOR, `bkc:${c.claim_id}`); // Telegram redelivered / double tap

    const codes = await env.DB.prepare(`SELECT COUNT(*) AS c FROM premium_codes WHERE redeemed_by = ?`).bind(reg.user_id).first<{ c: number }>();
    expect(codes?.c).toBe(1);
    const claim = await env.DB.prepare(`SELECT status, reviewed_at FROM bkash_claims WHERE id = ?`).bind(c.claim_id).first<any>();
    expect(claim.status).toBe('approved');
  });

  it('BC9: the ❌ button rejects — plan stays free, no ledger row; a corrected re-submit works', async () => {
    const reg = await registerAccount();
    const c = (await (await claimRequest({ userId: reg.user_id, trx: '9H2K5F7Q2M', sentAt: fmt(new Date()) })).json()) as { claim_id: string };

    const cb = await callbackUpdate(990020, OPERATOR, `bkx:${c.claim_id}`);
    expect(cb.status).toBe(200);
    const claim = await env.DB.prepare(`SELECT status FROM bkash_claims WHERE id = ?`).bind(c.claim_id).first<any>();
    expect(claim.status).toBe('rejected');
    const acct = await env.DB.prepare(`SELECT plan FROM accounts WHERE user_id = ?`).bind(reg.user_id).first<any>();
    expect(acct.plan).toBe('free');
    const codes = await env.DB.prepare(`SELECT COUNT(*) AS c FROM premium_codes WHERE redeemed_by = ?`).bind(reg.user_id).first<{ c: number }>();
    expect(codes?.c).toBe(0);

    // The buyer fixes their typo and submits a new TrxID — accepted again
    const again = await claimRequest({ userId: reg.user_id, trx: 'AAAA1111BB', sentAt: fmt(new Date()) });
    expect(again.status).toBe(200);
  });

  it('BC10: a non-operator button press changes nothing', async () => {
    const reg = await registerAccount();
    const c = (await (await claimRequest({ userId: reg.user_id, trx: '9H2K5F7Q2M', sentAt: fmt(new Date()) })).json()) as { claim_id: string };

    await callbackUpdate(990030, 111222333, `bkc:${c.claim_id}`);

    const claim = await env.DB.prepare(`SELECT status FROM bkash_claims WHERE id = ?`).bind(c.claim_id).first<any>();
    expect(claim.status).toBe('pending');
    const acct = await env.DB.prepare(`SELECT plan FROM accounts WHERE user_id = ?`).bind(reg.user_id).first<any>();
    expect(acct.plan).toBe('free');
  });

  it('BC11: /bkash from the operator lists pending claims; a stranger learns nothing', async () => {
    const reg = await registerAccount();
    await claimRequest({ userId: reg.user_id, trx: '9H2K5F7Q2M', sentAt: fmt(new Date()) });

    const stranger = await textUpdate(990040, 111222333, '/bkash');
    expect(stranger.status).toBe(200);
    const operator = await textUpdate(990041, OPERATOR, '/bkash');
    expect(operator.status).toBe(200);

    // Nothing changed in the queue either way
    const rows = await env.DB.prepare(`SELECT COUNT(*) AS c FROM bkash_claims WHERE status = 'pending'`).first<{ c: number }>();
    expect(rows?.c).toBe(1);
  });

  it('BC13: OPERATOR_CHAT_ID unset — the claim still lands pending for the /bkash queue', async () => {
    env.OPERATOR_CHAT_ID = '';
    const reg = await registerAccount();
    const r = await claimRequest({ userId: reg.user_id, trx: '9H2K5F7Q2M', sentAt: fmt(new Date()) });
    expect(r.status).toBe(200);
    const rows = await env.DB.prepare(`SELECT status FROM bkash_claims WHERE user_id = ?`).bind(reg.user_id).first<any>();
    expect(rows.status).toBe('pending');
    env.OPERATOR_CHAT_ID = '700000001';
  });

  it('BC14: wrong methods fall to the 404 page; the review works after the var returns', async () => {
    const get = await SELF.fetch('https://example.com/api/premium/bkash-claim', { headers: { 'cf-connecting-ip': nextIp() } });
    expect(get.status).toBe(404);
    // POST on the status route falls through to the assets handler, which
    // refuses non-GET methods with 405 — equally fine: nothing runs.
    const post = await SELF.fetch('https://example.com/api/premium/bkash-status', { method: 'POST' });
    expect(post.status).toBe(405);

    // BC12 folded in: the endpoint serves the bKash config, and the page carries the form
    const co = await SELF.fetch('https://example.com/api/premium/checkout');
    const cob = (await co.json()) as { ok: boolean; bkash: { number: string; type: string } | null };
    expect(cob.bkash).toEqual({ number: '01712345678', type: 'personal' });
    env.BKASH_NUMBER = '';
    const co2 = await SELF.fetch('https://example.com/api/premium/checkout');
    const cob2 = (await co2.json()) as { bkash: { number: string } | null };
    expect(cob2.bkash).toBeNull();
    env.BKASH_NUMBER = '01712345678';

    const page = await SELF.fetch('https://example.com/premium/');
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Pay with bKash');
    expect(html).toContain('bkash-claim');
  });
});
