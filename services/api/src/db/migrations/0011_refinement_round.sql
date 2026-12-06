-- Papa. additive migration: one refinement round on a draft, and the image before it.
-- Prerequisite: 0002_phase3_creatives.sql must be applied first.
-- Transactional and idempotent. It adds columns only; the row rules on creatives already cover them.

BEGIN;

-- The revised scene and words of this one ad. Null means: use the brief.
ALTER TABLE creatives ADD COLUMN IF NOT EXISTS refined_scene text;
ALTER TABLE creatives ADD COLUMN IF NOT EXISTS refined_headline text;
ALTER TABLE creatives ADD COLUMN IF NOT EXISTS refined_subline text;
-- How many refinement rounds this ad has had. One is included.
ALTER TABLE creatives ADD COLUMN IF NOT EXISTS refinement_round integer NOT NULL DEFAULT 0;
-- The image before the round. It is kept to compare, and goes with the workspace.
ALTER TABLE creatives ADD COLUMN IF NOT EXISTS previous_media_key text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'creatives'::regclass AND conname = 'creatives_refinement_round_check') THEN
    ALTER TABLE creatives ADD CONSTRAINT creatives_refinement_round_check CHECK (refinement_round BETWEEN 0 AND 1);
  END IF;
END $$;

COMMIT;
