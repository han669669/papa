-- Papa. additive migration: a deleted workspace is closed and kept for 30 days.
-- Prerequisite: the papa_app role exists and rls-init.sql is applied.
-- Transactional and idempotent.
--
-- A closed workspace has status 'closed' and the moment it was closed. The daily removal runs with no
-- workspace set, so the tenant policy shows it no row. This policy lets it read a workspace of any person,
-- but only inside a transaction that sets app.org_purge to 'on' (the removal alone does), and only a
-- workspace closed for more than 30 days. It gives no write, no change and no delete: the removal deletes
-- each workspace under the tenant policy, as that workspace. The index keeps the daily read off a full scan.

BEGIN;

ALTER TABLE organisations ADD COLUMN IF NOT EXISTS closed_at timestamptz;
ALTER TABLE organisations ADD COLUMN IF NOT EXISTS closed_by text;

CREATE INDEX IF NOT EXISTS idx_organisations_closed_at ON organisations (closed_at) WHERE closed_at IS NOT NULL;

DROP POLICY IF EXISTS organisations_purge_read ON organisations;
CREATE POLICY organisations_purge_read ON organisations
  FOR SELECT
  USING (current_setting('app.org_purge', true) = 'on' AND status = 'closed' AND closed_at < now() - interval '30 days');

COMMIT;
