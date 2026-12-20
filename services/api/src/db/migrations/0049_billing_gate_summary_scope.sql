-- Papa. additive migration: tighten billing-gate summary RLS policies from 0048.
-- Prerequisite: migrations 0002 to 0048 are applied.
-- Transactional and idempotent. Replaces only the 0048 summary policies; grants no writes.
-- Restricts summary reads to transactions setting app.billing_gate_summary = '1' and scopes
-- historical plan_mail reminder reads to active, open workspaces (status = 'active' AND closed_at IS NULL).

BEGIN;

DROP POLICY IF EXISTS organisations_plan_mail_read ON organisations;
DROP POLICY IF EXISTS organisations_billing_gate_summary_read ON organisations;
CREATE POLICY organisations_billing_gate_summary_read ON organisations
  FOR SELECT
  USING (
    current_setting('app.billing_gate_summary', true) = '1'
    AND status = 'active'
    AND closed_at IS NULL
  );

DROP POLICY IF EXISTS plan_mail_gate_read ON plan_mail;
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
