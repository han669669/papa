-- Papa. additive migration: short-lived, single-use links for adding a BYOK provider key via web Settings.
-- Prerequisite: rls-init.sql (creates organisations and the papa_app role) must be applied first.
-- Transactional and idempotent.

BEGIN;

CREATE TABLE IF NOT EXISTS key_setup_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('fal', 'parallel')),
  issued_by_sub text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_key_setup_links_org_created ON key_setup_links (org_id, created_at DESC);

ALTER TABLE key_setup_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE key_setup_links FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS key_setup_links_tenant_isolation ON key_setup_links;
CREATE POLICY key_setup_links_tenant_isolation ON key_setup_links
  USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid);

-- Read-only lookup by token hash so a signed-in Owner or Admin opening the link can resolve its workspace
-- before switching to that org. Mutations still require app.org_id under the tenant policy above.
DROP POLICY IF EXISTS key_setup_links_token_read ON key_setup_links;
CREATE POLICY key_setup_links_token_read ON key_setup_links
  FOR SELECT
  USING (
    NULLIF(current_setting('app.key_setup_token_hash', true), '') IS NOT NULL
    AND token_hash = current_setting('app.key_setup_token_hash', true)
  );

GRANT SELECT, INSERT, UPDATE, DELETE ON key_setup_links TO papa_app;

COMMIT;
