-- FORCE RLS also covers the table owner. Only the migration owner can enumerate
-- active workspaces for the operator scan. Member reads and writes stay tenant-scoped.
BEGIN;
DROP POLICY IF EXISTS organisations_owner_scan ON organisations;
CREATE POLICY organisations_owner_scan ON organisations FOR SELECT TO CURRENT_USER
  USING (current_setting('app.orphan_scan', true) = 'on' AND status = 'active');
COMMIT;
