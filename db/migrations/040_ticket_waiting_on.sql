-- Relay migration 040: ticket waiting_on — who or what a ticket
-- waits for (ticket 8e8d615a, design doc ch. 56).
--
-- A ticket can be blocked on a person or thing outside its current
-- state's owner: waiting_on names which kind ('agent' — another
-- agent or role must act; 'dylan' — the human owner must decide or
-- act; 'external' — something outside Relay entirely, a vendor, a
-- shipment, a third-party system). waiting_reason is the free-text
-- why (required whenever waiting_on is set, enforced by the
-- service), and waiting_since stamps when the current waiting
-- condition was set or last changed, so the UI and the stall
-- monitor can show how long the ticket has waited.
--
-- The columns are nullable and existing rows backfill to NULL:
-- NULL means "not waiting on anything in particular" and keeps
-- today's behavior exactly (stall monitor included). The CHECK
-- pins the enum at the database level; the reason-required and
-- clearing rules live in server/tickets.js (any status transition
-- or claim clears the fields unless the transition payload sets a
-- new waiting condition, so the value can never go stale). The
-- partial index serves the ?waiting_on= list filter; most tickets
-- are NULL, so only waiting rows are indexed.
--
-- Idempotent: safe to run on every server startup, like every
-- migration here. The CHECK add is guarded the same way as
-- 011/014/016/017: it is only added when no stored waiting_on
-- falls outside the enum (rows written before this migration are
-- NULL, so the guard passes; it exists so a hand-edited value can
-- never block the migration run on startup).

ALTER TABLE tickets
  ADD COLUMN IF NOT EXISTS waiting_on TEXT;
ALTER TABLE tickets
  ADD COLUMN IF NOT EXISTS waiting_reason TEXT;
ALTER TABLE tickets
  ADD COLUMN IF NOT EXISTS waiting_since TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'tickets_waiting_on_check'
  ) AND NOT EXISTS (
    SELECT 1 FROM tickets
    WHERE waiting_on IS NOT NULL
      AND waiting_on NOT IN ('agent', 'dylan', 'external')
  ) THEN
    ALTER TABLE tickets
      ADD CONSTRAINT tickets_waiting_on_check
      CHECK (waiting_on IS NULL OR waiting_on IN ('agent', 'dylan', 'external'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_tickets_waiting_on
  ON tickets (waiting_on)
  WHERE waiting_on IS NOT NULL;
