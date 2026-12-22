// Relay project service: create / list / get / assign tickets to projects.
// Takes a `db` object with the same interface as server/database.js:
//   db.query(text, params) and db.withTransaction(fn).
// Tests inject an in-memory fake with that interface, so no live database
// is needed to test the service logic.
//
// Projects are a formal list (Project view, 2026-11-11): the PM or an
// Admin creates them (name + description) — from a signed-in session
// only; an API key is scoped to a Workspace and cannot create
// Projects (ticket fdc8d948, S2). A ticket belongs to one project;
// tickets created before projects existed are uncategorized
// (project_id NULL) and can be assigned later. Project assignment is a
// PM concern — the same role that creates tickets — so only the PM
// (or a member session Admin) may move a ticket between projects,
// and a Workspace ticket can never move back to uncategorized.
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
const crypto = require('node:crypto');
const auth = require('./auth');
const onboarding = require('./onboarding');
const workflows = require('./workflows');
const workspaces = require('./workspaces');
const { resolvePublicUrl } = require('./publicUrl');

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

// Generated agent usernames are capped at 60 characters (ticket
// 68d55f2d): the username rule allows 64, but the agent's first
// key is named "<username> key", so 60 leaves room for that
// suffix inside the 64-char key-name limit. Composed slugs
// (project + workspace + workflow + role) can exceed this with
// long names — the live failure composed 66 chars and the key
// mint failed the whole provisioning package.
const MAX_GENERATED_USERNAME_LENGTH = 60;

// Deterministically fit a composed username base into maxLength:
// short bases pass through unchanged (existing provisioning
// keeps its names); a long base keeps a readable head and its
// role tail, joined by a short hash of the full base so two
// bases that share a head still differ and re-running the same
// provisioning reproduces the same username.
function fitAgentUsernameBase(base, maxLength) {
  if (base.length <= maxLength) return base;
  const hash = crypto.createHash('sha256').update(base).digest('hex').slice(0, 6);
  const cut = base.lastIndexOf('-');
  const tail = cut > 0 ? base.slice(cut + 1) : '';
  // Role tails are short by construction; a pathological tail
  // (no hyphen, or one giant segment) falls back to head + hash.
  if (!tail || tail.length > 24) {
    const head = base.slice(0, maxLength - hash.length - 1).replace(/-+$/, '');
    return `${head}-${hash}`;
  }
  const headBudget = maxLength - tail.length - hash.length - 2;
  const head = base.slice(0, headBudget).replace(/-+$/, '');
  return `${head}-${hash}-${tail}`;
}

