-- Papa. additive migration: why the last image of an ad failed (13-12-2026).
-- Prerequisite: the papa_app role exists, and rls-init.sql and migrations 0002 to 0034 are applied.
-- Transactional and idempotent.
--
-- failure_reason holds the plain reason of the ad's last failed render, for example that the image model's
-- content check refused it. It is null unless production_state is failed, and a new render clears it. The
-- creatives table keeps its row level security; this column adds no new access.

BEGIN;

ALTER TABLE creatives ADD COLUMN IF NOT EXISTS failure_reason text;

COMMIT;
