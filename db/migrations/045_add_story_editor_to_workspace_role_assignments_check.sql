-- Relay migration 045: add story_editor to the
-- workspace_role_assignments role CHECK (ticket e599f389):
-- migration 036 created the table with a CHECK listing the 11 flow
-- roles of the time, so assigning a story_editor slot in a
-- Workspace (YouTube flow v2, once published and pinned) would fail
-- on workspace_role_assignments_role_check on the live database
-- even though the JS role lists accept the role. This migration
-- drops the constraint and re-adds it with all 12 flow roles (pm,
-- leader, engineer, reviewer, tester, deployer, ui_ux,
-- video_producer, story_editor, planner, worker, reporter).
-- Migration 036 is updated in place, so a fresh database is
-- created with the full list and this migration only replaces an
-- identical constraint there. Widening cannot break existing rows;
-- partner Workspaces pinned to flow v1 keep their existing
-- assignments untouched.
-- Guard (same lesson as migrations 011/034/044): the server
-- re-runs every migration on each startup, so the ADD must never
-- fail on existing rows. The DROP+ADD is skipped when any stored
-- role falls outside the 12 roles; the DROP is inside the guard so
-- skipping never leaves the table unconstrained.
-- Idempotent: safe to run on every server startup.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM workspace_role_assignments WHERE role NOT IN ('pm', 'leader', 'engineer', 'reviewer', 'tester', 'deployer', 'ui_ux', 'video_producer', 'story_editor', 'planner', 'worker', 'reporter')) THEN
    ALTER TABLE workspace_role_assignments
      DROP CONSTRAINT IF EXISTS workspace_role_assignments_role_check,
      ADD CONSTRAINT workspace_role_assignments_role_check CHECK (role IN ('pm', 'leader', 'engineer', 'reviewer', 'tester', 'deployer', 'ui_ux', 'video_producer', 'story_editor', 'planner', 'worker', 'reporter'));
  END IF;
END $$;
