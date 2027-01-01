// Relay ticket service unit tests (no live database needed).
// Run: node server/tickets.test.js
// The service is tested against an in-memory FakeDb implementing the same
// { query, withTransaction } interface as server/database.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const tickets = require('./tickets.js');
const onboarding = require('./onboarding.js');
const workflows = require('./workflows.js');
const workspaces = require('./workspaces.js');
const sm = require('./stateMachine.js');
const examples = require('./workflowExamples.js');

let passed = 0;
function ok(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((err) => { console.error(`  ✗ ${name}\n    ${err.message}`); process.exitCode = 1; });
}

// In-memory stand-in for the pg pool: understands exactly the SQL statements
// the ticket service issues, nothing else.
class FakeDb {
  constructor() {
    this.tickets = [];
    this.transitions = [];
    this.workflows = [];
    this.documents = [];
    this.tasks = [];
    this.categories = [
      { id: 'cat-proto', name: 'Prototype', created_by: 'system', created_at: '2026-11-12T00:00:00.000Z' },
      { id: 'cat-undef', name: 'Undefined', created_by: 'system', created_at: '2026-11-12T00:00:01.000Z' },
    ];
    this.projects = [
      { id: 'proj-1', name: 'WebTracker', description: 'Goal, scope, acceptance.', type: 'external', workflow_id: null },
      { id: 'proj-2', name: 'Drydock', description: 'Goal, scope, acceptance.', type: 'external', workflow_id: null },
    ];
    this.syncRows = [];
    this.users = [];
    this.workspaces = [];
    this.workspaceMembers = [];
    this.workspaceRoleAssignments = [];
    this.workflowVersions = [];
    this.workspacePins = [];
    this.seq = 0;
  }

