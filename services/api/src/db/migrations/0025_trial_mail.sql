-- Papa. additive migration: the email on day 3 of the free trial when no image was made (billing step 6).
-- Prerequisite: the papa_app role exists, and rls-init.sql and migrations 0002 to 0024 are applied.
-- Transactional and idempotent. It replaces only its own policy.
--
-- first_drafts_mail_at: the moment Papa. took this email for the workspace. It is set before the mail goes
-- out, so a workspace gets it once at most.
-- The daily step runs with no workspace set, so the tenant policy shows it no row. This policy lets it read
-- the plan of any workspace, but only inside a transaction that sets app.trial_mail to 'on' (the daily step
-- alone does), and only a trial on day 3 to day 9 that has no such email yet. A trial is 30 days, so day 3
-- is 27 days before its end. It gives no write: the step marks each workspace under the tenant policy, as
-- that workspace.

BEGIN;

ALTER TABLE org_billing ADD COLUMN IF NOT EXISTS first_drafts_mail_at timestamptz;

DROP POLICY IF EXISTS org_billing_trial_mail_read ON org_billing;
CREATE POLICY org_billing_trial_mail_read ON org_billing
  FOR SELECT
  USING (
    current_setting('app.trial_mail', true) = 'on'
    AND status = 'trialing'
    AND first_drafts_mail_at IS NULL
    AND trial_end <= now() + interval '27 days'
    AND trial_end > now() + interval '20 days'
  );

COMMIT;
