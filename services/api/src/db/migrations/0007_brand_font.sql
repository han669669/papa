-- Papa. additive migration: a brand can name its own font, a Google Fonts family (house recipe, creative-playbook 7.5).
-- Prerequisite: the brands table (0001). Transactional and idempotent. Existing brands keep no font and use the house font.

BEGIN;

ALTER TABLE brands ADD COLUMN IF NOT EXISTS font_family text;

COMMIT;
