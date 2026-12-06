-- Relay migration 033: backfill developer_id for Default-workflow tickets (ticket b6fdf0c2).
-- Tickets on the stored Default workflow never recorded their developer: transitionTicket
-- treated any ticket with a workflow_id as custom, and the custom ownership rule never
-- sets developer_id (the built-in rule only ran when workflow_id was NULL). The fix
-- (server/tickets.js, same ticket) records the developer on pickup and on in-place
-- claims of development states for tickets on the Default definition; this migration
-- repairs the historical rows from the transition history (the latest applied
-- development pickup: the transitions pickup pending_dev -> in_dev, or an in-place
-- claim pending_dev -> pending_dev / in_dev -> in_dev). The actor_role = 'engineer'
-- filter excludes in-place claims on review / test / deploy states (those claimers
-- are reviewers / testers / deployers, not the developer). Latest wins; a ticket
-- with no pickup keeps NULL; custom-workflow tickets are untouched.
-- developer_id is TEXT with no FK to users (001_create_tickets.sql:17), so a deleted
-- actor's id is harmless and no EXISTS guard is needed.
-- Idempotent: only NULL rows are touched, so a second run changes nothing. Safe to
-- run on every server startup. 032 is reserved for ticket 46af7899; this is 033
-- per the decomposition of ticket b6fdf0c2.

UPDATE tickets t SET developer_id = (
  SELECT tr.actor_id FROM ticket_transitions tr
  WHERE tr.ticket_id = t.id AND tr.result = 'applied' AND tr.actor_role = 'engineer'
    AND ((tr.from_status = 'pending_dev' AND tr.to_status = 'in_dev')
      OR (tr.from_status = 'pending_dev' AND tr.to_status = 'pending_dev')
      OR (tr.from_status = 'in_dev' AND tr.to_status = 'in_dev'))
  ORDER BY tr.created_at DESC LIMIT 1
)
WHERE t.developer_id IS NULL
  AND t.workflow_id IN (SELECT id FROM workflows WHERE name = 'Default' AND project_id IS NULL);
