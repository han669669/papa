-- Papa. additive migration: a device a person proved with a code from their inbox, remembered for 30 days.
-- An Owner or Admin with no authenticator app needs one for the sensitive acts.
-- Prerequisite: the papa_app role exists and rls-init.sql is applied.
-- Transactional and idempotent. These rows belong to a person, not to a workspace, so the policy reads
-- app.user_sub, not app.org_id.

BEGIN;

-- Only the hash of the device's secret is kept. A device ends at `expires_at`.
CREATE TABLE IF NOT EXISTS trusted_devices (
  user_sub text NOT NULL,
  token_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_sub, token_hash)
);

ALTER TABLE trusted_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE trusted_devices FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS trusted_devices_owner ON trusted_devices;
CREATE POLICY trusted_devices_owner ON trusted_devices
  USING (user_sub = NULLIF(current_setting('app.user_sub', true), ''))
  WITH CHECK (user_sub = NULLIF(current_setting('app.user_sub', true), ''));

GRANT SELECT, INSERT, UPDATE, DELETE ON trusted_devices TO papa_app;

COMMIT;
