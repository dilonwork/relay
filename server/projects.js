// Relay project service: create / list / get / assign tickets to projects.
// Takes a `db` object with the same interface as server/database.js:
//   db.query(text, params) and db.withTransaction(fn).
// Tests inject an in-memory fake with that interface, so no live database
// is needed to test the service logic.
//
// Projects are a formal list (Project view, 2026-11-11): the PM or an
// Admin creates them (name + description). A ticket belongs to one
// project; tickets created before projects existed are uncategorized
// (project_id NULL) and can be assigned later. Project assignment is a
// PM concern — the same role that creates tickets — so only the PM may
// move a ticket between projects (or back to uncategorized).
//
// A project name is unique: the database index is the final authority,
// and a collision answers 409 (same convention as auth.js usernames).
//
// A project is internal or external (ticket 0f26169c, migration 019).
// Internal projects use internal agents, assigned later. External
// projects are created together with one role agent per role in the
// configured flow — the workflow the project chooses at creation, or
// the built-in 14-state flow when it chooses none — each with its own
// API key and onboarding package, all inside one transaction with the
// project itself. The project prompt bundle (ticket 883eee58) is
// built once per project and shared by every role agent: it is
// project-level, not role-level.
const auth = require('./auth');
const onboarding = require('./onboarding');
const workflows = require('./workflows');
const workspaces = require('./workspaces');

const PROJECT_TYPES = ['internal', 'external'];

// Onboarding modes (ticket 20559c3f): the values live in
// server/onboarding.js; this module reuses that list so the two
// cannot drift apart.
const ONBOARDING_MODES = onboarding.ONBOARDING_MODES;

// The project-name slug used for auto-created role agents:
// lowercase, non-alphanumerics become one hyphen, no leading or
// trailing hyphen. A name with no alphanumerics at all falls back to
// 'project' (the username check below still applies).
function slugifyProjectName(name) {
  const slug = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || 'project';
}

// A free username for a role agent: <slug>-<role>, with a numeric
// suffix when the plain form is taken (two different project names
// can slug to the same string). Returns null when all ten tries are
// taken — the caller aborts the creation rather than guessing.
async function uniqueAgentUsername(db, base) {
  for (let i = 1; i <= 10; i++) {
    const candidate = i === 1 ? base : `${base}-${i}`;
    const existing = await auth.findUserByUsername(db, candidate);
    if (!existing) return candidate;
  }
  return null;
}

// Abort the creation transaction, carrying the service result out:
// returning an error object from inside withTransaction would commit
// the partial state (the project without its agents), so a failed
// step throws and the outer catch turns it back into the result.
function abort(result) {
  const err = new Error(result.message || result.error);
  err.result = result;
  throw err;
}

// S1 (ticket f9f34724): a provisioned role agent joins the
// Project's default Workspace with a role assignment for each of
// the Project's workflows — the same state the migration 036
// backfill produces for pre-existing agents. S2 enforces
// membership, so provisioning must keep the data model converged.
async function joinDefaultWorkspace(client, { projectId, workspaceId, userId, roles }) {
  const workflowIds = await workspaces.projectWorkflowIds(client, projectId);
  await workspaces.addWorkspaceMember(client, workspaceId, userId);
  await workspaces.addRoleAssignments(client, { workspaceId, workflowIds, userId, roles });
}

