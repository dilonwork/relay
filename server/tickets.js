// Relay ticket service: create / transition / history.
// Takes a `db` object with the same interface as server/database.js:
//   db.query(text, params) and db.withTransaction(fn).
// Tests inject an in-memory fake with that interface, so no live database
// is needed to test the service logic.
//
// Every successful transition is written together with the ticket's
// status change inside one transaction, so the status can never change
// without an audit row (design doc ch. 7). A rejected attempt writes
// no row at all (ticket a0767724): the error carries the reason.
//
// A ticket follows one workflow (design doc ch. 15): its workflow_id
// names the workflow whose states and transitions govern it; a ticket
// with no workflow follows the built-in 14-state development flow.
// The workflow is chosen at creation — an explicit workflow_id, else
// the project's chosen workflow (design doc ch. 19) — and never
// changes afterwards: moving a ticket between workflows would strand
// it in states the new workflow does not know. A project with no
// chosen workflow cannot take a ticket without an explicit workflow
// (400 no_workflow). Creation requires a project (ticket c9765876);
// pre-existing uncategorized tickets keep the built-in flow.
const sm = require('./stateMachine');
const workflows = require('./workflows');
const onboarding = require('./onboarding');
const workspaces = require('./workspaces');

const SOURCES = ['project', 'oncall'];

// Artifacts attached to a transition are stored as a JSONB array, so
// each element must survive JSON.stringify intact: a plain string stays
// a string, an object stays an object (its data is stored, not a
// String() rendering of it — String({}) is "[object Object]" and the
// delivery can no longer be verified, ticket 390f717f). Other scalars
// stringify; empty strings are dropped. The read-back path needs no
// change: pg parses the JSONB column back into the same values.
function normalizeArtifacts(artifacts) {
  if (artifacts === undefined || artifacts === null) return [];
  if (typeof artifacts === 'string') return artifacts.trim() ? [artifacts.trim()] : [];
  if (Array.isArray(artifacts)) {
    return artifacts
      .map((a) => {
        if (typeof a === 'string') return a.trim();
        if (a && typeof a === 'object') return a;
        if (a === undefined || a === null) return '';
        return String(a);
      })
      .filter((a) => (typeof a === 'string' ? a.trim() : true));
  }
  if (typeof artifacts === 'object') return [artifacts];
  return [];
}

// Ticket sequencing and file-overlap prevention (ticket d9f355b4,
// design doc ch. 40): the plan a ticket carries — which tickets it
// depends on, and which repo files it will touch. Both are estimates
// declared by the Leader at decomposition time; the claim-time check
// is best-effort against those lists, not a guarantee against an
// Engineer discovering extra files mid-work.
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const IN_PROGRESS_STATUSES = ['in_dev', 'in_review', 'in_test'];

// Clean a depends_on / files value from the client into the arrays
// the columns store, or return an error string when it is not an
// array of the right shape. Undefined / null means "not given" and
// stores as an empty list. Entries are trimmed and de-duplicated; a
// dependency must be a UUID (the column is UUID[] — a non-UUID would
// fail the INSERT in Postgres, so it is a 400 here instead).
function cleanDependsOn(value) {
  if (value === undefined || value === null) return { ok: true, value: [] };
  if (!Array.isArray(value)) return { ok: false, error: 'depends_on must be an array of ticket ids.' };
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string' || !UUID_RE.test(item.trim())) {
      return { ok: false, error: `depends_on must be an array of ticket ids; got ${JSON.stringify(item)}.` };
    }
    const id = item.trim();
    if (!seen.has(id)) { seen.add(id); out.push(id); }
  }
  return { ok: true, value: out };
}

function cleanFiles(value) {
  if (value === undefined || value === null) return { ok: true, value: [] };
  if (!Array.isArray(value)) return { ok: false, error: 'files must be an array of repo-relative paths.' };
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) {
      return { ok: false, error: `files must be an array of repo-relative paths; got ${JSON.stringify(item)}.` };
    }
    const path = item.trim();
    if (!seen.has(path)) { seen.add(path); out.push(path); }
  }
  return { ok: true, value: out };
}

// Waiting condition (ticket 8e8d615a, design doc ch. 56): who or
// what a ticket waits for, orthogonal to its status. waiting_on is
// 'agent' (another agent or role must act), 'dylan' (the human
// owner must decide or act) or 'external' (outside Relay entirely);
// NULL means not waiting on anything in particular and keeps every
// pre-existing behavior, the stall monitor included.
// waiting_reason is required whenever waiting_on is set — a badge
// that only says "Waiting: Dylan" without why sends the reader
// hunting through history — and waiting_since stamps the set/change
// so duration can be shown. Clearing clears all three fields. The
// value can never go stale: any status transition clears it unless
// the transition payload sets a new waiting condition atomically,
// a claim clears it, and a terminal ticket never carries one.
const WAITING_ON_VALUES = ['agent', 'dylan', 'external'];
// Reason length cap: handoff/reason text elsewhere carries no cap,
// so this is a sanity bound only — long enough for a real blocker
// note, short enough for a badge tooltip and a history row.
const WAITING_REASON_MAX_LENGTH = 500;
// The ticket_transitions actor_role CHECK list (migration 044, all
// 12 workflow roles including story_editor, ticket e599f389): a
// waiting history row must name one of these roles even when the
// actor was authorized as the assignee rather than by role.
const WAITING_HISTORY_ROLES = [
  'pm', 'leader', 'engineer', 'reviewer', 'tester', 'deployer',
  'ui_ux', 'video_producer', 'story_editor', 'planner', 'worker', 'reporter',
];

// Clean a waiting payload ({ waiting_on, reason }) into the stored
// triple, or an error. waiting_on null/undefined/blank means clear
// (the reason is ignored and cleared with it); a set value must be
// in the enum and carry a non-empty reason within the cap.
function cleanWaiting(waitingOn, reason) {
  if (waitingOn === undefined || waitingOn === null || !String(waitingOn).trim()) {
    return { ok: true, value: { waiting_on: null, waiting_reason: null } };
  }
  const value = String(waitingOn).trim();
  if (!WAITING_ON_VALUES.includes(value)) {
    return {
      ok: false, status: 400, error: 'bad_request',
      message: `waiting_on must be one of ${WAITING_ON_VALUES.join(', ')} or null; got ${JSON.stringify(waitingOn)}.`,
    };
  }
  const cleanReason = reason === undefined || reason === null ? '' : String(reason).trim();
  if (!cleanReason) {
    return {
      ok: false, status: 400, error: 'waiting_reason_required',
      message: 'A reason is required whenever waiting_on is set: say what exactly is being waited for.',
    };
  }
  if (cleanReason.length > WAITING_REASON_MAX_LENGTH) {
    return {
      ok: false, status: 400, error: 'bad_request',
      message: `waiting reason must be at most ${WAITING_REASON_MAX_LENGTH} characters.`,
    };
  }
  return { ok: true, value: { waiting_on: value, waiting_reason: cleanReason } };
}

function waitingLabel(value) {
  return value ? value[0].toUpperCase() + value.slice(1) : 'none';
}

// Write the waiting fields and their history row together. The
// history row is a same-status row with result 'waiting'
// (migration 046): from_status = to_status = the ticket's status
// at the time, and the reason names the old and new values plus
// the waiting reason, so the audit trail answers who set it, what
// changed, and why. It is deliberately not 'applied': the stall
// monitor's clock and reminder episode key on the latest applied
// row, and declaring or clearing a wait is not progress on the
// ticket — as an applied row it reset both, so re-declaring a
// wait could suppress stall surfacing indefinitely (ticket
// 8e8d615a review). Clearing an already-clear ticket writes
// nothing, and re-setting the identical condition (same
// waiting_on, same reason) is likewise a no-op: no row, and
// waiting_since keeps the original stamp, so duration stays
// honest. Returns the updated ticket row, or the ticket unchanged.
async function applyWaiting(client, ticket, next, { actorId, actorRole, status }) {
  const oldOn = ticket.waiting_on || null;
  if (!next.waiting_on && !oldOn) return ticket;
  if (next.waiting_on && next.waiting_on === oldOn
    && next.waiting_reason === (ticket.waiting_reason || null)) return ticket;
  const { rows } = await client.query(
    `UPDATE tickets SET waiting_on = $1, waiting_reason = $2,
       waiting_since = $3, updated_at = CURRENT_TIMESTAMP
     WHERE id = $4 RETURNING *`,
    [next.waiting_on, next.waiting_reason, next.waiting_on ? new Date().toISOString() : null, ticket.id]
  );
  const reasonText = next.waiting_on
    ? `Waiting on: ${waitingLabel(oldOn)} -> ${waitingLabel(next.waiting_on)}: ${next.waiting_reason}`
    : `Waiting on: ${waitingLabel(oldOn)} -> none (cleared)`;
  const atStatus = status || ticket.status;
  await client.query(
    `INSERT INTO ticket_transitions (ticket_id, actor_id, actor_role, from_status, to_status, reason, handoff, artifacts, result)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'waiting') RETURNING *`,
    [ticket.id, actorId, actorRole, atStatus, atStatus, reasonText, '', JSON.stringify([])]
  );
  return rows[0] || ticket;
}

// Who may set or clear a ticket's waiting condition: the assignee,
// the role owning the ticket's current state, the PM, or the
// Leader. Role-based authorization also passes the workflow-scoped
// gate (ticket fdc8d948, S2) for that role; the assignee path
// relies on Workspace visibility, which the caller checked first —
// the assignee is by definition working this ticket in this
// Workspace. Returns { ok, actorRole } where actorRole is the role
// the history row is written under.
async function waitingAuthorization(client, ticket, { actorId, actorRoles, actor, definition, roleMap }) {
  const entry = roleMap ? roleMap[ticket.status] : null;
  let ownerRole = entry ? entry.role : null;
  if (!ownerRole && definition) {
    const outgoing = (definition.transitions || []).find((r) => r.from === ticket.status);
    ownerRole = outgoing ? outgoing.role : null;
  }
  const qualifyingRoles = [ownerRole, 'pm', 'leader']
    .filter((role, i, all) => role && all.indexOf(role) === i && actorRoles.includes(role));
  const isAssignee = !!ticket.assignee_id && ticket.assignee_id === actorId;
  if (!isAssignee && qualifyingRoles.length === 0) {
    return {
      ok: false, status: 403, error: 'wrong_role',
      message: `Setting waiting_on requires the assignee, the role owning ${ticket.status}${ownerRole ? ` (${ownerRole})` : ''}, the PM, or the Leader.`,
    };
  }
  for (const role of qualifyingRoles) {
    const scoped = await scopedRoleGate(client, actor, ticket, role);
    if (scoped.ok) return { ok: true, actorRole: role };
  }
  if (isAssignee) {
    const actorRole = actorRoles.find((r) => WAITING_HISTORY_ROLES.includes(r)) || ownerRole || 'pm';
    return { ok: true, actorRole };
  }
  // Authorized by account role but refused by the scoped gate for
  // every qualifying role: surface that refusal (403 wrong_role).
  return scopedRoleGate(client, actor, ticket, qualifyingRoles[0]);
}

