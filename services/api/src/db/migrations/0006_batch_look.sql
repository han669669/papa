-- Papa. additive migration: a batch can name its look (house recipe, docs/plans/2026-12-05-engine-port.md).
-- Prerequisite: 0002_phase3_creatives.sql (creates creative_batches) must be applied first.
-- Transactional and idempotent. Existing batches keep no look and use the default (warm studio).

BEGIN;

ALTER TABLE creative_batches ADD COLUMN IF NOT EXISTS look text;

COMMIT;
