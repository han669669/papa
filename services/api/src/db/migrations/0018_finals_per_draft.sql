-- Papa. additive migration: a final belongs to the draft it was made from.
-- Prerequisite: the papa_app role exists, and rls-init.sql and migrations 0002 to 0017 are applied.
-- Transactional and idempotent.
--
-- Before, a brief held one final. Now each draft has its own finals: one for each image of the draft
-- that a person approved and made final. source_round is the refinement round of the draft at that
-- moment, so a draft that is changed after its final gets a second final and the first one stays.
-- The newest final of a draft is the one with the highest source_round.

BEGIN;

ALTER TABLE creatives
  ADD COLUMN IF NOT EXISTS source_draft_id uuid REFERENCES creatives(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS source_round integer;

-- A final made before this migration: its draft is the oldest draft of its brief (a brief held one).
-- The table owner runs this. Row security is forced on the owner too, so it is lifted for this one
-- statement and forced again in the same transaction; no other session sees the table in between.
ALTER TABLE creatives NO FORCE ROW LEVEL SECURITY;
UPDATE creatives f
   SET source_draft_id = d.id,
       source_round = d.refinement_round
  FROM (
    SELECT DISTINCT ON (org_id, batch_id) id, org_id, batch_id, refinement_round
      FROM creatives
     WHERE stage = 'draft'
     ORDER BY org_id, batch_id, created_at, id
  ) d
 WHERE f.stage = 'final'
   AND f.source_draft_id IS NULL
   AND d.org_id = f.org_id
   AND d.batch_id = f.batch_id;
ALTER TABLE creatives FORCE ROW LEVEL SECURITY;

-- A draft had one refinement round. Now it has one more each time its image is made final, so the count
-- has no fixed top. The store decides if a round is free.
ALTER TABLE creatives DROP CONSTRAINT IF EXISTS creatives_refinement_round_check;
ALTER TABLE creatives ADD CONSTRAINT creatives_refinement_round_check CHECK (refinement_round >= 0);

DROP INDEX IF EXISTS idx_creatives_one_final_per_batch;
-- One final for each approved image of a draft. A deleted final (bin_id) does not count.
CREATE UNIQUE INDEX IF NOT EXISTS idx_creatives_one_final_per_draft_round
  ON creatives (org_id, source_draft_id, source_round)
  WHERE stage = 'final' AND bin_id IS NULL;

COMMIT;