// Short id for human-readable messages: the first 8 characters,
// the same short form the list shows.
function shortTicketId(id) {
  return String(id).slice(0, 8);
}

// The terminal states of one workflow definition: every state whose
// is_terminal flag is set, plus 'cancelled', which is terminal in
// every workflow even when unlisted (isTerminalFor in
// server/stateMachine.js). A dependency is satisfied by any of these,
// not only by `delivered` — workflows whose terminal states are not
// `delivered` (e.g. Red Team Operations: `reported`,
// `false_positive`) must be able to satisfy a dependency too
// (ticket 491ccf87). No Red Team state name is hardcoded here: the
// rule is workflow-generic, read off the definition's flags.
function terminalStatesOf(definition) {
  const codes = new Set(['cancelled']);
  for (const state of (definition && definition.states) || []) {
    if (sm.isTerminalFor(definition, state.code)) codes.add(state.code);
  }
  return codes;
}

// Whether a dependency ticket satisfies the claim block: its status
// is terminal in its own workflow — under the version snapshot it
// was created with when it carries one (ticket 0dec4b81, S3), else
// the workflow's live definition. A ticket with no workflow follows
// the built-in definition; a ticket whose workflow row is gone falls
// back to it too (getWorkflowDefinition's rule — a missing row is
// unreachable in practice, see definitionForTicket in
// server/workflows.js).
function isDepSatisfied(dep, terminalByWorkflowId) {
  const byVersion = dep.workflow_version_id
    ? terminalByWorkflowId && terminalByWorkflowId.get(`version:${dep.workflow_version_id}`)
    : null;
  if (byVersion) return byVersion.has(dep.status);
  const terminals = terminalByWorkflowId && terminalByWorkflowId.get(dep.workflow_id);
  if (terminals) return terminals.has(dep.status);
  return sm.isTerminalFor(sm.BUILTIN_DEFINITION, dep.status);
}

// Why a ticket cannot be claimed yet, or null when sequencing and
// files do not block it. Pure: the caller supplies the dependency
// rows (by id), the in-progress tickets, and the terminal states of
// each dependency's workflow (by workflow id). A dependency counts as
// satisfied only when its ticket is in a terminal state of its own
// workflow; a dependency that does not exist is unmet (it can never
// reach a terminal state). A file conflict names the in-progress
// ticket and the overlapping files. The message is human-readable and
// names the blockers, so the UI can show it verbatim and the PM can
// see what is blocked.
//
// Workspace redaction (ticket fdc8d948, S2): a blocker in a
// Workspace the actor cannot see still blocks — sequencing is real
// either way — but its id, status and files are not the actor's to
// read (locked decision 4, no existence leakage). Callers pass
// hiddenIds (blockers outside the actor's visible set); those
// entries report as 'hidden' with no files, and the message says a
// ticket in another Workspace blocks, nothing more.
function findClaimBlock(ticket, { depById, inProgress, terminalByWorkflowId }, { hiddenIds } = {}) {
  const hidden = hiddenIds || new Set();
  const deps = Array.isArray(ticket.depends_on) ? ticket.depends_on : [];
  const unmet = [];
  for (const id of deps) {
    const dep = depById.get(id);
    if (!dep || !isDepSatisfied(dep, terminalByWorkflowId)) {
      if (dep && hidden.has(id)) unmet.push({ id: 'hidden', status: 'hidden' });
      else unmet.push({ id, status: dep ? dep.status : 'missing' });
    }
  }
  if (unmet.length > 0) {
    const names = unmet
      .map((d) => (d.id === 'hidden' ? 'a ticket in another Workspace' : `${shortTicketId(d.id)} (${d.status})`))
      .join(', ');
    return {
      error: 'dependency_unmet',
      message: `Cannot claim yet: depends on ${names} — not in a terminal state.`,
      blocking: unmet,
    };
  }
  const files = Array.isArray(ticket.files) ? ticket.files : [];
  if (files.length > 0) {
    const conflicts = [];
    for (const other of inProgress || []) {
      if (other.id === ticket.id) continue;
      const overlap = files.filter((f) => (other.files || []).includes(f));
      if (overlap.length > 0) {
        if (hidden.has(other.id)) conflicts.push({ id: 'hidden', status: 'hidden', files: [] });
        else conflicts.push({ id: other.id, status: other.status, files: overlap });
      }
    }
    if (conflicts.length > 0) {
      const names = conflicts
        .map((c) => (c.id === 'hidden'
          ? 'files overlap with a ticket in another Workspace'
          : `${c.files.join(', ')} overlap${c.files.length > 1 ? '' : 's'} with ${shortTicketId(c.id)} (${c.status})`))
        .join('; ');
      return {
        error: 'file_conflict',
        message: `Cannot claim yet: ${names}.`,
        blocking: conflicts,
      };
    }
  }
  return null;
}

// Load the inputs findClaimBlock needs for a set of tickets: the
// rows of every dependency id, the terminal states of the workflows
// those dependencies follow, and every in-progress ticket with its
// files. Three queries no matter how many tickets — the list never
// fires one query per ticket.
async function loadClaimBlockInputs(client, tickets) {
  const depIds = [...new Set((tickets || []).flatMap((t) => (Array.isArray(t.depends_on) ? t.depends_on : [])))];
  const depById = new Map();
  if (depIds.length > 0) {
    const { rows } = await client.query('SELECT * FROM tickets WHERE id = ANY($1)', [depIds]);
    for (const row of rows) depById.set(row.id, row);
  }
  // Terminal states per workflow, batched: one query for every
  // distinct workflow the dependencies follow, plus one for every
  // version snapshot they carry (ticket 0dec4b81, S3 — a dependency
  // is terminal under its snapshot, not under a later publish). A
  // workflow-less dependency follows the built-in definition, so no
  // query is needed for it — findClaimBlock falls back to it when
  // the map has no entry for the dependency's workflow.
  const terminalByWorkflowId = new Map();
  const workflowIds = [...new Set([...depById.values()].map((t) => t.workflow_id).filter(Boolean))];
  if (workflowIds.length > 0) {
    const { rows } = await client.query('SELECT * FROM workflows WHERE id = ANY($1)', [workflowIds]);
    for (const row of rows) {
      const definition = workflows.definitionFromRow(row);
      if (definition) terminalByWorkflowId.set(row.id, terminalStatesOf(definition));
    }
  }
  const versionIds = [...new Set([...depById.values()].map((t) => t.workflow_version_id).filter(Boolean))];
  if (versionIds.length > 0) {
    const { rows } = await workspaces.safeVersionRows(client, versionIds);
    for (const row of rows) {
      const definition = workflows.definitionFromVersionRow(row);
      if (definition) terminalByWorkflowId.set(`version:${row.id}`, terminalStatesOf(definition));
    }
  }
  const { rows: inProgress } = await client.query('SELECT * FROM tickets WHERE status = ANY($1)', [IN_PROGRESS_STATUSES]);
  return { depById, inProgress, terminalByWorkflowId };
}

// Blockers outside the actor's visible Workspaces, for
// findClaimBlock redaction (ticket fdc8d948, S2). No actor means no
// redaction (internal callers, pre-S2 tests).
function hiddenBlockerIds(actor, inputs) {
  if (!actor) return new Set();
  const hidden = new Set();
  for (const dep of inputs.depById.values()) {
    if (!workspaces.rowVisibleTo(actor, dep)) hidden.add(dep.id);
  }
  for (const other of inputs.inProgress || []) {
    if (!workspaces.rowVisibleTo(actor, other)) hidden.add(other.id);
  }
  return hidden;
}

// The claim block for one ticket, with Workspace redaction applied
// for the actor. Shared by the claim endpoint and the transitions
// pickup guard so both answer identically.
async function claimBlockFor(client, ticket, actor) {
  const inputs = await loadClaimBlockInputs(client, [ticket]);
  return findClaimBlock(ticket, inputs, { hiddenIds: hiddenBlockerIds(actor, inputs) });
}

// Attach claim_blocked (null or the findClaimBlock result) to every
// row. Skips the queries entirely when no row carries a dependency
// or a file list — the common case for old tickets and the queue.
async function attachClaimBlocks(client, rows, actor) {
  if (!rows || rows.length === 0) return rows;
  const needsCheck = rows.some(
    (t) => (Array.isArray(t.depends_on) && t.depends_on.length > 0) || (Array.isArray(t.files) && t.files.length > 0)
  );
  if (!needsCheck) return rows.map((t) => ({ ...t, claim_blocked: null }));
  const inputs = await loadClaimBlockInputs(client, rows);
  const hiddenIds = hiddenBlockerIds(actor, inputs);
  return rows.map((t) => ({ ...t, claim_blocked: findClaimBlock(t, inputs, { hiddenIds }) }));
}

// The workflow a ticket's role assignments are scoped to (ticket
// fdc8d948, S2): the ticket's own workflow, else the Project's
// chosen workflow (the same resolution getRoleMap uses for
// built-in-flow tickets, and the set the S1 backfill assigned), else
// null — a built-in-flow ticket in a Project that chose no workflow
// has nothing to scope to yet.
async function effectiveWorkflowId(client, ticket) {
  if (ticket.workflow_id) return ticket.workflow_id;
  if (!ticket.project_id) return null;
  const { rows } = await client.query('SELECT * FROM projects WHERE id = $1', [ticket.project_id]);
  return rows[0] ? rows[0].workflow_id || null : null;
}

// The workflow-scoped role gate for one ticket action (ticket
// fdc8d948, S2). Visibility (membership) is checked by the caller
// first and answers 404; this gate answers 403 wrong_role when the
// actor is a member but lacks the assignment for the ticket's
// workflow. Legacy tickets and unprovisioned workflows fall back to
// the account role inside checkScopedRole.
async function scopedRoleGate(client, actor, ticket, role) {
  if (!actor || !ticket.workspace_id) return { ok: true };
  const workflowId = await effectiveWorkflowId(client, ticket);
  return workspaces.checkScopedRole(client, actor, {
    workspaceId: ticket.workspace_id, workflowId, role,
  });
}

async function getTicket(db, id) {
  const { rows } = await db.query('SELECT * FROM tickets WHERE id = $1', [id]);
  return rows[0] || null;
}

async function listTransitions(db, ticketId) {
  const { rows } = await db.query(
    'SELECT * FROM ticket_transitions WHERE ticket_id = $1 ORDER BY created_at ASC, id ASC',
    [ticketId]
  );
  return rows;
}

// Task progress counts (ticket 0ae37c3b, design doc ch. 38): one
// aggregate query over the tasks table, merged into the ticket rows
// by id — never one query per ticket. Tickets with no Tasks report
// 0/0. pg returns COUNT(*) as a string, so the merge coerces to a
// number; the in-memory test fake returns numbers already.
async function attachTaskCounts(db, rows) {
  if (!rows || rows.length === 0) return rows;
  const { rows: countRows } = await db.query(
    `SELECT ticket_id, COUNT(*) AS task_total,
            COUNT(*) FILTER (WHERE status = 'Completed') AS task_completed
     FROM tasks GROUP BY ticket_id`
  );
  const byTicket = new Map();
  for (const c of countRows) {
    byTicket.set(c.ticket_id, {
      task_completed: Number(c.task_completed) || 0,
      task_total: Number(c.task_total) || 0,
    });
  }
  return rows.map((t) => ({
    ...t,
    ...(byTicket.get(t.id) || { task_completed: 0, task_total: 0 }),
  }));
}

