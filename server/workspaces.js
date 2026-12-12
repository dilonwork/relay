// Relay Workspace service: default Workspace provisioning, membership
// and workflow-scoped role queries, actor context, backfill
// verification (ticket f9f34724, S1 of the Workspace split, design
// doc ch. 45).
//
// A Project is the flow template; a Workspace under it is the
// tenant/team instance that owns members, tickets, documents and
// scoped API keys. S1 lands the data/auth model behavior-preserving:
// this module provisions default Workspaces and exposes membership /
// role / key-scope context, but nothing enforces it yet — visibility
// and role enforcement is S2. No endpoint behavior changes here.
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
  if (existing) return existing;
  const { rows } = await db.query(
    `INSERT INTO workspaces (project_id, name, is_default, created_by)
     VALUES ($1, 'Default', TRUE, $2) ON CONFLICT DO NOTHING RETURNING *`,
    [projectId, createdBy || null]
  );
  // ON CONFLICT DO NOTHING returns no row when a concurrent creator
  // won the race; the default exists either way, so re-read it.
  const workspace = rows[0] || (await defaultWorkspaceForProject(db, projectId));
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
  return workspace;
}

// --- Actor context (S1: exposed, not enforced) ---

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
// memberships, workflow-scoped role assignments, and the API key's
// Workspace scope (null for a session, and for a legacy-unscoped
// key whose owner has no project). A scoped key restricts its actor
// to that Workspace even when the user is a member of several —
// S2 enforces that; S1 only carries the fact.
async function resolveActorContext(db, user, keyWorkspaceId) {
  const [memberships, roleAssignments] = await Promise.all([
    actorWorkspaces(db, user.id),
    actorRoleAssignments(db, user.id),
  ]);
  return {
    user_id: user.id,
    memberships,
    role_assignments: roleAssignments,
    key_workspace_id: keyWorkspaceId || null,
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
  addWorkspaceMember,
  addRoleAssignments,
  ensureDefaultWorkspace,
  actorWorkspaces,
  actorRoleAssignments,
  isWorkspaceMember,
  hasWorkflowRole,
  resolveActorContext,
  contextIsMember,
  contextHasWorkflowRole,
  verifyBackfill,
};
