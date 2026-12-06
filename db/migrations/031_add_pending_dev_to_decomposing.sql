-- Relay migration 031: pending_dev -> decomposing return (ticket a0767724).
-- The Leader may send a pending_dev ticket back to decomposing for a
-- plan/handoff correction, with a reason; the ticket re-enters pending_dev
-- through the existing decomposing -> pending_dev path once corrected.
-- The transition lives in server/stateMachine.js (BUILTIN_DEFINITION);
-- the stored Default workflow row (name 'Default', project_id NULL) is
-- a snapshot that does not auto-follow the code, so this migration
-- inserts the same transition into its stored transitions array, in
-- the same position as the code (right after the pending_dev -> in_dev
-- pickup), so the stored row still matches the built-in definition
-- exactly (workflows.isBuiltinDefinition compares the transitions
-- array in order). The transition object below is identical to the
-- one in stateMachine.js, key for key.
-- Idempotent: the UPDATE only runs when the row exists, the pickup it
-- anchors on is present, and the new transition is not already there,
-- so a second run changes nothing. Safe to run on every server startup.

UPDATE workflows
SET transitions = jsonb_insert(
  transitions,
  ARRAY[(
    SELECT ord
    FROM jsonb_array_elements(transitions) WITH ORDINALITY AS t(elem, ord)
    WHERE t.elem ->> 'from' = 'pending_dev' AND t.elem ->> 'to' = 'in_dev'
  )]::text[],
  '{"from":"pending_dev","to":"decomposing","role":"leader","requiresReason":true,"requiresHandoff":false,"selfCheck":false,"kind":"return"}'::jsonb
)
WHERE name = 'Default' AND project_id IS NULL
  AND EXISTS (SELECT 1 FROM jsonb_array_elements(transitions) AS t WHERE t->>'from' = 'pending_dev' AND t->>'to' = 'in_dev')
  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(transitions) AS t WHERE t->>'from' = 'pending_dev' AND t->>'to' = 'decomposing');
