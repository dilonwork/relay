-- Relay migration 046: add 'waiting' to the ticket_transitions
-- result CHECK (ticket 8e8d615a review fix, design doc ch. 56).
-- A waiting-condition set/change/clear writes a same-status
-- history row; written as 'applied' it reset the stall monitor's
-- clock and reminder episode (both key on the latest applied
-- row), so re-declaring a wait could suppress stall surfacing
-- indefinitely. Waiting rows now carry result 'waiting': the
-- audit trail keeps them, the stall clock ignores them exactly
-- like 'rejected' rows. Migration 002 is updated in place, so a
-- fresh database is created with the full list and this migration
-- only replaces an identical constraint there. Widening cannot
-- break existing rows; waiting rows written before this migration
-- stay 'applied' (the table is append-only) and age out at the
-- ticket's next real transition.
-- Guard (same lesson as migrations 011/017/035): the server
-- re-runs every migration on each startup, so the ADD must never
-- fail on existing rows. The DROP+ADD is skipped when any stored
-- result falls outside the three values; the DROP is inside the
-- guard so skipping never leaves the table unconstrained.
-- Idempotent: safe to run on every server startup.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ticket_transitions WHERE result NOT IN ('applied', 'rejected', 'waiting')) THEN
    ALTER TABLE ticket_transitions
      DROP CONSTRAINT IF EXISTS ticket_transitions_result_check,
      ADD CONSTRAINT ticket_transitions_result_check CHECK (result IN ('applied', 'rejected', 'waiting'));
  END IF;
END $$;
