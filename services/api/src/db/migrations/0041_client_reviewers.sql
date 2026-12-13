-- Memberships already support reviewers. Allow the same role on an invitation.
BEGIN;
ALTER TABLE org_invites DROP CONSTRAINT IF EXISTS org_invites_role_check;
ALTER TABLE org_invites ADD CONSTRAINT org_invites_role_check
  CHECK (role IN ('owner', 'admin', 'member', 'client_reviewer'));
COMMIT;
