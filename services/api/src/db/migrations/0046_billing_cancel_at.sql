-- Stripe's scheduled cancellation can differ from the trial or paid period end.
-- Older rows use the period end until the next Stripe message or plan check.
ALTER TABLE org_billing ADD COLUMN IF NOT EXISTS cancel_at timestamptz;
