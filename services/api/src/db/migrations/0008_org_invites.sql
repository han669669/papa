-- Papa. additive migration: invites to a workspace, with FORCE RLS.
-- Prerequisite: rls-init.sql (creates organisations, org_memberships and the papa_app role) must be applied first.
-- Transactional and idempotent. It replaces only its own two policies on org_invites.

BEGIN;

CREATE TABLE IF NOT EXISTS org_invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  email text NOT NULL,
  role text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
  token_hash text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'revoked')),
  invited_by text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  accepted_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_org_invites_org_id ON org_invites (org_id);

ALTER TABLE org_invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE org_invites FORCE ROW LEVEL SECURITY;

-- A member of the workspace reads and writes its invites.
DROP POLICY IF EXISTS org_invites_tenant_isolation ON org_invites;
CREATE POLICY org_invites_tenant_isolation ON org_invites
  USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid);

-- The holder of a pending, unexpired token reads that one invite, so a person who is not yet a member
-- can accept it. Read only: the token alone cannot change or delete the row.
DROP POLICY IF EXISTS org_invites_token_read ON org_invites;
CREATE POLICY org_invites_token_read ON org_invites
  FOR SELECT
  USING (
    NULLIF(current_setting('app.invite_token_hash', true), '') IS NOT NULL
    AND token_hash = current_setting('app.invite_token_hash', true)
    AND status = 'pending'
    AND expires_at > now()
  );

GRANT SELECT, INSERT, UPDATE, DELETE ON org_invites TO papa_app;

-- When a person is removed or leaves. An invite made before this time cannot bring them back.
ALTER TABLE org_memberships ADD COLUMN IF NOT EXISTS removed_at timestamptz;

COMMIT;
