// Relay Workspace service: default Workspace provisioning, membership
// and workflow-scoped role queries, actor context, backfill
// verification, the S2 enforcement predicates, the S3 workflow
// version / Workspace pin data layer, and the S4 management gate
// (ticket f9f34724 S1, ticket fdc8d948 S2, ticket 0dec4b81 S3,
// ticket 119cbdf3 S4 of the Workspace split, design doc ch. 45-48).
// The management operations themselves live in server/projects.js,
// which can also mint scoped keys through server/auth.js without an
// import cycle (auth requires this module).
//
// A Project is the flow template; a Workspace under it is the
// tenant/team instance that owns members, tickets, documents and
// scoped API keys. S1 landed the data/auth model
// behavior-preserving; S2 turns enforcement on: every endpoint
// filters by the visibility predicate below, cross-Workspace
// direct-ID access answers 404 (never 403, locked decision 4), and
// claim/transition additionally require the workflow-scoped role
// assignment for the ticket's workflow.
//
// Takes a `db` object with the same interface as server/database.js
// (db.query / db.withTransaction); tests inject an in-memory fake.
const { ROLES: WORKFLOW_ROLES } = require('./stateMachine');

// The default Workspace of a Project, or null when the Project has
// none yet (a database that has not run migration 036, or a Project
// created before S1 whose backfill has not run).
async function defaultWorkspaceForProject(db, projectId) {
  if (!projectId) return null;
  const { rows } = await db.query(
    'SELECT * FROM workspaces WHERE project_id = $1 AND is_default',
    [projectId]
  );
  return rows[0] || null;
}

async function getWorkspace(db, workspaceId) {
  if (!workspaceId) return null;
  const { rows } = await db.query('SELECT * FROM workspaces WHERE id = $1', [workspaceId]);
  return rows[0] || null;
}

// A Project's workflows for role-assignment purposes: the workflows
// it owns plus its chosen workflow (projects.workflow_id, which may
// be a Global workflow). The same definition the migration 036
// backfill uses, so provisioned and backfilled assignments agree.
async function projectWorkflowIds(db, projectId) {
  const { rows } = await db.query(
    `SELECT wf.id FROM workflows wf
     JOIN projects p ON p.id = $1
     WHERE wf.project_id = p.id OR wf.id = p.workflow_id`,
    [projectId]
  );
  return rows.map((r) => r.id);
}

// The workflows included in a Project, as full rows: the workflows
// it owns plus its chosen workflow (projects.workflow_id, which may
// be a Global workflow), oldest first. The same set projectWorkflowIds
// returns ids for, and the set S3 provisioning, pinning, onboarding
// and ambiguous-creation checks all share — a Project with more than
// one included workflow is a multi-workflow Project.
async function includedWorkflows(db, projectId) {
  if (!projectId) return [];
  const { rows } = await db.query(
    `SELECT wf.* FROM workflows wf
     JOIN projects p ON p.id = $1
     WHERE wf.project_id = p.id OR wf.id = p.workflow_id
     ORDER BY wf.created_at ASC, wf.id ASC`,
    [projectId]
  );
  return rows;
}

// --- Workflow versions and Workspace pins (ticket 0dec4b81, S3) ---
//
// Locked decision 5: editing/publishing a workflow creates a new
// version, never mutates a pinned definition; each Workspace pins
// one version per included workflow; each ticket snapshots the
// version it was created under. The version/pin tables arrive with
// migration 037, which runs on startup but is not awaited before
// listen (the S1 migration window), so every read here answers
// "none" and every provisioning write is skipped when the tables do
// not exist yet — callers fall back to the workflow row's live
// definition and the 037 backfill converges pins/snapshots at the
// next startup. Auth and duty paths never 500 over a missing
// version table, the same degraded rule as ch. 46.
function isMissingTableError(err) {
  return !!err && (err.code === '42P01' || /relation "[^"]+" does not exist/.test(err.message || ''));
}

async function safeVersionQuery(fn) {
  try {
    return await fn();
  } catch (err) {
    if (isMissingTableError(err)) return null;
    throw err;
  }
}

function parseJsonValue(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value;
}

// The definition snapshot a workflow row carries right now, in the
// shape workflow_versions.definition stores.
function definitionSnapshotFromRow(row) {
  return {
    states: parseJsonValue(row.states) || [],
    transitions: parseJsonValue(row.transitions) || [],
    roles: parseJsonValue(row.roles) || {},
  };
}

async function getWorkflowVersion(db, versionId) {
  if (!versionId) return null;
  return safeVersionQuery(async () => {
    const { rows } = await db.query('SELECT * FROM workflow_versions WHERE id = $1', [versionId]);
    return rows[0] || null;
  });
}

async function latestWorkflowVersion(db, workflowId) {
  if (!workflowId) return null;
  return safeVersionQuery(async () => {
    const { rows } = await db.query(
      'SELECT * FROM workflow_versions WHERE workflow_id = $1 ORDER BY version DESC LIMIT 1',
      [workflowId]
    );
    return rows[0] || null;
  });
}

// Version rows by id, batched (claim-block terminal states);
// empty in the migration window.
async function safeVersionRows(db, versionIds) {
  const rows = await safeVersionQuery(async () => {
    const result = await db.query('SELECT * FROM workflow_versions WHERE id = ANY($1)', [versionIds]);
    return result.rows;
  });
  return { rows: rows || [] };
}