// Reserved ?status= token (ticket 9d47da27): Done is every ticket in
// a terminal state of its own pinned workflow definition, which no
// fixed status list can name (published, feedback, done, delivered,
// cancelled, ...). status=__terminal__ resolves terminal-ness
// server-side, per ticket, against its pinned definition; combined
// with plain statuses it unions (status=pending_dev,__terminal__).
// The Done tab and API callers use this token, never a hard-coded
// delivered,cancelled list.
const TERMINAL_FILTER = '__terminal__';

// Attach is_terminal to every row, judged against the ticket's
// pinned workflow version definition (else its workflow's live
// definition, else the built-in flow for legacy tickets;
// 'cancelled' is terminal in every workflow). One definition lookup
// per distinct version/workflow, shared across rows. A ticket whose
// workflow row is gone is terminal only when cancelled — the
// universal rule needs no definition. The client grouping, Done
// filter, counts, Dashboard buckets and Gantt all read this flag,
// so they agree with each other and with the pinned definition
// rather than the live template.
async function attachTerminalFlags(db, rows) {
  if (!rows || rows.length === 0) return rows;
  const definitions = new Map();
  async function definitionFor(ticket) {
    const key = ticket.workflow_version_id || ticket.workflow_id || '__builtin__';
    if (!definitions.has(key)) {
      const resolved = await workflows.definitionForTicket(db, ticket);
      definitions.set(key, resolved.missing ? null : resolved.definition);
    }
    return definitions.get(key);
  }
  const out = [];
  for (const t of rows) {
    const definition = await definitionFor(t);
    out.push({
      ...t,
      is_terminal: definition
        ? sm.isTerminalFor(definition, t.status)
        : t.status === 'cancelled',
    });
  }
  return out;
}

async function listTickets(db, statuses, projectFilter, assignedProjectId, actor, waitingFilter) {
  const wanted = Array.isArray(statuses) ? statuses : [];
  const terminalOnly = wanted.includes(TERMINAL_FILTER);
  const plain = wanted.filter((s) => s !== TERMINAL_FILTER);
  // The terminal token cannot pre-filter in SQL (terminal-ness is
  // per-ticket), so fetch the project scope and filter here.
  const rows = await listTicketRows(
    db, terminalOnly ? null : statuses, projectFilter, assignedProjectId
  );
  // Workspace visibility (ticket fdc8d948, S2): tickets in
  // Workspaces the actor cannot see are excluded entirely — no
  // existence or count leakage through the list, the Gantt or the
  // Dashboard, which all read this endpoint. Legacy-unscoped
  // tickets stay visible (locked decision 1).
  const visible = await attachTerminalFlags(db, workspaces.filterVisible(actor, rows));
  const statusFiltered = terminalOnly
    ? visible.filter((t) => t.is_terminal || plain.includes(t.status))
    : visible;
  // Waiting filter (ticket 8e8d615a): ?waiting_on=agent|dylan|
  // external keeps only tickets waiting on that kind; 'none' keeps
  // only tickets with no waiting condition. Anything else is
  // ignored here — the route validates and answers 400.
  const filtered = waitingFilter
    ? statusFiltered.filter((t) => (waitingFilter === 'none'
      ? !t.waiting_on
      : t.waiting_on === waitingFilter))
    : statusFiltered;
  return attachTaskCounts(db, filtered);
}

async function listTicketRows(db, statuses, projectFilter, assignedProjectId) {
  // Project scope (Agent assignment): an assigned caller only ever sees
  // their own project's tickets — the assignment overrides any project
  // filter the caller passes, including 'none'. An unassigned caller
  // (assignedProjectId null/undefined) keeps today's behavior.
  const effectiveProject = assignedProjectId || projectFilter;
  const hasStatuses = statuses && statuses.length > 0;
  const hasProject = effectiveProject !== undefined && effectiveProject !== null && effectiveProject !== '';
  if (hasStatuses && hasProject) {
    if (effectiveProject === 'none') {
      const { rows } = await db.query(
        'SELECT * FROM tickets WHERE status = ANY($1) AND project_id IS NULL ORDER BY created_at ASC, id ASC',
        [statuses]
      );
      return rows;
    }
    const { rows } = await db.query(
      'SELECT * FROM tickets WHERE status = ANY($1) AND project_id = $2 ORDER BY created_at ASC, id ASC',
      [statuses, effectiveProject]
    );
    return rows;
  }
  if (hasStatuses) {
    const { rows } = await db.query(
      'SELECT * FROM tickets WHERE status = ANY($1) ORDER BY created_at ASC, id ASC',
      [statuses]
    );
    return rows;
  }
  if (hasProject) {
    if (effectiveProject === 'none') {
      const { rows } = await db.query(
        'SELECT * FROM tickets WHERE project_id IS NULL ORDER BY created_at ASC, id ASC'
      );
      return rows;
    }
    const { rows } = await db.query(
      'SELECT * FROM tickets WHERE project_id = $1 ORDER BY created_at ASC, id ASC',
      [effectiveProject]
    );
    return rows;
  }
  const { rows } = await db.query(
    'SELECT * FROM tickets ORDER BY created_at ASC, id ASC'
  );
  return rows;
}

async function getTicketWithHistory(db, id) {
  const ticket = await getTicket(db, id);
  if (!ticket) return null;
  const transitions = await listTransitions(db, id);
  return { ...ticket, transitions };
}

// A rejected read is audited (design doc ch. 7): a 'rejected' row
// under the role the attempt was made as. This is the only remaining
// 'rejected' row writer — rejected transitions write no row
// (ticket a0767724). A read targets no new status, so from_status and
// to_status are both the ticket's current status — that is what marks
// the row as a read rejection rather than a transition rejection.
async function auditRejectedRead(db, ticket, actorId, scope) {
  const { rows } = await db.query(
    `INSERT INTO ticket_transitions (ticket_id, actor_id, actor_role, from_status, to_status, reason, handoff, artifacts, result)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'rejected') RETURNING *`,
    [ticket.id, String(actorId).trim(), scope.attemptedRole, ticket.status, ticket.status, scope.message, '', JSON.stringify([])]
  );
  return rows[0];
}

// Single-ticket read with the same project scope as transitions:
// an assigned caller may only read their own project's tickets
// (uncategorized tickets are out of scope); unassigned callers keep
// today's behavior. A cross-scope read is rejected 403 out_of_scope
// and audited. Workspace visibility (ticket fdc8d948, S2) is
// checked first and answers the same 404 as a nonexistent ticket —
// never 403, and no audit row: an audit row would tell the
// Workspace's members that someone probed their ticket (locked
// decision 4). A maintainer who is not a member gets the same
// 404 (decision 3, no break-glass); a human admin session reads
// under oversight (ticket 26fed9ef) but still cannot act.
async function getTicketDetail(db, id, { actorId, actorRoles, assignedProjectId, actor }) {
  if (!actorId || !String(actorId).trim() || !Array.isArray(actorRoles)) {
    return { ok: false, status: 400, error: 'bad_request', message: 'actor_id and actor roles are required.' };
  }
  const ticket = await getTicket(db, id);
  if (!ticket || !workspaces.rowVisibleTo(actor, ticket)) {
    return { ok: false, status: 404, error: 'ticket_not_found', message: 'Ticket not found.' };
  }
  const scope = sm.checkProjectScope(ticket, actorRoles, assignedProjectId);
  if (!scope.ok) {
    const transition = await auditRejectedRead(db, ticket, actorId, scope);
    return { ok: false, status: 403, error: scope.error, message: scope.message, transition };
  }
  const result = await getTicketWithHistory(db, id);
  const [withCounts] = await attachTaskCounts(db, [result]);
  const [withBlock] = await attachClaimBlocks(db, [withCounts], actor);
  return { ok: true, status: 200, ticket: withBlock };
}

// Transition history of one ticket, under the same scope check.
async function getTicketTransitions(db, id, { actorId, actorRoles, assignedProjectId, actor }) {
  if (!actorId || !String(actorId).trim() || !Array.isArray(actorRoles)) {
    return { ok: false, status: 400, error: 'bad_request', message: 'actor_id and actor roles are required.' };
  }
  const ticket = await getTicket(db, id);
  if (!ticket || !workspaces.rowVisibleTo(actor, ticket)) {
    return { ok: false, status: 404, error: 'ticket_not_found', message: 'Ticket not found.' };
  }
  const scope = sm.checkProjectScope(ticket, actorRoles, assignedProjectId);
  if (!scope.ok) {
    const transition = await auditRejectedRead(db, ticket, actorId, scope);
    return { ok: false, status: 403, error: scope.error, message: scope.message, transition };
  }
  const transitions = await listTransitions(db, id);
  return { ok: true, status: 200, transitions };
}

