-- Papa. additive migration: a client review link can be copied again (owner, 11-12-2026).
-- Prerequisite: the papa_app role exists, and rls-init.sql and migrations 0002 to 0031 are applied.
-- Transactional and idempotent.
--
-- token_envelope holds the link's token encrypted with the workspace's KMS envelope (the same key and the
-- same kind of envelope as the provider keys, bound to the workspace and to the link's own id). token_hash stays
-- the only thing a review request is matched on. A link made before this migration has no envelope: it
-- works as before, and it cannot be copied again.

BEGIN;

ALTER TABLE share_links ADD COLUMN IF NOT EXISTS token_envelope jsonb;

COMMIT;
