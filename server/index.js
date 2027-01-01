// quiet: dotenv's tip lines are not JSON and would break the
// one-JSON-object-per-line log contract (ticket a61209b4).
require('dotenv').config({ quiet: true });
process.env.TZ = process.env.TZ || 'America/Phoenix';
const express = require('express');
const cors = require('cors');
const db = require('./database');
const { legalTransitions, legalTransitionsFor } = require('./stateMachine');
const tickets = require('./tickets');
const tasks = require('./tasks');
const documents = require('./documents');
const monitor = require('./monitor');
const projects = require('./projects');
const onboarding = require('./onboarding');
const workflows = require('./workflows');
const workspaces = require('./workspaces');
const auth = require('./auth');
const admin = require('./admin');
const { createLogger, requestContextMiddleware, errorHandlerMiddleware } = require('./logger');

const log = createLogger('index');

const app = express();
// Structured logging + request id (ticket a61209b4): first, so
// every request — including auth refusals and body-parse
// failures downstream — gets an id (nginx $request_id honored,
// UUID generated otherwise), an X-Request-Id response header and
// one JSON access line. See server/logger.js.
app.use(requestContextMiddleware);
app.use(cors());
// 2 MB, not the 100 KB default: the agent document upload carries its
// file content base64-encoded in JSON (1 MiB decoded is ~1.4 MB on the
// wire), and the global parser runs before any route handler, so the
// route cannot raise its own limit. The service still caps decoded
// content at 1 MiB — see MAX_AGENT_UPLOAD_BYTES in documents.js.
app.use(express.json({ limit: '2mb' }));
// Body-parse failures (malformed JSON 400, oversized 413) get a
// JSON answer and a JSON log line instead of Express's default
// HTML stack page (ticket a61209b4 review). The same handler is
// mounted again at the end of the app for route errors.
app.use(errorHandlerMiddleware);

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'relay' });
});

// --- Public auth endpoints (no session needed) ---