async function createTicket(db, { actorId, actorRoles, title, description, source, reason, projectId, workflowId, documentId, dependsOn, files, actor, workspaceId, handoffFromTicketId, assignedProjectId }) {
  if (!actorRoles || !actorRoles.includes('pm')) {
    return { ok: false, status: 403, error: 'wrong_role', message: 'Only the PM may create a ticket.' };
  }
  if (!actorId || !String(actorId).trim()) {
    return { ok: false, status: 400, error: 'bad_request', message: 'actor_id is required.' };
  }
  if (!title || !String(title).trim()) {
    return { ok: false, status: 400, error: 'bad_request', message: 'title is required.' };
  }
  if (!description || !String(description).trim()) {
    return { ok: false, status: 400, error: 'bad_request', message: 'description is required (goal, scope, acceptance criteria).' };
  }
  const src = source || 'project';
  if (!SOURCES.includes(src)) {
    return { ok: false, status: 400, error: 'bad_request', message: `Unknown source: ${src}.` };
  }
  // The plan (ticket d9f355b4): which tickets this one depends on
  // and which files it will touch, declared at creation (usually by
  // the Leader decomposing). Both are optional; empty means no
  // constraint. Invalid shapes are a 400 here, not a Postgres error
  // at the INSERT.
  const cleanDeps = cleanDependsOn(dependsOn);
  if (!cleanDeps.ok) {
    return { ok: false, status: 400, error: 'bad_request', message: cleanDeps.error };
  }
  const cleanF = cleanFiles(files);
  if (!cleanF.ok) {
    return { ok: false, status: 400, error: 'bad_request', message: cleanF.error };
  }
  // A ticket must be created in a resolvable project (ticket
  // c9765876): explicit project_id, or workspace_id naming its
  // project. Uncategorized creation is closed — it minted orphans
  // no scoped key could read back (5caaea10). Existing
  // legacy-unscoped tickets keep today's visibility. When a
  // project is given it must exist.
  let cleanProjectId = projectId === undefined || projectId === null || !String(projectId).trim()
    ? null
    : String(projectId).trim();
  let projectRow = null;
  if (cleanProjectId) {
    const { rows: projectRows } = await db.query(
      'SELECT * FROM projects WHERE id = $1',
      [cleanProjectId]
    );
    if (!projectRows[0]) {
      return { ok: false, status: 400, error: 'unknown_project', message: `Unknown project: ${cleanProjectId}.` };
    }
    projectRow = projectRows[0];
  }
  // Workspace resolution (ticket fdc8d948, S2, locked decision 1):
  // a ticket under a Project always lands in a Workspace — the
  // explicit workspace_id validated against the actor's member
  // set, or the Project's default Workspace when the actor belongs
  // to it. Creating in a Workspace the actor does not belong to
  // answers the same 404 as a Workspace that does not exist, so
  // neither existence nor membership leaks. An explicit
  // workspace_id also names its Project when no project_id is
  // given. requireProject (ticket c9765876) closes the old
  // no-Project/no-Workspace legacy path for new tickets: missing
  // both is 400 naming project_id, and nothing is created.
  const resolvedWorkspace = await workspaces.resolveCreationWorkspace(db, actor, {
    projectId: cleanProjectId, workspaceId, requireProject: true,
  });
  if (!resolvedWorkspace.ok) return resolvedWorkspace;
  cleanProjectId = resolvedWorkspace.projectId;
  // Read-back invariant (ticket c9765876), asserted before the
  // INSERT: an enforcing actor's ticket lands in a Workspace in
  // its member/key scope — never the admin-session read-widened
  // set — so the creator can always GET what it just created.
  // Resolution already guarantees this; the explicit check keeps
  // a future resolution change from silently minting orphans.
  if (actor && (!resolvedWorkspace.workspaceId
    || !workspaces.memberWorkspaceIds(actor).has(resolvedWorkspace.workspaceId))) {
    return { ok: false, status: 404, error: 'workspace_not_found', message: 'Workspace not found.' };
  }
  // Assigned-project scope (ticket c9765876 review): the detail
  // route answers 403 out_of_scope when the ticket's project is
  // not the creator's assigned project, so create must refuse the
  // same mismatch before the INSERT — membership in another
  // project's Workspace does not widen the assignment. The 403
  // mirrors the detail refusal; the creator named the project
  // themselves, so nothing about other Workspaces leaks.
  const assignedScope = sm.checkProjectScope(
    { project_id: cleanProjectId }, actorRoles, assignedProjectId
  );
  if (!assignedScope.ok) {
    return { ok: false, status: 403, error: assignedScope.error, message: assignedScope.message };
  }
  // Degraded scoped key (ticket c9765876 review): resolution
  // trusts the caller's projectId because memberships are
  // unknown, so a foreign project could land in the key
  // Workspace. Validate the pairing against the Workspace row
  // itself — the trusted source. When the lookup itself fails
  // (the S2 migration window, Workspace tables missing), the
  // creator's assigned project is the remaining trusted source:
  // an assigned slot key keeps writing into its own project,
  // anything unverifiable fails closed with the same
  // existence-hiding 404.
  if (actor && actor.degraded && resolvedWorkspace.workspaceId) {
    let keyWorkspace = null;
    let lookupFailed = false;
    try {
      keyWorkspace = await workspaces.getWorkspace(db, resolvedWorkspace.workspaceId);
    } catch (err) {
      lookupFailed = true;
    }
    const pairingOk = lookupFailed
      ? Boolean(assignedProjectId) && assignedProjectId === cleanProjectId
      : Boolean(keyWorkspace) && keyWorkspace.project_id === cleanProjectId;
    if (!pairingOk) {
      return { ok: false, status: 404, error: 'workspace_not_found', message: 'Workspace not found.' };
    }
  }
  if (cleanProjectId && !projectRow) {
    const { rows: projectRows } = await db.query(
      'SELECT * FROM projects WHERE id = $1',
      [cleanProjectId]
    );
    projectRow = projectRows[0] || null;
  }
  // Merged/archived Projects reject new tickets (locked decision 7,
  // ticket b7afdef4, S5): after the YouTube merge the Topic
  // Selection Project is an audit record, and no new ticket may
  // land there — creation goes to the canonical Project it merged
  // into. Project templates are visible to every authenticated
  // actor, so naming the archive leaks nothing about Workspace
  // data; the Workspace resolution above has already answered its
  // identical 404 to actors who cannot see the target Workspace.
  if (projectRow && projectRow.archived_at) {
    return {
      ok: false, status: 409, error: 'project_archived',
      message: `Project ${projectRow.name} is merged/archived and accepts no new tickets${projectRow.merged_into_project_id ? `; create the ticket in the canonical project (${projectRow.merged_into_project_id}) instead` : ''}.`,
    };
  }
  // The workflow the ticket follows (design doc ch. 15, ch. 19). An
  // explicit workflow wins; otherwise the ticket follows the
  // project's chosen workflow. A project with no chosen workflow
  // cannot take a ticket without an explicit workflow — there is no
  // fallback to guess from. (Creation requires a project since
  // ticket c9765876; only pre-existing uncategorized tickets follow
  // the built-in 14-state development flow.) A project
  // workflow only applies to its own project's tickets; a global
  // workflow (project_id NULL) applies anywhere. The ticket starts
  // in the workflow's start state.
  //
  // Multi-workflow Projects (ticket 0dec4b81, S3): when the Project
  // includes more than one workflow (owned plus chosen), creation
  // without an explicit workflow_id is ambiguous and rejected —
  // the chosen workflow is only the template default, and silently
  // filing a Topic Selection ticket into Video Production (or the
  // reverse) is exactly the mistake explicit selection prevents.
  // Single-workflow Projects keep today's default behavior.
  let cleanWorkflowId = workflowId === undefined || workflowId === null || !String(workflowId).trim()
    ? null
    : String(workflowId).trim();
  let definition = sm.BUILTIN_DEFINITION;
  let workflowVersionId = null;
  if (!cleanWorkflowId && projectRow) {
    const included = await workspaces.includedWorkflows(db, cleanProjectId);
    if (included.length > 1) {
      const names = included.map((w) => w.name).join(', ');
      return {
        ok: false, status: 400, error: 'ambiguous_workflow',
        message: `This project includes ${included.length} workflows (${names}) — choose one explicitly with workflow_id.`,
      };
    }
    if (!projectRow.workflow_id) {
      return { ok: false, status: 400, error: 'no_workflow', message: 'This project has no workflow chosen — choose one for the ticket, or set the project\'s workflow first.' };
    }
    cleanWorkflowId = projectRow.workflow_id;
  }
  if (cleanWorkflowId) {
    const found = await workflows.getWorkflow(db, cleanWorkflowId);
    if (!found.ok) {
      return { ok: false, status: found.status, error: found.error, message: found.message };
    }
    if (found.workflow.project_id && found.workflow.project_id !== cleanProjectId) {
      return { ok: false, status: 400, error: 'workflow_project_mismatch', message: 'This workflow belongs to a different project.' };
    }
    definition = workflows.definitionFromRow(found.workflow);
    // Version snapshot (ticket 0dec4b81, S3): the ticket runs the
    // version its Workspace pins for this workflow — definition
    // and start state included — so a later publish cannot move
    // it. Without a pin (a Global workflow the Project does not
    // include, or no Workspace) it snapshots the latest published
    // version. A degraded actor never queries the version tables:
    // the snapshot stays NULL and the live definition decides,
    // exactly the pre-S3 behavior, until the backfill converges it.
    if (!(actor && actor.degraded)) {
      const pin = resolvedWorkspace.workspaceId
        ? await workspaces.getWorkspacePin(db, resolvedWorkspace.workspaceId, cleanWorkflowId)
        : null;
      if (pin) {
        const versionRow = await workspaces.getWorkflowVersion(db, pin.workflow_version_id);
        const pinned = workflows.definitionFromVersionRow(versionRow);
        if (pinned) {
          definition = pinned;
          workflowVersionId = pin.workflow_version_id;
        }
      }
      if (!workflowVersionId) {
        const latest = await workspaces.latestWorkflowVersion(db, cleanWorkflowId);
        if (latest) workflowVersionId = latest.id;
      }
    }
  }
  const startState = sm.startStateFor(definition);

  // Cross-workflow handoff link (ticket b7afdef4, S5): a ticket at
  // its workflow's handoff state creates the linked ticket in the
  // next workflow of the SAME Workspace — Topic Selection handing
  // off to Video Production after the YouTube merge. The source
  // ticket must exist, be visible to the actor (an invisible
  // source answers exactly like a nonexistent one), and live in
  // the Workspace the new ticket lands in. The link is stored on
  // the new ticket (handoff_from_ticket_id) so feedback can read
  // the outcome back; it is not a dependency and never blocks a
  // claim.
  const cleanHandoffId = handoffFromTicketId === undefined || handoffFromTicketId === null || !String(handoffFromTicketId).trim()
    ? null
    : String(handoffFromTicketId).trim();
  let handoffSource = null;
  if (cleanHandoffId) {
    const { rows: sourceRows } = await db.query('SELECT * FROM tickets WHERE id = $1', [cleanHandoffId]);
    handoffSource = sourceRows[0] || null;
    if (!handoffSource || !workspaces.memberRowVisibleTo(actor, handoffSource)) {
      return { ok: false, status: 400, error: 'unknown_handoff_ticket', message: `Unknown handoff ticket: ${cleanHandoffId}.` };
    }
    if (!resolvedWorkspace.workspaceId || handoffSource.workspace_id !== resolvedWorkspace.workspaceId) {
      return {
        ok: false, status: 400, error: 'handoff_workspace_mismatch',
        message: 'A handoff ticket must be created in the same Workspace as its source ticket.',
      };
    }
  }

  // Workflow-scoped PM gate (ticket fdc8d948, S2): creating in a
  // Workspace requires the pm assignment for the ticket's workflow,
  // so a topic-selection PM cannot open production tickets and vice
  // versa. Legacy creation and unprovisioned workflows fall back to
  // the account role inside checkScopedRole.
  //
  // The one narrow exception is the handoff above (S5): the PM of
  // the source ticket's workflow may file the linked ticket into
  // the target workflow of the same Workspace without holding the
  // target PM slot — that filing IS the handoff, and the two PM
  // slots stay separate for claim, transition and unlinked
  // creation. The exception needs the source workflow's pm
  // assignment, checked the same way.
  const scopedPm = await workspaces.checkScopedRole(db, actor, {
    workspaceId: resolvedWorkspace.workspaceId, workflowId: cleanWorkflowId, role: 'pm',
  });
  if (!scopedPm.ok) {
    let handoffAllowed = false;
    if (handoffSource) {
      let sourceWorkflowId = handoffSource.workflow_id || null;
      if (!sourceWorkflowId && handoffSource.project_id) {
        const { rows: sourceProjectRows } = await db.query(
          'SELECT * FROM projects WHERE id = $1',
          [handoffSource.project_id]
        );
        sourceWorkflowId = sourceProjectRows[0] ? sourceProjectRows[0].workflow_id || null : null;
      }
      const sourceGate = await workspaces.checkScopedRole(db, actor, {
        workspaceId: resolvedWorkspace.workspaceId, workflowId: sourceWorkflowId, role: 'pm',
      });
      handoffAllowed = sourceGate.ok;
    }
    if (!handoffAllowed) return scopedPm;
  }

  // Implementing a Prototype document (ticket b14207c5, design doc
  // ch. 26): an optional document_id links this ticket to the
  // prototype it implements. The link is the stored, explicit
  // connection — never derived from the title — and the duplicate
  // check lives here, at ticket creation, so no caller (UI, API key)
  // can open a second implementation ticket for the same prototype:
  // the button being disabled is only the friendly face of this.
  // The document must exist, be a Prototype, live in the same
  // project as the ticket (Implement inherits the document's
  // project), and have no live implementation ticket yet. A link to
  // a cancelled ticket is dead (documents.implementationStatusFor),
  // so a fresh implementation may replace it. A plan is a
  // Prototype-category document with a parent (migration 023): the
  // link, the badge and the duplicate block all belong on the parent
  // prototype, so a plan resolves upward before any check (ticket
  // f3642631) — the ticket description keeps naming the document the
  // PM acted on; only the stored link resolves upward.
  const cleanDocumentId = documentId === undefined || documentId === null || !String(documentId).trim()
    ? null
    : String(documentId).trim();
  let documentRow = null;
  if (cleanDocumentId) {
    const { rows: docRows } = await db.query('SELECT * FROM documents WHERE id = $1', [cleanDocumentId]);
    documentRow = docRows[0] || null;
    // A prototype in a Workspace the actor cannot see answers
    // exactly like a document that does not exist (ticket
    // fdc8d948, S2, locked decision 4).
    if (!documentRow || !workspaces.memberRowVisibleTo(actor, documentRow)) {
      return { ok: false, status: 400, error: 'unknown_document', message: `Unknown document: ${cleanDocumentId}.` };
    }
    if (documentRow.parent_document_id) {
      const { rows: parentRows } = await db.query('SELECT * FROM documents WHERE id = $1', [documentRow.parent_document_id]);
      const parentRow = parentRows[0] || null;
      if (!parentRow || !workspaces.memberRowVisibleTo(actor, parentRow)) {
        return { ok: false, status: 400, error: 'unknown_document', message: `Unknown parent document: ${documentRow.parent_document_id}.` };
      }
      documentRow = parentRow;
    }
    const { rows: catRows } = await db.query('SELECT * FROM document_categories WHERE id = $1', [documentRow.category_id]);
    const category = catRows[0];
    if (!category || category.name !== 'Prototype') {
      return { ok: false, status: 400, error: 'not_a_prototype', message: 'Only a Prototype document can be implemented.' };
    }
    if ((documentRow.project_id || null) !== cleanProjectId) {
      return { ok: false, status: 400, error: 'document_project_mismatch', message: 'The implementation ticket must run in the same project as the prototype.' };
    }
    if (documentRow.implementation_ticket_id) {
      const { rows: linkedRows } = await db.query('SELECT * FROM tickets WHERE id = $1', [documentRow.implementation_ticket_id]);
      const linked = linkedRows[0];
      if (linked && linked.status !== 'cancelled') {
        // The document is visible but its linked ticket may sit in
        // another Workspace (ticket fdc8d948, S2, locked decision
        // 4): the 409 still blocks the duplicate, but id and status
        // are redacted exactly like a hidden claim blocker.
        const detail = workspaces.rowVisibleTo(actor, linked) ? ` (${linked.id}, ${linked.status})` : '';
        return { ok: false, status: 409, error: 'duplicate_implementation', message: `This prototype already has an implementation ticket${detail}.` };
      }
    }
  }

  const ticket = await db.withTransaction(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO tickets (title, source, status, creator_id, assignee_id, developer_id, description, project_id, workflow_id, depends_on, files, workspace_id, workflow_version_id, handoff_from_ticket_id)
       VALUES ($1, $2, $3, $4, NULL, NULL, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
      [String(title).trim(), src, startState, String(actorId).trim(), String(description).trim(), cleanProjectId, cleanWorkflowId, cleanDeps.value, cleanF.value, resolvedWorkspace.workspaceId, workflowVersionId, cleanHandoffId]
    );
    const created = rows[0];
    await client.query(
      `INSERT INTO ticket_transitions (ticket_id, actor_id, actor_role, from_status, to_status, reason, handoff, artifacts, result)
       VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, 'applied') RETURNING *`,
      [created.id, String(actorId).trim(), 'pm', startState, (reason && String(reason).trim()) || 'Ticket created', '', JSON.stringify([])]
    );
    // Link the prototype to this ticket in the same transaction, so
    // the ticket and the link commit (or roll back) together.
    if (documentRow) {
      await client.query(
        'UPDATE documents SET implementation_ticket_id = $1 WHERE id = $2 RETURNING *',
        [created.id, documentRow.id]
      );
    }
    return created;
  });
  return { ok: true, status: 201, ticket };
}

