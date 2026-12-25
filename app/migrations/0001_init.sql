-- Standby 0001_init.sql — full schema, SQLite dialect (D1).
-- D1 enforces foreign keys (PRAGMA foreign_keys); DB.batch() is atomic.
-- Migrations that would temporarily violate FK order should wrap in
-- PRAGMA defer_foreign_keys — this migration needs no deferral.
-- All ids: TEXT from lower(hex(randomblob(16))) — unguessable, non-enumerable.
-- Note: D1 bills index maintenance as extra rows written on indexed columns
-- ("Indexes will add an additional written row when writes include the
-- indexed column"), so every index on a write-path table must justify itself.

CREATE TABLE sites (
  id TEXT PRIMARY KEY,
  owner_chat_id INTEGER,
  owner_telegram_user_id INTEGER,
  site_key TEXT NOT NULL UNIQUE,
  domain TEXT,
  telegram_bot_token TEXT,          -- AES-GCM envelope, never plaintext
  webhook_secret TEXT,
  start_token TEXT UNIQUE,         -- one-time owner-claim token, 15-min TTL
  start_token_expires_at TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE site_configs (
  site_id TEXT PRIMARY KEY REFERENCES sites(id) ON DELETE CASCADE,
  greeting TEXT NOT NULL DEFAULT '',
  accent_color TEXT NOT NULL DEFAULT '#1B7CF7',
  position TEXT NOT NULL DEFAULT 'bottom-right'
    CHECK(position IN ('bottom-left','bottom-right')),
  offline_hours TEXT,
  is_active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE visitors (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  display_name TEXT,
  first_seen TEXT NOT NULL,
  last_active TEXT NOT NULL
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  visitor_id TEXT NOT NULL REFERENCES visitors(id) ON DELETE CASCADE,
  page_url TEXT,
  last_message_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE chat_messages (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('visitor','owner','system')),
  text TEXT NOT NULL,
  client_message_id TEXT,          -- idempotent visitor sends (P2)
  telegram_message_id INTEGER,    -- NO column-level UNIQUE: Telegram ids are
                                  -- unique only within ONE chat. Uniqueness
                                  -- and reply lookup are SITE-SCOPED via the
                                  -- UNIQUE INDEX below; the lookup query
                                  -- always carries site_id from the route.
  delivery_status TEXT NOT NULL DEFAULT 'sent'
    CHECK(delivery_status IN ('sent','delivered','read')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE admin_users (
  telegram_user_id INTEGER PRIMARY KEY,
  handle TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Anchor index (R1): enforces site-scoped uniqueness AND is the reply-lookup.
CREATE UNIQUE INDEX chat_msg_anchor
  ON chat_messages(site_id, telegram_message_id);
CREATE INDEX chat_msg_session ON chat_messages(session_id, created_at);
CREATE INDEX chat_msg_client  ON chat_messages(session_id, client_message_id);
CREATE INDEX sessions_site ON sessions(site_id, last_message_at);
CREATE INDEX visitors_site ON visitors(site_id, last_active);
