-- Papa. additive migration: tighten billing-gate summary and PlanMail sender RLS policies.
-- Prerequisite: migrations 0002 to 0048 are applied.
-- Transactional and idempotent. Replaces only the 0048 summary policies and plan_mail_send_read; grants no writes.
-- Restricts summary reads to transactions setting app.billing_gate_summary = '1', keeps organisations
-- private under app.plan_mail = 'on', and scopes both plan_mail_send_read and plan_mail_gate_read
-- to active, open workspaces (status = 'active' AND closed_at IS NULL).

BEGIN;

CREATE OR REPLACE FUNCTION is_active_open_org(target_org_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT (
    current_setting('app.plan_mail', true) = 'on'
    OR current_setting('app.billing_gate_summary', true) = '1'
  )
  AND EXISTS (
    SELECT 1
    FROM public.organisations o
    WHERE o.id = target_org_id
      AND o.status = 'active'
      AND o.closed_at IS NULL
  );
$$;

REVOKE ALL ON FUNCTION is_active_open_org(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION is_active_open_org(uuid) TO papa_app;

DROP POLICY IF EXISTS organisations_plan_mail_read ON organisations;
DROP POLICY IF EXISTS organisations_billing_gate_summary_read ON organisations;
CREATE POLICY organisations_billing_gate_summary_read ON organisations
  FOR SELECT
  USING (
    current_setting('app.billing_gate_summary', true) = '1'
    AND status = 'active'
    AND closed_at IS NULL
  );

DROP POLICY IF EXISTS plan_mail_send_read ON plan_mail;
CREATE POLICY plan_mail_send_read ON plan_mail
  FOR SELECT
  USING (
    current_setting('app.plan_mail', true) = 'on'
    AND sent_at IS NULL
    AND created_at > now() - interval '3 days'
    AND is_active_open_org(org_id)
  );

DROP POLICY IF EXISTS plan_mail_gate_read ON plan_mail;
CREATE POLICY plan_mail_gate_read ON plan_mail
  FOR SELECT
  USING (
    current_setting('app.billing_gate_summary', true) = '1'
    AND kind IN ('payment_failed', 'charge_soon', 'read_only_soon')
    AND is_active_open_org(org_id)
  );

COMMIT;
