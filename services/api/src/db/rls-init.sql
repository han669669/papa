-- Phase 2 Aurora PostgreSQL 17 Row-Level Security schema.
-- Runs atomically in a single transaction; never drops existing active policies.

BEGIN;

CREATE TABLE IF NOT EXISTS organisations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  plan_tier text NOT NULL DEFAULT 'byok',
  status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS org_memberships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  user_sub text NOT NULL,
  email text NOT NULL,
  role text NOT NULL DEFAULT 'member',
  status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, user_sub)
);

CREATE TABLE IF NOT EXISTS brands (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  name text NOT NULL,
  slug text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS brand_products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  brand_id uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  name text NOT NULL,
  slug text NOT NULL,
  product_url text,
  summary text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS brand_facts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  brand_id uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  product_id uuid REFERENCES brand_products(id) ON DELETE SET NULL,
  claim text NOT NULL,
  source_url text,
  source_quote text,
  verified boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS provider_credentials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  provider text NOT NULL,
  encrypted_key_b64 text NOT NULL,
  encrypted_data_key_b64 text NOT NULL,
  iv_b64 text NOT NULL,
  auth_tag_b64 text NOT NULL,
  key_hint text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, provider)
);

CREATE TABLE IF NOT EXISTS agent_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  client_id_url text NOT NULL,
  scope_mode text NOT NULL DEFAULT 'owner_equivalent',
  status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);

CREATE TABLE IF NOT EXISTS audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  action text NOT NULL,
  target_type text NOT NULL,
  target_id text NOT NULL,
  outcome text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_org_memberships_org_id ON org_memberships (org_id);
CREATE INDEX IF NOT EXISTS idx_org_memberships_user_sub ON org_memberships (user_sub);
CREATE INDEX IF NOT EXISTS idx_brands_org_id ON brands (org_id);
CREATE INDEX IF NOT EXISTS idx_brand_products_org_id ON brand_products (org_id);
CREATE INDEX IF NOT EXISTS idx_brand_products_brand_id ON brand_products (brand_id);
CREATE INDEX IF NOT EXISTS idx_brand_facts_org_id ON brand_facts (org_id);
CREATE INDEX IF NOT EXISTS idx_brand_facts_brand_id ON brand_facts (brand_id);
CREATE INDEX IF NOT EXISTS idx_provider_credentials_org_id ON provider_credentials (org_id);
CREATE INDEX IF NOT EXISTS idx_agent_grants_org_id ON agent_grants (org_id);
CREATE INDEX IF NOT EXISTS idx_audit_events_org_id ON audit_events (org_id);

ALTER TABLE organisations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organisations FORCE ROW LEVEL SECURITY;

ALTER TABLE org_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE org_memberships FORCE ROW LEVEL SECURITY;

ALTER TABLE brands ENABLE ROW LEVEL SECURITY;
ALTER TABLE brands FORCE ROW LEVEL SECURITY;

ALTER TABLE brand_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE brand_products FORCE ROW LEVEL SECURITY;

ALTER TABLE brand_facts ENABLE ROW LEVEL SECURITY;
ALTER TABLE brand_facts FORCE ROW LEVEL SECURITY;

ALTER TABLE provider_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE provider_credentials FORCE ROW LEVEL SECURITY;

ALTER TABLE agent_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_grants FORCE ROW LEVEL SECURITY;

ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_events FORCE ROW LEVEL SECURITY;

ALTER TABLE organisations ALTER COLUMN plan_tier SET DEFAULT 'byok';

DO $$
DECLARE
  tbl text;
  pol text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = current_schema() AND tablename = 'organisations' AND policyname = 'organisations_tenant_isolation'
  ) THEN
    CREATE POLICY organisations_tenant_isolation ON organisations
      USING (
        id = NULLIF(current_setting('app.org_id', true), '')::uuid
        OR EXISTS (
          SELECT 1 FROM org_memberships m
          WHERE m.org_id = organisations.id
            AND m.user_sub = NULLIF(current_setting('app.user_sub', true), '')
            AND m.status = 'active'
        )
      )
      WITH CHECK (id = NULLIF(current_setting('app.org_id', true), '')::uuid);
  ELSE
    ALTER POLICY organisations_tenant_isolation ON organisations
      USING (
        id = NULLIF(current_setting('app.org_id', true), '')::uuid
        OR EXISTS (
          SELECT 1 FROM org_memberships m
          WHERE m.org_id = organisations.id
            AND m.user_sub = NULLIF(current_setting('app.user_sub', true), '')
            AND m.status = 'active'
        )
      )
      WITH CHECK (id = NULLIF(current_setting('app.org_id', true), '')::uuid);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = current_schema() AND tablename = 'org_memberships' AND policyname = 'org_memberships_tenant_isolation'
  ) THEN
    CREATE POLICY org_memberships_tenant_isolation ON org_memberships
      USING (
        org_id = NULLIF(current_setting('app.org_id', true), '')::uuid
        OR user_sub = NULLIF(current_setting('app.user_sub', true), '')
      )
      WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid);
  END IF;

  FOREACH tbl IN ARRAY ARRAY[
    'brands',
    'brand_products',
    'brand_facts',
    'provider_credentials',
    'agent_grants',
    'audit_events'
  ]
  LOOP
    pol := tbl || '_tenant_isolation';
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = current_schema() AND tablename = tbl AND policyname = pol
    ) THEN
      EXECUTE format(
        'CREATE POLICY %I ON %I USING (org_id = NULLIF(current_setting(''app.org_id'', true), '''')::uuid) WITH CHECK (org_id = NULLIF(current_setting(''app.org_id'', true), '''')::uuid)',
        pol,
        tbl
      );
    END IF;
  END LOOP;
END $$;

COMMIT;
