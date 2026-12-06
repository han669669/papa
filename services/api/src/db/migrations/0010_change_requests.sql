-- Papa. additive migration: change requests on an ad, with FORCE RLS.
-- Prerequisite: rls-init.sql and 0002_phase3_creatives.sql must be applied first.
-- Transactional and idempotent. It replaces only its own policy on change_requests.

BEGIN;

-- The link to the ad carries org_id, so a change request cannot point at an ad of another workspace.
CREATE UNIQUE INDEX IF NOT EXISTS uq_creatives_org_id_id ON creatives (org_id, id);

CREATE TABLE IF NOT EXISTS change_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  creative_id uuid NOT NULL,
  category text NOT NULL CHECK (category IN (
    'composition', 'lighting', 'colour', 'product_accuracy', 'typography', 'headline', 'brand_fit', 'creative_direction'
  )),
  note text,
  -- The image the person saw when they asked. Null when the ad had no image yet.
  media_key text,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'dismissed')),
  -- Who asked: a person or an AI of the workspace (actor is their id), or a client by review link (actor is the link name).
  source text NOT NULL CHECK (source IN ('workspace', 'review_link')),
  actor text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by text,
  FOREIGN KEY (org_id, creative_id) REFERENCES creatives (org_id, id) ON DELETE CASCADE
);

ALTER TABLE change_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE change_requests FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS change_requests_tenant_isolation ON change_requests;
CREATE POLICY change_requests_tenant_isolation ON change_requests
  USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON change_requests TO papa_app;

CREATE INDEX IF NOT EXISTS idx_change_requests_creative ON change_requests (org_id, creative_id, created_at DESC);

COMMIT;
