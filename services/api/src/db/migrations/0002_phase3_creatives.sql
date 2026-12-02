-- Papa. Phase 3 additive migration: creative_batches, creatives, and jobs with FORCE RLS.
-- Prerequisite: services/api/src/db/rls-init.sql (Phase 1/2 schema: organisations, brands, brand_products)
-- must be applied before running this migration.
-- Transactional and idempotent. Never drops existing policies.

BEGIN;

CREATE TABLE IF NOT EXISTS creative_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  brand_id uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES brand_products(id) ON DELETE CASCADE,
  treatment text NOT NULL CHECK (treatment IN ('wild', 'headline')),
  title text NOT NULL,
  headline text,
  subline text,
  prompt text NOT NULL,
  verified_fact_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  production_state text NOT NULL DEFAULT 'validated',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS creatives (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  batch_id uuid NOT NULL REFERENCES creative_batches(id) ON DELETE CASCADE,
  stage text NOT NULL DEFAULT 'draft' CHECK (stage IN ('draft', 'final')),
  treatment text NOT NULL CHECK (treatment IN ('wild', 'headline')),
  width text NOT NULL,
  height text NOT NULL,
  media_key text,
  production_state text NOT NULL DEFAULT 'review_ready',
  approval_state text NOT NULL DEFAULT 'pending',
  approval_note text,
  qa_status text NOT NULL DEFAULT 'pending',
  qa_defects jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  kind text NOT NULL,
  target_id uuid NOT NULL,
  idempotency_key text NOT NULL,
  status text NOT NULL DEFAULT 'queued',
  result jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_creative_batches_org_id ON creative_batches (org_id);
CREATE INDEX IF NOT EXISTS idx_creative_batches_org_brand ON creative_batches (org_id, brand_id);
CREATE INDEX IF NOT EXISTS idx_creatives_org_id ON creatives (org_id);
CREATE INDEX IF NOT EXISTS idx_creatives_org_batch ON creatives (org_id, batch_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_creatives_one_final_per_batch ON creatives (org_id, batch_id) WHERE stage = 'final';
CREATE INDEX IF NOT EXISTS idx_jobs_org_id ON jobs (org_id);
CREATE INDEX IF NOT EXISTS idx_jobs_org_target ON jobs (org_id, target_id);

ALTER TABLE creative_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE creative_batches FORCE ROW LEVEL SECURITY;

ALTER TABLE creatives ENABLE ROW LEVEL SECURITY;
ALTER TABLE creatives FORCE ROW LEVEL SECURITY;

ALTER TABLE jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE jobs FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  tbl text;
  pol text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['creative_batches', 'creatives', 'jobs'] LOOP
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
END
$$;

COMMIT;