async function listWorkflowVersionRows(db, workflowId) {
  return safeVersionQuery(async () => {
    const { rows } = await db.query(
      'SELECT * FROM workflow_versions WHERE workflow_id = $1 ORDER BY version ASC',
      [workflowId]
    );
    return rows;
  }) || [];
}

// Publish a new version of a workflow: the next version number with
// the given definition snapshot. Returns the version row, or null
// when the version tables do not exist yet (migration window; the
// 037 backfill publishes version 1 from the live definition at the
// next startup).
async function publishWorkflowVersion(db, { workflowId, definition, publishedBy }) {
  return safeVersionQuery(async () => {
    const latest = await latestWorkflowVersion(db, workflowId);
    const version = latest ? Number(latest.version) + 1 : 1;
    const { rows } = await db.query(
      `INSERT INTO workflow_versions (workflow_id, version, definition, published_by)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [workflowId, version, JSON.stringify(definition), publishedBy || null]
    );
    return rows[0] || null;
  });
}

// The latest version of a workflow, publishing version 1 from the
// row's current definition when none exists yet (a workflow created
// before migration 037 whose backfill has not run).
async function ensureWorkflowVersion(db, workflowRow, publishedBy) {
  const latest = await latestWorkflowVersion(db, workflowRow.id);
  if (latest) return latest;
  return publishWorkflowVersion(db, {
    workflowId: workflowRow.id,
    definition: definitionSnapshotFromRow(workflowRow),
    publishedBy: publishedBy || 'system',
  });
}

async function getWorkspacePin(db, workspaceId, workflowId) {
  if (!workspaceId || !workflowId) return null;
  return safeVersionQuery(async () => {
    const { rows } = await db.query(
      'SELECT * FROM workspace_workflow_pins WHERE workspace_id = $1 AND workflow_id = $2',
      [workspaceId, workflowId]
    );
    return rows[0] || null;
  });
}

async function listWorkspacePinRows(db, workspaceId) {
  return safeVersionQuery(async () => {
    const { rows } = await db.query(
      'SELECT * FROM workspace_workflow_pins WHERE workspace_id = $1 ORDER BY workflow_id ASC',
      [workspaceId]
    );
    return rows;
  }) || [];
}

// Pin a Workspace to a version only when it has no pin for the
// workflow yet — provisioning never moves an existing pin; moving
// one is the explicit upgrade below.
async function ensureWorkspacePin(db, { workspaceId, workflowId, workflowVersionId }) {
  if (!workspaceId || !workflowId || !workflowVersionId) return null;
  return safeVersionQuery(async () => {
    const { rows } = await db.query(
      `INSERT INTO workspace_workflow_pins (workspace_id, workflow_id, workflow_version_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (workspace_id, workflow_id) DO NOTHING RETURNING *`,
      [workspaceId, workflowId, workflowVersionId]
    );
    return rows[0] || getWorkspacePin(db, workspaceId, workflowId);
  });
}

async function setWorkspacePin(db, { workspaceId, workflowId, workflowVersionId }) {
  return safeVersionQuery(async () => {
    const { rows } = await db.query(
      `INSERT INTO workspace_workflow_pins (workspace_id, workflow_id, workflow_version_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (workspace_id, workflow_id)
       DO UPDATE SET workflow_version_id = EXCLUDED.workflow_version_id, updated_at = CURRENT_TIMESTAMP
       RETURNING *`,
      [workspaceId, workflowId, workflowVersionId]
    );
    return rows[0] || null;
  });
}

// Every member of a Workspace, as user rows (for provisioning role
// assignments when a workflow joins the Workspace or its pin is
// upgraded to a version with new roles).
async function workspaceMemberUsers(db, workspaceId) {
  const { rows } = await db.query(
    `SELECT u.* FROM users u
     JOIN workspace_members m ON m.user_id = u.id
     WHERE m.workspace_id = $1
     ORDER BY u.created_at ASC, u.id ASC`,
    [workspaceId]
  );
  return rows;
}

async function addWorkspaceMember(db, workspaceId, userId) {
  if (!workspaceId || !userId) return;
  await db.query(
    'INSERT INTO workspace_members (workspace_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [workspaceId, userId]
  );
}

// One assignment per (workflow, workflow role held). Account roles
// (guest, admin) are filtered out: they are never workflow-scoped
// assignments, and the table CHECK would reject them anyway.
async function addRoleAssignments(db, { workspaceId, workflowIds, userId, roles }) {
  const workflowRoles = [...new Set((roles || []).filter((r) => WORKFLOW_ROLES.includes(r)))];
  for (const workflowId of workflowIds || []) {
    for (const role of workflowRoles) {
      await db.query(
        `INSERT INTO workspace_role_assignments (workspace_id, workflow_id, user_id, role)
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [workspaceId, workflowId, userId, role]
      );
    }
  }
}

// Explicit slot assignments (ticket 0dec4b81, S3): one assignment
// per (workflow, role) slot the caller names, nothing more. A role
// agent provisioned for one workflow of a multi-workflow Project
// holds that workflow's slot only — holding the same role in a
// second workflow takes its own explicit assignment, so the Topic
// Selection PM never silently becomes the Video Production PM.
async function addSlotAssignments(db, { workspaceId, userId, slots }) {
  for (const slot of slots || []) {
    if (!slot || !slot.workflowId || !WORKFLOW_ROLES.includes(slot.role)) continue;
    await db.query(
      `INSERT INTO workspace_role_assignments (workspace_id, workflow_id, user_id, role)
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
      [workspaceId, slot.workflowId, userId, slot.role]
    );
  }
}

// Provision one included workflow into one Workspace (ticket
// 0dec4b81, S3): ensure the workflow has a published version, pin
// the Workspace to the latest version when it has no pin yet (an
// existing pin never moves here — upgrades are explicit), and give
// every current HUMAN member role assignments for their own
// workflow roles in this workflow, retiring the S2
// unprovisioned-workflow fallback for the pair. Agent members get
// no automatic slot in the new workflow: one agent holds multiple
// workflow slots only by explicit assignment (external role agents
// are provisioned per slot; internal duty agents are assigned
// explicitly), so a Production PM agent never silently gains the
// Topic Selection PM slot. Members who join later are provisioned
// by their own join path. Safe in the migration window:
// version/pin writes skip when the tables are missing, assignments
// still land.
async function provisionWorkspaceWorkflow(db, { workspace, workflow, publishedBy }) {
  const version = await ensureWorkflowVersion(db, workflow, publishedBy);
  let pin = null;
  if (version) {
    pin = await ensureWorkspacePin(db, {
      workspaceId: workspace.id, workflowId: workflow.id, workflowVersionId: version.id,
    });
  }
  const members = await workspaceMemberUsers(db, workspace.id);
  for (const member of members) {
    if (member.kind !== 'human') continue;
    await addRoleAssignments(db, {
      workspaceId: workspace.id, workflowIds: [workflow.id], userId: member.id, roles: member.roles,
    });
  }
  return pin;
}

// Human admins are members of every default Workspace (locked
// decision 2), with assignments for their own workflow roles, so
// creating a Project preserves Dylan's current access exactly.
async function addHumanAdmins(db, workspace, workflowIds) {
  const { rows } = await db.query(
    "SELECT * FROM users WHERE kind = 'human' AND 'admin' = ANY (roles)"
  );
  for (const admin of rows) {
    await addWorkspaceMember(db, workspace.id, admin.id);
    await addRoleAssignments(db, {
      workspaceId: workspace.id, workflowIds, userId: admin.id, roles: admin.roles,
    });
  }
}

// Create (or return the existing) default Workspace for a Project,
// inside the caller's transaction: project creation provisions its
// default Workspace atomically with the project itself. Membership
// follows the backfill rules: human admins always, plus the creator
// when the creator is a real user row (a PM agent creating a Project
// joins its default Workspace; a synthetic actor id that names no
// user is skipped rather than failing the creation).
async function ensureDefaultWorkspace(db, { projectId, createdBy }) {
  const existing = await defaultWorkspaceForProject(db, projectId);
  let workspace = existing;
  if (!workspace) {
    const { rows } = await db.query(
      `INSERT INTO workspaces (project_id, name, is_default, created_by)
       VALUES ($1, 'Default', TRUE, $2) ON CONFLICT DO NOTHING RETURNING *`,
      [projectId, createdBy || null]
    );
    // ON CONFLICT DO NOTHING returns no row when a concurrent creator
    // won the race; the default exists either way, so re-read it.
    workspace = rows[0] || (await defaultWorkspaceForProject(db, projectId));
    const workflowIds = await projectWorkflowIds(db, projectId);
    await addHumanAdmins(db, workspace, workflowIds);
    if (createdBy) {
      const { rows: creatorRows } = await db.query('SELECT * FROM users WHERE id = $1', [createdBy]);
      const creator = creatorRows[0];
      if (creator) {
        await addWorkspaceMember(db, workspace.id, creator.id);
        await addRoleAssignments(db, {
          workspaceId: workspace.id, workflowIds, userId: creator.id, roles: creator.roles,
        });
      }
    }
  }
  // S3 (ticket 0dec4b81): pin the default Workspace to the latest
  // version of every included workflow it has no pin for yet —
  // on creation and on every later ensure, so a workflow included
  // after the Workspace existed is pinned at its then-latest
  // version. Existing pins never move here; upgrades are explicit.
  // Version/pin writes skip in the migration window (037 not run).
  const included = await includedWorkflows(db, projectId);
  for (const workflow of included) {
    const version = await ensureWorkflowVersion(db, workflow, createdBy);
    if (version) {
      await ensureWorkspacePin(db, {
        workspaceId: workspace.id, workflowId: workflow.id, workflowVersionId: version.id,
      });
    }
  }
  return workspace;
}

// --- Actor context (S1: exposed; S2: enforced below) ---

// Every Workspace the user is a member of, with its Project.
async function actorWorkspaces(db, userId) {
  const { rows } = await db.query(
    `SELECT w.id AS workspace_id, w.project_id, w.name, w.is_default
     FROM workspace_members m
     JOIN workspaces w ON w.id = m.workspace_id
     WHERE m.user_id = $1
     ORDER BY w.created_at ASC, w.id ASC`,
    [userId]
  );
  return rows;
}

// Every workflow-scoped role assignment the user holds. The same
// role in two workflows is two rows and the two are never
// interchangeable.
async function actorRoleAssignments(db, userId) {
  const { rows } = await db.query(
    `SELECT workspace_id, workflow_id, role
     FROM workspace_role_assignments
     WHERE user_id = $1
     ORDER BY workspace_id ASC, workflow_id ASC, role ASC`,
    [userId]
  );
  return rows;
}

async function isWorkspaceMember(db, userId, workspaceId) {
  if (!userId || !workspaceId) return false;
  const { rows } = await db.query(
    'SELECT workspace_id FROM workspace_members WHERE workspace_id = $1 AND user_id = $2',
    [workspaceId, userId]
  );
  return rows.length > 0;
}

async function hasWorkflowRole(db, { userId, workspaceId, workflowId, role }) {
  if (!userId || !workspaceId || !workflowId || !role) return false;
  const { rows } = await db.query(
    `SELECT role FROM workspace_role_assignments
     WHERE workspace_id = $1 AND workflow_id = $2 AND user_id = $3 AND role = $4`,
    [workspaceId, workflowId, userId, role]
  );
  return rows.length > 0;
}

// The actor context auth resolution attaches to every request:
// memberships, workflow-scoped role assignments, the API key's
// Workspace scope (null for a session, and for a legacy-unscoped
// key whose owner has no project), and how the caller authenticated
// ('session' | 'api_key' — S2 needs it to tell a legacy-unscoped
// key, which reaches legacy data only, from a session, which
// reaches every Workspace the user is a member of). A scoped key
// restricts its actor to that Workspace even when the user is a
// member of several (locked decision 6, enforced in S2).
// Every Workspace in the system, for the admin-session read-only
// oversight set (ticket 26fed9ef). Only resolved into the actor
// context of a human admin session — never for an API key, never
// for a non-admin — so no other actor's context even carries the
// list a widening bug could leak through.
async function allWorkspaces(db) {
  const { rows } = await db.query(
    `SELECT id AS workspace_id, project_id, name, is_default
     FROM workspaces
     ORDER BY created_at ASC, id ASC`
  );
  return rows;
}

async function resolveActorContext(db, user, keyWorkspaceId, authType) {
  const [memberships, roleAssignments] = await Promise.all([
    actorWorkspaces(db, user.id),
    actorRoleAssignments(db, user.id),
  ]);
  // Read-only oversight (ticket 26fed9ef, Dylan directive
  // 2026-12-22 option B): a human session holding the admin
  // account role may READ every Workspace (partner Workspaces
  // included) without joining it. The flag and the full Workspace
  // list ride only on that context; an API key — scoped or
  // legacy, admin-owned or not — never carries either, and a
  // degraded context (auth.js fallback) carries neither, so both
  // fail closed to membership visibility exactly as before.
  const adminSession = authType === 'session'
    && (user.kind || 'human') === 'human'
    && Array.isArray(user.roles)
    && user.roles.includes('admin');
  return {
    user_id: user.id,
    memberships,
    role_assignments: roleAssignments,
    key_workspace_id: keyWorkspaceId || null,
    auth_type: authType || null,
    admin_session: adminSession,
    all_workspaces: adminSession ? await allWorkspaces(db) : [],
  };
}

// Pure predicates over a resolved context, for S2's enforcement and
// for tests: no database round-trip per check.
function contextIsMember(context, workspaceId) {
  if (!context || !workspaceId) return false;
  return context.memberships.some((m) => m.workspace_id === workspaceId);
}

function contextHasWorkflowRole(context, { workspaceId, workflowId, role }) {
  if (!context || !workspaceId || !workflowId || !role) return false;
  return context.role_assignments.some(
    (a) => a.workspace_id === workspaceId && a.workflow_id === workflowId && a.role === role
  );
}

// The S4 management gate (ticket 119cbdf3, design doc ch. 48): who
// may manage one Workspace — its members, workflow-scoped role
// assignments, scoped keys and pin upgrades. A manager is a member
// who either holds the admin account role or holds a pm assignment
// in the Workspace (any included workflow): Dylan manages every
// default Workspace as a human-admin member, and a joiner who
// created their own Workspace manages it through the pm slot they
// were staffed with, without seeing the default Workspace. A
// maintainer/admin who is not a member manages nothing here
// (decision 3, no break-glass; read-only oversight, ticket
// 26fed9ef, grants no management). Pure over the resolved context;
// the management mutations additionally require a session (an API
// key never mints keys or changes membership), which the service
// in server/projects.js enforces.
function isWorkspaceManager(actor, actorRoles, workspaceId) {
  if (!actor || !workspaceId) return false;
  if (!contextIsMember(actor, workspaceId)) return false;
  if (Array.isArray(actorRoles) && actorRoles.includes('admin')) return true;
  return (actor.role_assignments || []).some(
    (a) => a.workspace_id === workspaceId && a.role === 'pm'
  );
}

// --- S2 enforcement (ticket fdc8d948, design doc ch. 45) ---
//
// Every service entry point takes the actor context requireAuth
// resolved (`req.actor`) as an optional `actor` argument. An absent
// actor means "no Workspace enforcement" — internal callers and the
// pre-S2 service tests keep today's behavior, exactly like a null
// assignedProjectId skips the project-scope check. The HTTP layer
// always passes the context, so every endpoint enforces.
//
// Two visibility sets (ticket 26fed9ef split the S2 set in two):
//
// memberWorkspaceIds — the membership set, semantics unchanged
// from S2. EVERY mutation/management gate uses this set (through
// memberRowVisibleTo / memberActorProjectIds below), so read
// oversight can never widen a write path by accident:
// - session: every Workspace the user is a member of;
// - scoped API key: its one Workspace, and only while the owner is
//   still a member of it (removing the membership kills the key's
//   reach; locked decision 6). In the degraded context (Workspace
//   tables missing, memberships unknown rather than known-empty)
//   the key's scope alone decides, so a scoped key keeps working
//   through the migration window S1 made safe;
// - legacy-unscoped API key (NULL scope): no Workspace at all —
//   legacy-unscoped data only, until explicitly scoped (decision 6).
//
// readVisibleWorkspaceIds — the read set: the member set, widened
// to every Workspace ONLY for a human admin session (the
// admin_session flag + all_workspaces list resolveActorContext
// attaches; Dylan directive 2026-12-22, option B — read-only
// oversight of partner Workspaces instead of joining them). This
// partially supersedes decision 3 (no admin break-glass) for
// reads only: claim, transition, creation, membership/role/key
// management and pin upgrades stay member/manager-gated, and an
// API key — scoped or legacy, admin-owned or not — gets no
// widening at all. A degraded context carries neither the flag
// nor the list, so it fails closed to the member set. The
// read helpers rowVisibleTo / filterVisible / actorProjectIds
// use this set; classify a call site by what the endpoint does,
// not by which helper it called before the split.
//
// A row with workspace_id NULL is legacy-unscoped and stays visible
// to every authenticated actor (decision 1: today's visibility, no
// regression — duty agents keep seeing pre-Workspace tickets). A
// row in a Workspace is visible only when that Workspace is in the
// applicable set; anything else is indistinguishable from
// nonexistent (404, decision 4) — including for a Project
// maintainer or a non-admin who is not a member, and for an admin
// session on every mutation path.
function memberWorkspaceIds(actor) {
  if (!actor) return null;
  if (actor.key_workspace_id) {
    if (actor.degraded || contextIsMember(actor, actor.key_workspace_id)) {
      return new Set([actor.key_workspace_id]);
    }
    return new Set();
  }
  if (actor.auth_type === 'api_key') return new Set();
  return new Set((actor.memberships || []).map((m) => m.workspace_id));
}

function readVisibleWorkspaceIds(actor) {
  if (!actor) return null;
  const visible = memberWorkspaceIds(actor);
  if (actor.admin_session && !actor.degraded && Array.isArray(actor.all_workspaces)) {
    for (const w of actor.all_workspaces) visible.add(w.workspace_id);
  }
  return visible;
}

// Read visibility (admin-session oversight included).
function rowVisibleTo(actor, row) {
  if (!actor) return true;
  if (!row || !row.workspace_id) return true;
  return readVisibleWorkspaceIds(actor).has(row.workspace_id);
}

function filterVisible(actor, rows) {
  if (!actor) return rows;
  const visible = readVisibleWorkspaceIds(actor);
  return (rows || []).filter((row) => !row.workspace_id || visible.has(row.workspace_id));
}

// Mutation/management visibility: membership only, never the
// admin-session read widening. Every write path that used to
// check rowVisibleTo checks this instead (ticket 26fed9ef audit).
function memberRowVisibleTo(actor, row) {
  if (!actor) return true;
  if (!row || !row.workspace_id) return true;
  return memberWorkspaceIds(actor).has(row.workspace_id);
}

// Projects in which the actor can see Workspace data (a visible
// Workspace belongs to the Project). Null when there is no actor
// (no enforcement). Template-level reads (project list/detail,
// workflow definitions) stay visible to everyone — template editing
// rights are separate from data access (decision 3) — but counts
// and project-scoped template rows use this set so nothing about a
// Workspace the actor cannot see leaks through an aggregate. The
// read variant widens for an admin session like the other read
// helpers; memberActorProjectIds is the mutation/management gate
// (creating/moving/setting workflows, onboarding packages).
function actorProjectIds(actor) {
  if (!actor) return null;
  const visible = readVisibleWorkspaceIds(actor);
  const projects = new Set();
  for (const m of actor.memberships || []) {
    if (visible.has(m.workspace_id)) projects.add(m.project_id);
  }
  if (actor.admin_session && !actor.degraded && Array.isArray(actor.all_workspaces)) {
    for (const w of actor.all_workspaces) projects.add(w.project_id);
  }
  return projects;
}

function memberActorProjectIds(actor) {
  if (!actor) return null;
  const visible = memberWorkspaceIds(actor);
  const projects = new Set();
  for (const m of actor.memberships || []) {
    if (visible.has(m.workspace_id)) projects.add(m.project_id);
  }
  return projects;
}

// Whether any workflow-scoped assignment exists for a Workspace +
// workflow pair — i.e. whether that workflow was provisioned into
// the Workspace (backfill covers a Project's owned + chosen
// workflows; S3/S4 provision the rest).
async function hasAnyRoleAssignment(db, workspaceId, workflowId) {
  const { rows } = await db.query(
    'SELECT role FROM workspace_role_assignments WHERE workspace_id = $1 AND workflow_id = $2 LIMIT 1',
    [workspaceId, workflowId]
  );
  return rows.length > 0;
}

// The workflow-scoped role gate for claim / transition / create /
// plan (ticket fdc8d948): acting on a Workspace ticket requires the
// assignment (workspace + the ticket's workflow + the role the
// state requires), so a topic-selection PM cannot act as a
// production PM and vice versa. The account-role check has already
// passed when this runs; this gate only narrows it.
//
// Two deliberate fallbacks keep existing duty working where scoped
// assignments cannot exist yet:
// - a legacy ticket (no Workspace) or a ticket whose effective
//   workflow is unknown (built-in flow, Project chose no workflow)
//   has nothing to scope to — membership (visibility) plus the
//   account role decide, as before S2;
// - a workflow that was never provisioned into the Workspace (no
//   assignment rows at all for the pair — e.g. a Global workflow
//   like Prototype flow used inside a Project whose backfill
//   covered only owned + chosen workflows) falls back to the
//   account role instead of locking every member out. Once S3/S4
//   provision assignments for the pair, the gate bites. The
//   visibility boundary (membership, 404) applies either way.
// - a degraded actor context (Workspace tables missing, the S1
//   migration window): assignments are unknown, not known-empty,
//   and hasAnyRoleAssignment would throw on the missing table.
//   The gate degrades to pass — visibility is already governed by
//   the key's preserved scope (memberWorkspaceIds), so a duty key
//   keeps claiming/transitioning/creating through the window
//   instead of 500ing (design doc ch. 46).
async function checkScopedRole(db, actor, { workspaceId, workflowId, role }) {
  if (!actor || !workspaceId || !workflowId || !role) return { ok: true };
  if (actor.degraded) return { ok: true };
  if (contextHasWorkflowRole(actor, { workspaceId, workflowId, role })) return { ok: true };
  if (!(await hasAnyRoleAssignment(db, workspaceId, workflowId))) return { ok: true };
  return {
    ok: false,
    status: 403,
    error: 'wrong_role',
    message: `This action requires the ${role} role assignment for this ticket's workflow in its Workspace, which you do not hold.`,
  };
}

// Resolve which Workspace a new ticket/document lands in (locked
// decision 1): an explicit workspace_id validated against the
// actor's visible set (and against the named Project, when one is
// named), else the Project's default Workspace when the actor can
// see it, else legacy-unscoped when no Project is named. Creating
// in a Workspace the actor does not belong to is rejected exactly
// like a Workspace that does not exist — 404 workspace_not_found
// either way — so the response leaks neither existence nor
// membership. A Project with no default Workspace yet (migration
// 036 not run) also answers 404 for an enforcing actor: fail
// closed through the migration window rather than filing private
// work as legacy. Without an actor (internal callers, pre-S2
// tests) resolution is bookkeeping only: the default Workspace
// when one exists, legacy otherwise, never a refusal.
//
// Degraded actor (Workspace tables missing): the lookups below
// would throw, so resolution never queries. A scoped key lands in
// its preserved scope — the key row names it, and visibility of
// the created row is governed by that scope — whether the caller
// named that Workspace explicitly or named only its Project; an
// explicit Workspace outside the scope is the same 404 as ever. A
// degraded session or NULL-scope key has no anchor and fails
// closed with the explicit 404 (never a 500, never legacy).
// Legacy creation (no Project, no Workspace) needs no lookup and
// is unchanged — for documents. Ticket creation passes
// requireProject (ticket c9765876): a create must name a
// resolvable Project (explicit project_id, or a workspace_id that
// names its Project) and land in a Workspace in the creator's
// member/key scope, so it can never mint a ticket its creator
// cannot read back (the 5caaea10 orphan). Missing both is 400
// bad_request naming project_id, before any INSERT. Under a
// degraded actor a workspace_id alone cannot name its Project
// (no lookup is possible), so requireProject also demands the
// explicit project_id there. Admin-session read oversight
// (26fed9ef) grants no creation: membership is checked through
// memberWorkspaceIds, never the read-widened set.
async function resolveCreationWorkspace(db, actor, { projectId, workspaceId, requireProject = false }) {
  const cleanWorkspaceId = workspaceId === undefined || workspaceId === null || !String(workspaceId).trim()
    ? null
    : String(workspaceId).trim();
  const cleanProjectId = projectId === undefined || projectId === null || !String(projectId).trim()
    ? null
    : String(projectId).trim();
  const notFound = {
    ok: false, status: 404, error: 'workspace_not_found', message: 'Workspace not found.',
  };
  const projectRequired = {
    ok: false, status: 400, error: 'bad_request',
    message: 'project_id is required (or workspace_id naming its project): a ticket must be created in a project its creator can read back.',
  };
  if (requireProject && !cleanProjectId && !cleanWorkspaceId) {
    return projectRequired;
  }
  if (actor && actor.degraded) {
    if (cleanWorkspaceId) {
      if (actor.key_workspace_id && cleanWorkspaceId === actor.key_workspace_id) {
        if (requireProject && !cleanProjectId) return projectRequired;
        return { ok: true, workspaceId: cleanWorkspaceId, projectId: cleanProjectId };
      }
      return notFound;
    }
    if (!cleanProjectId) {
      return { ok: true, workspaceId: null, projectId: null };
    }
    if (actor.key_workspace_id) {
      return { ok: true, workspaceId: actor.key_workspace_id, projectId: cleanProjectId };
    }
    return notFound;
  }
  if (cleanWorkspaceId) {
    const workspace = await getWorkspace(db, cleanWorkspaceId);
    if (!workspace) return notFound;
    if (cleanProjectId && workspace.project_id !== cleanProjectId) return notFound;
    if (actor && !memberWorkspaceIds(actor).has(workspace.id)) return notFound;
    return { ok: true, workspaceId: workspace.id, projectId: workspace.project_id };
  }
  if (!cleanProjectId) {
    return { ok: true, workspaceId: null, projectId: null };
  }
  const workspace = await defaultWorkspaceForProject(db, cleanProjectId);
  if (!workspace) {
    if (!actor) return { ok: true, workspaceId: null, projectId: cleanProjectId };
    return notFound;
  }
  if (actor && !memberWorkspaceIds(actor).has(workspace.id)) return notFound;
  return { ok: true, workspaceId: workspace.id, projectId: cleanProjectId };
}

// --- Pin listing and explicit upgrade (ticket 0dec4b81, S3) ---
//
// Publishing a version changes nothing existing; moving a
// Workspace pin is the explicit upgrade, and it affects new
// tickets only — in-flight tickets keep their snapshot. The
// Workspace gate is S2's: a Workspace the actor cannot see (or
// that belongs to another Project) answers the same 404 as a
// nonexistent one, no admin break-glass (decision 3; pin
// listing/upgrade stay member-gated under ticket 26fed9ef
// read-only oversight). Upgrading
// is Workspace management (ticket 119cbdf3, S4): a manager —
// admin member, or member holding a pm assignment in the
// Workspace — may move the pin, so a joiner can upgrade their own
// Workspace without an admin; S3's admin-only gate widened to the
// shared management gate, nothing else about the upgrade changed.
// A degraded actor fails closed with that 404 — pin management is
// not a duty path.
async function resolvePinWorkspace(db, actor, projectId, workspaceId) {
  const notFound = { ok: false, status: 404, error: 'workspace_not_found', message: 'Workspace not found.' };
  if (actor && actor.degraded) return notFound;
  const workspace = await getWorkspace(db, workspaceId);
  if (!workspace || workspace.project_id !== projectId) return notFound;
  if (actor && !memberWorkspaceIds(actor).has(workspace.id)) return notFound;
  return { ok: true, workspace };
}

async function listWorkspacePins(db, { projectId, workspaceId, actor }) {
  const resolved = await resolvePinWorkspace(db, actor, projectId, workspaceId);
  if (!resolved.ok) return resolved;
  const pins = await listWorkspacePinRows(db, workspaceId);
  const out = [];
  for (const pin of pins) {
    const version = await getWorkflowVersion(db, pin.workflow_version_id);
    out.push({
      workspace_id: pin.workspace_id,
      workflow_id: pin.workflow_id,
      workflow_version_id: pin.workflow_version_id,
      version: version ? Number(version.version) : null,
    });
  }
  return { ok: true, status: 200, pins: out };
}

async function upgradeWorkspacePin(db, { actorId, actorRoles, projectId, workspaceId, workflowId, workflowVersionId, actor }) {
  if (!actorId || !String(actorId).trim()) {
    return { ok: false, status: 400, error: 'bad_request', message: 'actor_id is required.' };
  }
  const resolved = await resolvePinWorkspace(db, actor, projectId, workspaceId);
  if (!resolved.ok) return resolved;
  // Session-only, like every other management mutation (ticket
  // 119cbdf3, S4): visibility resolved first (404 above), then an
  // API key — scoped or not, manager or not — answers 403
  // session_required. Keys do not mutate management state.
  if (actor && actor.auth_type === 'api_key') {
    return {
      ok: false, status: 403, error: 'session_required',
      message: 'Workspace management requires a signed-in session; an API key cannot upgrade a workflow pin.',
    };
  }
  // Management gate (ticket 119cbdf3, S4): admin member or
  // pm-assignment member. Without an actor (internal callers,
  // pre-S2 tests) the historical admin check decides, as before.
  const mayUpgrade = actor
    ? isWorkspaceManager(actor, actorRoles, workspaceId)
    : Array.isArray(actorRoles) && actorRoles.includes('admin');
  if (!mayUpgrade) {
    return { ok: false, status: 403, error: 'wrong_role', message: 'Only a Workspace manager (an Admin member, or a member holding a PM assignment in this Workspace) may upgrade a Workspace workflow pin.' };
  }
  const cleanWorkflowId = workflowId === undefined || workflowId === null || !String(workflowId).trim()
    ? null
    : String(workflowId).trim();
  if (!cleanWorkflowId) {
    return { ok: false, status: 400, error: 'bad_request', message: 'workflow_id is required.' };
  }
  const included = await includedWorkflows(db, projectId);
  const workflow = included.find((w) => w.id === cleanWorkflowId);
  if (!workflow) {
    return { ok: false, status: 404, error: 'workflow_not_found', message: 'Workflow not found.' };
  }
  let version = null;
  const cleanVersionId = workflowVersionId === undefined || workflowVersionId === null || !String(workflowVersionId).trim()
    ? null
    : String(workflowVersionId).trim();
  if (cleanVersionId) {
    version = await getWorkflowVersion(db, cleanVersionId);
    if (!version || version.workflow_id !== cleanWorkflowId) {
      return { ok: false, status: 400, error: 'unknown_workflow_version', message: 'That version does not belong to this workflow.' };
    }
  } else {
    version = await ensureWorkflowVersion(db, workflow, actorId);
    if (!version) {
      return { ok: false, status: 404, error: 'workspace_not_found', message: 'Workspace not found.' };
    }
  }
  const pin = await setWorkspacePin(db, {
    workspaceId, workflowId: cleanWorkflowId, workflowVersionId: version.id,
  });
  if (!pin) {
    return { ok: false, status: 404, error: 'workspace_not_found', message: 'Workspace not found.' };
  }
  // Human members gain assignments for their own workflow roles in
  // the upgraded workflow (a new version may add roles); agent
  // slots stay explicit, exactly as in provisionWorkspaceWorkflow.
  const members = await workspaceMemberUsers(db, workspaceId);
  for (const member of members) {
    if (member.kind !== 'human') continue;
    await addRoleAssignments(db, {
      workspaceId, workflowIds: [cleanWorkflowId], userId: member.id, roles: member.roles,
    });
  }
  return {
    ok: true,
    status: 200,
    pin: {
      workspace_id: pin.workspace_id,
      workflow_id: pin.workflow_id,
      workflow_version_id: pin.workflow_version_id,
      version: Number(version.version),
    },
  };
}

// --- Backfill verification ---
//
// Counts before/after per Project, zero rows lost or
// double-assigned, unmappable keys listed by id/prefix only (never
// values). The queries are plain selects and the counting happens
// here, so the logic is unit-testable against production-shaped
// seed data; the runbook in design doc ch. 45 carries the same
// checks as SQL for the live database. `ok` is false when any
// Project lacks exactly one default Workspace, any project row
// (ticket/document/key) sits outside its Project's default
// Workspace, or any project-assigned user is not a member of it.
// Legacy-unscoped rows (NULL project) and unmappable keys (owner
// has no project) are reported, not failures: they keep today's
// visibility by locked decision.
async function verifyBackfill(db) {
  const [projects, workspaces, tickets, documents, users, members, keys] = await Promise.all([
    db.query('SELECT id FROM projects ORDER BY created_at ASC, id ASC'),
    db.query('SELECT id, project_id, is_default FROM workspaces'),
    db.query('SELECT id, project_id, workspace_id FROM tickets'),
    db.query('SELECT id, project_id, workspace_id FROM documents'),
    db.query('SELECT id, project_id, kind FROM users'),
    db.query('SELECT workspace_id, user_id FROM workspace_members'),
    db.query('SELECT id, key_prefix, user_id, workspace_id, revoked_at FROM api_keys'),
  ]);
  const problems = [];
  const memberSet = new Set(members.rows.map((m) => `${m.workspace_id}:${m.user_id}`));
  const userById = new Map(users.rows.map((u) => [u.id, u]));

  const perProject = projects.rows.map((project) => {
    const defaults = workspaces.rows.filter((w) => w.project_id === project.id && w.is_default);
    if (defaults.length !== 1) {
      problems.push(`project ${project.id} has ${defaults.length} default Workspaces, expected exactly 1`);
    }
    const defaultId = defaults.length === 1 ? defaults[0].id : null;
    const inProject = (row) => row.project_id === project.id;
    const inDefault = (row) => defaultId !== null && row.workspace_id === defaultId;
    const projectTickets = tickets.rows.filter(inProject);
    const projectDocuments = documents.rows.filter(inProject);
    const projectUsers = users.rows.filter(inProject);
    const projectKeys = keys.rows.filter((k) => {
      const owner = userById.get(k.user_id);
      return owner && owner.project_id === project.id;
    });
    for (const t of projectTickets) {
      if (!inDefault(t)) problems.push(`ticket ${t.id} is in project ${project.id} but not in its default Workspace`);
    }
    for (const d of projectDocuments) {
      if (!inDefault(d)) problems.push(`document ${d.id} is in project ${project.id} but not in its default Workspace`);
    }
    for (const u of projectUsers) {
      if (!defaultId || !memberSet.has(`${defaultId}:${u.id}`)) {
        problems.push(`user ${u.id} is assigned to project ${project.id} but is not a member of its default Workspace`);
      }
    }
    for (const k of projectKeys) {
      if (!inDefault(k)) problems.push(`api_key ${k.id} (${k.key_prefix}) owner is in project ${project.id} but the key is not scoped to its default Workspace`);
    }
    return {
      project_id: project.id,
      default_workspace_id: defaultId,
      tickets: projectTickets.length,
      tickets_in_default: projectTickets.filter(inDefault).length,
      documents: projectDocuments.length,
      documents_in_default: projectDocuments.filter(inDefault).length,
      agents: projectUsers.filter((u) => u.kind === 'agent').length,
      members: defaultId ? members.rows.filter((m) => m.workspace_id === defaultId).length : 0,
      keys: projectKeys.length,
      keys_scoped: projectKeys.filter(inDefault).length,
    };
  });

  const legacy = {
    tickets: tickets.rows.filter((t) => !t.project_id).length,
    documents: documents.rows.filter((d) => !d.project_id).length,
  };
  // Unmappable keys: active keys still NULL-scope because their
  // owner has no project. Id and prefix only — never the value.
  const unmappableKeys = keys.rows
    .filter((k) => !k.revoked_at && !k.workspace_id)
    .filter((k) => {
      const owner = userById.get(k.user_id);
      return !owner || !owner.project_id;
    })
    .map((k) => ({ id: k.id, key_prefix: k.key_prefix, user_id: k.user_id }));

  return { ok: problems.length === 0, problems, projects: perProject, legacy, unmappable_keys: unmappableKeys };
}

module.exports = {
  WORKFLOW_ROLES,
  defaultWorkspaceForProject,
  getWorkspace,
  projectWorkflowIds,
  includedWorkflows,
  isMissingTableError,
  definitionSnapshotFromRow,
  getWorkflowVersion,
  safeVersionRows,
  latestWorkflowVersion,
  listWorkflowVersionRows,
  publishWorkflowVersion,
  ensureWorkflowVersion,
  getWorkspacePin,
  listWorkspacePinRows,
  ensureWorkspacePin,
  setWorkspacePin,
  workspaceMemberUsers,
  addWorkspaceMember,
  addRoleAssignments,
  addSlotAssignments,
  provisionWorkspaceWorkflow,
  ensureDefaultWorkspace,
  listWorkspacePins,
  upgradeWorkspacePin,
  actorWorkspaces,
  actorRoleAssignments,
  isWorkspaceMember,
  hasWorkflowRole,
  resolveActorContext,
  contextIsMember,
  contextHasWorkflowRole,
  isWorkspaceManager,
  memberWorkspaceIds,
  readVisibleWorkspaceIds,
  rowVisibleTo,
  filterVisible,
  memberRowVisibleTo,
  actorProjectIds,
  memberActorProjectIds,
  hasAnyRoleAssignment,
  checkScopedRole,
  resolveCreationWorkspace,
  verifyBackfill,
};
