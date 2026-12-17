-- Relay migration 044: add story_editor to the ticket_transitions
-- actor_role CHECK (ticket e599f389): story_editor joined the JS
-- workflow role lists (stateMachine.js ROLES, auth.js
-- WORKFLOW_ROLES) so a workflow may name it as a state's role, but
-- the audit CHECK from migration 035 listed only the 11 flow roles,
-- so every transition made as story_editor would fail on
-- ticket_transitions_actor_role_check on the live database. This
-- migration drops the constraint and re-adds it with all 12 flow
-- roles (pm, leader, engineer, reviewer, tester, deployer, ui_ux,
-- video_producer, story_editor, planner, worker, reporter). Guest
-- and admin stay excluded: guest is read-only and admin does not
-- transition. Migration 002 is updated in place, so a fresh
-- database is created with the full list and this migration only
-- replaces an identical constraint there. Widening cannot break
-- existing rows.
-- Guard (same lesson as migrations 011/017/035): the server
-- re-runs every migration on each startup, so the ADD must never
-- fail on existing rows. The DROP+ADD is skipped when any stored
-- actor_role falls outside the 12 roles; the DROP is inside the
-- guard so skipping never leaves the table unconstrained.
-- Idempotent: safe to run on every server startup.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ticket_transitions WHERE actor_role NOT IN ('pm', 'leader', 'engineer', 'reviewer', 'tester', 'deployer', 'ui_ux', 'video_producer', 'story_editor', 'planner', 'worker', 'reporter')) THEN
    ALTER TABLE ticket_transitions
      DROP CONSTRAINT IF EXISTS ticket_transitions_actor_role_check,
      ADD CONSTRAINT ticket_transitions_actor_role_check CHECK (actor_role IN ('pm', 'leader', 'engineer', 'reviewer', 'tester', 'deployer', 'ui_ux', 'video_producer', 'story_editor', 'planner', 'worker', 'reporter'));
  END IF;
END $$;
