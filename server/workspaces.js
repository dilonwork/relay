// Relay Workspace service: default Workspace provisioning, membership
// and workflow-scoped role queries, actor context, backfill
// verification, and the S2 enforcement predicates (ticket f9f34724
// S1, ticket fdc8d948 S2 of the Workspace split, design doc ch. 45).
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
async function resolveActorContext(db, user, keyWorkspaceId, authType) {
  const [memberships, roleAssignments] = await Promise.all([
    actorWorkspaces(db, user.id),
    actorRoleAssignments(db, user.id),
  ]);
  return {
    user_id: user.id,
    memberships,
    role_assignments: roleAssignments,
    key_workspace_id: keyWorkspaceId || null,
    auth_type: authType || null,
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

// --- S2 enforcement (ticket fdc8d948, design doc ch. 45) ---
//
// Every service entry point takes the actor context requireAuth
// resolved (`req.actor`) as an optional `actor` argument. An absent
// actor means "no Workspace enforcement" — internal callers and the
// pre-S2 service tests keep today's behavior, exactly like a null
// assignedProjectId skips the project-scope check. The HTTP layer
// always passes the context, so every endpoint enforces.
//
// The visible Workspace set for an actor:
// - session: every Workspace the user is a member of;
// - scoped API key: its one Workspace, and only while the owner is
//   still a member of it (removing the membership kills the key's
//   reach; locked decision 6). In the degraded context (Workspace
//   tables missing, memberships unknown rather than known-empty)
//   the key's scope alone decides, so a scoped key keeps working
//   through the migration window S1 made safe;
// - legacy-unscoped API key (NULL scope): no Workspace at all —
//   legacy-unscoped data only, until explicitly scoped (decision 6).
// A row with workspace_id NULL is legacy-unscoped and stays visible
// to every authenticated actor (decision 1: today's visibility, no
// regression — duty agents keep seeing pre-Workspace tickets). A
// row in a Workspace is visible only when that Workspace is in the
// actor's visible set; anything else is indistinguishable from
// nonexistent (404, decision 4) — including for a Project
// maintainer or admin who is not a member (decision 3, no
// break-glass; human admins are members of every default Workspace,
// so Dylan's access is unchanged).
function visibleWorkspaceIds(actor) {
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

function rowVisibleTo(actor, row) {
  if (!actor) return true;
  if (!row || !row.workspace_id) return true;
  return visibleWorkspaceIds(actor).has(row.workspace_id);
}

function filterVisible(actor, rows) {
  if (!actor) return rows;
  const visible = visibleWorkspaceIds(actor);
  return (rows || []).filter((row) => !row.workspace_id || visible.has(row.workspace_id));
}

// Projects in which the actor can see Workspace data (a visible
// Workspace belongs to the Project). Null when there is no actor
// (no enforcement). Template-level reads (project list/detail,
// workflow definitions) stay visible to everyone — template editing
// rights are separate from data access (decision 3) — but counts
// and project-scoped template rows use this set so nothing about a
// Workspace the actor cannot see leaks through an aggregate.
function actorProjectIds(actor) {
  if (!actor) return null;
  const visible = visibleWorkspaceIds(actor);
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
//   the key's preserved scope (visibleWorkspaceIds), so a duty key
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
// is unchanged.
async function resolveCreationWorkspace(db, actor, { projectId, workspaceId }) {
  const cleanWorkspaceId = workspaceId === undefined || workspaceId === null || !String(workspaceId).trim()
    ? null
    : String(workspaceId).trim();
  const cleanProjectId = projectId === undefined || projectId === null || !String(projectId).trim()
    ? null
    : String(projectId).trim();
  const notFound = {
    ok: false, status: 404, error: 'workspace_not_found', message: 'Workspace not found.',
  };
  if (actor && actor.degraded) {
    if (cleanWorkspaceId) {
      if (actor.key_workspace_id && cleanWorkspaceId === actor.key_workspace_id) {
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
    if (actor && !visibleWorkspaceIds(actor).has(workspace.id)) return notFound;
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
  if (actor && !visibleWorkspaceIds(actor).has(workspace.id)) return notFound;
  return { ok: true, workspaceId: workspace.id, projectId: cleanProjectId };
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
  visibleWorkspaceIds,
  rowVisibleTo,
  filterVisible,
  actorProjectIds,
  hasAnyRoleAssignment,
  checkScopedRole,
  resolveCreationWorkspace,
  verifyBackfill,
};
