-- Relay migration 037: workflow versions, Workspace pins, ticket
-- version snapshots (ticket 0dec4b81, S3 of the Workspace split,
-- design doc ch. 47).
--
-- Locked decision 5: editing/publishing a workflow creates a new
-- version, never mutates a pinned definition. Each Workspace pins
-- one version per included workflow; each ticket snapshots the
-- version it was created under and resolves its definition from
-- that snapshot. Publishing a new version changes nothing existing;
-- an explicit Workspace upgrade moves the pin and affects new
-- tickets only, never in-flight ones.
--
-- Schema:
--   - workflow_versions (id, workflow_id, version, definition,
--     published_at, published_by). One row per published version;
--     definition is the full snapshot {states, transitions, roles}
--     the state machine consumes. (workflow_id, version) is unique;
--     deleting a workflow deletes its versions.
--   - workspace_workflow_pins (workspace_id, workflow_id,
--     workflow_version_id): the version a Workspace runs for one
--     included workflow. One pin per (Workspace, workflow).
--   - tickets.workflow_version_id: the snapshot taken at creation.
--     Nullable: legacy/built-in-flow tickets and tickets created
--     before this migration (until the backfill below fills them)
--     resolve the workflow row's live definition, as before.
--     Deleting a version unlinks its tickets (SET NULL) instead of
--     deleting them, the same convention as workspace_id.
--
-- Backfill (ensure-style, re-runs on every startup like 036):
--   1. Every workflow with no version row gets version 1 from its
--      current definition, published_by 'system'.
--   2. Every Workspace pins the latest version of each workflow
--      included in its Project (owned by the Project, plus its
--      chosen workflow — the same set the 036 assignment backfill
--      uses). ON CONFLICT DO NOTHING: an existing pin never moves
--      here; upgrades are explicit (decision 5).
--   3. Tickets naming a workflow but no version snapshot the
--      version their Workspace pins for that workflow; tickets
--      with no Workspace (or no pin) snapshot the workflow's
--      latest version. In-flight tickets therefore keep running
--      exactly the definition they run today, and later publishes
--      cannot strand them.
--
-- Idempotent: CREATE ... IF NOT EXISTS, backfills only touch
-- missing rows / NULL snapshots, so a second run changes nothing
-- once the data has converged. One consequence mirrors 036: a
-- workflow added to a Project later is pinned into its Workspaces
-- at the next startup if the service provisioning missed it (the
-- service provisions pins at workflow creation / active-workflow
-- change; this backfill is the convergence backstop, and it only
-- ever adds a missing pin at the then-latest version — it never
-- moves an existing one).

CREATE TABLE IF NOT EXISTS workflow_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id UUID NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  definition JSONB NOT NULL,
  published_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  published_by TEXT,
  UNIQUE (workflow_id, version)
);

CREATE INDEX IF NOT EXISTS idx_workflow_versions_workflow
  ON workflow_versions (workflow_id, version);

CREATE TABLE IF NOT EXISTS workspace_workflow_pins (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  workflow_id UUID NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  workflow_version_id UUID NOT NULL REFERENCES workflow_versions(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id, workflow_id)
);

CREATE INDEX IF NOT EXISTS idx_workspace_workflow_pins_workflow
  ON workspace_workflow_pins (workflow_id);

ALTER TABLE tickets
  ADD COLUMN IF NOT EXISTS workflow_version_id UUID REFERENCES workflow_versions(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_tickets_workflow_version ON tickets (workflow_version_id);

-- Backfill 1: version 1 for every workflow that has none, from its
-- current definition.
INSERT INTO workflow_versions (workflow_id, version, definition, published_by)
SELECT wf.id, 1,
       jsonb_build_object('states', wf.states, 'transitions', wf.transitions, 'roles', wf.roles),
       'system'
FROM workflows wf
WHERE NOT EXISTS (
  SELECT 1 FROM workflow_versions v WHERE v.workflow_id = wf.id
)
ON CONFLICT DO NOTHING;

-- Backfill 2: pin every Workspace to the latest version of each
-- workflow included in its Project. Existing pins never move.
INSERT INTO workspace_workflow_pins (workspace_id, workflow_id, workflow_version_id)
SELECT w.id, wf.id, v.id
FROM workspaces w
JOIN projects p ON p.id = w.project_id
JOIN workflows wf ON (wf.project_id = p.id OR wf.id = p.workflow_id)
JOIN workflow_versions v ON v.workflow_id = wf.id
WHERE v.version = (
  SELECT MAX(v2.version) FROM workflow_versions v2 WHERE v2.workflow_id = wf.id
)
ON CONFLICT DO NOTHING;

-- Backfill 3a: tickets snapshot their Workspace's pin.
UPDATE tickets t
SET workflow_version_id = pin.workflow_version_id
FROM workspace_workflow_pins pin
WHERE pin.workspace_id = t.workspace_id
  AND pin.workflow_id = t.workflow_id
  AND t.workflow_id IS NOT NULL
  AND t.workflow_version_id IS NULL;

-- Backfill 3b: remaining workflow tickets (no Workspace, or the
-- workflow is not pinned there) snapshot the latest version.
UPDATE tickets t
SET workflow_version_id = v.id
FROM workflow_versions v
WHERE v.workflow_id = t.workflow_id
  AND t.workflow_id IS NOT NULL
  AND t.workflow_version_id IS NULL
  AND v.version = (
    SELECT MAX(v2.version) FROM workflow_versions v2 WHERE v2.workflow_id = t.workflow_id
  );
