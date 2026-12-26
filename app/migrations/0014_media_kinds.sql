-- 0014_media_kinds.sql — voice notes & PDF files (Pass 19).
-- chat_messages gains the kind (photo/voice/file) and a display name for
-- files. Same discipline as 0012: no extra D1 rows, no indexes (media is
-- never a lookup key), the 9-rows/message write budget from the load test
-- is unchanged — the two new columns ride the row that already exists.
-- Old rows (NULL kind) with a media_id are photos — Pass 17 world.

ALTER TABLE chat_messages ADD COLUMN media_kind TEXT;
ALTER TABLE chat_messages ADD COLUMN media_name TEXT;
