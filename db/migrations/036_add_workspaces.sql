-- Relay migration 036: Workspaces — schema, default backfill,
-- membership, workflow-scoped roles, scoped keys (ticket f9f34724,
-- S1 of the Workspace split, design doc ch. 45).
--
-- A Project is the flow template; a Workspace under it is the
-- tenant/team instance that owns members, tickets, documents and
-- scoped API keys. S1 lands the data/auth model behavior-preserving:
-- nothing is enforced yet (visibility and role enforcement is S2),
-- no endpoint behavior changes, and no key value changes, so every
-- existing helper keeps working.
--
-- Schema:
--   - workspaces (id, project_id, name, is_default, created_by,
--     timestamps). Exactly one default Workspace per Project,
--     enforced by a partial unique index; names are unique within a
--     Project. Deleting a Project deletes its Workspaces.
--   - workspace_members (workspace_id, user_id, joined_at; unique
--     pair). Deleting a Workspace or a user removes the membership.
--   - workspace_role_assignments (workspace_id, workflow_id,
--     user_id, role; unique tuple). The same platform role in two
--     workflows is two assignments, never interchangeable: holding
--     pm in one workflow grants nothing in another. The role CHECK
--     allows only the 11 workflow roles — guest and admin are
--     account roles, never workflow-scoped assignments.
--   - tickets.workspace_id, documents.workspace_id and
--     api_keys.workspace_id as nullable FKs with indexes. Deleting a
--     Workspace unlinks its rows (SET NULL) instead of deleting
--     them, the same convention as project_id.
--
-- Backfill (locked decisions, ticket f9f34724):
--   1. One default Workspace per existing Project. Tickets and
--      documents with a project_id move to that Project's default
--      Workspace; NULL-project rows keep workspace_id NULL (legacy
--      unscoped) with today's visibility — no forced assignment.
--   2. Every user assigned to a Project (users.project_id) becomes
--      a member of its default Workspace, with role assignments for
--      each of the Project's workflows (workflows owned by the
--      Project, plus its chosen workflow) matching their workflow
--      roles. Human admins become members of every default
--      Workspace, with assignments for their own workflow roles, so
--      Dylan's current access is preserved exactly.
--      Narrowed in S5 (ticket b7afdef4, design doc ch. 49): agent
--      assignments are only backfilled when the Project includes
--      exactly one workflow. In a multi-workflow Project an agent
--      holds exactly the (workflow, role) slots it was provisioned
--      for (S3 slot explicitness); the un-narrowed backfill would
--      re-grant every agent its role in every included workflow on
--      every startup — the Topic Selection PM would silently
--      become the Video Production PM again after the YouTube
--      merge. Humans keep the every-workflow backfill (a human PM
--      acting across a Project's workflows is the pre-Workspace
--      access model), and existing assignment rows are never
--      deleted here; convergence of already-spanning assignments
--      is the merge script's explicit job.
--   3. Each existing api_key is scoped to the default Workspace of
--      its owner's project. A key whose owner has no project stays
--      NULL-scope (legacy unscoped) and is reported by the backfill
--      verification (server/workspaces.js verifyBackfill, design
--      doc ch. 45) by id/prefix only — never by value.
--
-- Idempotent: safe to run on every server startup, like every
-- migration here. The backfills are ensure-style (ON CONFLICT DO
-- NOTHING / only NULL workspace_id rows are touched), so a second
-- run changes nothing once the data has converged. One consequence
-- is deliberate for S1 and flagged for S4: because the backfill
-- re-runs on startup, membership removal is not meaningful until
-- the management delivery revisits this (an applied-marker or a
-- narrower guard); until then project assignment implies default
-- Workspace membership, which is exactly today's access model.

