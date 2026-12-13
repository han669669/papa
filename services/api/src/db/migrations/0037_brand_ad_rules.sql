-- Existing brands keep using verified logos and have no excluded wording.
BEGIN;

ALTER TABLE brands
  ADD COLUMN IF NOT EXISTS no_logo boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS excluded_phrases jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(excluded_phrases) = 'array' AND jsonb_array_length(excluded_phrases) <= 50);

COMMIT;
