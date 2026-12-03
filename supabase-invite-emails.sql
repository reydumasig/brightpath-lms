-- ─────────────────────────────────────────────────────────────
-- BrightPath LMS — invite-email support
--
-- Adds a timestamp so the admin UI can show when a learner was last
-- invited (and so a future "resend" feature has something to check).
-- Run in the Supabase SQL editor. Safe to re-run.
-- ─────────────────────────────────────────────────────────────

ALTER TABLE bp_learners ADD COLUMN IF NOT EXISTS invited_at TIMESTAMPTZ;
