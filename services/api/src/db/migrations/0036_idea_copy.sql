-- Both tables already enforce workspace row security. Earlier drafts keep the house style.
BEGIN;

ALTER TABLE brands ADD COLUMN IF NOT EXISTS accent_colour text
  CHECK (accent_colour ~ '^#[0-9A-Fa-f]{6}$');

-- Keep the approved colour on both drafts, even if the brand changes later.
ALTER TABLE creatives
  ADD COLUMN IF NOT EXISTS idea_headline_case text NOT NULL DEFAULT 'auto'
    CHECK (idea_headline_case IN ('auto', 'upper', 'as_typed')),
  ADD COLUMN IF NOT EXISTS idea_subline_case text NOT NULL DEFAULT 'auto'
    CHECK (idea_subline_case IN ('auto', 'upper', 'as_typed')),
  ADD COLUMN IF NOT EXISTS idea_accent_colour text
    CHECK (idea_accent_colour ~ '^#[0-9A-Fa-f]{6}$'),
  ADD COLUMN IF NOT EXISTS idea_accent_word text
    CHECK (idea_accent_word IS NULL OR idea_accent_colour IS NOT NULL);

COMMIT;
