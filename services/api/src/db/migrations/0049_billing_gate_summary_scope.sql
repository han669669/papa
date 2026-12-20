-- Papa. additive migration: tighten billing-gate summary and PlanMail sender RLS policies.
-- Prerequisite: migrations 0002 to 0048 are applied.
-- Transactional and idempotent. Replaces only the 0048 summary policies and plan_mail_send_read; grants no writes.
-- Restricts summary reads (including active, open organisations rows) to transactions setting
-- app.billing_gate_summary = '1', keeps organisations private to papa_app under app.plan_mail = 'on',
-- removes any unrestricted workspace-status oracle, and scopes both plan_mail_send_read and
-- plan_mail_gate_read to active, open workspaces (status = 'active' AND closed_at IS NULL).

BEGIN;

-- FORCE RLS also covers the table owner (Aurora RDS uses a NOSUPERUSER NOBYPASSRLS
-- migration owner). Allow only the migration owner to read active, open organisations
-- and recent unsent plan_mail rows inside plan_mail_send_eligible() under
-- app.plan_mail = 'on', following 0047_orphan_scan.sql, while keeping organisations
-- private to papa_app and avoiding RLS recursion.
DROP POLICY IF EXISTS organisations_owner_plan_mail_read ON organisations;
CREATE POLICY organisations_owner_plan_mail_read ON organisations
  FOR SELECT TO CURRENT_USER
  USING (
    current_setting('app.plan_mail', true) = 'on'
    AND status = 'active'
    AND closed_at IS NULL
  );

DROP POLICY IF EXISTS plan_mail_owner_send_read ON plan_mail;
CREATE POLICY plan_mail_owner_send_read ON plan_mail
  FOR SELECT TO CURRENT_USER
  USING (
    current_setting('app.plan_mail', true) = 'on'
    AND sent_at IS NULL
    AND created_at > now() - interval '3 days'
  );

DROP POLICY IF EXISTS plan_mail_send_read ON plan_mail;
DROP POLICY IF EXISTS plan_mail_gate_read ON plan_mail;
DROP FUNCTION IF EXISTS is_active_open_org(uuid);

-- Scoped strictly to eligible recent unsent plan_mail rows so papa_app cannot probe
-- whether an arbitrary workspace without eligible mail is active or closed.
CREATE OR REPLACE FUNCTION plan_mail_send_eligible(target_mail_id uuid, target_org_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT current_setting('app.plan_mail', true) = 'on'
    AND EXISTS (
      SELECT 1
      FROM public.plan_mail m
      JOIN public.organisations o ON o.id = m.org_id
      WHERE m.id = target_mail_id
        AND m.org_id = target_org_id
        AND m.sent_at IS NULL
        AND m.created_at > now() - interval '3 days'
        AND o.status = 'active'
        AND o.closed_at IS NULL
    );
$$;

REVOKE ALL ON FUNCTION plan_mail_send_eligible(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION plan_mail_send_eligible(uuid, uuid) TO papa_app;

DROP POLICY IF EXISTS organisations_plan_mail_read ON organisations;
DROP POLICY IF EXISTS organisations_billing_gate_summary_read ON organisations;
CREATE POLICY organisations_billing_gate_summary_read ON organisations
  FOR SELECT
  USING (
    current_setting('app.billing_gate_summary', true) = '1'
    AND status = 'active'
    AND closed_at IS NULL
  );

CREATE POLICY plan_mail_send_read ON plan_mail
  FOR SELECT TO papa_app
  USING (
    current_setting('app.plan_mail', true) = 'on'
    AND sent_at IS NULL
    AND created_at > now() - interval '3 days'
    AND CASE
      WHEN current_user = 'papa_app' THEN plan_mail_send_eligible(id, org_id)
      ELSE false
    END
  );

CREATE POLICY plan_mail_gate_read ON plan_mail
  FOR SELECT
  USING (
    current_setting('app.billing_gate_summary', true) = '1'
    AND kind IN ('payment_failed', 'charge_soon', 'read_only_soon')
    AND EXISTS (
      SELECT 1
      FROM organisations o
      WHERE o.id = plan_mail.org_id
        AND o.status = 'active'
        AND o.closed_at IS NULL
    )
  );

COMMIT;