// A project chooses its workflow at creation (design doc ch. 19):
// workflowId is optional and is stored as the project's chosen
// workflow (projects.workflow_id); new tickets on the project follow
// it unless they name another workflow. Only a Global workflow can
// be chosen here — the project does not exist yet, so no workflow
// can belong to it. Without a workflow the project has none, and
// external role agents come from the built-in flow instead.
async function createProject(db, { actorId, actorRoles, name, description, type, workflowId, origin }) {
  if (!actorRoles || (!actorRoles.includes('pm') && !actorRoles.includes('admin'))) {
    return { ok: false, status: 403, error: 'wrong_role', message: 'Only the PM or an Admin may create a project.' };
  }
  if (!actorId || !String(actorId).trim()) {
    return { ok: false, status: 400, error: 'bad_request', message: 'actor_id is required.' };
  }
  if (!name || !String(name).trim()) {
    return { ok: false, status: 400, error: 'bad_request', message: 'name is required.' };
  }
  const cleanName = String(name).trim();
  const cleanDescription = description === undefined || description === null ? '' : String(description).trim();
  const cleanType = type === undefined || type === null || type === '' ? 'internal' : type;
  if (!PROJECT_TYPES.includes(cleanType)) {
    return { ok: false, status: 400, error: 'bad_request', message: `Type must be one of: ${PROJECT_TYPES.join(', ')}.` };
  }
  const cleanWorkflowId = workflowId === undefined || workflowId === null || !String(workflowId).trim()
    ? null
    : String(workflowId).trim();
  if (cleanWorkflowId) {
    const found = await workflows.getWorkflow(db, cleanWorkflowId);
    if (!found.ok) {
      return { ok: false, status: found.status, error: found.error, message: found.message };
    }
    if (found.workflow.project_id) {
      return { ok: false, status: 400, error: 'workflow_project_mismatch', message: 'A project can only choose a Global workflow at creation.' };
    }
  }
  try {
    return await db.withTransaction(async (client) => {
      const { rows } = await client.query(
        'INSERT INTO projects (name, description, type, workflow_id, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING *',
        [cleanName, cleanDescription, cleanType, cleanWorkflowId, String(actorId).trim()]
      );
      const project = rows[0];
      // S1 (ticket f9f34724): the Project's default Workspace is
      // created in the same transaction, for internal and external
      // projects alike. Creator/human-admin membership follows the
      // backfill rules; the existing creation response is unchanged.
      const workspace = await workspaces.ensureDefaultWorkspace(client, {
        projectId: project.id, createdBy: actorId,
      });
      if (cleanType === 'internal') {
        return { ok: true, status: 201, project, agents: [] };
      }
      const definition = cleanWorkflowId
        ? await workflows.getWorkflowDefinition(client, cleanWorkflowId)
        : workflows.builtinDefinition();
      const roles = workflows.flowRolesFromDefinition(definition || workflows.builtinDefinition());
      // The project prompt bundle is built once per project and
      // shared by every role agent (it is project-level, not
      // role-level); each agent's package carries the same bundle.
      const bundle = await onboarding.buildProjectPromptBundle(client, { projectId: project.id, origin });
      if (!bundle.ok) abort(bundle);
      const slug = slugifyProjectName(cleanName);
      const agents = [];
      for (const role of roles) {
        const base = `${slug}-${role}`;
        const username = await uniqueAgentUsername(client, base);
        if (!username) {
          abort({ ok: false, status: 409, error: 'username_taken', message: `No free username for role agent ${base}.` });
        }
        const created = await auth.createAgentTx(client, {
          username,
          displayName: `${cleanName} ${onboarding.roleLabel(role)}`,
          role,
          projectId: project.id,
          // Ticket 46af7899: the acting admin is recorded as the new
          // key's created_by (who issued it).
          createdBy: actorId,
          // S1 (ticket f9f34724): the role agent's key is scoped to
          // the Project's default Workspace.
          workspaceId: workspace.id,
        });
        if (!created.ok) abort(created);
        await joinDefaultWorkspace(client, {
          projectId: project.id, workspaceId: workspace.id, userId: created.user.id, roles: [role],
        });
        const doc = await onboarding.buildOnboardingDocument(client, { projectId: project.id, role });
        if (!doc.ok) abort(doc);
        agents.push({
          user: created.user,
          key: created.key,
          onboarding: {
            markdown: doc.document.markdown,
            generated_at: doc.document.generated_at,
            chat_room: doc.chat_room,
            prompt_bundle: {
              markdown: bundle.bundle.markdown,
              generated_at: bundle.bundle.generated_at,
              base_url: bundle.base_url,
            },
          },
        });
      }
      return { ok: true, status: 201, project, agents };
    });
  } catch (err) {
    if (err.result) return err.result;
    if (err.code === '23505') {
      return { ok: false, status: 409, error: 'project_name_taken', message: `Project name ${cleanName} is already taken.` };
    }
    throw err;
  }
}

