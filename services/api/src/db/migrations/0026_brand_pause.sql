-- Papa. additive migration: a brand the Owner did not keep when the plan had room for fewer (billing step 7).
-- Prerequisite: the papa_app role exists, and rls-init.sql and migrations 0002 to 0025 are applied.
-- Transactional and idempotent. It adds one column and changes no policy.
--
-- paused_at: set while the brand is paused. A paused brand is kept whole and can be seen, downloaded and
-- deleted; nothing new is made in it, and it does not count against the plan's number of brands.

BEGIN;

ALTER TABLE brands ADD COLUMN IF NOT EXISTS paused_at timestamptz;

COMMIT;
