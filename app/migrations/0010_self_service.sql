-- 0010_self_service.sql — Pass 9: self-serve password reset + premium codes.
--
-- The Deferred list ended with "Self-serve password reset / premium
-- self-purchase — operator-assisted for now". Both become self-serve here,
-- with NO new external dependency:
--
--   password_resets — a 6-digit code delivered through the shared bot to the
--   account's bound chat (Telegram is the platform's only channel, so reset
--   needs no email provider). The code is stored as an HMAC, never plaintext:
--   a D1 read alone cannot forge a reset. One live code per user, 15-minute TTL,
--   5 wrong tries kill the code; the endpoint is IP-rate-limited on top.
--
--   premium_codes — prepaid upgrade codes the operator mints
--   (scripts/mint-premium.mjs). The owner redeems one in the Mini App; the
--   redeem path is an owner-only session endpoint, so a leaked code still
--   cannot be redeemed by a stranger. A payment provider can later mint codes
--   automatically — the redemption path would not change.

CREATE TABLE password_resets (
  user_id TEXT NOT NULL,                 -- accounts.user_id
  code_hash TEXT NOT NULL,               -- HMAC-SHA256(MASTER_SECRET, 'pwreset:<user_id>:<code>')
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE INDEX password_resets_user ON password_resets(user_id);

CREATE TABLE premium_codes (
  code TEXT PRIMARY KEY,                 -- 'pm-xxxxxxxxx' (lookalike-free alphabet)
  note TEXT,                             -- operator's own label (invoice ref, customer)
  created_at TEXT NOT NULL,
  redeemed_by TEXT,                      -- accounts.user_id
  redeemed_at TEXT,
  revoked_at TEXT
);
