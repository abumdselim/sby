-- 0002_webhook.sql — webhook dedupe + outbound outbox.
-- processed_updates: the seen-set lives in D1, NOT KV (KV's 1,000 writes/day
-- free cap would throttle all sites combined to ≤1,000 replies/day).
-- pending_notifications: the D1 mini-outbox (Queues are NOT used — free tier).

CREATE TABLE processed_updates (
  site_id TEXT NOT NULL,
  update_id INTEGER NOT NULL,
  seen_at TEXT NOT NULL,
  PRIMARY KEY(site_id, update_id)
);

CREATE TABLE pending_notifications (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  chat_message_id TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX pending_next ON pending_notifications(next_attempt_at);
