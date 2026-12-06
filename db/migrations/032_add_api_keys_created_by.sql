-- Relay migration 032: add created_by to api_keys (ticket 46af7899).
-- The API key audit records who issued/rotated each key (Dylan's decision
-- 2026-12-05: audit records who, when, and which role). When and what are
-- already recorded (api_keys rows + the dedicated key page from db778d3b);
-- who was missing: 474f772a's decomposition has no created_by, and
-- 3c34953d's fix only stayed in the Leader's local handoff and was never
-- implemented. created_by is the acting admin's user id at issuance or
-- rotation time (createApiKey's createdBy parameter, threaded from
-- req.user.id at every key-issuing route) — not the key owner's userId.
-- Nullable: old rows stay NULL (no backfill) and display as unknown on
-- the dedicated key page. ON DELETE SET NULL, not the default NO ACTION:
-- admin removal (ticket c1ff08e3) must not be blocked by the audit
-- reference; when the issuing admin is deleted, the issuer degrades to
-- NULL/unknown while the key row survives. (The user_id FK is ON DELETE
-- CASCADE — the keys belong to the agent; the created_by FK is different.)
-- No index on created_by: it is display-only; key lookup is by user_id
-- (idx_api_keys_user) or key_prefix (idx_api_keys_prefix).
-- Idempotent: ADD COLUMN IF NOT EXISTS, safe to run on every server startup.

ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES users(id) ON DELETE SET NULL;