// Who owns the ticket after this transition (design doc ch. 5: a ticket in a
// "pending" state waits for its role to pick it up, so it is unassigned;
// a pickup assigns it; a return to development goes back to the developer).
function nextOwnership(ticket, rule, actorId) {
  const to = rule.to;
  if (to === 'in_dev' && rule.from === 'pending_dev') {
    // Engineer picks up development: becomes assignee and developer.
    return { assigneeId: actorId, developerId: actorId };
  }
  if (rule.kind === 'pickup') {
    // Any other pickup (decomposing / in_review / in_test / deploying).
    return { assigneeId: actorId, developerId: ticket.developer_id || null };
  }
  if (rule.kind === 'return' && to === 'in_dev') {
    // Sent back for rework: back to the developer who wrote it.
    return { assigneeId: ticket.developer_id || null, developerId: ticket.developer_id || null };
  }
  if (rule.kind === 'clarify' && (to === 'needs_acceptance_clarification' || to === 'in_test')) {
    // Acceptance-clarification round-trip: the ticket stays with the
    // tester who raised the question, so the PM's answer goes back to
    // the same tester instead of the queue.
    return { assigneeId: ticket.assignee_id || null, developerId: ticket.developer_id || null };
  }
  if (rule.kind === 'cancel') {
    return { assigneeId: actorId, developerId: ticket.developer_id || null };
  }
  // Forward handoff into a queue (pending_*, delivered): unassigned,
  // waiting for the next role to pick it up. A return to a working
  // state other than in_dev lands here too (ticket a0767724:
  // pending_dev -> decomposing goes back to the Leader's queue
  // unassigned — decomposing is owned by whoever claims it, not by
  // the engineer who held the ticket — while developer_id is carried
  // over unchanged, null for a ticket no engineer has picked up yet).
  return { assigneeId: null, developerId: ticket.developer_id || null };
}

// Ownership after a transition on a custom workflow (ch. 15): the
// generic version of the rule above. A pickup claims the ticket for
// the actor; any other move leaves it waiting for the next role
// (unassigned), including a backward move back to an earlier state.
// Custom flows have no single developer role, so developer_id is
// untouched (and self-check never applies to them).
function nextOwnershipForCustom(ticket, rule, actorId) {
  if (rule.kind === 'pickup' || rule.kind === 'cancel') {
    return { assigneeId: actorId, developerId: ticket.developer_id || null };
  }
  return { assigneeId: null, developerId: ticket.developer_id || null };
}

