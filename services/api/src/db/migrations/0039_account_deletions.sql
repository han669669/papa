-- Account data follows the sign-in, like MFA. A pending row survives a failed
-- Cognito call. Keep the completed marker until the last access token expires.
BEGIN;

CREATE TABLE IF NOT EXISTS account_deletions (
  user_sub text PRIMARY KEY,
  requested_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
ALTER TABLE account_deletions ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_deletions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS account_deletions_self ON account_deletions;
CREATE POLICY account_deletions_self ON account_deletions
  USING (user_sub = NULLIF(current_setting('app.user_sub', true), ''))
  WITH CHECK (user_sub = NULLIF(current_setting('app.user_sub', true), ''));
DROP POLICY IF EXISTS account_deletions_daily ON account_deletions;
CREATE POLICY account_deletions_daily ON account_deletions FOR SELECT
  USING (current_setting('app.account_purge', true) = 'on'
    AND (completed_at IS NULL OR completed_at < now() - interval '1 day'));
DROP POLICY IF EXISTS account_deletions_expired ON account_deletions;
CREATE POLICY account_deletions_expired ON account_deletions FOR DELETE
  USING (current_setting('app.account_purge', true) = 'on' AND completed_at < now() - interval '1 day');
GRANT SELECT, INSERT, UPDATE, DELETE ON account_deletions TO papa_app;

COMMIT;
