-- Papa. additive migration: the free "house" plan (billing step 6a).
-- Prerequisite: migrations 0002 to 0023 are applied.
-- Transactional and idempotent.
--
-- A plan that the owner of Papa. gives one workspace by hand, at no charge: his own workspaces, test accounts,
-- and a customer who pays by contact. It has no customer and no subscription at Stripe, so it is its own table
-- and never a row of org_billing, which only Stripe's messages write.
--
-- The app can read it and cannot write it: papa_app gets SELECT alone. Only the database owner writes it, with
-- `scripts/house-plan.mjs`, and the same transaction puts the act in the workspace's Activity.

BEGIN;

CREATE TABLE IF NOT EXISTS org_house_plan (
  org_id uuid PRIMARY KEY REFERENCES organisations(id) ON DELETE CASCADE,
  plan text NOT NULL CHECK (plan IN ('solo', 'team', 'agency')),
  -- The number of active brands, when it is not the plan's own. Null: the plan's own.
  brand_limit integer CHECK (brand_limit > 0),
  set_at timestamptz NOT NULL DEFAULT now(),
  -- Set when the plan is taken away. The row stays: a workspace that had a free plan gets no free trial after it.
  ended_at timestamptz
);
ALTER TABLE org_house_plan ADD COLUMN IF NOT EXISTS ended_at timestamptz;

ALTER TABLE org_house_plan ENABLE ROW LEVEL SECURITY;
ALTER TABLE org_house_plan FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_house_plan_tenant_isolation ON org_house_plan;
CREATE POLICY org_house_plan_tenant_isolation ON org_house_plan
  USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid);

REVOKE ALL ON org_house_plan FROM papa_app;
GRANT SELECT ON org_house_plan TO papa_app;

COMMIT;
