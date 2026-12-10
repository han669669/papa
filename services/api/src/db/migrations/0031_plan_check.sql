-- Papa. additive migration: the check of each workspace's plan against Stripe (billing step 9c).
-- Prerequisite: the papa_app role exists, and rls-init.sql and migrations 0002 to 0030 are applied.
-- Transactional and idempotent. It replaces only its own policy.
--
-- plan_checked_at is the last moment the check compared the plan with Stripe. The check runs with no
-- workspace set, so the tenant policy shows it no row. The new policy lets it read the plans, only inside a
-- transaction that sets app.plan_check to 'on' (the check alone does). It gives no write: each correction
-- and each mark is kept under the tenant policy.

BEGIN;

ALTER TABLE org_billing ADD COLUMN IF NOT EXISTS plan_checked_at timestamptz;

DROP POLICY IF EXISTS org_billing_plan_check_read ON org_billing;
CREATE POLICY org_billing_plan_check_read ON org_billing
  FOR SELECT
  USING (current_setting('app.plan_check', true) = 'on');

COMMIT;
