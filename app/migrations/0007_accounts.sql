-- 0007_accounts.sql — hosted multi-tenant service: register on the site,
-- authenticate by user ID inside the shared bot, Telegram Mini App dashboard.
--
-- accounts: one registered business = one site + one login. user_id (sb-…)
-- is the owner-facing credential half; the password half gates the Mini App
-- dashboard. The Telegram binding (telegram_user_id/chat_id) is written ONLY
-- by the bot-auth path — possession of the user ID alone is enough to bind
-- (like the /start claim), but the dashboard additionally needs the password.
-- telegram_user_id is NOT UNIQUE here: premium plans may bind the same
-- Telegram account to several businesses; the free-plan rule (one Telegram
-- account ↔ one business) is enforced in the auth handler, not the schema.
--
-- visitors gain optional email/phone (widget lead form): contact details a
-- visitor volunteers, shown in the dashboard/Mini App.

CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE,        -- 'sb-xxxxxxxxx', given at registration
  business_name TEXT NOT NULL,
  logo TEXT,                            -- data URL (image/png|jpeg|webp), ≤96KB
  email TEXT,
  phone TEXT,
  password_hash TEXT NOT NULL,          -- pbkdf2$<iters>$<salt>$<hash>
  plan TEXT NOT NULL DEFAULT 'free' CHECK(plan IN ('free','premium')),
  telegram_user_id INTEGER,             -- set at bot auth (free: single account)
  telegram_chat_id INTEGER,
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);
CREATE INDEX accounts_tg_user ON accounts(telegram_user_id);

ALTER TABLE visitors ADD COLUMN email TEXT;
ALTER TABLE visitors ADD COLUMN phone TEXT;
