-- Relay migration 039: merged/archived Projects and the handoff
-- ticket link (ticket b7afdef4, S5 of the Workspace split, design
-- doc ch. 49).
--
-- Locked decision 7 (Leader decomposition, ticket 8c089c24): a
-- merged/archived Project rejects new tickets, while its existing
-- tickets stay readable in the canonical Workspace for audit. S5
-- merges YouTube Topic Selection into the canonical YouTube
-- Project; the Topic Selection Project row remains as the audit
-- record of where its workflow, tickets, agents and documents
-- came from, marked with archived_at and merged_into_project_id.
-- The columns are generic: any future merge marks its source the
-- same way, and ticket creation / ticket assignment / Workspace
-- creation refuse an archived Project with 409 project_archived
-- (server/tickets.js, server/projects.js). Nothing is deleted;
-- clearing archived_at would un-archive, which no endpoint does.
--
-- tickets.handoff_from_ticket_id records the cross-workflow
-- handoff link inside one Workspace: a Topic Selection ticket at
-- its handoff state creates the linked Video Production ticket in
-- the same Workspace, and feedback reads the production outcome
-- back through this link. It is deliberately not depends_on — a
-- dependency would block the production ticket's first claim
-- until the selection ticket reached a terminal state, which is
-- the opposite of a handoff. Creating with a handoff link is
-- also the narrow authorization path that lets the source
-- workflow's PM file the target workflow's ticket without holding
-- the target PM slot (the two PM slots stay separate for claim,
-- transition and unlinked creation; design doc ch. 49).
--
-- Idempotent: safe to run on every server startup, like every
-- migration here. Existing rows keep NULL archived_at (active)
-- and NULL handoff link.

ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS merged_into_project_id UUID
    REFERENCES projects(id) ON DELETE SET NULL;

ALTER TABLE tickets
  ADD COLUMN IF NOT EXISTS handoff_from_ticket_id UUID
    REFERENCES tickets(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_tickets_handoff_from
  ON tickets (handoff_from_ticket_id);
