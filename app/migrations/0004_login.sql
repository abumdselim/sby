-- 0004_login.sql — login tokens carry the resolved numeric telegram_user_id,
-- captured from the bot /start (admin_users). Private chats can only be DMed
-- by numeric id; @handle works for channels only.

ALTER TABLE login_tokens ADD COLUMN telegram_user_id INTEGER;