// Change a project's type between internal and external (ticket
// e21dda61). Admin-only. The whole flip — the type UPDATE plus any
// provisioning — runs in ONE transaction, aborting on failure like
// createProject, so a project never ends up external without its
// agents, or with agents but no type flip.
//
// external -> internal (decision D1): KEEP the agents and their keys.
// The type flip itself stops external onboarding: both onboarding
// builders return 400 not_external for an internal project, so no
// extra code is needed here. The agents keep their project
// assignments, their keys keep working, and in-progress tickets
// assigned to them are undisturbed. The flip is fully reversible:
// flipping back to external re-enables onboarding immediately,
// because the builders generate from the live definitions on every
// call, and the existing agents mean no duplicate provisioning.
//
// internal -> external (decision D2): reuse the creation branch,
// idempotently. Same roles (the project's chosen workflow, or the
// built-in flow when none), same username scheme
// `<slug>-<role>` with numeric suffix, same one-time keys +
// onboarding package in the response. Only roles that lack an ACTIVE
// agent in this project get one: a role agent that already exists and
// is active (flipped back, or manually created) is never duplicated
// and its key is never re-issued — keys are shown once. A role whose
// only agent is deactivated counts as missing: the deactivated
// agent's key is dead (resolveApiKey returns null for a deactivated
// user), so the flip provisions a fresh agent with a new one-time key
// instead of leaving the role keyless. The old agent is left alone —
// deactivation is an explicit admin action, never undone by a flip.
// The prompt bundle is built only
// when at least one agent is actually created; when every role
// already has an active agent the flip is just the type UPDATE.
async function updateProjectType(db, { actorId, actorRoles, projectId, type, origin }) {
  if (!actorRoles || !actorRoles.includes('admin')) {
    return { ok: false, status: 403, error: 'wrong_role', message: 'Only an Admin may change a project type.' };
  }
  if (!actorId || !String(actorId).trim()) {
    return { ok: false, status: 400, error: 'bad_request', message: 'actor_id is required.' };
  }
  if (!PROJECT_TYPES.includes(type)) {
    return { ok: false, status: 400, error: 'bad_request', message: `Type must be one of: ${PROJECT_TYPES.join(', ')}.` };
  }
  try {
    return await db.withTransaction(async (client) => {
      const { rows } = await client.query(
        'SELECT * FROM projects WHERE id = $1 FOR UPDATE',
        [String(projectId).trim()]
      );
      const project = rows[0];
      if (!project) {
        return { ok: false, status: 404, error: 'project_not_found', message: 'Project not found.' };
      }
      if (project.type === type) {
        return { ok: true, status: 200, project, agents: [] };
      }
      const { rows: updatedRows } = await client.query(
        'UPDATE projects SET type = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING *',
        [type, project.id]
      );
      const updated = updatedRows[0];
      if (type === 'internal') {
        return { ok: true, status: 200, project: updated, agents: [] };
      }
      const definition = updated.workflow_id
        ? await workflows.getWorkflowDefinition(client, updated.workflow_id)
        : workflows.builtinDefinition();
      const roles = workflows.flowRolesFromDefinition(definition || workflows.builtinDefinition());
      const { rows: existingRows } = await client.query(
        'SELECT * FROM users WHERE project_id = $1 AND kind = $2',
        [updated.id, 'agent']
      );
      const missing = roles.filter((role) => !existingRows.some(
        (u) => u.is_active && (u.roles || []).includes(role)
      ));
      if (missing.length === 0) {
        return { ok: true, status: 200, project: updated, agents: [] };
      }
      // S1 (ticket f9f34724): provisioned role agents join the
      // Project's default Workspace (created here when a pre-S1
      // Project has none yet) and their keys are scoped to it.
      const workspace = await workspaces.ensureDefaultWorkspace(client, {
        projectId: updated.id, createdBy: actorId,
      });
      // The project prompt bundle is built once per project and
      // shared by every role agent (it is project-level, not
      // role-level); each agent's package carries the same bundle.
      const bundle = await onboarding.buildProjectPromptBundle(client, { projectId: updated.id, origin });
      if (!bundle.ok) abort(bundle);
      const slug = slugifyProjectName(updated.name);
      const agents = [];
      for (const role of missing) {
        const base = `${slug}-${role}`;
        const username = await uniqueAgentUsername(client, base);
        if (!username) {
          abort({ ok: false, status: 409, error: 'username_taken', message: `No free username for role agent ${base}.` });
        }
        const created = await auth.createAgentTx(client, {
          username,
          displayName: `${updated.name} ${onboarding.roleLabel(role)}`,
          role,
          projectId: updated.id,
          // Ticket 46af7899: the acting admin is recorded as the new
          // key's created_by (who issued it).
          createdBy: actorId,
          // S1 (ticket f9f34724): scope the key to the default
          // Workspace, like project creation.
          workspaceId: workspace.id,
        });
        if (!created.ok) abort(created);
        await joinDefaultWorkspace(client, {
          projectId: updated.id, workspaceId: workspace.id, userId: created.user.id, roles: [role],
        });
        const doc = await onboarding.buildOnboardingDocument(client, { projectId: updated.id, role });
        if (!doc.ok) abort(doc);
        agents.push({
          user: created.user,
          key: created.key,
          onboarding: {
            markdown: doc.document.markdown,
            generated_at: doc.document.generated_at,
            chat_room: doc.chat_room,
            prompt_bundle: {
              markdown: bundle.bundle.markdown,
              generated_at: bundle.bundle.generated_at,
              base_url: bundle.base_url,
            },
          },
        });
      }
      return { ok: true, status: 200, project: updated, agents };
    });
  } catch (err) {
    if (err.result) return err.result;
    throw err;
  }
}