  // Seed a Workspace (ticket fdc8d948, S2): default unless told
  // otherwise. Memberships and role assignments are seeded directly
  // into workspaceMembers / workspaceRoleAssignments by the S2
  // isolation tests, which build actor contexts by hand.
  seedWorkspace({ id, project_id = 'proj-1', is_default = true, name = 'Default' } = {}) {
    const row = {
      id: id || `ws-${++this.seq}`,
      project_id,
      name,
      is_default,
      created_by: 'system',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this.workspaces.push(row);
    return row;
  }

  // Seed a document for the Implement-link tests (ticket b14207c5):
  // only id, category, project and the link matter to createTicket.
  // parent_document_id marks a build plan (ticket f3642631): the
  // plan's parent prototype is the document the link belongs on.
  seedDocument({ id, category_id = 'cat-proto', project_id = 'proj-1', implementation_ticket_id = null, parent_document_id = null, workspace_id = null }) {
    const row = {
      id: id || `doc-${++this.seq}`,
      category_id,
      project_id,
      implementation_ticket_id,
      parent_document_id,
      workspace_id,
      title: 'Seed prototype',
      content: '',
      source: 'manual',
      created_by: 'pm-1',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this.documents.push(row);
    return row;
  }

  // Seed a ticket with a chosen status (for a linked implementation
  // ticket): only id and status matter to the duplicate check.
  // depends_on / files default to empty (ticket d9f355b4): a seeded
  // ticket carries no plan unless the test says so.
  seedTicket({ id, title = 'Seed ticket', status = 'requirement', depends_on = [], files = [], workflow_id = null, workflow_version_id = null, project_id = null, workspace_id = null, assignee_id = null, developer_id = null, waiting_on = null, waiting_reason = null, waiting_since = null }) {
    const row = {
      id: id || `ticket-${++this.seq}`,
      title,
      source: 'project',
      status,
      creator_id: 'pm-1',
      assignee_id,
      developer_id,
      description: 'Goal, scope, acceptance.',
      project_id,
      workflow_id,
      workflow_version_id,
      workspace_id,
      depends_on: [...depends_on],
      files: [...files],
      waiting_on,
      waiting_reason,
      waiting_since,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this.tickets.push(row);
    return row;
  }

  // Seed a Task for the closure-guard and count tests (ticket
  // 0ae37c3b): only id, ticket, title, status and order matter to the
  // guard query and the counts aggregate.
  seedTask({ id, ticket_id, title = 'Seed task', status = 'Pending', sort_order = 0 }) {
    const row = {
      id: id || `task-${++this.seq}`,
      ticket_id,
      title,
      status,
      sort_order,
      created_by: 'leader-1',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this.tasks.push(row);
    return row;
  }

  // Seed a project workflow (design doc ch. 19): roles start from the
  // built-in map, with `overrides` applied per state. The row carries
  // the built-in definition, and the project chooses it as its
  // workflow — there is no default workflow anymore.
  seedActiveWorkflow(projectId, overrides = {}) {
    const roles = JSON.parse(JSON.stringify(workflows.BUILTIN_WORKFLOW_ROLES));
    for (const [status, entry] of Object.entries(overrides)) {
      roles[status] = { ...roles[status], ...entry };
    }
    const row = {
      id: `wf-${++this.seq}`,
      project_id: projectId,
      name: 'Custom',
      roles,
      states: sm.BUILTIN_STATES,
      transitions: sm.BUILTIN_DEFINITION.transitions,
      created_by: 'pm-1',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this.workflows.push(row);
    const project = this.projects.find((p) => p.id === projectId);
    if (project) project.workflow_id = row.id;
    return row;
  }

  // Seed a workflow from one of the example definitions (ch. 15).
  seedCustomWorkflow(example, projectId) {
    const row = {
      id: `wf-${++this.seq}`,
      project_id: projectId || null,
      name: example.name,
      roles: JSON.parse(JSON.stringify(example.roles)),
      states: JSON.parse(JSON.stringify(example.states)),
      transitions: JSON.parse(JSON.stringify(example.transitions)),
      created_by: 'pm-1',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this.workflows.push(row);
    return row;
  }

  _norm(sql) {
    return sql.replace(/\s+/g, ' ').trim();
  }

  async query(text, params = []) {
    const sql = this._norm(text);

    if (sql === 'SELECT * FROM documents WHERE id = $1') {
      const d = this.documents.find((x) => x.id === params[0]);
      return { rows: d ? [{ ...d }] : [] };
    }
    if (sql === 'SELECT * FROM document_categories WHERE id = $1') {
      const c = this.categories.find((x) => x.id === params[0]);
      return { rows: c ? [{ ...c }] : [] };
    }
    if (sql.startsWith('UPDATE documents SET implementation_ticket_id')) {
      const d = this.documents.find((x) => x.id === params[1]);
      if (!d) return { rows: [] };
      d.implementation_ticket_id = params[0];
      d.updated_at = new Date().toISOString();
      return { rows: [{ ...d }] };
    }
    if (sql.startsWith('SELECT ticket_id, COUNT(*)')) {
      // Task counts aggregate (ticket 0ae37c3b): one query for every
      // ticket, grouped by ticket — the list never fires one query
      // per ticket.
      const byTicket = new Map();
      for (const t of this.tasks) {
        const c = byTicket.get(t.ticket_id) || { ticket_id: t.ticket_id, task_total: 0, task_completed: 0 };
        c.task_total += 1;
        if (t.status === 'Completed') c.task_completed += 1;
        byTicket.set(t.ticket_id, c);
      }
      return { rows: [...byTicket.values()] };
    }
    if (sql.startsWith('SELECT id, title FROM tasks')) {
      // Closure guard (ticket 0ae37c3b): the open Tasks of one
      // ticket, in list order.
      const rows = this.tasks
        .filter((t) => t.ticket_id === params[0] && t.status !== params[1])
        .sort((a, b) => a.sort_order - b.sort_order
          || (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0)
          || (a.id < b.id ? -1 : 1));
      return { rows: rows.map((t) => ({ id: t.id, title: t.title })) };
    }
    if (/^SELECT \* FROM tickets WHERE id = \$1/.test(sql)) {
      const t = this.tickets.find((x) => x.id === params[0]);
      return { rows: t ? [{ ...t }] : [] };
    }
    if (sql.startsWith('SELECT * FROM tickets WHERE id = ANY($1)')) {
      // Dependency statuses (ticket d9f355b4): one query for every
      // dependency id, so the claim check never fires one query per
      // dependency.
      return { rows: this.tickets.filter((t) => params[0].includes(t.id)).map((t) => ({ ...t })) };
    }
    if (sql.startsWith('SELECT * FROM tickets WHERE status = ANY($1)')) {
      let rows = this.tickets.filter((t) => params[0].includes(t.status));
      if (sql.includes('AND project_id IS NULL')) {
        rows = rows.filter((t) => !t.project_id);
      } else if (sql.includes('AND project_id = $2')) {
        rows = rows.filter((t) => t.project_id === params[1]);
      }
      return { rows: rows.map((t) => ({ ...t })) };
    }
    if (sql.startsWith('SELECT * FROM tickets WHERE project_id = $1')) {
      return { rows: this.tickets.filter((t) => t.project_id === params[0]).map((t) => ({ ...t })) };
    }
    if (sql.startsWith('SELECT * FROM tickets WHERE project_id IS NULL')) {
      return { rows: this.tickets.filter((t) => !t.project_id).map((t) => ({ ...t })) };
    }
    if (/^SELECT \* FROM projects WHERE id = \$1/.test(sql)) {
      const p = this.projects.find((x) => x.id === params[0]);
      return { rows: p ? [{ ...p }] : [] };
    }
    if (sql === 'SELECT * FROM tickets ORDER BY created_at ASC, id ASC') {
      return { rows: this.tickets.map((t) => ({ ...t })) };
    }
    if (sql.startsWith('INSERT INTO tickets')) {
      const t = {
        id: `test-ticket-${++this.seq}`,
        title: params[0],
        source: params[1],
        status: params[2],
        creator_id: params[3],
        assignee_id: null,
        developer_id: null,
        description: params[4],
        project_id: params[5] === undefined ? null : params[5],
        workflow_id: params[6] === undefined ? null : params[6],
        depends_on: params[7] === undefined ? [] : params[7],
        files: params[8] === undefined ? [] : params[8],
        workspace_id: params[9] === undefined ? null : params[9],
        workflow_version_id: params[10] === undefined ? null : params[10],
        handoff_from_ticket_id: params[11] === undefined ? null : params[11],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      this.tickets.push(t);
      return { rows: [{ ...t }] };
    }
    if (sql.startsWith('UPDATE tickets SET depends_on')) {
      // Plan update (ticket d9f355b4): depends_on and files, in that
      // order; a field left out keeps its value (the service passes
      // the current value through).
      const t = this.tickets.find((x) => x.id === params[2]);
      if (!t) return { rows: [] };
      t.depends_on = params[0];
      t.files = params[1];
      t.updated_at = new Date().toISOString();
      return { rows: [{ ...t }] };
    }
    if (sql.startsWith('UPDATE tickets SET waiting_on')) {
      // Waiting condition (ticket 8e8d615a): waiting_on, reason,
      // since, in that order; NULLs clear all three.
      const t = this.tickets.find((x) => x.id === params[3]);
      if (!t) return { rows: [] };
      t.waiting_on = params[0];
      t.waiting_reason = params[1];
      t.waiting_since = params[2];
      t.updated_at = new Date().toISOString();
      return { rows: [{ ...t }] };
    }
    if (sql.startsWith('UPDATE tickets SET status')) {
      const t = this.tickets.find((x) => x.id === params[3]);
      if (!t) return { rows: [] };
      t.status = params[0];
      t.assignee_id = params[1];
      t.developer_id = params[2];
      t.updated_at = new Date().toISOString();
      return { rows: [{ ...t }] };
    }
    if (sql.startsWith('UPDATE tickets SET assignee_id')) {
      // Claim in place (ticket c1ff08e3): conditional on the ticket
      // still having no owner, so a concurrent claim loses.
      // Developer recording (ticket b6fdf0c2): the claim UPDATE sets
      // developer_id = $1 on development-state claims of the Default
      // definition; other claims leave it alone.
      const t = this.tickets.find((x) => x.id === params[1] && !x.assignee_id);
      if (!t) return { rows: [] };
      t.assignee_id = params[0];
      if (sql.includes('developer_id = $1')) t.developer_id = params[0];
      t.updated_at = new Date().toISOString();
      return { rows: [{ ...t }] };
    }
    if (sql.startsWith('INSERT INTO ticket_transitions')) {
      // Creation variant carries NULL from_status and the workflow's
      // start state as to_status (a parameter now, not a fixed
      // 'requirement'). Parameter order: ticket, actor, role, [from,
      // to,] reason, handoff, artifacts.
      const isCreation = sql.includes("VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, 'applied')");
      const tr = {
        id: `test-transition-${++this.seq}`,
        ticket_id: params[0],
        actor_id: params[1],
        actor_role: params[2],
        from_status: isCreation ? null : params[3],
        to_status: isCreation ? params[3] : params[4],
        reason: isCreation ? params[4] : params[5],
        handoff: isCreation ? params[5] : params[6],
        artifacts: JSON.parse(isCreation ? params[6] : params[7]),
        result: sql.includes("'rejected'") ? 'rejected'
          : sql.includes("'waiting'") ? 'waiting' : 'applied',
        created_at: new Date().toISOString(),
      };
      this.transitions.push(tr);
      return { rows: [{ ...tr }] };
    }
    if (sql.startsWith('SELECT * FROM ticket_transitions WHERE ticket_id')) {
      return { rows: this.transitions.filter((tr) => tr.ticket_id === params[0]).map((tr) => ({ ...tr })) };
    }
    // Workflow role maps (design doc ch. 19): getRoleMap reads the
    // project's chosen workflow via the project row, or the built-in
    // map when the project has chosen none. The project query above
    // and the definition lookup below are the two queries it issues.
    // Definition lookups for a ticket's own workflow (ch. 15).
    if (/^SELECT \* FROM workflows WHERE id = ANY\(\$1\)/.test(sql)) {
      // Terminal-state lookup (ticket 491ccf87): one query for every
      // distinct workflow the dependencies follow.
      const rows = this.workflows.filter((x) => params[0].includes(x.id));
      return { rows: rows.map((w) => ({ ...w })) };
    }
    if (/^SELECT \* FROM workflows WHERE id = \$1/.test(sql)) {
      const w = this.workflows.find((x) => x.id === params[0]);
      return { rows: w ? [{ ...w }] : [] };
    }
    // Onboarding sync state (ticket 474f772a): one row per
    // (project, agent, role); the upsert records the version the
    // agent last reported.
    if (sql.startsWith('SELECT * FROM agent_onboarding_sync WHERE project_id = $1')) {
      const row = this.syncRows.find(
        (r) => r.project_id === params[0] && r.user_id === params[1] && r.role === params[2]
      );
      return { rows: row ? [{ ...row }] : [] };
    }
    if (sql.startsWith('INSERT INTO agent_onboarding_sync')) {
      const now = new Date().toISOString();
      let row = this.syncRows.find(
        (r) => r.project_id === params[0] && r.user_id === params[1] && r.role === params[2]
      );
      if (row) {
        row.synced_version = params[3];
        row.synced_at = now;
        row.updated_at = now;
      } else {
        row = {
          project_id: params[0],
          user_id: params[1],
          role: params[2],
          synced_version: params[3],
          synced_at: now,
          created_at: now,
          updated_at: now,
        };
        this.syncRows.push(row);
      }
      return { rows: [{ ...row }] };
    }
    // Workspace lookups (ticket fdc8d948, S2): creation resolution
    // and the scoped-role gate's provisioned check.
    if (sql.startsWith('SELECT * FROM workspaces WHERE project_id = $1 AND is_default')) {
      const w = this.workspaces.find((x) => x.project_id === params[0] && x.is_default);
      return { rows: w ? [{ ...w }] : [] };
    }
    if (sql.startsWith('SELECT * FROM workspaces WHERE id = $1')) {
      const w = this.workspaces.find((x) => x.id === params[0]);
      return { rows: w ? [{ ...w }] : [] };
    }
    if (sql.startsWith('SELECT role FROM workspace_role_assignments WHERE workspace_id = $1')) {
      const rows = this.workspaceRoleAssignments
        .filter((a) => a.workspace_id === params[0] && a.workflow_id === params[1])
        .slice(0, 1)
        .map((a) => ({ role: a.role }));
      return { rows };
    }

    // S3 (ticket 0dec4b81): included workflows, published versions,
    // Workspace pins, member users.
    if (sql.startsWith('SELECT wf.* FROM workflows wf JOIN projects p')) {
      const p = this.projects.find((x) => x.id === params[0]);
      if (!p) return { rows: [] };
      const rows = this.workflows.filter((w) => w.project_id === p.id || w.id === p.workflow_id);
      return { rows: rows.map((w) => ({ ...w })) };
    }
    if (sql.startsWith('INSERT INTO workflow_versions')) {
      const row = {
        id: `wv-${++this.seq}`, workflow_id: params[0], version: params[1],
        definition: JSON.parse(params[2]), published_at: new Date().toISOString(), published_by: params[3],
      };
      this.workflowVersions.push(row);
      return { rows: [{ ...row }] };
    }
    if (sql.startsWith('SELECT * FROM workflow_versions WHERE workflow_id = $1 ORDER BY version DESC')) {
      const rows = this.workflowVersions.filter((v) => v.workflow_id === params[0])
        .sort((a, b) => b.version - a.version);
      return { rows: rows.slice(0, 1).map((r) => ({ ...r })) };
    }
    if (sql.startsWith('SELECT * FROM workflow_versions WHERE workflow_id = $1 ORDER BY version ASC')) {
      const rows = this.workflowVersions.filter((v) => v.workflow_id === params[0])
        .sort((a, b) => a.version - b.version);
      return { rows: rows.map((r) => ({ ...r })) };
    }
    if (sql.startsWith('SELECT * FROM workflow_versions WHERE id = ANY($1)')) {
      return { rows: this.workflowVersions.filter((v) => params[0].includes(v.id)).map((r) => ({ ...r })) };
    }
    if (sql.startsWith('SELECT * FROM workflow_versions WHERE id = $1')) {
      const v = this.workflowVersions.find((x) => x.id === params[0]);
      return { rows: v ? [{ ...v }] : [] };
    }
    if (sql.startsWith('INSERT INTO workspace_workflow_pins')) {
      const existing = this.workspacePins.find(
        (p) => p.workspace_id === params[0] && p.workflow_id === params[1]
      );
      if (existing) {
        if (sql.includes('DO UPDATE')) {
          existing.workflow_version_id = params[2];
          existing.updated_at = new Date().toISOString();
          return { rows: [{ ...existing }] };
        }
        return { rows: [] };
      }
      const row = {
        workspace_id: params[0], workflow_id: params[1], workflow_version_id: params[2],
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      };
      this.workspacePins.push(row);
      return { rows: [{ ...row }] };
    }
    if (sql.startsWith('SELECT * FROM workspace_workflow_pins WHERE workspace_id = $1 AND workflow_id = $2')) {
      const pin = this.workspacePins.find(
        (p) => p.workspace_id === params[0] && p.workflow_id === params[1]
      );
      return { rows: pin ? [{ ...pin }] : [] };
    }
    if (sql.startsWith('SELECT * FROM workspace_workflow_pins WHERE workspace_id = $1')) {
      return { rows: this.workspacePins.filter((p) => p.workspace_id === params[0]).map((r) => ({ ...r })) };
    }
    if (sql.startsWith('SELECT * FROM workspaces WHERE project_id = $1')) {
      return { rows: this.workspaces.filter((w) => w.project_id === params[0]).map((w) => ({ ...w })) };
    }
    if (sql.startsWith('SELECT u.* FROM users u JOIN workspace_members m')) {
      const ids = this.workspaceMembers.filter((m) => m.workspace_id === params[0]).map((m) => m.user_id);
      return { rows: this.users.filter((u) => ids.includes(u.id)).map((u) => ({ ...u })) };
    }

    if (sql.startsWith('SELECT * FROM workspace_role_assignments WHERE workspace_id = $1 AND workflow_id = $2 AND role = $3')) {
      return { rows: this.workspaceRoleAssignments.filter(
        (a) => a.workspace_id === params[0] && a.workflow_id === params[1] && a.role === params[2]
      ).map((a) => ({ ...a })) };
    }
    if (sql.startsWith('SELECT * FROM workspace_role_assignments WHERE workspace_id = $1 AND workflow_id = $2')) {
      return { rows: this.workspaceRoleAssignments.filter(
        (a) => a.workspace_id === params[0] && a.workflow_id === params[1]
      ).map((a) => ({ ...a })) };
    }
    if (sql.startsWith('SELECT * FROM workspace_role_assignments WHERE workspace_id = $1')) {
      return { rows: this.workspaceRoleAssignments.filter(
        (a) => a.workspace_id === params[0]
      ).map((a) => ({ ...a })) };
    }
    throw new Error(`FakeDb: unhandled query: ${sql}`);
  }

  async withTransaction(fn) {
    const snap = JSON.stringify({ tickets: this.tickets, transitions: this.transitions, documents: this.documents, tasks: this.tasks, syncRows: this.syncRows, workspaces: this.workspaces, workspaceMembers: this.workspaceMembers, workspaceRoleAssignments: this.workspaceRoleAssignments, workflowVersions: this.workflowVersions, workspacePins: this.workspacePins });
    try {
      return await fn(this);
    } catch (err) {
      const restored = JSON.parse(snap);
      this.tickets = restored.tickets;
      this.transitions = restored.transitions;
      this.documents = restored.documents;
      this.tasks = restored.tasks;
      this.syncRows = restored.syncRows;
      this.workspaces = restored.workspaces;
      this.workspaceMembers = restored.workspaceMembers;
      this.workspaceRoleAssignments = restored.workspaceRoleAssignments;
      this.workflowVersions = restored.workflowVersions;
      this.workspacePins = restored.workspacePins;
      throw err;
    }
  }
}

async function driveToDelivered(db, ticketId) {
  // Appendix B shaped flow: clarification loop + one review rejection.
  // The two trial handoffs (decomposing -> pending_dev, in_dev ->
  // pending_review) carry handoff notes, as the server now requires.
  const steps = [
    ['leader-1', 'leader', 'decomposing', 'start decomposing', ''],
    ['leader-1', 'leader', 'needs_clarification', 'acceptance metric undefined', ''],
    ['pm-1', 'pm', 'decomposing', 'metric defined: p95 < 200ms', ''],
    ['leader-1', 'leader', 'pending_dev', 'split into 3 dev tasks', 'Work list: 1) search index 2) filters 3) pagination; acceptance: p95 < 200ms'],
    ['dev-1', 'engineer', 'in_dev', '', ''],
    ['dev-1', 'engineer', 'pending_review', 'change notes + self-test pass', 'Changed: search index + filters; tests: unit 12 pass, manual smoke pass'],
    ['rev-2', 'reviewer', 'in_review', '', ''],
    ['rev-2', 'reviewer', 'in_dev', 'fix the null check', ''],
    ['dev-1', 'engineer', 'pending_review', 'fixed, re-requesting review', 'Fixed the null check; re-ran unit tests, 12 pass'],
    ['rev-2', 'reviewer', 'in_review', '', ''],
    ['rev-2', 'reviewer', 'pending_test', 'looks good', ''],
    ['qa-1', 'tester', 'in_test', '', ''],
    ['qa-1', 'tester', 'pending_deploy', 'all tests pass', ''],
    ['ops-1', 'deployer', 'deploying', '', ''],
    ['ops-1', 'deployer', 'delivered', 'v1.2.0 verified in prod', ''],
  ];
  for (const [actorId, actorRole, to, reason, handoff] of steps) {
    const res = await tickets.transitionTicket(db, ticketId, { actorId, actorRoles: [actorRole], toStatus: to, reason, handoff });
    assert.equal(res.ok, true, `step to ${to} as ${actorRole} failed: ${res.message || ''}`);
  }
}

// A small custom flow with a return (ticket b6fdf0c2): requirement
// -> doing -> checking -> delivered, with checking -> doing as a
// return. Custom flows have no developer role, so returns hand off
// unassigned and pickups never record a developer.
const REVIEW_FLOW = {
  name: 'Review flow',
  states: [
    { code: 'requirement', label: 'Requirement', sort_order: 0, is_start: true, is_terminal: false },
    { code: 'doing', label: 'Doing', sort_order: 1, is_start: false, is_terminal: false },
    { code: 'checking', label: 'Checking', sort_order: 2, is_start: false, is_terminal: false },
    { code: 'delivered', label: 'Delivered', sort_order: 3, is_start: false, is_terminal: true },
  ],
  transitions: [
    { from: 'requirement', to: 'doing', role: 'worker', requiresReason: false, requiresHandoff: false, kind: 'forward', selfCheck: false },
    { from: 'doing', to: 'checking', role: 'worker', requiresReason: false, requiresHandoff: false, kind: 'forward', selfCheck: false },
    { from: 'checking', to: 'doing', role: 'worker', requiresReason: true, requiresHandoff: false, kind: 'return', selfCheck: false },
    { from: 'checking', to: 'delivered', role: 'worker', requiresReason: false, requiresHandoff: false, kind: 'pickup', selfCheck: false },
  ],
  roles: {
    requirement: { role: 'planner', responsibilities: 'Describe the work.' },
    doing: { role: 'worker', responsibilities: 'Do the work.' },
    checking: { role: 'worker', responsibilities: 'Check the work.' },
    delivered: { role: null, responsibilities: 'Terminal state.' },
  },
};

// Creation requires a project since ticket c9765876. Tests whose
// subject is not creation itself file into proj-1 (seeding its
// built-in-shaped workflow once) through this helper; tests that
// pass an actor, a project, or a Workspace go through untouched so
// the real guard is what they exercise. Legacy-unscoped tickets
// are seeded with db.seedTicket, never created.
async function createTicket(db, args) {
  if (!args.projectId && !args.workspaceId && !args.actor) {
    const project = db.projects.find((p) => p.id === 'proj-1');
    if (project && !project.workflow_id) db.seedActiveWorkflow('proj-1');
    args = { ...args, projectId: 'proj-1' };
  }
  return tickets.createTicket(db, args);
}

async function main() {
  console.log('Relay ticket service tests:');

  await ok('PM creates a ticket; creation is audited', async () => {
    const db = new FakeDb();
    const res = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'],
      title: 'Add ticket search', description: 'Goal, scope and acceptance criteria.',
      source: 'project',
    });
    assert.equal(res.ok, true);
    assert.equal(res.ticket.status, 'requirement');
    assert.equal(res.ticket.creator_id, 'pm-1');
    const history = await tickets.listTransitions(db, res.ticket.id);
    assert.equal(history.length, 1);
    assert.equal(history[0].from_status, null);
    assert.equal(history[0].to_status, 'requirement');
    assert.equal(history[0].result, 'applied');
  });

  await ok('createTicket with document_id links the prototype to the new ticket (ticket b14207c5)', async () => {
    const db = new FakeDb();
    db.seedActiveWorkflow('proj-1');
    const doc = db.seedDocument({});
    const res = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'],
      title: 'Implement Prototype: Seed prototype', description: 'Goal, scope and acceptance criteria.',
      source: 'project', projectId: 'proj-1', documentId: doc.id,
    });
    assert.equal(res.ok, true);
    const stored = db.documents.find((d) => d.id === doc.id);
    assert.equal(stored.implementation_ticket_id, res.ticket.id);
  });

  await ok('createTicket with document_id: duplicate implementation is 409, delivered or in progress (ticket b14207c5)', async () => {
    const db = new FakeDb();
    db.seedActiveWorkflow('proj-1');
    const doing = db.seedTicket({ status: 'in_dev' });
    const docDoing = db.seedDocument({ implementation_ticket_id: doing.id });
    const again = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'],
      title: 'Implement Prototype: Seed prototype', description: 'Goal, scope and acceptance criteria.',
      source: 'project', projectId: 'proj-1', documentId: docDoing.id,
    });
    assert.equal(again.ok, false);
    assert.equal(again.status, 409);
    assert.equal(again.error, 'duplicate_implementation');
    assert.ok(again.message.includes(doing.id));
    const done = db.seedTicket({ status: 'delivered' });
    const docDone = db.seedDocument({ implementation_ticket_id: done.id });
    const againDone = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'],
      title: 'Implement Prototype: Seed prototype', description: 'Goal, scope and acceptance criteria.',
      source: 'project', projectId: 'proj-1', documentId: docDone.id,
    });
    assert.equal(againDone.status, 409);
    assert.equal(againDone.error, 'duplicate_implementation');
    assert.equal((await tickets.listTickets(db, null)).length, 2);
  });

  await ok('createTicket with document_id: a cancelled link is dead, a fresh implementation may replace it (ticket b14207c5)', async () => {
    const db = new FakeDb();
    db.seedActiveWorkflow('proj-1');
    const dead = db.seedTicket({ status: 'cancelled' });
    const doc = db.seedDocument({ implementation_ticket_id: dead.id });
    const res = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'],
      title: 'Implement Prototype: Seed prototype', description: 'Goal, scope and acceptance criteria.',
      source: 'project', projectId: 'proj-1', documentId: doc.id,
    });
    assert.equal(res.ok, true);
    const stored = db.documents.find((d) => d.id === doc.id);
    assert.equal(stored.implementation_ticket_id, res.ticket.id);
  });

  await ok('createTicket with a plan document_id links the parent prototype, not the plan (ticket f3642631)', async () => {
    const db = new FakeDb();
    db.seedActiveWorkflow('proj-1');
    const proto = db.seedDocument({ id: 'doc-proto' });
    const plan = db.seedDocument({ id: 'doc-plan', parent_document_id: 'doc-proto' });
    const res = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'],
      title: 'Implement Prototype: Seed prototype', description: 'Goal, scope and acceptance criteria.',
      source: 'project', projectId: 'proj-1', documentId: plan.id,
    });
    assert.equal(res.ok, true);
    const storedProto = db.documents.find((d) => d.id === proto.id);
    assert.equal(storedProto.implementation_ticket_id, res.ticket.id);
    const storedPlan = db.documents.find((d) => d.id === plan.id);
    assert.equal(storedPlan.implementation_ticket_id, null);
  });

  await ok('createTicket via a plan: a second Implement via the plan or the prototype is 409 (ticket f3642631)', async () => {
    const db = new FakeDb();
    db.seedActiveWorkflow('proj-1');
    const proto = db.seedDocument({ id: 'doc-proto' });
    const plan = db.seedDocument({ id: 'doc-plan', parent_document_id: 'doc-proto' });
    const base = {
      actorId: 'pm-1', actorRoles: ['pm'],
      title: 'Implement Prototype: Seed prototype', description: 'Goal, scope and acceptance criteria.',
      source: 'project', projectId: 'proj-1',
    };
    const first = await createTicket(db, { ...base, documentId: plan.id });
    assert.equal(first.ok, true);
    const viaPlan = await createTicket(db, { ...base, documentId: plan.id });
    assert.equal(viaPlan.status, 409);
    assert.equal(viaPlan.error, 'duplicate_implementation');
    assert.ok(viaPlan.message.includes(first.ticket.id));
    const viaProto = await createTicket(db, { ...base, documentId: proto.id });
    assert.equal(viaProto.status, 409);
    assert.equal(viaProto.error, 'duplicate_implementation');
    assert.equal((await tickets.listTickets(db, null)).length, 1);
  });

  await ok('createTicket via a plan: a cancelled link on the parent may be replaced (ticket f3642631)', async () => {
    const db = new FakeDb();
    db.seedActiveWorkflow('proj-1');
    const dead = db.seedTicket({ status: 'cancelled' });
    const proto = db.seedDocument({ id: 'doc-proto', implementation_ticket_id: dead.id });
    const plan = db.seedDocument({ id: 'doc-plan', parent_document_id: 'doc-proto' });
    const res = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'],
      title: 'Implement Prototype: Seed prototype', description: 'Goal, scope and acceptance criteria.',
      source: 'project', projectId: 'proj-1', documentId: plan.id,
    });
    assert.equal(res.ok, true);
    const storedProto = db.documents.find((d) => d.id === proto.id);
    assert.equal(storedProto.implementation_ticket_id, res.ticket.id);
    const storedPlan = db.documents.find((d) => d.id === plan.id);
    assert.equal(storedPlan.implementation_ticket_id, null);
  });

  await ok('createTicket via a plan: a missing parent prototype is 400 (ticket f3642631)', async () => {
    const db = new FakeDb();
    db.seedActiveWorkflow('proj-1');
    const plan = db.seedDocument({ id: 'doc-plan', parent_document_id: 'doc-gone' });
    const res = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'],
      title: 'Implement Prototype: Seed prototype', description: 'Goal, scope and acceptance criteria.',
      source: 'project', projectId: 'proj-1', documentId: plan.id,
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
    assert.equal(res.error, 'unknown_document');
    assert.equal((await tickets.listTickets(db, null)).length, 0);
  });

  await ok('createTicket with document_id: unknown document, non-Prototype and project mismatch are 400 (ticket b14207c5)', async () => {
    const db = new FakeDb();
    db.seedActiveWorkflow('proj-1');
    const base = {
      actorId: 'pm-1', actorRoles: ['pm'],
      title: 'Implement Prototype: Seed prototype', description: 'Goal, scope and acceptance criteria.',
      source: 'project', projectId: 'proj-1',
    };
    const unknown = await createTicket(db, { ...base, documentId: 'doc-nope' });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.error, 'unknown_document');
    const plain = db.seedDocument({ category_id: 'cat-undef' });
    const notProto = await createTicket(db, { ...base, documentId: plain.id });
    assert.equal(notProto.status, 400);
    assert.equal(notProto.error, 'not_a_prototype');
    const otherProject = db.seedDocument({ project_id: 'proj-2' });
    const mismatch = await createTicket(db, { ...base, documentId: otherProject.id });
    assert.equal(mismatch.status, 400);
    assert.equal(mismatch.error, 'document_project_mismatch');
    assert.equal((await tickets.listTickets(db, null)).length, 0);
  });

  await ok('only the PM may create; bad input is rejected without a ticket', async () => {
    const db = new FakeDb();
    const notPm = await createTicket(db, {
      actorId: 'dev-1', actorRoles: ['engineer'], title: 'x', description: 'y',
    });
    assert.equal(notPm.ok, false);
    assert.equal(notPm.status, 403);
    assert.equal(notPm.error, 'wrong_role');
    const noTitle = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: '  ', description: 'y',
    });
    assert.equal(noTitle.status, 400);
    const badSource = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 'x', description: 'y', source: 'email',
    });
    assert.equal(badSource.status, 400);
    assert.equal((await tickets.listTickets(db, null)).length, 0);
  });

  await ok('guest is read-only: no create, no transition, reads work, queue is empty', async () => {
    const db = new FakeDb();
    // Create is PM only.
    const notPm = await createTicket(db, {
      actorId: 'guest-1', actorRoles: ['guest'], title: 'x', description: 'y',
    });
    assert.equal(notPm.ok, false);
    assert.equal(notPm.status, 403);
    assert.equal(notPm.error, 'wrong_role');
    // A ticket driven to pending_dev by the real roles.
    const pm = { actorId: 'pm-1', actorRoles: ['pm'] };
    const made = await createTicket(db, { ...pm, title: 't', description: 'd' });
    assert.equal(made.ok, true);
    const id = made.ticket.id;
    await tickets.transitionTicket(db, id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'decomposing', reason: '' });
    await tickets.transitionTicket(db, id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'pending_dev', reason: 'done', handoff: 'work list' });
    // The guest may not pick it up: wrong_role, and no history row is
    // written for the refusal (ticket a0767724).
    const pickup = await tickets.transitionTicket(db, id, {
      actorId: 'guest-1', actorRoles: ['guest'], toStatus: 'in_dev', reason: '',
    });
    assert.equal(pickup.ok, false);
    assert.equal(pickup.status, 403);
    assert.equal(pickup.error, 'wrong_role');
    assert.equal(pickup.transition, undefined);
    assert.equal((await tickets.getTicket(db, id)).status, 'pending_dev');
    // A rule-less attempt is refused the same way, with no row.
    const illegal = await tickets.transitionTicket(db, id, {
      actorId: 'guest-1', actorRoles: ['guest'], toStatus: 'delivered', reason: '',
    });
    assert.equal(illegal.ok, false);
    assert.equal(illegal.error, 'illegal_transition');
    assert.equal(illegal.transition, undefined);
    // Reads work: detail, history, and the ticket list.
    const detail = await tickets.getTicketDetail(db, id, { actorId: 'guest-1', actorRoles: ['guest'] });
    assert.equal(detail.ok, true);
    assert.equal(detail.ticket.id, id);
    const history = await tickets.getTicketTransitions(db, id, { actorId: 'guest-1', actorRoles: ['guest'] });
    assert.equal(history.ok, true);
    assert.equal(history.transitions.length, 3);
    assert.equal((await tickets.listTickets(db, null)).length, 1);
    // Nothing is claimable: the queue answers "what is waiting for
    // me", and nothing ever waits for a read-only guest.
    assert.deepEqual(await tickets.listClaimable(db, ['guest']), []);
    assert.equal((await tickets.listClaimable(db, ['engineer'])).length, 1);
  });

  await ok('full lifecycle to delivered replays the design doc example', async () => {
    const db = new FakeDb();
    const created = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'],
      title: 'Add ticket search', description: 'Goal, scope and acceptance criteria.',
    });
    const id = created.ticket.id;
    await driveToDelivered(db, id);
    const full = await tickets.getTicketWithHistory(db, id);
    assert.equal(full.status, 'delivered');
    // 1 creation + 15 transitions.
    assert.equal(full.transitions.length, 16);
    assert.deepEqual(
      full.transitions.map((t) => `${t.from_status || '(created)'} -> ${t.to_status}`),
      [
        '(created) -> requirement',
        'requirement -> decomposing',
        'decomposing -> needs_clarification',
        'needs_clarification -> decomposing',
        'decomposing -> pending_dev',
        'pending_dev -> in_dev',
        'in_dev -> pending_review',
        'pending_review -> in_review',
        'in_review -> in_dev',
        'in_dev -> pending_review',
        'pending_review -> in_review',
        'in_review -> pending_test',
        'pending_test -> in_test',
        'in_test -> pending_deploy',
        'pending_deploy -> deploying',
        'deploying -> delivered',
      ]
    );
    assert.ok(full.transitions.every((t) => t.result === 'applied'));
  });

  await ok('ownership: pickup assigns, handoff unassigns, return goes back to the developer', async () => {
    const db = new FakeDb();
    const created = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 't', description: 'd',
    });
    const id = created.ticket.id;
    await tickets.transitionTicket(db, id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'decomposing', reason: '' });
    await tickets.transitionTicket(db, id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'pending_dev', reason: 'split done', handoff: 'work list: 1) build 2) test' });
    let res = await tickets.transitionTicket(db, id, { actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'in_dev', reason: '' });
    assert.equal(res.ticket.assignee_id, 'dev-1');
    assert.equal(res.ticket.developer_id, 'dev-1');
    res = await tickets.transitionTicket(db, id, { actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'pending_review', reason: 'done', handoff: 'built + self-tested' });
    assert.equal(res.ticket.assignee_id, null);
    assert.equal(res.ticket.developer_id, 'dev-1');
    await tickets.transitionTicket(db, id, { actorId: 'rev-2', actorRoles: ['reviewer'], toStatus: 'in_review', reason: '' });
    res = await tickets.transitionTicket(db, id, { actorId: 'rev-2', actorRoles: ['reviewer'], toStatus: 'in_dev', reason: 'fix this' });
    assert.equal(res.ticket.assignee_id, 'dev-1');
    assert.equal(res.ticket.developer_id, 'dev-1');
  });

  await ok('artifacts: an artifact object survives the round-trip, not "[object Object]" (ticket 390f717f)', async () => {
    const db = new FakeDb();
    const created = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 't', description: 'd',
    });
    const id = created.ticket.id;
    await tickets.transitionTicket(db, id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'decomposing', reason: '' });
    await tickets.transitionTicket(db, id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'pending_dev', reason: 'split done', handoff: 'work list' });
    await tickets.transitionTicket(db, id, { actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'in_dev', reason: '' });
    const artifact = { id: 'doc-1', title: 'Redesign mockup', type: 'prototype' };
    const res = await tickets.transitionTicket(db, id, {
      actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'pending_review',
      reason: 'done', handoff: 'built + self-tested',
      artifacts: [artifact, 'notes.txt', '  ', 42],
    });
    assert.equal(res.ok, true);
    // The stored transition keeps the object (not "[object Object]"),
    // keeps plain strings as-is, drops blank strings, and stringifies
    // other scalars.
    assert.deepEqual(res.transition.artifacts[0], artifact);
    assert.equal(res.transition.artifacts[1], 'notes.txt');
    assert.equal(res.transition.artifacts[2], '42');
    assert.equal(res.transition.artifacts.length, 3);
    // Reading the history back returns the same data, so the delivery
    // can be verified from the ticket itself.
    const history = await tickets.listTransitions(db, id);
    const submitted = history.find((t) => t.to_status === 'pending_review');
    assert.deepEqual(submitted.artifacts[0], artifact);
    assert.ok(!JSON.stringify(submitted.artifacts).includes('[object Object]'));
  });

  await ok('ownership: acceptance-clarification round-trip stays with the tester', async () => {
    const db = new FakeDb();
    const created = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 't', description: 'd',
    });
    const id = created.ticket.id;
    await tickets.transitionTicket(db, id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'decomposing', reason: '' });
    await tickets.transitionTicket(db, id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'pending_dev', reason: 'split done', handoff: 'work list: 1) build 2) test' });
    await tickets.transitionTicket(db, id, { actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'in_dev', reason: '' });
    await tickets.transitionTicket(db, id, { actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'pending_review', reason: 'done', handoff: 'built + self-tested' });
    await tickets.transitionTicket(db, id, { actorId: 'rev-2', actorRoles: ['reviewer'], toStatus: 'in_review', reason: '' });
    await tickets.transitionTicket(db, id, { actorId: 'rev-2', actorRoles: ['reviewer'], toStatus: 'pending_test', reason: '' });
    let res = await tickets.transitionTicket(db, id, { actorId: 'tester-1', actorRoles: ['tester'], toStatus: 'in_test', reason: '' });
    assert.equal(res.ticket.status, 'in_test');
    assert.equal(res.ticket.assignee_id, 'tester-1');
    assert.equal(res.ticket.developer_id, 'dev-1');
    // Tester asks the PM to clarify the acceptance criteria: the ticket
    // stays with the tester while it waits.
    res = await tickets.transitionTicket(db, id, { actorId: 'tester-1', actorRoles: ['tester'], toStatus: 'needs_acceptance_clarification', reason: 'what does "fast" mean?' });
    assert.equal(res.ticket.status, 'needs_acceptance_clarification');
    assert.equal(res.ticket.assignee_id, 'tester-1');
    // PM answers and sends it back to the same tester, not the queue.
    res = await tickets.transitionTicket(db, id, { actorId: 'pm-1', actorRoles: ['pm'], toStatus: 'in_test', reason: 'fast means p95 under 200ms' });
    assert.equal(res.ticket.status, 'in_test');
    assert.equal(res.ticket.assignee_id, 'tester-1');
    assert.equal(res.ticket.developer_id, 'dev-1');
  });

  await ok('illegal transitions are rejected, ticket unchanged, no history row written', async () => {
    const db = new FakeDb();
    const created = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 't', description: 'd',
    });
    const id = created.ticket.id;
    const res = await tickets.transitionTicket(db, id, {
      actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'in_dev', reason: '',
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 403);
    assert.equal(res.error, 'illegal_transition');
    const ticket = await tickets.getTicket(db, id);
    assert.equal(ticket.status, 'requirement');
    // Ticket a0767724: a rejected attempt writes no history row and
    // carries no transition field — the history holds only the
    // creation row.
    assert.equal(res.transition, undefined);
    const history = await tickets.listTransitions(db, id);
    assert.equal(history.length, 1);
    assert.equal(history[0].result, 'applied');
  });

  await ok('self-work is enforced through the service, and the rejection writes no history row', async () => {
    const db = new FakeDb();
    const created = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 't', description: 'd',
    });
    const id = created.ticket.id;
    await tickets.transitionTicket(db, id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'decomposing', reason: '' });
    await tickets.transitionTicket(db, id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'pending_dev', reason: 'done', handoff: 'work list attached' });
    await tickets.transitionTicket(db, id, { actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'in_dev', reason: '' });
    await tickets.transitionTicket(db, id, { actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'pending_review', reason: 'done', handoff: 'built + self-tested' });
    // The developer holds both engineer and reviewer roles, so the role
    // check passes — but the self-work check still blocks them, using
    // their real identity.
    const selfReview = await tickets.transitionTicket(db, id, {
      actorId: 'dev-1', actorRoles: ['engineer', 'reviewer'], toStatus: 'in_review', reason: '',
    });
    assert.equal(selfReview.ok, false);
    assert.equal(selfReview.error, 'self_work');
    // Ticket a0767724: the rejected attempt writes no history row and
    // carries no transition field.
    assert.equal(selfReview.transition, undefined);
    const otherReview = await tickets.transitionTicket(db, id, {
      actorId: 'rev-2', actorRoles: ['reviewer'], toStatus: 'in_review', reason: '',
    });
    assert.equal(otherReview.ok, true);
    assert.equal(otherReview.transition.actor_role, 'reviewer');
  });

  await ok('a transition is rejected when the user lacks the required role', async () => {
    const db = new FakeDb();
    const created = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 't', description: 'd',
    });
    const id = created.ticket.id;
    await tickets.transitionTicket(db, id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'decomposing', reason: '' });
    await tickets.transitionTicket(db, id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'pending_dev', reason: 'done', handoff: 'work list attached' });
    await tickets.transitionTicket(db, id, { actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'in_dev', reason: '' });
    await tickets.transitionTicket(db, id, { actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'pending_review', reason: 'done', handoff: 'built + self-tested' });
    // Engineer-only account: no reviewer role, so the pickup is refused
    // even though the transition itself is legal.
    const noRole = await tickets.transitionTicket(db, id, {
      actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'in_review', reason: '',
    });
    assert.equal(noRole.ok, false);
    assert.equal(noRole.error, 'wrong_role');
    // Ticket a0767724: the rejection writes no history row and carries
    // no transition field — the history still holds only the four
    // applied moves plus the creation row.
    assert.equal(noRole.transition, undefined);
    const noRoleHistory = await tickets.listTransitions(db, id);
    assert.equal(noRoleHistory.length, 5);
    const ticket = await tickets.getTicket(db, id);
    assert.equal(ticket.status, 'pending_review');
  });

  await ok('reason-required transitions fail without a reason and pass with one', async () => {
    const db = new FakeDb();
    const created = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 't', description: 'd',
    });
    const id = created.ticket.id;
    const res = await tickets.transitionTicket(db, id, {
      actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'decomposing', reason: '',
    });
    assert.equal(res.ok, true); // forward transitions need no reason
    const noReason = await tickets.transitionTicket(db, id, {
      actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'needs_clarification', reason: '   ',
    });
    assert.equal(noReason.ok, false);
    assert.equal(noReason.error, 'reason_required');
    const withReason = await tickets.transitionTicket(db, id, {
      actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'needs_clarification', reason: 'what is the scope?',
    });
    assert.equal(withReason.ok, true);
  });

  await ok('cancel: PM only, reason required, terminal afterwards', async () => {
    const db = new FakeDb();
    const created = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 't', description: 'd',
    });
    const id = created.ticket.id;
    const byLeader = await tickets.transitionTicket(db, id, {
      actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'cancelled', reason: 'x',
    });
    assert.equal(byLeader.ok, false);
    assert.equal(byLeader.error, 'wrong_role');
    const noReason = await tickets.transitionTicket(db, id, {
      actorId: 'pm-1', actorRoles: ['pm'], toStatus: 'cancelled', reason: '',
    });
    assert.equal(noReason.ok, false);
    assert.equal(noReason.error, 'reason_required');
    const cancelled = await tickets.transitionTicket(db, id, {
      actorId: 'pm-1', actorRoles: ['pm'], toStatus: 'cancelled', reason: 'duplicate',
    });
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.ticket.status, 'cancelled');
    const after = await tickets.transitionTicket(db, id, {
      actorId: 'pm-1', actorRoles: ['pm'], toStatus: 'cancelled', reason: 'again',
    });
    assert.equal(after.ok, false);
    assert.equal(after.error, 'terminal');
  });

  await ok('transition on a missing ticket is 404 and writes no audit row', async () => {
    const db = new FakeDb();
    const res = await tickets.transitionTicket(db, 'no-such-id', {
      actorId: 'pm-1', actorRoles: ['pm'], toStatus: 'cancelled', reason: 'x',
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 404);
    assert.equal(res.error, 'ticket_not_found');
    assert.equal(db.transitions.length, 0);
    assert.equal(await tickets.getTicketWithHistory(db, 'no-such-id'), null);
  });

  await ok('list filters by status', async () => {
    const db = new FakeDb();
    const a = await createTicket(db, { actorId: 'pm-1', actorRoles: ['pm'], title: 'a', description: 'd' });
    await createTicket(db, { actorId: 'pm-1', actorRoles: ['pm'], title: 'b', description: 'd' });
    await tickets.transitionTicket(db, a.ticket.id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'decomposing', reason: '' });
    const decomposing = await tickets.listTickets(db, ['decomposing']);
    assert.equal(decomposing.length, 1);
    assert.equal(decomposing[0].id, a.ticket.id);
    const all = await tickets.listTickets(db, null);
    assert.equal(all.length, 2);
    const none = await tickets.listTickets(db, ['delivered']);
    assert.equal(none.length, 0);
  });

  await ok('handoff is required on the two trial transitions, and stored when given', async () => {
    const db = new FakeDb();
    const created = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 't', description: 'd',
    });
    const id = created.ticket.id;
    await tickets.transitionTicket(db, id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'decomposing', reason: '' });
    // Missing handoff: 400, ticket unchanged, no history row written.
    const noHandoff = await tickets.transitionTicket(db, id, {
      actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'pending_dev', reason: 'split done', handoff: '   ',
    });
    assert.equal(noHandoff.ok, false);
    assert.equal(noHandoff.status, 400);
    assert.equal(noHandoff.error, 'handoff_required');
    assert.equal((await tickets.getTicket(db, id)).status, 'decomposing');
    // Ticket a0767724: the rejected attempt writes no history row.
    assert.equal(noHandoff.transition, undefined);
    const history = await tickets.listTransitions(db, id);
    assert.equal(history.length, 2);
    // With a handoff note the transition applies and the note is stored.
    const withHandoff = await tickets.transitionTicket(db, id, {
      actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'pending_dev', reason: 'split done',
      handoff: 'Work list: 1) build 2) test; acceptance: p95 < 200ms',
    });
    assert.equal(withHandoff.ok, true);
    assert.equal(withHandoff.transition.handoff, 'Work list: 1) build 2) test; acceptance: p95 < 200ms');
    await tickets.transitionTicket(db, id, { actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'in_dev', reason: '' });
    const noReviewHandoff = await tickets.transitionTicket(db, id, {
      actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'pending_review', reason: 'done',
    });
    assert.equal(noReviewHandoff.ok, false);
    assert.equal(noReviewHandoff.status, 400);
    assert.equal(noReviewHandoff.error, 'handoff_required');
    const withReviewHandoff = await tickets.transitionTicket(db, id, {
      actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'pending_review', reason: 'done',
      handoff: 'Changed: search index + filters; tests: unit 12 pass',
    });
    assert.equal(withReviewHandoff.ok, true);
    const full = await tickets.getTicketWithHistory(db, id);
    const reviewRow = full.transitions.find((t) => t.to_status === 'pending_review' && t.result === 'applied');
    assert.equal(reviewRow.handoff, 'Changed: search index + filters; tests: unit 12 pass');
  });

  await ok('handoff is optional on other transitions and stored when given', async () => {
    const db = new FakeDb();
    const created = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 't', description: 'd',
    });
    const id = created.ticket.id;
    const without = await tickets.transitionTicket(db, id, {
      actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'decomposing', reason: '',
    });
    assert.equal(without.ok, true);
    assert.equal(without.transition.handoff, '');
    const withNote = await tickets.transitionTicket(db, id, {
      actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'needs_clarification', reason: 'scope?', handoff: 'my reading of the scope',
    });
    assert.equal(withNote.ok, true);
    assert.equal(withNote.transition.handoff, 'my reading of the scope');
  });

  await ok('queue returns only tickets the caller can claim, with the next transition', async () => {
    const db = new FakeDb();
    const pm = { actorId: 'pm-1', actorRoles: ['pm'] };
    const a = await createTicket(db, { ...pm, title: 'a', description: 'd' });
    const b = await createTicket(db, { ...pm, title: 'b', description: 'd' });
    const c = { ticket: db.seedTicket({ title: 'c' }) }; // legacy-unscoped, seeded (c9765876)
    // B waits for an engineer; C is already in progress with an engineer.
    await tickets.transitionTicket(db, b.ticket.id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'decomposing', reason: '' });
    await tickets.transitionTicket(db, b.ticket.id, {
      actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'pending_dev', reason: 'done', handoff: 'work list',
    });
    await tickets.transitionTicket(db, c.ticket.id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'decomposing', reason: '' });
    await tickets.transitionTicket(db, c.ticket.id, {
      actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'pending_dev', reason: 'done', handoff: 'work list',
    });
    await tickets.transitionTicket(db, c.ticket.id, { actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'in_dev', reason: '' });

    const leaderQueue = await tickets.listClaimable(db, ['leader']);
    assert.equal(leaderQueue.length, 1);
    assert.equal(leaderQueue[0].id, a.ticket.id);
    assert.deepEqual(leaderQueue[0].next_transition, {
      to: 'decomposing', role: 'leader', kind: 'forward', requires_reason: false, requires_handoff: false,
    });

    const engineerQueue = await tickets.listClaimable(db, ['engineer']);
    assert.equal(engineerQueue.length, 1);
    assert.equal(engineerQueue[0].id, b.ticket.id);
    assert.deepEqual(engineerQueue[0].next_transition, {
      to: 'in_dev', role: 'engineer', kind: 'pickup', requires_reason: false, requires_handoff: false,
    });

    // Assigned in-progress tickets are not claimable by anyone (an
    // unassigned one returns to the queue, ticket c1ff08e3), and the
    // PM has no claimable queue in the trial stages.
    assert.deepEqual(await tickets.listClaimable(db, ['pm']), []);
    assert.deepEqual(await tickets.listClaimable(db, ['reviewer']), []);
    assert.deepEqual(await tickets.listClaimable(db, []), []);

    // An account holding both trial roles sees both queues.
    const both = await tickets.listClaimable(db, ['leader', 'engineer']);
    assert.deepEqual(both.map((t) => t.id).sort(), [a.ticket.id, b.ticket.id].sort());
  });

  // Reclaim (ticket c1ff08e3): a ticket whose owner was removed
  // returns to the claimable queue. Seeded tickets have no owner,
  // which is the state deleteUser leaves an unassigned ticket in.
  await ok('reclaim (ticket c1ff08e3): an unassigned in_dev ticket is in the engineer queue with a claim-in-place next step', async () => {
    const db = new FakeDb();
    const ticket = db.seedTicket({ status: 'in_dev' });
    const queue = await tickets.listClaimable(db, ['engineer']);
    assert.equal(queue.length, 1);
    assert.equal(queue[0].id, ticket.id);
    assert.deepEqual(queue[0].next_transition, {
      to: 'in_dev', role: 'engineer', kind: 'pickup', requires_reason: false, requires_handoff: false,
    });
    // No other role can claim it, and the list agrees with the queue.
    assert.deepEqual(await tickets.listClaimable(db, ['reviewer']), []);
    assert.deepEqual(await tickets.listClaimable(db, ['leader']), []);
    const rows = await tickets.listTickets(db, null, undefined, undefined);
    const attached = await tickets.attachNextTransitions(db, rows, ['engineer']);
    assert.deepEqual(attached.find((r) => r.id === ticket.id).next_transition, queue[0].next_transition);
  });

  await ok('reclaim (ticket c1ff08e3): unassigned tickets in every working state return to their role queue', async () => {
    const db = new FakeDb();
    const decomposing = db.seedTicket({ status: 'decomposing' });
    const inReview = db.seedTicket({ status: 'in_review' });
    const inTest = db.seedTicket({ status: 'in_test' });
    const deploying = db.seedTicket({ status: 'deploying' });
    const pendingReview = db.seedTicket({ status: 'pending_review' });
    const entryFor = async (roles, id) => (await tickets.listClaimable(db, roles)).find((q) => q.id === id);
    const expectClaim = async (roles, id, to, role) => {
      const entry = await entryFor(roles, id);
      assert.ok(entry, `${id} in the ${roles} queue`);
      assert.deepEqual(entry.next_transition, {
        to, role, kind: 'pickup', requires_reason: false, requires_handoff: false,
      });
    };
    await expectClaim(['leader'], decomposing.id, 'decomposing', 'leader');
    await expectClaim(['reviewer'], inReview.id, 'in_review', 'reviewer');
    await expectClaim(['tester'], inTest.id, 'in_test', 'tester');
    await expectClaim(['deployer'], deploying.id, 'deploying', 'deployer');
    // A queue state still claims through its pickup transition, and
    // the reviewer queue holds both of their tickets.
    await expectClaim(['reviewer'], pendingReview.id, 'in_review', 'reviewer');
    assert.equal((await tickets.listClaimable(db, ['reviewer'])).length, 2);
  });

  await ok('reclaim (ticket c1ff08e3): assigned in-progress tickets are not claimable by anyone', async () => {
    const db = new FakeDb();
    const inReview = db.seedTicket({ status: 'in_review' });
    inReview.assignee_id = 'rev-1';
    const inTest = db.seedTicket({ status: 'in_test' });
    inTest.assignee_id = 'qa-1';
    assert.deepEqual(await tickets.listClaimable(db, ['reviewer']), []);
    assert.deepEqual(await tickets.listClaimable(db, ['tester']), []);
    assert.deepEqual(await tickets.listClaimable(db, ['leader', 'engineer', 'reviewer', 'tester', 'deployer']), []);
  });

  await ok('reclaim (ticket c1ff08e3): clarification and terminal states are never claimable, even unassigned', async () => {
    const db = new FakeDb();
    db.seedTicket({ status: 'needs_clarification' });
    db.seedTicket({ status: 'needs_acceptance_clarification' });
    db.seedTicket({ status: 'delivered' });
    db.seedTicket({ status: 'cancelled' });
    for (const roles of [['pm'], ['leader'], ['engineer'], ['reviewer'], ['tester'], ['deployer']]) {
      assert.deepEqual(await tickets.listClaimable(db, roles), [], `${roles} queue`);
    }
  });

  await ok('claim (ticket c1ff08e3): claiming assigns an unassigned ticket in place and audits it', async () => {
    const db = new FakeDb();
    const ticket = db.seedTicket({ status: 'in_dev' });
    const res = await tickets.claimTicket(db, ticket.id, { actorId: 'dev-2', actorRoles: ['engineer'] });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.status, 200);
    assert.equal(res.ticket.status, 'in_dev');
    assert.equal(res.ticket.assignee_id, 'dev-2');
    assert.equal(res.transition.from_status, 'in_dev');
    assert.equal(res.transition.to_status, 'in_dev');
    assert.equal(res.transition.actor_role, 'engineer');
    assert.equal(res.transition.reason, 'Claimed from the queue');
    assert.equal(res.transition.result, 'applied');
    const stored = await tickets.getTicket(db, ticket.id);
    assert.equal(stored.assignee_id, 'dev-2');
    // A second claim loses: the ticket has an owner now.
    const again = await tickets.claimTicket(db, ticket.id, { actorId: 'dev-3', actorRoles: ['engineer'] });
    assert.equal(again.ok, false);
    assert.equal(again.status, 409);
    assert.equal(again.error, 'already_assigned');
  });

  await ok('claim (ticket c1ff08e3): an assigned ticket, the wrong role, a terminal ticket and a clarification ticket are refused', async () => {
    const db = new FakeDb();
    const owned = db.seedTicket({ status: 'in_dev' });
    owned.assignee_id = 'dev-1';
    const free = db.seedTicket({ status: 'in_dev' });
    const done = db.seedTicket({ status: 'delivered' });
    const clarify = db.seedTicket({ status: 'needs_clarification' });
    const ownedRes = await tickets.claimTicket(db, owned.id, { actorId: 'dev-2', actorRoles: ['engineer'] });
    assert.equal(ownedRes.ok, false);
    assert.equal(ownedRes.status, 409);
    assert.equal(ownedRes.error, 'already_assigned');
    const wrongRole = await tickets.claimTicket(db, free.id, { actorId: 'rev-1', actorRoles: ['reviewer'] });
    assert.equal(wrongRole.ok, false);
    assert.equal(wrongRole.status, 403);
    assert.equal(wrongRole.error, 'wrong_role');
    const terminal = await tickets.claimTicket(db, done.id, { actorId: 'ops-1', actorRoles: ['deployer'] });
    assert.equal(terminal.ok, false);
    assert.equal(terminal.status, 403);
    assert.equal(terminal.error, 'terminal');
    const clarifying = await tickets.claimTicket(db, clarify.id, { actorId: 'pm-1', actorRoles: ['pm'] });
    assert.equal(clarifying.ok, false);
    assert.equal(clarifying.status, 403);
    assert.equal(clarifying.error, 'not_claimable');
    const missing = await tickets.claimTicket(db, 'no-such-ticket', { actorId: 'dev-2', actorRoles: ['engineer'] });
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 404);
    assert.equal(missing.error, 'ticket_not_found');
  });

  await ok('claim (ticket c1ff08e3): a developer may not claim their own review or test', async () => {
    const db = new FakeDb();
    const inReview = db.seedTicket({ status: 'in_review' });
    inReview.developer_id = 'dev-1';
    const refused = await tickets.claimTicket(db, inReview.id, { actorId: 'dev-1', actorRoles: ['reviewer'] });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 403);
    assert.equal(refused.error, 'self_work');
    const inTest = db.seedTicket({ status: 'in_test' });
    inTest.developer_id = 'dev-1';
    const refusedTest = await tickets.claimTicket(db, inTest.id, { actorId: 'dev-1', actorRoles: ['tester'] });
    assert.equal(refusedTest.ok, false);
    assert.equal(refusedTest.error, 'self_work');
    // Another reviewer may claim it.
    const okClaim = await tickets.claimTicket(db, inReview.id, { actorId: 'rev-2', actorRoles: ['reviewer'] });
    assert.equal(okClaim.ok, true, JSON.stringify(okClaim));
    assert.equal(okClaim.ticket.assignee_id, 'rev-2');
  });

  // Ticket sequencing and file-overlap prevention (ticket d9f355b4):
  // the plan a ticket carries, and the claim-time enforcement.
  await ok('create (ticket d9f355b4): a ticket stores depends_on and files, trimmed and de-duplicated', async () => {
    const db = new FakeDb();
    const depId = '11111111-1111-4111-8111-111111111111';
    const res = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 'later', description: 'd',
      dependsOn: [depId, depId],
      files: ['src/index.css', ' src/TicketList.tsx ', 'src/index.css'],
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(res.ticket.depends_on, [depId]);
    assert.deepEqual(res.ticket.files, ['src/index.css', 'src/TicketList.tsx']);
    // No plan means empty lists, not null.
    const plain = await createTicket(db, { actorId: 'pm-1', actorRoles: ['pm'], title: 'plain', description: 'd' });
    assert.deepEqual(plain.ticket.depends_on, []);
    assert.deepEqual(plain.ticket.files, []);
  });

  await ok('create (ticket d9f355b4): a bad plan shape is a 400, not a database error', async () => {
    const db = new FakeDb();
    const pm = { actorId: 'pm-1', actorRoles: ['pm'], title: 'x', description: 'd' };
    const notArray = await createTicket(db, { ...pm, dependsOn: 'not-an-array' });
    assert.equal(notArray.ok, false);
    assert.equal(notArray.status, 400);
    const badUuid = await createTicket(db, { ...pm, dependsOn: ['no-such-ticket'] });
    assert.equal(badUuid.ok, false);
    assert.equal(badUuid.status, 400);
    const badFiles = await createTicket(db, { ...pm, files: 'src/index.css' });
    assert.equal(badFiles.ok, false);
    assert.equal(badFiles.status, 400);
    const emptyFile = await createTicket(db, { ...pm, files: ['src/index.css', '  '] });
    assert.equal(emptyFile.ok, false);
    assert.equal(emptyFile.status, 400);
  });

  await ok('claim (ticket d9f355b4): a ticket whose dependency has not reached a terminal state is refused, naming it', async () => {
    const db = new FakeDb();
    const dep = db.seedTicket({ status: 'in_review' });
    const waiting = db.seedTicket({ status: 'pending_dev', depends_on: [dep.id] });
    const refused = await tickets.claimTicket(db, waiting.id, { actorId: 'dev-2', actorRoles: ['engineer'] });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 403);
    assert.equal(refused.error, 'dependency_unmet');
    assert.ok(refused.message.includes(dep.id.slice(0, 8)), refused.message);
    assert.ok(refused.message.includes('in_review'), refused.message);
    assert.ok(!refused.message.includes('not delivered'), refused.message);
    assert.deepEqual(refused.blocking, [{ id: dep.id, status: 'in_review' }]);
    // A dependency that does not exist can never reach a terminal
    // state, so it blocks the same way (status 'missing').
    const orphan = db.seedTicket({ status: 'pending_dev', depends_on: ['22222222-2222-4222-8222-222222222222'] });
    const orphanRefused = await tickets.claimTicket(db, orphan.id, { actorId: 'dev-2', actorRoles: ['engineer'] });
    assert.equal(orphanRefused.ok, false);
    assert.equal(orphanRefused.error, 'dependency_unmet');
    assert.deepEqual(orphanRefused.blocking, [{ id: '22222222-2222-4222-8222-222222222222', status: 'missing' }]);
    // Once the dependency is delivered, the same claim succeeds.
    dep.status = 'delivered';
    const okClaim = await tickets.claimTicket(db, waiting.id, { actorId: 'dev-2', actorRoles: ['engineer'] });
    assert.equal(okClaim.ok, true, JSON.stringify(okClaim));
    assert.equal(okClaim.ticket.assignee_id, 'dev-2');
  });

  await ok('claim (ticket 491ccf87): a dependency in a terminal state of its own workflow satisfies the claim', async () => {
    const db = new FakeDb();
    // Red Team Operations: requirement -> executing -> reported /
    // false_positive. Only the last two are terminal in this
    // workflow; 'delivered' is not one of its states at all.
    const redTeam = db.seedCustomWorkflow({
      name: 'Red Team Operations',
      states: [
        { code: 'requirement', is_start: true, is_terminal: false },
        { code: 'executing', is_start: false, is_terminal: false },
        { code: 'reported', is_start: false, is_terminal: true },
        { code: 'false_positive', is_start: false, is_terminal: true },
      ],
      transitions: [],
      roles: {
        requirement: { role: 'planner', responsibilities: 'Plan the operation' },
        executing: { role: 'worker', responsibilities: 'Do the work' },
        reported: { role: null, responsibilities: 'Reported' },
        false_positive: { role: null, responsibilities: 'Not a finding' },
      },
    }, null);
    // AC1: a dependency in `reported` satisfies the claim.
    const reported = db.seedTicket({ status: 'reported', workflow_id: redTeam.id });
    const waitingReported = db.seedTicket({ status: 'pending_dev', depends_on: [reported.id] });
    const okReported = await tickets.claimTicket(db, waitingReported.id, { actorId: 'dev-2', actorRoles: ['engineer'] });
    assert.equal(okReported.ok, true, JSON.stringify(okReported));
    // AC2: a dependency in `false_positive` satisfies it too.
    const fp = db.seedTicket({ status: 'false_positive', workflow_id: redTeam.id });
    const waitingFp = db.seedTicket({ status: 'pending_dev', depends_on: [fp.id] });
    const okFp = await tickets.claimTicket(db, waitingFp.id, { actorId: 'dev-2', actorRoles: ['engineer'] });
    assert.equal(okFp.ok, true, JSON.stringify(okFp));
    // `cancelled` is terminal in every workflow, even when unlisted.
    const cancelled = db.seedTicket({ status: 'cancelled', workflow_id: redTeam.id });
    const waitingCancelled = db.seedTicket({ status: 'pending_dev', depends_on: [cancelled.id] });
    const okCancelled = await tickets.claimTicket(db, waitingCancelled.id, { actorId: 'dev-2', actorRoles: ['engineer'] });
    assert.equal(okCancelled.ok, true, JSON.stringify(okCancelled));
    // AC3: a non-terminal state in the same workflow still blocks,
    // naming the ticket and its status.
    const executing = db.seedTicket({ status: 'executing', workflow_id: redTeam.id });
    const waitingExecuting = db.seedTicket({ status: 'pending_dev', depends_on: [executing.id] });
    const refused = await tickets.claimTicket(db, waitingExecuting.id, { actorId: 'dev-2', actorRoles: ['engineer'] });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 403);
    assert.equal(refused.error, 'dependency_unmet');
    assert.ok(refused.message.includes(executing.id.slice(0, 8)), refused.message);
    assert.ok(refused.message.includes('executing'), refused.message);
    assert.ok(!refused.message.includes('not delivered'), refused.message);
    assert.deepEqual(refused.blocking, [{ id: executing.id, status: 'executing' }]);
    // A dependency whose workflow row is gone falls back to the
    // built-in definition: delivered satisfies, in_review does not.
    const goneDelivered = db.seedTicket({ status: 'delivered', workflow_id: 'wf-gone' });
    const waitingGone = db.seedTicket({ status: 'pending_dev', depends_on: [goneDelivered.id] });
    const okGone = await tickets.claimTicket(db, waitingGone.id, { actorId: 'dev-2', actorRoles: ['engineer'] });
    assert.equal(okGone.ok, true, JSON.stringify(okGone));
    const goneReview = db.seedTicket({ status: 'in_review', workflow_id: 'wf-gone' });
    const waitingGoneReview = db.seedTicket({ status: 'pending_dev', depends_on: [goneReview.id] });
    const refusedGone = await tickets.claimTicket(db, waitingGoneReview.id, { actorId: 'dev-2', actorRoles: ['engineer'] });
    assert.equal(refusedGone.ok, false);
    assert.equal(refusedGone.error, 'dependency_unmet');
  });

  await ok('claim (ticket d9f355b4): files overlapping an in-progress ticket are refused, naming ticket and files', async () => {
    const db = new FakeDb();
    const busy = db.seedTicket({ status: 'in_dev', files: ['src/index.css', 'src/api.ts'] });
    busy.assignee_id = 'dev-1';
    const waiting = db.seedTicket({ status: 'pending_dev', files: ['src/index.css', 'src/other.ts'] });
    const refused = await tickets.claimTicket(db, waiting.id, { actorId: 'dev-2', actorRoles: ['engineer'] });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 403);
    assert.equal(refused.error, 'file_conflict');
    assert.ok(refused.message.includes('src/index.css'), refused.message);
    assert.ok(refused.message.includes(busy.id.slice(0, 8)), refused.message);
    assert.ok(!refused.message.includes('src/other.ts'), refused.message);
    assert.deepEqual(refused.blocking, [{ id: busy.id, status: 'in_dev', files: ['src/index.css'] }]);
    // Overlap with a delivered ticket does not block: delivered is
    // not an in-progress state.
    busy.status = 'delivered';
    const okClaim = await tickets.claimTicket(db, waiting.id, { actorId: 'dev-2', actorRoles: ['engineer'] });
    assert.equal(okClaim.ok, true, JSON.stringify(okClaim));
  });

  await ok('plan (ticket d9f355b4): the leader updates depends_on and files; others are refused', async () => {
    const db = new FakeDb();
    const ticket = db.seedTicket({ status: 'pending_dev' });
    const depId = '33333333-3333-4333-8333-333333333333';
    const updated = await tickets.updateTicketPlan(db, ticket.id, {
      actorId: 'leader-1', actorRoles: ['leader'], dependsOn: [depId], files: ['src/index.css'],
    });
    assert.equal(updated.ok, true, JSON.stringify(updated));
    assert.deepEqual(updated.ticket.depends_on, [depId]);
    assert.deepEqual(updated.ticket.files, ['src/index.css']);
    // A partial update keeps the other field.
    const partial = await tickets.updateTicketPlan(db, ticket.id, {
      actorId: 'leader-1', actorRoles: ['leader'], files: ['src/TicketList.tsx'],
    });
    assert.equal(partial.ok, true, JSON.stringify(partial));
    assert.deepEqual(partial.ticket.depends_on, [depId]);
    assert.deepEqual(partial.ticket.files, ['src/TicketList.tsx']);
    // Null clears a field.
    const cleared = await tickets.updateTicketPlan(db, ticket.id, {
      actorId: 'leader-1', actorRoles: ['leader'], dependsOn: null,
    });
    assert.equal(cleared.ok, true, JSON.stringify(cleared));
    assert.deepEqual(cleared.ticket.depends_on, []);
    assert.deepEqual(cleared.ticket.files, ['src/TicketList.tsx']);
    // Not the leader, not allowed.
    const wrongRole = await tickets.updateTicketPlan(db, ticket.id, {
      actorId: 'dev-2', actorRoles: ['engineer'], files: ['src/x.ts'],
    });
    assert.equal(wrongRole.ok, false);
    assert.equal(wrongRole.status, 403);
    assert.equal(wrongRole.error, 'wrong_role');
    // Bad shapes and a missing ticket.
    const bad = await tickets.updateTicketPlan(db, ticket.id, {
      actorId: 'leader-1', actorRoles: ['leader'], files: 'src/x.ts',
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.status, 400);
    const missing = await tickets.updateTicketPlan(db, 'no-such-ticket', {
      actorId: 'leader-1', actorRoles: ['leader'], files: [],
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 404);
    // A delivered ticket's plan is history.
    const done = db.seedTicket({ status: 'delivered' });
    const terminal = await tickets.updateTicketPlan(db, done.id, {
      actorId: 'leader-1', actorRoles: ['leader'], files: ['src/x.ts'],
    });
    assert.equal(terminal.ok, false);
    assert.equal(terminal.status, 403);
    assert.equal(terminal.error, 'terminal');
  });

  await ok('queue and list (ticket d9f355b4): a blocked ticket carries claim_blocked, a clean one carries null', async () => {
    const db = new FakeDb();
    const dep = db.seedTicket({ status: 'in_review' });
    const waiting = db.seedTicket({ status: 'pending_dev', depends_on: [dep.id] });
    const busy = db.seedTicket({ status: 'in_dev', files: ['src/index.css'] });
    busy.assignee_id = 'dev-1';
    const conflicted = db.seedTicket({ status: 'pending_dev', files: ['src/index.css'] });
    const clean = db.seedTicket({ status: 'pending_dev' });
    const queue = await tickets.listClaimable(db, ['engineer']);
    const queuedWaiting = queue.find((t) => t.id === waiting.id);
    assert.ok(queuedWaiting, 'the blocked ticket stays in the queue');
    assert.equal(queuedWaiting.claim_blocked.error, 'dependency_unmet');
    assert.ok(queuedWaiting.claim_blocked.message.includes(dep.id.slice(0, 8)));
    const rows = await tickets.listTickets(db, null);
    const attached = await tickets.attachNextTransitions(db, rows, ['engineer']);
    const listedConflicted = attached.find((t) => t.id === conflicted.id);
    assert.equal(listedConflicted.claim_blocked.error, 'file_conflict');
    assert.deepEqual(listedConflicted.claim_blocked.blocking, [{ id: busy.id, status: 'in_dev', files: ['src/index.css'] }]);
    const listedClean = attached.find((t) => t.id === clean.id);
    assert.equal(listedClean.claim_blocked, null);
    // The detail carries it too.
    const detail = await tickets.getTicketDetail(db, waiting.id, { actorId: 'dev-2', actorRoles: ['engineer'] });
    assert.equal(detail.ok, true);
    assert.equal(detail.ticket.claim_blocked.error, 'dependency_unmet');
  });

  await ok('pickup via transitions (ticket 09495bf3): a dependency-blocked pickup fails 403 dependency_unmet with the blocking array', async () => {
    const db = new FakeDb();
    const dep = db.seedTicket({ status: 'in_review' });
    const waiting = db.seedTicket({ status: 'pending_dev', depends_on: [dep.id] });
    const refused = await tickets.transitionTicket(db, waiting.id, {
      actorId: 'dev-2', actorRoles: ['engineer'], toStatus: 'in_dev', reason: '',
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 403);
    assert.equal(refused.error, 'dependency_unmet');
    assert.ok(refused.message.includes(dep.id.slice(0, 8)), refused.message);
    assert.ok(refused.message.includes('in_review'), refused.message);
    assert.deepEqual(refused.blocking, [{ id: dep.id, status: 'in_review' }]);
    assert.equal((await tickets.getTicket(db, waiting.id)).status, 'pending_dev');
    // A dependency that does not exist can never reach a terminal
    // state, so it blocks the same way (status 'missing').
    const orphan = db.seedTicket({ status: 'pending_dev', depends_on: ['22222222-2222-4222-8222-222222222222'] });
    const orphanRefused = await tickets.transitionTicket(db, orphan.id, {
      actorId: 'dev-2', actorRoles: ['engineer'], toStatus: 'in_dev', reason: '',
    });
    assert.equal(orphanRefused.ok, false);
    assert.equal(orphanRefused.error, 'dependency_unmet');
    assert.deepEqual(orphanRefused.blocking, [{ id: '22222222-2222-4222-8222-222222222222', status: 'missing' }]);
    // Once the dependency is delivered, the same pickup succeeds.
    dep.status = 'delivered';
    const okPickup = await tickets.transitionTicket(db, waiting.id, {
      actorId: 'dev-2', actorRoles: ['engineer'], toStatus: 'in_dev', reason: '',
    });
    assert.equal(okPickup.ok, true, JSON.stringify(okPickup));
    assert.equal(okPickup.ticket.status, 'in_dev');
    assert.equal(okPickup.ticket.assignee_id, 'dev-2');
  });

  await ok('pickup via transitions (ticket 09495bf3): a file-conflicting pickup fails 403 file_conflict with the blocking array', async () => {
    const db = new FakeDb();
    const busy = db.seedTicket({ status: 'in_dev', files: ['src/index.css', 'src/api.ts'] });
    busy.assignee_id = 'dev-1';
    const waiting = db.seedTicket({ status: 'pending_dev', files: ['src/index.css', 'src/other.ts'] });
    const refused = await tickets.transitionTicket(db, waiting.id, {
      actorId: 'dev-2', actorRoles: ['engineer'], toStatus: 'in_dev', reason: '',
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 403);
    assert.equal(refused.error, 'file_conflict');
    assert.ok(refused.message.includes('src/index.css'), refused.message);
    assert.ok(refused.message.includes(busy.id.slice(0, 8)), refused.message);
    assert.ok(!refused.message.includes('src/other.ts'), refused.message);
    assert.deepEqual(refused.blocking, [{ id: busy.id, status: 'in_dev', files: ['src/index.css'] }]);
    assert.equal((await tickets.getTicket(db, waiting.id)).status, 'pending_dev');
    // Overlap with a delivered ticket does not block: delivered is
    // not an in-progress state.
    busy.status = 'delivered';
    const okPickup = await tickets.transitionTicket(db, waiting.id, {
      actorId: 'dev-2', actorRoles: ['engineer'], toStatus: 'in_dev', reason: '',
    });
    assert.equal(okPickup.ok, true, JSON.stringify(okPickup));
  });

  await ok('pickup via transitions (ticket 09495bf3): a legal pickup still works, for every pickup kind', async () => {
    const db = new FakeDb();
    const made = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 't', description: 'd',
    });
    const id = made.ticket.id;
    await tickets.transitionTicket(db, id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'decomposing', reason: 'start decomposing' });
    await tickets.transitionTicket(db, id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'pending_dev', reason: 'done', handoff: 'work list' });
    const dev = await tickets.transitionTicket(db, id, { actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'in_dev', reason: '' });
    assert.equal(dev.ok, true, JSON.stringify(dev));
    assert.equal(dev.ticket.assignee_id, 'dev-1');
    const toReview = await tickets.transitionTicket(db, id, { actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'pending_review', reason: 'done', handoff: 'built' });
    assert.equal(toReview.ok, true, JSON.stringify(toReview));
    const review = await tickets.transitionTicket(db, id, { actorId: 'rev-2', actorRoles: ['reviewer'], toStatus: 'in_review', reason: '' });
    assert.equal(review.ok, true, JSON.stringify(review));
    const toTest = await tickets.transitionTicket(db, id, { actorId: 'rev-2', actorRoles: ['reviewer'], toStatus: 'pending_test', reason: 'looks good' });
    assert.equal(toTest.ok, true, JSON.stringify(toTest));
    const test = await tickets.transitionTicket(db, id, { actorId: 'tester-1', actorRoles: ['tester'], toStatus: 'in_test', reason: '' });
    assert.equal(test.ok, true, JSON.stringify(test));
    const toDeploy = await tickets.transitionTicket(db, id, { actorId: 'tester-1', actorRoles: ['tester'], toStatus: 'pending_deploy', reason: 'all tests pass' });
    assert.equal(toDeploy.ok, true, JSON.stringify(toDeploy));
    const deploy = await tickets.transitionTicket(db, id, { actorId: 'deployer-1', actorRoles: ['deployer'], toStatus: 'deploying', reason: '' });
    assert.equal(deploy.ok, true, JSON.stringify(deploy));
  });

  await ok('pickup via transitions (ticket 09495bf3): the block applies to the review, test and deploy pickups too', async () => {
    const db = new FakeDb();
    // Review pickup blocked by an unmet dependency.
    const dep = db.seedTicket({ status: 'in_review' });
    const waitingReview = db.seedTicket({ status: 'pending_review', depends_on: [dep.id] });
    const refusedReview = await tickets.transitionTicket(db, waitingReview.id, {
      actorId: 'rev-2', actorRoles: ['reviewer'], toStatus: 'in_review', reason: '',
    });
    assert.equal(refusedReview.ok, false);
    assert.equal(refusedReview.status, 403);
    assert.equal(refusedReview.error, 'dependency_unmet');
    assert.deepEqual(refusedReview.blocking, [{ id: dep.id, status: 'in_review' }]);
    assert.equal((await tickets.getTicket(db, waitingReview.id)).status, 'pending_review');
    // Test pickup blocked by an unmet dependency.
    const waitingTest = db.seedTicket({ status: 'pending_test', depends_on: [dep.id] });
    const refusedTest = await tickets.transitionTicket(db, waitingTest.id, {
      actorId: 'tester-1', actorRoles: ['tester'], toStatus: 'in_test', reason: '',
    });
    assert.equal(refusedTest.ok, false);
    assert.equal(refusedTest.status, 403);
    assert.equal(refusedTest.error, 'dependency_unmet');
    assert.deepEqual(refusedTest.blocking, [{ id: dep.id, status: 'in_review' }]);
    assert.equal((await tickets.getTicket(db, waitingTest.id)).status, 'pending_test');
    // Deploy pickup blocked by a file conflict.
    const busy = db.seedTicket({ status: 'in_dev', files: ['src/api.ts'] });
    busy.assignee_id = 'dev-1';
    const waitingDeploy = db.seedTicket({ status: 'pending_deploy', files: ['src/api.ts'] });
    const refusedDeploy = await tickets.transitionTicket(db, waitingDeploy.id, {
      actorId: 'deployer-1', actorRoles: ['deployer'], toStatus: 'deploying', reason: '',
    });
    assert.equal(refusedDeploy.ok, false);
    assert.equal(refusedDeploy.status, 403);
    assert.equal(refusedDeploy.error, 'file_conflict');
    assert.deepEqual(refusedDeploy.blocking, [{ id: busy.id, status: 'in_dev', files: ['src/api.ts'] }]);
    assert.equal((await tickets.getTicket(db, waitingDeploy.id)).status, 'pending_deploy');
  });

  await ok('pickup via transitions (ticket 09495bf3): non-pickup transitions on a blocked ticket still work — the check is pickup-only', async () => {
    const db = new FakeDb();
    const dep = db.seedTicket({ status: 'in_review' });
    // A forward move out of decomposing is not a pickup.
    const decomposing = db.seedTicket({ status: 'decomposing', depends_on: [dep.id] });
    const forward = await tickets.transitionTicket(db, decomposing.id, {
      actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'pending_dev', reason: 'done', handoff: 'work list',
    });
    assert.equal(forward.ok, true, JSON.stringify(forward));
    // A forward move out of in_dev is not a pickup either.
    const doing = db.seedTicket({ status: 'in_dev', depends_on: [dep.id] });
    doing.developer_id = 'dev-1';
    const toReview = await tickets.transitionTicket(db, doing.id, {
      actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'pending_review', reason: 'done', handoff: 'built',
    });
    assert.equal(toReview.ok, true, JSON.stringify(toReview));
    // Cancelling a blocked ticket is not a pickup either.
    const waiting = db.seedTicket({ status: 'pending_dev', depends_on: [dep.id] });
    const cancelled = await tickets.transitionTicket(db, waiting.id, {
      actorId: 'pm-1', actorRoles: ['pm'], toStatus: 'cancelled', reason: 'no longer needed',
    });
    assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
    assert.equal(cancelled.ticket.status, 'cancelled');
  });

  await ok('pickup via transitions (ticket 09495bf3): a rejected pickup writes no history row (ticket a0767724)', async () => {
    const db = new FakeDb();
    const dep = db.seedTicket({ status: 'in_review' });
    const waiting = db.seedTicket({ status: 'pending_dev', depends_on: [dep.id] });
    const refused = await tickets.transitionTicket(db, waiting.id, {
      actorId: 'dev-2', actorRoles: ['engineer'], toStatus: 'in_dev', reason: '',
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 403);
    // The blocked pickup is refused with the same 403 and blocking
    // array, but writes no history row and carries no transition
    // field — the reason travels in the response, not in the audit log.
    assert.equal(refused.transition, undefined);
    assert.ok(refused.message.includes(dep.id.slice(0, 8)), refused.message);
    assert.ok(Array.isArray(refused.blocking) && refused.blocking.length > 0);
    const history = await tickets.listTransitions(db, waiting.id);
    assert.equal(history.length, 0);
    assert.equal((await tickets.getTicket(db, waiting.id)).status, 'pending_dev');
  });

  await ok('pickup (ticket c6c5a61f): a pickup on a ticket assigned to a different agent is refused 409 already_assigned, and nothing changes', async () => {
    const db = new FakeDb();
    const owned = db.seedTicket({ status: 'pending_dev' });
    owned.assignee_id = 'dev-1';
    const refused = await tickets.transitionTicket(db, owned.id, {
      actorId: 'dev-2', actorRoles: ['engineer'], toStatus: 'in_dev', reason: '',
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 409);
    assert.equal(refused.error, 'already_assigned');
    assert.equal(refused.message, 'This ticket already has an owner.');
    // The refusal carries no transition field and writes no history
    // row (ticket a0767724): the reason travels in the response.
    assert.equal(refused.transition, undefined);
    const history = await tickets.listTransitions(db, owned.id);
    assert.equal(history.length, 0);
    const stored = await tickets.getTicket(db, owned.id);
    assert.equal(stored.status, 'pending_dev');
    assert.equal(stored.assignee_id, 'dev-1');
  });

  await ok('pickup (ticket c6c5a61f): a pickup on an unassigned ticket is still allowed', async () => {
    const db = new FakeDb();
    const free = db.seedTicket({ status: 'pending_dev' });
    const picked = await tickets.transitionTicket(db, free.id, {
      actorId: 'dev-2', actorRoles: ['engineer'], toStatus: 'in_dev', reason: '',
    });
    assert.equal(picked.ok, true, JSON.stringify(picked));
    assert.equal(picked.ticket.status, 'in_dev');
    assert.equal(picked.ticket.assignee_id, 'dev-2');
  });

  await ok('pickup (ticket c6c5a61f): the same actor may pick up their own claimed ticket', async () => {
    const db = new FakeDb();
    const ticket = db.seedTicket({ status: 'pending_dev' });
    // Claim in place first, the normal flow (ticket c1ff08e3).
    const claimed = await tickets.claimTicket(db, ticket.id, { actorId: 'dev-1', actorRoles: ['engineer'] });
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
    assert.equal(claimed.ticket.assignee_id, 'dev-1');
    const picked = await tickets.transitionTicket(db, ticket.id, {
      actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'in_dev', reason: '',
    });
    assert.equal(picked.ok, true, JSON.stringify(picked));
    assert.equal(picked.ticket.status, 'in_dev');
    assert.equal(picked.ticket.assignee_id, 'dev-1');
  });

  await ok('pickup (ticket c6c5a61f): the check applies to the review, test and deploy pickups, and to custom workflows', async () => {
    const db = new FakeDb();
    // Review pickup on a ticket assigned to another reviewer.
    const waitingReview = db.seedTicket({ status: 'pending_review' });
    waitingReview.assignee_id = 'rev-1';
    const refusedReview = await tickets.transitionTicket(db, waitingReview.id, {
      actorId: 'rev-2', actorRoles: ['reviewer'], toStatus: 'in_review', reason: '',
    });
    assert.equal(refusedReview.ok, false);
    assert.equal(refusedReview.status, 409);
    assert.equal(refusedReview.error, 'already_assigned');
    assert.equal((await tickets.getTicket(db, waitingReview.id)).status, 'pending_review');
    assert.equal((await tickets.getTicket(db, waitingReview.id)).assignee_id, 'rev-1');
    // Test pickup on a ticket assigned to another tester.
    const waitingTest = db.seedTicket({ status: 'pending_test' });
    waitingTest.assignee_id = 'tester-1';
    const refusedTest = await tickets.transitionTicket(db, waitingTest.id, {
      actorId: 'tester-2', actorRoles: ['tester'], toStatus: 'in_test', reason: '',
    });
    assert.equal(refusedTest.ok, false);
    assert.equal(refusedTest.status, 409);
    assert.equal(refusedTest.error, 'already_assigned');
    // Deploy pickup on a ticket assigned to another deployer.
    const waitingDeploy = db.seedTicket({ status: 'pending_deploy' });
    waitingDeploy.assignee_id = 'deployer-1';
    const refusedDeploy = await tickets.transitionTicket(db, waitingDeploy.id, {
      actorId: 'deployer-2', actorRoles: ['deployer'], toStatus: 'deploying', reason: '',
    });
    assert.equal(refusedDeploy.ok, false);
    assert.equal(refusedDeploy.status, 409);
    assert.equal(refusedDeploy.error, 'already_assigned');
    // Custom workflow: the Review flow pickup (checking -> delivered,
    // kind pickup) on a ticket assigned to another worker.
    const cwf = db.seedCustomWorkflow(REVIEW_FLOW, null);
    const custom = db.seedTicket({ status: 'checking', workflow_id: cwf.id });
    custom.assignee_id = 'worker-1';
    const refusedCustom = await tickets.transitionTicket(db, custom.id, {
      actorId: 'worker-2', actorRoles: ['worker'], toStatus: 'delivered', reason: '',
    });
    assert.equal(refusedCustom.ok, false);
    assert.equal(refusedCustom.status, 409);
    assert.equal(refusedCustom.error, 'already_assigned');
    assert.equal((await tickets.getTicket(db, custom.id)).status, 'checking');
    // ... and the same worker may pick up their own custom ticket.
    const ownCustom = await tickets.transitionTicket(db, custom.id, {
      actorId: 'worker-1', actorRoles: ['worker'], toStatus: 'delivered', reason: '',
    });
    assert.equal(ownCustom.ok, true, JSON.stringify(ownCustom));
    assert.equal(ownCustom.ticket.status, 'delivered');
    assert.equal(ownCustom.ticket.assignee_id, 'worker-1');
  });

  await ok('pickup (ticket c6c5a61f): a blocked pickup does not change the assignee even when the request carries a handoff', async () => {
    const db = new FakeDb();
    const owned = db.seedTicket({ status: 'pending_dev' });
    owned.assignee_id = 'dev-1';
    const refused = await tickets.transitionTicket(db, owned.id, {
      actorId: 'dev-2', actorRoles: ['engineer'], toStatus: 'in_dev', reason: '', handoff: 'built it',
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 409);
    assert.equal(refused.error, 'already_assigned');
    assert.equal(refused.transition, undefined);
    // The handoff is not stored: no history row is written at all.
    const history = await tickets.listTransitions(db, owned.id);
    assert.equal(history.length, 0);
    const stored = await tickets.getTicket(db, owned.id);
    assert.equal(stored.status, 'pending_dev');
    assert.equal(stored.assignee_id, 'dev-1');
  });

  await ok('transitions route (ticket 09495bf3): a pickup 403 forwards the blocking array, the same shape as the claim route', async () => {
    const src = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
    const transitionsRoute = src.indexOf("app.post('/api/tickets/:id/transitions'");
    const claimRoute = src.indexOf("app.post('/api/tickets/:id/claim'");
    assert.ok(transitionsRoute > -1, 'the transitions route must exist');
    assert.ok(claimRoute > transitionsRoute, 'the claim route follows the transitions route');
    const spread = "...(result.blocking ? { blocking: result.blocking } : {})";
    const inTransitions = src.indexOf(spread, transitionsRoute);
    assert.ok(inTransitions > -1 && inTransitions < claimRoute, 'the transitions route must forward blocking on a failed result');
    const inClaim = src.indexOf(spread, claimRoute);
    assert.ok(inClaim > -1, 'the claim route still forwards blocking');
  });

  await ok('return to decomposing (ticket a0767724): leader sends a pending_dev ticket back, corrects it, and re-submits it; the history is a clean round trip', async () => {
    const db = new FakeDb();
    const created = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 't', description: 'd',
    });
    const id = created.ticket.id;
    await tickets.transitionTicket(db, id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'decomposing', reason: '' });
    await tickets.transitionTicket(db, id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'pending_dev', reason: 'split done', handoff: 'work list: 1) build 2) test' });
    // A non-Leader may not send it back — and the refusal writes no row.
    const byEngineer = await tickets.transitionTicket(db, id, {
      actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'decomposing', reason: 'looks wrong',
    });
    assert.equal(byEngineer.ok, false);
    assert.equal(byEngineer.error, 'wrong_role');
    assert.equal(byEngineer.transition, undefined);
    // The Leader sends it back with a reason; the ticket returns to
    // the Leader's queue unassigned (decomposing is owned by whoever
    // claims it), and the developer is untouched (none yet).
    const back = await tickets.transitionTicket(db, id, {
      actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'decomposing', reason: 'plan needs a correction',
    });
    assert.equal(back.ok, true, JSON.stringify(back));
    assert.equal(back.ticket.status, 'decomposing');
    assert.equal(back.ticket.assignee_id, null);
    assert.equal(back.transition.from_status, 'pending_dev');
    assert.equal(back.transition.to_status, 'decomposing');
    assert.equal(back.transition.reason, 'plan needs a correction');
    // The Leader corrects the plan while it sits in decomposing...
    const edited = await tickets.updateTicketPlan(db, id, {
      actorId: 'leader-1', actorRoles: ['leader'], files: ['src/index.css'],
    });
    assert.equal(edited.ok, true, JSON.stringify(edited));
    assert.deepEqual(edited.ticket.files, ['src/index.css']);
    // ...and re-submits it through the existing path.
    const resubmit = await tickets.transitionTicket(db, id, {
      actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'pending_dev', reason: 'split corrected', handoff: 'work list: 1) build 2) test',
    });
    assert.equal(resubmit.ok, true, JSON.stringify(resubmit));
    assert.equal(resubmit.ticket.status, 'pending_dev');
    // The history is a clean round trip: create, decompose, submit,
    // return, re-submit — applied rows only, no rejected rows.
    const history = await tickets.listTransitions(db, id);
    assert.deepEqual(
      history.map((t) => `${t.from_status || '(created)'} -> ${t.to_status}`),
      [
        '(created) -> requirement',
        'requirement -> decomposing',
        'decomposing -> pending_dev',
        'pending_dev -> decomposing',
        'decomposing -> pending_dev',
      ]
    );
    assert.ok(history.every((t) => t.result === 'applied'));
    // The Leader's next step from pending_dev is the return, and the
    // engineer's is the pickup.
    const leaderNext = await tickets.attachNextTransitions(db, [await tickets.getTicket(db, id)], ['leader']);
    assert.equal(leaderNext[0].next_transition.to, 'decomposing');
    assert.equal(leaderNext[0].next_transition.kind, 'return');
    const engineerNext = await tickets.attachNextTransitions(db, [await tickets.getTicket(db, id)], ['engineer']);
    assert.equal(engineerNext[0].next_transition.to, 'in_dev');
    assert.equal(engineerNext[0].next_transition.kind, 'pickup');
  });

  await ok('return to pending_dev re-runs the claim-block checks (ticket a0767724)', async () => {
    const db = new FakeDb();
    const dep = db.seedTicket({ id: '44444444-4444-4444-8444-444444444444', status: 'in_review' });
    const created = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 't', description: 'd',
    });
    const id = created.ticket.id;
    await tickets.transitionTicket(db, id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'decomposing', reason: '' });
    await tickets.transitionTicket(db, id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'pending_dev', reason: 'split done', handoff: 'work list' });
    // The Leader sends it back and adds a dependency that has not
    // reached a terminal state yet.
    await tickets.transitionTicket(db, id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'decomposing', reason: 'depends on the review outcome' });
    const edited = await tickets.updateTicketPlan(db, id, {
      actorId: 'leader-1', actorRoles: ['leader'], dependsOn: [dep.id],
    });
    assert.equal(edited.ok, true, JSON.stringify(edited));
    await tickets.transitionTicket(db, id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'pending_dev', reason: 'split corrected', handoff: 'work list' });
    // The next pickup is blocked by the new dependency — the check
    // reads the live plan, so no code was needed to re-run it.
    const blocked = await tickets.transitionTicket(db, id, {
      actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'in_dev', reason: '',
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 403);
    assert.equal(blocked.error, 'dependency_unmet');
    assert.equal(blocked.transition, undefined);
    // The same block applies on the claim endpoint.
    const blockedClaim = await tickets.claimTicket(db, id, { actorId: 'dev-1', actorRoles: ['engineer'] });
    assert.equal(blockedClaim.ok, false);
    assert.equal(blockedClaim.error, 'dependency_unmet');
    // The dependency finishes, and the pickup works.
    dep.status = 'delivered';
    const pickedUp = await tickets.transitionTicket(db, id, {
      actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'in_dev', reason: '',
    });
    assert.equal(pickedUp.ok, true, JSON.stringify(pickedUp));
    assert.equal(pickedUp.ticket.status, 'in_dev');
  });

  await ok('pickup via transitions (ticket a0767724): a file_conflict refusal writes no history row', async () => {
    const db = new FakeDb();
    const busy = db.seedTicket({ status: 'in_dev', files: ['src/index.css'] });
    busy.assignee_id = 'dev-1';
    const waiting = db.seedTicket({ status: 'pending_dev', files: ['src/index.css'] });
    const refused = await tickets.transitionTicket(db, waiting.id, {
      actorId: 'dev-2', actorRoles: ['engineer'], toStatus: 'in_dev', reason: '',
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 403);
    assert.equal(refused.error, 'file_conflict');
    assert.equal(refused.transition, undefined);
    assert.ok(Array.isArray(refused.blocking) && refused.blocking.length > 0);
    const history = await tickets.listTransitions(db, waiting.id);
    assert.equal(history.length, 0);
  });

  await ok('plan PATCH works on an in_dev ticket (ticket a0767724)', async () => {
    const db = new FakeDb();
    const created = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 't', description: 'd',
    });
    const id = created.ticket.id;
    await tickets.transitionTicket(db, id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'decomposing', reason: '' });
    await tickets.transitionTicket(db, id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'pending_dev', reason: 'split done', handoff: 'work list' });
    await tickets.transitionTicket(db, id, { actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'in_dev', reason: '' });
    // updateTicketPlan only refuses a terminal ticket (and a
    // non-Leader): an in_dev ticket's plan can still be adjusted by
    // the Leader. See README / design doc ch. 12 for the documented
    // behaviour.
    const updated = await tickets.updateTicketPlan(db, id, {
      actorId: 'leader-1', actorRoles: ['leader'], files: ['src/index.css'],
    });
    assert.equal(updated.ok, true, JSON.stringify(updated));
    assert.deepEqual(updated.ticket.files, ['src/index.css']);
    assert.equal(updated.ticket.status, 'in_dev');
    // The plan edit writes no transition row: the history is unchanged.
    const history = await tickets.listTransitions(db, id);
    assert.equal(history.length, 4);
    assert.ok(history.every((t) => t.result === 'applied'));
  });

  await ok('claim (ticket c1ff08e3): an assigned account may not claim another project ticket', async () => {
    const db = new FakeDb();
    const ticket = db.seedTicket({ status: 'in_dev' });
    ticket.project_id = 'proj-1';
    const res = await tickets.claimTicket(db, ticket.id, {
      actorId: 'dev-2', actorRoles: ['engineer'], assignedProjectId: 'proj-2',
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 403);
    assert.equal(res.error, 'out_of_scope');
  });

  await ok('multi-role agent can claim tickets in each of its roles states (ticket bc283a0b)', async () => {
    const db = new FakeDb();
    const pm = { actorId: 'pm-1', actorRoles: ['pm'] };
    const a = await createTicket(db, { ...pm, title: 'a', description: 'd' });
    const b = await createTicket(db, { ...pm, title: 'b', description: 'd' });
    await tickets.transitionTicket(db, b.ticket.id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'decomposing', reason: '' });
    await tickets.transitionTicket(db, b.ticket.id, {
      actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'pending_dev', reason: 'done', handoff: 'work list',
    });
    // The roles array createAgent stored for the agent; /api/queue passes
    // exactly this array to listClaimable, so the agent sees both queues.
    const agentRoles = ['leader', 'engineer'];
    const queue = await tickets.listClaimable(db, agentRoles);
    assert.deepEqual(queue.map((t) => t.id).sort(), [a.ticket.id, b.ticket.id].sort());
  });

  await ok('workflow override: a custom workflow reroutes the queue and the transition role', async () => {
    const db = new FakeDb();
    // proj-1 runs a custom workflow where pending_dev belongs to the
    // tester instead of the engineer; proj-2 keeps the built-in roles.
    db.seedActiveWorkflow('proj-1', { pending_dev: { role: 'tester' } });
    db.seedActiveWorkflow('proj-2');
    const pm = { actorId: 'pm-1', actorRoles: ['pm'] };
    const a = await createTicket(db, { ...pm, title: 'a', description: 'd', projectId: 'proj-1' });
    const b = await createTicket(db, { ...pm, title: 'b', description: 'd', projectId: 'proj-2' });
    for (const t of [a, b]) {
      await tickets.transitionTicket(db, t.ticket.id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'decomposing', reason: '' });
      await tickets.transitionTicket(db, t.ticket.id, {
        actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'pending_dev', reason: 'done', handoff: 'work list',
      });
    }
    // The custom workflow's ticket waits for a tester, not an engineer.
    const testerQueue = await tickets.listClaimable(db, ['tester']);
    assert.equal(testerQueue.length, 1);
    assert.equal(testerQueue[0].id, a.ticket.id);
    assert.deepEqual(testerQueue[0].next_transition, {
      to: 'in_dev', role: 'tester', kind: 'pickup', requires_reason: false, requires_handoff: false,
    });
    const engineerQueue = await tickets.listClaimable(db, ['engineer']);
    assert.equal(engineerQueue.length, 1);
    assert.equal(engineerQueue[0].id, b.ticket.id);
    assert.deepEqual(engineerQueue[0].next_transition, {
      to: 'in_dev', role: 'engineer', kind: 'pickup', requires_reason: false, requires_handoff: false,
    });
    // The tester may pick up the custom-workflow ticket; the engineer
    // is refused with wrong_role, and no history row is written for
    // the refusal (ticket a0767724).
    const byTester = await tickets.transitionTicket(db, a.ticket.id, {
      actorId: 'qa-1', actorRoles: ['tester'], toStatus: 'in_dev', reason: '',
    });
    assert.equal(byTester.ok, true);
    assert.equal(byTester.transition.actor_role, 'tester');
    const byEngineer = await tickets.transitionTicket(db, b.ticket.id, {
      actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'in_dev', reason: '',
    });
    assert.equal(byEngineer.ok, true);
    // Engineer on the custom-workflow ticket would have been refused;
    // prove it on a fresh ticket in the same state.
    const c = await createTicket(db, { ...pm, title: 'c', description: 'd', projectId: 'proj-1' });
    await tickets.transitionTicket(db, c.ticket.id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'decomposing', reason: '' });
    await tickets.transitionTicket(db, c.ticket.id, {
      actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'pending_dev', reason: 'done', handoff: 'work list',
    });
    const refused = await tickets.transitionTicket(db, c.ticket.id, {
      actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'in_dev', reason: '',
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.error, 'wrong_role');
    assert.equal(refused.transition, undefined);
    assert.equal((await tickets.getTicket(db, c.ticket.id)).status, 'pending_dev');
  });

  await ok('create with a project stores it; unknown project is 400', async () => {
    const db = new FakeDb();
    db.seedActiveWorkflow('proj-1');
    const withProject = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'],
      title: 'in project', description: 'd', projectId: 'proj-1',
    });
    assert.equal(withProject.ok, true);
    assert.equal(withProject.ticket.project_id, 'proj-1');
    // No project and no Workspace: rejected, nothing created
    // (ticket c9765876 — uncategorized creation is closed).
    const uncategorized = await tickets.createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 'no project', description: 'd',
    });
    assert.equal(uncategorized.ok, false);
    assert.equal(uncategorized.status, 400);
    assert.equal(uncategorized.error, 'bad_request');
    assert.match(uncategorized.message, /project_id/);
    const unknown = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'],
      title: 'bad project', description: 'd', projectId: 'no-such-project',
    });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.status, 400);
    assert.equal(unknown.error, 'unknown_project');
    assert.equal((await tickets.listTickets(db, null)).length, 1);
  });

  await ok('create defaults to the project\'s chosen workflow', async () => {
    const db = new FakeDb();
    const wf = db.seedCustomWorkflow(examples.FLOW_INCIDENT, 'proj-1');
    db.projects.find((p) => p.id === 'proj-1').workflow_id = wf.id;
    const res = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'],
      title: 'Outage', description: 'API is down.', projectId: 'proj-1',
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.ticket.workflow_id, wf.id);
    assert.equal(res.ticket.status, 'system_event');
    const history = await tickets.listTransitions(db, res.ticket.id);
    assert.equal(history.length, 1);
    assert.equal(history[0].to_status, 'system_event');
  });

  await ok('create without a workflow on a project with no chosen workflow is 400 no_workflow', async () => {
    const db = new FakeDb();
    const res = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'],
      title: 'No flow', description: 'd', projectId: 'proj-1',
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
    assert.equal(res.error, 'no_workflow');
    assert.equal((await tickets.listTickets(db, null)).length, 0);
  });

  await ok('create without a project is 400 naming project_id and creates nothing (ticket c9765876)', async () => {
    const db = new FakeDb();
    const res = await tickets.createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 'Uncategorized', description: 'd',
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
    assert.equal(res.error, 'bad_request');
    assert.match(res.message, /project_id/);
    assert.equal(db.tickets.length, 0, 'rejected create mints no orphan');
    // Pre-existing legacy-unscoped tickets keep the built-in flow.
    const legacy = db.seedTicket({ title: 'Legacy' });
    assert.equal(legacy.workflow_id, null);
    assert.equal(legacy.status, 'requirement');
  });

  await ok('an explicit workflow wins over the project\'s chosen workflow', async () => {
    const db = new FakeDb();
    const chosen = db.seedCustomWorkflow(examples.FLOW_INCIDENT, 'proj-1');
    const explicit = db.seedCustomWorkflow(examples.FLOW_WITH_CONFIRMATION, 'proj-1');
    db.projects.find((p) => p.id === 'proj-1').workflow_id = chosen.id;
    const res = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'],
      title: 'Spec', description: 'd', projectId: 'proj-1', workflowId: explicit.id,
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.ticket.workflow_id, explicit.id);
    assert.equal(res.ticket.status, 'user_requirement');
  });

  await ok('list filters by project, including uncategorized', async () => {
    const db = new FakeDb();
    const pm = { actorId: 'pm-1', actorRoles: ['pm'] };
    db.seedActiveWorkflow('proj-1');
    db.seedActiveWorkflow('proj-2');
    const a = await createTicket(db, { ...pm, title: 'a', description: 'd', projectId: 'proj-1' });
    await createTicket(db, { ...pm, title: 'b', description: 'd', projectId: 'proj-2' });
    db.seedTicket({ title: 'c' }); // legacy-unscoped: seeded, creation is closed (c9765876)
    await tickets.transitionTicket(db, a.ticket.id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'decomposing', reason: '' });
    const inProj1 = await tickets.listTickets(db, null, 'proj-1');
    assert.equal(inProj1.length, 1);
    assert.equal(inProj1[0].title, 'a');
    const uncategorized = await tickets.listTickets(db, null, 'none');
    assert.equal(uncategorized.length, 1);
    assert.equal(uncategorized[0].title, 'c');
    const proj2Decomposing = await tickets.listTickets(db, ['decomposing'], 'proj-2');
    assert.equal(proj2Decomposing.length, 0);
    const proj1Decomposing = await tickets.listTickets(db, ['decomposing'], 'proj-1');
    assert.equal(proj1Decomposing.length, 1);
    assert.equal((await tickets.listTickets(db, null)).length, 3);
  });

  await ok('queue filters by project', async () => {
    const db = new FakeDb();
    const pm = { actorId: 'pm-1', actorRoles: ['pm'] };
    db.seedActiveWorkflow('proj-1');
    db.seedActiveWorkflow('proj-2');
    const a = await createTicket(db, { ...pm, title: 'a', description: 'd', projectId: 'proj-1' });
    const b = await createTicket(db, { ...pm, title: 'b', description: 'd', projectId: 'proj-2' });
    for (const t of [a, b]) {
      await tickets.transitionTicket(db, t.ticket.id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'decomposing', reason: '' });
      await tickets.transitionTicket(db, t.ticket.id, {
        actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'pending_dev', reason: 'done', handoff: 'work list',
      });
    }
    const proj1Queue = await tickets.listClaimable(db, ['engineer'], 'proj-1');
    assert.equal(proj1Queue.length, 1);
    assert.equal(proj1Queue[0].id, a.ticket.id);
    const uncategorizedQueue = await tickets.listClaimable(db, ['engineer'], 'none');
    assert.equal(uncategorizedQueue.length, 0);
    const allQueue = await tickets.listClaimable(db, ['engineer']);
    assert.equal(allQueue.length, 2);
  });

  await ok('list is scoped to the caller\'s assigned project, overriding the query filter', async () => {
    const db = new FakeDb();
    const pm = { actorId: 'pm-1', actorRoles: ['pm'] };
    db.seedActiveWorkflow('proj-1');
    db.seedActiveWorkflow('proj-2');
    await createTicket(db, { ...pm, title: 'a', description: 'd', projectId: 'proj-1' });
    await createTicket(db, { ...pm, title: 'b', description: 'd', projectId: 'proj-2' });
    db.seedTicket({ title: 'c' }); // legacy-unscoped: seeded, creation is closed (c9765876)
    // Assigned to proj-1: only that project's tickets, whatever filter is passed.
    const onlyOwn = await tickets.listTickets(db, null, undefined, 'proj-1');
    assert.equal(onlyOwn.length, 1);
    assert.equal(onlyOwn[0].title, 'a');
    assert.equal((await tickets.listTickets(db, null, 'proj-2', 'proj-1')).length, 1);
    assert.equal((await tickets.listTickets(db, null, 'proj-2', 'proj-1'))[0].title, 'a');
    assert.equal((await tickets.listTickets(db, null, 'none', 'proj-1')).length, 1);
    // A status filter composes with the assignment.
    assert.equal((await tickets.listTickets(db, ['requirement'], undefined, 'proj-2')).length, 1);
    assert.equal((await tickets.listTickets(db, ['delivered'], undefined, 'proj-1')).length, 0);
    // Unassigned callers keep today's behavior.
    assert.equal((await tickets.listTickets(db, null)).length, 3);
    assert.equal((await tickets.listTickets(db, null, 'none')).length, 1);
  });

  await ok('queue is scoped to the assigned project; unassigned queue is unchanged', async () => {
    const db = new FakeDb();
    const pm = { actorId: 'pm-1', actorRoles: ['pm'] };
    db.seedActiveWorkflow('proj-1');
    db.seedActiveWorkflow('proj-2');
    const a = await createTicket(db, { ...pm, title: 'a', description: 'd', projectId: 'proj-1' });
    const b = await createTicket(db, { ...pm, title: 'b', description: 'd', projectId: 'proj-2' });
    for (const t of [a, b]) {
      await tickets.transitionTicket(db, t.ticket.id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'decomposing', reason: '' });
      await tickets.transitionTicket(db, t.ticket.id, {
        actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'pending_dev', reason: 'done', handoff: 'work list',
      });
    }
    const scoped = await tickets.listClaimable(db, ['engineer'], undefined, 'proj-1');
    assert.equal(scoped.length, 1);
    assert.equal(scoped[0].id, a.ticket.id);
    // Even asking for the other project cannot widen the queue.
    const forced = await tickets.listClaimable(db, ['engineer'], 'proj-2', 'proj-1');
    assert.equal(forced.length, 1);
    assert.equal(forced[0].id, a.ticket.id);
    const unassigned = await tickets.listClaimable(db, ['engineer']);
    assert.equal(unassigned.length, 2);
  });

  await ok('cross-project transitions are rejected and write no history row; same-project transitions pass', async () => {
    const db = new FakeDb();
    const pm = { actorId: 'pm-1', actorRoles: ['pm'] };
    db.seedActiveWorkflow('proj-1');
    const a = await createTicket(db, { ...pm, title: 'a', description: 'd', projectId: 'proj-1' });
    const c = { ticket: db.seedTicket({ title: 'c' }) }; // legacy-unscoped, seeded (c9765876)
    for (const t of [a, c]) {
      await tickets.transitionTicket(db, t.ticket.id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'decomposing', reason: '' });
      await tickets.transitionTicket(db, t.ticket.id, {
        actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'pending_dev', reason: 'done', handoff: 'work list',
      });
    }
    // An engineer assigned to proj-2 cannot pick up a proj-1 ticket.
    const cross = await tickets.transitionTicket(db, a.ticket.id, {
      actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'in_dev', assignedProjectId: 'proj-2',
    });
    assert.equal(cross.ok, false);
    assert.equal(cross.status, 403);
    assert.equal(cross.error, 'out_of_scope');
    assert.equal((await tickets.getTicket(db, a.ticket.id)).status, 'pending_dev');
    // Ticket a0767724: the refusal writes no history row — the last
    // row is still the applied move into pending_dev.
    assert.equal(cross.transition, undefined);
    const history = await tickets.listTransitions(db, a.ticket.id);
    assert.equal(history[history.length - 1].result, 'applied');
    assert.equal(history[history.length - 1].to_status, 'pending_dev');
    // An uncategorized ticket is out of scope for an assigned engineer too.
    const uncategorized = await tickets.transitionTicket(db, c.ticket.id, {
      actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'in_dev', assignedProjectId: 'proj-1',
    });
    assert.equal(uncategorized.ok, false);
    assert.equal(uncategorized.error, 'out_of_scope');
    // The same engineer, assigned to the ticket's own project, picks it up.
    const own = await tickets.transitionTicket(db, a.ticket.id, {
      actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'in_dev', assignedProjectId: 'proj-1',
    });
    assert.equal(own.ok, true);
    assert.equal(own.ticket.status, 'in_dev');
    // Unassigned callers are unaffected.
    const free = await tickets.transitionTicket(db, c.ticket.id, {
      actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'in_dev',
    });
    assert.equal(free.ok, true);
  });

  await ok('ticket detail is scoped: assigned accounts read only their own project, out-of-scope reads are rejected and audited', async () => {
    const db = new FakeDb();
    const pm = { actorId: 'pm-1', actorRoles: ['pm'] };
    db.seedActiveWorkflow('proj-1');
    db.seedActiveWorkflow('proj-2');
    const a = await createTicket(db, { ...pm, title: 'a', description: 'd', projectId: 'proj-1' });
    const b = await createTicket(db, { ...pm, title: 'b', description: 'd', projectId: 'proj-2' });
    const c = { ticket: db.seedTicket({ title: 'c' }) }; // legacy-unscoped, seeded (c9765876)
    const dev = { actorId: 'dev-1', actorRoles: ['engineer'] };
    // Own project: 200, with the transition history attached.
    const own = await tickets.getTicketDetail(db, a.ticket.id, { ...dev, assignedProjectId: 'proj-1' });
    assert.equal(own.ok, true);
    assert.equal(own.ticket.id, a.ticket.id);
    assert.ok(Array.isArray(own.ticket.transitions));
    // Another project: 403 out_of_scope, audited as a rejected read
    // (from and to are both the ticket's current status — a read
    // targets no new status).
    const cross = await tickets.getTicketDetail(db, b.ticket.id, { ...dev, assignedProjectId: 'proj-1' });
    assert.equal(cross.ok, false);
    assert.equal(cross.status, 403);
    assert.equal(cross.error, 'out_of_scope');
    const crossHistory = await tickets.listTransitions(db, b.ticket.id);
    const lastCross = crossHistory[crossHistory.length - 1];
    assert.equal(lastCross.result, 'rejected');
    assert.equal(lastCross.from_status, 'requirement');
    assert.equal(lastCross.to_status, 'requirement');
    assert.equal(lastCross.actor_id, 'dev-1');
    // An uncategorized ticket is out of scope for an assigned caller too.
    const uncategorized = await tickets.getTicketDetail(db, c.ticket.id, { ...dev, assignedProjectId: 'proj-1' });
    assert.equal(uncategorized.ok, false);
    assert.equal(uncategorized.error, 'out_of_scope');
    // Unassigned callers are unaffected.
    const free = await tickets.getTicketDetail(db, b.ticket.id, dev);
    assert.equal(free.ok, true);
    assert.equal(free.ticket.id, b.ticket.id);
    // A missing ticket is 404 and leaves no audit row.
    const missing = await tickets.getTicketDetail(db, 'no-such-ticket', { ...dev, assignedProjectId: 'proj-1' });
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 404);
    assert.equal(missing.error, 'ticket_not_found');
  });

  await ok('ticket transitions history is scoped the same way as the detail', async () => {
    const db = new FakeDb();
    const pm = { actorId: 'pm-1', actorRoles: ['pm'] };
    db.seedActiveWorkflow('proj-1');
    db.seedActiveWorkflow('proj-2');
    const a = await createTicket(db, { ...pm, title: 'a', description: 'd', projectId: 'proj-1' });
    const b = await createTicket(db, { ...pm, title: 'b', description: 'd', projectId: 'proj-2' });
    const c = { ticket: db.seedTicket({ title: 'c' }) }; // legacy-unscoped, seeded (c9765876)
    const dev = { actorId: 'dev-1', actorRoles: ['engineer'] };
    // Own project: 200, history rows returned (creation row at least).
    const own = await tickets.getTicketTransitions(db, a.ticket.id, { ...dev, assignedProjectId: 'proj-1' });
    assert.equal(own.ok, true);
    assert.ok(own.transitions.length >= 1);
    assert.equal(own.transitions[0].ticket_id, a.ticket.id);
    // Another project: 403 out_of_scope, audited.
    const cross = await tickets.getTicketTransitions(db, b.ticket.id, { ...dev, assignedProjectId: 'proj-1' });
    assert.equal(cross.ok, false);
    assert.equal(cross.status, 403);
    assert.equal(cross.error, 'out_of_scope');
    const crossHistory = await tickets.listTransitions(db, b.ticket.id);
    assert.equal(crossHistory[crossHistory.length - 1].result, 'rejected');
    // Uncategorized: out of scope too.
    const uncategorized = await tickets.getTicketTransitions(db, c.ticket.id, { ...dev, assignedProjectId: 'proj-1' });
    assert.equal(uncategorized.ok, false);
    assert.equal(uncategorized.error, 'out_of_scope');
    // Unassigned callers are unaffected; missing ticket is 404.
    const free = await tickets.getTicketTransitions(db, b.ticket.id, dev);
    assert.equal(free.ok, true);
    const missing = await tickets.getTicketTransitions(db, 'no-such-ticket', { ...dev, assignedProjectId: 'proj-1' });
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 404);
  });

  await ok('custom workflow: creating with a workflow starts in its start state, audited as such', async () => {
    const db = new FakeDb();
    const wf = db.seedCustomWorkflow(examples.FLOW_WITH_CONFIRMATION, 'proj-1');
    const res = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'],
      title: 'Spec for search', description: 'Goal, scope and acceptance criteria.',
      projectId: 'proj-1', workflowId: wf.id,
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.ticket.status, 'user_requirement');
    assert.equal(res.ticket.workflow_id, wf.id);
    const history = await tickets.listTransitions(db, res.ticket.id);
    assert.equal(history.length, 1);
    assert.equal(history[0].from_status, null);
    assert.equal(history[0].to_status, 'user_requirement');
  });

  await ok('custom workflow: unknown workflow is 404, another project\'s workflow is 400', async () => {
    const db = new FakeDb();
    const wf = db.seedCustomWorkflow(examples.FLOW_WITH_CONFIRMATION, 'proj-1');
    const unknown = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 'x', description: 'y',
      projectId: 'proj-1', workflowId: 'no-such-workflow',
    });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.status, 404);
    const mismatch = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 'x', description: 'y',
      projectId: 'proj-2', workflowId: wf.id,
    });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.status, 400);
    assert.equal(mismatch.error, 'workflow_project_mismatch');
    assert.equal((await tickets.listTickets(db, null)).length, 0);
  });

  await ok('flow A walks end to end, and confirmation can send the ticket back to planning', async () => {
    const db = new FakeDb();
    const wf = db.seedCustomWorkflow(examples.FLOW_WITH_CONFIRMATION, 'proj-1');
    const created = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 'Spec for search',
      description: 'Goal, scope and acceptance criteria.',
      projectId: 'proj-1', workflowId: wf.id,
    });
    const id = created.ticket.id;
    const leader = { actorId: 'leader-1', actorRoles: ['leader'] };
    const pm = { actorId: 'pm-1', actorRoles: ['pm'] };
    const engineer = { actorId: 'dev-1', actorRoles: ['engineer'] };
    // Pickup assigns the leader; a forward move clears the assignee
    // for the next role to pick up.
    const pickup = await tickets.transitionTicket(db, id, { ...leader, toStatus: 'feature_planning' });
    assert.equal(pickup.ok, true, JSON.stringify(pickup));
    assert.equal(pickup.ticket.assignee_id, 'leader-1');
    const forward = await tickets.transitionTicket(db, id, { ...leader, toStatus: 'user_confirmation' });
    assert.equal(forward.ok, true);
    assert.equal(forward.ticket.assignee_id, null);
    // The backward move needs a reason, and the wrong role may not do it.
    const noReason = await tickets.transitionTicket(db, id, { ...pm, toStatus: 'feature_planning', reason: '' });
    assert.equal(noReason.ok, false);
    assert.equal(noReason.status, 400);
    assert.equal(noReason.error, 'reason_required');
    assert.equal(noReason.transition, undefined);
    const wrongRole = await tickets.transitionTicket(db, id, { ...leader, toStatus: 'feature_planning', reason: 'nope' });
    assert.equal(wrongRole.ok, false);
    assert.equal(wrongRole.status, 403);
    assert.equal(wrongRole.transition, undefined);
    const back = await tickets.transitionTicket(db, id, { ...pm, toStatus: 'feature_planning', reason: 'Acceptance metric missing' });
    assert.equal(back.ok, true, JSON.stringify(back));
    assert.equal(back.ticket.status, 'feature_planning');
    // Forward again, then confirm and deliver.
    await tickets.transitionTicket(db, id, { ...leader, toStatus: 'user_confirmation' });
    const confirm = await tickets.transitionTicket(db, id, { ...pm, toStatus: 'spec_generation' });
    assert.equal(confirm.ok, true);
    const deliver = await tickets.transitionTicket(db, id, { ...engineer, toStatus: 'delivered' });
    assert.equal(deliver.ok, true);
    assert.equal(deliver.ticket.status, 'delivered');
    // Terminal: nothing moves out of delivered (the service answers
    // 403 for a terminal attempt, as for other non-validation
    // rejections; only reason/handoff failures are 400).
    const stuck = await tickets.transitionTicket(db, id, { ...engineer, toStatus: 'user_requirement' });
    assert.equal(stuck.ok, false);
    assert.equal(stuck.status, 403);
    assert.equal(stuck.error, 'terminal');
    assert.equal(stuck.transition, undefined);
    const full = await tickets.getTicketWithHistory(db, id);
    // The applied rows trace the path; the three rejected attempts
    // (no reason, wrong role, terminal) write no history row
    // (ticket a0767724) — the history holds only the applied moves.
    assert.deepEqual(
      full.transitions.filter((t) => t.result === 'applied').map((t) => `${t.from_status || '(created)'} -> ${t.to_status}`),
      [
        '(created) -> user_requirement',
        'user_requirement -> feature_planning',
        'feature_planning -> user_confirmation',
        'user_confirmation -> feature_planning',
        'feature_planning -> user_confirmation',
        'user_confirmation -> spec_generation',
        'spec_generation -> delivered',
      ]
    );
    const rejected = full.transitions.filter((t) => t.result === 'rejected');
    assert.equal(rejected.length, 0);
  });

  await ok('flow B walks end to end without a confirmation step', async () => {
    const db = new FakeDb();
    const wf = db.seedCustomWorkflow(examples.FLOW_WITHOUT_CONFIRMATION, 'proj-1');
    const created = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 'Spec for filters',
      description: 'Goal, scope and acceptance criteria.',
      projectId: 'proj-1', workflowId: wf.id,
    });
    const id = created.ticket.id;
    const steps = [
      [{ actorId: 'leader-1', actorRoles: ['leader'] }, 'feature_planning'],
      [{ actorId: 'leader-1', actorRoles: ['leader'] }, 'spec_generation'],
      [{ actorId: 'dev-1', actorRoles: ['engineer'] }, 'delivered'],
    ];
    for (const [actor, to] of steps) {
      const res = await tickets.transitionTicket(db, id, { ...actor, toStatus: to });
      assert.equal(res.ok, true, `step to ${to} failed: ${res.message || ''}`);
    }
    const full = await tickets.getTicketWithHistory(db, id);
    assert.equal(full.status, 'delivered');
    assert.equal(full.transitions.length, 4);
  });

  await ok('flow C walks end to end, and any non-terminal state can be cancelled by the PM', async () => {
    const db = new FakeDb();
    const wf = db.seedCustomWorkflow(examples.FLOW_INCIDENT, 'proj-1');
    const created = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 'Disk alert',
      description: 'Goal, scope and acceptance criteria.',
      projectId: 'proj-1', workflowId: wf.id,
    });
    const id = created.ticket.id;
    const pm = { actorId: 'pm-1', actorRoles: ['pm'] };
    const engineer = { actorId: 'dev-1', actorRoles: ['engineer'] };
    const pickup = await tickets.transitionTicket(db, id, { ...pm, toStatus: 'create_incident' });
    assert.equal(pickup.ok, true, JSON.stringify(pickup));
    assert.equal(pickup.ticket.assignee_id, 'pm-1');
    // Cancel needs a reason and the PM role.
    const noReason = await tickets.transitionTicket(db, id, { ...pm, toStatus: 'cancelled', reason: '' });
    assert.equal(noReason.ok, false);
    assert.equal(noReason.error, 'reason_required');
    const wrongRole = await tickets.transitionTicket(db, id, { ...engineer, toStatus: 'cancelled', reason: 'dup' });
    assert.equal(wrongRole.ok, false);
    assert.equal(wrongRole.status, 403);
    const cancelled = await tickets.transitionTicket(db, id, { ...pm, toStatus: 'cancelled', reason: 'Duplicate of another incident' });
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.ticket.status, 'cancelled');
    // A second ticket walks to closed instead.
    const second = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 'CPU alert',
      description: 'Goal, scope and acceptance criteria.',
      projectId: 'proj-1', workflowId: wf.id,
    });
    const id2 = second.ticket.id;
    await tickets.transitionTicket(db, id2, { ...pm, toStatus: 'create_incident' });
    const closed = await tickets.transitionTicket(db, id2, { ...engineer, toStatus: 'closed' });
    assert.equal(closed.ok, true, JSON.stringify(closed));
    assert.equal(closed.ticket.status, 'closed');
  });

  await ok('queue: a custom ticket is claimable only from a pickup state and only by the state\'s role', async () => {
    const db = new FakeDb();
    const wf = db.seedCustomWorkflow(examples.FLOW_WITH_CONFIRMATION, 'proj-1');
    const created = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 'Spec for search',
      description: 'Goal, scope and acceptance criteria.',
      projectId: 'proj-1', workflowId: wf.id,
    });
    const id = created.ticket.id;
    const leader = { actorId: 'leader-1', actorRoles: ['leader'] };
    const engineer = { actorId: 'dev-1', actorRoles: ['engineer'] };
    // In user_requirement (a pickup state, role leader): the leader
    // sees it, the engineer does not.
    const forLeader = await tickets.listClaimable(db, ['leader']);
    assert.equal(forLeader.length, 1);
    assert.equal(forLeader[0].id, id);
    assert.deepEqual(forLeader[0].next_transition, {
      to: 'feature_planning', role: 'leader', kind: 'pickup',
      requires_reason: false, requires_handoff: false,
    });
    assert.equal((await tickets.listClaimable(db, ['engineer'])).length, 0);
    // After the pickup, feature_planning has no pickup transition:
    // nobody can claim it from the queue.
    await tickets.transitionTicket(db, id, { ...leader, toStatus: 'feature_planning' });
    assert.equal((await tickets.listClaimable(db, ['leader'])).length, 0);
    // The built-in queue is unaffected: a built-in ticket in
    // requirement is still claimable by the leader.
    // The project now includes two workflows, so creation names
    // one explicitly (ticket 0dec4b81, S3: ambiguous creation is
    // rejected).
    const activeFlow = db.seedActiveWorkflow('proj-1');
    const builtin = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 'Built-in ticket',
      description: 'Goal, scope and acceptance criteria.',
      projectId: 'proj-1', workflowId: activeFlow.id,
    });
    const builtinQueue = await tickets.listClaimable(db, ['leader']);
    assert.equal(builtinQueue.length, 1);
    assert.equal(builtinQueue[0].id, builtin.ticket.id);
  });

  await ok('ui_ux role: a prototype state in a custom workflow is claimable and movable only by ui_ux', async () => {
    const db = new FakeDb();
    // Requirement -> prototype (ui_ux) -> delivered. The prototype
    // state's outgoing transition is a pickup, so a ticket sitting in
    // prototype is claimable from the ui_ux queue and no other.
    const prototypeFlow = {
      name: 'Prototype flow',
      states: [
        { code: 'requirement', label: 'Requirement', sort_order: 0, is_start: true, is_terminal: false },
        { code: 'prototype', label: 'Prototype', sort_order: 1, is_start: false, is_terminal: false },
        { code: 'delivered', label: 'Delivered', sort_order: 2, is_start: false, is_terminal: true },
      ],
      transitions: [
        { from: 'requirement', to: 'prototype', role: 'pm', requiresReason: false, requiresHandoff: false, kind: 'forward', selfCheck: false },
        { from: 'prototype', to: 'delivered', role: 'ui_ux', requiresReason: false, requiresHandoff: false, kind: 'pickup', selfCheck: false },
      ],
      roles: {
        requirement: { role: 'pm', responsibilities: 'Describe the requirement, then send it to prototyping.' },
        prototype: { role: 'ui_ux', responsibilities: 'Build the prototype so the user can see the feature early.' },
        delivered: { role: null, responsibilities: 'Terminal state. The work is delivered; no further action.' },
      },
    };
    const wf = db.seedCustomWorkflow(prototypeFlow, 'proj-1');
    const created = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 'Search filters prototype',
      description: 'Prototype first, spec later.', projectId: 'proj-1', workflowId: wf.id,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.ticket.status, 'requirement');
    const id = created.ticket.id;
    const pm = { actorId: 'pm-1', actorRoles: ['pm'] };
    // PM sends the requirement to prototyping.
    const toPrototype = await tickets.transitionTicket(db, id, { ...pm, toStatus: 'prototype' });
    assert.equal(toPrototype.ok, true, JSON.stringify(toPrototype));
    assert.equal(toPrototype.ticket.status, 'prototype');
    // The prototype ticket waits for UI&UX: it is in the ui_ux
    // claimable queue and in no other role's queue.
    const uxQueue = await tickets.listClaimable(db, ['ui_ux']);
    assert.equal(uxQueue.length, 1);
    assert.equal(uxQueue[0].id, id);
    assert.deepEqual(uxQueue[0].next_transition, {
      to: 'delivered', role: 'ui_ux', kind: 'pickup',
      requires_reason: false, requires_handoff: false,
    });
    assert.deepEqual(await tickets.listClaimable(db, ['engineer']), []);
    assert.deepEqual(await tickets.listClaimable(db, ['pm']), []);
    // An engineer may not move the prototype ticket; UI&UX may, and
    // the pickup assigns them.
    const refused = await tickets.transitionTicket(db, id, {
      actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'delivered',
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.error, 'wrong_role');
    assert.equal((await tickets.getTicket(db, id)).status, 'prototype');
    const done = await tickets.transitionTicket(db, id, {
      actorId: 'ux-1', actorRoles: ['ui_ux'], toStatus: 'delivered',
    });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(done.ticket.status, 'delivered');
    assert.equal(done.ticket.assignee_id, 'ux-1');
  });

  await ok('video_producer role: a video state in a custom workflow is claimable and movable only by video_producer (ticket de601e61)', async () => {
    const db = new FakeDb();
    // Script -> video_production (video_producer) -> review. The
    // video_production state's outgoing transition is a pickup, so a
    // ticket sitting in video_production is claimable from the
    // video_producer queue and no other.
    const videoFlow = {
      name: 'Video flow',
      states: [
        { code: 'script', label: 'Script', sort_order: 0, is_start: true, is_terminal: false },
        { code: 'video_production', label: 'Video production', sort_order: 1, is_start: false, is_terminal: false },
        { code: 'review', label: 'Review', sort_order: 2, is_start: false, is_terminal: false },
      ],
      transitions: [
        { from: 'script', to: 'video_production', role: 'scriptwriter', requiresReason: false, requiresHandoff: false, kind: 'forward', selfCheck: false },
        { from: 'video_production', to: 'review', role: 'video_producer', requiresReason: false, requiresHandoff: false, kind: 'pickup', selfCheck: false },
      ],
      roles: {
        script: { role: 'scriptwriter', responsibilities: 'Write the script.' },
        video_production: { role: 'video_producer', responsibilities: 'Find matching images online, assemble them into a video, and add subtitles.' },
        review: { role: 'reviewer', responsibilities: 'Review the video.' },
      },
    };
    const wf = db.seedCustomWorkflow(videoFlow, 'proj-1');
    const created = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 'Assemble the intro video',
      description: 'Images, assembly, subtitles.', projectId: 'proj-1', workflowId: wf.id,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.ticket.status, 'script');
    const id = created.ticket.id;
    const sw = { actorId: 'sw-1', actorRoles: ['scriptwriter'] };
    // The scriptwriter sends the script to video production.
    const toVideo = await tickets.transitionTicket(db, id, { ...sw, toStatus: 'video_production' });
    assert.equal(toVideo.ok, true, JSON.stringify(toVideo));
    assert.equal(toVideo.ticket.status, 'video_production');
    // The video ticket waits for the video producer: it is in the
    // video_producer claimable queue and in no other role's queue.
    const vpQueue = await tickets.listClaimable(db, ['video_producer']);
    assert.equal(vpQueue.length, 1);
    assert.equal(vpQueue[0].id, id);
    assert.deepEqual(vpQueue[0].next_transition, {
      to: 'review', role: 'video_producer', kind: 'pickup',
      requires_reason: false, requires_handoff: false,
    });
    assert.deepEqual(await tickets.listClaimable(db, ['engineer']), []);
    assert.deepEqual(await tickets.listClaimable(db, ['scriptwriter']), []);
    // An engineer may not move the video ticket; the video producer
    // may, and the pickup assigns them.
    const refused = await tickets.transitionTicket(db, id, {
      actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'review',
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.error, 'wrong_role');
    assert.equal((await tickets.getTicket(db, id)).status, 'video_production');
    // A video_producer claims it in place, then takes the pickup to
    // review; the pickup assigns them.
    const claimed = await tickets.claimTicket(db, id, { actorId: 'vp-1', actorRoles: ['video_producer'] });
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
    assert.equal(claimed.ticket.assignee_id, 'vp-1');
    const done = await tickets.transitionTicket(db, id, {
      actorId: 'vp-1', actorRoles: ['video_producer'], toStatus: 'review',
    });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(done.ticket.status, 'review');
    assert.equal(done.ticket.assignee_id, 'vp-1');
  });

  await ok('next step: the caller sees their pickup and forward steps on the built-in flow', async () => {
    const db = new FakeDb();
    const pm = { actorId: 'pm-1', actorRoles: ['pm'] };
    // The chain in order; driving a ticket through the first n steps
    // leaves it in the state after step n (0 steps = requirement).
    const chain = [
      [['leader'], 'decomposing'],
      [['leader'], 'pending_dev', { reason: 'done', handoff: 'work list' }],
      [['engineer'], 'in_dev'],
      [['engineer'], 'pending_review', { handoff: 'ready' }],
      [['reviewer'], 'in_review'],
      [['reviewer'], 'pending_test'],
      [['tester'], 'in_test'],
      [['tester'], 'pending_deploy'],
      [['deployer'], 'deploying'],
      [['deployer'], 'delivered'],
    ];
    async function driveTo(id, steps) {
      for (let i = 0; i < steps; i++) {
        const [roles, toStatus, extra = {}] = chain[i];
        const r = await tickets.transitionTicket(db, id, {
          actorId: `${roles[0]}-1`, actorRoles: roles, toStatus,
          reason: extra.reason || '', handoff: extra.handoff,
        });
        assert.equal(r.ok, true, `${toStatus}: ${JSON.stringify(r)}`);
      }
    }
    async function make(title, steps) {
      const t = await createTicket(db, { ...pm, title, description: 'd' });
      await driveTo(t.ticket.id, steps);
      return t.ticket.id;
    }
    const req = await make('req', 0);
    const dev = await make('dev', 2);
    const inv = await make('inv', 3);
    const rev = await make('rev', 4);
    const inr = await make('inr', 5);
    const tst = await make('tst', 7);
    const pdep = await make('pdep', 8);
    const depl = await make('depl', 9);
    const done = await make('done', 10);

    const rows = await tickets.listTickets(db, null, undefined, undefined);
    const step = (attached, id) => attached.find((r) => r.id === id).next_transition;

    // The engineer picks up pending_dev and submits in_dev; nothing
    // else on this chain is theirs.
    const forEngineer = await tickets.attachNextTransitions(db, rows, ['engineer']);
    assert.deepEqual(step(forEngineer, dev), {
      to: 'in_dev', role: 'engineer', kind: 'pickup', requires_reason: false, requires_handoff: false,
    });
    assert.deepEqual(step(forEngineer, inv), {
      to: 'pending_review', role: 'engineer', kind: 'forward', requires_reason: false, requires_handoff: true,
    });
    assert.equal(step(forEngineer, req), null);
    assert.equal(step(forEngineer, rev), null);
    assert.equal(step(forEngineer, tst), null);
    assert.equal(step(forEngineer, done), null);

    // The leader claims requirement; the reviewer picks up
    // pending_review and moves in_review forward; the tester moves
    // in_test forward; the deployer picks up pending_deploy and
    // finishes deploying.
    const forLeader = await tickets.attachNextTransitions(db, rows, ['leader']);
    assert.deepEqual(step(forLeader, req), {
      to: 'decomposing', role: 'leader', kind: 'forward', requires_reason: false, requires_handoff: false,
    });
    const forReviewer = await tickets.attachNextTransitions(db, rows, ['reviewer']);
    assert.deepEqual(step(forReviewer, rev), {
      to: 'in_review', role: 'reviewer', kind: 'pickup', requires_reason: false, requires_handoff: false,
    });
    assert.deepEqual(step(forReviewer, inr), {
      to: 'pending_test', role: 'reviewer', kind: 'forward', requires_reason: false, requires_handoff: false,
    });
    const forTester = await tickets.attachNextTransitions(db, rows, ['tester']);
    assert.deepEqual(step(forTester, tst), {
      to: 'pending_deploy', role: 'tester', kind: 'forward', requires_reason: false, requires_handoff: false,
    });
    assert.equal(step(forTester, pdep), null);
    const forDeployer = await tickets.attachNextTransitions(db, rows, ['deployer']);
    assert.deepEqual(step(forDeployer, pdep), {
      to: 'deploying', role: 'deployer', kind: 'pickup', requires_reason: false, requires_handoff: false,
    });
    assert.deepEqual(step(forDeployer, depl), {
      to: 'delivered', role: 'deployer', kind: 'forward', requires_reason: false, requires_handoff: false,
    });
    // A delivered ticket has no next step for anyone.
    assert.equal(step(forDeployer, done), null);
    assert.equal(step(forEngineer, done), null);
    // The input rows are not mutated.
    assert.equal(rows.find((r) => r.id === dev).next_transition, undefined);
  });

  await ok('next step: clarify is the fallback when no forward step exists for the caller', async () => {
    const db = new FakeDb();
    const pm = { actorId: 'pm-1', actorRoles: ['pm'] };
    const a = await createTicket(db, { ...pm, title: 'a', description: 'd' });
    const b = await createTicket(db, { ...pm, title: 'b', description: 'd' });
    async function move(id, roles, toStatus, extra = {}) {
      const r = await tickets.transitionTicket(db, id, {
        actorId: `${roles[0]}-1`, actorRoles: roles, toStatus,
        reason: extra.reason || '', handoff: extra.handoff,
      });
      assert.equal(r.ok, true, `${toStatus}: ${JSON.stringify(r)}`);
    }
    await move(a.ticket.id, ['leader'], 'decomposing');
    await move(a.ticket.id, ['leader'], 'needs_clarification', { reason: 'unclear scope' });
    await move(b.ticket.id, ['leader'], 'decomposing');
    await move(b.ticket.id, ['leader'], 'pending_dev', { reason: 'done', handoff: 'work list' });
    await move(b.ticket.id, ['engineer'], 'in_dev');
    await move(b.ticket.id, ['engineer'], 'pending_review', { handoff: 'ready' });
    await move(b.ticket.id, ['reviewer'], 'in_review');
    await move(b.ticket.id, ['reviewer'], 'pending_test');
    await move(b.ticket.id, ['tester'], 'in_test');
    await move(b.ticket.id, ['tester'], 'needs_acceptance_clarification', { reason: 'criteria unclear' });

    const rows = await tickets.listTickets(db, null, undefined, undefined);
    const step = (attached, id) => attached.find((r) => r.id === id).next_transition;
    const forPm = await tickets.attachNextTransitions(db, rows, ['pm']);
    assert.deepEqual(step(forPm, a.ticket.id), {
      to: 'decomposing', role: 'pm', kind: 'clarify', requires_reason: true, requires_handoff: false,
    });
    assert.deepEqual(step(forPm, b.ticket.id), {
      to: 'in_test', role: 'pm', kind: 'clarify', requires_reason: true, requires_handoff: false,
    });
    // Nobody else can act on either clarification state.
    const forEngineer = await tickets.attachNextTransitions(db, rows, ['engineer']);
    assert.equal(step(forEngineer, a.ticket.id), null);
    assert.equal(step(forEngineer, b.ticket.id), null);
  });

  await ok('next step: a custom workflow reroutes the step, and the queue agrees on claimable rows', async () => {
    const db = new FakeDb();
    // proj-1 runs a custom workflow where pending_dev belongs to the
    // tester instead of the engineer; proj-2 keeps the built-in roles.
    db.seedActiveWorkflow('proj-1', { pending_dev: { role: 'tester' } });
    db.seedActiveWorkflow('proj-2');
    const pm = { actorId: 'pm-1', actorRoles: ['pm'] };
    const a = await createTicket(db, { ...pm, title: 'a', description: 'd', projectId: 'proj-1' });
    const b = await createTicket(db, { ...pm, title: 'b', description: 'd', projectId: 'proj-2' });
    for (const t of [a, b]) {
      await tickets.transitionTicket(db, t.ticket.id, { actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'decomposing', reason: '' });
      await tickets.transitionTicket(db, t.ticket.id, {
        actorId: 'leader-1', actorRoles: ['leader'], toStatus: 'pending_dev', reason: 'done', handoff: 'work list',
      });
    }
    const rows = await tickets.listTickets(db, null, undefined, undefined);
    const step = (attached, id) => attached.find((r) => r.id === id).next_transition;
    const forTester = await tickets.attachNextTransitions(db, rows, ['tester']);
    assert.deepEqual(step(forTester, a.ticket.id), {
      to: 'in_dev', role: 'tester', kind: 'pickup', requires_reason: false, requires_handoff: false,
    });
    assert.equal(step(forTester, b.ticket.id), null);
    const forEngineer = await tickets.attachNextTransitions(db, rows, ['engineer']);
    assert.equal(step(forEngineer, a.ticket.id), null);
    assert.deepEqual(step(forEngineer, b.ticket.id), {
      to: 'in_dev', role: 'engineer', kind: 'pickup', requires_reason: false, requires_handoff: false,
    });

    // The queue and the list agree on every claimable row: the same
    // ticket shows the same next step on its status tab and on
    // Claimable.
    for (const roles of [['leader', 'engineer'], ['tester']]) {
      const queue = await tickets.listClaimable(db, roles);
      const attached = await tickets.attachNextTransitions(db, rows, roles);
      for (const q of queue) {
        assert.deepEqual(step(attached, q.id), q.next_transition, `claimable row ${q.id} for ${roles}`);
      }
    }
  });

  await ok('next step: the queue and the list agree on reclaim rows (ticket c1ff08e3)', async () => {
    const db = new FakeDb();
    const inDev = db.seedTicket({ status: 'in_dev' });
    const inReview = db.seedTicket({ status: 'in_review' });
    const rows = await tickets.listTickets(db, null, undefined, undefined);
    const step = (attached, id) => attached.find((r) => r.id === id).next_transition;
    for (const roles of [['engineer'], ['reviewer'], ['engineer', 'reviewer']]) {
      const queue = await tickets.listClaimable(db, roles);
      const attached = await tickets.attachNextTransitions(db, rows, roles);
      for (const q of queue) {
        assert.deepEqual(step(attached, q.id), q.next_transition, `reclaim row ${q.id} for ${roles}`);
      }
    }
    // The engineer sees the in_dev reclaim row and nothing else; the
    // reviewer sees the in_review one.
    assert.deepEqual((await tickets.listClaimable(db, ['engineer'])).map((q) => q.id), [inDev.id]);
    assert.deepEqual((await tickets.listClaimable(db, ['reviewer'])).map((q) => q.id), [inReview.id]);
  });

  await ok('closure guard (ticket 0ae37c3b): move to delivered with open Tasks is 409 tasks_incomplete, names them, and writes no history row', async () => {
    const db = new FakeDb();
    const ticket = db.seedTicket({ status: 'deploying' });
    db.seedTask({ ticket_id: ticket.id, title: 'Draft spec', sort_order: 0 });
    db.seedTask({ ticket_id: ticket.id, title: 'Wireframes', sort_order: 1 });
    const res = await tickets.transitionTicket(db, ticket.id, {
      actorId: 'ops-1', actorRoles: ['deployer'], toStatus: 'delivered',
      reason: 'v1.2.0 verified in prod', handoff: '',
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 409);
    assert.equal(res.error, 'tasks_incomplete');
    assert.ok(res.message.includes('2 task(s) still open'), res.message);
    assert.ok(res.message.includes('Draft spec'), res.message);
    assert.ok(res.message.includes('Wireframes'), res.message);
    // The ticket does not move, and the blocked attempt writes no
    // history row (ticket a0767724); the reason travels in the 409
    // response instead.
    assert.equal(res.transition, undefined);
    const stored = db.tickets.find((t) => t.id === ticket.id);
    assert.equal(stored.status, 'deploying');
    const rejected = db.transitions.filter((tr) => tr.result === 'rejected' && tr.to_status === 'delivered');
    assert.equal(rejected.length, 0);
  });

  await ok('closure guard (ticket 0ae37c3b): the message names up to 5 open Tasks, then "and N more"', async () => {
    const db = new FakeDb();
    const ticket = db.seedTicket({ status: 'deploying' });
    for (let i = 1; i <= 7; i++) {
      db.seedTask({ ticket_id: ticket.id, title: `Task ${i}`, sort_order: i - 1 });
    }
    const res = await tickets.transitionTicket(db, ticket.id, {
      actorId: 'ops-1', actorRoles: ['deployer'], toStatus: 'delivered',
      reason: 'v1.2.0 verified in prod', handoff: '',
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 409);
    assert.ok(res.message.includes('7 task(s) still open'), res.message);
    for (let i = 1; i <= 5; i++) assert.ok(res.message.includes(`Task ${i}`), res.message);
    assert.ok(res.message.includes('and 2 more'), res.message);
    assert.ok(!res.message.includes('Task 6'), res.message);
    assert.ok(!res.message.includes('Task 7'), res.message);
  });

  await ok('pickup (ticket b6fdf0c2): a stored-Default ticket records developer_id; a custom-workflow ticket does not', async () => {
    const db = new FakeDb();
    // A stored workflow whose definition matches the built-in one is
    // the Default definition for ownership (D1): the pickup records
    // the developer even though the ticket carries a workflow_id —
    // before this fix every stored-Default ticket took the custom
    // path and developer_id stayed null.
    const wf = db.seedActiveWorkflow('proj-1');
    const stored = db.seedTicket({ status: 'pending_dev', workflow_id: wf.id });
    const picked = await tickets.transitionTicket(db, stored.id, { actorId: 'dev-1', actorRoles: ['engineer'], toStatus: 'in_dev' });
    assert.equal(picked.ok, true, JSON.stringify(picked));
    assert.equal(picked.ticket.assignee_id, 'dev-1');
    assert.equal(picked.ticket.developer_id, 'dev-1');
    // No workflow at all keeps the built-in ownership (the NULL case).
    const plain = db.seedTicket({ status: 'pending_dev' });
    const plainPicked = await tickets.transitionTicket(db, plain.id, { actorId: 'dev-2', actorRoles: ['engineer'], toStatus: 'in_dev' });
    assert.equal(plainPicked.ok, true, JSON.stringify(plainPicked));
    assert.equal(plainPicked.ticket.developer_id, 'dev-2');
    // A genuinely custom flow never records a developer: the
    // Prototype flow pickup assigns the actor and leaves
    // developer_id null.
    const prototypeFlow = {
      name: 'Prototype flow',
      states: [
        { code: 'requirement', label: 'Requirement', sort_order: 0, is_start: true, is_terminal: false },
        { code: 'prototype', label: 'Prototype', sort_order: 1, is_start: false, is_terminal: false },
        { code: 'delivered', label: 'Delivered', sort_order: 2, is_start: false, is_terminal: true },
      ],
      transitions: [
        { from: 'requirement', to: 'prototype', role: 'pm', requiresReason: false, requiresHandoff: false, kind: 'forward', selfCheck: false },
        { from: 'prototype', to: 'delivered', role: 'ui_ux', requiresReason: false, requiresHandoff: false, kind: 'pickup', selfCheck: false },
      ],
      roles: {
        requirement: { role: 'pm', responsibilities: 'Describe the requirement, then send it to prototyping.' },
        prototype: { role: 'ui_ux', responsibilities: 'Build the prototype so the user can see the feature early.' },
        delivered: { role: null, responsibilities: 'Terminal state. The work is delivered; no further action.' },
      },
    };
    const pwf = db.seedCustomWorkflow(prototypeFlow, 'proj-1');
    const created = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 'Search filters prototype',
      description: 'Prototype first, spec later.', projectId: 'proj-1', workflowId: pwf.id,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const toPrototype = await tickets.transitionTicket(db, created.ticket.id, { actorId: 'pm-1', actorRoles: ['pm'], toStatus: 'prototype' });
    assert.equal(toPrototype.ok, true, JSON.stringify(toPrototype));
    const done = await tickets.transitionTicket(db, created.ticket.id, { actorId: 'ux-1', actorRoles: ['ui_ux'], toStatus: 'delivered' });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(done.ticket.assignee_id, 'ux-1');
    assert.equal(done.ticket.developer_id, null);
  });

  await ok('self-check (ticket b6fdf0c2): the developer cannot claim or move into review/test/deploy on a Default ticket', async () => {
    const db = new FakeDb();
    const created = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'],
      title: 'Add ticket search', description: 'Goal, scope and acceptance criteria.',
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const id = created.ticket.id;
    // Drive to pending_review with dev-1 as the developer; the
    // pickup records them (D1).
    const steps = [
      ['leader-1', 'leader', 'decomposing', '', ''],
      ['leader-1', 'leader', 'pending_dev', '', 'Work list: 1) search index 2) filters'],
      ['dev-1', 'engineer', 'in_dev', '', ''],
      ['dev-1', 'engineer', 'pending_review', 'done', 'Changed: search index + filters; tests: unit 12 pass'],
    ];
    for (const [actorId, actorRole, to, reason, handoff] of steps) {
      const res = await tickets.transitionTicket(db, id, { actorId, actorRoles: [actorRole], toStatus: to, reason, handoff });
      assert.equal(res.ok, true, `step to ${to} failed: ${res.message || ''}`);
    }
    assert.equal((await tickets.getTicket(db, id)).developer_id, 'dev-1');
    // The developer may not claim the review ...
    const claimReview = await tickets.claimTicket(db, id, { actorId: 'dev-1', actorRoles: ['reviewer'] });
    assert.equal(claimReview.ok, false);
    assert.equal(claimReview.status, 403);
    assert.equal(claimReview.error, 'self_work');
    // ... nor transition into review.
    const moveReview = await tickets.transitionTicket(db, id, { actorId: 'dev-1', actorRoles: ['reviewer'], toStatus: 'in_review' });
    assert.equal(moveReview.ok, false);
    assert.equal(moveReview.status, 403);
    assert.equal(moveReview.error, 'self_work');
    // Another reviewer may pick it up; the developer stays recorded.
    const revPicked = await tickets.transitionTicket(db, id, { actorId: 'rev-2', actorRoles: ['reviewer'], toStatus: 'in_review' });
    assert.equal(revPicked.ok, true, JSON.stringify(revPicked));
    assert.equal(revPicked.ticket.developer_id, 'dev-1');
    const toPendingTest = await tickets.transitionTicket(db, id, { actorId: 'rev-2', actorRoles: ['reviewer'], toStatus: 'pending_test', reason: 'looks good' });
    assert.equal(toPendingTest.ok, true, JSON.stringify(toPendingTest));
    const claimTest = await tickets.claimTicket(db, id, { actorId: 'dev-1', actorRoles: ['tester'] });
    assert.equal(claimTest.ok, false);
    assert.equal(claimTest.error, 'self_work');
    const qaPicked = await tickets.transitionTicket(db, id, { actorId: 'qa-1', actorRoles: ['tester'], toStatus: 'in_test' });
    assert.equal(qaPicked.ok, true, JSON.stringify(qaPicked));
    const toPendingDeploy = await tickets.transitionTicket(db, id, { actorId: 'qa-1', actorRoles: ['tester'], toStatus: 'pending_deploy', reason: 'all tests pass' });
    assert.equal(toPendingDeploy.ok, true, JSON.stringify(toPendingDeploy));
    const claimDeploy = await tickets.claimTicket(db, id, { actorId: 'dev-1', actorRoles: ['deployer'] });
    assert.equal(claimDeploy.ok, false);
    assert.equal(claimDeploy.error, 'self_work');
  });

  await ok('return (ticket b6fdf0c2): a returned Default ticket goes back to its developer; a custom return is unassigned', async () => {
    const db = new FakeDb();
    const created = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'],
      title: 'Add ticket search', description: 'Goal, scope and acceptance criteria.',
    });
    const id = created.ticket.id;
    const steps = [
      ['leader-1', 'leader', 'decomposing', '', ''],
      ['leader-1', 'leader', 'pending_dev', '', 'Work list'],
      ['dev-1', 'engineer', 'in_dev', '', ''],
      ['dev-1', 'engineer', 'pending_review', 'done', 'Changed: search index; tests pass'],
      ['rev-2', 'reviewer', 'in_review', '', ''],
    ];
    for (const [actorId, actorRole, to, reason, handoff] of steps) {
      const res = await tickets.transitionTicket(db, id, { actorId, actorRoles: [actorRole], toStatus: to, reason, handoff });
      assert.equal(res.ok, true, `step to ${to} failed: ${res.message || ''}`);
    }
    // Failed review sends the ticket back to its developer, not to
    // the queue: the developer resumes directly, no re-claim needed.
    const returned = await tickets.transitionTicket(db, id, { actorId: 'rev-2', actorRoles: ['reviewer'], toStatus: 'in_dev', reason: 'fix the null check' });
    assert.equal(returned.ok, true, JSON.stringify(returned));
    assert.equal(returned.ticket.status, 'in_dev');
    assert.equal(returned.ticket.assignee_id, 'dev-1');
    assert.equal(returned.ticket.developer_id, 'dev-1');
    // A return in a custom flow hands off unassigned: there is no
    // developer to return to.
    const cwf = db.seedCustomWorkflow(REVIEW_FLOW, null);
    const custom = db.seedTicket({ status: 'checking', workflow_id: cwf.id });
    custom.assignee_id = 'worker-1';
    const customReturned = await tickets.transitionTicket(db, custom.id, { actorId: 'worker-1', actorRoles: ['worker'], toStatus: 'doing', reason: 'needs rework' });
    assert.equal(customReturned.ok, true, JSON.stringify(customReturned));
    assert.equal(customReturned.ticket.status, 'doing');
    assert.equal(customReturned.ticket.assignee_id, null);
    assert.equal(customReturned.ticket.developer_id, null);
  });

  await ok('claim (ticket b6fdf0c2): an in-place claim on a Default development state records the developer; other states and custom flows do not', async () => {
    const db = new FakeDb();
    const wf = db.seedActiveWorkflow('proj-1');
    // A pending-dev claim records the developer (D2).
    const waiting = db.seedTicket({ status: 'pending_dev', workflow_id: wf.id });
    const claimed = await tickets.claimTicket(db, waiting.id, { actorId: 'dev-1', actorRoles: ['engineer'] });
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
    assert.equal(claimed.ticket.assignee_id, 'dev-1');
    assert.equal(claimed.ticket.developer_id, 'dev-1');
    // A review claim does not: the claimer is the reviewer.
    const forReview = db.seedTicket({ status: 'pending_review', workflow_id: wf.id });
    const reviewClaim = await tickets.claimTicket(db, forReview.id, { actorId: 'rev-2', actorRoles: ['reviewer'] });
    assert.equal(reviewClaim.ok, true, JSON.stringify(reviewClaim));
    assert.equal(reviewClaim.ticket.assignee_id, 'rev-2');
    assert.equal(reviewClaim.ticket.developer_id, null);
    // An in_dev reclaim overwrites a stale developer: the claimer is
    // doing the rework now.
    const rework = db.seedTicket({ status: 'in_dev', workflow_id: wf.id });
    rework.developer_id = 'dev-old';
    const reclaimed = await tickets.claimTicket(db, rework.id, { actorId: 'dev-2', actorRoles: ['engineer'] });
    assert.equal(reclaimed.ok, true, JSON.stringify(reclaimed));
    assert.equal(reclaimed.ticket.assignee_id, 'dev-2');
    assert.equal(reclaimed.ticket.developer_id, 'dev-2');
    // A custom-workflow claim never records a developer.
    const cwf = db.seedCustomWorkflow(REVIEW_FLOW, null);
    const custom = db.seedTicket({ status: 'doing', workflow_id: cwf.id });
    const customClaim = await tickets.claimTicket(db, custom.id, { actorId: 'worker-1', actorRoles: ['worker'] });
    assert.equal(customClaim.ok, true, JSON.stringify(customClaim));
    assert.equal(customClaim.ticket.assignee_id, 'worker-1');
    assert.equal(customClaim.ticket.developer_id, null);
  });

  await ok('closure guard (ticket 0ae37c3b): delivered is allowed once all Tasks are Completed', async () => {
    const db = new FakeDb();
    const ticket = db.seedTicket({ status: 'deploying' });
    db.seedTask({ ticket_id: ticket.id, title: 'Draft spec', status: 'Completed' });
    db.seedTask({ ticket_id: ticket.id, title: 'Wireframes', status: 'Completed' });
    const res = await tickets.transitionTicket(db, ticket.id, {
      actorId: 'ops-1', actorRoles: ['deployer'], toStatus: 'delivered',
      reason: 'v1.2.0 verified in prod', handoff: '',
    });
    assert.equal(res.ok, true);
    assert.equal(res.ticket.status, 'delivered');
  });

  await ok('closure guard (ticket 0ae37c3b): non-terminal moves and cancel are not blocked by open Tasks', async () => {
    const db = new FakeDb();
    // Non-terminal: pending_review -> in_review (reviewer pickup)
    // with an open Task stays allowed.
    const moving = db.seedTicket({ status: 'pending_review' });
    db.seedTask({ ticket_id: moving.id, title: 'Draft spec' });
    const moved = await tickets.transitionTicket(db, moving.id, {
      actorId: 'rev-2', actorRoles: ['reviewer'], toStatus: 'in_review',
      reason: '', handoff: '',
    });
    assert.equal(moved.ok, true);
    assert.equal(moved.ticket.status, 'in_review');
    // Cancel: abandoning the ticket stays possible with open Tasks.
    const cancelling = db.seedTicket({ status: 'requirement' });
    db.seedTask({ ticket_id: cancelling.id, title: 'Draft spec' });
    const cancelled = await tickets.transitionTicket(db, cancelling.id, {
      actorId: 'pm-1', actorRoles: ['pm'], toStatus: 'cancelled',
      reason: 'No longer needed', handoff: '',
    });
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.ticket.status, 'cancelled');
  });

  await ok('onboarding sync (ticket 474f772a): a stale reported version blocks the claim with the current version', async () => {
    const db = new FakeDb();
    db.seedActiveWorkflow('proj-1');
    const ticket = db.seedTicket({ status: 'pending_dev', project_id: 'proj-1' });
    const current = await onboarding.computeOnboardingVersion(db, 'proj-1');
    assert.equal(current.ok, true, JSON.stringify(current));
    const blocked = await tickets.claimTicket(db, ticket.id, {
      actorId: 'dev-2', actorRoles: ['engineer'], onboardingVersion: 'deadbeef0000',
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 403);
    assert.equal(blocked.error, 'onboarding_stale');
    assert.equal(blocked.current_version, current.version);
    assert.ok(blocked.message.includes(current.version), 'the agent is told the current version to fetch');
    // The ticket is still unassigned: the block happens before the update.
    const stored = await tickets.getTicket(db, ticket.id);
    assert.equal(stored.assignee_id, null);
  });

  await ok('onboarding sync (ticket 474f772a): a matching reported version claims and records the sync row', async () => {
    const db = new FakeDb();
    db.seedActiveWorkflow('proj-1');
    const ticket = db.seedTicket({ status: 'pending_dev', project_id: 'proj-1' });
    const current = await onboarding.computeOnboardingVersion(db, 'proj-1');
    const res = await tickets.claimTicket(db, ticket.id, {
      actorId: 'dev-2', actorRoles: ['engineer'], onboardingVersion: current.version,
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.ticket.assignee_id, 'dev-2');
    const row = await onboarding.getSyncRow(db, { projectId: 'proj-1', userId: 'dev-2', role: 'engineer' });
    assert.ok(row, 'the sync row is recorded');
    assert.equal(row.synced_version, current.version);
  });

  await ok('onboarding sync (ticket 474f772a): a stored stale version blocks a version-less claim until re-sync', async () => {
    const db = new FakeDb();
    db.seedActiveWorkflow('proj-1');
    const ticket = db.seedTicket({ status: 'pending_dev', project_id: 'proj-1' });
    const current = await onboarding.computeOnboardingVersion(db, 'proj-1');
    await onboarding.recordSyncVersion(db, {
      projectId: 'proj-1', userId: 'dev-2', role: 'engineer', version: 'deadbeef0000',
    });
    const blocked = await tickets.claimTicket(db, ticket.id, { actorId: 'dev-2', actorRoles: ['engineer'] });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error, 'onboarding_stale');
    // Re-syncing (reporting the current version) unblocks the claim.
    const unblocked = await tickets.claimTicket(db, ticket.id, {
      actorId: 'dev-2', actorRoles: ['engineer'], onboardingVersion: current.version,
    });
    assert.equal(unblocked.ok, true, JSON.stringify(unblocked));
    assert.equal(unblocked.ticket.assignee_id, 'dev-2');
  });

  await ok('onboarding sync (ticket 474f772a): no version and no row is grandfathered, and a ticket without a project skips the gate', async () => {
    const db = new FakeDb();
    db.seedActiveWorkflow('proj-1');
    const ticket = db.seedTicket({ status: 'pending_dev', project_id: 'proj-1' });
    const res = await tickets.claimTicket(db, ticket.id, { actorId: 'dev-2', actorRoles: ['engineer'] });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(db.syncRows.length, 0, 'grandfathered: no version is written');
    const noProject = db.seedTicket({ status: 'pending_dev' });
    const plain = await tickets.claimTicket(db, noProject.id, { actorId: 'dev-3', actorRoles: ['engineer'] });
    assert.equal(plain.ok, true, JSON.stringify(plain));
  });

  await ok('onboarding sync (ticket 474f772a): a transition records a matching version and never blocks mid-work', async () => {
    const db = new FakeDb();
    db.seedActiveWorkflow('proj-1');
    const current = await onboarding.computeOnboardingVersion(db, 'proj-1');
    // A stale version on a transition is ignored, never blocks, never writes.
    const stale = db.seedTicket({ status: 'pending_dev', project_id: 'proj-1' });
    const movedStale = await tickets.transitionTicket(db, stale.id, {
      actorId: 'dev-2', actorRoles: ['engineer'], toStatus: 'in_dev',
      reason: '', handoff: '', onboardingVersion: 'deadbeef0000',
    });
    assert.equal(movedStale.ok, true, JSON.stringify(movedStale));
    assert.equal(movedStale.ticket.status, 'in_dev');
    assert.equal(db.syncRows.length, 0);
    // A current version on a transition is recorded.
    const fresh = db.seedTicket({ status: 'pending_dev', project_id: 'proj-1' });
    const moved = await tickets.transitionTicket(db, fresh.id, {
      actorId: 'dev-2', actorRoles: ['engineer'], toStatus: 'in_dev',
      reason: '', handoff: '', onboardingVersion: current.version,
    });
    assert.equal(moved.ok, true, JSON.stringify(moved));
    const row = await onboarding.getSyncRow(db, { projectId: 'proj-1', userId: 'dev-2', role: 'engineer' });
    assert.ok(row, 'the transition recorded the version');
    assert.equal(row.synced_version, current.version);
  });

  await ok('task counts (ticket 0ae37c3b): list and detail carry task_completed / task_total; 0/0 with no Tasks; completing a Task moves the count', async () => {
    const db = new FakeDb();
    const withTasks = db.seedTicket({ status: 'in_dev' });
    const withoutTasks = db.seedTicket({ status: 'requirement' });
    const done = db.seedTask({ ticket_id: withTasks.id, title: 'Draft spec', status: 'Completed' });
    const open = db.seedTask({ ticket_id: withTasks.id, title: 'Wireframes', status: 'Pending' });
    const rows = await tickets.listTickets(db, null);
    const rowWith = rows.find((t) => t.id === withTasks.id);
    const rowWithout = rows.find((t) => t.id === withoutTasks.id);
    assert.equal(rowWith.task_completed, 1);
    assert.equal(rowWith.task_total, 2);
    assert.equal(rowWithout.task_completed, 0);
    assert.equal(rowWithout.task_total, 0);
    const detail = await tickets.getTicketDetail(db, withTasks.id, { actorId: 'pm-1', actorRoles: ['pm'] });
    assert.equal(detail.ok, true);
    assert.equal(detail.ticket.task_completed, 1);
    assert.equal(detail.ticket.task_total, 2);
    // Completing the open Task moves the count (the update itself is
    // covered by server/tasks.test.js; the count query reads it).
    open.status = 'Completed';
    const detailAfter = await tickets.getTicketDetail(db, withTasks.id, { actorId: 'pm-1', actorRoles: ['pm'] });
    assert.equal(detailAfter.ticket.task_completed, 2);
    assert.equal(detailAfter.ticket.task_total, 2);
    assert.equal(done.status, 'Completed');
  });


  // ---- S2 Workspace enforcement (ticket fdc8d948) ----------------
  // Actor contexts are built by hand (the shape resolveActorContext
  // returns); HTTP routes pass req.actor into every call below.
  const s2Actor = ({ userId = 'user-1', memberOf = [], assignments = [], keyWorkspaceId = null, authType = 'session', adminSession = false, allWorkspaces = [], degraded = false } = {}) => ({
    user_id: userId,
    memberships: memberOf.map((id) => ({ workspace_id: id, project_id: 'proj-1', name: 'Default', is_default: true })),
    role_assignments: assignments,
    key_workspace_id: keyWorkspaceId,
    auth_type: authType,
    admin_session: adminSession,
    all_workspaces: allWorkspaces,
    ...(degraded ? { degraded: true } : {}),
  });
  // Two Workspaces in two Projects, one ticket each, plus a legacy
  // NULL-workspace ticket (decision 1: visible to everyone).
  const s2TwoWorkspaces = () => {
    const db = new FakeDb();
    db.seedWorkspace({ id: 'ws-a', project_id: 'proj-1' });
    db.seedWorkspace({ id: 'ws-b', project_id: 'proj-2' });
    const inA = db.seedTicket({ id: 't-a', status: 'pending_dev', project_id: 'proj-1', workspace_id: 'ws-a' });
    const inB = db.seedTicket({ id: 't-b', status: 'pending_dev', project_id: 'proj-2', workspace_id: 'ws-b' });
    const legacy = db.seedTicket({ id: 't-legacy', status: 'pending_dev' });
    return { db, inA, inB, legacy };
  };

  await ok('S2: two-Workspace isolation — list, detail, history and queue exclude the other Workspace, both directions', async () => {
    const { db, inA, inB, legacy } = s2TwoWorkspaces();
    const memberA = s2Actor({ userId: 'eng-a', memberOf: ['ws-a'] });
    const memberB = s2Actor({ userId: 'eng-b', memberOf: ['ws-b'] });
    const ids = (rows) => rows.map((r) => r.id).sort();
    assert.deepEqual(ids(await tickets.listTickets(db, null, null, null, memberA)), ['t-a', 't-legacy']);
    assert.deepEqual(ids(await tickets.listTickets(db, null, null, null, memberB)), ['t-b', 't-legacy']);
    // Queue (claimable) is filtered the same way.
    assert.deepEqual(ids(await tickets.listClaimable(db, ['engineer'], null, null, memberA)), ['t-a', 't-legacy']);
    assert.deepEqual(ids(await tickets.listClaimable(db, ['engineer'], null, null, memberB)), ['t-b', 't-legacy']);
    // Direct-ID detail/history: cross-Workspace is the same 404 as a
    // ticket that does not exist — never 403, no existence leak.
    for (const [actor, foreign, own] of [[memberA, inB, inA], [memberB, inA, inB]]) {
      const denied = await tickets.getTicketDetail(db, foreign.id, { actorId: actor.user_id, actorRoles: ['engineer'], actor });
      assert.deepEqual([denied.ok, denied.status, denied.error], [false, 404, 'ticket_not_found']);
      const missing = await tickets.getTicketDetail(db, 't-missing', { actorId: actor.user_id, actorRoles: ['engineer'], actor });
      assert.deepEqual([missing.status, missing.error], [denied.status, denied.error]);
      const deniedHistory = await tickets.getTicketTransitions(db, foreign.id, { actorId: actor.user_id, actorRoles: ['engineer'], actor });
      assert.deepEqual([deniedHistory.ok, deniedHistory.status], [false, 404]);
      const ownDetail = await tickets.getTicketDetail(db, own.id, { actorId: actor.user_id, actorRoles: ['engineer'], actor });
      assert.equal(ownDetail.ok, true);
      const legacyDetail = await tickets.getTicketDetail(db, legacy.id, { actorId: actor.user_id, actorRoles: ['engineer'], actor });
      assert.equal(legacyDetail.ok, true, 'legacy ticket stays readable (decision 1)');
    }
  });

  await ok('S2: cross-Workspace claim, transition and plan are 404 and write no history', async () => {
    const { db, inA, inB } = s2TwoWorkspaces();
    const memberA = s2Actor({ userId: 'eng-a', memberOf: ['ws-a'] });
    const claim = await tickets.claimTicket(db, inB.id, { actorId: 'eng-a', actorRoles: ['engineer'], actor: memberA });
    assert.deepEqual([claim.ok, claim.status, claim.error], [false, 404, 'ticket_not_found']);
    const move = await tickets.transitionTicket(db, inB.id, {
      actorId: 'eng-a', actorRoles: ['engineer'], toStatus: 'in_dev', reason: 'pickup', actor: memberA,
    });
    assert.deepEqual([move.ok, move.status, move.error], [false, 404, 'ticket_not_found']);
    const plan = await tickets.updateTicketPlan(db, inB.id, {
      actorId: 'lead-a', actorRoles: ['leader'], dependsOn: [], files: [], actor: memberA,
    });
    assert.deepEqual([plan.ok, plan.status, plan.error], [false, 404, 'ticket_not_found']);
    assert.equal(db.transitions.length, 0, 'no history row for a refused cross-Workspace act');
    assert.equal(db.tickets.find((t) => t.id === inB.id).assignee_id, null);
    // Own Workspace still works end to end (default-Workspace
    // regression: claim then pickup, two verified steps).
    const ownClaim = await tickets.claimTicket(db, inA.id, { actorId: 'eng-a', actorRoles: ['engineer'], actor: memberA });
    assert.equal(ownClaim.ok, true, JSON.stringify(ownClaim));
    const ownMove = await tickets.transitionTicket(db, inA.id, {
      actorId: 'eng-a', actorRoles: ['engineer'], toStatus: 'in_dev', reason: 'pickup', actor: memberA,
    });
    assert.equal(ownMove.ok, true, JSON.stringify(ownMove));
  });

  await ok('S2: a scoped key cannot read or act in another Workspace even when its user belongs to both (decision 6)', async () => {
    const { db, inA, inB, legacy } = s2TwoWorkspaces();
    const scopedA = s2Actor({ userId: 'eng-both', memberOf: ['ws-a', 'ws-b'], keyWorkspaceId: 'ws-a', authType: 'api_key' });
    const ids = (await tickets.listTickets(db, null, null, null, scopedA)).map((r) => r.id).sort();
    assert.deepEqual(ids, ['t-a', 't-legacy']);
    const denied = await tickets.getTicketDetail(db, inB.id, { actorId: 'eng-both', actorRoles: ['engineer'], actor: scopedA });
    assert.equal(denied.status, 404);
    const claim = await tickets.claimTicket(db, inB.id, { actorId: 'eng-both', actorRoles: ['engineer'], actor: scopedA });
    assert.equal(claim.status, 404);
    const ownClaim = await tickets.claimTicket(db, inA.id, { actorId: 'eng-both', actorRoles: ['engineer'], actor: scopedA });
    assert.equal(ownClaim.ok, true, JSON.stringify(ownClaim));
    // Legacy NULL-scope key reaches legacy-unscoped data only.
    const nullKey = s2Actor({ userId: 'eng-legacy', memberOf: ['ws-a', 'ws-b'], keyWorkspaceId: null, authType: 'api_key' });
    assert.deepEqual((await tickets.listTickets(db, null, null, null, nullKey)).map((r) => r.id), ['t-legacy']);
    assert.equal((await tickets.getTicketDetail(db, inA.id, { actorId: 'eng-legacy', actorRoles: ['engineer'], actor: nullKey })).status, 404);
    const legacyClaim = await tickets.claimTicket(db, legacy.id, { actorId: 'eng-legacy', actorRoles: ['engineer'], actor: nullKey });
    assert.equal(legacyClaim.ok, true, JSON.stringify(legacyClaim));
  });

  await ok('S2: a non-member maintainer (no admin-session oversight context) gets the same 404 as anyone else (decision 3)', async () => {
    const { db, inA } = s2TwoWorkspaces();
    // Admin account role, member of nothing: Workspace-private data
    // is invisible. (Dylan's human admin is backfilled into every
    // default Workspace, so his session is unaffected.)
    const maintainer = s2Actor({ userId: 'maintainer-1', memberOf: [] });
    assert.deepEqual((await tickets.listTickets(db, null, null, null, maintainer)).map((r) => r.id), ['t-legacy']);
    const denied = await tickets.getTicketDetail(db, inA.id, { actorId: 'maintainer-1', actorRoles: ['admin'], actor: maintainer });
    assert.deepEqual([denied.ok, denied.status, denied.error], [false, 404, 'ticket_not_found']);
    const move = await tickets.transitionTicket(db, inA.id, {
      actorId: 'maintainer-1', actorRoles: ['admin'], toStatus: 'cancelled', reason: 'cleanup', actor: maintainer,
    });
    assert.equal(move.status, 404);
  });

  // ---- Admin-session read-only oversight (ticket 26fed9ef) ------
  // Dylan directive 2026-12-22 option B: a human admin session
  // reads every Workspace (partner ws-b here) without joining it;
  // every mutation refusal is byte-identical to decision 3.
  const oversightActor = () => s2Actor({
    userId: 'dylan-admin', memberOf: ['ws-a'], adminSession: true,
    allWorkspaces: [
      { workspace_id: 'ws-a', project_id: 'proj-1', name: 'Default', is_default: true },
      { workspace_id: 'ws-b', project_id: 'proj-2', name: 'youtube-james', is_default: false },
    ],
  });

  await ok('26fed9ef: admin session lists, opens and reads history of a partner Workspace ticket; queue/next-step offer nothing', async () => {
    const { db, inB } = s2TwoWorkspaces();
    db.transitions.push({
      id: 'tr-b', ticket_id: 't-b', actor_id: 'eng-b', actor_role: 'engineer',
      from_status: 'requirement', to_status: 'pending_dev', reason: '', handoff: '', result: 'applied',
    });
    const admin = oversightActor();
    const ids = (rows) => rows.map((r) => r.id).sort();
    assert.deepEqual(ids(await tickets.listTickets(db, null, null, null, admin)), ['t-a', 't-b', 't-legacy']);
    const detail = await tickets.getTicketDetail(db, inB.id, { actorId: 'dylan-admin', actorRoles: ['admin', 'pm'], actor: admin });
    assert.equal(detail.ok, true, JSON.stringify(detail));
    assert.equal(detail.ticket.transitions.length, 1, 'history rides along');
    const history = await tickets.getTicketTransitions(db, inB.id, { actorId: 'dylan-admin', actorRoles: ['admin', 'pm'], actor: admin });
    assert.equal(history.ok, true);
    assert.equal(history.transitions.length, 1);
    // The claimable queue and the list next-step are action
    // offerings: membership-gated, so the partner row is absent /
    // null even though the read list carries it.
    assert.deepEqual(ids(await tickets.listClaimable(db, ['engineer'], null, null, admin)), ['t-a', 't-legacy']);
    const rows = await tickets.attachNextTransitions(
      db, await tickets.listTickets(db, null, null, null, admin), ['admin', 'pm', 'engineer'], admin
    );
    assert.equal(rows.find((r) => r.id === 't-b').next_transition, null);
    assert.ok(rows.find((r) => r.id === 't-a').next_transition, 'member row keeps its next step');
  });

  await ok('26fed9ef: admin non-member claim/transition/plan/waiting/create refusals are unchanged 404s, no history written', async () => {
    const { db, inB } = s2TwoWorkspaces();
    const admin = oversightActor();
    const roles = ['admin', 'pm', 'leader', 'engineer'];
    const claim = await tickets.claimTicket(db, inB.id, { actorId: 'dylan-admin', actorRoles: roles, actor: admin });
    assert.deepEqual([claim.ok, claim.status, claim.error], [false, 404, 'ticket_not_found']);
    const move = await tickets.transitionTicket(db, inB.id, {
      actorId: 'dylan-admin', actorRoles: roles, toStatus: 'in_dev', reason: 'pickup', actor: admin,
    });
    assert.deepEqual([move.ok, move.status, move.error], [false, 404, 'ticket_not_found']);
    const cancel = await tickets.transitionTicket(db, inB.id, {
      actorId: 'dylan-admin', actorRoles: roles, toStatus: 'cancelled', reason: 'cleanup', actor: admin,
    });
    assert.equal(cancel.status, 404, 'even PM cancel does not break glass');
    const plan = await tickets.updateTicketPlan(db, inB.id, {
      actorId: 'dylan-admin', actorRoles: roles, dependsOn: [], files: [], actor: admin,
    });
    assert.deepEqual([plan.ok, plan.status, plan.error], [false, 404, 'ticket_not_found']);
    const waiting = await tickets.updateTicketWaiting(db, inB.id, {
      actorId: 'dylan-admin', actorRoles: roles, waitingOn: 'dylan', reason: 'decision', actor: admin,
    });
    assert.deepEqual([waiting.ok, waiting.status, waiting.error], [false, 404, 'ticket_not_found']);
    const created = await createTicket(db, {
      actorId: 'dylan-admin', actorRoles: roles, title: 'Into partner', description: 'x',
      projectId: 'proj-2', workspaceId: 'ws-b', actor: admin,
    });
    assert.deepEqual([created.ok, created.status, created.error], [false, 404, 'workspace_not_found']);
    assert.equal(db.transitions.length, 0, 'no history row for any refused oversight act');
    assert.equal(db.tickets.find((t) => t.id === inB.id).assignee_id, null);
  });

  await ok('26fed9ef: admin-owned API keys and a degraded admin context get no widening; non-admin unchanged', async () => {
    const { db, inB } = s2TwoWorkspaces();
    const ids = (rows) => rows.map((r) => r.id).sort();
    // Scoped key owned by the admin: its one Workspace only.
    const scopedKey = s2Actor({ userId: 'dylan-admin', memberOf: ['ws-a', 'ws-b'], keyWorkspaceId: 'ws-a', authType: 'api_key' });
    assert.deepEqual(ids(await tickets.listTickets(db, null, null, null, scopedKey)), ['t-a', 't-legacy']);
    assert.equal((await tickets.getTicketDetail(db, inB.id, { actorId: 'dylan-admin', actorRoles: ['admin'], actor: scopedKey })).status, 404);
    // Legacy NULL-scope key owned by the admin: legacy data only.
    const legacyKey = s2Actor({ userId: 'dylan-admin', memberOf: ['ws-a', 'ws-b'], keyWorkspaceId: null, authType: 'api_key' });
    assert.deepEqual(ids(await tickets.listTickets(db, null, null, null, legacyKey)), ['t-legacy']);
    // Degraded context fails closed even if a flag were present:
    // memberships unknown, no oversight list is trusted.
    const degraded = s2Actor({
      userId: 'dylan-admin', memberOf: [], adminSession: true, degraded: true,
      allWorkspaces: [{ workspace_id: 'ws-b', project_id: 'proj-2', name: 'youtube-james', is_default: false }],
    });
    assert.deepEqual(ids(await tickets.listTickets(db, null, null, null, degraded)), ['t-legacy']);
    assert.equal((await tickets.getTicketDetail(db, inB.id, { actorId: 'dylan-admin', actorRoles: ['admin'], actor: degraded })).status, 404);
    // Non-admin session member of ws-a: exactly S2.
    const memberA = s2Actor({ userId: 'eng-a', memberOf: ['ws-a'] });
    assert.deepEqual(ids(await tickets.listTickets(db, null, null, null, memberA)), ['t-a', 't-legacy']);
  });

  await ok('S2: Topic Selection PM cannot act as Video Production PM and vice versa — claim, transition, create', async () => {
    const db = new FakeDb();
    db.seedWorkspace({ id: 'ws-yt', project_id: 'proj-1' });
    // One Workspace, two workflows (the merged YouTube shape S5
    // produces), each with a PM-owned claimable state.
    const topicWf = db.seedCustomWorkflow({
      name: 'YouTube Topic Selection',
      states: [
        { code: 'scanning', is_start: true, is_terminal: false },
        { code: 'decision', is_start: false, is_terminal: false },
        { code: 'feedback', is_start: false, is_terminal: true },
      ],
      transitions: [
        { from: 'scanning', to: 'decision', role: 'worker' },
        { from: 'decision', to: 'feedback', role: 'pm' },
        { from: 'decision', to: 'cancelled', role: 'pm' },
      ],
      roles: {
        scanning: { role: 'worker', responsibilities: 'Scan' },
        decision: { role: 'pm', responsibilities: 'Decide' },
        feedback: { role: null, responsibilities: 'Done' },
      },
    }, 'proj-1');
    const prodWf = db.seedCustomWorkflow({
      name: 'YouTube Video Production',
      states: [
        { code: 'topic_selection', is_start: true, is_terminal: false },
        { code: 'script', is_start: false, is_terminal: false },
        { code: 'published', is_start: false, is_terminal: true },
      ],
      transitions: [
        { from: 'topic_selection', to: 'script', role: 'pm' },
        { from: 'topic_selection', to: 'cancelled', role: 'pm' },
        { from: 'script', to: 'published', role: 'engineer' },
      ],
      roles: {
        topic_selection: { role: 'pm', responsibilities: 'Confirm topic' },
        script: { role: 'engineer', responsibilities: 'Write' },
        published: { role: null, responsibilities: 'Done' },
      },
    }, 'proj-1');
    db.workspaceRoleAssignments.push(
      { workspace_id: 'ws-yt', workflow_id: topicWf.id, user_id: 'pm-topic', role: 'pm' },
      { workspace_id: 'ws-yt', workflow_id: prodWf.id, user_id: 'pm-prod', role: 'pm' },
    );
    const topicPm = s2Actor({
      userId: 'pm-topic', memberOf: ['ws-yt'],
      assignments: [{ workspace_id: 'ws-yt', workflow_id: topicWf.id, role: 'pm' }],
    });
    const prodPm = s2Actor({
      userId: 'pm-prod', memberOf: ['ws-yt'],
      assignments: [{ workspace_id: 'ws-yt', workflow_id: prodWf.id, role: 'pm' }],
    });
    const topicTicket = db.seedTicket({
      id: 't-topic', status: 'decision', project_id: 'proj-1', workspace_id: 'ws-yt', workflow_id: topicWf.id,
    });
    const prodTicket = db.seedTicket({
      id: 't-prod', status: 'topic_selection', project_id: 'proj-1', workspace_id: 'ws-yt', workflow_id: prodWf.id,
    });
    // Claim: each PM is refused on the other's workflow (403 — the
    // ticket is visible, the scoped role is what is missing).
    const crossClaim1 = await tickets.claimTicket(db, prodTicket.id, { actorId: 'pm-topic', actorRoles: ['pm'], actor: topicPm });
    assert.deepEqual([crossClaim1.ok, crossClaim1.status, crossClaim1.error], [false, 403, 'wrong_role']);
    const crossClaim2 = await tickets.claimTicket(db, topicTicket.id, { actorId: 'pm-prod', actorRoles: ['pm'], actor: prodPm });
    assert.deepEqual([crossClaim2.ok, crossClaim2.status, crossClaim2.error], [false, 403, 'wrong_role']);
    assert.equal((await tickets.claimTicket(db, topicTicket.id, { actorId: 'pm-topic', actorRoles: ['pm'], actor: topicPm })).ok, true);
    assert.equal((await tickets.claimTicket(db, prodTicket.id, { actorId: 'pm-prod', actorRoles: ['pm'], actor: prodPm })).ok, true);
    // Transition (PM cancel): same refusal both directions.
    const topicReq = db.seedTicket({ id: 't-topic-req', status: 'decision', project_id: 'proj-1', workspace_id: 'ws-yt', workflow_id: topicWf.id });
    const prodReq = db.seedTicket({ id: 't-prod-req', status: 'topic_selection', project_id: 'proj-1', workspace_id: 'ws-yt', workflow_id: prodWf.id });
    const crossMove1 = await tickets.transitionTicket(db, prodReq.id, {
      actorId: 'pm-topic', actorRoles: ['pm'], toStatus: 'cancelled', reason: 'not mine', actor: topicPm,
    });
    assert.deepEqual([crossMove1.ok, crossMove1.status, crossMove1.error], [false, 403, 'wrong_role']);
    const crossMove2 = await tickets.transitionTicket(db, topicReq.id, {
      actorId: 'pm-prod', actorRoles: ['pm'], toStatus: 'cancelled', reason: 'not mine', actor: prodPm,
    });
    assert.deepEqual([crossMove2.ok, crossMove2.status, crossMove2.error], [false, 403, 'wrong_role']);
    assert.equal((await tickets.transitionTicket(db, topicReq.id, {
      actorId: 'pm-topic', actorRoles: ['pm'], toStatus: 'cancelled', reason: 'mine', actor: topicPm,
    })).ok, true);
    // Create: naming the other's workflow is refused; own workflow
    // files into the Workspace.
    const crossCreate = await createTicket(db, {
      actorId: 'pm-topic', actorRoles: ['pm'], title: 'Production ticket', description: 'Goal, scope, acceptance.',
      projectId: 'proj-1', workflowId: prodWf.id, actor: topicPm,
    });
    assert.deepEqual([crossCreate.ok, crossCreate.status, crossCreate.error], [false, 403, 'wrong_role']);
    const ownCreate = await createTicket(db, {
      actorId: 'pm-prod', actorRoles: ['pm'], title: 'Production ticket', description: 'Goal, scope, acceptance.',
      projectId: 'proj-1', workflowId: prodWf.id, actor: prodPm,
    });
    assert.equal(ownCreate.ok, true, JSON.stringify(ownCreate));
    assert.equal(ownCreate.ticket.workspace_id, 'ws-yt');
  });

  await ok('S2: creation resolves the Workspace per decision 1 — default for members, identical 404 otherwise', async () => {
    const { db } = s2TwoWorkspaces();
    db.seedActiveWorkflow('proj-1');
    db.seedActiveWorkflow('proj-2');
    const memberA = s2Actor({ userId: 'pm-a', memberOf: ['ws-a'] });
    // Member filing under the Project lands in its default Workspace.
    const filed = await createTicket(db, {
      actorId: 'pm-a', actorRoles: ['pm'], title: 'In A', description: 'Goal, scope, acceptance.', projectId: 'proj-1', actor: memberA,
    });
    assert.equal(filed.ok, true, JSON.stringify(filed));
    assert.equal(filed.ticket.workspace_id, 'ws-a');
    // Non-member filing under proj-2, explicit foreign Workspace,
    // and a Workspace that does not exist: one identical refusal.
    const attempts = [
      { projectId: 'proj-2' },
      { workspaceId: 'ws-b' },
      { workspaceId: 'ws-missing' },
      { projectId: 'proj-2', workspaceId: 'ws-a' },
    ];
    for (const extra of attempts) {
      const denied = await createTicket(db, {
        actorId: 'pm-a', actorRoles: ['pm'], title: 'Nope', description: 'Goal, scope, acceptance.', actor: memberA, ...extra,
      });
      assert.deepEqual([denied.ok, denied.status, denied.error], [false, 404, 'workspace_not_found'], JSON.stringify(extra));
    }
    assert.equal(db.tickets.filter((t) => t.title === 'Nope').length, 0, 'nothing filed by a refused create');
    // No Project and no Workspace: 400 naming project_id, nothing
    // filed (ticket c9765876 — the orphan path is closed even for
    // a member actor).
    const legacyFiled = await createTicket(db, {
      actorId: 'pm-a', actorRoles: ['pm'], title: 'Legacy', description: 'Goal, scope, acceptance.', actor: memberA,
    });
    assert.deepEqual([legacyFiled.ok, legacyFiled.status, legacyFiled.error], [false, 400, 'bad_request']);
    assert.match(legacyFiled.message, /project_id/);
    assert.equal(db.tickets.filter((t) => t.title === 'Legacy').length, 0);
  });

  // Ticket c9765876: a create must never mint a ticket its creator
  // cannot read. Negative shapes first — every rejection leaves
  // the ticket count unchanged.
  await ok('create guard (c9765876): missing/out-of-scope creates are rejected and create nothing', async () => {
    const { db } = s2TwoWorkspaces();
    db.seedActiveWorkflow('proj-1');
    db.seedActiveWorkflow('proj-2');
    const before = db.tickets.length;
    const scopedKey = s2Actor({ userId: 'pm-key', memberOf: ['ws-a'], keyWorkspaceId: 'ws-a', authType: 'api_key' });
    // Scoped key, neither project_id nor workspace_id: the exact
    // 5caaea10 orphan shape.
    const orphan = await createTicket(db, {
      actorId: 'pm-key', actorRoles: ['pm'], title: 'Orphan', description: 'd', actor: scopedKey,
    });
    assert.deepEqual([orphan.ok, orphan.status, orphan.error], [false, 400, 'bad_request']);
    assert.match(orphan.message, /project_id/);
    // Scoped key into another project's Workspace (by project and
    // by explicit Workspace): existence-hiding 404.
    for (const extra of [{ projectId: 'proj-2' }, { workspaceId: 'ws-b' }, { projectId: 'proj-2', workspaceId: 'ws-b' }]) {
      const denied = await createTicket(db, {
        actorId: 'pm-key', actorRoles: ['pm'], title: 'Foreign', description: 'd', actor: scopedKey, ...extra,
      });
      assert.deepEqual([denied.ok, denied.status, denied.error], [false, 404, 'workspace_not_found'], JSON.stringify(extra));
    }
    // Session non-member: same 404.
    const outsider = s2Actor({ userId: 'pm-out', memberOf: [] });
    const nonMember = await createTicket(db, {
      actorId: 'pm-out', actorRoles: ['pm'], title: 'Foreign', description: 'd', projectId: 'proj-1', actor: outsider,
    });
    assert.deepEqual([nonMember.ok, nonMember.status, nonMember.error], [false, 404, 'workspace_not_found']);
    // Admin-session read oversight (26fed9ef) does not grant
    // create: a non-member admin session is refused the same way.
    const admin = s2Actor({
      userId: 'dylan-admin', memberOf: [], adminSession: true,
      allWorkspaces: [{ workspace_id: 'ws-a', project_id: 'proj-1' }, { workspace_id: 'ws-b', project_id: 'proj-2' }],
    });
    const adminCreate = await createTicket(db, {
      actorId: 'dylan-admin', actorRoles: ['admin', 'pm'], title: 'Foreign', description: 'd', projectId: 'proj-1', actor: admin,
    });
    assert.deepEqual([adminCreate.ok, adminCreate.status, adminCreate.error], [false, 404, 'workspace_not_found']);
    // Unknown project stays 400 unknown_project; archived stays
    // 409 project_archived (unchanged by the guard).
    const memberA = s2Actor({ userId: 'pm-a', memberOf: ['ws-a'] });
    const unknown = await createTicket(db, {
      actorId: 'pm-a', actorRoles: ['pm'], title: 'Bad', description: 'd', projectId: 'no-such-project', actor: memberA,
    });
    assert.deepEqual([unknown.ok, unknown.status, unknown.error], [false, 400, 'unknown_project']);
    db.projects.push({
      id: 'proj-arch', name: 'Archived', description: 'd', type: 'external',
      workflow_id: db.projects.find((p) => p.id === 'proj-1').workflow_id,
      archived_at: '2026-12-13T00:00:00.000Z', merged_into_project_id: 'proj-1',
    });
    db.seedWorkspace({ id: 'ws-arch', project_id: 'proj-arch' });
    const memberArch = s2Actor({ userId: 'pm-arch', memberOf: ['ws-arch'] });
    const archived = await createTicket(db, {
      actorId: 'pm-arch', actorRoles: ['pm'], title: 'Bad', description: 'd', projectId: 'proj-arch', actor: memberArch,
    });
    assert.deepEqual([archived.ok, archived.status, archived.error], [false, 409, 'project_archived']);
    assert.equal(db.tickets.length, before, 'no rejected create minted a ticket');
  });

  await ok('create guard (c9765876): accepted shapes resolve a project and read back for the creator', async () => {
    const { db } = s2TwoWorkspaces();
    db.seedActiveWorkflow('proj-1');
    db.seedActiveWorkflow('proj-2');
    const readBack = async (actor, id) => {
      const detail = await tickets.getTicketDetail(db, id, { actorId: actor.user_id, actorRoles: ['pm'], actor });
      assert.equal(detail.ok, true, `creator reads back ${id}: ${JSON.stringify(detail)}`);
      return detail.ticket;
    };
    // workspace_id only: names its Project.
    const memberA = s2Actor({ userId: 'pm-a', memberOf: ['ws-a'] });
    const byWorkspace = await createTicket(db, {
      actorId: 'pm-a', actorRoles: ['pm'], title: 'By workspace', description: 'd', workspaceId: 'ws-a', actor: memberA,
    });
    assert.equal(byWorkspace.ok, true, JSON.stringify(byWorkspace));
    assert.equal(byWorkspace.ticket.project_id, 'proj-1');
    assert.equal(byWorkspace.ticket.workspace_id, 'ws-a');
    await readBack(memberA, byWorkspace.ticket.id);
    // Normal project create, cross-project: a member of both
    // files into each and reads both back.
    const memberBoth = s2Actor({ userId: 'pm-both', memberOf: ['ws-a', 'ws-b'] });
    for (const [projectId, workspaceId] of [['proj-1', 'ws-a'], ['proj-2', 'ws-b']]) {
      const made = await createTicket(db, {
        actorId: 'pm-both', actorRoles: ['pm'], title: `In ${projectId}`, description: 'd', projectId, actor: memberBoth,
      });
      assert.equal(made.ok, true, JSON.stringify(made));
      assert.equal(made.ticket.project_id, projectId);
      assert.equal(made.ticket.workspace_id, workspaceId);
      await readBack(memberBoth, made.ticket.id);
    }
    // Scoped key into its own Workspace's project.
    const scopedKey = s2Actor({ userId: 'pm-key', memberOf: ['ws-a'], keyWorkspaceId: 'ws-a', authType: 'api_key' });
    const byKey = await createTicket(db, {
      actorId: 'pm-key', actorRoles: ['pm'], title: 'By key', description: 'd', projectId: 'proj-1', actor: scopedKey,
    });
    assert.equal(byKey.ok, true, JSON.stringify(byKey));
    await readBack(scopedKey, byKey.ticket.id);
  });

  // Ticket c9765876 review: assigned-project scope on create, and
  // degraded scoped keys fail closed on project/Workspace pairing.
  await ok('create guard (c9765876 review): assigned-project mismatch refused; matching assignment reads back route-shaped', async () => {
    const { db } = s2TwoWorkspaces();
    db.seedActiveWorkflow('proj-1');
    db.seedActiveWorkflow('proj-2');
    const before = db.tickets.length;
    // PM assigned to proj-1, member of both Workspaces: creating
    // into proj-2 (by project or by its Workspace) is the detail
    // route's 403 out_of_scope, refused before INSERT.
    const assigned = s2Actor({ userId: 'pm-assigned', memberOf: ['ws-a', 'ws-b'] });
    for (const extra of [{ projectId: 'proj-2' }, { workspaceId: 'ws-b' }]) {
      const denied = await createTicket(db, {
        actorId: 'pm-assigned', actorRoles: ['pm'], title: 'Foreign', description: 'd',
        actor: assigned, assignedProjectId: 'proj-1', ...extra,
      });
      assert.deepEqual([denied.ok, denied.status, denied.error], [false, 403, 'out_of_scope'], JSON.stringify(extra));
    }
    assert.equal(db.tickets.length, before, 'assigned-project mismatch minted nothing');
    // Matching assignment: create succeeds and the creator reads
    // it back through the route shape (assignedProjectId passed).
    const made = await createTicket(db, {
      actorId: 'pm-assigned', actorRoles: ['pm'], title: 'Own', description: 'd',
      projectId: 'proj-1', actor: assigned, assignedProjectId: 'proj-1',
    });
    assert.equal(made.ok, true, JSON.stringify(made));
    const detail = await tickets.getTicketDetail(db, made.ticket.id, {
      actorId: 'pm-assigned', actorRoles: ['pm'], assignedProjectId: 'proj-1', actor: assigned,
    });
    assert.equal(detail.ok, true, `route-shaped read-back: ${JSON.stringify(detail)}`);
    assert.equal(detail.ticket.project_id, 'proj-1');
  });

  await ok('create guard (c9765876 review): degraded scoped key cannot mint project/Workspace mismatch', async () => {
    const { db } = s2TwoWorkspaces();
    db.seedActiveWorkflow('proj-1');
    db.seedActiveWorkflow('proj-2');
    const before = db.tickets.length;
    const degradedKey = s2Actor({
      userId: 'pm-degraded', memberOf: [], keyWorkspaceId: 'ws-a', authType: 'api_key', degraded: true,
    });
    // Foreign project into the key Workspace, with and without
    // explicit workspace_id: existence-hiding 404, nothing made.
    for (const extra of [
      { projectId: 'proj-2', workspaceId: 'ws-a' },
      { projectId: 'proj-2' },
    ]) {
      const denied = await createTicket(db, {
        actorId: 'pm-degraded', actorRoles: ['pm'], title: 'Mismatch', description: 'd',
        actor: degradedKey, ...extra,
      });
      assert.deepEqual([denied.ok, denied.status, denied.error], [false, 404, 'workspace_not_found'], JSON.stringify(extra));
    }
    assert.equal(db.tickets.length, before, 'degraded mismatch minted nothing');
    // Migration window (Workspace tables missing): without an
    // assigned project there is no trusted source for the
    // pairing, so create fails closed instead of trusting the
    // caller's projectId.
    const originalQuery = db.query.bind(db);
    db.query = async (text, params) => {
      if (/FROM workspaces|workspace_members|workspace_role_assignments/.test(text)) {
        throw new Error('relation "workspaces" does not exist');
      }
      return originalQuery(text, params);
    };
    try {
      const unverifiable = await createTicket(db, {
        actorId: 'pm-degraded', actorRoles: ['pm'], title: 'Window', description: 'd',
        projectId: 'proj-2', actor: degradedKey,
      });
      assert.deepEqual([unverifiable.ok, unverifiable.status, unverifiable.error], [false, 404, 'workspace_not_found']);
    } finally {
      db.query = originalQuery;
    }
    assert.equal(db.tickets.length, before, 'unverifiable degraded create minted nothing');
    // The key Workspace's own project still creates under
    // degraded resolution and reads back for the key.
    const made = await createTicket(db, {
      actorId: 'pm-degraded', actorRoles: ['pm'], title: 'Own', description: 'd',
      projectId: 'proj-1', actor: degradedKey,
    });
    assert.equal(made.ok, true, JSON.stringify(made));
    assert.equal(made.ticket.workspace_id, 'ws-a');
    const detail = await tickets.getTicketDetail(db, made.ticket.id, {
      actorId: 'pm-degraded', actorRoles: ['pm'], actor: degradedKey,
    });
    assert.equal(detail.ok, true, `degraded creator reads back: ${JSON.stringify(detail)}`);
  });

  await ok('S2: claim blocks redact blockers in other Workspaces — no id, status or files leak', async () => {
    const { db } = s2TwoWorkspaces();
    const memberA = s2Actor({ userId: 'eng-a', memberOf: ['ws-a'] });
    // Dependency on a ticket in ws-b.
    const dependent = db.seedTicket({
      id: 't-dep', status: 'pending_dev', project_id: 'proj-1', workspace_id: 'ws-a', depends_on: ['t-b'],
    });
    const claim = await tickets.claimTicket(db, dependent.id, { actorId: 'eng-a', actorRoles: ['engineer'], actor: memberA });
    assert.equal(claim.ok, false);
    assert.equal(claim.error, 'dependency_unmet');
    assert.deepEqual(claim.blocking, [{ id: 'hidden', status: 'hidden' }]);
    assert.ok(!claim.message.includes('t-b'), 'blocker id not named');
    assert.ok(!claim.message.includes('pending_dev'), 'blocker status not named');
    // The queue view redacts the same way.
    const queue = await tickets.listClaimable(db, ['engineer'], null, null, memberA);
    const row = queue.find((r) => r.id === 't-dep');
    assert.deepEqual(row.claim_blocked.blocking, [{ id: 'hidden', status: 'hidden' }]);
    // File overlap with an in_dev ticket in ws-b.
    db.seedTicket({
      id: 't-b-dev', status: 'in_dev', project_id: 'proj-2', workspace_id: 'ws-b', files: ['server/secret.js'],
    });
    const overlapping = db.seedTicket({
      id: 't-overlap', status: 'pending_dev', project_id: 'proj-1', workspace_id: 'ws-a', files: ['server/secret.js'],
    });
    const conflict = await tickets.claimTicket(db, overlapping.id, { actorId: 'eng-a', actorRoles: ['engineer'], actor: memberA });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.error, 'file_conflict');
    assert.deepEqual(conflict.blocking, [{ id: 'hidden', status: 'hidden', files: [] }]);
    assert.ok(!conflict.message.includes('server/secret.js'), 'blocker files not named');
    assert.ok(!conflict.message.includes('t-b-dev'), 'blocker id not named');
  });

  await ok('S2: duplicate-implementation guard redacts a linked ticket in another Workspace', async () => {
    const { db } = s2TwoWorkspaces();
    db.seedActiveWorkflow('proj-1');
    const memberA = s2Actor({ userId: 'pm-a', memberOf: ['ws-a'] });
    // Visible prototype in ws-a whose linked ticket sits in ws-b:
    // the duplicate still blocks, but id and status stay hidden.
    db.seedTicket({ id: 't-b-impl', status: 'in_dev', project_id: 'proj-2', workspace_id: 'ws-b' });
    const foreignLinked = db.seedDocument({
      id: 'doc-foreign-linked', project_id: 'proj-1', workspace_id: 'ws-a', implementation_ticket_id: 't-b-impl',
    });
    const denied = await createTicket(db, {
      actorId: 'pm-a', actorRoles: ['pm'], title: 'Implement again', description: 'Goal, scope, acceptance.',
      projectId: 'proj-1', documentId: foreignLinked.id, actor: memberA,
    });
    assert.deepEqual([denied.ok, denied.status, denied.error], [false, 409, 'duplicate_implementation']);
    assert.ok(!denied.message.includes('t-b-impl'), 'linked ticket id not named');
    assert.ok(!denied.message.includes('in_dev'), 'linked ticket status not named');
    // A linked ticket the actor can see is still named, as before.
    const ownLinked = db.seedDocument({
      id: 'doc-own-linked', project_id: 'proj-1', workspace_id: 'ws-a', implementation_ticket_id: 't-a',
    });
    const named = await createTicket(db, {
      actorId: 'pm-a', actorRoles: ['pm'], title: 'Implement again', description: 'Goal, scope, acceptance.',
      projectId: 'proj-1', documentId: ownLinked.id, actor: memberA,
    });
    assert.equal(named.status, 409);
    assert.ok(named.message.includes('t-a'), 'visible linked ticket named');
    assert.ok(named.message.includes('pending_dev'), 'visible linked status named');
  });

  await ok('S2: degraded scoped key keeps writing — claim and create survive missing Workspace tables', async () => {
    const { db, inA } = s2TwoWorkspaces();
    db.seedActiveWorkflow('proj-1');
    // Migration window: every Workspace-table query throws.
    const originalQuery = db.query.bind(db);
    db.query = async (text, params) => {
      if (/FROM workspaces|workspace_members|workspace_role_assignments/.test(text)) {
        throw new Error('relation "workspaces" does not exist');
      }
      return originalQuery(text, params);
    };
    const degradedKey = {
      user_id: 'eng-a', memberships: [], role_assignments: [],
      key_workspace_id: 'ws-a', auth_type: 'api_key', degraded: true,
    };
    // Claim inside the preserved scope proceeds (gate degrades to
    // pass); no 500.
    const claim = await tickets.claimTicket(db, inA.id, { actorId: 'eng-a', actorRoles: ['engineer'], actor: degradedKey });
    assert.equal(claim.ok, true, JSON.stringify(claim));
    // Create under the Project lands in the key scope. The route
    // always passes the creator's assigned project (ticket
    // c9765876 review): with the Workspace tables missing it is
    // the trusted source validating the project/Workspace
    // pairing, so an assigned slot key keeps writing.
    const degradedPmKey = { ...degradedKey, user_id: 'pm-a' };
    const filed = await createTicket(db, {
      actorId: 'pm-a', actorRoles: ['pm'], title: 'During window', description: 'Goal, scope, acceptance.',
      projectId: 'proj-1', actor: degradedPmKey, assignedProjectId: 'proj-1',
    });
    assert.equal(filed.ok, true, JSON.stringify(filed));
    assert.equal(filed.ticket.workspace_id, 'ws-a');
    // A degraded session has no anchor: explicit 404, never a throw.
    const degradedSession = {
      user_id: 'pm-a', memberships: [], role_assignments: [],
      key_workspace_id: null, auth_type: 'session', degraded: true,
    };
    const denied = await createTicket(db, {
      actorId: 'pm-a', actorRoles: ['pm'], title: 'No anchor', description: 'Goal, scope, acceptance.',
      projectId: 'proj-1', actor: degradedSession,
    });
    assert.deepEqual([denied.ok, denied.status, denied.error], [false, 404, 'workspace_not_found']);
  });

  await ok('S2: a scoped PM key still creates tickets in its own Workspace (project-creation ban does not reach tickets)', async () => {
    const { db } = s2TwoWorkspaces();
    db.seedActiveWorkflow('proj-1');
    const scopedPm = s2Actor({ userId: 'pm-both', memberOf: ['ws-a', 'ws-b'], keyWorkspaceId: 'ws-a', authType: 'api_key' });
    const filed = await createTicket(db, {
      actorId: 'pm-both', actorRoles: ['pm'], title: 'Scoped filing', description: 'Goal, scope, acceptance.',
      projectId: 'proj-1', actor: scopedPm,
    });
    assert.equal(filed.ok, true, JSON.stringify(filed));
    assert.equal(filed.ticket.workspace_id, 'ws-a');
  });


  // ---- S3 multi-workflow selection + version snapshots (ticket 0dec4b81) ----
  const s3Flow = (name, startRole) => ({
    name,
    states: [
      { code: 'start', label: 'Start', is_start: true, is_terminal: false },
      { code: 'work', label: 'Work', is_start: false, is_terminal: false },
      { code: 'done', label: 'Done', is_start: false, is_terminal: true },
    ],
    transitions: [
      { from: 'start', to: 'work', role: startRole, kind: 'pickup', requiresReason: false, requiresHandoff: false },
      { from: 'work', to: 'done', role: 'engineer', kind: 'forward', requiresReason: false, requiresHandoff: false },
    ],
    roles: {
      start: { role: startRole, responsibilities: 'Pick up' },
      work: { role: 'engineer', responsibilities: 'Work' },
      done: { role: null, responsibilities: 'Done' },
    },
  });

  await ok('S3: multi-workflow creation without workflow_id is rejected ambiguous; explicit selection snapshots the pin (ticket 0dec4b81)', async () => {
    const db = new FakeDb();
    db.seedWorkspace({ id: 'ws-yt', project_id: 'proj-1' });
    const topic = db.seedCustomWorkflow(s3Flow('Topic Selection', 'worker'), 'proj-1');
    const prod = db.seedCustomWorkflow(s3Flow('Video Production', 'pm'), 'proj-1');
    db.projects.find((p) => p.id === 'proj-1').workflow_id = prod.id;
    const ambiguous = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 'Ambiguous', description: 'Goal.',
      projectId: 'proj-1',
    });
    assert.deepEqual([ambiguous.ok, ambiguous.status, ambiguous.error], [false, 400, 'ambiguous_workflow']);
    assert.ok(ambiguous.message.includes('Topic Selection'), 'names the included workflows');
    assert.ok(ambiguous.message.includes('Video Production'));
    // Pin the topic workflow at v1, then create explicitly.
    const v1 = await workspaces.ensureWorkflowVersion(db, topic, 'admin-1');
    await workspaces.ensureWorkspacePin(db, {
      workspaceId: 'ws-yt', workflowId: topic.id, workflowVersionId: v1.id,
    });
    const explicit = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 'Topic ticket', description: 'Goal.',
      projectId: 'proj-1', workflowId: topic.id,
    });
    assert.equal(explicit.ok, true, JSON.stringify(explicit));
    assert.equal(explicit.ticket.workflow_id, topic.id);
    assert.equal(explicit.ticket.workflow_version_id, v1.id, 'snapshot is the Workspace pin');
    assert.equal(explicit.ticket.status, 'start');
  });

  await ok('S3: single-workflow creation keeps the chosen default and snapshots the latest version (ticket 0dec4b81)', async () => {
    const db = new FakeDb();
    const flow = db.seedCustomWorkflow(s3Flow('Only flow', 'pm'), 'proj-1');
    db.projects.find((p) => p.id === 'proj-1').workflow_id = flow.id;
    const v1 = await workspaces.ensureWorkflowVersion(db, flow, 'admin-1');
    const created = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 'Defaulted', description: 'Goal.',
      projectId: 'proj-1',
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.ticket.workflow_id, flow.id);
    assert.equal(created.ticket.workflow_version_id, v1.id);
  });

  await ok('S3: publish v2 changes nothing existing; explicit upgrade affects new tickets only (ticket 0dec4b81)', async () => {
    const db = new FakeDb();
    db.seedWorkspace({ id: 'ws-1', project_id: 'proj-1' });
    const flow = db.seedCustomWorkflow(s3Flow('Evolving flow', 'pm'), 'proj-1');
    db.projects.find((p) => p.id === 'proj-1').workflow_id = flow.id;
    const v1 = await workspaces.ensureWorkflowVersion(db, flow, 'admin-1');
    await workspaces.ensureWorkspacePin(db, {
      workspaceId: 'ws-1', workflowId: flow.id, workflowVersionId: v1.id,
    });
    const before = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 'Before', description: 'Goal.', projectId: 'proj-1',
    });
    assert.equal(before.ticket.workflow_version_id, v1.id);
    // Publish v2: start state renamed to 'intake', work -> done now
    // requires a handoff. The workflow row carries v2 (template).
    const v2def = s3Flow('Evolving flow', 'pm');
    v2def.states = [
      { code: 'intake', label: 'Intake', is_start: true, is_terminal: false },
      { code: 'work', label: 'Work', is_start: false, is_terminal: false },
      { code: 'done', label: 'Done', is_start: false, is_terminal: true },
    ];
    v2def.transitions = [
      { from: 'intake', to: 'work', role: 'pm', kind: 'pickup', requiresReason: false, requiresHandoff: false },
      { from: 'work', to: 'done', role: 'engineer', kind: 'forward', requiresReason: false, requiresHandoff: true },
    ];
    v2def.roles = {
      intake: { role: 'pm', responsibilities: 'Pick up' },
      work: { role: 'engineer', responsibilities: 'Work' },
      done: { role: null, responsibilities: 'Done' },
    };
    const row = db.workflows.find((w) => w.id === flow.id);
    row.states = v2def.states;
    row.transitions = v2def.transitions;
    row.roles = v2def.roles;
    const v2 = await workspaces.publishWorkflowVersion(db, {
      workflowId: flow.id, definition: v2def, publishedBy: 'admin-1',
    });
    assert.equal(Number(v2.version), 2);
    // New ticket still snapshots v1 and starts in v1's start state.
    const afterPublish = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 'After publish', description: 'Goal.', projectId: 'proj-1',
    });
    assert.equal(afterPublish.ok, true, JSON.stringify(afterPublish));
    assert.equal(afterPublish.ticket.workflow_version_id, v1.id, 'publish does not move the pin');
    assert.equal(afterPublish.ticket.status, 'start', 'pinned start state, not v2 intake');
    // In-flight ticket transitions under v1 (no handoff required).
    const pm = { actorId: 'pm-1', actorRoles: ['pm'] };
    const engineer = { actorId: 'dev-1', actorRoles: ['engineer'] };
    assert.equal((await tickets.transitionTicket(db, before.ticket.id, { ...pm, toStatus: 'work' })).ok, true);
    const finished = await tickets.transitionTicket(db, before.ticket.id, { ...engineer, toStatus: 'done' });
    assert.equal(finished.ok, true, `v1 needs no handoff: ${JSON.stringify(finished)}`);
    // Explicit upgrade: new tickets run v2; the other in-flight
    // ticket still runs v1.
    const admin = s2Actor({ userId: 'admin-1', memberOf: ['ws-1'] });
    const upgraded = await workspaces.upgradeWorkspacePin(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: 'proj-1',
      workspaceId: 'ws-1', workflowId: flow.id, actor: admin,
    });
    assert.equal(upgraded.ok, true, JSON.stringify(upgraded));
    assert.equal(upgraded.pin.version, 2);
    const afterUpgrade = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 'After upgrade', description: 'Goal.', projectId: 'proj-1',
    });
    assert.equal(afterUpgrade.ticket.workflow_version_id, v2.id);
    assert.equal(afterUpgrade.ticket.status, 'intake', 'v2 start state after upgrade');
    assert.equal((await tickets.transitionTicket(db, afterPublish.ticket.id, { ...pm, toStatus: 'work' })).ok, true);
    const stillV1 = await tickets.transitionTicket(db, afterPublish.ticket.id, { ...engineer, toStatus: 'done' });
    assert.equal(stillV1.ok, true, 'upgrade never moves in-flight tickets');
  });

  await ok('S3: claim-block terminal states come from the dependency snapshot (ticket 0dec4b81)', async () => {
    const db = new FakeDb();
    db.seedWorkspace({ id: 'ws-1', project_id: 'proj-1' });
    const flow = db.seedCustomWorkflow(s3Flow('Dep flow', 'pm'), 'proj-1');
    db.projects.find((p) => p.id === 'proj-1').workflow_id = flow.id;
    const v1 = await workspaces.ensureWorkflowVersion(db, flow, 'admin-1');
    await workspaces.ensureWorkspacePin(db, {
      workspaceId: 'ws-1', workflowId: flow.id, workflowVersionId: v1.id,
    });
    // v2 makes 'work' terminal instead of 'done'.
    const v2def = s3Flow('Dep flow', 'pm');
    v2def.states = [
      { code: 'start', label: 'Start', is_start: true, is_terminal: false },
      { code: 'work', label: 'Work', is_start: false, is_terminal: true },
      { code: 'done', label: 'Done', is_start: false, is_terminal: false },
    ];
    const row = db.workflows.find((w) => w.id === flow.id);
    row.states = v2def.states;
    await workspaces.publishWorkflowVersion(db, {
      workflowId: flow.id, definition: v2def, publishedBy: 'admin-1',
    });
    // Dependency created under v1 sitting in 'work': not terminal
    // under its snapshot, so the dependent stays blocked even
    // though v2 calls 'work' terminal.
    const depId = '11111111-1111-4111-8111-111111111111';
    db.seedTicket({
      id: depId, status: 'work', project_id: 'proj-1', workspace_id: 'ws-1',
      workflow_id: flow.id, workflow_version_id: v1.id,
    });
    const dependent = await createTicket(db, {
      actorId: 'pm-1', actorRoles: ['pm'], title: 'Dependent', description: 'Goal.',
      projectId: 'proj-1', dependsOn: [depId],
    });
    assert.equal(dependent.ok, true, JSON.stringify(dependent));
    const claim = await tickets.claimTicket(db, dependent.ticket.id, { actorId: 'pm-1', actorRoles: ['pm'] });
    assert.equal(claim.ok, false, 'dependency not terminal under its v1 snapshot');
    assert.equal(claim.status, 403);
  });

  // The merged YouTube shape (ticket b7afdef4, S5): one Project,
  // one default Workspace, Topic Selection + Video Production
  // workflows, two separate PM slot holders.
  const s5MergedYouTube = () => {
    const db = new FakeDb();
    db.projects.push({
      id: 'proj-yt', name: 'YouTube', description: '', type: 'external', workflow_id: null,
      archived_at: null, merged_into_project_id: null,
    });
    db.projects.push({
      id: 'proj-topic-old', name: 'YouTube Topic Selection', description: '', type: 'external', workflow_id: null,
      archived_at: '2026-12-13T00:00:00.000Z', merged_into_project_id: 'proj-yt',
    });
    db.seedWorkspace({ id: 'ws-yt', project_id: 'proj-yt' });
    db.seedWorkspace({ id: 'ws-topic-old', project_id: 'proj-topic-old' });
    const topicWf = db.seedCustomWorkflow({
      name: 'YouTube Topic Selection',
      states: [
        { code: 'scanning', is_start: true, is_terminal: false },
        { code: 'handoff', is_start: false, is_terminal: false },
        { code: 'feedback', is_start: false, is_terminal: true },
      ],
      transitions: [
        { from: 'scanning', to: 'handoff', role: 'pm' },
        { from: 'handoff', to: 'feedback', role: 'pm' },
      ],
      roles: {
        scanning: { role: 'worker', responsibilities: 'Scan' },
        handoff: { role: 'pm', responsibilities: 'Open the production ticket' },
        feedback: { role: null, responsibilities: 'Done' },
      },
    }, 'proj-yt');
    const prodWf = db.seedCustomWorkflow({
      name: 'YouTube Video Production',
      states: [
        { code: 'topic_selection', is_start: true, is_terminal: false },
        { code: 'published', is_start: false, is_terminal: true },
      ],
      transitions: [
        { from: 'topic_selection', to: 'published', role: 'pm' },
      ],
      roles: {
        topic_selection: { role: 'pm', responsibilities: 'Confirm topic' },
        published: { role: null, responsibilities: 'Done' },
      },
    }, 'proj-yt');
    db.workspaceRoleAssignments.push(
      { workspace_id: 'ws-yt', workflow_id: topicWf.id, user_id: 'pm-topic', role: 'pm' },
      { workspace_id: 'ws-yt', workflow_id: prodWf.id, user_id: 'pm-prod', role: 'pm' },
    );
    const topicPm = s2Actor({
      userId: 'pm-topic', memberOf: ['ws-yt'],
      assignments: [{ workspace_id: 'ws-yt', workflow_id: topicWf.id, role: 'pm' }],
    });
    const prodPm = s2Actor({
      userId: 'pm-prod', memberOf: ['ws-yt'],
      assignments: [{ workspace_id: 'ws-yt', workflow_id: prodWf.id, role: 'pm' }],
    });
    return { db, topicWf, prodWf, topicPm, prodPm };
  };

  await ok('S5: merged/archived Project rejects new tickets with 409 project_archived (decision 7)', async () => {
    const { db, topicWf, topicPm } = s5MergedYouTube();
    // Even a member of the archived Project's default Workspace
    // cannot file there; the refusal names the canonical Project.
    const archivedMember = s2Actor({
      userId: 'pm-topic', memberOf: ['ws-yt', 'ws-topic-old'],
      assignments: [{ workspace_id: 'ws-yt', workflow_id: topicWf.id, role: 'pm' }],
    });
    const denied = await createTicket(db, {
      actorId: 'pm-topic', actorRoles: ['pm'], title: 'Late selection', description: 'Goal.',
      projectId: 'proj-topic-old', workflowId: topicWf.id, actor: archivedMember,
    });
    assert.deepEqual([denied.ok, denied.status, denied.error], [false, 409, 'project_archived']);
    assert.match(denied.message, /proj-yt/, 'message names the canonical project');
    assert.equal(db.tickets.filter((t) => t.title === 'Late selection').length, 0, 'nothing created');
    // The canonical Project takes the same ticket in its Workspace.
    const filed = await createTicket(db, {
      actorId: 'pm-topic', actorRoles: ['pm'], title: 'Selection', description: 'Goal.',
      projectId: 'proj-yt', workflowId: topicWf.id, actor: topicPm,
    });
    assert.equal(filed.ok, true, JSON.stringify(filed));
    assert.equal(filed.ticket.workspace_id, 'ws-yt');
    assert.equal(filed.ticket.handoff_from_ticket_id, null);
  });

  await ok('S5: handoff link lets the source workflow PM file the linked ticket in the same Workspace', async () => {
    const { db, topicWf, prodWf, topicPm, prodPm } = s5MergedYouTube();
    const selection = db.seedTicket({
      id: 't-selection', status: 'handoff', project_id: 'proj-yt', workspace_id: 'ws-yt', workflow_id: topicWf.id,
    });
    // Unlinked cross-workflow creation stays refused (S2 rule).
    const unlinked = await createTicket(db, {
      actorId: 'pm-topic', actorRoles: ['pm'], title: 'Production', description: 'Goal.',
      projectId: 'proj-yt', workflowId: prodWf.id, actor: topicPm,
    });
    assert.deepEqual([unlinked.ok, unlinked.status, unlinked.error], [false, 403, 'wrong_role']);
    // Linked handoff creation succeeds, lands in the same
    // Workspace, and stores the link feedback reads back.
    const handoff = await createTicket(db, {
      actorId: 'pm-topic', actorRoles: ['pm'], title: 'Production', description: 'Goal.',
      projectId: 'proj-yt', workflowId: prodWf.id, handoffFromTicketId: selection.id, actor: topicPm,
    });
    assert.equal(handoff.ok, true, JSON.stringify(handoff));
    assert.equal(handoff.ticket.workspace_id, 'ws-yt');
    assert.equal(handoff.ticket.handoff_from_ticket_id, selection.id);
    assert.equal(handoff.ticket.status, 'topic_selection');
    // The link grants no acting rights: the Topic PM still cannot
    // claim the production ticket; the Production PM can.
    const crossClaim = await tickets.claimTicket(db, handoff.ticket.id, {
      actorId: 'pm-topic', actorRoles: ['pm'], actor: topicPm,
    });
    assert.deepEqual([crossClaim.ok, crossClaim.status, crossClaim.error], [false, 403, 'wrong_role']);
    const ownClaim = await tickets.claimTicket(db, handoff.ticket.id, {
      actorId: 'pm-prod', actorRoles: ['pm'], actor: prodPm,
    });
    assert.equal(ownClaim.ok, true, JSON.stringify(ownClaim));
  });

  await ok('S5: handoff guards — invisible source, foreign Workspace source, no source PM slot', async () => {
    const { db, topicWf, prodWf, topicPm } = s5MergedYouTube();
    db.seedTicket({
      id: 't-foreign', status: 'handoff', project_id: 'proj-topic-old', workspace_id: 'ws-topic-old', workflow_id: topicWf.id,
    });
    const selection = db.seedTicket({
      id: 't-selection', status: 'handoff', project_id: 'proj-yt', workspace_id: 'ws-yt', workflow_id: topicWf.id,
    });
    // Source in a Workspace the actor cannot see: same answer as a
    // source that does not exist.
    for (const sourceId of ['t-foreign', 't-missing']) {
      const denied = await createTicket(db, {
        actorId: 'pm-topic', actorRoles: ['pm'], title: 'Production', description: 'Goal.',
        projectId: 'proj-yt', workflowId: prodWf.id, handoffFromTicketId: sourceId, actor: topicPm,
      });
      assert.deepEqual([denied.ok, denied.status, denied.error], [false, 400, 'unknown_handoff_ticket'], sourceId);
    }
    // Visible source in another Workspace (member of both, filing
    // into the canonical one): the handoff must stay in-Workspace.
    const bothMember = s2Actor({
      userId: 'pm-topic', memberOf: ['ws-yt', 'ws-topic-old'],
      assignments: [{ workspace_id: 'ws-yt', workflow_id: topicWf.id, role: 'pm' }],
    });
    const mismatch = await createTicket(db, {
      actorId: 'pm-topic', actorRoles: ['pm'], title: 'Production', description: 'Goal.',
      projectId: 'proj-yt', workflowId: prodWf.id, handoffFromTicketId: 't-foreign', actor: bothMember,
    });
    assert.deepEqual([mismatch.ok, mismatch.status, mismatch.error], [false, 400, 'handoff_workspace_mismatch']);
    // A member with the pm account role but no source-workflow PM
    // slot cannot use the link as a skeleton key.
    const slotless = s2Actor({ userId: 'pm-other', memberOf: ['ws-yt'], assignments: [] });
    const noSlot = await createTicket(db, {
      actorId: 'pm-other', actorRoles: ['pm'], title: 'Production', description: 'Goal.',
      projectId: 'proj-yt', workflowId: prodWf.id, handoffFromTicketId: selection.id, actor: slotless,
    });
    assert.deepEqual([noSlot.ok, noSlot.status, noSlot.error], [false, 403, 'wrong_role']);
    assert.equal(db.tickets.filter((t) => t.title === 'Production').length, 0, 'nothing created by refused handoffs');
  });

  // Simulated zero-basis acceptance (ticket 96e7d046): a fresh
  // partner team following ONLY the onboarding package instructions
  // — PM creates with an explicit workflow_id, the worker reads its
  // queue, claims and transitions as two separate verified steps,
  // clarification goes back with a reason, and the handoff files
  // the linked production ticket. Each step asserts the exact
  // behavior the package promises.
  await ok('zero-basis acceptance: package-only partner operates end to end (ticket 96e7d046)', async () => {
    const db = new FakeDb();
    db.projects.push({
      id: 'proj-yt', name: 'YouTube', description: '', type: 'external', workflow_id: null,
      archived_at: null, merged_into_project_id: null,
    });
    db.seedWorkspace({ id: 'ws-partner', project_id: 'proj-yt', is_default: false, name: 'Partner Team' });
    const topicWf = db.seedCustomWorkflow({
      name: 'Topic Selection',
      states: [
        { code: 'scanning', is_start: true, is_terminal: false },
        { code: 'scoring', is_start: false, is_terminal: false },
        { code: 'needs_clarification', is_start: false, is_terminal: false },
        { code: 'handoff', is_start: false, is_terminal: false },
        { code: 'feedback', is_start: false, is_terminal: true },
      ],
      transitions: [
        { from: 'scanning', to: 'scoring', role: 'worker' },
        { from: 'scanning', to: 'needs_clarification', role: 'worker', requiresReason: true },
        { from: 'needs_clarification', to: 'scanning', role: 'pm' },
        { from: 'scoring', to: 'handoff', role: 'pm' },
        { from: 'handoff', to: 'feedback', role: 'pm' },
      ],
      roles: {
        scanning: { role: 'worker', responsibilities: 'Scan' },
        scoring: { role: 'planner', responsibilities: 'Score' },
        needs_clarification: { role: 'pm', responsibilities: 'Ask the human owner' },
        handoff: { role: 'pm', responsibilities: 'Open the production ticket' },
        feedback: { role: null, responsibilities: 'Done' },
      },
    }, 'proj-yt');
    const prodWf = db.seedCustomWorkflow({
      name: 'Video Production',
      states: [
        { code: 'topic_selection', is_start: true, is_terminal: false },
        { code: 'published', is_start: false, is_terminal: true },
      ],
      transitions: [{ from: 'topic_selection', to: 'published', role: 'pm' }],
      roles: {
        topic_selection: { role: 'pm', responsibilities: 'Confirm topic' },
        published: { role: null, responsibilities: 'Done' },
      },
    }, 'proj-yt');
    const slot = (userId, workflowId, role) => s2Actor({
      userId, memberOf: ['ws-partner'], authType: 'api_key', keyWorkspaceId: 'ws-partner',
      assignments: [{ workspace_id: 'ws-partner', workflow_id: workflowId, role }],
    });
    db.workspaceRoleAssignments.push(
      { workspace_id: 'ws-partner', workflow_id: topicWf.id, user_id: 'pm-topic', role: 'pm' },
      { workspace_id: 'ws-partner', workflow_id: topicWf.id, user_id: 'worker-1', role: 'worker' },
      { workspace_id: 'ws-partner', workflow_id: prodWf.id, user_id: 'pm-prod', role: 'pm' },
    );
    const topicPm = slot('pm-topic', topicWf.id, 'pm');
    const worker = slot('worker-1', topicWf.id, 'worker');
    const prodPm = slot('pm-prod', prodWf.id, 'pm');

    // PM creates: multi-workflow without workflow_id is refused
    // exactly as the package says; explicit workflow_id succeeds.
    const ambiguous = await createTicket(db, {
      actorId: 'pm-topic', actorRoles: ['pm'], title: 'Scan topics', description: 'Goal.',
      projectId: 'proj-yt', workspaceId: 'ws-partner', actor: topicPm,
    });
    assert.deepEqual([ambiguous.ok, ambiguous.status, ambiguous.error], [false, 400, 'ambiguous_workflow']);
    const filed = await createTicket(db, {
      actorId: 'pm-topic', actorRoles: ['pm'], title: 'Scan topics', description: 'Goal.',
      projectId: 'proj-yt', workflowId: topicWf.id, workspaceId: 'ws-partner', actor: topicPm,
    });
    assert.equal(filed.ok, true, JSON.stringify(filed));
    assert.equal(filed.ticket.status, 'scanning');
    assert.equal(filed.ticket.workspace_id, 'ws-partner');

    // Worker queue shows it; claim is step one and does not move
    // the ticket; the assignee is verified before transitioning.
    const queue = await tickets.listClaimable(db, ['worker'], null, 'proj-yt', worker);
    assert.deepEqual(queue.map((q) => q.id), [filed.ticket.id], 'worker queue lists the scanning ticket');
    const claimed = await tickets.claimTicket(db, filed.ticket.id, {
      actorId: 'worker-1', actorRoles: ['worker'], actor: worker,
    });
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
    assert.equal(claimed.ticket.assignee_id, 'worker-1');
    assert.equal(claimed.ticket.status, 'scanning', 'claim never moves the ticket');
    // A second claim by the PM slot stops at already_assigned /
    // wrong_role — the package rule is stop, never transition.
    const second = await tickets.claimTicket(db, filed.ticket.id, {
      actorId: 'pm-topic', actorRoles: ['pm'], actor: topicPm,
    });
    assert.equal(second.ok, false, 'second claim refused');

    // Unclear spec: back for clarification with a reason; the PM
    // (who takes it to the human owner) returns it to scanning.
    const clarify = await tickets.transitionTicket(db, filed.ticket.id, {
      actorId: 'worker-1', actorRoles: ['worker'], toStatus: 'needs_clarification',
      reason: 'Which audience?', actor: worker,
    });
    assert.equal(clarify.ok, true, JSON.stringify(clarify));
    const resumed = await tickets.transitionTicket(db, filed.ticket.id, {
      actorId: 'pm-topic', actorRoles: ['pm'], toStatus: 'scanning',
      reason: 'Owner answered: beginners.', actor: topicPm,
    });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));

    // Worker finishes scanning and hands onward with a note.
    const scored = await tickets.transitionTicket(db, filed.ticket.id, {
      actorId: 'worker-1', actorRoles: ['worker'], toStatus: 'scoring',
      handoff: 'Three candidates attached.', actor: worker,
    });
    assert.equal(scored.ok, true, JSON.stringify(scored));

    // Handoff: unlinked cross-workflow create is 403; the linked
    // create lands in the same Workspace; the production PM owns it.
    const unlinked = await createTicket(db, {
      actorId: 'pm-topic', actorRoles: ['pm'], title: 'Produce', description: 'Goal.',
      projectId: 'proj-yt', workflowId: prodWf.id, workspaceId: 'ws-partner', actor: topicPm,
    });
    assert.deepEqual([unlinked.ok, unlinked.status, unlinked.error], [false, 403, 'wrong_role']);
    const handoff = await createTicket(db, {
      actorId: 'pm-topic', actorRoles: ['pm'], title: 'Produce', description: 'Goal.',
      projectId: 'proj-yt', workflowId: prodWf.id, workspaceId: 'ws-partner',
      handoffFromTicketId: filed.ticket.id, actor: topicPm,
    });
    assert.equal(handoff.ok, true, JSON.stringify(handoff));
    assert.equal(handoff.ticket.handoff_from_ticket_id, filed.ticket.id);
    const prodClaim = await tickets.claimTicket(db, handoff.ticket.id, {
      actorId: 'pm-prod', actorRoles: ['pm'], actor: prodPm,
    });
    assert.equal(prodClaim.ok, true, JSON.stringify(prodClaim));
    // Status report: both tickets readable with history by their
    // owners, invisible to a foreign Workspace actor (404 shape).
    const foreign = s2Actor({ userId: 'outsider', memberOf: ['ws-elsewhere'], authType: 'api_key', keyWorkspaceId: 'ws-elsewhere' });
    const seen = await tickets.getTicketDetail(db, handoff.ticket.id, {
      actorId: 'outsider', actorRoles: ['pm'], actor: foreign,
    });
    assert.equal(seen.ok, false, 'foreign Workspace ticket is invisible');
    assert.equal(seen.status, 404);
  });


  // ---- Terminal-state Done semantics (ticket 9d47da27) ----------
  // A custom workflow with two non-cancelled terminal states,
  // published and feedback: every Done surface must treat them as
  // Done, driven by the pinned definition, never a status list.
  const terminalFlow = (db) => db.seedCustomWorkflow({
    name: 'Publish flow',
    states: [
      { code: 'scanning', is_start: true, is_terminal: false },
      { code: 'producing', is_start: false, is_terminal: false },
      { code: 'published', is_start: false, is_terminal: true },
      { code: 'feedback', is_start: false, is_terminal: true },
    ],
    transitions: [
      { from: 'scanning', to: 'producing', role: 'worker' },
      { from: 'producing', to: 'published', role: 'engineer' },
      { from: 'producing', to: 'feedback', role: 'engineer' },
    ],
    roles: {
      scanning: { role: 'worker', responsibilities: 'Scan' },
      producing: { role: 'engineer', responsibilities: 'Produce' },
      published: { role: null, responsibilities: 'Done' },
      feedback: { role: null, responsibilities: 'Done' },
    },
  }, 'proj-1');

  await ok('9d47da27: list rows carry is_terminal from the pinned definition; __terminal__ filter is Done', async () => {
    const db = new FakeDb();
    const wf = terminalFlow(db);
    db.seedTicket({ id: 't-pub', status: 'published', workflow_id: wf.id, project_id: 'proj-1' });
    db.seedTicket({ id: 't-feed', status: 'feedback', workflow_id: wf.id, project_id: 'proj-1' });
    db.seedTicket({ id: 't-scan', status: 'scanning', workflow_id: wf.id, project_id: 'proj-1' });
    // Cancelled is terminal even though the workflow never lists it.
    db.seedTicket({ id: 't-cancel', status: 'cancelled', workflow_id: wf.id, project_id: 'proj-1' });
    // Legacy built-in tickets keep their behaviour.
    db.seedTicket({ id: 't-delivered', status: 'delivered' });
    db.seedTicket({ id: 't-dev', status: 'in_dev' });
    const all = await tickets.listTickets(db, null, null, null, null);
    const flag = Object.fromEntries(all.map((r) => [r.id, r.is_terminal]));
    assert.deepEqual(flag, {
      't-pub': true, 't-feed': true, 't-scan': false,
      't-cancel': true, 't-delivered': true, 't-dev': false,
    });
    const done = await tickets.listTickets(db, ['__terminal__'], null, null, null);
    assert.deepEqual(done.map((r) => r.id).sort(), ['t-cancel', 't-delivered', 't-feed', 't-pub']);
    // Combined with a plain status it unions.
    const union = await tickets.listTickets(db, ['scanning', '__terminal__'], null, null, null);
    assert.deepEqual(union.map((r) => r.id).sort(), ['t-cancel', 't-delivered', 't-feed', 't-pub', 't-scan']);
    // A plain status filter is unchanged.
    const plain = await tickets.listTickets(db, ['published'], null, null, null);
    assert.deepEqual(plain.map((r) => r.id), ['t-pub']);
  });

  await ok('9d47da27: a published dependency satisfies depends_on; published is never claimable', async () => {
    const db = new FakeDb();
    const wf = terminalFlow(db);
    db.seedTicket({ id: 't-pub', status: 'published', workflow_id: wf.id, project_id: 'proj-1' });
    db.seedTicket({ id: 't-feed', status: 'feedback', workflow_id: wf.id, project_id: 'proj-1' });
    db.seedTicket({
      id: 't-next', status: 'scanning', workflow_id: wf.id, project_id: 'proj-1',
      depends_on: ['t-pub', 't-feed'],
    });
    const queue = await tickets.listClaimable(db, ['worker', 'engineer', 'pm'], null, null, null);
    assert.deepEqual(queue.map((q) => q.id), ['t-next'], 'terminal tickets never enter the queue');
    const claimed = await tickets.claimTicket(db, 't-next', { actorId: 'worker-1', actorRoles: ['worker'] });
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
    const claimTerminal = await tickets.claimTicket(db, 't-pub', { actorId: 'eng-1', actorRoles: ['engineer'] });
    assert.deepEqual([claimTerminal.ok, claimTerminal.status, claimTerminal.error], [false, 403, 'terminal']);
  });

  await ok('9d47da27: plan PATCH on a published ticket is refused naming the actual state', async () => {
    const db = new FakeDb();
    const wf = terminalFlow(db);
    db.seedTicket({ id: 't-pub', status: 'published', workflow_id: wf.id, project_id: 'proj-1' });
    const refused = await tickets.updateTicketPlan(db, 't-pub', {
      actorId: 'leader-1', actorRoles: ['leader'], dependsOn: [], files: [],
    });
    assert.deepEqual([refused.ok, refused.status, refused.error], [false, 403, 'terminal']);
    assert.match(refused.message, /Ticket is published; a terminal ticket's plan cannot change\./);
  });


  // ---- Waiting condition (ticket 8e8d615a) -----------------------
  await ok('8e8d615a: set/change/clear writes fields, waiting_since and a history row each time', async () => {
    const db = new FakeDb();
    const t = db.seedTicket({ status: 'in_dev', assignee_id: 'eng-1', developer_id: 'eng-1' });
    const set = await tickets.updateTicketWaiting(db, t.id, {
      actorId: 'eng-1', actorRoles: ['engineer'], waitingOn: 'dylan', reason: 'Needs the budget decision',
    });
    assert.equal(set.ok, true, JSON.stringify(set));
    assert.equal(set.ticket.waiting_on, 'dylan');
    assert.equal(set.ticket.waiting_reason, 'Needs the budget decision');
    assert.ok(set.ticket.waiting_since, 'waiting_since is stamped on set');
    // Re-setting the identical condition is a no-op: no history
    // row, and waiting_since keeps the original stamp (a refresh
    // would let repeated re-declaring hide how long the wait has
    // really run — ticket 8e8d615a review).
    const reset = await tickets.updateTicketWaiting(db, t.id, {
      actorId: 'eng-1', actorRoles: ['engineer'], waitingOn: 'dylan', reason: 'Needs the budget decision',
    });
    assert.equal(reset.ok, true, JSON.stringify(reset));
    assert.equal(reset.ticket.waiting_since, set.ticket.waiting_since);
    assert.equal(db.transitions.filter((tr) => tr.ticket_id === t.id).length, 1,
      'identical re-set writes no history row');
    const changed = await tickets.updateTicketWaiting(db, t.id, {
      actorId: 'pm-1', actorRoles: ['pm'], waitingOn: 'external', reason: 'Vendor ticket 42',
    });
    assert.equal(changed.ok, true, JSON.stringify(changed));
    assert.equal(changed.ticket.waiting_on, 'external');
    const cleared = await tickets.updateTicketWaiting(db, t.id, {
      actorId: 'lead-1', actorRoles: ['leader'], waitingOn: null,
    });
    assert.equal(cleared.ok, true, JSON.stringify(cleared));
    assert.deepEqual(
      [cleared.ticket.waiting_on, cleared.ticket.waiting_reason, cleared.ticket.waiting_since],
      [null, null, null], 'clearing clears reason and since with it');
    const history = db.transitions.filter((tr) => tr.ticket_id === t.id);
    assert.equal(history.length, 3, 'set, change and clear each write a history row');
    assert.match(history[0].reason, /Waiting on: none -> Dylan: Needs the budget decision/);
    assert.equal(history[0].actor_id, 'eng-1');
    assert.match(history[1].reason, /Waiting on: Dylan -> External: Vendor ticket 42/);
    assert.match(history[2].reason, /Waiting on: External -> none \(cleared\)/);
    // result 'waiting', not 'applied': the stall monitor's clock
    // and reminder episode key on the latest applied row, and a
    // waiting declaration must reset neither (migration 046).
    assert.ok(history.every((tr) => tr.from_status === 'in_dev' && tr.to_status === 'in_dev' && tr.result === 'waiting'));
    // Attribution (ticket e599f389): a story_editor actor's waiting
    // history row names story_editor, not a fallback role.
    const se = db.seedTicket({ status: 'in_dev', assignee_id: 'se-1', developer_id: 'se-1' });
    const seSet = await tickets.updateTicketWaiting(db, se.id, {
      actorId: 'se-1', actorRoles: ['story_editor'], waitingOn: 'dylan', reason: 'Story direction decision',
    });
    assert.equal(seSet.ok, true, JSON.stringify(seSet));
    const seHistory = db.transitions.filter((tr) => tr.ticket_id === se.id);
    assert.equal(seHistory.length, 1);
    assert.equal(seHistory[0].actor_role, 'story_editor');
    // Clearing an already-clear ticket is a no-op with no row.
    const again = await tickets.updateTicketWaiting(db, t.id, {
      actorId: 'pm-1', actorRoles: ['pm'], waitingOn: null,
    });
    assert.equal(again.ok, true);
    assert.equal(db.transitions.filter((tr) => tr.ticket_id === t.id).length, 3);
  });

  await ok('8e8d615a: reason is required, enum and length cap are enforced', async () => {
    const db = new FakeDb();
    const t = db.seedTicket({ status: 'in_dev', assignee_id: 'eng-1' });
    const noReason = await tickets.updateTicketWaiting(db, t.id, {
      actorId: 'eng-1', actorRoles: ['engineer'], waitingOn: 'agent', reason: '  ',
    });
    assert.deepEqual([noReason.ok, noReason.status, noReason.error], [false, 400, 'waiting_reason_required']);
    const badEnum = await tickets.updateTicketWaiting(db, t.id, {
      actorId: 'eng-1', actorRoles: ['engineer'], waitingOn: 'nobody', reason: 'x',
    });
    assert.deepEqual([badEnum.ok, badEnum.status], [false, 400]);
    const tooLong = await tickets.updateTicketWaiting(db, t.id, {
      actorId: 'eng-1', actorRoles: ['engineer'], waitingOn: 'agent',
      reason: 'x'.repeat(tickets.WAITING_REASON_MAX_LENGTH + 1),
    });
    assert.deepEqual([tooLong.ok, tooLong.status], [false, 400]);
    assert.equal(db.tickets[0].waiting_on, null, 'refusals never touch the ticket');
    assert.equal(db.transitions.length, 0, 'refusals write no history row');
  });

  await ok('8e8d615a: authorization matrix — assignee, state owner, PM, Leader yes; others 403; terminal 403', async () => {
    const db = new FakeDb();
    // in_review is owned by reviewer; assignee is rev-1.
    const t = db.seedTicket({ status: 'in_review', assignee_id: 'rev-1', developer_id: 'eng-1' });
    const attempt = (actorId, actorRoles) => tickets.updateTicketWaiting(db, t.id, {
      actorId, actorRoles, waitingOn: 'agent', reason: 'probe',
    });
    assert.equal((await attempt('rev-1', ['reviewer'])).ok, true, 'assignee (also owner)');
    assert.equal((await attempt('rev-2', ['reviewer'])).ok, true, 'state-owner role, not assignee');
    assert.equal((await attempt('pm-1', ['pm'])).ok, true, 'PM');
    assert.equal((await attempt('lead-1', ['leader'])).ok, true, 'Leader');
    const denied = await attempt('eng-2', ['engineer']);
    assert.deepEqual([denied.ok, denied.status, denied.error], [false, 403, 'wrong_role']);
    assert.match(denied.message, /assignee.*reviewer.*PM.*Leader/);
    const deniedTester = await attempt('test-1', ['tester']);
    assert.equal(deniedTester.status, 403);
    // Assignee authorized by ownership alone, holding no qualifying
    // role for the state: history row uses their flow role.
    const t2 = db.seedTicket({ status: 'pending_review', assignee_id: 'eng-9' });
    const byAssignee = await tickets.updateTicketWaiting(db, t2.id, {
      actorId: 'eng-9', actorRoles: ['engineer'], waitingOn: 'dylan', reason: 'ship it?',
    });
    assert.equal(byAssignee.ok, true, JSON.stringify(byAssignee));
    const row = db.transitions.find((tr) => tr.ticket_id === t2.id);
    assert.equal(row.actor_role, 'engineer');
    const terminal = db.seedTicket({ status: 'delivered' });
    const refused = await tickets.updateTicketWaiting(db, terminal.id, {
      actorId: 'pm-1', actorRoles: ['pm'], waitingOn: 'dylan', reason: 'x',
    });
    assert.deepEqual([refused.ok, refused.status, refused.error], [false, 403, 'terminal']);
  });

  await ok('8e8d615a: cross-Workspace waiting PATCH answers 404, member succeeds', async () => {
    const db = new FakeDb();
    db.seedWorkspace({ id: 'ws-a', project_id: 'proj-1' });
    db.seedWorkspace({ id: 'ws-b', project_id: 'proj-2' });
    const inB = db.seedTicket({ id: 't-b', status: 'in_dev', project_id: 'proj-2', workspace_id: 'ws-b', assignee_id: 'eng-b' });
    const memberA = {
      user_id: 'pm-a',
      memberships: [{ workspace_id: 'ws-a', project_id: 'proj-1', name: 'Default', is_default: true }],
      role_assignments: [], key_workspace_id: null, auth_type: 'session',
    };
    const denied = await tickets.updateTicketWaiting(db, inB.id, {
      actorId: 'pm-a', actorRoles: ['pm'], waitingOn: 'dylan', reason: 'probe', actor: memberA,
    });
    assert.deepEqual([denied.ok, denied.status, denied.error], [false, 404, 'ticket_not_found']);
    const missing = await tickets.updateTicketWaiting(db, 'no-such-ticket', {
      actorId: 'pm-a', actorRoles: ['pm'], waitingOn: 'dylan', reason: 'probe', actor: memberA,
    });
    assert.deepEqual([missing.status, missing.error], [404, 'ticket_not_found'],
      'cross-Workspace and nonexistent answer identically');
    assert.equal(db.transitions.length, 0, 'no history row leaks the probe');
    const memberB = {
      user_id: 'pm-b',
      memberships: [{ workspace_id: 'ws-b', project_id: 'proj-2', name: 'Default', is_default: true }],
      role_assignments: [], key_workspace_id: null, auth_type: 'session',
    };
    const own = await tickets.updateTicketWaiting(db, inB.id, {
      actorId: 'pm-b', actorRoles: ['pm'], waitingOn: 'dylan', reason: 'decision', actor: memberB,
    });
    assert.equal(own.ok, true, JSON.stringify(own));
  });

  await ok('8e8d615a: transition clears waiting unless payload sets a new one; terminal clears; setting on terminal refused', async () => {
    const db = new FakeDb();
    const t = db.seedTicket({
      status: 'in_dev', assignee_id: 'eng-1', developer_id: 'eng-1',
      waiting_on: 'dylan', waiting_reason: 'decision', waiting_since: new Date().toISOString(),
    });
    const moved = await tickets.transitionTicket(db, t.id, {
      actorId: 'eng-1', actorRoles: ['engineer'], toStatus: 'pending_review',
      reason: 'done', handoff: 'review please',
    });
    assert.equal(moved.ok, true, JSON.stringify(moved));
    assert.deepEqual([moved.ticket.waiting_on, moved.ticket.waiting_reason, moved.ticket.waiting_since],
      [null, null, null], 'a plain transition clears the waiting condition');
    assert.ok(db.transitions.some((tr) => /Waiting on: Dylan -> none/.test(tr.reason)),
      'the clear writes a history row');
    // Payload sets atomically with the move.
    const picked = await tickets.transitionTicket(db, t.id, {
      actorId: 'rev-1', actorRoles: ['reviewer'], toStatus: 'in_review', reason: 'pickup',
      waitingOn: 'agent', waitingReason: 'needs the engineer to answer a question',
    });
    assert.equal(picked.ok, true, JSON.stringify(picked));
    assert.equal(picked.ticket.waiting_on, 'agent');
    assert.ok(picked.ticket.waiting_since);
    assert.ok(db.transitions.some((tr) => /Waiting on: none -> Agent/.test(tr.reason)));
    // Setting on the move into a terminal state is refused cleanly.
    const t2 = db.seedTicket({ status: 'deploying', assignee_id: 'dep-1', developer_id: 'eng-1' });
    const refused = await tickets.transitionTicket(db, t2.id, {
      actorId: 'dep-1', actorRoles: ['deployer'], toStatus: 'delivered', reason: 'shipped',
      waitingOn: 'dylan', waitingReason: 'sign-off',
    });
    assert.deepEqual([refused.ok, refused.status], [false, 400]);
    assert.equal(db.tickets.find((x) => x.id === t2.id).status, 'deploying', 'refused move does not move');
    // Terminal move clears an existing condition.
    const t3 = db.seedTicket({
      status: 'deploying', assignee_id: 'dep-1', developer_id: 'eng-1',
      waiting_on: 'external', waiting_reason: 'CDN purge', waiting_since: new Date().toISOString(),
    });
    const delivered = await tickets.transitionTicket(db, t3.id, {
      actorId: 'dep-1', actorRoles: ['deployer'], toStatus: 'delivered', reason: 'shipped',
    });
    assert.equal(delivered.ok, true, JSON.stringify(delivered));
    assert.equal(delivered.ticket.waiting_on, null);
    // Bad waiting payload on a transition is refused before moving.
    const t4 = db.seedTicket({ status: 'in_dev', assignee_id: 'eng-1', developer_id: 'eng-1' });
    const noReason = await tickets.transitionTicket(db, t4.id, {
      actorId: 'eng-1', actorRoles: ['engineer'], toStatus: 'pending_review',
      reason: 'done', handoff: 'review', waitingOn: 'dylan',
    });
    assert.deepEqual([noReason.ok, noReason.status, noReason.error], [false, 400, 'waiting_reason_required']);
    assert.equal(db.tickets.find((x) => x.id === t4.id).status, 'in_dev');
  });

  await ok('8e8d615a: claim clears the waiting condition with a history row', async () => {
    const db = new FakeDb();
    const t = db.seedTicket({
      status: 'pending_dev',
      waiting_on: 'external', waiting_reason: 'waiting for the API key',
      waiting_since: new Date().toISOString(),
    });
    const claimed = await tickets.claimTicket(db, t.id, { actorId: 'eng-1', actorRoles: ['engineer'] });
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
    assert.deepEqual([claimed.ticket.waiting_on, claimed.ticket.waiting_reason, claimed.ticket.waiting_since],
      [null, null, null]);
    assert.ok(db.transitions.some((tr) => /Waiting on: External -> none/.test(tr.reason)));
  });

  await ok('8e8d615a: definition-required waiting refuses a move without waiting_on, accepts with it', async () => {
    const db = new FakeDb();
    const wf = db.seedCustomWorkflow({
      name: 'Waiting flow',
      states: [
        { code: 'working', label: 'Working', sort_order: 0, is_start: true, is_terminal: false },
        { code: 'blocked', label: 'Blocked', sort_order: 1, is_start: false, is_terminal: false },
        { code: 'done', label: 'Done', sort_order: 2, is_start: false, is_terminal: true },
      ],
      transitions: [
        { from: 'working', to: 'blocked', role: 'engineer', kind: 'forward', requiresReason: false, requiresHandoff: false, requiresWaiting: true },
        { from: 'blocked', to: 'working', role: 'engineer', kind: 'forward', requiresReason: false, requiresHandoff: false },
        { from: 'working', to: 'done', role: 'engineer', kind: 'forward', requiresReason: false, requiresHandoff: false },
      ],
      roles: {
        working: { role: 'engineer', responsibilities: 'Work' },
        blocked: { role: 'engineer', responsibilities: 'Wait' },
        done: { role: null, responsibilities: 'Done' },
      },
    }, 'proj-1');
    const t = db.seedTicket({ status: 'working', workflow_id: wf.id, project_id: 'proj-1', assignee_id: 'eng-1' });
    const refused = await tickets.transitionTicket(db, t.id, {
      actorId: 'eng-1', actorRoles: ['engineer'], toStatus: 'blocked', reason: 'stuck',
    });
    assert.deepEqual([refused.ok, refused.status, refused.error], [false, 400, 'waiting_required']);
    assert.equal(db.tickets[0].status, 'working', 'refused move does not move');
    const accepted = await tickets.transitionTicket(db, t.id, {
      actorId: 'eng-1', actorRoles: ['engineer'], toStatus: 'blocked', reason: 'stuck',
      waitingOn: 'dylan', waitingReason: 'needs a decision on scope',
    });
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    assert.equal(accepted.ticket.waiting_on, 'dylan');
  });

  await ok('2678b0e6: published snapshot enforces requiresWaiting; legacy definition without flag enforces nothing', async () => {
    const db = new FakeDb();
    const definition = {
      name: 'Snapshot waiting flow',
      states: [
        { code: 'working', label: 'Working', sort_order: 0, is_start: true, is_terminal: false },
        { code: 'blocked', label: 'Blocked', sort_order: 1, is_start: false, is_terminal: false },
        { code: 'done', label: 'Done', sort_order: 2, is_start: false, is_terminal: true },
      ],
      transitions: [
        { from: 'working', to: 'blocked', role: 'engineer', kind: 'forward', requiresReason: false, requiresHandoff: false, requiresWaiting: true },
        { from: 'blocked', to: 'working', role: 'engineer', kind: 'forward', requiresReason: false, requiresHandoff: false },
        { from: 'working', to: 'done', role: 'engineer', kind: 'forward', requiresReason: false, requiresHandoff: false },
      ],
      roles: {
        working: { role: 'engineer', responsibilities: 'Work' },
        blocked: { role: 'engineer', responsibilities: 'Wait' },
        done: { role: null, responsibilities: 'Done' },
      },
    };
    const wf = db.seedCustomWorkflow(definition, 'proj-1');
    // The ticket follows the published version snapshot, whose
    // definition carries the flag exactly as authored.
    db.workflowVersions.push({
      id: 'wv-waiting', workflow_id: wf.id, version: 1,
      definition: JSON.parse(JSON.stringify({ states: definition.states, transitions: definition.transitions, roles: definition.roles })),
      published_at: new Date().toISOString(), published_by: 'admin-1',
    });
    const t = db.seedTicket({ status: 'working', workflow_id: wf.id, workflow_version_id: 'wv-waiting', project_id: 'proj-1', assignee_id: 'eng-1' });
    const refused = await tickets.transitionTicket(db, t.id, {
      actorId: 'eng-1', actorRoles: ['engineer'], toStatus: 'blocked', reason: 'stuck',
    });
    assert.deepEqual([refused.ok, refused.status, refused.error], [false, 400, 'waiting_required']);
    const accepted = await tickets.transitionTicket(db, t.id, {
      actorId: 'eng-1', actorRoles: ['engineer'], toStatus: 'blocked', reason: 'stuck',
      waitingOn: 'dylan', waitingReason: 'needs a decision on scope',
    });
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    assert.equal(accepted.ticket.waiting_on, 'dylan');
    // Legacy definition without the flag: the same move needs no
    // waiting payload.
    const legacy = JSON.parse(JSON.stringify(definition));
    delete legacy.transitions[0].requiresWaiting;
    const wf2 = db.seedCustomWorkflow(legacy, 'proj-1');
    const t2 = db.seedTicket({ status: 'working', workflow_id: wf2.id, project_id: 'proj-1', assignee_id: 'eng-1' });
    const legacyMove = await tickets.transitionTicket(db, t2.id, {
      actorId: 'eng-1', actorRoles: ['engineer'], toStatus: 'blocked', reason: 'stuck',
    });
    assert.equal(legacyMove.ok, true, JSON.stringify(legacyMove));
  });

  await ok('8e8d615a: list filter by waiting_on (kind and none), fields ride list and detail', async () => {
    const db = new FakeDb();
    db.seedTicket({ id: 't-dylan', status: 'in_dev', waiting_on: 'dylan', waiting_reason: 'decision', waiting_since: new Date().toISOString() });
    db.seedTicket({ id: 't-agent', status: 'in_dev', waiting_on: 'agent', waiting_reason: 'answer', waiting_since: new Date().toISOString() });
    db.seedTicket({ id: 't-none', status: 'in_dev' });
    const ids = (rows) => rows.map((r) => r.id).sort();
    assert.deepEqual(ids(await tickets.listTickets(db, null, null, null, null, 'dylan')), ['t-dylan']);
    assert.deepEqual(ids(await tickets.listTickets(db, null, null, null, null, 'agent')), ['t-agent']);
    assert.deepEqual(ids(await tickets.listTickets(db, null, null, null, null, 'none')), ['t-none']);
    assert.deepEqual(ids(await tickets.listTickets(db, null)), ['t-agent', 't-dylan', 't-none'],
      'no filter keeps today\'s list');
    const detail = await tickets.getTicketDetail(db, 't-dylan', { actorId: 'pm-1', actorRoles: ['pm'] });
    assert.equal(detail.ticket.waiting_on, 'dylan');
    assert.equal(detail.ticket.waiting_reason, 'decision');
    assert.ok(detail.ticket.waiting_since);
  });

  // Gate-history flow (ticket 443c1ca1): publishing requires the
  // working -> review and review -> upload gates in applied
  // history; a skip working -> upload exists so a ticket can reach
  // upload without passing review, which is what the guard stops.
  const gateFlow = (gated) => ({
    name: 'Gated publish flow',
    states: [
      { code: 'working', label: 'Working', sort_order: 0, is_start: true, is_terminal: false },
      { code: 'review', label: 'Review', sort_order: 1, is_start: false, is_terminal: false },
      { code: 'upload', label: 'Upload', sort_order: 2, is_start: false, is_terminal: false },
      { code: 'published', label: 'Published', sort_order: 3, is_start: false, is_terminal: true },
    ],
    transitions: [
      { from: 'working', to: 'review', role: 'engineer', kind: 'forward', requiresReason: false, requiresHandoff: false },
      { from: 'working', to: 'upload', role: 'engineer', kind: 'forward', requiresReason: false, requiresHandoff: false },
      { from: 'review', to: 'upload', role: 'reviewer', kind: 'forward', requiresReason: false, requiresHandoff: false },
      { from: 'review', to: 'working', role: 'reviewer', kind: 'return', requiresReason: true, requiresHandoff: false },
      { from: 'upload', to: 'working', role: 'deployer', kind: 'backward', requiresReason: true, requiresHandoff: false },
      { from: 'upload', to: 'published', role: 'deployer', kind: 'forward', requiresReason: false, requiresHandoff: false, ...(gated ? { requiresHistory: [{ from: 'working', to: 'review' }, { from: 'review', to: 'upload' }] } : {}) },
    ],
    roles: {
      working: { role: 'engineer', responsibilities: 'Work' },
      review: { role: 'reviewer', responsibilities: 'Review' },
      upload: { role: 'deployer', responsibilities: 'Upload' },
      published: { role: null, responsibilities: 'Published' },
    },
  });
  const move = (db, id, actorId, role, toStatus, reason) => tickets.transitionTicket(db, id, {
    actorId, actorRoles: [role], toStatus, reason: reason || '',
  });

  await ok('443c1ca1: gated publish refused 409 naming first missing gate; passes after gates; return invalidates', async () => {
    const db = new FakeDb();
    const wf = db.seedCustomWorkflow(gateFlow(true), 'proj-1');
    const t = db.seedTicket({ status: 'upload', workflow_id: wf.id, project_id: 'proj-1', assignee_id: 'dep-1' });
    // Unauthorized caller learns nothing about gates.
    const wrongRole = await move(db, t.id, 'eng-1', 'engineer', 'published');
    assert.deepEqual([wrongRole.ok, wrongRole.status, wrongRole.error], [false, 403, 'wrong_role']);
    assert.ok(!('missingGate' in wrongRole), 'no gate detail for a wrong-role caller');
    // Both gates missing: the first is named, structured, no
    // history row, state unchanged.
    const refused = await move(db, t.id, 'dep-1', 'deployer', 'published');
    assert.deepEqual([refused.ok, refused.status, refused.error], [false, 409, 'gate_not_passed']);
    assert.deepEqual(refused.missingGate, { from: 'working', to: 'review' }, 'first missing gate named');
    assert.match(refused.message, /working -> review/);
    assert.equal(db.tickets.find((x) => x.id === t.id).status, 'upload', 'refused move does not move');
    assert.equal(db.transitions.filter((tr) => tr.ticket_id === t.id).length, 0, 'refusal writes no history row');
    // Pass only the first gate, skip to upload: second gate named.
    assert.equal((await move(db, t.id, 'dep-1', 'deployer', 'working', 'redo')).ok, true);
    assert.equal((await move(db, t.id, 'eng-1', 'engineer', 'review')).ok, true);
    assert.equal((await move(db, t.id, 'rev-1', 'reviewer', 'working', 'changes')).ok, true);
    assert.equal((await move(db, t.id, 'eng-1', 'engineer', 'upload')).ok, true);
    const refused2 = await move(db, t.id, 'dep-1', 'deployer', 'published');
    assert.deepEqual([refused2.ok, refused2.status, refused2.error], [false, 409, 'gate_not_passed']);
    assert.deepEqual(refused2.missingGate, { from: 'working', to: 'review' },
      'the return invalidated the earlier working -> review pass');
    // Pass both gates after the last return: publish applies.
    assert.equal((await move(db, t.id, 'dep-1', 'deployer', 'working', 'redo again')).ok, true);
    assert.equal((await move(db, t.id, 'eng-1', 'engineer', 'review')).ok, true);
    assert.equal((await move(db, t.id, 'rev-1', 'reviewer', 'upload')).ok, true);
    const published = await move(db, t.id, 'dep-1', 'deployer', 'published');
    assert.equal(published.ok, true, JSON.stringify(published));
    assert.equal(published.ticket.status, 'published');
    // Legacy definition without requiresHistory: publish is ungated.
    const legacyWf = db.seedCustomWorkflow(gateFlow(false), 'proj-1');
    const legacy = db.seedTicket({ status: 'upload', workflow_id: legacyWf.id, project_id: 'proj-1', assignee_id: 'dep-1' });
    const legacyMove = await move(db, legacy.id, 'dep-1', 'deployer', 'published');
    assert.equal(legacyMove.ok, true, JSON.stringify(legacyMove));
  });

  await ok('443c1ca1: snapshot carries the gate; in-flight ticket on old snapshot unaffected', async () => {
    const db = new FakeDb();
    const wf = db.seedCustomWorkflow(gateFlow(true), 'proj-1');
    const snapshot = (id, gated) => {
      const def = gateFlow(gated);
      db.workflowVersions.push({
        id, workflow_id: wf.id, version: gated ? 2 : 1,
        definition: JSON.parse(JSON.stringify({ states: def.states, transitions: def.transitions, roles: def.roles })),
        published_at: new Date().toISOString(), published_by: 'admin-1',
      });
    };
    snapshot('wv-gate-old', false);
    snapshot('wv-gate-new', true);
    // Ticket created under the gated snapshot is refused.
    const gatedTicket = db.seedTicket({ status: 'upload', workflow_id: wf.id, workflow_version_id: 'wv-gate-new', project_id: 'proj-1', assignee_id: 'dep-1' });
    const refused = await move(db, gatedTicket.id, 'dep-1', 'deployer', 'published');
    assert.deepEqual([refused.ok, refused.status, refused.error], [false, 409, 'gate_not_passed']);
    // In-flight ticket on the old (ungated) snapshot still publishes,
    // even though the live definition now carries the gate.
    const oldTicket = db.seedTicket({ status: 'upload', workflow_id: wf.id, workflow_version_id: 'wv-gate-old', project_id: 'proj-1', assignee_id: 'dep-1' });
    const published = await move(db, oldTicket.id, 'dep-1', 'deployer', 'published');
    assert.equal(published.ok, true, JSON.stringify(published));
  });

  console.log(`\n${passed} ticket service tests passed.`);
}

main();
