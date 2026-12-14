-- Keep the workspace on every reference, including rows hidden by the bin.
-- PostgreSQL 15+ can clear just the nullable column of a composite key.
BEGIN;
SET LOCAL search_path = pg_catalog, public;

-- A unique constraint also has a pg_index entry. Reuse an eligible index
-- even if the original installation gave it a different name.
-- Memberships use the existing (org_id, user_sub) key for brand assignments.
DO $$
DECLARE
  parent text;
BEGIN
  FOREACH parent IN ARRAY ARRAY[
    'brands', 'brand_products', 'campaigns', 'creative_batches', 'creatives'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_index i
      JOIN pg_attribute tenant ON tenant.attrelid = i.indrelid AND tenant.attname = 'org_id'
      JOIN pg_attribute keycol ON keycol.attrelid = i.indrelid AND keycol.attname = 'id'
      WHERE i.indrelid = parent::regclass
        AND i.indisunique AND i.indisvalid AND i.indimmediate AND i.indpred IS NULL
        AND i.indnkeyatts = 2 AND i.indkey[0] = tenant.attnum AND i.indkey[1] = keycol.attnum
    ) THEN
      EXECUTE format('CREATE UNIQUE INDEX %I ON %I (org_id, id)', 'uq_' || parent || '_org_id_id', parent);
    END IF;
  END LOOP;
END $$;

-- Match each old key by both tables and both columns, never by its generated name.
-- The longer campaign keys from 0009 enforce additional rules and stay in place.
DO $$
DECLARE
  link record;
  old_name text;
  new_name text;
  delete_action text;
BEGIN
  FOR link IN SELECT * FROM (VALUES
    ('brand_products',   'brand_id',   'brands',           false),
    ('brand_facts',      'brand_id',   'brands',           false),
    ('brand_facts',      'product_id', 'brand_products',   true),
    ('creative_batches', 'brand_id',   'brands',           false),
    ('creative_batches', 'product_id', 'brand_products',   false),
    ('creatives',        'batch_id',   'creative_batches', false),
    ('share_links',      'batch_id',   'creative_batches', false),
    ('export_requests',  'batch_id',   'creative_batches', true),
    ('visual_references', 'brand_id',   'brands',           false),
    ('visual_references', 'product_id', 'brand_products',   true)
  ) AS links(child, col, parent, clear_column)
  LOOP
    FOR old_name IN
      SELECT fk.conname FROM pg_constraint fk
      JOIN pg_attribute src ON src.attrelid = fk.conrelid AND src.attname = link.col
      JOIN pg_attribute dst ON dst.attrelid = fk.confrelid AND dst.attname = 'id'
      WHERE fk.contype = 'f' AND fk.conrelid = link.child::regclass AND fk.confrelid = link.parent::regclass
        AND fk.conkey = ARRAY[src.attnum] AND fk.confkey = ARRAY[dst.attnum]
    LOOP
      EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', link.child, old_name);
    END LOOP;

    -- Reuse a validated equivalent FK. A name collision with any other
    -- definition must fail the transaction rather than leave a missing key.
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint fk
      JOIN pg_attribute src ON src.attrelid = fk.conrelid AND src.attname = link.col
      JOIN pg_attribute dst ON dst.attrelid = fk.confrelid AND dst.attname = 'id'
      JOIN pg_attribute child_org ON child_org.attrelid = fk.conrelid AND child_org.attname = 'org_id'
      JOIN pg_attribute parent_org ON parent_org.attrelid = fk.confrelid AND parent_org.attname = 'org_id'
      WHERE fk.contype = 'f' AND fk.convalidated
        AND fk.conrelid = link.child::regclass AND fk.confrelid = link.parent::regclass
        AND fk.conkey = ARRAY[child_org.attnum, src.attnum]
        AND fk.confkey = ARRAY[parent_org.attnum, dst.attnum]
        AND CASE WHEN link.clear_column
          THEN fk.confdeltype = 'n' AND fk.confdelsetcols = ARRAY[src.attnum]
          ELSE fk.confdeltype = 'c' END
    ) THEN
      new_name := link.child || '_org_' || link.col || '_fk';
      delete_action := CASE WHEN link.clear_column THEN format('SET NULL (%I)', link.col) ELSE 'CASCADE' END;
      EXECUTE format(
        'ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (org_id, %I) REFERENCES %I (org_id, id) ON DELETE %s',
        link.child, new_name, link.col, link.parent, delete_action
      );
    END IF;
  END LOOP;
END $$;

-- Discovery is a read. The old FOR ALL exceptions also applied to DELETE.
ALTER POLICY organisations_tenant_isolation ON organisations
  USING (id = NULLIF(current_setting('app.org_id', true), '')::uuid);
DROP POLICY IF EXISTS organisations_member_read ON organisations;
CREATE POLICY organisations_member_read ON organisations FOR SELECT USING (
  NULLIF(current_setting('app.org_id', true), '') IS NULL AND EXISTS (
    SELECT 1 FROM org_memberships m WHERE m.org_id = organisations.id
      AND m.user_sub = NULLIF(current_setting('app.user_sub', true), '') AND m.status = 'active'
  )
);

ALTER POLICY org_memberships_tenant_isolation ON org_memberships
  USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid);
DROP POLICY IF EXISTS org_memberships_self_read ON org_memberships;
CREATE POLICY org_memberships_self_read ON org_memberships FOR SELECT USING (
  NULLIF(current_setting('app.org_id', true), '') IS NULL
  AND user_sub = NULLIF(current_setting('app.user_sub', true), '')
);

ALTER POLICY share_links_tenant_isolation ON share_links
  USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid);
DROP POLICY IF EXISTS share_links_token_read ON share_links;
CREATE POLICY share_links_token_read ON share_links FOR SELECT USING (
  NULLIF(current_setting('app.org_id', true), '') IS NULL
  AND token_hash = NULLIF(current_setting('app.share_token_hash', true), '')
  AND status = 'active' AND expires_at > now()
);

-- A transaction-local setting can revert to an empty string on a pooled connection.
ALTER POLICY papa_org_isolation ON visual_references
  USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid);
ALTER POLICY papa_org_isolation ON search_outbox
  USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid);

-- The original bootstrap granted access outside the SQL files. A fresh database
-- must also work without extra grants from the test harness.
GRANT SELECT, INSERT, UPDATE, DELETE ON organisations, org_memberships, brands, brand_products,
  brand_facts, provider_credentials, agent_grants, creative_batches, creatives, jobs,
  share_links, export_requests TO papa_app;
GRANT SELECT, INSERT, DELETE ON audit_events TO papa_app;

COMMIT;
