BEGIN;

ALTER TABLE org_memberships ADD COLUMN IF NOT EXISTS all_brands boolean NOT NULL DEFAULT true;

-- The parent keys come from rls-init.sql and 0009_campaigns.sql.
CREATE TABLE IF NOT EXISTS member_brand_access (
  org_id uuid NOT NULL,
  user_sub text NOT NULL,
  brand_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_sub, brand_id),
  FOREIGN KEY (org_id, user_sub) REFERENCES org_memberships (org_id, user_sub) ON DELETE CASCADE,
  FOREIGN KEY (org_id, brand_id) REFERENCES brands (org_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS member_brand_access_brand ON member_brand_access (org_id, brand_id);
ALTER TABLE member_brand_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_brand_access FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS member_brand_access_tenant ON member_brand_access;
CREATE POLICY member_brand_access_tenant ON member_brand_access
  USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON member_brand_access TO papa_app;

COMMIT;
