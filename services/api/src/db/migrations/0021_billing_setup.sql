-- Papa. additive migration: the start of a purchase (billing step 4).
-- Prerequisite: the papa_app role exists, and rls-init.sql and migrations 0002 to 0020 are applied.
-- Transactional and idempotent. It replaces only its own policy.
--
-- org_billing_setup: one row per workspace that started a Checkout. It keeps the workspace's customer at
-- Stripe, so a second Checkout uses the same one, and the last Checkout, so a new one can end it first.
-- It gives no plan: only org_billing does, and only Stripe's message writes that.

BEGIN;

CREATE TABLE IF NOT EXISTS org_billing_setup (
  org_id uuid PRIMARY KEY REFERENCES organisations(id) ON DELETE CASCADE,
  stripe_customer_id text NOT NULL,
  checkout_session_id text,
  checkout_expires_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE org_billing_setup ENABLE ROW LEVEL SECURITY;
ALTER TABLE org_billing_setup FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_billing_setup_tenant_isolation ON org_billing_setup;
CREATE POLICY org_billing_setup_tenant_isolation ON org_billing_setup
  USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE ON org_billing_setup TO papa_app;

COMMIT;
