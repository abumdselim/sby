-- 0008_team.sql — team answering (premium): one business, multiple operators.
--
-- Free plan: one Telegram account ↔ one business, one owner chat per site
-- (enforced since 0007 in the auth handler). Premium lifts the team limit:
-- the OWNER issues an invite code (tm-…), a colleague sends it to the shared
-- bot, and from then on every customer notification is fanned out to the
-- owner AND each member, each with their OWN reply anchor.
--
-- Design rules:
--   * The owner's anchor stays on chat_messages.telegram_message_id — free
--     sites pay ZERO extra writes on the hot path (the load-test budgets
--     hold). message_anchors exists only for team members.
--   * Member rows are keyed by their OWN chat id: a member can only ever
--     resolve anchors delivered to their own chat → cross-tenant and
--     cross-member misrouting is structurally impossible (R1 for teams).
--   * team_invites is one-per-site (PK) — a new invite replaces the previous
--     one; possession of the unguessable code = authorization (same rule as
--     site keys and user ids). Single use, 24 h TTL.
--   * Premium is checked at fan-out AND reply time, so a plan downgrade
--     pauses team privileges instantly without deleting anyone.

CREATE TABLE team_members (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  telegram_user_id INTEGER NOT NULL,
  telegram_chat_id INTEGER NOT NULL,
  display_name TEXT,                   -- Telegram handle/first name at join
  joined_at TEXT NOT NULL,
  UNIQUE(site_id, telegram_user_id)    -- re-join is idempotent per member
);
CREATE INDEX team_members_chat ON team_members(telegram_chat_id, telegram_user_id);

CREATE TABLE team_invites (
  site_id TEXT PRIMARY KEY REFERENCES sites(id) ON DELETE CASCADE, -- one live invite per site
  code TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

-- R1 anchors for team fan-out: one row per (notification, member chat).
-- WITHOUT ROWID: pure lookup table, the PK is the storage itself.
CREATE TABLE message_anchors (
  chat_message_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  member_chat_id INTEGER NOT NULL,
  telegram_message_id INTEGER NOT NULL,
  PRIMARY KEY (chat_message_id, member_chat_id)
) WITHOUT ROWID;
CREATE INDEX anchor_member_lookup ON message_anchors(member_chat_id, telegram_message_id);

-- The team paths JOIN accounts by site_id on EVERY visitor message (fan-out)
-- and every member reply (plan re-check). Without this index those JOINs
-- table-scan accounts — which grows with every business on the platform.
-- Registration pays one extra index row; the message path stays indexed.
CREATE INDEX accounts_site ON accounts(site_id);

-- Member outbox rows carry their chat id (NULL = the owner, as before).
ALTER TABLE pending_notifications ADD COLUMN member_chat_id INTEGER;

-- Which member answered (shown in transcripts; never sent to visitors).
ALTER TABLE chat_messages ADD COLUMN via_member TEXT;
