-- 0012_media.sql — photo exchange between the web chat and Telegram.
-- Media BYTES live in KV (CACHE binding): the free-tier contract bans R2
-- (see wrangler.jsonc), KV needs no new binding, and one image = one KV
-- write/day against the 1,000-write budget — acceptable at chat volume.
-- D1 keeps only the unguessable media id + dimensions, so the load test's
-- rows-written math (9 rows/message) is unchanged: no extra D1 rows, no
-- index maintenance (media_id is never a lookup key — messages are always
-- resolved by session_id/site_id + telegram_message_id).
--
-- Retention: KV keys carry a 90-day expirationTtl (set at put time); after
-- that images 404 and widgets render the caption text instead.

ALTER TABLE chat_messages ADD COLUMN media_id TEXT;
ALTER TABLE chat_messages ADD COLUMN media_w INTEGER;
ALTER TABLE chat_messages ADD COLUMN media_h INTEGER;
