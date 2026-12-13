-- Papa. additive migration: the words printed on a product's front label (engine-port step 2, 12-12-2026).
-- Prerequisite: the papa_app role exists, and rls-init.sql and migrations 0002 to 0032 are applied.
-- Transactional and idempotent.
--
-- label_text holds every printed line of the front label, in reading order, one line each. The render prompt
-- quotes the lines so the image model copies the print exactly; a later step reads the drafted label and
-- compares it with them. Customer text: it is quoted as data, never followed as an instruction.

BEGIN;

ALTER TABLE brand_products ADD COLUMN IF NOT EXISTS label_text text;

COMMIT;
