-- 0006_write_diet.sql — P5 gate #6: the load test measured the write path
-- and found two diet violations. Found by tests/load.test.ts:
--
-- 1) chat_msg_site_anchor (0005) duplicated the columns of the UNIQUE
--    chat_msg_anchor (site_id, telegram_message_id). It served no query that
--    chat_msg_anchor cannot serve, but D1 bills every index maintenance row,
--    so every chat_messages INSERT/anchor-UPDATE paid one extra row for it.
--    Drop it: same lookups, one row cheaper per write.
--
-- 2) The shared-bot router looks sites up by owner_chat_id (twice per
--    update) and had no index for it — a sites table scan per shared
--    update. Add sites_owner_chat: sites writes are rare (create/claim),
--    and it also gives the shared reply-join a sites-by-owner drive into
--    the exact chat_msg_anchor (site_id, telegram_message_id) lookup.

DROP INDEX chat_msg_site_anchor;
CREATE INDEX sites_owner_chat ON sites(owner_chat_id);
