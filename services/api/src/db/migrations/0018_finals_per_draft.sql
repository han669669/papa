-- Papa. additive migration: a final belongs to the draft it was made from.
-- Prerequisite: the papa_app role exists, and rls-init.sql and migrations 0002 to 0017 are applied.
-- Transactional and idempotent.
--
-- Before, a brief held one final. Now each draft has its own finals: one for each image of the draft
-- that a person approved and made final.
--   source_draft_id   the draft. No foreign key: when the draft is removed for good, the final still
--                     names it, so the final is known to have lost its draft. The store sets it, inside
--                     one workspace.
--   source_round      the refinement round of the draft at that moment. The newest final of a draft has
--                     the highest round.
--   source_media_key  the image of the draft at that moment. A final is made (again) only while its
--                     draft still shows this image.

BEGIN;

ALTER TABLE creatives
  ADD COLUMN IF NOT EXISTS source_draft_id uuid,
  ADD COLUMN IF NOT EXISTS source_round integer,
  ADD COLUMN IF NOT EXISTS source_media_key text;

-- A draft had one refinement round. Now it has one more each time its image is made final, so the count
-- has no fixed top.
ALTER TABLE creatives DROP CONSTRAINT IF EXISTS creatives_refinement_round_check;
ALTER TABLE creatives ADD CONSTRAINT creatives_refinement_round_check CHECK (refinement_round >= 0);

-- Finals made before this migration: a brief had one draft, so that draft is the source.
-- The two times come from two clocks (the API and the database), so 5 seconds are allowed between them.
-- A draft not touched since its final still shows the approved image: the final gets its round and image.
-- A draft touched since then may show another image: the final gets round 0 and no image, so it keeps
-- the image it has and is never made again from an image nobody approved.
-- The update runs as the table owner across all workspaces, so the row rules are lifted for it.
ALTER TABLE creatives NO FORCE ROW LEVEL SECURITY;

UPDATE creatives f
   SET source_draft_id = d.id,
       source_round = CASE WHEN d.updated_at <= f.created_at + interval '5 seconds' THEN d.refinement_round ELSE 0 END,
       source_media_key = CASE WHEN d.updated_at <= f.created_at + interval '5 seconds' THEN d.media_key END
  FROM (
    SELECT DISTINCT ON (org_id, batch_id) id, org_id, batch_id, refinement_round, media_key, updated_at
      FROM creatives
     WHERE stage = 'draft'
     ORDER BY org_id, batch_id, created_at, id
  ) d
 WHERE f.stage = 'final'
   AND f.source_draft_id IS NULL
   AND d.org_id = f.org_id
   AND d.batch_id = f.batch_id;

ALTER TABLE creatives FORCE ROW LEVEL SECURITY;

DROP INDEX IF EXISTS idx_creatives_one_final_per_batch;

-- One final for each image of a draft that was made final. A deleted final does not count.
CREATE UNIQUE INDEX IF NOT EXISTS idx_creatives_one_final_per_draft_round
  ON creatives (org_id, source_draft_id, source_round)
  WHERE stage = 'final' AND bin_id IS NULL;

COMMIT;
