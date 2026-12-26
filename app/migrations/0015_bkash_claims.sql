-- 0015_bkash_claims.sql — Pass 21: manual bKash verification (Bangladesh).
--
-- The owner's instruction: no payment provider — the buyer sends the fee to a
-- bKash number by hand, then submits the transaction ID and time; the operator
-- checks their own bKash statement and approves. This table is the queue.
--
-- Anti-replay rules baked into the schema:
--   * trx_id is UNIQUE — one bKash transaction can ever upgrade one business
--     once (a screenshot replayed by someone else hits the conflict and 409s).
--   * one live 'pending' row per user is enforced in the handler, so a buyer
--     cannot stack claims.
-- The review flip is a conditional UPDATE (… WHERE status='pending'), the same
-- single-live-row discipline as team_invites / password_resets / payment_events:
-- two operators racing the same claim produce exactly one upgrade.

CREATE TABLE bkash_claims (
  id TEXT PRIMARY KEY,              -- edge-generated hex id (shown to nobody but the operator)
  user_id TEXT NOT NULL,            -- accounts.user_id the claim upgrades
  trx_id TEXT NOT NULL,             -- bKash transaction id, UPPERCASE as submitted
  amount TEXT,                      -- '500' — digits only, as submitted
  sender TEXT,                      -- sender bKash number as submitted (optional)
  sent_at TEXT NOT NULL,            -- local date-time the buyer says they sent it, stored verbatim
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  operator_note TEXT,               -- free-form note recorded at review time
  created_at TEXT NOT NULL,
  reviewed_at TEXT
);

CREATE UNIQUE INDEX bkash_claims_trx ON bkash_claims(trx_id);
CREATE INDEX bkash_claims_pending ON bkash_claims(status, created_at);
