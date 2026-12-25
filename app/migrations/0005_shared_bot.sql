-- 0005_shared_bot.sql — shared-bot mode: every site can be served by the
-- ONE deployment bot (@standbyimbot) instead of a per-site BotFather token.
-- is_shared=1 sites send/receive through AUTH_BOT_TOKEN and route replies
-- scoped by owner_chat_id (the chat id IS the tenant key).

ALTER TABLE sites ADD COLUMN is_shared INTEGER NOT NULL DEFAULT 0;

-- Reply-lookup for the shared bot: anchor within one owner's shared sites.
-- chat_messages.telegram_message_id is unique per chat; the lookup query
-- joins sites on owner_chat_id, so this index serves the WHERE clause.
CREATE INDEX chat_msg_site_anchor ON chat_messages(site_id, telegram_message_id);
