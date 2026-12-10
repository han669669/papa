-- Papa. additive migration: the emails Papa. sends an Owner about the plan (billing step 9).
-- Prerequisite: the papa_app role exists, and rls-init.sql and migrations 0002 to 0028 are applied.
-- Transactional and idempotent. It replaces only its own policies.
--
-- One row per email that is owed: trial started, payment failed, plan changed, a dispute opened. The row is
-- written in the same unit as the message of Stripe that causes it, so an email is owed exactly when the
-- change is kept. `key` names the cause, so the same cause never owes two emails.
-- taken_at: the moment Papa. took the email to send it. It is set before the mail goes out, so two runs at
-- once send it once; it is set back to null when the mail service refused the mail. A run that died holds it
-- for 15 minutes, then another run may take it.
-- sent_at: the moment the mail service took the mail. Such an email is never sent again.
-- The step that sends runs with no workspace set, so the tenant policy shows it no row. The second policy
-- lets it read the emails not yet sent of the last 3 days, but only inside a transaction that sets
-- app.plan_mail to 'on' (that step alone does). It gives no write: each email is taken under the tenant policy.

BEGIN;

CREATE TABLE IF NOT EXISTS plan_mail (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('trial_started', 'payment_failed', 'plan_changed', 'dispute_opened')),
  key text NOT NULL,
  facts jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  taken_at timestamptz,
  sent_at timestamptz,
  UNIQUE (org_id, key)
);
CREATE INDEX IF NOT EXISTS plan_mail_not_sent ON plan_mail (created_at) WHERE sent_at IS NULL;

ALTER TABLE plan_mail ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_mail FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS plan_mail_tenant_isolation ON plan_mail;
CREATE POLICY plan_mail_tenant_isolation ON plan_mail
  USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid);

DROP POLICY IF EXISTS plan_mail_send_read ON plan_mail;
CREATE POLICY plan_mail_send_read ON plan_mail
  FOR SELECT
  USING (
    current_setting('app.plan_mail', true) = 'on'
    AND sent_at IS NULL
    AND created_at > now() - interval '3 days'
  );

REVOKE ALL ON plan_mail FROM papa_app;
GRANT SELECT, INSERT, UPDATE ON plan_mail TO papa_app;

COMMIT;