// A free username for a role agent: <slug>-<role>, with a numeric
// suffix when the plain form is taken (two different project names
// can slug to the same string). Returns null when all ten tries are
// taken — the caller aborts the creation rather than guessing.
// The base is fitted centrally here so every provisioning path
// (external createProject agents, type flip, pre-provisioning,
// provisionWorkflowAgents, provisionWorkspaceSlots) inherits the
// cap, with room reserved for the -2..-10 collision suffixes.
async function uniqueAgentUsername(db, base) {
  for (let i = 1; i <= 10; i++) {
    const suffix = i === 1 ? '' : `-${i}`;
    const candidate = fitAgentUsernameBase(base, MAX_GENERATED_USERNAME_LENGTH - suffix.length) + suffix;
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

// A provisioned role agent joins the Project's default Workspace
// holding exactly the workflow slots it was provisioned for
// (ticket 0dec4b81, S3): membership plus one role assignment per
// (workflow, role) slot. Slots are explicit — an agent provisioned
// for one workflow never silently gains another workflow's slot,
// so a multi-workflow Project's Topic Selection PM and Video
// Production PM stay different agents unless an admin assigns both
// slots deliberately. (Pre-S3 provisioning assigned every included
// workflow; the migration 036 backfill state for old agents is
// converged by the S5 merge for YouTube and by the deploy-time
// membership audit elsewhere.)
async function joinWorkspaceWithSlots(client, { workspaceId, userId, slots }) {
  await workspaces.addWorkspaceMember(client, workspaceId, userId);
  await workspaces.addSlotAssignments(client, { workspaceId, userId, slots });
}

// The slots one role holds across a Project's included workflows:
// one per included workflow whose flow uses the role. Used when a
// single agent is provisioned for a role across the whole Project
// (type flip, unaddressed pre-provisioning); workflow-addressed
// provisioning passes its one slot explicitly.
function slotsForRole(entries, role) {
  return entries
    .filter((e) => e.workflow && workflows.flowRolesFromDefinition(e.definition).includes(role))
    .map((e) => ({ workflowId: e.workflow.id, role }));
}

// A project chooses its workflow at creation (design doc ch. 19):
// workflowId is optional and is stored as the project's chosen
// workflow (projects.workflow_id); new tickets on the project follow
// it unless they name another workflow. Only a Global workflow can
// be chosen here — the project does not exist yet, so no workflow
// can belong to it. Without a workflow the project has none, and
// external role agents come from the built-in flow instead.
async function createProject(db, { actorId, actorRoles, name, description, type, workflowId, origin, actor }) {
  // Workspace enforcement (ticket fdc8d948, S2, Leader ruling): an
  // API key is scoped to one Workspace (or, legacy NULL-scope, to
  // legacy data only) — it must not mint a new Project, a new
  // default Workspace, role agents and fresh keys outside its
  // scope. Internal and external alike, every API-key actor is
  // rejected; Project creation is a session PM/Admin action, so
  // external-project keys are only ever returned to a session.
  // No actor (internal callers, pre-S2 tests) is unchanged.
  if (actor && actor.auth_type === 'api_key') {
    return {
      ok: false, status: 403, error: 'api_key_cannot_create_project',
      message: 'API keys are scoped to a Workspace and cannot create projects; project creation requires a signed-in PM or Admin session.',
    };
  }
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
        // S3 (ticket 0dec4b81): the agent holds the chosen
        // workflow's slot only (no slot for the built-in flow,
        // which has no workflow row). Workflows added to the
        // Project later provision their own agents — this agent
        // never silently gains their slots.
        await joinWorkspaceWithSlots(client, {
          workspaceId: workspace.id,
          userId: created.user.id,
          slots: cleanWorkflowId ? [{ workflowId: cleanWorkflowId, role }] : [],
        });
        const doc = await onboarding.buildOnboardingDocument(client, {
          projectId: project.id, role, workflowId: cleanWorkflowId || undefined, origin,
        });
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
async function updateProjectType(db, { actorId, actorRoles, projectId, type, origin, actor }) {
  // Credential issuance gate (ticket 1640fa7e review return),
  // mirroring createProject: flipping to external provisions the
  // missing role agents and returns their shown-once keys, so an
  // API-key actor — admin role included — is refused before
  // anything is created. The route mounts requireAdminSession on
  // any type flip; this is the service-level backstop for the
  // minting branch. No actor (internal callers, older tests) is
  // unchanged.
  if (type === 'external' && actor && actor.auth_type === 'api_key') {
    return {
      ok: false, status: 403, error: 'session_required',
      message: 'Flipping a project to external provisions role agents and issues their keys; it requires a signed-in admin session, not an API key.',
    };
  }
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
      // S3 (ticket 0dec4b81): provisioning covers EVERY included
      // workflow (owned plus chosen), slot by slot — a slot is a
      // (workflow, role) pair in the default Workspace. A slot is
      // filled when an active agent holds its assignment; the
      // chosen workflow's slot (and the built-in flow's roles) is
      // also filled by any active agent holding the role, the
      // pre-S3 rule, so a legacy agent is never duplicated. An
      // agent filling a chosen slot that way gains the assignment
      // (convergence, no key re-issue); other workflows' slots are
      // never granted to an existing agent by the flip — a missing
      // slot provisions its own agent, keeping per-workflow agents
      // separate.
      const workspace = await workspaces.ensureDefaultWorkspace(client, {
        projectId: updated.id, createdBy: actorId,
      });
      const entries = await workflows.includedDefinitions(client, updated.id, workspace.id);
      const effectiveEntries = entries.length > 0
        ? entries
        : [{ workflow: null, definition: workflows.builtinDefinition(), version: null }];
      const { rows: existingRows } = await client.query(
        'SELECT * FROM users WHERE project_id = $1 AND kind = $2',
        [updated.id, 'agent']
      );
      const activeAgents = existingRows.filter((u) => u.is_active);
      const { rows: assignmentRows } = await client.query(
        'SELECT * FROM workspace_role_assignments WHERE workspace_id = $1',
        [workspace.id]
      );
      const slotHeld = (workflowId, role) => assignmentRows.some(
        (a) => a.workflow_id === workflowId && a.role === role
          && activeAgents.some((u) => u.id === a.user_id)
      );
      const missingSlots = [];
      for (const entry of effectiveEntries) {
        const isChosen = !entry.workflow || entry.workflow.id === updated.workflow_id;
        for (const role of workflows.flowRolesFromDefinition(entry.definition)) {
          if (entry.workflow && slotHeld(entry.workflow.id, role)) continue;
          const roleAgent = activeAgents.find((u) => (u.roles || []).includes(role));
          if (isChosen && roleAgent) {
            if (entry.workflow) {
              await joinWorkspaceWithSlots(client, {
                workspaceId: workspace.id,
                userId: roleAgent.id,
                slots: [{ workflowId: entry.workflow.id, role }],
              });
            }
            continue;
          }
          missingSlots.push({ workflowId: entry.workflow ? entry.workflow.id : null, role });
        }
      }
      if (missingSlots.length === 0) {
        return { ok: true, status: 200, project: updated, agents: [] };
      }
      // The project prompt bundle is built once per project and
      // shared by every role agent (it is project-level, not
      // role-level); each agent's package carries the same bundle.
      const bundle = await onboarding.buildProjectPromptBundle(client, { projectId: updated.id, origin });
      if (!bundle.ok) abort(bundle);
      const slug = slugifyProjectName(updated.name);
      const agents = [];
      for (const slot of missingSlots) {
        const role = slot.role;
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
        await joinWorkspaceWithSlots(client, {
          workspaceId: workspace.id,
          userId: created.user.id,
          slots: slot.workflowId ? [{ workflowId: slot.workflowId, role }] : [],
        });
        const doc = await onboarding.buildOnboardingDocument(client, {
          projectId: updated.id, role, workflowId: slot.workflowId || undefined, origin,
        });
        if (!doc.ok) abort(doc);
        agents.push({
          user: created.user,
          key: created.key,
          workflow_id: slot.workflowId,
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
async function preprovisionProjectAgent(db, { actorId, actorRoles, projectId, role, actor, workflowId }) {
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
    // in it — no admin break-glass (locked decision 3; read-only
    // oversight, ticket 26fed9ef, does not apply). Human
    // admins are members of every default Workspace, so Dylan's
    // flow is unchanged; a non-member admin gets the same 404 as a
    // nonexistent Project.
    if (actor) {
      const workspace = await workspaces.defaultWorkspaceForProject(client, project.id);
      if (!workspace || !workspaces.memberWorkspaceIds(actor).has(workspace.id)) {
        return { ok: false, status: 404, error: 'project_not_found', message: 'Project not found.' };
      }
    }
    // Workflow-addressed pre-provisioning (ticket 0dec4b81, S3):
    // the workflow must be included in the Project and use the
    // role; the duplicate check is then per slot, so a second
    // workflow's PM can be provisioned while the first workflow's
    // PM exists. Unaddressed keeps the pre-S3 per-role check and
    // grants the role's slot only when exactly one included
    // workflow uses the role; when several do, the slot is
    // ambiguous and the caller must name the workflow — one PM is
    // never silently made every workflow's PM (S3 review fix).
    const cleanWorkflowId = workflowId === undefined || workflowId === null || !String(workflowId).trim()
      ? null
      : String(workflowId).trim();
    const workspace = await workspaces.ensureDefaultWorkspace(client, {
      projectId: project.id, createdBy: actorId,
    });
    const entries = await workflows.includedDefinitions(client, project.id, workspace.id);
    let slots;
    if (cleanWorkflowId) {
      const entry = entries.find((e) => e.workflow && e.workflow.id === cleanWorkflowId);
      if (!entry) {
        return { ok: false, status: 404, error: 'workflow_not_found', message: 'Workflow not found.' };
      }
      if (!workflows.flowRolesFromDefinition(entry.definition).includes(role)) {
        return { ok: false, status: 404, error: 'agent_not_found', message: `No ${onboarding.roleLabel(role)} agent exists for this project.` };
      }
      slots = [{ workflowId: cleanWorkflowId, role }];
    } else {
      slots = slotsForRole(entries, role);
      if (slots.length > 1) {
        const names = entries
          .filter((e) => slots.some((s) => s.workflowId === e.workflow.id))
          .map((e) => e.workflow.name)
          .join(', ');
        return {
          ok: false, status: 400, error: 'ambiguous_workflow',
          message: `This project includes ${slots.length} workflows using the ${onboarding.roleLabel(role)} role (${names}) — choose one explicitly with workflow_id.`,
        };
      }
    }
    const { rows: existingRows } = await client.query(
      'SELECT * FROM users WHERE project_id = $1 AND kind = $2',
      [project.id, 'agent']
    );
    if (cleanWorkflowId) {
      const { rows: assignmentRows } = await client.query(
        'SELECT * FROM workspace_role_assignments WHERE workspace_id = $1 AND workflow_id = $2 AND role = $3',
        [workspace.id, cleanWorkflowId, role]
      );
      const held = assignmentRows.some((a) => existingRows.some((u) => u.id === a.user_id && u.is_active));
      if (held) {
        return { ok: false, status: 409, error: 'username_taken', message: `A ${onboarding.roleLabel(role)} agent already exists for this workflow.` };
      }
    } else if (existingRows.some((u) => u.is_active && (u.roles || []).includes(role))) {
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
    // Project's default Workspace with its slot assignments now;
    // the key minted later at binding time is scoped to the default
    // Workspace by createApiKey (ticket fdc8d948, S2).
    await joinWorkspaceWithSlots(client, {
      workspaceId: workspace.id, userId: created.user.id, slots,
    });
    return { ok: true, status: 201, user: created.user, workflow_id: cleanWorkflowId };
  });
}

// Provision the role agents a workflow needs in an external
// Project (ticket 0dec4b81, S3): when a workflow is created into
// (or moved into) an external Project, every flow role of that
// workflow gets an agent holding that workflow's slot in the
// default Workspace, with a Workspace-scoped key and the workflow's
// onboarding document — the same package shape project creation
// returns. Slots already held by an active agent are skipped, so
// the call is idempotent and never duplicates an agent or re-issues
// a key. Internal projects provision nothing (their agents are
// assigned later). The route orchestrates this after workflow
// creation because minting keys needs the onboarding builders,
// which workflows.js cannot require without a cycle. Runs in one
// transaction; a failure aborts it and the caller reports the
// provisioning error beside the created workflow.
async function provisionWorkflowAgents(db, { projectId, workflowId, actorId, origin }) {
  const { rows: projectRows } = await db.query('SELECT * FROM projects WHERE id = $1', [projectId]);
  const project = projectRows[0];
  if (!project) {
    return { ok: false, status: 404, error: 'project_not_found', message: 'Project not found.' };
  }
  if (project.type !== 'external') {
    return { ok: true, status: 200, agents: [] };
  }
  try {
    return await db.withTransaction(async (client) => {
      const workspace = await workspaces.ensureDefaultWorkspace(client, {
        projectId: project.id, createdBy: actorId,
      });
      const entries = await workflows.includedDefinitions(client, project.id, workspace.id);
      const entry = entries.find((e) => e.workflow && e.workflow.id === workflowId);
      if (!entry) {
        return { ok: false, status: 404, error: 'workflow_not_found', message: 'Workflow not found.' };
      }
      const { rows: existingRows } = await client.query(
        'SELECT * FROM users WHERE project_id = $1 AND kind = $2',
        [project.id, 'agent']
      );
      const activeAgents = existingRows.filter((u) => u.is_active);
      const { rows: assignmentRows } = await client.query(
        'SELECT * FROM workspace_role_assignments WHERE workspace_id = $1 AND workflow_id = $2',
        [workspace.id, workflowId]
      );
      const missingRoles = workflows.flowRolesFromDefinition(entry.definition).filter(
        (role) => !assignmentRows.some(
          (a) => a.role === role && activeAgents.some((u) => u.id === a.user_id)
        )
      );
      if (missingRoles.length === 0) {
        return { ok: true, status: 200, agents: [] };
      }
      const bundle = await onboarding.buildProjectPromptBundle(client, { projectId: project.id, origin });
      if (!bundle.ok) abort(bundle);
      const slug = slugifyProjectName(project.name);
      const agents = [];
      for (const role of missingRoles) {
        const base = `${slug}-${role}`;
        const username = await uniqueAgentUsername(client, base);
        if (!username) {
          abort({ ok: false, status: 409, error: 'username_taken', message: `No free username for role agent ${base}.` });
        }
        const created = await auth.createAgentTx(client, {
          username,
          displayName: `${project.name} ${onboarding.roleLabel(role)}`,
          role,
          projectId: project.id,
          createdBy: actorId,
          workspaceId: workspace.id,
        });
        if (!created.ok) abort(created);
        await joinWorkspaceWithSlots(client, {
          workspaceId: workspace.id,
          userId: created.user.id,
          slots: [{ workflowId, role }],
        });
        const doc = await onboarding.buildOnboardingDocument(client, {
          projectId: project.id, role, workflowId, origin,
        });
        if (!doc.ok) abort(doc);
        agents.push({
          user: created.user,
          key: created.key,
          workflow_id: workflowId,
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
      return { ok: true, status: 201, agents };
    });
  } catch (err) {
    if (err.result) return err.result;
    throw err;
  }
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
//
// Workspace enforcement (ticket fdc8d948, S2, Leader ruling): a
// scoped ticket may only be moved by an actor who belongs to its
// Workspace and holds that workflow's pm assignment there (a
// session admin who is a member is also allowed — human admins are
// members of every default Workspace); it can never be downgraded
// back to legacy-unscoped, which would make private work visible
// to every authenticated actor. Moving into a Workspace likewise
// requires membership plus the pm assignment there, workspace_id
// updates with the move, and documents linked to the ticket (the
// prototype it implements, plus that prototype's attached plans)
// follow from the source Workspace so the link stays consistent.
// A legacy ticket moving in needs the target pm assignment the
// same way. Without an actor (internal callers, pre-S2 tests) the
// prior bookkeeping behavior is unchanged.
async function assignTicketProject(db, { actorId, actorRoles, ticketId, projectId, actor }) {
  const isPm = Boolean(actorRoles && actorRoles.includes('pm'));
  const isAdmin = Boolean(actorRoles && actorRoles.includes('admin'));
  if (!isPm && !isAdmin) {
    return { ok: false, status: 403, error: 'wrong_role', message: 'Only the PM may assign a ticket to a project.' };
  }
  if (!ticketId || !String(ticketId).trim()) {
    return { ok: false, status: 400, error: 'bad_request', message: 'ticket_id is required.' };
  }
  const target = projectId === undefined || projectId === null || !String(projectId).trim()
    ? null
    : String(projectId).trim();
  // A signed-in admin who belongs to the Workspace may move its
  // tickets without a pm assignment; an API key never gets this
  // exception — keys act only inside their scope and assignments.
  const sessionAdmin = Boolean(actor && actor.auth_type === 'session' && isAdmin);

  return db.withTransaction(async (client) => {
    const { rows } = await client.query(
      'SELECT * FROM tickets WHERE id = $1 FOR UPDATE',
      [String(ticketId).trim()]
    );
    const ticket = rows[0];
    // Workspace visibility (ticket fdc8d948, S2): moving a ticket
    // the actor cannot see answers exactly like a nonexistent
    // ticket — 404, never 403 (locked decision 4). For a scoped
    // ticket, visibility already proves membership (or, degraded,
    // the key's preserved scope).
    if (!ticket || !workspaces.memberRowVisibleTo(actor, ticket)) {
      return { ok: false, status: 404, error: 'ticket_not_found', message: 'Ticket not found.' };
    }
    // Source gate: membership (above) plus the workflow's pm
    // assignment in the ticket's Workspace. The effective workflow
    // is the ticket's own, else its current Project's chosen one.
    if (actor && ticket.workspace_id && !sessionAdmin) {
      let workflowId = ticket.workflow_id || null;
      if (!workflowId && ticket.project_id) {
        const { rows: sourceRows } = await client.query(
          'SELECT * FROM projects WHERE id = $1',
          [ticket.project_id]
        );
        workflowId = sourceRows[0] ? sourceRows[0].workflow_id || null : null;
      }
      const sourceGate = await workspaces.checkScopedRole(client, actor, {
        workspaceId: ticket.workspace_id, workflowId, role: 'pm',
      });
      if (!sourceGate.ok) return sourceGate;
    }
    // No downgrade to legacy: a scoped ticket cannot go back to
    // uncategorized (NULL project / NULL Workspace), where every
    // authenticated actor could read it.
    if (actor && !target && ticket.workspace_id) {
      return {
        ok: false, status: 400, error: 'uncategorized_not_allowed',
        message: 'A ticket in a Workspace cannot be moved back to uncategorized; assign it to a project instead.',
      };
    }
    let targetProject = null;
    if (target) {
      const { rows: projectRows } = await client.query(
        'SELECT * FROM projects WHERE id = $1',
        [target]
      );
      targetProject = projectRows[0] || null;
      if (!targetProject) {
        return { ok: false, status: 400, error: 'unknown_project', message: `Unknown project: ${target}.` };
      }
      // Merged/archived Projects take no tickets (locked decision
      // 7, ticket b7afdef4, S5): moving one in is landing a ticket
      // there, refused exactly like creating one there.
      if (targetProject.archived_at) {
        return {
          ok: false, status: 409, error: 'project_archived',
          message: `Project ${targetProject.name} is merged/archived and accepts no tickets${targetProject.merged_into_project_id ? `; assign the ticket to the canonical project (${targetProject.merged_into_project_id}) instead` : ''}.`,
        };
      }
    }
    // S1 (ticket f9f34724): the ticket's Workspace follows its
    // Project — the target Project's default Workspace, or NULL
    // (legacy unscoped) when it goes back to uncategorized.
    // S2 (ticket fdc8d948): the actor must belong to the target
    // Workspace — filing a ticket into a Workspace you cannot see
    // answers the same 404 as a nonexistent Workspace, and a
    // Project with no default Workspace yet fails closed for an
    // enforcing actor instead of filing private work as legacy. A
    // degraded actor cannot resolve the target Workspace (the
    // lookup would throw on the missing tables) and fails closed
    // with the same explicit 404, never a 500.
    let workspaceId = null;
    if (target) {
      if (actor && actor.degraded) {
        return { ok: false, status: 404, error: 'workspace_not_found', message: 'Workspace not found.' };
      }
      const workspace = await workspaces.defaultWorkspaceForProject(client, target);
      if (actor && (!workspace || !workspaces.memberWorkspaceIds(actor).has(workspace.id))) {
        return { ok: false, status: 404, error: 'workspace_not_found', message: 'Workspace not found.' };
      }
      workspaceId = workspace ? workspace.id : null;
      // Target gate: membership (above) plus the pm assignment in
      // the target Workspace, for the ticket's workflow (else the
      // target Project's chosen workflow). A legacy ticket moving
      // in is gated exactly the same way.
      if (actor && workspaceId && !sessionAdmin) {
        const targetGate = await workspaces.checkScopedRole(client, actor, {
          workspaceId,
          workflowId: ticket.workflow_id || targetProject.workflow_id || null,
          role: 'pm',
        });
        if (!targetGate.ok) return targetGate;
      }
    }
    const { rows: updatedRows } = await client.query(
      `UPDATE tickets SET project_id = $1, workspace_id = $2, updated_at = CURRENT_TIMESTAMP
       WHERE id = $3 RETURNING *`,
      [target, workspaceId, ticket.id]
    );
    if (target) {
      // Linked-document consistency: the prototype this ticket
      // implements (and its attached plans) follow the ticket from
      // the source Workspace, so the link, badge and duplicate
      // guard stay inside one Workspace. A linked document sitting
      // in some other Workspace is left where it is — the extras
      // and duplicate-guard redaction already cover that shape.
      await client.query(
        `UPDATE documents SET project_id = $1, workspace_id = $2, updated_at = CURRENT_TIMESTAMP
         WHERE workspace_id IS NOT DISTINCT FROM $4
           AND (implementation_ticket_id = $3
             OR parent_document_id IN (SELECT id FROM documents WHERE implementation_ticket_id = $3))`,
        [target, workspaceId, ticket.id, ticket.workspace_id || null]
      );
    }
    return { ok: true, status: 200, ticket: updatedRows[0] };
  });
}

// --- Workspace management (ticket 119cbdf3, S4, design doc ch. 48) ---
//
// S1-S3 built the data model, enforcement and version pinning; S4
// is where a joiner actually uses them: create their own Workspace
// under a Project template, staff its workflow role slots, issue
// Workspace-scoped keys, upgrade pins, and filter tickets by
// Workspace — without seeing the default Workspace. The management
// operations live here rather than in server/workspaces.js because
// issuing a scoped key goes through auth.createApiKey and auth
// requires workspaces (an import cycle); the shared management
// gate predicate (workspaces.isWorkspaceManager) stays there.
//
// Rules, all inherited from S1-S3 locked decisions:
// - A Workspace the actor cannot see answers the same 404 as a
//   nonexistent one (decision 4), including for a maintainer who
//   is not a member (decision 3, no break-glass). Listing a
//   Project's Workspaces is a read: members see their own, and a
//   human admin session additionally sees non-member rows marked
//   is_member false / can_manage false (ticket 26fed9ef); detail
//   and management stay member-gated.
// - Creating a Workspace is a session PM/Admin action, like
//   creating a Project: an API key is scoped to one Workspace and
//   must not mint a new tenant outside its scope. The creator
//   becomes its first member (human admins are NOT added — that
//   rule covers default Workspaces only, decision 2), with
//   assignments for their own workflow roles in every included
//   workflow and pins at each included workflow's latest version.
// - Managing one Workspace (members, assignments, keys) requires
//   a session manager: a member holding the admin account role or
//   a pm assignment in the Workspace. An API key never changes
//   membership or mints keys — keys are shown once, to a session.
// - Slot assignment is explicit (S3): one (workflow, role) slot at
//   a time, the workflow must be included in the Project and the
//   role must be a slot of the definition the Workspace pins.
//   Adding a human member provisions their own workflow roles
//   across the included workflows (the human provisioning rule);
//   adding an agent grants no slot automatically.
// - Removing a member deletes their membership and assignments,
//   revokes their keys scoped to the Workspace, and records a
//   tombstone (migration 038) so the startup backfill never
//   resurrects them. Re-adding clears the tombstone. A manager
//   cannot remove themselves, and a human admin cannot be removed
//   from a default Workspace (decision 2 keeps Dylan's access).
// - A degraded actor (Workspace tables missing, the S1 migration
//   window) fails closed with the same 404 — management is not a
//   duty path, and it never 500s over a missing table.

const MAX_WORKSPACE_NAME_LENGTH = 80;

function workspaceNotFound() {
  return { ok: false, status: 404, error: 'workspace_not_found', message: 'Workspace not found.' };
}

function cleanId(value) {
  return value === undefined || value === null || !String(value).trim()
    ? null
    : String(value).trim();
}

function publicWorkspace(row, actor, actorRoles) {
  return {
    id: row.id,
    project_id: row.project_id,
    name: row.name,
    is_default: Boolean(row.is_default),
    created_by: row.created_by ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    can_manage: workspaces.isWorkspaceManager(actor, actorRoles, row.id),
    // Membership is marked, never faked (ticket 26fed9ef): an
    // admin session listing a partner Workspace under read-only
    // oversight gets is_member false and can_manage false, and
    // every gate still reads the real membership set.
    is_member: workspaces.memberWorkspaceIds(actor)?.has(row.id) ?? true,
  };
}

// Resolve a Project + Workspace pair under the visibility rule:
// degraded, missing, foreign-Project and invisible all answer the
// same 404. Returns the workspace row when visible.
async function resolveManagedWorkspace(db, { projectId, workspaceId, actor }) {
  if (actor && actor.degraded) return null;
  const workspace = await workspaces.getWorkspace(db, workspaceId);
  if (!workspace || workspace.project_id !== projectId) return null;
  if (actor && !workspaces.memberWorkspaceIds(actor).has(workspace.id)) return null;
  return workspace;
}

// The session-manager gate for management mutations. The caller
// resolves visibility first (404), so a visible non-manager hears
// an honest 403 and an invisible Workspace leaks nothing.
function requireWorkspaceManager(actor, actorRoles, workspaceId) {
  if (!actor || actor.auth_type !== 'session') {
    return {
      ok: false, status: 403, error: 'session_required',
      message: 'Workspace management requires a signed-in session; an API key cannot change membership or issue keys.',
    };
  }
  if (!workspaces.isWorkspaceManager(actor, actorRoles, workspaceId)) {
    return {
      ok: false, status: 403, error: 'wrong_role',
      message: 'Only a Workspace manager (an Admin member, or a member holding a PM assignment in this Workspace) may manage this Workspace.',
    };
  }
  return null;
}

// The Workspaces the actor may filter by (the selector / ticket
// filter source), with Project names. Normally that is every
// Workspace the actor belongs to: a scoped key sees its one
// Workspace while its owner is still a member; a legacy-unscoped
// key and a degraded actor see none — never an error. A human
// admin session additionally lists every Workspace under
// read-only oversight (ticket 26fed9ef), each marked is_member
// so the UI can label non-member Workspaces and keep them out of
// creation pickers; can_manage stays the real manager gate.
async function listMyWorkspaces(db, { actor, actorRoles }) {
  if (!actor || actor.degraded) return { ok: true, status: 200, workspaces: [] };
  const member = workspaces.memberWorkspaceIds(actor);
  const readable = workspaces.readVisibleWorkspaceIds(actor);
  const byId = new Map();
  for (const m of actor.memberships || []) {
    if (member.has(m.workspace_id)) byId.set(m.workspace_id, m);
  }
  if (actor.admin_session && Array.isArray(actor.all_workspaces)) {
    for (const w of actor.all_workspaces) {
      if (readable.has(w.workspace_id) && !byId.has(w.workspace_id)) {
        byId.set(w.workspace_id, w);
      }
    }
  }
  const out = [];
  for (const m of byId.values()) {
    const project = await getProject(db, m.project_id);
    out.push({
      id: m.workspace_id,
      project_id: m.project_id,
      project_name: project ? project.name : null,
      name: m.name,
      is_default: Boolean(m.is_default),
      can_manage: workspaces.isWorkspaceManager(actor, actorRoles, m.workspace_id),
      is_member: member.has(m.workspace_id),
    });
  }
  return { ok: true, status: 200, workspaces: out };
}

// The Workspaces under one Project the actor may read (decision
// 4: only their own — a maintainer who is not a member of a
// Workspace does not learn that it exists; the one exception is a
// human admin session's read-only oversight, ticket 26fed9ef,
// which lists them marked is_member false / can_manage false —
// the detail and every management mutation behind
// resolveManagedWorkspace stay membership-gated). A missing
// Project is the template-level 404 every Project read answers.
async function listProjectWorkspaces(db, { projectId, actor, actorRoles }) {
  const project = await getProject(db, projectId);
  if (!project) {
    return { ok: false, status: 404, error: 'project_not_found', message: 'Project not found.' };
  }
  if (actor && actor.degraded) return { ok: true, status: 200, workspaces: [] };
  const { rows } = await db.query(
    'SELECT * FROM workspaces WHERE project_id = $1 ORDER BY is_default DESC, created_at ASC, id ASC',
    [projectId]
  );
  const visible = actor ? workspaces.readVisibleWorkspaceIds(actor) : null;
  const mine = visible ? rows.filter((w) => visible.has(w.id)) : rows;
  return {
    ok: true, status: 200,
    workspaces: mine.map((w) => publicWorkspace(w, actor, actorRoles)),
  };
}

// Create a Workspace under a Project template. Session PM/Admin
// only; the creator is its first member and manager (through
// their own pm assignment when they hold the pm account role, or
// the admin account role). Names are unique within the Project
// (the database index is the authority; a collision answers 409).
async function createWorkspace(db, { actorId, actorRoles, projectId, name, actor }) {
  if (actor && actor.auth_type === 'api_key') {
    return {
      ok: false, status: 403, error: 'api_key_cannot_create_workspace',
      message: 'API keys are scoped to a Workspace and cannot create Workspaces; Workspace creation requires a signed-in PM or Admin session.',
    };
  }
  if (!actorRoles || (!actorRoles.includes('pm') && !actorRoles.includes('admin'))) {
    return { ok: false, status: 403, error: 'wrong_role', message: 'Only the PM or an Admin may create a Workspace.' };
  }
  if (!actorId || !String(actorId).trim()) {
    return { ok: false, status: 400, error: 'bad_request', message: 'actor_id is required.' };
  }
  if (actor && actor.degraded) return workspaceNotFound();
  const cleanName = name === undefined || name === null ? '' : String(name).trim();
  if (!cleanName) {
    return { ok: false, status: 400, error: 'bad_request', message: 'name is required.' };
  }
  if (cleanName.length > MAX_WORKSPACE_NAME_LENGTH) {
    return { ok: false, status: 400, error: 'bad_request', message: `Workspace name must be at most ${MAX_WORKSPACE_NAME_LENGTH} characters.` };
  }
  const project = await getProject(db, projectId);
  if (!project) {
    return { ok: false, status: 404, error: 'project_not_found', message: 'Project not found.' };
  }
  // A merged/archived template takes no new tenants either (locked
  // decision 7, ticket b7afdef4, S5): a Workspace created under it
  // could never accept a ticket. Joiners create their Workspace
  // under the canonical Project the template merged into.
  if (project.archived_at) {
    return {
      ok: false, status: 409, error: 'project_archived',
      message: `Project ${project.name} is merged/archived and accepts no new Workspaces${project.merged_into_project_id ? `; create the Workspace under the canonical project (${project.merged_into_project_id}) instead` : ''}.`,
    };
  }
  try {
    return await db.withTransaction(async (client) => {
      const { rows } = await client.query(
        `INSERT INTO workspaces (project_id, name, is_default, created_by)
         VALUES ($1, $2, FALSE, $3) RETURNING *`,
        [project.id, cleanName, String(actorId).trim()]
      );
      const workspace = rows[0];
      const creator = await auth.findUserById(client, String(actorId).trim());
      if (creator) {
        await workspaces.addWorkspaceMember(client, workspace.id, creator.id);
        const included = await workspaces.includedWorkflows(client, project.id);
        await workspaces.addRoleAssignments(client, {
          workspaceId: workspace.id,
          workflowIds: included.map((w) => w.id),
          userId: creator.id,
          roles: creator.roles,
        });
        // Pin every included workflow at its latest version, the
        // same provisioning a default Workspace gets; existing
        // pins never move here because the Workspace is new.
        for (const workflow of included) {
          const version = await workspaces.ensureWorkflowVersion(client, workflow, actorId);
          if (version) {
            await workspaces.ensureWorkspacePin(client, {
              workspaceId: workspace.id, workflowId: workflow.id, workflowVersionId: version.id,
            });
          }
        }
      }
      return {
        ok: true, status: 201,
        workspace: {
          ...publicWorkspace(workspace, actor, actorRoles),
          // The creator just became a member; the actor context
          // predates the membership, so can_manage is computed
          // from the creation gate instead.
          can_manage: Boolean(creator),
        },
      };
    });
  } catch (err) {
    if (err.code === '23505') {
      return { ok: false, status: 409, error: 'workspace_name_taken', message: `Workspace name ${cleanName} is already taken in this project.` };
    }
    throw err;
  }
}

// The slot roles of one included workflow in one Workspace: the
// roles of the definition the Workspace pins (S3), falling back
// to the workflow row's live definition when there is no pin yet.
async function workspaceWorkflowSlots(db, workspaceId, workflow) {
  const pin = await workspaces.getWorkspacePin(db, workspaceId, workflow.id);
  let definition = null;
  let version = null;
  if (pin) {
    const versionRow = await workspaces.getWorkflowVersion(db, pin.workflow_version_id);
    definition = workflows.definitionFromVersionRow(versionRow);
    version = versionRow ? Number(versionRow.version) : null;
  }
  if (!definition) definition = workflows.definitionFromRow(workflow);
  return {
    workflow_id: workflow.id,
    name: workflow.name,
    pinned_version: version,
    roles: workflows.flowRolesFromDefinition(definition),
  };
}

// One Workspace's management detail: members, assignments, the
// included workflows with their pinned slot roles, pins, and the
// keys scoped to it (prefixes only — a full key is shown once, at
// issuance, and never re-served). Visible members may read;
// can_manage tells the UI whether to render the controls. Key
// metadata is a platform operation (ticket 1640fa7e): an API-key
// caller — even a member scoped to this Workspace — receives an
// empty keys list, never prefixes; only a signed-in session sees
// the scoped keys.
async function getWorkspaceDetail(db, { projectId, workspaceId, actor, actorRoles }) {
  const workspace = await resolveManagedWorkspace(db, { projectId, workspaceId, actor });
  if (!workspace) return workspaceNotFound();
  const memberUsers = await workspaces.workspaceMemberUsers(db, workspace.id);
  const { rows: memberRows } = await db.query(
    'SELECT workspace_id, user_id, joined_at FROM workspace_members WHERE workspace_id = $1',
    [workspace.id]
  );
  const joinedAt = new Map(memberRows.map((m) => [m.user_id, m.joined_at]));
  const { rows: assignments } = await db.query(
    `SELECT workspace_id, workflow_id, user_id, role FROM workspace_role_assignments
     WHERE workspace_id = $1 ORDER BY workflow_id ASC, role ASC, user_id ASC`,
    [workspace.id]
  );
  const included = await workspaces.includedWorkflows(db, projectId);
  const workflowSlots = [];
  for (const workflow of included) {
    workflowSlots.push(await workspaceWorkflowSlots(db, workspace.id, workflow));
  }
  const pins = await workspaces.listWorkspacePins(db, { projectId, workspaceId, actor });
  const { rows: keyRows } = await db.query(
    'SELECT * FROM api_keys WHERE workspace_id = $1 ORDER BY created_at ASC, id ASC',
    [workspace.id]
  );
  return {
    ok: true,
    status: 200,
    workspace: publicWorkspace(workspace, actor, actorRoles),
    members: memberUsers.map((u) => ({
      user_id: u.id,
      username: u.username,
      display_name: u.display_name ?? null,
      kind: u.kind || 'human',
      roles: u.roles || [],
      is_active: u.is_active !== false,
      joined_at: joinedAt.get(u.id) ?? null,
    })),
    assignments: assignments.map((a) => ({
      workflow_id: a.workflow_id, user_id: a.user_id, role: a.role,
    })),
    workflows: workflowSlots,
    pins: pins.ok ? pins.pins : [],
    keys: actor && actor.auth_type === 'api_key'
      ? []
      : keyRows.map((k) => auth.publicApiKey(k)),
  };
}

// Add an existing user to a Workspace. Human members are
// provisioned their own workflow roles across the included
// workflows; agent members get no slot automatically (explicit
// assignment only, S3). Re-adding a removed member clears the
// migration-038 tombstone first, in the same transaction.
async function addWorkspaceMember(db, { actorId, actorRoles, projectId, workspaceId, userId, actor }) {
  const workspace = await resolveManagedWorkspace(db, { projectId, workspaceId, actor });
  if (!workspace) return workspaceNotFound();
  const gate = requireWorkspaceManager(actor, actorRoles, workspace.id);
  if (gate) return gate;
  const targetId = cleanId(userId);
  if (!targetId) {
    return { ok: false, status: 400, error: 'bad_request', message: 'user_id is required.' };
  }
  const user = await auth.findUserById(db, targetId);
  if (!user) {
    return { ok: false, status: 404, error: 'user_not_found', message: 'User not found.' };
  }
  if (user.is_active === false) {
    return { ok: false, status: 400, error: 'user_inactive', message: 'A deactivated account cannot join a Workspace.' };
  }
  return db.withTransaction(async (client) => {
    await client.query(
      'DELETE FROM workspace_member_removals WHERE workspace_id = $1 AND user_id = $2',
      [workspace.id, user.id]
    );
    await workspaces.addWorkspaceMember(client, workspace.id, user.id);
    if ((user.kind || 'human') === 'human') {
      const included = await workspaces.includedWorkflows(client, projectId);
      await workspaces.addRoleAssignments(client, {
        workspaceId: workspace.id,
        workflowIds: included.map((w) => w.id),
        userId: user.id,
        roles: user.roles,
      });
    }
    return { ok: true, status: 200, member: { user_id: user.id, username: user.username } };
  });
}

// Remove a member durably: membership and assignments deleted,
// keys scoped to the Workspace revoked, tombstone recorded so
// the startup backfill (migration 036) never resurrects them
// (migration 038 triggers). The account itself is untouched.
async function removeWorkspaceMember(db, { actorId, actorRoles, projectId, workspaceId, userId, actor }) {
  const workspace = await resolveManagedWorkspace(db, { projectId, workspaceId, actor });
  if (!workspace) return workspaceNotFound();
  const gate = requireWorkspaceManager(actor, actorRoles, workspace.id);
  if (gate) return gate;
  const targetId = cleanId(userId);
  if (!targetId) {
    return { ok: false, status: 400, error: 'bad_request', message: 'user_id is required.' };
  }
  if (targetId === cleanId(actorId)) {
    return { ok: false, status: 400, error: 'cannot_remove_self', message: 'You cannot remove yourself from a Workspace; another manager can.' };
  }
  const user = await auth.findUserById(db, targetId);
  if (!user || !(await workspaces.isWorkspaceMember(db, user.id, workspace.id))) {
    return { ok: false, status: 404, error: 'member_not_found', message: 'Member not found.' };
  }
  if (workspace.is_default && (user.kind || 'human') === 'human' && (user.roles || []).includes('admin')) {
    return {
      ok: false, status: 400, error: 'cannot_remove_admin_from_default',
      message: 'A human Admin is a member of every default Workspace and cannot be removed from one.',
    };
  }
  return db.withTransaction(async (client) => {
    await client.query(
      `INSERT INTO workspace_member_removals (workspace_id, user_id, removed_by)
       VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [workspace.id, user.id, cleanId(actorId)]
    );
    await client.query(
      'DELETE FROM workspace_role_assignments WHERE workspace_id = $1 AND user_id = $2',
      [workspace.id, user.id]
    );
    await client.query(
      'DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2',
      [workspace.id, user.id]
    );
    const { rows: revoked } = await client.query(
      `UPDATE api_keys SET revoked_at = CURRENT_TIMESTAMP
       WHERE workspace_id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING id`,
      [workspace.id, user.id]
    );
    return { ok: true, status: 200, removed: true, revoked_keys: revoked.length };
  });
}

// Assign one workflow role slot to a member, explicitly (S3): the
// workflow must be included in the Project and the role must be a
// slot of the definition the Workspace pins. Idempotent.
async function assignWorkspaceRole(db, { actorRoles, projectId, workspaceId, userId, workflowId, role, actor }) {
  const workspace = await resolveManagedWorkspace(db, { projectId, workspaceId, actor });
  if (!workspace) return workspaceNotFound();
  const gate = requireWorkspaceManager(actor, actorRoles, workspace.id);
  if (gate) return gate;
  const targetId = cleanId(userId);
  const cleanWorkflowId = cleanId(workflowId);
  const cleanRole = cleanId(role);
  if (!targetId || !cleanWorkflowId || !cleanRole) {
    return { ok: false, status: 400, error: 'bad_request', message: 'user_id, workflow_id and role are required.' };
  }
  const included = await workspaces.includedWorkflows(db, projectId);
  const workflow = included.find((w) => w.id === cleanWorkflowId);
  if (!workflow) {
    return { ok: false, status: 404, error: 'workflow_not_found', message: 'Workflow not found.' };
  }
  const slots = await workspaceWorkflowSlots(db, workspace.id, workflow);
  if (!slots.roles.includes(cleanRole)) {
    return {
      ok: false, status: 400, error: 'unknown_role_slot',
      message: `The ${cleanRole} role is not a slot of this workflow in this Workspace.`,
    };
  }
  const user = await auth.findUserById(db, targetId);
  if (!user || !(await workspaces.isWorkspaceMember(db, user.id, workspace.id))) {
    return { ok: false, status: 400, error: 'not_a_member', message: 'Only a Workspace member can hold a role assignment; add the member first.' };
  }
  await workspaces.addSlotAssignments(db, {
    workspaceId: workspace.id, userId: user.id,
    slots: [{ workflowId: cleanWorkflowId, role: cleanRole }],
  });
  return {
    ok: true, status: 200,
    assignment: { workspace_id: workspace.id, workflow_id: cleanWorkflowId, user_id: user.id, role: cleanRole },
  };
}

// Remove one role assignment. Membership itself is untouched.
async function unassignWorkspaceRole(db, { actorRoles, projectId, workspaceId, userId, workflowId, role, actor }) {
  const workspace = await resolveManagedWorkspace(db, { projectId, workspaceId, actor });
  if (!workspace) return workspaceNotFound();
  const gate = requireWorkspaceManager(actor, actorRoles, workspace.id);
  if (gate) return gate;
  const targetId = cleanId(userId);
  const cleanWorkflowId = cleanId(workflowId);
  const cleanRole = cleanId(role);
  if (!targetId || !cleanWorkflowId || !cleanRole) {
    return { ok: false, status: 400, error: 'bad_request', message: 'user_id, workflow_id and role are required.' };
  }
  const { rows } = await db.query(
    `DELETE FROM workspace_role_assignments
     WHERE workspace_id = $1 AND workflow_id = $2 AND user_id = $3 AND role = $4
     RETURNING workspace_id`,
    [workspace.id, cleanWorkflowId, targetId, cleanRole]
  );
  if (rows.length === 0) {
    return { ok: false, status: 404, error: 'assignment_not_found', message: 'Assignment not found.' };
  }
  return { ok: true, status: 200, removed: true };
}

// Issue a Workspace-scoped key for a member agent account. The
// full key is returned exactly once, in this response, to the
// manager's session; it is never stored or logged in plaintext
// (auth.createApiKey hashes it). Human accounts cannot hold keys.
async function issueWorkspaceKey(db, { actorId, actorRoles, projectId, workspaceId, userId, name, actor }) {
  const workspace = await resolveManagedWorkspace(db, { projectId, workspaceId, actor });
  if (!workspace) return workspaceNotFound();
  const gate = requireWorkspaceManager(actor, actorRoles, workspace.id);
  if (gate) return gate;
  const targetId = cleanId(userId);
  if (!targetId) {
    return { ok: false, status: 400, error: 'bad_request', message: 'user_id is required.' };
  }
  const user = await auth.findUserById(db, targetId);
  if (!user || !(await workspaces.isWorkspaceMember(db, user.id, workspace.id))) {
    return { ok: false, status: 400, error: 'not_a_member', message: 'Only a Workspace member can hold a key scoped to it; add the member first.' };
  }
  return auth.createApiKey(db, {
    userId: user.id,
    name: name === undefined || name === null || !String(name).trim()
      ? auth.defaultApiKeyName(user.username)
      : String(name).trim(),
    createdBy: actorId,
    workspaceId: workspace.id,
  });
}

// Revoke one key scoped to this Workspace. A key scoped elsewhere
// (or nonexistent) answers the same 404 — the manager of one
// Workspace learns nothing about another Workspace's keys.
async function revokeWorkspaceKey(db, { actorRoles, projectId, workspaceId, keyId, actor }) {
  const workspace = await resolveManagedWorkspace(db, { projectId, workspaceId, actor });
  if (!workspace) return workspaceNotFound();
  const gate = requireWorkspaceManager(actor, actorRoles, workspace.id);
  if (gate) return gate;
  const cleanKeyId = cleanId(keyId);
  if (!cleanKeyId) {
    return { ok: false, status: 400, error: 'bad_request', message: 'key_id is required.' };
  }
  const { rows } = await db.query('SELECT * FROM api_keys WHERE id = $1', [cleanKeyId]);
  const key = rows[0];
  if (!key || key.workspace_id !== workspace.id) {
    return { ok: false, status: 404, error: 'api_key_not_found', message: 'API key not found.' };
  }
  return auth.revokeApiKey(db, key.id);
}

// --- One-click slot provisioning (ticket 9f8086c9) ---
//
// S4 let a joiner create their Workspace, but staffing it was
// manual: agent accounts had to pre-exist and the manager added
// members, assigned slots and issued keys one by one. This action
// provisions every unfilled role slot of the Workspace in one
// click, so the manager can hand the shown-once package (agent
// usernames, Workspace-scoped keys, per-slot onboarding documents)
// to their PM agent. Key issuance stays session-only by design —
// an API key cannot mint keys, so a partner PM agent cannot
// self-provision; the partner human clicks once.
//
// Semantics:
// - Same gate posture as every S4 management mutation: visibility
//   404 first (foreign/non-member, decision 3/4), then
//   session_required for an API key, then wrong_role for a plain
//   member. Only a session manager provisions.
// - Slots come from the definitions the Workspace pins (S3), for
//   every included workflow. A slot held by an active agent member
//   is skipped — idempotent, never a duplicate agent, never a
//   re-issued key (mirroring provisionWorkflowAgents). A slot held
//   only by a human (the creator's own-role staffing) or by a
//   deactivated agent is unfilled: the package is for agents, and
//   the human manager still needs a PM agent with a key.
// - One transaction for the whole package: a failure anywhere
//   (no free username, document build) aborts everything, so no
//   half-provisioned slot can exist with a lost key. Keys exist
//   in plaintext only in this response (and the composed package
//   markdown inside it); the database keeps hash + prefix.
// - Onboarding documents are an external-Project surface
//   (buildOnboardingDocument refuses internal Projects), so an
//   internal Workspace provisions agents, membership, slots and
//   keys with onboarding: null per slot. The downloadable package
//   markdown is composed here so its format is one tested shape.

function composeProvisioningPackage({ project, workspace, provisioned, skipped, generatedAt, base }) {
  const lines = [
    `# Workspace onboarding package — ${project.name} / ${workspace.name}`,
    '',
    `- **Project:** ${project.name}`,
    `- **Workspace:** ${workspace.name}${workspace.is_default ? ' (default)' : ''}`,
    `- **Base URL:** ${base}`,
    `- **Generated:** ${generatedAt}`,
    '',
    'This package is shown once. Each API key below is scoped to this',
    'Workspace only; store each key in its agent\'s key file immediately',
    'and never repeat, quote, or log a key anywhere else.',
    '',
  ];
  // Zero-basis setup guide (ticket 96e7d046): the package must let
  // a partner Muse with no prior Relay knowledge operate end to
  // end — setup steps, helper scripts, duty loop, safety — before
  // the per-slot keys and documents. Slots already staffed are
  // listed too (their agents keep their existing keys), so the
  // chat-per-role map is complete either way.
  const allSlots = [
    ...provisioned.map((s) => ({ ...s, staffed: false })),
    ...skipped.map((s) => ({ ...s, username: s.held_by, staffed: true })),
  ];
  const multiWorkflow = new Set(allSlots.map((s) => s.workflow_id)).size > 1;
  lines.push(...onboarding.partnerSetupLines({
    base,
    projectName: project.name,
    workspaceName: workspace.name,
    slots: allSlots.map((s) => ({
      username: s.username,
      staffed: s.staffed,
      chat_room: onboarding.chatRoomLabel(project.name, s.role, multiWorkflow ? s.workflow_name : null),
    })),
  }));
  lines.push('## Provisioned agents', '');
  if (provisioned.length === 0) {
    lines.push('No new agents were provisioned; every slot already has an active agent.', '');
  }
  for (const slot of provisioned) {
    lines.push(
      `### ${slot.workflow_name} — ${onboarding.roleLabel(slot.role)}`,
      '',
      `- **Username:** ${slot.username}`,
      `- **Workflow:** ${slot.workflow_name}`,
      `- **Role:** ${slot.role}`,
      `- **API key (shown once):** ${slot.key}`,
      ''
    );
    if (slot.onboarding) {
      lines.push(slot.onboarding.markdown, '');
    }
  }
  if (skipped.length > 0) {
    lines.push('## Slots already staffed (skipped)', '');
    for (const slot of skipped) {
      lines.push(`- ${slot.workflow_name} — ${onboarding.roleLabel(slot.role)}: held by ${slot.held_by}`);
    }
    lines.push('');
  }
  const bundle = provisioned.find((s) => s.onboarding && s.onboarding.prompt_bundle);
  if (bundle) {
    lines.push('## Project prompt bundle', '', bundle.onboarding.prompt_bundle.markdown, '');
  }
  return lines.join('\n');
}

async function provisionWorkspaceSlots(db, { actorId, actorRoles, projectId, workspaceId, origin, actor }) {
  const workspace = await resolveManagedWorkspace(db, { projectId, workspaceId, actor });
  if (!workspace) return workspaceNotFound();
  const gate = requireWorkspaceManager(actor, actorRoles, workspace.id);
  if (gate) return gate;
  const project = await getProject(db, projectId);
  if (!project) {
    return { ok: false, status: 404, error: 'project_not_found', message: 'Project not found.' };
  }
  // A merged/archived template provisions nothing (locked
  // decision 7, S5): its Workspaces accept no tickets, so new
  // agents there could never work. Provision under the canonical
  // Project instead.
  if (project.archived_at) {
    return {
      ok: false, status: 409, error: 'project_archived',
      message: `Project ${project.name} is merged/archived and provisions no agents${project.merged_into_project_id ? `; provision under the canonical project (${project.merged_into_project_id}) instead` : ''}.`,
    };
  }
  try {
    return await db.withTransaction(async (client) => {
      const entries = await workflows.includedDefinitions(client, project.id, workspace.id);
      const { rows: assignmentRows } = await client.query(
        'SELECT * FROM workspace_role_assignments WHERE workspace_id = $1',
        [workspace.id]
      );
      const memberUsers = await workspaces.workspaceMemberUsers(client, workspace.id);
      const memberById = new Map(memberUsers.map((u) => [u.id, u]));
      // The active agent holding a slot, if any. Human holders do
      // not fill a slot for provisioning (see header), and neither
      // does a deactivated agent.
      const activeAgentHolder = (workflowId, role) => {
        for (const a of assignmentRows) {
          if (a.workflow_id !== workflowId || a.role !== role) continue;
          const holder = memberById.get(a.user_id);
          if (holder && (holder.kind || 'human') === 'agent' && holder.is_active !== false) {
            return holder;
          }
        }
        return null;
      };
      const plan = [];
      const skipped = [];
      for (const entry of entries) {
        if (!entry.workflow) continue;
        for (const role of workflows.flowRolesFromDefinition(entry.definition)) {
          const holder = activeAgentHolder(entry.workflow.id, role);
          if (holder) {
            skipped.push({
              workflow_id: entry.workflow.id,
              workflow_name: entry.workflow.name,
              role,
              held_by: holder.username,
            });
          } else {
            plan.push({ entry, role });
          }
        }
      }
      const generatedAt = new Date().toISOString();
      if (plan.length === 0) {
        return {
          ok: true, status: 200,
          workspace: publicWorkspace(workspace, actor, actorRoles),
          provisioned: [],
          skipped,
          package_markdown: composeProvisioningPackage({
            project, workspace, provisioned: [], skipped, generatedAt, base: resolvePublicUrl({ origin }),
          }),
          generated_at: generatedAt,
        };
      }
      const external = project.type === 'external';
      let bundle = null;
      if (external) {
        bundle = await onboarding.buildProjectPromptBundle(client, {
          projectId: project.id, origin, workspaceId: workspace.id,
        });
        if (!bundle.ok) abort(bundle);
      }
      const multiWorkflow = entries.filter((e) => e.workflow).length > 1;
      const projectSlug = slugifyProjectName(project.name);
      const workspaceSlug = workspace.is_default ? null : slugifyProjectName(workspace.name);
      const provisioned = [];
      for (const { entry, role } of plan) {
        const parts = [projectSlug];
        if (workspaceSlug) parts.push(workspaceSlug);
        if (multiWorkflow) parts.push(slugifyProjectName(entry.workflow.name));
        parts.push(role);
        const username = await uniqueAgentUsername(client, parts.join('-'));
        if (!username) {
          abort({ ok: false, status: 409, error: 'username_taken', message: `No free username for role agent ${parts.join('-')}.` });
        }
        const displayName = multiWorkflow
          ? `${project.name} ${entry.workflow.name} ${onboarding.roleLabel(role)}`
          : `${project.name} ${onboarding.roleLabel(role)}`;
        const created = await auth.createAgentTx(client, {
          username,
          displayName: workspace.is_default ? displayName : `${displayName} (${workspace.name})`,
          role,
          projectId: project.id,
          createdBy: actorId,
          workspaceId: workspace.id,
        });
        if (!created.ok) abort(created);
        await joinWorkspaceWithSlots(client, {
          workspaceId: workspace.id,
          userId: created.user.id,
          slots: [{ workflowId: entry.workflow.id, role }],
        });
        let slotOnboarding = null;
        if (external) {
          const doc = await onboarding.buildOnboardingDocument(client, {
            projectId: project.id, role, workflowId: entry.workflow.id, workspaceId: workspace.id, origin,
          });
          if (!doc.ok) abort(doc);
          slotOnboarding = {
            markdown: doc.document.markdown,
            generated_at: doc.document.generated_at,
            chat_room: doc.chat_room,
            prompt_bundle: {
              markdown: bundle.bundle.markdown,
              generated_at: bundle.bundle.generated_at,
              base_url: bundle.base_url,
            },
          };
        }
        provisioned.push({
          user_id: created.user.id,
          username: created.user.username,
          display_name: created.user.display_name,
          workflow_id: entry.workflow.id,
          workflow_name: entry.workflow.name,
          role,
          key: created.key,
          onboarding: slotOnboarding,
        });
      }
      return {
        ok: true, status: 201,
        workspace: publicWorkspace(workspace, actor, actorRoles),
        provisioned,
        skipped,
        package_markdown: composeProvisioningPackage({
          project, workspace, provisioned, skipped, generatedAt, base: resolvePublicUrl({ origin }),
        }),
        generated_at: generatedAt,
      };
    });
  } catch (err) {
    if (err.result) return err.result;
    throw err;
  }
}

module.exports = {
  PROJECT_TYPES,
  ONBOARDING_MODES,
  slugifyProjectName,
  fitAgentUsernameBase,
  MAX_GENERATED_USERNAME_LENGTH,
  createProject,
  updateProjectType,
  updateProjectOnboardingMode,
  preprovisionProjectAgent,
  provisionWorkflowAgents,
  listProjects,
  getProject,
  assignTicketProject,
  listMyWorkspaces,
  listProjectWorkspaces,
  createWorkspace,
  getWorkspaceDetail,
  addWorkspaceMember,
  removeWorkspaceMember,
  assignWorkspaceRole,
  unassignWorkspaceRole,
  issueWorkspaceKey,
  revokeWorkspaceKey,
  provisionWorkspaceSlots,
};
