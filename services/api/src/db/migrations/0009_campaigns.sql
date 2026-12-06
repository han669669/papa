-- Papa. additive migration: campaigns, and the campaign a brief belongs to, with FORCE RLS.
-- Prerequisite: rls-init.sql and 0002_phase3_creatives.sql must be applied first.
-- Transactional and idempotent. It replaces only its own policy on campaigns.

BEGIN;

-- The database itself keeps a campaign, its brand, its product and its briefs in one workspace: each link below
-- carries org_id, so a row cannot point at a row of another workspace even if a check in the code is missed.
CREATE UNIQUE INDEX IF NOT EXISTS uq_brands_org_id_id ON brands (org_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_brand_products_org_brand_id ON brand_products (org_id, brand_id, id);

CREATE TABLE IF NOT EXISTS campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  brand_id uuid NOT NULL,
  product_id uuid NOT NULL,
  name text NOT NULL,
  target_market text NOT NULL CHECK (target_market IN ('US', 'GB', 'AU', 'SG', 'other')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, brand_id, product_id, id),
  FOREIGN KEY (org_id, brand_id) REFERENCES brands (org_id, id) ON DELETE CASCADE,
  -- The product is a product of that brand, in that workspace.
  FOREIGN KEY (org_id, brand_id, product_id) REFERENCES brand_products (org_id, brand_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_campaigns_org_brand ON campaigns (org_id, brand_id);

ALTER TABLE campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaigns FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS campaigns_tenant_isolation ON campaigns;
CREATE POLICY campaigns_tenant_isolation ON campaigns
  USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON campaigns TO papa_app;

-- A brief made before campaigns existed has none. A campaign is archived, never deleted alone: it goes only with its
-- product, its brand or its workspace, and its briefs go in the same statement.
ALTER TABLE creative_batches ADD COLUMN IF NOT EXISTS campaign_id uuid;
DO $$
BEGIN
  -- A brief sits only in a campaign of its own workspace, brand and product. A brief with no campaign is not checked.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'creative_batches_campaign_same_product_fk') THEN
    ALTER TABLE creative_batches
      ADD CONSTRAINT creative_batches_campaign_same_product_fk
      FOREIGN KEY (org_id, brand_id, product_id, campaign_id) REFERENCES campaigns (org_id, brand_id, product_id, id);
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_creative_batches_campaign ON creative_batches (org_id, campaign_id) WHERE campaign_id IS NOT NULL;

COMMIT;
