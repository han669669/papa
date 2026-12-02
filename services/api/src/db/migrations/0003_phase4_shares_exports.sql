-- Papa. Phase 4 additive migration: revocable share_links and export_requests with FORCE RLS.
-- Prerequisite: rls-init.sql and 0002_phase3_creatives.sql must be applied first.
-- Transactional and idempotent. Never drops existing policies.

BEGIN;

CREATE TABLE IF NOT EXISTS share_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  batch_id uuid NOT NULL REFERENCES creative_batches(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  label text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);

CREATE TABLE IF NOT EXISTS export_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  scope text NOT NULL,
  batch_id uuid REFERENCES creative_batches(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'completed',
  artifact_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_share_links_org_id ON share_links (org_id);
CREATE INDEX IF NOT EXISTS idx_share_links_org_batch ON share_links (org_id, batch_id);
CREATE INDEX IF NOT EXISTS idx_share_links_batch_id ON share_links (batch_id);
CREATE INDEX IF NOT EXISTS idx_export_requests_org_id ON export_requests (org_id);
CREATE INDEX IF NOT EXISTS idx_export_requests_batch_id ON export_requests (batch_id);

ALTER TABLE share_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE share_links FORCE ROW LEVEL SECURITY;
ALTER TABLE export_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE export_requests FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = current_schema() AND tablename = 'share_links' AND policyname = 'share_links_tenant_isolation'
  ) THEN
    CREATE POLICY share_links_tenant_isolation ON share_links
      USING (
        org_id = NULLIF(current_setting('app.org_id', true), '')::uuid
        OR (
          NULLIF(current_setting('app.share_token_hash', true), '') IS NOT NULL
          AND token_hash = current_setting('app.share_token_hash', true)
          AND status = 'active'
          AND expires_at > now()
        )
      )
      WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = current_schema() AND tablename = 'export_requests' AND policyname = 'export_requests_tenant_isolation'
  ) THEN
    CREATE POLICY export_requests_tenant_isolation ON export_requests
      USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid)
      WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid);
  END IF;
END
$$;

COMMIT;
