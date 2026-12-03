-- Papa. additive migration: a review link can be view-only.
-- Prerequisite: 0003_phase4_shares_exports.sql (creates share_links) must be applied first.
-- Transactional and idempotent. Existing links keep the right to decide.

BEGIN;

ALTER TABLE share_links ADD COLUMN IF NOT EXISTS can_approve boolean NOT NULL DEFAULT true;

COMMIT;
