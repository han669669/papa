-- Papa. additive migration: campaigns, and the campaign a brief belongs to, with FORCE RLS.
-- Prerequisite: rls-init.sql and 0002_phase3_creatives.sql must be applied first.
-- Transactional and idempotent. It replaces only its own policy on campaigns.

BEGIN;

CREATE TABLE IF NOT EXISTS campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  brand_id uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES brand_products(id) ON DELETE CASCADE,
  name text NOT NULL,
  target_market text NOT NULL CHECK (target_market IN ('US', 'GB', 'AU', 'SG', 'other')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_campaigns_org_brand ON campaigns (org_id, brand_id);

ALTER TABLE campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaigns FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS campaigns_tenant_isolation ON campaigns;
CREATE POLICY campaigns_tenant_isolation ON campaigns
  USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON campaigns TO papa_app;

-- A brief made before campaigns existed has none. Deleting a campaign is not offered; the link clears if a row goes.
ALTER TABLE creative_batches ADD COLUMN IF NOT EXISTS campaign_id uuid REFERENCES campaigns(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_creative_batches_campaign ON creative_batches (campaign_id) WHERE campaign_id IS NOT NULL;

COMMIT;
