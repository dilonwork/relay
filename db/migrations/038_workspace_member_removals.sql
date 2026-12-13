-- Relay migration 038: durable Workspace member removal (ticket
-- 119cbdf3, S4 of the Workspace split, design doc ch. 48).
--
-- Migration 036's backfill is ensure-style and re-runs on every
-- server startup: users assigned to a Project (re)join its default
-- Workspace and human admins (re)join every default Workspace,
-- with workflow-scoped role assignments to match. That was
-- deliberate for S1 (project assignment implies default Workspace
-- membership, exactly the pre-Workspace access model) and flagged
-- there for this delivery: once S4 lets a Workspace manager remove
-- a member, the removal must stick across restarts instead of the
-- next startup's backfill resurrecting the member.
--
-- The guard is a tombstone table plus BEFORE INSERT triggers:
-- removing a member records (workspace_id, user_id) here, and any
-- later insert of that membership — or of a role assignment for
-- that pair, which the 036 backfill would also re-create — is
-- silently skipped. Explicitly re-adding the member through the
-- management API deletes the tombstone first, in the same
-- transaction, so re-adding works and provisioning paths
-- (human-admin joins, creator joins, onboarding slot joins) are
-- all governed by the same rule without each caller checking.
--
-- The cleanup deletes at the end cover the one window the triggers
-- cannot: a startup where migration 036 ran before this file had
-- ever created the triggers. From the first S4 startup on, the
-- triggers exist before any removal can be recorded (the removal
-- API ships with this migration), so a recorded removal is never
-- resurrected.
--
-- Idempotent: safe to run on every server startup, like every
-- migration here.

CREATE TABLE IF NOT EXISTS workspace_member_removals (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  removed_by TEXT,
  removed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id, user_id)
);

CREATE OR REPLACE FUNCTION skip_removed_workspace_member() RETURNS trigger AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM workspace_member_removals r
    WHERE r.workspace_id = NEW.workspace_id AND r.user_id = NEW.user_id
  ) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_skip_removed_workspace_member ON workspace_members;
CREATE TRIGGER trg_skip_removed_workspace_member
  BEFORE INSERT ON workspace_members
  FOR EACH ROW EXECUTE FUNCTION skip_removed_workspace_member();

DROP TRIGGER IF EXISTS trg_skip_removed_workspace_assignment ON workspace_role_assignments;
CREATE TRIGGER trg_skip_removed_workspace_assignment
  BEFORE INSERT ON workspace_role_assignments
  FOR EACH ROW EXECUTE FUNCTION skip_removed_workspace_member();

-- Belt and braces: a tombstoned pair holds no membership and no
-- assignments, even if an earlier migration in this same startup
-- re-created them before the triggers existed.
DELETE FROM workspace_members m
USING workspace_member_removals r
WHERE r.workspace_id = m.workspace_id AND r.user_id = m.user_id;

DELETE FROM workspace_role_assignments a
USING workspace_member_removals r
WHERE r.workspace_id = a.workspace_id AND r.user_id = a.user_id;