async function transitionTicket(db, ticketId, { actorId, actorRoles, toStatus, reason, handoff, artifacts, assignedProjectId, onboardingVersion, actor, waitingOn, waitingReason }) {
  if (!actorId || !String(actorId).trim() || !Array.isArray(actorRoles) || !toStatus) {
    return { ok: false, status: 400, error: 'bad_request', message: 'actor_id, actor roles and to_status are required.' };
  }
  const cleanReason = reason === undefined || reason === null ? '' : String(reason);
  const cleanHandoff = handoff === undefined || handoff === null ? '' : String(handoff);
  const cleanArtifacts = normalizeArtifacts(artifacts);
  // Waiting condition carried by the transition (ticket 8e8d615a):
  // waiting_on + waiting_reason in the payload sets the new waiting
  // condition atomically with the move; omitting waiting_on clears
  // any existing condition (see the clearing rule at the UPDATE
  // below). An explicit null also clears. Validation happens before
  // the transaction so a bad payload never touches the ticket.
  const waitingGiven = waitingOn !== undefined;
  const cleanedWaiting = waitingGiven ? cleanWaiting(waitingOn, waitingReason) : null;
  if (cleanedWaiting && !cleanedWaiting.ok) return cleanedWaiting;

  return db.withTransaction(async (client) => {
    // FOR UPDATE serializes pickups: two actors cannot claim one ticket.
    const { rows } = await client.query(
      'SELECT * FROM tickets WHERE id = $1 FOR UPDATE',
      [ticketId]
    );
    const ticket = rows[0];
    // Workspace visibility first (ticket fdc8d948, S2): a ticket in
    // a Workspace the actor cannot see answers exactly like a
    // nonexistent ticket — 404, never 403, no history row (locked
    // decision 4). Nothing else about the attempt is evaluated.
    if (!ticket || !workspaces.memberRowVisibleTo(actor, ticket)) {
      return { ok: false, status: 404, error: 'ticket_not_found', message: 'Ticket not found.' };
    }

    // The ticket follows its own workflow's definition (ch. 15); a
    // ticket with no workflow follows the built-in flow, whose required
    // role may still be overridden by the project's chosen workflow
    // (design doc ch. 19) — the state machine, not the caller,
    // decides which role a transition requires.
    const resolved = await workflows.definitionForTicket(client, ticket);
    if (resolved.missing) {
      return { ok: false, status: 500, error: 'workflow_not_found', message: 'This ticket names a workflow that no longer exists.' };
    }
    const isCustom = !!ticket.workflow_id;
    // Ownership uses a separate discriminator (ticket b6fdf0c2, ch.
    // 15): the roles map stays governed by isCustom, but ownership
    // follows the workflow's definition — a ticket on the Default
    // definition (stored or not) gets the built-in ownership rule,
    // which records the developer on pickup and returns rework to
    // them; a genuinely custom flow keeps the generic rule, which
    // never records a developer. If an admin edits the Default
    // workflow its definition stops matching the built-in one and
    // the ticket falls to the custom path (drift, documented in
    // ch. 15, not fixed here).
    const useBuiltinOwnership = workflows.isBuiltinDefinition(resolved.definition);
    // The required role comes from the ticket's own workflow (ch. 15):
    // for a custom workflow it is that workflow's roles map; for the
    // built-in flow it is the project's chosen workflow roles map,
    // falling back to the built-in map (ch. 19). The state machine,
    // not the caller, decides which role a transition requires.
    const roleMap = isCustom
      ? resolved.definition.roles
      : await workflows.getRoleMap(client, ticket.project_id, ticket.workspace_id);
    const check = sm.validateTransitionFor(resolved.definition, {
      ticket,
      actorId: String(actorId).trim(),
      actorRoles,
      toStatus,
      reason: cleanReason,
      handoff: cleanHandoff,
      assignedProjectId,
      roleOverrides: roleMap,
    });

    if (!check.ok) {
      // Rejected attempts are refused outright and write no history row
      // (ticket a0767724, design doc ch. 7): the reason travels in the
      // error response, not in the audit log. Missing-content failures
      // (a required reason or handoff note) are validation errors, so
      // they answer 400; authorization failures answer 403.
      const status = (check.error === 'reason_required' || check.error === 'handoff_required') ? 400 : 403;
      return { ok: false, status, error: check.error, message: check.message };
    }

    // Workflow-scoped role gate (ticket fdc8d948, S2): membership
    // (visibility, above) plus the assignment for the ticket's
    // workflow and the role this transition requires — a
    // topic-selection PM cannot cancel or advance a production
    // ticket and vice versa. Runs after the account-role validation
    // and before any state guard; a refusal writes no history row.
    const scoped = await scopedRoleGate(client, actor, ticket, check.rule.role);
    if (!scoped.ok) return scoped;

    // Definition-required waiting (ticket 8e8d615a): a workflow
    // definition may mark a transition requiresWaiting, meaning the
    // move declares a waiting condition and the payload must carry
    // waiting_on + waiting_reason. The platform default forces
    // nothing — any transition may set a waiting condition, none
    // must — until a definition opts in (flow v2; design doc
    // ch. 56 documents the contract). A refused move writes no
    // history row, like every other refusal.
    if (check.rule.requiresWaiting && !(cleanedWaiting && cleanedWaiting.value.waiting_on)) {
      return {
        ok: false, status: 400, error: 'waiting_required',
        message: `Moving ${ticket.status} -> ${toStatus} declares a waiting condition: carry waiting_on (agent, dylan or external) and waiting_reason in the transition payload.`,
      };
    }
    // A terminal ticket never carries a waiting condition (the
    // clearing rule), so setting one on the move into a terminal
    // state is refused instead of stored-then-cleared.
    if (cleanedWaiting && cleanedWaiting.value.waiting_on
      && sm.isTerminalFor(resolved.definition, toStatus)) {
      return {
        ok: false, status: 400, error: 'bad_request',
        message: `${toStatus} is terminal; a terminal ticket cannot wait on anything. Omit waiting_on to clear it.`,
      };
    }

    // Required prior gate history (ticket 443c1ca1, design doc
    // ch. 58): a definition may mark a transition requiresHistory,
    // meaning every listed {from, to} gate must appear in the
    // ticket's applied history — after the most recent
    // return/backward move, so a stale pre-return review does not
    // satisfy the gate — before this move may execute. Runs after
    // the role/reason/handoff/waiting checks, so an unauthorized
    // caller learns nothing about gates; reads the ticket's pinned
    // snapshot definition (resolved above), so in-flight tickets
    // keep the rules they were created under. A refused move is
    // 409 gate_not_passed naming the first missing gate, writes no
    // history row and leaves the state unchanged, like every
    // refusal. Absent/empty requiresHistory never reaches here.
    if (Array.isArray(check.rule.requiresHistory) && check.rule.requiresHistory.length > 0) {
      const { rows: historyRows } = await client.query(
        'SELECT * FROM ticket_transitions WHERE ticket_id = $1 ORDER BY created_at ASC, id ASC',
        [ticket.id]
      );
      const missingGate = sm.missingHistoryGate(resolved.definition, check.rule, historyRows);
      if (missingGate) {
        return {
          ok: false, status: 409, error: 'gate_not_passed',
          message: `Moving ${ticket.status} -> ${toStatus} requires gate ${missingGate.from} -> ${missingGate.to} in the ticket's history first; it has not passed since the last return.`,
          missingGate,
        };
      }
    }

    // Closure guard (ticket 0ae37c3b, design doc ch. 38): a ticket
    // cannot move into a terminal state while any of its Tasks is
    // still open. The guard runs after validation passes and before
    // the status UPDATE, inside the same transaction, so a Task
    // completed in the same instant cannot slip through. `cancelled`
    // stays allowed — abandoning work is a deliberate decision, not
    // a closure to guard — and non-terminal moves are unaffected.
    // A blocked move is refused outright and writes no history row
    // (ticket a0767724); the open tasks travel in the 409 message.
    if (sm.isTerminalFor(resolved.definition, toStatus) && toStatus !== 'cancelled') {
      const { rows: openRows } = await client.query(
        `SELECT id, title FROM tasks
         WHERE ticket_id = $1 AND status <> $2
         ORDER BY sort_order ASC, created_at ASC, id ASC`,
        [ticket.id, 'Completed']
      );
      if (openRows.length > 0) {
        const titles = openRows.slice(0, 5).map((t) => t.title);
        const more = openRows.length - titles.length;
        const message = `${openRows.length} task(s) still open: ${titles.join(', ')}${more > 0 ? `, and ${more} more` : ''}`;
        return { ok: false, status: 409, error: 'tasks_incomplete', message };
      }
    }

    // Claim-block guard (ticket 09495bf3): a pickup via the
    // transitions endpoint must enforce the same dependency / file
    // checks as the claim endpoint (ticket d9f355b4) — otherwise any
    // caller using transitions instead of claim bypasses the
    // sequencing and file-overlap guarantees. The guard runs after
    // validation passes and before the status UPDATE, inside the same
    // transaction, under the same FOR UPDATE row lock, so the check
    // and the pickup cannot race. It applies to every pickup kind
    // (dev / review / test / deploy, built-in or custom); non-pickup
    // transitions are unaffected. A blocked pickup is refused
    // outright and writes no history row (ticket a0767724): it
    // answers 403 with the same error codes and blocking array shape
    // as the claim endpoint.
    if (check.rule.kind === 'pickup') {
      // Already-assigned guard (ticket c6c5a61f): a pickup via the
      // transitions endpoint must not overwrite another agent's
      // claim — the claim endpoint refuses an owned ticket with 409
      // already_assigned (ticket c1ff08e3), and a pickup that skipped
      // that check could steal it in the window between claim and
      // pickup (ticket b5149295). The guard runs with the claim-block
      // guard, after validation passes and before the status UPDATE,
      // inside the same transaction, under the same FOR UPDATE row
      // lock, so the check and the pickup cannot race. It refuses
      // only when the ticket is assigned to a DIFFERENT agent: an
      // unassigned ticket may be picked up by any eligible actor,
      // and the same actor may pick up their own claimed ticket
      // (claim in place, then the transitions pickup). A refused
      // pickup writes no history row (ticket a0767724).
      if (ticket.assignee_id && ticket.assignee_id !== String(actorId).trim()) {
        return { ok: false, status: 409, error: 'already_assigned', message: 'This ticket already has an owner.' };
      }
      const block = await claimBlockFor(client, ticket, actor);
      if (block) {
        return { ok: false, status: 403, error: block.error, message: block.message, blocking: block.blocking };
      }
    }

    const { assigneeId, developerId } = useBuiltinOwnership
      ? nextOwnership(ticket, check.rule, String(actorId).trim())
      : nextOwnershipForCustom(ticket, check.rule, String(actorId).trim());
    const { rows: updatedRows } = await client.query(
      `UPDATE tickets SET status = $1, assignee_id = $2, developer_id = $3, updated_at = CURRENT_TIMESTAMP
       WHERE id = $4 RETURNING *`,
      [toStatus, assigneeId, developerId, ticket.id]
    );
    const { rows: transitionRows } = await client.query(
      `INSERT INTO ticket_transitions (ticket_id, actor_id, actor_role, from_status, to_status, reason, handoff, artifacts, result)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'applied') RETURNING *`,
      [ticket.id, String(actorId).trim(), check.rule.role, ticket.status, toStatus, cleanReason.trim(), cleanHandoff.trim(), JSON.stringify(cleanArtifacts)]
    );
    // Waiting clearing rule (ticket 8e8d615a): the move clears any
    // existing waiting condition unless the payload sets a new one,
    // so a waiting badge can never outlive the state it described.
    // Terminal moves clear too (setting one was refused above).
    // The set/change/clear writes its own history row in this
    // transaction, under the transition's role.
    const nextWaiting = cleanedWaiting
      ? cleanedWaiting.value
      : { waiting_on: null, waiting_reason: null };
    const ticketAfterWaiting = await applyWaiting(
      client, { ...ticket, status: toStatus }, nextWaiting,
      { actorId: String(actorId).trim(), actorRole: check.rule.role, status: toStatus }
    );
    // Onboarding sync recording (ticket 474f772a, D3): a transition
    // carrying a current onboarding version records it — proof the
    // agent works from a fresh copy. A stale or missing version is
    // ignored, never blocks: blocking a transition would strand
    // in-flight work.
    await onboarding.recordTransitionVersion(client, {
      projectId: ticket.project_id,
      userId: String(actorId).trim(),
      role: check.rule.role,
      reportedVersion: onboardingVersion,
    });
    return {
      ok: true, status: 200,
      ticket: { ...updatedRows[0], waiting_on: ticketAfterWaiting.waiting_on || null, waiting_reason: ticketAfterWaiting.waiting_reason || null, waiting_since: ticketAfterWaiting.waiting_since || null },
      transition: transitionRows[0],
    };
  });
}

// Claim queue (design doc ch. 12): tickets waiting for the
// caller's roles to pick them up. A ticket is claimable when it has no
// owner and sits in a state where work is waiting to be picked up:
// every non-terminal state except the clarification states, which wait
// on the PM's answer (the PM owns them via /api/tickets, not the
// queue). Terminal states never return to the queue. Each entry
// carries the claim the caller would make next, as next_transition.
//
// Reclaim (ticket c1ff08e3, fix direction A): a ticket whose owner
// was removed (deleteUser unassigns it) returns to this queue instead
// of becoming an invisible orphan. For a queue state the claim is the
// outgoing pickup transition (or, for the start state, the forward
// move into work); for a working state with no pickup the claim is in
// place — kind 'pickup' with to === the current status — performed by
// POST /api/tickets/:id/claim. Same-state transitions stay forbidden
// (validateWorkflowDefinition rejects them), so the claim is an
// assignment, not a transition. The role is the workflow roles map
// for the state, the same authority transitionTicket consults;
// listClaimable and attachNextTransitions share the helper below, so
// the queue and the list agree on every claimable row.
//
// For a custom workflow (ch. 15) the same rule generalizes: the
// claimable states are workflow-dependent, so the candidate set cannot
// be pre-filtered in SQL; all in-scope tickets are read and filtered
// here.
function isClarificationState(definition, status) {
  // A clarification state is one entered only through a clarify
  // transition: it waits on an answer, not on someone picking work
  // up. Computed from the definition, so custom workflows get the
  // same rule without hard-coding the built-in clarification states.
  const transitions = (definition && definition.transitions) || [];
  let clarifiesIn = false;
  let otherIn = false;
  for (const t of transitions) {
    if (t.to !== status) continue;
    if (t.kind === 'clarify') clarifiesIn = true;
    else otherIn = true;
  }
  return clarifiesIn && !otherIn;
}

