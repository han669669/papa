-- Papa. additive migration: one-time recovery codes for a person who has lost the authenticator app.
-- Prerequisite: the papa_app role exists (the migration function makes it before any file runs) and
-- rls-init.sql is applied.
-- Transactional and idempotent. These rows belong to a person, not to a workspace, so the policies read
-- app.user_sub and app.recovery_email_hash, not app.org_id.

BEGIN;

-- Only the hash of a code is kept. A used code keeps its row, so it cannot be used again.
CREATE TABLE IF NOT EXISTS mfa_recovery_codes (
  user_sub text NOT NULL,
  code_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  used_at timestamptz,
  PRIMARY KEY (user_sub, code_hash)
);

ALTER TABLE mfa_recovery_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE mfa_recovery_codes FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS mfa_recovery_codes_owner ON mfa_recovery_codes;
CREATE POLICY mfa_recovery_codes_owner ON mfa_recovery_codes
  USING (user_sub = NULLIF(current_setting('app.user_sub', true), ''))
  WITH CHECK (user_sub = NULLIF(current_setting('app.user_sub', true), ''));

GRANT SELECT, INSERT, UPDATE, DELETE ON mfa_recovery_codes TO papa_app;

-- One row per try of the "lost your phone" form, by the hash of the address typed. Limits guesses.
CREATE TABLE IF NOT EXISTS mfa_recovery_attempts (
  email_hash text NOT NULL,
  attempted_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_mfa_recovery_attempts ON mfa_recovery_attempts (email_hash, attempted_at);

ALTER TABLE mfa_recovery_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE mfa_recovery_attempts FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS mfa_recovery_attempts_by_hash ON mfa_recovery_attempts;
CREATE POLICY mfa_recovery_attempts_by_hash ON mfa_recovery_attempts
  USING (email_hash = NULLIF(current_setting('app.recovery_email_hash', true), ''))
  WITH CHECK (email_hash = NULLIF(current_setting('app.recovery_email_hash', true), ''));

-- A try older than the one-hour window limits nothing. Any request may delete it, so the table stays small.
-- PostgreSQL deletes only a row the request can also read, so the old try needs both rules.
DROP POLICY IF EXISTS mfa_recovery_attempts_purge ON mfa_recovery_attempts;
CREATE POLICY mfa_recovery_attempts_purge ON mfa_recovery_attempts
  FOR DELETE USING (attempted_at < now() - interval '1 hour');
DROP POLICY IF EXISTS mfa_recovery_attempts_purge_read ON mfa_recovery_attempts;
CREATE POLICY mfa_recovery_attempts_purge_read ON mfa_recovery_attempts
  FOR SELECT USING (attempted_at < now() - interval '1 hour');

CREATE INDEX IF NOT EXISTS idx_mfa_recovery_attempts_at ON mfa_recovery_attempts (attempted_at);

GRANT SELECT, INSERT, DELETE ON mfa_recovery_attempts TO papa_app;

COMMIT;