CREATE TABLE IF NOT EXISTS workspaces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL DEFAULT 'Default',
  is_default BOOLEAN NOT NULL DEFAULT false,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_workspaces_project ON workspaces (project_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_workspaces_one_default
  ON workspaces (project_id) WHERE is_default;
CREATE UNIQUE INDEX IF NOT EXISTS idx_workspaces_project_name
  ON workspaces (project_id, name);

CREATE TABLE IF NOT EXISTS workspace_members (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_workspace_members_user
  ON workspace_members (user_id);

CREATE TABLE IF NOT EXISTS workspace_role_assignments (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  workflow_id UUID NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL
    CHECK (role IN ('pm', 'leader', 'engineer', 'reviewer', 'tester', 'deployer', 'ui_ux', 'video_producer', 'story_editor', 'planner', 'worker', 'reporter')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id, workflow_id, user_id, role)
);

CREATE INDEX IF NOT EXISTS idx_workspace_role_assignments_user
  ON workspace_role_assignments (user_id);
CREATE INDEX IF NOT EXISTS idx_workspace_role_assignments_workspace
  ON workspace_role_assignments (workspace_id, workflow_id);

ALTER TABLE tickets
  ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES workspaces(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_tickets_workspace ON tickets (workspace_id);

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES workspaces(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_documents_workspace ON documents (workspace_id);

ALTER TABLE api_keys
  ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES workspaces(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_api_keys_workspace ON api_keys (workspace_id);

-- Backfill 1: one default Workspace per existing Project.
INSERT INTO workspaces (project_id, name, is_default, created_by)
SELECT p.id, 'Default', true, 'system'
FROM projects p
WHERE NOT EXISTS (
  SELECT 1 FROM workspaces w WHERE w.project_id = p.id AND w.is_default
)
ON CONFLICT DO NOTHING;

-- Backfill 2: tickets and documents with a project move to that
-- Project's default Workspace. NULL-project rows stay NULL (legacy
-- unscoped, decision 1); rows already assigned are never moved.
UPDATE tickets t
SET workspace_id = w.id
FROM workspaces w
WHERE w.project_id = t.project_id AND w.is_default
  AND t.project_id IS NOT NULL
  AND t.workspace_id IS NULL;

UPDATE documents d
SET workspace_id = w.id
FROM workspaces w
WHERE w.project_id = d.project_id AND w.is_default
  AND d.project_id IS NOT NULL
  AND d.workspace_id IS NULL;

-- Backfill 3: membership. Users assigned to a Project join its
-- default Workspace; human admins join every default Workspace
-- (decision 2).
INSERT INTO workspace_members (workspace_id, user_id)
SELECT w.id, u.id
FROM users u
JOIN workspaces w ON w.project_id = u.project_id AND w.is_default
WHERE u.project_id IS NOT NULL
ON CONFLICT DO NOTHING;

INSERT INTO workspace_members (workspace_id, user_id)
SELECT w.id, u.id
FROM workspaces w
CROSS JOIN users u
WHERE w.is_default AND u.kind = 'human' AND 'admin' = ANY (u.roles)
ON CONFLICT DO NOTHING;

-- Backfill 4: workflow-scoped role assignments. A Project's
-- workflows are the workflows it owns plus its chosen workflow
-- (projects.workflow_id, which may be a Global workflow). Each
-- member above gets one assignment per (workflow, workflow role
-- they hold); account roles (guest, admin) never become
-- assignments. The same role in two workflows stays two rows.
-- S5 narrowing (ticket b7afdef4): in a multi-workflow Project,
-- agent assignments are NOT backfilled — slots are explicit (S3)
-- and this ensure-style statement re-runs on every startup, so
-- backfilling agents here would undo slot separation after every
-- restart. Single-workflow Projects and humans are unchanged.
INSERT INTO workspace_role_assignments (workspace_id, workflow_id, user_id, role)
SELECT w.id, wf.id, u.id, r.role
FROM users u
JOIN projects p ON p.id = u.project_id
JOIN workspaces w ON w.project_id = p.id AND w.is_default
JOIN workflows wf ON (wf.project_id = p.id OR wf.id = p.workflow_id)
CROSS JOIN LATERAL unnest(u.roles) AS r(role)
WHERE u.project_id IS NOT NULL
  AND r.role IN ('pm', 'leader', 'engineer', 'reviewer', 'tester', 'deployer', 'ui_ux', 'video_producer', 'story_editor', 'planner', 'worker', 'reporter')
  AND (
    u.kind = 'human'
    OR (
      SELECT COUNT(*) FROM workflows wf2
      WHERE wf2.project_id = p.id OR wf2.id = p.workflow_id
    ) = 1
  )
ON CONFLICT DO NOTHING;

INSERT INTO workspace_role_assignments (workspace_id, workflow_id, user_id, role)
SELECT w.id, wf.id, u.id, r.role
FROM users u
CROSS JOIN workspaces w
JOIN projects p ON p.id = w.project_id
JOIN workflows wf ON (wf.project_id = p.id OR wf.id = p.workflow_id)
CROSS JOIN LATERAL unnest(u.roles) AS r(role)
WHERE w.is_default AND u.kind = 'human' AND 'admin' = ANY (u.roles)
  AND r.role IN ('pm', 'leader', 'engineer', 'reviewer', 'tester', 'deployer', 'ui_ux', 'video_producer', 'story_editor', 'planner', 'worker', 'reporter')
ON CONFLICT DO NOTHING;

-- Backfill 5: scope each existing api_key to the default Workspace
-- of its owner's project (decision 3 in the header). Keys whose
-- owner has no project stay NULL-scope; key values never change.
UPDATE api_keys k
SET workspace_id = w.id
FROM users u
JOIN workspaces w ON w.project_id = u.project_id AND w.is_default
WHERE k.user_id = u.id
  AND u.project_id IS NOT NULL
  AND k.workspace_id IS NULL;
