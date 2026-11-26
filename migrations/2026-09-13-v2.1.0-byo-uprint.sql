-- =============================================================================
-- 2026-09-13-v2.1.0-byo-uprint.sql
-- Migration: Coverpage Generator 2.0.0 -> 2.1.0, "Bring Your Own UprintBD Account"
-- =============================================================================
--
-- Apply to an EXISTING D1 database. A fresh database created from schema.sql
-- already has everything below and does not need this file.
--
--   Remote:  npx wrangler d1 execute <DB_NAME> --remote --file=migrations/2026-09-13-v2.1.0-byo-uprint.sql
--   Local:   npx wrangler d1 execute <DB_NAME> --local  --file=migrations/2026-09-13-v2.1.0-byo-uprint.sql
--
-- D1 (SQLite) has no `ADD COLUMN IF NOT EXISTS`. Re-running this file will
-- therefore fail on the ALTER statements with "duplicate column name", which is
-- harmless — the CREATE statements are all idempotent. If you are unsure whether
-- it has already been applied, check first:
--
--   npx wrangler d1 execute <DB_NAME> --remote --command="PRAGMA table_info(print_jobs_archive);"
--
-- NOTHING HERE REWRITES HISTORY. MASTER SPEC §29 is explicit: historical data
-- must not be reinterpreted as if it came from the new system. Rows written
-- before this migration keep NULL in the new columns, and the backfill at the
-- bottom labels them LEGACY_INSTITUTIONAL — which is what they were. It does not
-- invent a `uprint_email` for them, because the institutional account paid for
-- those jobs and claiming a student's address would be a false record.
-- =============================================================================


-- -----------------------------------------------------------------------------
-- 1. Lifecycle events (§18, §19)
-- -----------------------------------------------------------------------------
-- One row per meaningful event, carrying BOTH identities, so the full lifecycle
-- of a print request can be replayed by selecting on `request_id`.
--
-- §20 applies to every column: no password, no encrypted password, no cookie, no
-- session token, no CSRF token, no Authorization header. `metadata` is scrubbed
-- by lib/services/audit-redact.js before it is bound, and long strings are
-- truncated so a scraped HTML page cannot be parked here.
CREATE TABLE IF NOT EXISTS uprint_events (
  event_id TEXT PRIMARY KEY,
  timestamp INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  request_id TEXT,

  labddb_uid TEXT,
  labddb_email TEXT,
  labddb_display_name TEXT,

  uprint_email TEXT,

  job_id TEXT,
  uprint_record_id TEXT,
  pages INTEGER,
  copies INTEGER,
  color INTEGER,
  expected_cost REAL,
  status TEXT,
  metadata TEXT,
  ip TEXT,
  user_agent TEXT
);

CREATE INDEX IF NOT EXISTS idx_uprint_events_timestamp ON uprint_events(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_uprint_events_request ON uprint_events(request_id, timestamp);
CREATE INDEX IF NOT EXISTS idx_uprint_events_uid ON uprint_events(labddb_uid, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_uprint_events_type ON uprint_events(event_type, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_uprint_events_job ON uprint_events(job_id);
CREATE INDEX IF NOT EXISTS idx_uprint_events_uprint_email ON uprint_events(uprint_email);
CREATE INDEX IF NOT EXISTS idx_uprint_events_record ON uprint_events(uprint_record_id);


-- -----------------------------------------------------------------------------
-- 2. Print-job attribution (§16)
-- -----------------------------------------------------------------------------
-- `uprint_email` is deliberately a separate column from the existing `email`.
-- They answer different questions — who asked, and whose balance paid — and §5
-- forbids collapsing them, because for most students they are different
-- addresses.
ALTER TABLE print_jobs_archive ADD COLUMN request_id TEXT;
ALTER TABLE print_jobs_archive ADD COLUMN uprint_email TEXT;
ALTER TABLE print_jobs_archive ADD COLUMN expected_cost REAL;
ALTER TABLE print_jobs_archive ADD COLUMN funding_model TEXT;

CREATE INDEX IF NOT EXISTS idx_print_jobs_uprint_email ON print_jobs_archive(uprint_email);
CREATE INDEX IF NOT EXISTS idx_print_jobs_request ON print_jobs_archive(request_id);
CREATE INDEX IF NOT EXISTS idx_print_jobs_funding ON print_jobs_archive(funding_model);


-- -----------------------------------------------------------------------------
-- 3. Label the past for what it was (§29)
-- -----------------------------------------------------------------------------
-- Every job that existed before this migration was funded by the institutional
-- UprintBD account and charged to a LabDDB wallet. Marking them makes the
-- distinction queryable instead of implicit, so a cost report can exclude them
-- rather than quietly mixing two different funding models into one total (§25).
UPDATE print_jobs_archive
   SET funding_model = 'LEGACY_INSTITUTIONAL'
 WHERE funding_model IS NULL;
