-- 0011_payment_events.sql — Pass 10: payment-provider webhook (auto premium).
--
-- The Deferred list's remaining item: "Payment-provider checkout that mints
-- premium codes automatically". The checkout page itself lives at a payment
-- provider (Stripe / Paddle / Telegram Payments); this table plus
-- POST /api/payments/webhook are the receiving half. When a provider confirms
-- a purchase for a registered business (user_id), the Worker flips that
-- account to premium and records the event.
--
-- event_id is the idempotency key: providers retry webhooks by contract, and
-- a replayed event must never upgrade twice or double-mint. The insert uses
-- ON CONFLICT(event_id) DO NOTHING and the handler reads meta.changes — the
-- same single-live-row discipline as team_invites and password_resets.

CREATE TABLE payment_events (
  event_id TEXT PRIMARY KEY,            -- the provider's event/charge id
  user_id TEXT NOT NULL,               -- accounts.user_id the payment upgrades
  created_at TEXT NOT NULL
);
