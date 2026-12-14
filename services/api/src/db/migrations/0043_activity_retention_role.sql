-- Only the scheduled IAM login may remove expired Activity directly.
BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'papa_audit_prune') THEN
    CREATE ROLE papa_audit_prune LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  ELSIF EXISTS (
    SELECT FROM pg_roles WHERE rolname = 'papa_audit_prune' AND
      (NOT rolcanlogin OR rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication)
  ) THEN
    RAISE EXCEPTION 'Unexpected privileges on papa_audit_prune';
  END IF;
  IF NOT has_database_privilege('papa_audit_prune', current_database(), 'CONNECT') THEN
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO papa_audit_prune', current_database());
  END IF;
END $$;

GRANT rds_iam TO papa_audit_prune;
GRANT USAGE ON SCHEMA public TO papa_audit_prune;
GRANT SELECT (id, created_at), DELETE ON audit_events TO papa_audit_prune;

-- On a retry, refuse a pre-existing login with wider grants. In particular,
-- membership of another role could allow SET ROLE even without inheritance.
DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_auth_members
    WHERE member = 'papa_audit_prune'::regrole AND roleid <> 'rds_iam'::regrole
  ) OR EXISTS (
    SELECT FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
      AND c.oid <> 'audit_events'::regclass AND (
        has_table_privilege('papa_audit_prune', c.oid, 'DELETE, TRUNCATE, TRIGGER, MAINTAIN')
        OR has_any_column_privilege('papa_audit_prune', c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
      )
  ) OR has_table_privilege('papa_audit_prune', 'audit_events', 'TRUNCATE, TRIGGER, MAINTAIN')
    OR has_any_column_privilege('papa_audit_prune', 'audit_events', 'INSERT, UPDATE, REFERENCES')
    OR EXISTS (
      SELECT FROM pg_attribute
      WHERE attrelid = 'audit_events'::regclass AND attnum > 0 AND NOT attisdropped
        AND attname NOT IN ('id', 'created_at')
        AND has_column_privilege('papa_audit_prune', attrelid, attnum, 'SELECT')
    )
  THEN
    RAISE EXCEPTION 'Unexpected grants to papa_audit_prune';
  END IF;
END $$;

-- The application records and lists Activity. Removing a workspace still cascades.
REVOKE UPDATE, DELETE, TRUNCATE ON audit_events FROM papa_app;
DROP POLICY IF EXISTS audit_events_retention_read ON audit_events;
DROP POLICY IF EXISTS audit_events_retention_delete ON audit_events;

-- The ordinary tenant policy applies to PUBLIC. This additional limit must
-- hold even when a connection sets app.org_id to the workspace of a recent row.
DROP POLICY IF EXISTS audit_events_retention_limit ON audit_events;
CREATE POLICY audit_events_retention_limit ON audit_events AS RESTRICTIVE
  FOR ALL TO papa_audit_prune
  USING (created_at < now() - interval '12 months')
  WITH CHECK (false);

CREATE POLICY audit_events_retention_read ON audit_events
  FOR SELECT TO papa_audit_prune
  USING (created_at < now() - interval '12 months');
CREATE POLICY audit_events_retention_delete ON audit_events
  FOR DELETE TO papa_audit_prune
  USING (created_at < now() - interval '12 months');

COMMIT;
