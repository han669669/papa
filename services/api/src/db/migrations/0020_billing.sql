-- Papa. additive migration: what Papa. keeps of Stripe (billing step 3). Only the route for Stripe's messages uses it yet.
-- Prerequisite: the papa_app role exists, and rls-init.sql and migrations 0002 to 0019 are applied.
-- Transactional and idempotent. It replaces only its own policies.
--
-- stripe_events: one row per message from Stripe that Papa. has handled, so a message that comes again is
-- not handled again. A message about a subscription is marked here in the same transaction as the write to
-- org_billing, under the workspace's lock, so two copies at the same moment write once. It belongs to no workspace: a message arrives before Papa. knows whose it is. No request
-- of a person or an AI app can read or write it. Only a transaction that sets app.stripe_webhook to 'on'
-- can (the route for Stripe's messages alone does). It holds the id and the type, never the body.
--
-- org_billing: one row per workspace, the plan as Stripe had it at the last message. A tenant table, under
-- the same rule as every other. It goes when its workspace is removed for good.

BEGIN;

CREATE TABLE IF NOT EXISTS stripe_events (
  event_id text PRIMARY KEY,
  type text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE stripe_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE stripe_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS stripe_events_webhook_only ON stripe_events;
CREATE POLICY stripe_events_webhook_only ON stripe_events
  USING (current_setting('app.stripe_webhook', true) = 'on')
  WITH CHECK (current_setting('app.stripe_webhook', true) = 'on');

GRANT SELECT, INSERT ON stripe_events TO papa_app;

CREATE INDEX IF NOT EXISTS idx_stripe_events_received_at ON stripe_events (received_at);

CREATE TABLE IF NOT EXISTS org_billing (
  org_id uuid PRIMARY KEY REFERENCES organisations(id) ON DELETE CASCADE,
  stripe_customer_id text NOT NULL,
  stripe_subscription_id text NOT NULL,
  plan text NOT NULL CHECK (plan IN ('solo', 'team', 'agency')),
  -- Stripe's own word for the state of the subscription: trialing, active, past_due, canceled and so on.
  status text NOT NULL,
  extra_brands integer NOT NULL DEFAULT 0 CHECK (extra_brands >= 0),
  trial_end timestamptz,
  current_period_end timestamptz NOT NULL,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE org_billing ENABLE ROW LEVEL SECURITY;
ALTER TABLE org_billing FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_billing_tenant_isolation ON org_billing;
CREATE POLICY org_billing_tenant_isolation ON org_billing
  USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE ON org_billing TO papa_app;

COMMIT;
