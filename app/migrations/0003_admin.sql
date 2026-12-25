-- 0003_admin.sql — dashboard auth: magic-link tokens + owner quotas.

CREATE TABLE login_tokens (
  token TEXT PRIMARY KEY,
  telegram_handle TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

CREATE TABLE owner_quotas (
  telegram_user_id INTEGER PRIMARY KEY,
  max_sites INTEGER NOT NULL DEFAULT 3,
  messages_per_day INTEGER NOT NULL DEFAULT 1000
);

-- message_stats: per site per day rollup, written ONLY by the cron tick
-- (aggregate in SQL from chat_messages, one upsert per site per tick —
-- never per message, never KV).
CREATE TABLE message_stats (
  site_id TEXT NOT NULL,
  day TEXT NOT NULL,
  inbound INTEGER NOT NULL DEFAULT 0,
  outbound INTEGER NOT NULL DEFAULT 0,
  replies INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(site_id, day)
);
