// Relay admin overview: full-system visibility for admin accounts.
// Design doc ch. 11 (locked). Admin sees counts and recent audit rows,
// never password hashes. Admin is an account-management role only: it
// does not bypass the workflow role checks on ticket transitions.
//
// Workspace enforcement (ticket fdc8d948, S2): ticket aggregates,
// the transition total, recent audit rows and the onboarding-sync
// section cover only Workspaces the admin belongs to (plus legacy
// rows) — no admin break-glass into a Workspace's private data
// (locked decision 3), except read-only oversight: a human admin
// session's aggregates cover every Workspace (ticket 26fed9ef,
// design doc ch. 59), matching the widened read list. Human
// admins are members of every default Workspace. The user list is account management, not Workspace data,
// and stays complete. Without an actor (internal callers, pre-S2
// tests) the overview is the full one, as before.
const { publicUser } = require('./auth');
const onboarding = require('./onboarding');
const sm = require('./stateMachine');
const workflows = require('./workflows');
const workspaces = require('./workspaces');

async function getOverview(db, actor) {
  // Database health probe: if this fails the request fails with it.
  const health = await db.query('SELECT 1 AS ok');
  if (!health.rows[0] || health.rows[0].ok !== 1) {
    throw new Error('Database health check failed.');
  }
  const users = await db.query('SELECT * FROM users ORDER BY created_at ASC, id ASC');
  // Ticket rows, not bare SQL counts: the status bars need each
  // visible ticket's pinned workflow definition to know which
  // statuses are terminal (ticket 9d47da27 — a published ticket is
  // Done, not Active). One definition lookup per distinct
  // version/workflow, as in attachTerminalFlags (server/tickets.js).
  const { rows: ticketRows } = await db.query(
    'SELECT id, status, workspace_id, workflow_id, workflow_version_id FROM tickets'
  );
  const visibleTickets = actor ? workspaces.filterVisible(actor, ticketRows) : ticketRows;
  const ticketTotalCount = visibleTickets.length;
  const byStatusMap = {};
  for (const t of visibleTickets) {
    byStatusMap[t.status] = (byStatusMap[t.status] || 0) + 1;
  }
  // The terminal status codes among the visible tickets, read off
  // their pinned definitions' is_terminal flags — never a hard-coded
  // list. The built-in definition's own terminals are always named
  // (its zero-count rows still group as Done), and 'cancelled' is
  // terminal in every workflow even when unlisted. A bare status
  // count carries no workflow, so a code terminal in one visible
  // definition groups as Done even if another workflow keeps it
  // active; per-ticket surfaces read the is_terminal flag instead.
  const terminalStatuses = new Set(['cancelled']);
  const definitions = new Map();
  function addTerminalStates(definition) {
    for (const state of (definition && definition.states) || []) {
      if (sm.isTerminalFor(definition, state.code)) terminalStatuses.add(state.code);
    }
  }
  async function definitionFor(ticket) {
    const key = ticket.workflow_version_id || ticket.workflow_id || '__builtin__';
    if (!definitions.has(key)) {
      const resolved = await workflows.definitionForTicket(db, ticket);
      const definition = resolved.missing ? null : resolved.definition;
      definitions.set(key, definition);
      addTerminalStates(definition);
    }
    return definitions.get(key);
  }
  addTerminalStates(sm.BUILTIN_DEFINITION);
  for (const t of visibleTickets) {
    const definition = await definitionFor(t);
    if (definition && sm.isTerminalFor(definition, t.status)) {
      terminalStatuses.add(t.status);
    }
  }
  let transitionTotalCount;
  let recentRows;
  if (!actor) {
    const transitionTotal = await db.query('SELECT COUNT(*) AS count FROM ticket_transitions');
    const recent = await db.query(
      'SELECT * FROM ticket_transitions ORDER BY created_at DESC, id DESC LIMIT 10'
    );
    transitionTotalCount = parseInt(transitionTotal.rows[0].count, 10);
    recentRows = recent.rows;
  } else {
    const visibleTicketIds = new Set(visibleTickets.map((t) => t.id));
    const { rows: transitionTicketRows } = await db.query('SELECT ticket_id FROM ticket_transitions');
    transitionTotalCount = transitionTicketRows.filter((r) => visibleTicketIds.has(r.ticket_id)).length;
    // Recent audit rows: fetch a generous window and keep the
    // first 10 that belong to visible tickets, so a burst of
    // activity in an invisible Workspace cannot push visible rows
    // out of the list or leak through it.
    const recent = await db.query(
      'SELECT * FROM ticket_transitions ORDER BY created_at DESC, id DESC LIMIT 200'
    );
    recentRows = recent.rows.filter((r) => visibleTicketIds.has(r.ticket_id)).slice(0, 10);
  }
  // Onboarding sync (ticket 474f772a, D4): per project, the current
  // onboarding version and the agents whose recorded version is
  // stale — agents that never re-sync are visible here, not silent.
  // Staleness is derived at read time (a recorded version that
  // differs from the current fingerprint); a NULL recorded version
  // means never recorded, which counts as never-recorded, not stale.
  // Every project is listed, even one with no recorded agents yet —
  // except, under Workspace enforcement (ticket fdc8d948, S2),
  // projects in whose Workspaces the admin holds no membership:
  // their agent sync state is Workspace data like any other.
  const projects = await db.query('SELECT * FROM projects ORDER BY name ASC, id ASC');
  const visibleProjectIds = workspaces.actorProjectIds(actor);
  const { rows: syncRows } = await db.query(
    'SELECT * FROM agent_onboarding_sync ORDER BY project_id ASC, user_id ASC, role ASC'
  );
  const usersById = new Map(users.rows.map((u) => [u.id, u]));
  const rowsByProject = new Map();
  for (const row of syncRows) {
    if (!rowsByProject.has(row.project_id)) rowsByProject.set(row.project_id, []);
    rowsByProject.get(row.project_id).push(row);
  }
  const onboardingSync = { projects: [] };
  for (const project of projects.rows) {
    if (visibleProjectIds && !visibleProjectIds.has(project.id)) continue;
    const rows = rowsByProject.get(project.id) || [];
    const current = await onboarding.computeOnboardingVersion(db, project.id);
    const version = current.ok ? current.version : null;
    const agents = rows.map((row) => {
      const user = usersById.get(row.user_id);
      return {
        user_id: row.user_id,
        username: user ? user.username : null,
        role: row.role,
        synced_version: row.synced_version,
        synced_at: row.synced_at,
        stale: row.synced_version !== null && row.synced_version !== undefined && version !== null && row.synced_version !== version,
      };
    });
    onboardingSync.projects.push({
      project: { id: project.id, name: project.name },
      version,
      stale: agents.filter((a) => a.stale),
      counts: {
        total: agents.length,
        stale: agents.filter((a) => a.stale).length,
        current: agents.filter((a) => a.synced_version !== null && a.synced_version !== undefined && a.synced_version === version).length,
        never_recorded: agents.filter((a) => a.synced_version === null || a.synced_version === undefined).length,
      },
    });
  }
  return {
    users: {
      count: users.rows.length,
      list: users.rows.map(publicUser),
    },
    tickets: {
      total: ticketTotalCount,
      byStatus: byStatusMap,
      terminalStatuses: [...terminalStatuses].sort(),
    },
    transitions: {
      total: transitionTotalCount,
      recent: recentRows,
    },
    onboarding_sync: onboardingSync,
    db: { ok: true },
  };
}

module.exports = { getOverview, assignUserProject };

// Assign an agent account to one project (Agent assignment), or clear
// the assignment (projectId null or blank) so the account sees all
// projects again. The caller must hold the admin role — the /api/admin
// routes enforce that; this service only checks that the user and the
// project exist. The user row is locked for the check-then-update so two
// assignments cannot race. Returns the public user (no password hash).
async function assignUserProject(db, userId, projectId) {
  if (!userId || !String(userId).trim()) {
    return { ok: false, status: 400, error: 'bad_request', message: 'user_id is required.' };
  }
  const target = projectId === undefined || projectId === null || !String(projectId).trim()
    ? null
    : String(projectId).trim();

  return db.withTransaction(async (client) => {
    const { rows } = await client.query(
      'SELECT * FROM users WHERE id = $1 FOR UPDATE',
      [String(userId).trim()]
    );
    const user = rows[0];
    if (!user) {
      return { ok: false, status: 404, error: 'user_not_found', message: 'User not found.' };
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
    const { rows: updatedRows } = await client.query(
      `UPDATE users SET project_id = $1, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2 RETURNING *`,
      [target, user.id]
    );
    return { ok: true, status: 200, user: publicUser(updatedRows[0]) };
  });
}