// Change a project's onboarding mode between 'platform' and
// 'one-agent' (ticket 20559c3f, D4). Admin-only, same rule as the
// e21dda61 type flip. The mode only selects which onboarding
// narrative the document builders generate — 'platform' keeps the
// shown-once key flow, 'one-agent' adds the split-chatroom handoff
// section — so the change is a single UPDATE: no agents are created
// or removed, no key is issued, and the version fingerprint is
// mode-agnostic (it does not change). Flipping to the same mode is
// a no-op returning the unchanged project.
async function updateProjectOnboardingMode(db, { actorId, actorRoles, projectId, onboardingMode }) {
  if (!actorRoles || !actorRoles.includes('admin')) {
    return { ok: false, status: 403, error: 'wrong_role', message: 'Only an Admin may change a project onboarding mode.' };
  }
  if (!actorId || !String(actorId).trim()) {
    return { ok: false, status: 400, error: 'bad_request', message: 'actor_id is required.' };
  }
  if (!ONBOARDING_MODES.includes(onboardingMode)) {
    return { ok: false, status: 400, error: 'bad_request', message: `Onboarding mode must be one of: ${ONBOARDING_MODES.join(', ')}.` };
  }
  const { rows } = await db.query(
    'SELECT * FROM projects WHERE id = $1',
    [String(projectId).trim()]
  );
  const project = rows[0];
  if (!project) {
    return { ok: false, status: 404, error: 'project_not_found', message: 'Project not found.' };
  }
  // A row written before migration 030 has no column value; it reads
  // as 'platform', the same default the migration applies.
  if (onboarding.projectOnboardingMode(project) === onboardingMode) {
    return { ok: true, status: 200, project };
  }
  const { rows: updatedRows } = await db.query(
    'UPDATE projects SET onboarding_mode = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING *',
    [onboardingMode, project.id]
  );
  return { ok: true, status: 200, project: updatedRows[0] };
}

