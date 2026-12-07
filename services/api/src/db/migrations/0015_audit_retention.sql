-- Papa. additive migration: Activity is kept for 12 months.
-- Prerequisite: the papa_app role exists and rls-init.sql is applied.
-- Transactional and idempotent.
--
-- The daily clean-up runs with no workspace set, so the tenant policy shows it no row. These two policies let
-- it find and delete an entry of any workspace, but only inside a transaction that sets app.audit_retention
-- to 'on' (the clean-up alone does), and only an entry older than 12 months. A delete must be able to read
-- the row it removes, so the read policy has the same two conditions. They give no write and no change, and
-- no way to an entry inside the 12 months. The index keeps the daily delete off a full scan.

BEGIN;

CREATE INDEX IF NOT EXISTS idx_audit_events_created_at ON audit_events (created_at);

DROP POLICY IF EXISTS audit_events_retention_read ON audit_events;
CREATE POLICY audit_events_retention_read ON audit_events
  FOR SELECT
  USING (current_setting('app.audit_retention', true) = 'on' AND created_at < now() - interval '12 months');

DROP POLICY IF EXISTS audit_events_retention_delete ON audit_events;
CREATE POLICY audit_events_retention_delete ON audit_events
  FOR DELETE
  USING (current_setting('app.audit_retention', true) = 'on' AND created_at < now() - interval '12 months');

COMMIT;
