-- Papa. additive migration: the reason chips of a rejected draft (Reject plan, PR B, 13-12-2026).
-- Prerequisite: the papa_app role exists, and rls-init.sql and migrations 0002 to 0033 are applied.
-- Transactional and idempotent.
--
-- reject_kinds holds the optional reasons a person gave when they rejected a draft (label, ai_look, weak_idea,
-- words, product_shape, other). It is empty unless approval_state is rejected. The creatives table keeps its
-- row level security; this column adds no new access.

BEGIN;

ALTER TABLE creatives ADD COLUMN IF NOT EXISTS reject_kinds jsonb NOT NULL DEFAULT '[]'::jsonb;

COMMIT;
