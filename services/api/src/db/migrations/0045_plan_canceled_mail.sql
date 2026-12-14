-- Papa. additive migration: cancellation confirmation email in plan_mail.
-- Prerequisite: the papa_app role exists, and rls-init.sql and migrations 0002 to 0044 are applied.
-- Transactional and idempotent. Replaces only plan_mail_kind_check.

BEGIN;

ALTER TABLE plan_mail DROP CONSTRAINT IF EXISTS plan_mail_kind_check;
ALTER TABLE plan_mail ADD CONSTRAINT plan_mail_kind_check
  CHECK (kind IN ('trial_started', 'payment_failed', 'plan_changed', 'plan_canceled', 'dispute_opened', 'charge_soon', 'read_only_soon'));

COMMIT;
