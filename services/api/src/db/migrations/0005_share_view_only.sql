-- Papa. additive migration: a review link can be view-only.
-- Transactional and idempotent. Existing links keep the right to decide.

BEGIN;

ALTER TABLE share_links ADD COLUMN IF NOT EXISTS can_approve boolean NOT NULL DEFAULT true;

COMMIT;
