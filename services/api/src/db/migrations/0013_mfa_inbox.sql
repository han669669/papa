-- Papa. additive migration: a code from the person's inbox before recovery codes are made, and the
-- "This was not me" link that switches an authenticator app off.
-- Prerequisite: the papa_app role exists and rls-init.sql is applied.
-- Transactional and idempotent. These rows belong to a person, not to a workspace, so the policies read
-- app.user_sub, not app.org_id.

BEGIN;

-- One open code per person. Only its hash is kept. `sends` counts the codes sent since `window_start`.
CREATE TABLE IF NOT EXISTS mfa_inbox_codes (
  user_sub text PRIMARY KEY,
  code_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  tries integer NOT NULL DEFAULT 0,
  used boolean NOT NULL DEFAULT false,
  sends integer NOT NULL DEFAULT 1,
  window_start timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE mfa_inbox_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE mfa_inbox_codes FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS mfa_inbox_codes_owner ON mfa_inbox_codes;
CREATE POLICY mfa_inbox_codes_owner ON mfa_inbox_codes
  USING (user_sub = NULLIF(current_setting('app.user_sub', true), ''))
  WITH CHECK (user_sub = NULLIF(current_setting('app.user_sub', true), ''));

GRANT SELECT, INSERT, UPDATE, DELETE ON mfa_inbox_codes TO papa_app;

-- Only the hash of a link is kept. A link ends when it is used, when a recovery code is used, or at `expires_at`.
CREATE TABLE IF NOT EXISTS mfa_undo_links (
  user_sub text NOT NULL,
  token_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Set while one request works through the link, so two at one moment do not both run.
  claimed_at timestamptz,
  PRIMARY KEY (user_sub, token_hash)
);

ALTER TABLE mfa_undo_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE mfa_undo_links FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS mfa_undo_links_owner ON mfa_undo_links;
CREATE POLICY mfa_undo_links_owner ON mfa_undo_links
  USING (user_sub = NULLIF(current_setting('app.user_sub', true), ''))
  WITH CHECK (user_sub = NULLIF(current_setting('app.user_sub', true), ''));

GRANT SELECT, INSERT, UPDATE, DELETE ON mfa_undo_links TO papa_app;

COMMIT;
