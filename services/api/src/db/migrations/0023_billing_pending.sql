-- Papa. additive migration: a change of plan that waits for the end of the paid month (billing step 5c).
-- Prerequisite: migrations 0002 to 0022 are applied.
-- Transactional and idempotent.
--
-- A downgrade or a removed extra brand starts at the end of the paid month. Until then org_billing keeps what
-- the plan becomes and when, as Stripe has it. All three columns are set, or none.

BEGIN;

ALTER TABLE org_billing ADD COLUMN IF NOT EXISTS pending_plan text CHECK (pending_plan IN ('solo', 'team', 'agency'));
ALTER TABLE org_billing ADD COLUMN IF NOT EXISTS pending_extra_brands integer CHECK (pending_extra_brands >= 0);
ALTER TABLE org_billing ADD COLUMN IF NOT EXISTS pending_at timestamptz;

ALTER TABLE org_billing DROP CONSTRAINT IF EXISTS org_billing_pending_all_or_none;
ALTER TABLE org_billing ADD CONSTRAINT org_billing_pending_all_or_none
  CHECK ((pending_plan IS NULL) = (pending_extra_brands IS NULL) AND (pending_plan IS NULL) = (pending_at IS NULL));

COMMIT;
