-- Papa. additive migration: the 90 days a read-only workspace is kept (billing step 8).
-- Prerequisite: the papa_app role exists, and rls-init.sql and migrations 0002 to 0027 are applied.
-- Transactional and idempotent. It replaces only its own policy.
--
-- read_only_since: the moment the daily step first saw this workspace read-only with its plan ended, no
-- payment in dispute and no free plan from Papa. Null: the 90 days do not run.
-- read_only_subscription_id: the subscription at Stripe those days are counted for.
-- read_only_first_mail_at, read_only_last_mail_at: when Papa. took the email of day 60 and of day 83. Each is
-- set before the mail goes out, so a workspace gets each once at most.
-- read_only_checked_at: when the daily step last looked at this workspace. The step takes the one it looked at
-- longest ago first, so a workspace with nothing to do (deleted, or on a free plan) never keeps another waiting.
-- The daily step runs with no workspace set, so the tenant policy shows it no row. This policy lets it read
-- the plan of any workspace, but only inside a transaction that sets app.read_only_keep to 'on' (the daily
-- step alone does), and only a plan that has ended or whose days run. It gives no write: the step changes
-- each workspace under the tenant policy, as that workspace.

BEGIN;

ALTER TABLE org_billing ADD COLUMN IF NOT EXISTS read_only_since timestamptz;
ALTER TABLE org_billing ADD COLUMN IF NOT EXISTS read_only_subscription_id text;
ALTER TABLE org_billing ADD COLUMN IF NOT EXISTS read_only_first_mail_at timestamptz;
ALTER TABLE org_billing ADD COLUMN IF NOT EXISTS read_only_last_mail_at timestamptz;
ALTER TABLE org_billing ADD COLUMN IF NOT EXISTS read_only_checked_at timestamptz;

DROP POLICY IF EXISTS org_billing_read_only_keep_read ON org_billing;
CREATE POLICY org_billing_read_only_keep_read ON org_billing
  FOR SELECT
  USING (
    current_setting('app.read_only_keep', true) = 'on'
    AND (status IN ('canceled', 'unpaid', 'paused') OR read_only_since IS NOT NULL)
  );

COMMIT;
