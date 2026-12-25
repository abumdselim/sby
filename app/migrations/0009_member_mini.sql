-- 0009_member_mini.sql — Mini App access for TEAM MEMBERS (Pass 6).
--
-- Members currently answer from Telegram only; the Mini App dashboard is
-- owner-only by password. Pass 6 adds Telegram initData login: when a member
-- opens the Mini App, the Worker validates Telegram's WebApp initData HMAC
-- (keyed by the SHARED bot token — no new secret) and issues a MEMBER session
-- scoped to the one site they joined.
--
-- This index serves the initData resolution lookup
-- (team_members WHERE telegram_user_id = ? …). The UNIQUE(site_id,
-- telegram_user_id) constraint only covers site-first lookups; every Mini App
-- open would otherwise table-scan team_members. Joins at member write time
-- are keyed by telegram_chat_id (team_members_chat, 0008). The index is paid
-- only on member JOIN — one row — never on the message hot path, so the
-- measured L1–L7 budgets are untouched.

CREATE INDEX team_members_tg_user ON team_members(telegram_user_id, site_id);
