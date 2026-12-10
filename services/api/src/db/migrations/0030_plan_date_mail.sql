-- Papa. additive migration: the emails about a plan that are sent by date (billing step 9b).
-- Prerequisite: the papa_app role exists, and rls-init.sql and migrations 0002 to 0029 are applied.
-- Transactional and idempotent. It replaces only its own policy and its own check.
--
-- Two more kinds of email in plan_mail: 3 days before the first charge of a free trial (charge_soon), and
-- 2 days before a workspace with an open payment becomes read-only (read_only_soon).
-- The hourly step that owes them runs with no workspace set, so the tenant policy shows it no row. The new
-- policy lets it read the plans that can owe such an email: a free trial that ends within 3 days and is not set to end, and a plan
-- with an open payment. Only inside a transaction that sets app.plan_mail to 'on' (that step alone does). It
-- gives no write: each email is kept under the tenant policy.

BEGIN;

ALTER TABLE plan_mail DROP CONSTRAINT IF EXISTS plan_mail_kind_check;
ALTER TABLE plan_mail ADD CONSTRAINT plan_mail_kind_check
  CHECK (kind IN ('trial_started', 'payment_failed', 'plan_changed', 'dispute_opened', 'charge_soon', 'read_only_soon'));

DROP POLICY IF EXISTS org_billing_plan_date_read ON org_billing;
CREATE POLICY org_billing_plan_date_read ON org_billing
  FOR SELECT
  USING (
    current_setting('app.plan_mail', true) = 'on'
    AND (
      status = 'past_due'
      OR (status = 'trialing' AND cancel_at_period_end = false AND trial_end > now() AND trial_end <= now() + interval '3 days')
    )
  );

COMMIT;