// The claim a caller would make on an unassigned ticket, as a
// next_transition object, or null when the ticket cannot be claimed.
// For a pickup or start-state claim the transition row's role is the
// fallback when the roles map has no entry for the state, matching
// the effective-role rule (ch. 14 override); the in-place claim has
// no row to fall back on, so it needs the map's role.
function claimNextTransition(definition, ticket, roleMap) {
  if (!definition || ticket.assignee_id) return null;
  if (sm.isTerminalFor(definition, ticket.status)) return null;
  if (isClarificationState(definition, ticket.status)) return null;
  const transitions = definition.transitions || [];
  const entry = roleMap ? roleMap[ticket.status] : null;
  const mapRole = entry ? entry.role : null;
  const pickup = transitions.find((r) => r.from === ticket.status && r.kind === 'pickup');
  if (pickup) {
    const role = mapRole || pickup.role;
    return {
      to: pickup.to,
      role,
      kind: 'pickup',
      requires_reason: pickup.requiresReason,
      requires_handoff: pickup.requiresHandoff,
    };
  }
  const state = sm.stateByCode(definition, ticket.status);
  if (state && state.is_start) {
    const forward = transitions.find((r) => r.from === ticket.status && r.kind === 'forward');
    if (forward) {
      const role = mapRole || forward.role;
      return {
        to: forward.to,
        role,
        kind: 'forward',
        requires_reason: forward.requiresReason,
        requires_handoff: forward.requiresHandoff,
      };
    }
  }
  if (!mapRole) return null;
  return {
    to: ticket.status,
    role: mapRole,
    kind: 'pickup',
    requires_reason: false,
    requires_handoff: false,
  };
}

async function listClaimable(db, actorRoles, projectFilter, assignedProjectId, actor) {
  const roles = Array.isArray(actorRoles) ? actorRoles : [];
  if (roles.length === 0) return [];
  // Workspace visibility (ticket fdc8d948, S2) filters inside
  // listTickets: the queue never shows a ticket from a Workspace
  // the actor cannot see.
  const listed = await listTickets(db, null, projectFilter, assignedProjectId, actor);
  // The queue offers claims, so it is membership-gated even though
  // the list read widens for an admin session (ticket 26fed9ef):
  // a partner Workspace ticket under read-only oversight is never
  // offered as claimable, because the claim would answer 404.
  const rows = listed.filter((t) => workspaces.memberRowVisibleTo(actor, t));
  // One role-map lookup per project: tickets of the same project share
  // their chosen workflow (design doc ch. 19). One definition lookup
  // per workflow: tickets on the same workflow share it (ch. 15).
  const roleMaps = new Map();
  async function roleMapFor(projectId, workspaceId) {
    // Pinned role maps differ per Workspace (ticket 0dec4b81, S3),
    // so the cache key carries the Workspace too.
    const key = `${projectId || '__none__'}:${workspaceId || '__none__'}`;
    if (!roleMaps.has(key)) {
      roleMaps.set(key, await workflows.getRoleMap(db, projectId || null, workspaceId || null));
    }
    return roleMaps.get(key);
  }
  const definitions = new Map();
  async function definitionFor(ticket) {
    // Snapshot definitions differ per version (ticket 0dec4b81,
    // S3): tickets on the same workflow but different snapshots
    // must not share a cached definition.
    const key = ticket.workflow_version_id || ticket.workflow_id || '__builtin__';
    if (!definitions.has(key)) {
      const resolved = await workflows.definitionForTicket(db, ticket);
      definitions.set(key, resolved.missing ? null : resolved.definition);
    }
    return definitions.get(key);
  }
  const out = [];
  for (const t of rows) {
    // The queue follows the ticket's definition, not whether it
    // carries a workflow id. A ticket on a workflow that carries the
    // built-in definition (the former Default flow, now any project's
    // chosen workflow) keeps the built-in queue, and a ticket on a
    // genuinely custom definition is claimable by the same rule
    // (ch. 19). A ticket whose workflow row is missing is not
    // claimable at all.
    const definition = await definitionFor(t);
    if (!definition) continue;
    // The role is the ticket's own workflow roles when it has one
    // (the same map transitionTicket consults); a workflow-less
    // ticket takes the project's role map.
    const roleMap = t.workflow_id ? definition.roles || null : await roleMapFor(t.project_id, t.workspace_id);
    const next = claimNextTransition(definition, t, roleMap);
    if (!next || !roles.includes(next.role)) continue;
    out.push({ ...t, next_transition: next });
  }
  // Why a ticket cannot be claimed yet, when it cannot (ticket
  // d9f355b4): the queue shows the blocked reason on the row, so an
  // Engineer does not waste a claim attempt and the PM can see what
  // is blocked. The ticket stays in the queue — it is unclaimable
  // until its dependencies have reached a terminal state and no in-progress ticket
  // overlaps its files, not hidden.
  return attachClaimBlocks(db, out, actor);
}

// Next step for the Tickets list (design doc ch. 27, ticket 7da410a5):
// the transition the caller can take next from the ticket's current
// state, attached to every row the list endpoint returns so the list
// can show its Next-step column on all ten tabs, not just Claimable.
// The claimable queue already carries this as next_transition
// (listClaimable); this is the same field for every other row, and the
// two agree on claimable rows (a test asserts it). Candidates are the
// outgoing transitions from the current state, in definition order,
// preferred pickup, then forward, then clarify, then return, then
// backward; cancel never counts (it is implicit, not a step). The
// effective role is the workflow's role map for the state (ch. 14
// override) for the transitions the state's owner performs, falling
// back to the transition row's own role for a transition performed by
// a different role (ticket a0767724) — the same authority
// listClaimable consults. A row with no transition the caller
// can take (a terminal ticket, or another role's state) gets
// next_transition null and renders as —.
const NEXT_STEP_KIND_ORDER = ['pickup', 'forward', 'clarify', 'return', 'backward'];

async function attachNextTransitions(db, rows, actorRoles, actor) {
  const roles = Array.isArray(actorRoles) ? actorRoles : [];
  // One role-map lookup per project and one definition lookup per
  // workflow, shared across the rows — the same caching listClaimable
  // uses, because the list can hold dozens of tickets.
  const roleMaps = new Map();
  async function roleMapFor(projectId, workspaceId) {
    // Pinned role maps differ per Workspace (ticket 0dec4b81, S3),
    // so the cache key carries the Workspace too.
    const key = `${projectId || '__none__'}:${workspaceId || '__none__'}`;
    if (!roleMaps.has(key)) {
      roleMaps.set(key, await workflows.getRoleMap(db, projectId || null, workspaceId || null));
    }
    return roleMaps.get(key);
  }
  const definitions = new Map();
  async function definitionFor(ticket) {
    // Snapshot definitions differ per version (ticket 0dec4b81,
    // S3): tickets on the same workflow but different snapshots
    // must not share a cached definition.
    const key = ticket.workflow_version_id || ticket.workflow_id || '__builtin__';
    if (!definitions.has(key)) {
      const resolved = await workflows.definitionForTicket(db, ticket);
      definitions.set(key, resolved.missing ? null : resolved.definition);
    }
    return definitions.get(key);
  }
  const out = [];
  for (const t of rows) {
    // Read-only oversight rows (ticket 26fed9ef): a ticket in a
    // Workspace the actor does not belong to carries no next step
    // — the transition would be refused, so the list must not
    // offer it as if it would succeed.
    if (!workspaces.memberRowVisibleTo(actor, t)) {
      out.push({ ...t, next_transition: null });
      continue;
    }
    const definition = await definitionFor(t);
    if (!definition) {
      out.push({ ...t, next_transition: null });
      continue;
    }
    const roleMap = t.workflow_id ? definition.roles || null : await roleMapFor(t.project_id, t.workspace_id);
    // Claim first (ticket c1ff08e3): an unassigned ticket in a
    // claimable state waits for its role to claim it — the next step
    // is the claim, not the forward move into the next queue state.
    const claim = claimNextTransition(definition, t, roleMap);
    if (claim && roles.includes(claim.role)) {
      out.push({ ...t, next_transition: claim });
      continue;
    }
    const candidates = (definition.transitions || [])
      .filter((r) => r.from === t.status && NEXT_STEP_KIND_ORDER.includes(r.kind))
      // Array.prototype.sort is stable: definition order within a kind
      // is kept, and the preferred kind comes first.
      .sort((a, b) => NEXT_STEP_KIND_ORDER.indexOf(a.kind) - NEXT_STEP_KIND_ORDER.indexOf(b.kind));
    let next = null;
    for (const rule of candidates) {
      const entry = roleMap ? roleMap[t.status] : null;
      // The map's role applies to the transitions the state's owner
      // performs; a transition performed by a different role keeps its
      // own role (ticket a0767724: the Leader's return from pending_dev
      // is not rewritten to the map's engineer).
      const effectiveRole = sm.effectiveTransitionRole(rule, entry && entry.role);
      if (!effectiveRole || !roles.includes(effectiveRole)) continue;
      next = {
        to: rule.to,
        role: effectiveRole,
        kind: rule.kind,
        requires_reason: rule.requiresReason,
        requires_handoff: rule.requiresHandoff,
      };
      break;
    }
    out.push({ ...t, next_transition: next });
  }
  return attachClaimBlocks(db, out, actor);
}

