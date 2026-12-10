-- Papa. additive migration: the disputes open on a workspace's payments (billing step 8b).
-- Prerequisite: the papa_app role exists, and rls-init.sql and migrations 0002 to 0026 are applied.
-- Transactional and idempotent. It adds one column and changes no policy.
--
-- open_disputes: Stripe's ids of the disputes that are open on a payment of this workspace. While it holds
-- one, the workspace is read-only. Only the route for Stripe's messages writes it, from what Stripe says of
-- the dispute at that moment. A message about the plan leaves it as it is.

BEGIN;

ALTER TABLE org_billing ADD COLUMN IF NOT EXISTS open_disputes text[] NOT NULL DEFAULT '{}';

COMMIT;
