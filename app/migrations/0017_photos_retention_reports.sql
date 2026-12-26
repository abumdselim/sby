-- 0017_photos_retention_reports.sql — Pass 23 (the prompt was authored as
-- "Pass 21"; the repo had already spent 20/21/22, so it lands as Pass 23).
--
-- Four concerns, one migration:
--
-- 1. PLAN-CHANGE TRACKING (downgrade grace). accounts.plan_changed_at is set
--    by every plan flip; accounts.previous_plan records where the flip came
--    FROM, so the pruner can apply Premium retention windows for the 14-day
--    downgrade grace (premium→free) without a second table. Upgrade also
--    stamps both columns — grace only ever reads free rows with
--    previous_plan='premium'.
--    report_enabled: the owner's "Monthly report in Telegram" toggle
--    (default ON — reports are the Premium perk, unchecking is the choice).
--    report_now_at: the "Send last month's report now" rate limit (once per
--    24 h per site), a timestamp instead of another dedupe table.
--
-- 2. MONTHLY REPORT PIPELINE. report_jobs is the commit-then-side-effect
--    ledger: PK (site_id, month) makes the cron rollover enqueue idempotent
--    (INSERT OR IGNORE + changes==0 → already queued), `cursor` + `part`
--    make every Telegram send resumable (a crash mid-send cannot skip a
--    part: the part number advances only after Telegram returns ok), and
--    `attempts` drives the backoff until the one-owner-notice failure.
--
-- 3. MEDIA ON R2 + RETENTION. media_assets is the D1 ledger for every stored
--    media object: the R2 key, the byte count (storage accounting), the kind
--    (photo retention differs: 7 days Free vs 365 Premium) and created_at
--    (retention is measured from each item's own created_at, UTC). The
--    pruner deletes rows here FIRST, then the R2 object; /api/media/:id
--    serves only rows that still exist (a deleted row 404s even if the
--    object lingers for the reconciliation sweep). Legacy Pass 17–22 KV
--    media has NO row here — it keeps serving through the KV fallback until
--    its 90-day TTL expires it.
--    site_storage is the per-site byte counter (one UPSERT per store/prune —
--    never a per-message read-modify-write), with the 70%/90% alert flags.
--
-- 4. NEW HOT-PATH INDEX. EXPLAIN QUERY PLAN on the two queries that touch
--    chat_messages by (site_id, created_at) — the per-message daily-quota
--    COUNT (Pass 22) and the Pass 23 retention DELETE — shows a TABLE SCAN
--    of the site's rows: chat_msg_session is (session_id, created_at) and
--    cannot serve them. chat_msg_site_time makes both index range scans.
--    Cost, measured honestly: every chat_messages INSERT pays one more
--    index-maintenance row (+1/msg on the L1–L7 budgets — the load test's
--    data-driven formulas pick this up automatically and the docs are
--    updated). Recorded in the worklog per the Pass 23 rule.
--
-- 5. FREE-PHOTO NOTICE. quota_notices.kind grows 'photo_limit' (the
--    once-per-site-per-day notice when a visitor hits the 20-photos guard),
--    'retention' (the pre-deletion warning, ≤ once per 7 days via a
--    week-start day key) and 'grace_end' (downgrade grace ending). SQLite
--    cannot alter a CHECK in place — rebuild + copy + rename, the standard
--    pattern; rows are tiny and the PK is preserved.
--
-- 6. SMALL SUPPORT COLUMNS. sessions.nudged_at dedupes the "visitor is
--    still waiting" owner nudge (once per session). site_configs.hide_branding
--    removes the "Supported by Standby.im" footer (premium-only, enforced at
--    the config-write). visitors.country/device is the visitor-context line
--    (Mini App + notification cards; cf headers, no lookup service).
--    chat_ratings is the 👍👎 visitor rating (free on every plan; one row per
--    session, INSERT OR REPLACE = the widget can re-rate).

ALTER TABLE accounts ADD COLUMN plan_changed_at TEXT;
ALTER TABLE accounts ADD COLUMN previous_plan TEXT;
ALTER TABLE accounts ADD COLUMN report_enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE accounts ADD COLUMN report_now_at TEXT;

CREATE TABLE quota_notices_new (
  site_id TEXT NOT NULL,
  day TEXT NOT NULL,               -- 'YYYY-MM-DD' UTC (retention: week-start date)
  kind TEXT NOT NULL CHECK (kind IN ('warn80','limit','photo_limit','retention','grace_end')),
  PRIMARY KEY (site_id, day, kind)
) WITHOUT ROWID;

INSERT INTO quota_notices_new (site_id, day, kind) SELECT site_id, day, kind FROM quota_notices;
DROP TABLE quota_notices;
ALTER TABLE quota_notices_new RENAME TO quota_notices;

CREATE TABLE report_jobs (
  site_id TEXT NOT NULL,
  month TEXT NOT NULL,             -- 'YYYY-MM' UTC, the REPORTED month
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','sent','failed')),
  cursor TEXT,                     -- stage + position ('summary' → 'leads' → 'messages' → 'html')
  part INTEGER NOT NULL DEFAULT 0, -- 0 = nothing sent yet; advances only after Telegram ok
  attempts INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (site_id, month)
);

CREATE TABLE media_assets (
  id TEXT PRIMARY KEY,             -- the same 32-hex id the widget URLs carry
  site_id TEXT NOT NULL,
  kind TEXT NOT NULL,              -- photo | voice | file | video
  mime TEXT NOT NULL,              -- the sniffed content-type
  bytes INTEGER NOT NULL,
  w INTEGER,
  h INTEGER,
  name TEXT,
  dur INTEGER,
  storage TEXT NOT NULL DEFAULT 'r2', -- 'r2' | 'kv' (legacy rows never written here)
  r2_key TEXT,                     -- site/<site_id>/<yyyy>/<mm>/<id>
  created_at TEXT NOT NULL
);
CREATE INDEX media_site_time ON media_assets(site_id, kind, created_at);

CREATE TABLE site_storage (
  site_id TEXT PRIMARY KEY,
  media_bytes INTEGER NOT NULL DEFAULT 0,
  alerted_70 INTEGER NOT NULL DEFAULT 0,
  alerted_90 INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE chat_ratings (
  session_id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  rating INTEGER NOT NULL CHECK (rating IN (1, -1)),
  created_at TEXT NOT NULL
);
CREATE INDEX ratings_site_time ON chat_ratings(site_id, created_at);

ALTER TABLE sessions ADD COLUMN nudged_at TEXT;
ALTER TABLE site_configs ADD COLUMN hide_branding INTEGER NOT NULL DEFAULT 0;
ALTER TABLE visitors ADD COLUMN country TEXT;
ALTER TABLE visitors ADD COLUMN device TEXT;

CREATE INDEX chat_msg_site_time ON chat_messages(site_id, created_at);
