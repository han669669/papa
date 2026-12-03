-- Phase 10: Visual reference library (with product-lock metadata) and transactional search outbox.
-- Prerequisites:
--   1. Base RLS schema and papa_app role applied (services/api/src/db/rls-init.sql)
--   2. Prior migrations applied (0001_phase2_core.sql, 0002_phase3_creative.sql, 0003_phase4_shares_exports.sql)
-- Apply this migration before deploying Phase 10 API/worker code.
-- Every tenant-owned table enforces FORCE ROW LEVEL SECURITY via app.org_id.

CREATE TABLE IF NOT EXISTS visual_references (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  brand_id UUID NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  product_id UUID REFERENCES brand_products(id) ON DELETE SET NULL,
  kind TEXT NOT NULL DEFAULT 'product_lock'
    CHECK (kind IN ('product_lock', 'packaging', 'logo', 'lifestyle', 'other')),
  label TEXT NOT NULL,
  media_key TEXT NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'image/png',
  width INTEGER,
  height INTEGER,
  aspect_ratio TEXT,
  status TEXT NOT NULL DEFAULT 'pending_upload'
    CHECK (status IN ('pending_upload', 'verified', 'rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_visual_references_org_brand
  ON visual_references (org_id, brand_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_visual_references_org_product
  ON visual_references (org_id, product_id, kind, status)
  WHERE product_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_visual_references_org_status
  ON visual_references (org_id, status);

ALTER TABLE visual_references ENABLE ROW LEVEL SECURITY;
ALTER TABLE visual_references FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS papa_org_isolation ON visual_references;
CREATE POLICY papa_org_isolation ON visual_references
  USING (org_id = current_setting('app.org_id', true)::uuid)
  WITH CHECK (org_id = current_setting('app.org_id', true)::uuid);

-- Transactional outbox for tenant-aware OpenSearch Serverless NextGen indexing.
-- Payloads are privacy-minimised metadata only: never store raw files or credentials.
CREATE TABLE IF NOT EXISTS search_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL
    CHECK (entity_type IN ('brand', 'product', 'fact', 'visual_reference', 'creative')),
  entity_id UUID NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('upsert', 'delete')),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'indexed', 'failed', 'dead_letter')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_search_outbox_pending
  ON search_outbox (org_id, status, created_at ASC);

ALTER TABLE search_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE search_outbox FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS papa_org_isolation ON search_outbox;
CREATE POLICY papa_org_isolation ON search_outbox
  USING (org_id = current_setting('app.org_id', true)::uuid)
  WITH CHECK (org_id = current_setting('app.org_id', true)::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON visual_references, search_outbox TO papa_app;