// Tells the frontend whether first-run setup is still open.
app.get('/api/auth/status', async (req, res) => {
  try {
    res.json({ setup_required: await auth.setupRequired(db) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// First-run setup: creates the first admin, and only while the users
// table is empty. There is no pre-seeded account or password.
app.post('/api/auth/setup', async (req, res) => {
  try {
    const result = await auth.createFirstAdmin(db, {
      username: req.body ? req.body.username : undefined,
      password: req.body ? req.body.password : undefined,
      displayName: req.body ? req.body.display_name : undefined,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.status(201).json(result.user);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const result = await auth.login(db, {
      username: req.body ? req.body.username : undefined,
      password: req.body ? req.body.password : undefined,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json({ token: result.token, user: result.user, expires_at: result.expires_at });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Everything below requires a valid session or API key ---
// The actor is always the authenticated user (req.user): the server
// derives the required role from the state machine and ignores any
// actor_role the client sends (design doc ch. 11). An API key
// authenticates exactly like a session (design doc ch. 12).
app.use('/api', auth.requireAuth(db));
// Manage-key platform gate (ticket 1640fa7e): creating, listing,
// rotating or revoking API keys — and viewing key metadata — is a
// platform operation, so every admin manage-key path requires a
// signed-in admin session (auth.requireAdminSession). An API key
// answers 403 session_required whatever roles its owner holds; the
// role-only requireAdmin below would have let an admin-role key mint
// further keys. The gate mounts before requireAdmin so the refusal
// order holds (401 unauthenticated from requireAuth, then
// session_required for key callers, then wrong_role for a signed-in
// non-admin). A future admin key endpoint joins this list and
// inherits the gate. The onboarding prefix covers both the package
// read (masked key metadata) and rotate-key; users/agents mints the
// new agent's first key, so it is a manage-key path too. The exact
// GET /api/admin/users carries per-agent key status, so it is gated
// as a key-metadata view without touching the other user routes.
app.use([
  '/api/admin/users/agents',
  '/api/admin/users/:id/api-keys',
  '/api/admin/api-keys',
  '/api/admin/projects/:id/onboarding/:role',
], auth.requireAdminSession);
app.get('/api/admin/users', auth.requireAdminSession);
// Credential issuance beyond keys is gated the same way (ticket
// 1640fa7e review return): creating a user can create a human admin
// with a caller-chosen password, and reset-password can take over
// an existing admin account — either lets an admin-role key sign in
// as a session and walk through the gate above. Exact-POST mounts,
// so the other user routes (PATCH roles/kind/active, DELETE, PATCH
// project) keep the role-only requireAdmin: they issue no
// credential and leak no key.
app.post('/api/admin/users', auth.requireAdminSession);
app.post('/api/admin/users/:id/reset-password', auth.requireAdminSession);
app.use('/api/admin', auth.requireAdmin);

app.post('/api/auth/logout', async (req, res) => {
  try {
    await auth.logout(db, req.token);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/auth/me', (req, res) => {
  res.json(req.user);
});

// Legal transition table: the single source of truth for the UI.
// ?workflow_id= returns that workflow's table (its own states and
// transitions plus the implicit create/cancel rules); without it the
// built-in 14-state table is returned, exactly as before.
app.get('/api/meta/transitions', async (req, res) => {
  try {
    const workflowId = req.query.workflow_id ? String(req.query.workflow_id).trim() : '';
    const workflowVersionId = req.query.workflow_version_id ? String(req.query.workflow_version_id).trim() : '';
    if (!workflowId && !workflowVersionId) return res.json(legalTransitions());
    // A ticket's snapshot table (ticket 0dec4b81, S3):
    // ?workflow_version_id= returns the published version's table,
    // under the same visibility rule as its workflow.
    if (workflowVersionId) {
      const versionRow = await workspaces.getWorkflowVersion(db, workflowVersionId);
      if (!versionRow || (workflowId && versionRow.workflow_id !== workflowId)) {
        return res.status(404).json({ error: 'workflow_not_found', message: 'Workflow not found.' });
      }
      const owner = await workflows.getWorkflow(db, versionRow.workflow_id, {
        assignedProjectId: req.user.project_id,
        actor: req.actor,
      });
      if (!owner.ok) return res.status(404).json({ error: 'workflow_not_found', message: 'Workflow not found.' });
      const snapshot = workflows.definitionFromVersionRow(versionRow);
      if (!snapshot) return res.status(404).json({ error: 'workflow_not_found', message: 'Workflow not found.' });
      return res.json(legalTransitionsFor(snapshot));
    }
    // Workspace visibility (ticket fdc8d948, S2): a workflow of a
    // Project whose Workspaces the caller does not belong to
    // answers exactly like a nonexistent workflow.
    const found = await workflows.getWorkflow(db, workflowId, {
      assignedProjectId: req.user.project_id,
      actor: req.actor,
    });
    if (!found.ok) return res.status(404).json({ error: 'workflow_not_found', message: 'Workflow not found.' });
    const definition = workflows.definitionFromRow(found.workflow);
    if (!definition) return res.status(404).json({ error: 'workflow_not_found', message: 'Workflow not found.' });
    res.json(legalTransitionsFor(definition));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Public user directory (ticket 978e4721): any authenticated account
// may read it — the ticket detail page resolves ids to display names
// for every viewer. Only id/username/display_name; see
// auth.listPublicDirectory.
app.get('/api/users', async (req, res) => {
  try {
    res.json(await auth.listPublicDirectory(db));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tickets', async (req, res) => {
  try {
    const result = await tickets.createTicket(db, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      title: req.body ? req.body.title : undefined,
      description: req.body ? req.body.description : undefined,
      source: req.body ? req.body.source : undefined,
      reason: req.body ? req.body.reason : undefined,
      projectId: req.body ? req.body.project_id : undefined,
      // The workflow the ticket follows (design doc ch. 15); omitted
      // means the built-in 14-state development flow.
      workflowId: req.body ? req.body.workflow_id : undefined,
      // Implementing a Prototype (ticket b14207c5): the document this
      // ticket implements, linked on the document when created.
      documentId: req.body ? req.body.document_id : undefined,
      // The plan (ticket d9f355b4): which tickets this one depends
      // on and which files it will touch, declared at creation.
      dependsOn: req.body ? req.body.depends_on : undefined,
      files: req.body ? req.body.files : undefined,
      // Workspace enforcement (ticket fdc8d948, S2): explicit
      // workspace_id validated against the actor's memberships,
      // else the Project default Workspace.
      workspaceId: req.body ? req.body.workspace_id : undefined,
      // Cross-workflow handoff link (ticket b7afdef4, S5): the
      // source ticket in the same Workspace this creation hands
      // off from (Topic Selection -> Video Production).
      handoffFromTicketId: req.body ? req.body.handoff_from_ticket_id : undefined,
      // Assigned-project scope (ticket c9765876 review): the same
      // assignment the detail route enforces, so create cannot
      // mint a ticket its creator then gets 403 reading back.
      assignedProjectId: req.user.project_id,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.status(201).json(result.ticket);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/tickets', async (req, res) => {
  try {
    const statuses = req.query.status
      ? String(req.query.status).split(',').map((s) => s.trim()).filter(Boolean)
      : null;
    // ?project_id=<uuid> filters to one project; ?project_id=none lists
    // uncategorized tickets. Absent means all projects. An account
    // assigned to one project only ever sees that project's tickets:
    // the assignment overrides the query filter.
    const projectFilter = req.query.project_id ? String(req.query.project_id).trim() : undefined;
    // ?waiting_on=agent|dylan|external|none filters by the waiting
    // condition (ticket 8e8d615a); an unknown value is a 400, not a
    // silently unfiltered list.
    const waitingFilter = req.query.waiting_on ? String(req.query.waiting_on).trim() : undefined;
    if (waitingFilter && waitingFilter !== 'none' && !tickets.WAITING_ON_VALUES.includes(waitingFilter)) {
      return res.status(400).json({ error: 'bad_request', message: `waiting_on must be one of ${tickets.WAITING_ON_VALUES.join(', ')}, none.` });
    }
    const rows = await tickets.listTickets(db, statuses, projectFilter || undefined, req.user.project_id, req.actor, waitingFilter);
    // Every row carries the caller's next step (ticket 7da410a5): the
    // list shows the Next-step column on all tabs, and the Gantt and
    // Dashboard callers ignore the extra field.
    res.json(await tickets.attachNextTransitions(db, rows, req.user.roles, req.actor));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/tickets/:id', async (req, res) => {
  try {
    const result = await tickets.getTicketDetail(db, req.params.id, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      // An account assigned to one project may not read other projects'
      // tickets (403 out_of_scope, audited) — same scope as transitions.
      assignedProjectId: req.user.project_id,
      // Workspace visibility (ticket fdc8d948, S2): cross-Workspace
      // reads answer 404, never 403.
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json(result.ticket);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/tickets/:id/transitions', async (req, res) => {
  try {
    const result = await tickets.getTicketTransitions(db, req.params.id, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      // Same project scope as the ticket detail above.
      assignedProjectId: req.user.project_id,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json(result.transitions);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tickets/:id/transitions', async (req, res) => {
  try {
    const result = await tickets.transitionTicket(db, req.params.id, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      toStatus: req.body ? req.body.to_status : undefined,
      reason: req.body ? req.body.reason : undefined,
      handoff: req.body ? req.body.handoff : undefined,
      artifacts: req.body ? req.body.artifacts : undefined,
      // The onboarding version the caller works from (ticket 474f772a):
      // recorded when it matches the current fingerprint, never blocks.
      onboardingVersion: req.body ? req.body.onboarding_version : undefined,
      // Waiting condition carried by the move (ticket 8e8d615a):
      // waiting_on + waiting_reason sets it atomically; omitting
      // waiting_on clears any existing condition.
      waitingOn: req.body ? req.body.waiting_on : undefined,
      waitingReason: req.body ? req.body.waiting_reason : undefined,
      // An account assigned to one project may not transition tickets
      // of any other project (403 out_of_scope, no history row is
      // written for the refusal).
      assignedProjectId: req.user.project_id,
      // Workspace membership + workflow-scoped role (ticket
      // fdc8d948, S2).
      actor: req.actor,
    });
    // A pickup blocked by sequencing or files (ticket 09495bf3)
    // carries the structured block, the same spread the claim route
    // has — so an API caller (and the UI) can see which tickets and
    // files stand in the way without parsing the message. A move
    // refused by a gate-history requirement (ticket 443c1ca1)
    // carries the missing gate pair the same way.
    if (!result.ok) {
      return res.status(result.status).json({
        error: result.error,
        message: result.message,
        ...(result.blocking ? { blocking: result.blocking } : {}),
        ...(result.missingGate ? { missingGate: result.missingGate } : {}),
      });
    }
    res.json({ ticket: result.ticket, transition: result.transition });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Claim an unassigned ticket in place (ticket c1ff08e3, design doc
// ch. 12): the caller becomes the owner without the ticket moving
// state. Same shape as the transitions route above.
app.post('/api/tickets/:id/claim', async (req, res) => {
  try {
    const result = await tickets.claimTicket(db, req.params.id, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      // The onboarding version the caller works from (ticket 474f772a):
      // a stale version is 403 onboarding_stale with the current
      // version, so the caller knows what to re-fetch.
      onboardingVersion: req.body ? req.body.onboarding_version : undefined,
      // An account assigned to one project may not claim tickets of
      // any other project (403 out_of_scope).
      assignedProjectId: req.user.project_id,
      actor: req.actor,
    });
    if (!result.ok) {
      // A claim blocked by sequencing or files (ticket d9f355b4)
      // carries the structured block, so an API caller can see which
      // tickets and files stand in the way without parsing the message.
      // A stale onboarding version (ticket 474f772a) carries the
      // current version the same way.
      return res.status(result.status).json({
        error: result.error,
        message: result.message,
        ...(result.blocking ? { blocking: result.blocking } : {}),
        ...(result.current_version ? { current_version: result.current_version } : {}),
      });
    }
    res.json({ ticket: result.ticket, transition: result.transition });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Task endpoints (ticket 0ae37c3b, design doc ch. 38) ---
// The Task sub-dimension under Tickets. Create / edit / delete are
// leader-only; status updates are leader or engineer; reads are open
// to anyone who can read the parent ticket (same project scope as
// the ticket detail). The service enforces it all; the routes pass
// the result straight through, like the ticket routes above.
app.get('/api/tickets/:id/tasks', async (req, res) => {
  try {
    const result = await tasks.listTasks(db, req.params.id, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      assignedProjectId: req.user.project_id,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json(result.tasks);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tickets/:id/tasks', async (req, res) => {
  try {
    const result = await tasks.createTask(db, req.params.id, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      title: req.body ? req.body.title : undefined,
      assignedProjectId: req.user.project_id,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.status(201).json(result.task);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/tasks/:taskId', async (req, res) => {
  try {
    const result = await tasks.updateTask(db, req.params.taskId, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      title: req.body && req.body.title !== undefined ? req.body.title : undefined,
      status: req.body && req.body.status !== undefined ? req.body.status : undefined,
      assignedProjectId: req.user.project_id,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json(result.task);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/tasks/:taskId', async (req, res) => {
  try {
    const result = await tasks.deleteTask(db, req.params.taskId, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      assignedProjectId: req.user.project_id,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.status(204).end();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Claim queue (design doc ch. 12): the tickets the caller
// can currently pick up, each with the transition they would take next.
app.get('/api/queue', async (req, res) => {
  try {
    const projectFilter = req.query.project_id ? String(req.query.project_id).trim() : undefined;
    // An account assigned to one project only ever sees that project's
    // queue, whatever project filter it passes.
    res.json(await tickets.listClaimable(db, req.user.roles, projectFilter || undefined, req.user.project_id, req.actor));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- PM stall monitor (design doc ch. 13) ---
// The server detects stalled tickets and keeps the reminder state;
// the PM duty agent polls every 15 minutes and sends the reminders
// and escalations itself — the server has no channel to the chat
// rooms. All three endpoints are PM-only and scoped to the caller's
// assigned project, like the ticket reads.
app.get('/api/monitor/stalled', async (req, res) => {
  try {
    res.json(await monitor.listStalled(db, { assignedProjectId: req.user.project_id, actor: req.actor }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/monitor/stalled/:id/reminded', async (req, res) => {
  try {
    const result = await monitor.acknowledgeReminder(db, req.params.id, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      assignedProjectId: req.user.project_id,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json({ ticket: result.ticket, reminder: result.reminder });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/monitor/stalled/:id/escalated', async (req, res) => {
  try {
    const result = await monitor.acknowledgeEscalation(db, req.params.id, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      assignedProjectId: req.user.project_id,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json({ ticket: result.ticket, reminder: result.reminder });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Project endpoints (Project view) ---
// Any authenticated user may list projects; creating one is PM or Admin.

app.get('/api/projects', async (req, res) => {
  try {
    res.json(await projects.listProjects(db, req.actor));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/projects', async (req, res) => {
  try {
    const result = await projects.createProject(db, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      // S2 (ticket fdc8d948): API-key actors cannot create projects.
      actor: req.actor,
      name: req.body ? req.body.name : undefined,
      description: req.body ? req.body.description : undefined,
      type: req.body ? req.body.type : undefined,
      workflowId: req.body ? req.body.workflow_id : undefined,
      // The origin the request came in on: the project prompt bundle
      // prints it as the platform's base URL (PUBLIC_URL env wins
      // when it is set; see server/publicUrl.js).
      origin: `${req.protocol}://${req.get('host')}`,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    // External creation returns the role agents too, each with its
    // API key (shown exactly once, here) and onboarding package.
    res.status(201).json({ project: result.project, agents: result.agents });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/projects/:id', async (req, res) => {
  try {
    const project = await projects.getProject(db, req.params.id);
    if (!project) return res.status(404).json({ error: 'project_not_found', message: 'Project not found.' });
    res.json(project);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Change a project's type between internal and external (ticket
// e21dda61) and/or its onboarding mode between 'platform' and
// 'one-agent' (ticket 20559c3f). Admin-only; the services enforce
// it. Flipping to external provisions the missing role agents (keys
// shown once); flipping to internal keeps the agents and their keys
// and stops external onboarding. Flipping to the same type is a
// no-op. Changing the onboarding mode only selects which onboarding
// narrative the document builders generate — no agents are created
// or removed, no key is issued. A body with neither field is 400;
// a body with both applies the type flip first, then the mode.
// A type flip is a credential-issuing platform operation (ticket
// 1640fa7e review return): flipping to external provisions the
// missing role agents and returns their shown-once keys, so any
// body carrying `type` passes the session gate first — an
// admin-role API key answers 403 session_required and nothing is
// provisioned. A mode-only body issues nothing and keeps the
// service's admin-role check. updateProjectType re-checks the
// credential type on the external branch as a backstop.
app.patch('/api/projects/:id', (req, res, next) => {
  if (req.body && req.body.type !== undefined) {
    return auth.requireAdminSession(req, res, next);
  }
  return next();
}, async (req, res) => {
  try {
    const body = req.body || {};
    const hasType = body.type !== undefined;
    const hasMode = body.onboarding_mode !== undefined;
    if (!hasType && !hasMode) {
      return res.status(400).json({ error: 'bad_request', message: 'Nothing to update: provide type or onboarding_mode.' });
    }
    let project = null;
    let agents = [];
    if (hasType) {
      const typed = await projects.updateProjectType(db, {
        actorId: req.user.id,
        actorRoles: req.user.roles,
        actor: req.actor,
        projectId: req.params.id,
        type: body.type,
        // The origin the request came in on: the project prompt bundle
        // prints it as the platform's base URL (PUBLIC_URL env wins
        // when it is set; see server/publicUrl.js).
        origin: `${req.protocol}://${req.get('host')}`,
      });
      if (!typed.ok) return res.status(typed.status).json({ error: typed.error, message: typed.message });
      project = typed.project;
      agents = typed.agents;
    }
    if (hasMode) {
      const moded = await projects.updateProjectOnboardingMode(db, {
        actorId: req.user.id,
        actorRoles: req.user.roles,
        projectId: req.params.id,
        onboardingMode: body.onboarding_mode,
      });
      if (!moded.ok) return res.status(moded.status).json({ error: moded.error, message: moded.message });
      project = moded.project;
    }
    // A flip to external returns the newly created role agents, each
    // with its API key (shown exactly once, here) and onboarding
    // package; any other change returns an empty agents list.
    res.json({ project, agents });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Pre-provision one role agent for an external project, without a
// key (ticket 20559c3f, D2): the announcement step of one-agent
// mode. Admin only (the /api/admin router enforces it); the service
// enforces the project and role gates. The account is created with
// no API key — the credential is minted later, at binding time, via
// the existing create-key endpoint, and Dylan hands it over in the
// chatroom. A role that already has an active agent in the project
// is 409 `username_taken`; a non-external project is 400
// `not_external`.
app.post('/api/admin/projects/:id/agents', async (req, res) => {
  try {
    const result = await projects.preprovisionProjectAgent(db, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      projectId: req.params.id,
      role: req.body ? req.body.role : undefined,
      // Workflow-addressed pre-provisioning (ticket 0dec4b81, S3):
      // provision this workflow's slot for the role.
      workflowId: req.body ? req.body.workflow_id : undefined,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.status(201).json({ user: result.user });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Move a ticket into a project, or back to uncategorized
// (project_id null or blank). PM only; the service enforces it.
app.patch('/api/tickets/:id/project', async (req, res) => {
  try {
    const result = await projects.assignTicketProject(db, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      ticketId: req.params.id,
      projectId: req.body ? req.body.project_id : undefined,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json(result.ticket);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update a ticket's plan (ticket d9f355b4): the Leader sets
// depends_on and files when decomposing, or adjusts them afterwards.
// A field left out keeps its current value; null clears it. The
// service enforces the leader-only rule; the route passes the result
// straight through, like the ticket routes above.
app.patch('/api/tickets/:id/plan', async (req, res) => {
  try {
    const result = await tickets.updateTicketPlan(db, req.params.id, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      dependsOn: req.body ? req.body.depends_on : undefined,
      files: req.body ? req.body.files : undefined,
      assignedProjectId: req.user.project_id,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json(result.ticket);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Set or clear a ticket's waiting condition (ticket 8e8d615a):
// { waiting_on: 'agent' | 'dylan' | 'external', reason } sets it
// (reason required), { waiting_on: null } clears it. The service
// enforces who may (assignee, current-state owner role, PM,
// Leader) and the Workspace 404 rule; the route passes the result
// straight through, like the plan route above.
app.patch('/api/tickets/:id/waiting', async (req, res) => {
  try {
    const result = await tickets.updateTicketWaiting(db, req.params.id, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      waitingOn: req.body ? req.body.waiting_on : undefined,
      reason: req.body ? req.body.reason : undefined,
      assignedProjectId: req.user.project_id,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json(result.ticket);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Workflow endpoints (design doc ch. 14, ch. 19) ---
// A workflow maps each ticket state to the role responsible for it.
// Reads are project-scoped like the ticket reads: an account assigned
// to one project only sees that project's workflows plus the global
// workflows; asking for another project's list is 403 out_of_scope.
// Mutations are Admin only; the service enforces it.
app.get('/api/workflows', async (req, res) => {
  try {
    const projectId = req.query.project_id ? String(req.query.project_id).trim() : undefined;
    if (req.user.project_id && projectId && projectId !== req.user.project_id) {
      return res.status(403).json({ error: 'out_of_scope', message: 'This project is not the one you are assigned to.' });
    }
    res.json(await workflows.listWorkflows(db, {
      projectId,
      assignedProjectId: req.user.project_id,
      actor: req.actor,
    }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Built-in example workflows for the editor's one-click templates
// (design doc ch. 15). Read-only reference data, not project-scoped:
// the single source is server/workflowExamples.js, also used by the
// service tests. Any authenticated user may read them.
app.get('/api/workflow-examples', async (req, res) => {
  try {
    res.json(workflows.listWorkflowExamples());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/workflows/:id', async (req, res) => {
  try {
    const result = await workflows.getWorkflow(db, req.params.id, {
      assignedProjectId: req.user.project_id,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json(result.workflow);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Multi-workflow provisioning (ticket 0dec4b81, S3): a workflow
// created into (or moved into) an external Project provisions its
// role agents with Workspace-scoped keys, returned beside the
// workflow with each key shown exactly once — the project-creation
// handoff shape. Only a signed-in session mints agents: an API key
// is scoped to one Workspace and must not mint fresh keys outside
// its scope (the S2 project-creation ruling); pins and human
// assignments still happen in the service either way. A
// provisioning failure does not uncreate the workflow — it is
// reported beside it so the admin can provision by hand.
async function provisionWorkflowAgentsFor(req, workflow) {
  if (!workflow.project_id) return {};
  if (!req.actor || req.actor.auth_type !== 'session') return {};
  try {
    const provisioned = await projects.provisionWorkflowAgents(db, {
      projectId: workflow.project_id,
      workflowId: workflow.id,
      actorId: req.user.id,
      origin: `${req.protocol}://${req.get('host')}`,
    });
    if (!provisioned.ok) return { agents: [], provisioning_error: provisioned.message || provisioned.error };
    return provisioned.agents.length > 0 ? { agents: provisioned.agents } : {};
  } catch (err) {
    return { agents: [], provisioning_error: err.message };
  }
}

app.post('/api/workflows', async (req, res) => {
  try {
    const result = await workflows.createWorkflow(db, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      name: req.body ? req.body.name : undefined,
      projectId: req.body ? req.body.project_id : undefined,
      roles: req.body ? req.body.roles : undefined,
      states: req.body ? req.body.states : undefined,
      transitions: req.body ? req.body.transitions : undefined,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    const extra = await provisionWorkflowAgentsFor(req, result.workflow);
    res.status(201).json({ ...result.workflow, ...extra });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/workflows/:id', async (req, res) => {
  try {
    const result = await workflows.updateWorkflow(db, req.params.id, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      name: req.body ? req.body.name : undefined,
      projectId: req.body ? req.body.project_id : undefined,
      roles: req.body ? req.body.roles : undefined,
      states: req.body ? req.body.states : undefined,
      transitions: req.body ? req.body.transitions : undefined,
      assignedProjectId: req.user.project_id,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    // Moving a workflow into an external Project provisions its
    // role agents the same way creating it there does (ticket
    // 0dec4b81, S3); an in-place edit provisions nothing new
    // (every slot is already held, so the call is a no-op).
    const extra = req.body && req.body.project_id !== undefined
      ? await provisionWorkflowAgentsFor(req, result.workflow)
      : {};
    res.json({ ...result.workflow, ...extra });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// The published versions of one workflow (ticket 0dec4b81, S3),
// oldest first, under the workflow's own visibility rule. The pin
// upgrade caller picks a version id from this list.
app.get('/api/workflows/:id/versions', async (req, res) => {
  try {
    const result = await workflows.listWorkflowVersions(db, req.params.id, {
      assignedProjectId: req.user.project_id,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json({ versions: result.versions });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Workspace workflow pins (ticket 0dec4b81, S3): read the version
// each included workflow is pinned at in one Workspace, and the
// explicit upgrade that moves a pin (Admin + membership; affects
// new tickets only, never in-flight ones). A Workspace the caller
// cannot see answers the same 404 as a nonexistent one.
app.get('/api/projects/:id/workspaces/:workspaceId/workflow-pins', async (req, res) => {
  try {
    const result = await workspaces.listWorkspacePins(db, {
      projectId: req.params.id,
      workspaceId: req.params.workspaceId,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json({ pins: result.pins });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/projects/:id/workspaces/:workspaceId/workflow-pins', async (req, res) => {
  try {
    const result = await workspaces.upgradeWorkspacePin(db, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      projectId: req.params.id,
      workspaceId: req.params.workspaceId,
      workflowId: req.body ? req.body.workflow_id : undefined,
      workflowVersionId: req.body ? req.body.workflow_version_id : undefined,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json({ pin: result.pin });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Workspace management (ticket 119cbdf3, S4) ---
// Create/list/select Workspaces under a Project, manage members
// and workflow-scoped role assignments, issue/revoke scoped keys
// (shown once, to a manager's session only). A Workspace the
// caller does not belong to answers the same 404 as a nonexistent
// one — including for a maintainer/admin non-member (decision 3).
// The service (server/projects.js) enforces the gates; these
// routes pass the actor context through like every other route.

// The caller's own Workspaces across all Projects: the selector
// and TicketList filter source.
app.get('/api/workspaces', async (req, res) => {
  try {
    const result = await projects.listMyWorkspaces(db, {
      actor: req.actor, actorRoles: req.user.roles,
    });
    res.json({ workspaces: result.workspaces });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/projects/:id/workspaces', async (req, res) => {
  try {
    const result = await projects.listProjectWorkspaces(db, {
      projectId: req.params.id, actor: req.actor, actorRoles: req.user.roles,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json({ workspaces: result.workspaces });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/projects/:id/workspaces', async (req, res) => {
  try {
    const result = await projects.createWorkspace(db, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      projectId: req.params.id,
      name: req.body ? req.body.name : undefined,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.status(201).json({ workspace: result.workspace });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/projects/:id/workspaces/:workspaceId', async (req, res) => {
  try {
    const result = await projects.getWorkspaceDetail(db, {
      projectId: req.params.id,
      workspaceId: req.params.workspaceId,
      actor: req.actor,
      actorRoles: req.user.roles,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json({
      workspace: result.workspace,
      members: result.members,
      assignments: result.assignments,
      workflows: result.workflows,
      pins: result.pins,
      keys: result.keys,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/projects/:id/workspaces/:workspaceId/members', async (req, res) => {
  try {
    const result = await projects.addWorkspaceMember(db, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      projectId: req.params.id,
      workspaceId: req.params.workspaceId,
      userId: req.body ? req.body.user_id : undefined,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json({ member: result.member });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/projects/:id/workspaces/:workspaceId/members/:userId', async (req, res) => {
  try {
    const result = await projects.removeWorkspaceMember(db, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      projectId: req.params.id,
      workspaceId: req.params.workspaceId,
      userId: req.params.userId,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json({ removed: result.removed, revoked_keys: result.revoked_keys });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/projects/:id/workspaces/:workspaceId/assignments', async (req, res) => {
  try {
    const result = await projects.assignWorkspaceRole(db, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      projectId: req.params.id,
      workspaceId: req.params.workspaceId,
      userId: req.body ? req.body.user_id : undefined,
      workflowId: req.body ? req.body.workflow_id : undefined,
      role: req.body ? req.body.role : undefined,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json({ assignment: result.assignment });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/projects/:id/workspaces/:workspaceId/assignments', async (req, res) => {
  try {
    const result = await projects.unassignWorkspaceRole(db, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      projectId: req.params.id,
      workspaceId: req.params.workspaceId,
      userId: req.body ? req.body.user_id : undefined,
      workflowId: req.body ? req.body.workflow_id : undefined,
      role: req.body ? req.body.role : undefined,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json({ removed: result.removed });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Issue a Workspace-scoped key for a member agent: the full key is
// in this response exactly once and never re-served.
app.post('/api/projects/:id/workspaces/:workspaceId/keys', async (req, res) => {
  try {
    const result = await projects.issueWorkspaceKey(db, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      projectId: req.params.id,
      workspaceId: req.params.workspaceId,
      userId: req.body ? req.body.user_id : undefined,
      name: req.body ? req.body.name : undefined,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.status(201).json({ key: result.key });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/projects/:id/workspaces/:workspaceId/keys/:keyId/revoke', async (req, res) => {
  try {
    const result = await projects.revokeWorkspaceKey(db, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      projectId: req.params.id,
      workspaceId: req.params.workspaceId,
      keyId: req.params.keyId,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json({ key: result.key });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// One-click slot provisioning (ticket 9f8086c9): a session manager
// provisions every unfilled role slot of the Workspace — agent
// account, membership, slot assignment, Workspace-scoped key —
// and receives the shown-once package (full keys and onboarding
// documents exist only in this response). Idempotent: slots held
// by an active agent are skipped, so a re-run provisions nothing.
app.post('/api/projects/:id/workspaces/:workspaceId/provision-slots', async (req, res) => {
  try {
    const result = await projects.provisionWorkspaceSlots(db, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      projectId: req.params.id,
      workspaceId: req.params.workspaceId,
      // The origin the request came in on: the prompt bundle
      // prints the base URL agents connect to.
      origin: `${req.protocol}://${req.get('host')}`,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.status(result.status).json({
      workspace: result.workspace,
      provisioned: result.provisioned,
      skipped: result.skipped,
      package_markdown: result.package_markdown,
      generated_at: result.generated_at,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/workflows/:id', async (req, res) => {
  try {
    const result = await workflows.deleteWorkflow(db, req.params.id, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      assignedProjectId: req.user.project_id,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json(result.workflow);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// The workflow in force for a project: its chosen workflow, or null
// when the project has chosen none. Setting the chosen workflow takes
// a workflow id, or null to clear it.
app.get('/api/projects/:id/active-workflow', async (req, res) => {
  try {
    const result = await workflows.getActiveWorkflow(db, req.params.id, {
      assignedProjectId: req.user.project_id,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json({ workflow: result.workflow });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/projects/:id/active-workflow', async (req, res) => {
  try {
    const result = await workflows.setActiveWorkflow(db, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      projectId: req.params.id,
      workflowId: req.body ? req.body.workflow_id : undefined,
      assignedProjectId: req.user.project_id,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json({ workflow: result.workflow });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Document endpoints (design doc ch. 17) ---
// Documents filed in the platform, with user-defined categories.
// Reads are project-scoped like the ticket reads (an account assigned
// to one project only sees that project's documents); filing a
// document, adding a category or deleting one is PM or Admin, and the
// service enforces it. Download renders the stored markdown content
// as a .md file on the fly — there is no file store.
app.get('/api/document-categories', async (req, res) => {
  try {
    res.json(await documents.listDocumentCategories(db));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/document-categories', async (req, res) => {
  try {
    const result = await documents.createDocumentCategory(db, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      name: req.body ? req.body.name : undefined,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.status(201).json(result.category);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/documents', async (req, res) => {
  try {
    const projectId = req.query.project_id ? String(req.query.project_id).trim() : undefined;
    const categoryId = req.query.category_id ? String(req.query.category_id).trim() : undefined;
    if (req.user.project_id && projectId && projectId !== 'none' && projectId !== req.user.project_id) {
      return res.status(403).json({ error: 'out_of_scope', message: 'This project is not the one you are assigned to.' });
    }
    res.json(await documents.listDocuments(db, {
      projectId,
      categoryId,
      assignedProjectId: req.user.project_id,
      actor: req.actor,
    }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/documents', async (req, res) => {
  try {
    const result = await documents.createDocument(db, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      title: req.body ? req.body.title : undefined,
      categoryId: req.body ? req.body.category_id : undefined,
      projectId: req.body ? req.body.project_id : undefined,
      content: req.body ? req.body.content : undefined,
      source: req.body ? req.body.source : undefined,
      parentDocumentId: req.body ? req.body.parent_document_id : undefined,
      workspaceId: req.body ? req.body.workspace_id : undefined,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.status(201).json(result.document);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Agent upload: file a document with an API key. Unlike POST
// /api/documents (PM or Admin), this endpoint exists so agents can
// file their own output — and the agent upload rule (ticket d8fced2a,
// see documents.js) decides who may: the caller must hold an
// in-progress ticket in the target project, the category must be that
// project's Prototype category, and the project must be named. The
// body is JSON with the file content base64-encoded in
// `content_base64`: no multipart parser is added, because agents
// already speak JSON and base64 carries arbitrary bytes safely in a
// JSON body. An invalid API key never reaches here — requireAuth
// answers 401 first.
app.post('/api/documents/upload', async (req, res) => {
  try {
    const result = await documents.uploadDocument(db, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      title: req.body ? req.body.title : undefined,
      categoryId: req.body ? req.body.category_id : undefined,
      projectId: req.body ? req.body.project_id : undefined,
      contentBase64: req.body ? req.body.content_base64 : undefined,
      parentDocumentId: req.body ? req.body.parent_document_id : undefined,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.status(201).json(result.document);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Download renders the stored markdown as a .md file. The filename
// comes from the title (the service slugifies it); the RFC 5987
// filename* carries non-ASCII titles, with a plain ASCII fallback.
app.get('/api/documents/:id/download', async (req, res) => {
  try {
    const result = await documents.downloadDocument(db, req.params.id, {
      assignedProjectId: req.user.project_id,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="document.md"; filename*=UTF-8''${encodeURIComponent(result.filename)}`
    );
    res.send(result.document.content);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/documents/:id', async (req, res) => {
  try {
    const result = await documents.getDocument(db, req.params.id, {
      assignedProjectId: req.user.project_id,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json(result.document);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/documents/:id', async (req, res) => {
  try {
    const result = await documents.deleteDocument(db, req.params.id, {
      actorId: req.user.id,
      actorRoles: req.user.roles,
      assignedProjectId: req.user.project_id,
      actor: req.actor,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json(result.document);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Admin endpoints (admin role only) ---
// Admin is an account-management role: full visibility plus user
// management. It does not bypass the workflow role checks above.

app.get('/api/admin/overview', async (req, res) => {
  try {
    res.json(await admin.getOverview(db, req.actor));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/users', async (req, res) => {
  try {
    res.json(await auth.listUsersWithKeyStatus(db));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/users', async (req, res) => {
  try {
    const result = await auth.createUser(db, {
      username: req.body ? req.body.username : undefined,
      password: req.body ? req.body.password : undefined,
      displayName: req.body ? req.body.display_name : undefined,
      roles: req.body ? req.body.roles : undefined,
      kind: req.body ? req.body.kind : undefined,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.status(201).json(result.user);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create an agent account with its first API key. The full key is
// returned exactly once, in this response.
app.post('/api/admin/users/agents', async (req, res) => {
  try {
    const result = await auth.createAgent(db, {
      username: req.body ? req.body.username : undefined,
      displayName: req.body ? req.body.display_name : undefined,
      role: req.body ? req.body.role : undefined,
      roles: req.body ? req.body.roles : undefined,
      projectId: req.body ? req.body.project_id : undefined,
      // Workflow slot scope (ticket 0dec4b81, S3).
      workflowId: req.body ? req.body.workflow_id : undefined,
      // Ticket 46af7899: the acting admin is recorded as the new
      // key's created_by (who issued it).
      actorId: req.user.id,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.status(201).json({ user: result.user, key: result.key });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/admin/users/:id', async (req, res) => {
  try {
    const result = await auth.updateUser(db, req.params.id, {
      displayName: req.body ? req.body.display_name : undefined,
      roles: req.body ? req.body.roles : undefined,
      isActive: req.body && req.body.is_active !== undefined ? req.body.is_active : undefined,
      kind: req.body ? req.body.kind : undefined,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json(result.user);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Remove an account entirely (ticket c1ff08e3). Admin only (the
// /api/admin router enforces it); the service refuses self-removal
// and removing the last active admin. In-progress tickets are
// unassigned and return to the claimable queue; the audit trail is
// kept (see auth.deleteUser).
app.delete('/api/admin/users/:id', async (req, res) => {
  try {
    const result = await auth.deleteUser(db, req.params.id, req.user ? req.user.id : undefined);
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/users/:id/reset-password', async (req, res) => {
  try {
    const result = await auth.resetPassword(db, req.params.id, req.body ? req.body.password : undefined);
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Assign an agent account to one project, or clear the assignment
// (project_id null or blank) so the account sees all projects again.
// Admin only (the /api/admin router enforces it); the service checks
// that the user and the project exist.
app.patch('/api/admin/users/:id/project', async (req, res) => {
  try {
    const result = await admin.assignUserProject(db, req.params.id, req.body ? req.body.project_id : undefined);
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json(result.user);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Admin API key endpoints (design doc ch. 12) ---
// The full key is returned exactly once, in the create response.

app.post('/api/admin/users/:id/api-keys', async (req, res) => {
  try {
    const result = await auth.createApiKey(db, {
      userId: req.params.id,
      name: req.body ? req.body.name : undefined,
      // Ticket 46af7899: the acting admin is recorded as the key's
      // created_by (who issued it), not the key owner's userId.
      createdBy: req.user.id,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.status(201).json(result.key);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/users/:id/api-keys', async (req, res) => {
  try {
    const result = await auth.listApiKeys(db, req.params.id);
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json(result.keys);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Every key of every account (ticket 76dd7642): the Admin API keys
// overview strip. Admin only (the /api/admin router enforces it);
// prefixes only, never full keys — see auth.listAllApiKeys.
app.get('/api/admin/api-keys', async (req, res) => {
  try {
    const result = await auth.listAllApiKeys(db);
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json(result.keys);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/api-keys/:id/revoke', async (req, res) => {
  try {
    const result = await auth.revokeApiKey(db, req.params.id);
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.json(result.key);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Agent-readable operating rules and own onboarding (ticket 9a6ad11b) ---
// These live under /api, NOT /api/admin: any authenticated role agent
// may call them, so a role agent can re-read the live rules and its
// own onboarding document without an admin. The admin onboarding
// endpoint below is unchanged (admin only, masked key included).
// Both are behind the /api requireAuth middleware above: no session
// or API key is 401.
app.get('/api/operating-rules', (req, res) => {
  res.json(onboarding.getOperatingRules());
});

// An agent reads its own onboarding package only: the project and the
// role in the path are checked against the authenticated account
// (getOwnOnboardingPackage enforces it) and the response carries no
// key data of any kind.
app.get('/api/projects/:id/onboarding/:role', async (req, res) => {
  try {
    const result = await onboarding.getOwnOnboardingPackage(db, {
      actor: req.user,
      actorContext: req.actor,
      projectId: req.params.id,
      role: req.params.role,
      // Workflow-addressed document (ticket 0dec4b81, S3): one
      // included workflow's onboarding for the role.
      workflowId: req.query.workflow_id ? String(req.query.workflow_id).trim() : undefined,
      // The origin the request came in on: the prompt bundle prints
      // it as the platform's base URL (PUBLIC_URL env wins when it
      // is set; see server/publicUrl.js).
      origin: `${req.protocol}://${req.get('host')}`,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    const { ok: _ok, status: _status, ...pkg } = result;
    res.json(pkg);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Admin onboarding package (design doc ch. 18) ---
// The handoff for one role agent of an external project: the agent,
// its active API key (masked — the full key was shown exactly once
// when the agent was created and is never stored), the live
// onboarding document, the project prompt bundle (ticket 883eee58 —
// the whole project context in one shareable document), and the
// chat-room recommendation. Admin only
// (the /api/admin router enforces it); the service checks the
// project is external and the role agent exists.
app.get('/api/admin/projects/:id/onboarding/:role', async (req, res) => {
  try {
    const result = await onboarding.getOnboardingPackage(db, {
      projectId: req.params.id,
      role: req.params.role,
      actor: req.actor,
      // Workflow/Workspace-addressed package (ticket 0dec4b81, S3).
      workflowId: req.query.workflow_id ? String(req.query.workflow_id).trim() : undefined,
      workspaceId: req.query.workspace_id ? String(req.query.workspace_id).trim() : undefined,
      // The origin the request came in on: the prompt bundle prints
      // it as the platform's base URL (PUBLIC_URL env wins when it
      // is set; see server/publicUrl.js).
      origin: `${req.protocol}://${req.get('host')}`,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    const { ok: _ok, status: _status, ...pkg } = result;
    res.json(pkg);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Rotate a role agent's API key (ticket 3c34953d): revoke the
// agent's active key(s) and issue a fresh one, returning the full
// key exactly once (201, same shape as POST
// /api/admin/users/:id/api-keys). Admin only (the /api/admin router
// enforces it); the service enforces the project and role gates.
// The onboarding package is unchanged by a rotation — it keeps
// carrying only the masked prefix afterwards — and the full key
// lives only in this response and the panel's one-time display,
// never in any document, bundle or log.
app.post('/api/admin/projects/:id/onboarding/:role/rotate-key', async (req, res) => {
  try {
    const result = await onboarding.rotateOnboardingKey(db, {
      projectId: req.params.id,
      role: req.params.role,
      actor: req.actor,
      // Workflow/Workspace-addressed rotation (ticket 0dec4b81, S3):
      // rotate that workflow's slot agent's key, keeping its scope.
      workflowId: req.query.workflow_id ? String(req.query.workflow_id).trim() : undefined,
      workspaceId: req.query.workspace_id ? String(req.query.workspace_id).trim() : undefined,
      // Ticket 46af7899: the acting admin is recorded as the new
      // key's created_by (who rotated it).
      actorId: req.user.id,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    res.status(201).json(result.key);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Last: any error escaping a route handler is logged as one JSON
// line (generic msg + errorFields, never a stack) and answered
// with JSON 500 instead of Express's default HTML stack page
// (ticket a61209b4 review).
app.use(errorHandlerMiddleware);

if (require.main === module) {
  const PORT = Number(process.env.BACKEND_PORT) || 8890;
  app.listen(PORT, () => log.info('relay backend listening', { port: PORT }));
}

module.exports = app;
