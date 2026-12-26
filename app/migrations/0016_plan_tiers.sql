-- 0016_plan_tiers.sql — Pass 22: Free vs Premium plan tiers.
--
-- Free: 100 visitor messages/day, text only. Premium: no visible limit
-- (fair-use cap 2,000/day enforced internally, never printed on the landing
-- page), all media kinds incl. video.
--
-- quota_notices: the owner-side dedupe for the two Telegram notices per
-- site per UTC day — the 80% warning (Free only, message 80 of 100) and the
-- limit notice (first over-quota message). INSERT OR IGNORE + changes==1 is
-- the send gate: exactly one notice of each kind per site per day, and the
-- writes happen ONLY on the 80th/100th message, so the L1–L7 per-message
-- write budgets stay untouched. NEVER KV (KV writes are the scarcest
-- free-tier resource). PK (site_id, day, kind), WITHOUT ROWID — pure
-- lookup+dedupe, the PK is the storage.
--
-- chat_messages.quota_skipped: 1 = stored-but-not-notified (over the daily
-- limit; nothing is ever lost — the dashboard/Mini App transcript flags it
-- "not notified — daily limit" and replies to it work normally). Rides the
-- row that already exists; no new rows, no indexes — the write budget holds.
--
-- media_kind stays unconstrained TEXT (photo|voice|file|video) — the CHECK
-- lives in the sniff layer (magic bytes), not the schema, same as 0014.

CREATE TABLE quota_notices (
  site_id TEXT NOT NULL,
  day TEXT NOT NULL,               -- 'YYYY-MM-DD' UTC
  kind TEXT NOT NULL CHECK (kind IN ('warn80','limit')),
  PRIMARY KEY (site_id, day, kind)
) WITHOUT ROWID;

ALTER TABLE chat_messages ADD COLUMN quota_skipped INTEGER NOT NULL DEFAULT 0;
