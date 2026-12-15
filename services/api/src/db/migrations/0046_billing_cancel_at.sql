-- Papa. additive migration: the exact cancellation time for Settings.
-- Prerequisite: the papa_app role exists, and rls-init.sql and migrations 0002 to 0045 are applied.
-- Transactional and idempotent.
--
-- Stripe's scheduled cancellation can differ from the trial or paid period end.
-- Older rows use the period end until the next Stripe message or plan check.

BEGIN;

ALTER TABLE org_billing ADD COLUMN IF NOT EXISTS cancel_at timestamptz;

COMMIT;