// Pre-provision one role agent for an external project, WITHOUT a
// key (ticket 20559c3f, D2): the announcement step of one-agent
// mode. The identity binding (account ↔ project + role) exists from
// pre-provisioning; the credential is minted later, at binding time,
// via the existing create-key endpoint, and Dylan hands it over in
// the chatroom. Admin-only. The role must be a workflow role; the
// project must exist and be external; a role that already has an
// ACTIVE agent in the project is a duplicate (409 username_taken,
// the same error as the creation path). A role whose only agent is
// deactivated counts as missing — the deactivated agent's key is
// dead — so provisioning proceeds and the username takes a numeric
// suffix when the plain form is taken, exactly like the type flip.
// The response carries the account and NO key property at all.
async function preprovisionProjectAgent(db, { actorId, actorRoles, projectId, role, actor }) {
  if (!actorRoles || !actorRoles.includes('admin')) {
    return { ok: false, status: 403, error: 'wrong_role', message: 'Only an Admin may pre-provision a project agent.' };
  }
  if (!actorId || !String(actorId).trim()) {
    return { ok: false, status: 400, error: 'bad_request', message: 'actor_id is required.' };
  }
  if (!role || !auth.WORKFLOW_ROLES.includes(role)) {
    return { ok: false, status: 400, error: 'bad_request', message: `Role must be one of: ${auth.WORKFLOW_ROLES.join(', ')}.` };
  }
  return db.withTransaction(async (client) => {
    const { rows } = await client.query(
      'SELECT * FROM projects WHERE id = $1 FOR UPDATE',
      [String(projectId).trim()]
    );
    const project = rows[0];
    if (!project) {
      return { ok: false, status: 404, error: 'project_not_found', message: 'Project not found.' };
    }
    if (project.type !== 'external') {
      return { ok: false, status: 400, error: 'not_external', message: 'Pre-provisioning is for external projects only.' };
    }
    // Workspace enforcement (ticket fdc8d948, S2): provisioning an
    // agent into a Project's default Workspace requires membership
    // in it — no admin break-glass (locked decision 3). Human
    // admins are members of every default Workspace, so Dylan's
    // flow is unchanged; a non-member admin gets the same 404 as a
    // nonexistent Project.
    if (actor) {
      const workspace = await workspaces.defaultWorkspaceForProject(client, project.id);
      if (!workspace || !workspaces.visibleWorkspaceIds(actor).has(workspace.id)) {
        return { ok: false, status: 404, error: 'project_not_found', message: 'Project not found.' };
      }
    }
    const { rows: existingRows } = await client.query(
      'SELECT * FROM users WHERE project_id = $1 AND kind = $2',
      [project.id, 'agent']
    );
    if (existingRows.some((u) => u.is_active && (u.roles || []).includes(role))) {
      return { ok: false, status: 409, error: 'username_taken', message: `A ${onboarding.roleLabel(role)} agent already exists for this project.` };
    }
    const slug = slugifyProjectName(project.name);
    const base = `${slug}-${role}`;
    const username = await uniqueAgentUsername(client, base);
    if (!username) {
      return { ok: false, status: 409, error: 'username_taken', message: `No free username for role agent ${base}.` };
    }
    const created = await auth.createAgentTx(client, {
      username,
      displayName: `${project.name} ${onboarding.roleLabel(role)}`,
      role,
      projectId: project.id,
      skipKey: true,
      // Ticket 46af7899: no key is issued here (skipKey), so this is
      // unused — passed for uniformity with the other call sites.
      createdBy: actorId,
    });
    if (!created.ok) return created;
    // S1 (ticket f9f34724): the pre-provisioned agent joins the
    // Project's default Workspace with its role assignment now; the
    // key minted later at binding time is scoped to the default
    // Workspace by createApiKey (ticket fdc8d948, S2).
    const workspace = await workspaces.ensureDefaultWorkspace(client, {
      projectId: project.id, createdBy: actorId,
    });
    await joinDefaultWorkspace(client, {
      projectId: project.id, workspaceId: workspace.id, userId: created.user.id, roles: [role],
    });
    return { ok: true, status: 201, user: created.user };
  });
}

