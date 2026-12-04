-- Papa. additive migration: invites to a workspace, with FORCE RLS.
-- Prerequisite: rls-init.sql (creates organisations, org_memberships and the papa_app role) must be applied first.
-- Transactional and idempotent. Never drops existing policies.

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

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = current_schema() AND tablename = 'org_invites' AND policyname = 'org_invites_tenant_isolation'
  ) THEN
    -- A member of the workspace sees its invites. The holder of a pending, unexpired token sees that one invite,
    -- so a person who is not yet a member can accept it. Writes always need the workspace setting.
    CREATE POLICY org_invites_tenant_isolation ON org_invites
      USING (
        org_id = NULLIF(current_setting('app.org_id', true), '')::uuid
        OR (
          NULLIF(current_setting('app.invite_token_hash', true), '') IS NOT NULL
          AND token_hash = current_setting('app.invite_token_hash', true)
          AND status = 'pending'
          AND expires_at > now()
        )
      )
      WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid);
  END IF;
END
$$;

GRANT SELECT, INSERT, UPDATE, DELETE ON org_invites TO papa_app;

-- When a person is removed or leaves. An invite made before this time cannot bring them back.
ALTER TABLE org_memberships ADD COLUMN IF NOT EXISTS removed_at timestamptz;

COMMIT;
