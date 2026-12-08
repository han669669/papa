-- Papa. additive migration: a brief makes 2, 6 or 10 drafts.
-- Prerequisite: the papa_app role exists, and rls-init.sql and migrations 0002 to 0018 are applied.
-- Transactional and idempotent.
--
-- A brief makes 2, 6 or 10 drafts: 2 for each of 1, 3 or 5 ideas, or all from the brief's one scene.
-- A draft knows its number in the brief and, when the brief has ideas, its idea with that idea's scene, words and look.
-- Rows from before stay as they are: no number, no idea, made from the brief.
BEGIN;

ALTER TABLE creatives
  ADD COLUMN IF NOT EXISTS draft_number integer,
  ADD COLUMN IF NOT EXISTS idea_index integer,
  ADD COLUMN IF NOT EXISTS idea_scene text,
  ADD COLUMN IF NOT EXISTS idea_headline text,
  ADD COLUMN IF NOT EXISTS idea_subline text,
  ADD COLUMN IF NOT EXISTS idea_look text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'creatives_draft_number_check' AND conrelid = 'creatives'::regclass
  ) THEN
    ALTER TABLE creatives
      ADD CONSTRAINT creatives_draft_number_check CHECK (draft_number IS NULL OR draft_number BETWEEN 1 AND 10);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'creatives_idea_index_check' AND conrelid = 'creatives'::regclass
  ) THEN
    ALTER TABLE creatives
      ADD CONSTRAINT creatives_idea_index_check CHECK (idea_index IS NULL OR idea_index BETWEEN 0 AND 4);
  END IF;
END $$;

-- A number is used once in a brief, so the order of its drafts cannot be in doubt.
CREATE UNIQUE INDEX IF NOT EXISTS idx_creatives_one_draft_per_number
  ON creatives (org_id, batch_id, draft_number)
  WHERE stage = 'draft' AND draft_number IS NOT NULL;

COMMIT;
