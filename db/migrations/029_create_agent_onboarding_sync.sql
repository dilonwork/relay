-- Relay migration 029: agent onboarding sync state (ticket 474f772a).
-- The onboarding version is a content fingerprint (server/onboarding.js
-- computeOnboardingVersion): any workflow / rules / project change
-- changes the hash, so staleness is derived by comparing the version
-- an agent last reported against the current fingerprint — there is
-- no "mark stale" write when a workflow changes. This table records
-- one row per (project, agent, role): the fingerprint the agent last
-- reported and when. synced_version NULL means never recorded, which
-- the claim gate treats as current (grandfathered): existing agents
-- are unaffected until a workflow / rules change happens, and the
-- agent-side cycle re-fetch records a version within one cycle.
-- The claim gate (server/tickets.js claimTicket) reads this table and
-- the transition path records into it; the Admin Overview reads it for
-- the stale-agents list. The table is keyed by (project_id, user_id,
-- role): an agent may hold several roles, each with its own version.
-- Idempotent: CREATE TABLE IF NOT EXISTS plus an INSERT ... ON
-- CONFLICT DO NOTHING backfill, safe to run on every server startup.
-- The backfill creates one row per existing (project, role agent)
-- with synced_version NULL: one row per role the agent holds.

CREATE TABLE IF NOT EXISTS agent_onboarding_sync (
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  synced_version TEXT,
  synced_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (project_id, user_id, role)
);

INSERT INTO agent_onboarding_sync (project_id, user_id, role)
SELECT u.project_id, u.id, r.role
FROM users u, LATERAL unnest(u.roles) AS r(role)
WHERE u.kind = 'agent' AND u.project_id IS NOT NULL
ON CONFLICT (project_id, user_id, role) DO NOTHING;