// Claim an unassigned ticket in place (ticket c1ff08e3, design doc
// ch. 12): taking ownership without moving the ticket. Same-state
// transitions are forbidden, so this is an assignment, not a
// transition — it writes the owner and an audit row, and changes no
// state. The UPDATE is conditional on assignee_id IS NULL, so two
// simultaneous claims cannot both succeed (the FOR UPDATE lock
// serializes the check, and the conditional UPDATE is the
// belt-and-braces atomic guarantee). The self-check mirrors the
// pickup rule: a caller may not claim work in a state whose outgoing
// transitions refuse the ticket's own developer (review, test,
// deploy), or the ticket would stall in their hands.
async function claimTicket(db, ticketId, { actorId, actorRoles, assignedProjectId, onboardingVersion, actor }) {
  if (!actorId || !String(actorId).trim() || !Array.isArray(actorRoles)) {
    return { ok: false, status: 400, error: 'bad_request', message: 'actor_id and actor roles are required.' };
  }
  const claimer = String(actorId).trim();
  return db.withTransaction(async (client) => {
    // FOR UPDATE serializes claims: two actors cannot claim one ticket.
    const { rows } = await client.query(
      'SELECT * FROM tickets WHERE id = $1 FOR UPDATE',
      [ticketId]
    );
    const ticket = rows[0];
    // Workspace visibility first (ticket fdc8d948, S2): a ticket in
    // a Workspace the actor cannot see answers exactly like a
    // nonexistent ticket — 404, never 403 (locked decision 4).
    if (!ticket || !workspaces.memberRowVisibleTo(actor, ticket)) {
      return { ok: false, status: 404, error: 'ticket_not_found', message: 'Ticket not found.' };
    }
    const scope = sm.checkProjectScope(ticket, actorRoles, assignedProjectId);
    if (!scope.ok) {
      return { ok: false, status: 403, error: scope.error, message: scope.message };
    }
    const resolved = await workflows.definitionForTicket(client, ticket);
    if (resolved.missing) {
      return { ok: false, status: 500, error: 'workflow_not_found', message: 'This ticket names a workflow that no longer exists.' };
    }
    const definition = resolved.definition;
    if (sm.isTerminalFor(definition, ticket.status)) {
      return { ok: false, status: 403, error: 'terminal', message: `Ticket is ${ticket.status}; terminal tickets cannot be claimed.` };
    }
    if (isClarificationState(definition, ticket.status)) {
      return { ok: false, status: 403, error: 'not_claimable', message: `Ticket is ${ticket.status}; clarification tickets wait on the PM's answer and cannot be claimed.` };
    }
    const isCustom = !!ticket.workflow_id;
    const roleMap = isCustom ? definition.roles : await workflows.getRoleMap(client, ticket.project_id, ticket.workspace_id);
    const entry = roleMap ? roleMap[ticket.status] : null;
    const role = entry ? entry.role : null;
    if (!role || !actorRoles.includes(role)) {
      return { ok: false, status: 403, error: 'wrong_role', message: `Claiming a ticket in ${ticket.status} requires role ${role || 'unknown'}, which you do not hold.` };
    }
    // Workflow-scoped role gate (ticket fdc8d948, S2): membership
    // (visibility, above) plus the assignment for the ticket's
    // workflow and the state's role — the same role in another
    // workflow never substitutes.
    const scoped = await scopedRoleGate(client, actor, ticket, role);
    if (!scoped.ok) return scoped;
    const selfCheck = (definition.transitions || []).some(
      (r) => r.from === ticket.status && r.role === role && r.selfCheck
    );
    if (selfCheck && ticket.developer_id && claimer === ticket.developer_id) {
      return { ok: false, status: 403, error: 'self_work', message: 'You cannot review, test or deploy your own work.' };
    }
    if (ticket.assignee_id) {
      return { ok: false, status: 409, error: 'already_assigned', message: 'This ticket already has an owner.' };
    }
    // Onboarding sync gate (ticket 474f772a, D3): an agent holding a
    // stale onboarding copy cannot claim new work until it re-syncs.
    // It sits with the dependency / file checks — after the role and
    // assignee checks, before the owner is written — and a stale agent
    // hears about the version first, because re-fetching is the
    // quickest unblock. A ticket with no project has no package to be
    // stale against, so the gate is skipped for it.
    if (ticket.project_id) {
      const versionCheck = await onboarding.checkOnboardingVersion(client, {
        projectId: ticket.project_id,
        userId: claimer,
        role,
        reportedVersion: onboardingVersion,
      });
      if (!versionCheck.ok) {
        return { ok: false, status: 403, error: 'onboarding_stale', message: versionCheck.message, current_version: versionCheck.current_version };
      }
    }
    // Sequencing and file-overlap prevention (ticket d9f355b4): a
    // claim whose dependency has not reached a terminal state, or whose files
    // overlap an in-progress ticket, is rejected here — after the
    // role/assignee checks and before the owner is written, inside
    // the same FOR UPDATE transaction, so the check and the claim
    // cannot race. The rejection names the blockers, so the claimant
    // and the PM can see why the ticket cannot be claimed yet.
    const block = await claimBlockFor(client, ticket, actor);
    if (block) {
      return { ok: false, status: 403, error: block.error, message: block.message, blocking: block.blocking };
    }
    // Developer recording (ticket b6fdf0c2, ch. 12): an in-place
    // claim on a development state of the Default definition records
    // the claimer as the developer — the claimer is doing the
    // development work, including an in_dev reclaim, which
    // overwrites a stale value. Claims on review / test / deploy
    // states, on Leader states, or on custom workflows leave
    // developer_id untouched.
    const recordDeveloper = workflows.isBuiltinDefinition(definition)
      && (ticket.status === 'pending_dev' || ticket.status === 'in_dev');
    const { rows: updatedRows } = await client.query(
      recordDeveloper
        ? 'UPDATE tickets SET assignee_id = $1, developer_id = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND assignee_id IS NULL RETURNING *'
        : 'UPDATE tickets SET assignee_id = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND assignee_id IS NULL RETURNING *',
      [claimer, ticket.id]
    );
    if (updatedRows.length === 0) {
      // A concurrent claim won between the check and the update.
      return { ok: false, status: 409, error: 'already_assigned', message: 'This ticket already has an owner.' };
    }
    const { rows: transitionRows } = await client.query(
      `INSERT INTO ticket_transitions (ticket_id, actor_id, actor_role, from_status, to_status, reason, handoff, artifacts, result)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'applied') RETURNING *`,
      [ticket.id, claimer, role, ticket.status, ticket.status, 'Claimed from the queue', '', JSON.stringify([])]
    );
    // A claim clears the waiting condition (ticket 8e8d615a): the
    // ticket has an owner working it now, so whatever it waited
    // for is either resolved or the claimer's to re-declare. The
    // clear writes its own history row when one was set.
    const ticketAfterWaiting = await applyWaiting(
      client, ticket, { waiting_on: null, waiting_reason: null },
      { actorId: claimer, actorRole: role, status: ticket.status }
    );
    return {
      ok: true, status: 200,
      ticket: { ...updatedRows[0], waiting_on: ticketAfterWaiting.waiting_on || null, waiting_reason: ticketAfterWaiting.waiting_reason || null, waiting_since: ticketAfterWaiting.waiting_since || null },
      transition: transitionRows[0],
    };
  });
}

// Update a ticket's plan (ticket d9f355b4): the Leader sets
// depends_on and files when decomposing, or adjusts them afterwards.
// Leader-only; the ticket must exist and not be terminal (a
// terminal ticket's plan is history). A field left undefined keeps
// its current value; null clears it. No transition row: this is not
// a state change, the same way creating a Task writes no transition
// row (ticket 0ae37c3b).
async function updateTicketPlan(db, ticketId, { actorId, actorRoles, dependsOn, files, assignedProjectId, actor }) {
  if (!actorId || !String(actorId).trim() || !Array.isArray(actorRoles)) {
    return { ok: false, status: 400, error: 'bad_request', message: 'actor_id and actor roles are required.' };
  }
  if (!actorRoles.includes('leader')) {
    return { ok: false, status: 403, error: 'wrong_role', message: 'Only the leader may update a ticket plan.' };
  }
  const ticket = await getTicket(db, ticketId);
  // Workspace visibility (ticket fdc8d948, S2): a ticket in a
  // Workspace the actor cannot see answers exactly like a
  // nonexistent ticket — 404, never 403 (locked decision 4).
  if (!ticket || !workspaces.memberRowVisibleTo(actor, ticket)) {
    return { ok: false, status: 404, error: 'ticket_not_found', message: 'Ticket not found.' };
  }
  const scope = sm.checkProjectScope(ticket, actorRoles, assignedProjectId);
  if (!scope.ok) {
    return { ok: false, status: 403, error: scope.error, message: scope.message };
  }
  // Workflow-scoped leader gate (ticket fdc8d948, S2), same rule
  // as claim/transition.
  const scoped = await scopedRoleGate(db, actor, ticket, 'leader');
  if (!scoped.ok) return scoped;
  const resolved = await workflows.definitionForTicket(db, ticket);
  if (!resolved.missing && sm.isTerminalFor(resolved.definition, ticket.status)) {
    return { ok: false, status: 403, error: 'terminal', message: `Ticket is ${ticket.status}; a terminal ticket's plan cannot change.` };
  }
  let newDeps = Array.isArray(ticket.depends_on) ? ticket.depends_on : [];
  if (dependsOn !== undefined) {
    const cleaned = cleanDependsOn(dependsOn);
    if (!cleaned.ok) {
      return { ok: false, status: 400, error: 'bad_request', message: cleaned.error };
    }
    newDeps = cleaned.value;
  }
  let newFiles = Array.isArray(ticket.files) ? ticket.files : [];
  if (files !== undefined) {
    const cleaned = cleanFiles(files);
    if (!cleaned.ok) {
      return { ok: false, status: 400, error: 'bad_request', message: cleaned.error };
    }
    newFiles = cleaned.value;
  }
  const { rows } = await db.query(
    'UPDATE tickets SET depends_on = $1, files = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3 RETURNING *',
    [newDeps, newFiles, ticket.id]
  );
  return { ok: true, status: 200, ticket: rows[0] };
}


// Set or clear a ticket's waiting condition without moving it
// (ticket 8e8d615a, design doc ch. 56): PATCH
// /api/tickets/:id/waiting with { waiting_on, reason }, or
// waiting_on null to clear. Authorized for the assignee, the role
// owning the current state, the PM and the Leader (see
// waitingAuthorization); Workspace visibility answers 404 first,
// exactly like every other ticket operation, so a cross-Workspace
// ticket is indistinguishable from a nonexistent one. A terminal
// ticket refuses: terminal clears waiting, it never gains one.
async function updateTicketWaiting(db, ticketId, { actorId, actorRoles, waitingOn, reason, assignedProjectId, actor }) {
  if (!actorId || !String(actorId).trim() || !Array.isArray(actorRoles)) {
    return { ok: false, status: 400, error: 'bad_request', message: 'actor_id and actor roles are required.' };
  }
  const cleaned = cleanWaiting(waitingOn, reason);
  if (!cleaned.ok) return cleaned;
  const actorIdClean = String(actorId).trim();
  return db.withTransaction(async (client) => {
    const { rows } = await client.query(
      'SELECT * FROM tickets WHERE id = $1 FOR UPDATE',
      [ticketId]
    );
    const ticket = rows[0];
    if (!ticket || !workspaces.memberRowVisibleTo(actor, ticket)) {
      return { ok: false, status: 404, error: 'ticket_not_found', message: 'Ticket not found.' };
    }
    const scope = sm.checkProjectScope(ticket, actorRoles, assignedProjectId);
    if (!scope.ok) {
      return { ok: false, status: 403, error: scope.error, message: scope.message };
    }
    const resolved = await workflows.definitionForTicket(client, ticket);
    if (resolved.missing) {
      return { ok: false, status: 500, error: 'workflow_not_found', message: 'This ticket names a workflow that no longer exists.' };
    }
    if (sm.isTerminalFor(resolved.definition, ticket.status)) {
      return { ok: false, status: 403, error: 'terminal', message: `Ticket is ${ticket.status}; a terminal ticket cannot wait on anything.` };
    }
    const roleMap = ticket.workflow_id
      ? resolved.definition.roles
      : await workflows.getRoleMap(client, ticket.project_id, ticket.workspace_id);
    const auth = await waitingAuthorization(client, ticket, {
      actorId: actorIdClean, actorRoles, actor, definition: resolved.definition, roleMap,
    });
    if (!auth.ok) return auth;
    const updated = await applyWaiting(client, ticket, cleaned.value, {
      actorId: actorIdClean, actorRole: auth.actorRole, status: ticket.status,
    });
    return { ok: true, status: 200, ticket: updated };
  });
}

module.exports = {
  SOURCES,
  getTicket,
  listTickets,
  listTransitions,
  listClaimable,
  attachNextTransitions,
  getTicketWithHistory,
  getTicketDetail,
  getTicketTransitions,
  createTicket,
  transitionTicket,
  claimTicket,
  updateTicketPlan,
  updateTicketWaiting,
  WAITING_ON_VALUES,
  WAITING_REASON_MAX_LENGTH,
  findClaimBlock,
  attachTerminalFlags,
  TERMINAL_FILTER,
};