// Every project with its ticket count and its agent count, oldest
// first. The counts are cast to int so the JSON carries numbers, not
// pg bigint strings. agent_count counts agent-kind accounts assigned
// to the project (the role agents of an external project, plus any
// agent assigned later).
//
// Workspace enforcement (ticket fdc8d948, S2): the Project itself is
// a flow template and stays listed for everyone (template editing
// rights are separate from data access, locked decision 3), but
// ticket_count counts only tickets the actor can see — a Project
// whose Workspaces the actor does not belong to reports the legacy
// tickets in it and nothing else, so the count leaks neither
// existence nor volume of private work. agent_count is template
// metadata (how many role agents the flow provisions) and is not
// filtered. Without an actor the counts are the full ones, as
// before S2.
async function listProjects(db, actor) {
  const { rows } = await db.query(
    `SELECT p.*,
            (SELECT COUNT(*)::int FROM users u WHERE u.project_id = p.id AND u.kind = 'agent') AS agent_count
     FROM projects p ORDER BY p.created_at ASC, p.id ASC`
  );
  const { rows: ticketRows } = await db.query(
    'SELECT project_id, workspace_id FROM tickets WHERE project_id IS NOT NULL'
  );
  const counts = new Map();
  for (const t of workspaces.filterVisible(actor, ticketRows)) {
    counts.set(t.project_id, (counts.get(t.project_id) || 0) + 1);
  }
  return rows.map((p) => ({ ...p, ticket_count: counts.get(p.id) || 0 }));
}

async function getProject(db, id) {
  const { rows } = await db.query('SELECT * FROM projects WHERE id = $1', [id]);
  return rows[0] || null;
}

// Move a ticket into a project, or back to uncategorized (projectId null
// or blank). The ticket row is locked for the check-then-update so two
// assignments cannot race.
async function assignTicketProject(db, { actorId, actorRoles, ticketId, projectId, actor }) {
  if (!actorRoles || !actorRoles.includes('pm')) {
    return { ok: false, status: 403, error: 'wrong_role', message: 'Only the PM may assign a ticket to a project.' };
  }
  if (!ticketId || !String(ticketId).trim()) {
    return { ok: false, status: 400, error: 'bad_request', message: 'ticket_id is required.' };
  }
  const target = projectId === undefined || projectId === null || !String(projectId).trim()
    ? null
    : String(projectId).trim();

  return db.withTransaction(async (client) => {
    const { rows } = await client.query(
      'SELECT * FROM tickets WHERE id = $1 FOR UPDATE',
      [String(ticketId).trim()]
    );
    const ticket = rows[0];
    // Workspace visibility (ticket fdc8d948, S2): moving a ticket
    // the actor cannot see answers exactly like a nonexistent
    // ticket — 404, never 403 (locked decision 4).
    if (!ticket || !workspaces.rowVisibleTo(actor, ticket)) {
      return { ok: false, status: 404, error: 'ticket_not_found', message: 'Ticket not found.' };
    }
    if (target) {
      const { rows: projectRows } = await client.query(
        'SELECT * FROM projects WHERE id = $1',
        [target]
      );
      if (!projectRows[0]) {
        return { ok: false, status: 400, error: 'unknown_project', message: `Unknown project: ${target}.` };
      }
    }
    // S1 (ticket f9f34724): the ticket's Workspace follows its
    // Project — the target Project's default Workspace, or NULL
    // (legacy unscoped) when it goes back to uncategorized.
    // S2 (ticket fdc8d948): the actor must belong to the target
    // Workspace — filing a ticket into a Workspace you cannot see
    // answers the same 404 as a nonexistent Workspace, and a
    // Project with no default Workspace yet fails closed for an
    // enforcing actor instead of filing private work as legacy.
    let workspaceId = null;
    if (target) {
      const workspace = await workspaces.defaultWorkspaceForProject(client, target);
      if (actor && (!workspace || !workspaces.visibleWorkspaceIds(actor).has(workspace.id))) {
        return { ok: false, status: 404, error: 'workspace_not_found', message: 'Workspace not found.' };
      }
      workspaceId = workspace ? workspace.id : null;
    }
    const { rows: updatedRows } = await client.query(
      `UPDATE tickets SET project_id = $1, workspace_id = $2, updated_at = CURRENT_TIMESTAMP
       WHERE id = $3 RETURNING *`,
      [target, workspaceId, ticket.id]
    );
    return { ok: true, status: 200, ticket: updatedRows[0] };
  });
}

module.exports = {
  PROJECT_TYPES,
  ONBOARDING_MODES,
  slugifyProjectName,
  createProject,
  updateProjectType,
  updateProjectOnboardingMode,
  preprovisionProjectAgent,
  listProjects,
  getProject,
  assignTicketProject,
};
