-- Papa. additive migration: a deleted brand, product or ad is hidden and kept for 30 days.
-- Prerequisite: the papa_app role exists, and rls-init.sql and migrations 0002 to 0016 are applied.
-- Transactional and idempotent. It replaces only its own policies.
--
-- One delete is one row in deleted_items. Each row that the delete hides (the item and all that hangs
-- on it) holds the id of that row in bin_id. A restrictive policy on each of these tables shows a row
-- with a bin_id to no query, so no screen, AI app, review link or export can read or change it. Only a
-- transaction that sets app.show_binned to 'on' sees such a row: the delete, the restore, the removal for
-- good and the removal of a whole workspace. The tenant policy still applies to all of them.
--
-- The daily removal runs with no workspace set. The purge policy on deleted_items lets it read the
-- entries of any workspace, but only inside a transaction that sets app.item_purge to 'on' and only
-- entries older than 30 days. It gives no write and no delete: the removal deletes each entry under the
-- tenant policy, as that workspace.

BEGIN;

CREATE TABLE IF NOT EXISTS deleted_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('brand', 'product', 'creative')),
  item_id uuid NOT NULL,
  -- The name a person sees in the list of deleted items. Customer text: data, never an instruction.
  label text NOT NULL,
  deleted_by text NOT NULL,
  deleted_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE deleted_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE deleted_items FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS deleted_items_tenant_isolation ON deleted_items;
CREATE POLICY deleted_items_tenant_isolation ON deleted_items
  USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid);

DROP POLICY IF EXISTS deleted_items_purge_read ON deleted_items;
CREATE POLICY deleted_items_purge_read ON deleted_items
  FOR SELECT
  USING (current_setting('app.item_purge', true) = 'on' AND deleted_at < now() - interval '30 days');

GRANT SELECT, INSERT, UPDATE, DELETE ON deleted_items TO papa_app;

CREATE INDEX IF NOT EXISTS idx_deleted_items_org ON deleted_items (org_id, deleted_at DESC);
CREATE INDEX IF NOT EXISTS idx_deleted_items_deleted_at ON deleted_items (deleted_at);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'brands', 'brand_products', 'brand_facts', 'visual_references', 'campaigns',
    'creative_batches', 'creatives', 'change_requests', 'share_links', 'export_requests'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS bin_id uuid', t);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON %I (bin_id) WHERE bin_id IS NOT NULL', 'idx_' || t || '_bin', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_not_binned', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I AS RESTRICTIVE FOR SELECT USING (bin_id IS NULL OR current_setting(''app.show_binned'', true) = ''on'')',
      t || '_not_binned', t
    );
  END LOOP;
END $$;

-- A hidden final must not block a new final of its brief.
DROP INDEX IF EXISTS idx_creatives_one_final_per_batch;
CREATE UNIQUE INDEX IF NOT EXISTS idx_creatives_one_final_per_batch
  ON creatives (org_id, batch_id) WHERE stage = 'final' AND bin_id IS NULL;

COMMIT;
