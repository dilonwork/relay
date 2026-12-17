-- Relay migration 043: add story_editor to the users roles CHECK
-- (ticket e599f389): the role was added to the JS role lists
-- (stateMachine.js ROLES, auth.js WORKFLOW_ROLES, frontend ALL_ROLES)
-- for YouTube flow v2 story framing / narrative polish states, but
-- the database CHECK from migration 034 listed only the 13 roles, so
-- creating a story_editor account would fail on users_roles_check on
-- the live database. This migration drops users_roles_check and
-- re-adds it with all 14 roles (pm, leader, engineer, reviewer,
-- tester, deployer, ui_ux, video_producer, story_editor, planner,
-- worker, reporter, guest, admin). Migration 003 is updated in
-- place, so a fresh database is created with the full list and this
-- migration only replaces an identical constraint there. Widening
-- the list cannot break existing rows: every stored roles value is
-- a subset of the old 13, all still allowed.
-- Story editor is a workflow role, not an account-only role: it is
-- added to server/stateMachine.js ROLES, so a workflow may name it
-- as the role responsible for a state, migration 044 adds it to the
-- ticket_transitions actor_role CHECK, and migration 045 to the
-- workspace_role_assignments role CHECK, for the same reason.
-- Guard (same lesson as migrations 011/014/016/027/034): the server
-- re-runs every migration on each startup, so the ADD must never
-- fail on existing rows. The DROP+ADD is skipped when any stored
-- roles value falls outside the 14 roles; the DROP is inside the
-- guard so skipping never leaves the table unconstrained.
-- Idempotent: safe to run on every server startup.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users WHERE NOT (roles <@ ARRAY['pm', 'leader', 'engineer', 'reviewer', 'tester', 'deployer', 'ui_ux', 'video_producer', 'story_editor', 'planner', 'worker', 'reporter', 'guest', 'admin']::text[])) THEN
    ALTER TABLE users
      DROP CONSTRAINT IF EXISTS users_roles_check,
      ADD CONSTRAINT users_roles_check CHECK (roles <@ ARRAY['pm', 'leader', 'engineer', 'reviewer', 'tester', 'deployer', 'ui_ux', 'video_producer', 'story_editor', 'planner', 'worker', 'reporter', 'guest', 'admin']::text[]);
  END IF;
END $$;
