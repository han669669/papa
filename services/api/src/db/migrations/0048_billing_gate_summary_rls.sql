-- Papa. additive migration: read-only RLS policies for batched PlanMail billing-gate summaries.
-- Prerequisite: migrations 0002 to 0047 are applied.
-- Transactional and idempotent. Replaces only its own policies; grants no writes.

BEGIN;

DROP POLICY IF EXISTS organisations_plan_mail_read ON organisations;
CREATE POLICY organisations_plan_mail_read ON organisations
  FOR SELECT
  USING (
    current_setting('app.plan_mail', true) = 'on'
    AND status = 'active'
    AND closed_at IS NULL
  );

DROP POLICY IF EXISTS plan_mail_gate_read ON plan_mail;
CREATE POLICY plan_mail_gate_read ON plan_mail
  FOR SELECT
  USING (
    current_setting('app.plan_mail', true) = 'on'
    AND kind IN ('payment_failed', 'charge_soon', 'read_only_soon')
  );

COMMIT;
