// Relay workflow service unit tests (no live database needed).
// Run: node server/workflows.test.js
// Same pattern as projects.test.js: an in-memory FakeDb implementing
// the { query, withTransaction } interface, understanding exactly the
// SQL the workflow service issues.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const workflows = require('./workflows.js');
const sm = require('./stateMachine.js');
const examples = require('./workflowExamples.js');

let passed = 0;
function ok(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((err) => { console.error(`  ✗ ${name}\n    ${err.message}`); process.exitCode = 1; });
}

// In-memory stand-in for the pg pool: understands exactly the SQL
// statements the workflow service issues, nothing else.
class FakeDb {
  constructor() {
    this.workflows = [];
    this.tickets = [];
    this.projects = [
      { id: 'proj-1', name: 'WebTracker', description: '', workflow_id: null },
      { id: 'proj-2', name: 'Drydock', description: '', workflow_id: null },
    ];
    this.users = [];
    this.workspaces = [];
    this.workspaceMembers = [];
    this.workspaceRoleAssignments = [];
    this.workflowVersions = [];
    this.workspacePins = [];
    this.seq = 0;
  }

  _norm(sql) {
    return sql.replace(/\s+/g, ' ').trim();
  }

  // Seed a workflow row directly (bypassing the service), e.g. an
  // ordinary Global workflow. States/transitions default to the
  // built-in 14-state definition (ch. 15).
  seedWorkflow({ id, project_id = null, name, roles, states, transitions }) {
    const row = {
      id: id || `wf-${++this.seq}`,
      project_id,
      name,
      roles: roles || workflows.BUILTIN_WORKFLOW_ROLES,
      states: states || sm.BUILTIN_STATES,
      transitions: transitions || sm.BUILTIN_DEFINITION.transitions,
      created_by: 'pm-1',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this.workflows.push(row);
    return row;
  }

  // Seed a ticket row for the state_in_use / workflow_in_use guards.
  seedTicket({ id, workflow_id = null, status, workflow_version_id = null }) {
    const row = { id: id || `ticket-${++this.seq}`, workflow_id, status, workflow_version_id };
    this.tickets.push(row);
    return row;
  }

  // Seed the former Default row as it stands after migration 020: an
  // ordinary Global workflow named 'Default' with the built-in
  // definition — no flag makes it special anymore.
  seedGlobalFlow() {
    return this.seedWorkflow({ name: 'Default' });
  }

  async query(text, params = []) {
    const sql = this._norm(text);

    if (/^SELECT \* FROM projects WHERE id = \$1/.test(sql)) {
      const p = this.projects.find((x) => x.id === params[0]);
      return { rows: p ? [{ ...p }] : [] };
    }
    if (sql.startsWith('UPDATE projects SET workflow_id')) {
      const p = this.projects.find((x) => x.id === params[1]);
      if (!p) return { rows: [] };
      p.workflow_id = params[0];
      p.updated_at = new Date().toISOString();
      return { rows: [{ ...p }] };
    }
    if (sql.startsWith('SELECT id, name FROM projects WHERE workflow_id = $1')) {
      const p = this.projects.find((x) => x.workflow_id === params[0]);
      return { rows: p ? [{ id: p.id, name: p.name }] : [] };
    }
    if (/^SELECT \* FROM workflows WHERE id = \$1/.test(sql)) {
      const w = this.workflows.find((x) => x.id === params[0]);
      return { rows: w ? [{ ...w }] : [] };
    }
    if (sql.startsWith('SELECT * FROM workflows WHERE project_id = $1 OR project_id IS NULL')) {
      const rows = this.workflows.filter((w) => w.project_id === params[0] || !w.project_id);
      return { rows: rows.map((w) => ({ ...w })) };
    }
    if (sql === 'SELECT * FROM workflows ORDER BY created_at ASC, id ASC') {
      return { rows: this.workflows.map((w) => ({ ...w })) };
    }
    if (sql.startsWith('INSERT INTO workflows')) {
      const key = `${params[1] === null ? 'null' : params[1]}:${params[0]}`;
      if (this.workflows.some((w) => `${w.project_id === null ? 'null' : w.project_id}:${w.name}` === key)) {
        const err = new Error('duplicate key value violates unique constraint "idx_workflows_name"');
        err.code = '23505';
        throw err;
      }
      const row = {
        id: `wf-${++this.seq}`,
        name: params[0],
        project_id: params[1],
        roles: JSON.parse(params[2]),
        states: JSON.parse(params[3]),
        transitions: JSON.parse(params[4]),
        created_by: params[5],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      this.workflows.push(row);
      return { rows: [{ ...row }] };
    }
    if (sql.startsWith('UPDATE workflows SET name = $1, project_id = $2')) {
      const w = this.workflows.find((x) => x.id === params[5]);
      if (!w) return { rows: [] };
      if (this.workflows.some((x) => x.id !== w.id && x.project_id === params[1] && x.name === params[0])) {
        const err = new Error('duplicate key value violates unique constraint "idx_workflows_name"');
        err.code = '23505';
        throw err;
      }
      w.name = params[0];
      w.project_id = params[1];
      w.roles = JSON.parse(params[2]);
      w.states = JSON.parse(params[3]);
      w.transitions = JSON.parse(params[4]);
      w.updated_at = new Date().toISOString();
      return { rows: [{ ...w }] };
    }
    if (sql.startsWith('SELECT DISTINCT status FROM tickets WHERE workflow_id = $1 AND workflow_version_id IS NULL AND status = ANY($2)')) {
      const rows = this.tickets.filter((t) => t.workflow_id === params[0] && !t.workflow_version_id && params[1].includes(t.status));
      const distinct = [...new Set(rows.map((t) => t.status))];
      return { rows: distinct.map((status) => ({ status })) };
    }
    if (sql.startsWith('SELECT id FROM tickets WHERE workflow_id = $1 LIMIT 1')) {
      const t = this.tickets.find((x) => x.workflow_id === params[0]);
      return { rows: t ? [{ id: t.id }] : [] };
    }
    if (sql.startsWith('DELETE FROM workflows WHERE id')) {
      const idx = this.workflows.findIndex((x) => x.id === params[0]);
      if (idx === -1) return { rows: [] };
      const [removed] = this.workflows.splice(idx, 1);
      return { rows: [{ ...removed }] };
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

    if (sql.startsWith('INSERT INTO workspace_role_assignments')) {
      const row = { workspace_id: params[0], workflow_id: params[1], user_id: params[2], role: params[3] };
      if (!this.workspaceRoleAssignments.some((a) =>
        a.workspace_id === row.workspace_id && a.workflow_id === row.workflow_id
        && a.user_id === row.user_id && a.role === row.role)) {
        this.workspaceRoleAssignments.push(row);
      }
      return { rows: [] };
    }
    if (sql.startsWith('INSERT INTO workspace_members')) {
      const row = { workspace_id: params[0], user_id: params[1] };
      if (!this.workspaceMembers.some((m) => m.workspace_id === row.workspace_id && m.user_id === row.user_id)) {
        this.workspaceMembers.push(row);
      }
      return { rows: [] };
    }
    throw new Error(`FakeDb: unhandled query: ${sql}`);
  }

  async withTransaction(fn) {
    const snap = JSON.stringify({ workflows: this.workflows, tickets: this.tickets, projects: this.projects, workflowVersions: this.workflowVersions, workspacePins: this.workspacePins, workspaceRoleAssignments: this.workspaceRoleAssignments, workspaceMembers: this.workspaceMembers, workspaces: this.workspaces, users: this.users });
    try {
      return await fn(this);
    } catch (err) {
      const restored = JSON.parse(snap);
      this.workflows = restored.workflows;
      this.tickets = restored.tickets;
      this.projects = restored.projects;
      this.workflowVersions = restored.workflowVersions;
      this.workspacePins = restored.workspacePins;
      this.workspaceRoleAssignments = restored.workspaceRoleAssignments;
      this.workspaceMembers = restored.workspaceMembers;
      this.workspaces = restored.workspaces;
      this.users = restored.users;
      throw err;
    }
  }
}

const PM = { actorId: 'pm-1', actorRoles: ['pm'] };
const ADMIN = { actorId: 'admin-1', actorRoles: ['admin'] };

function rolesWith(overrides = {}) {
  const base = JSON.parse(JSON.stringify(workflows.BUILTIN_WORKFLOW_ROLES));
  for (const [status, entry] of Object.entries(overrides)) {
    base[status] = { ...base[status], ...entry };
  }
  return base;
}

async function main() {
  console.log('Relay workflow service tests:');

  await ok('built-in roles match the state machine (first rule per state)', async () => {
    const roles = workflows.BUILTIN_WORKFLOW_ROLES;
    assert.equal(Object.keys(roles).length, 14);
    assert.equal(roles.requirement.role, 'leader');
    assert.equal(roles.decomposing.role, 'leader');
    assert.equal(roles.needs_clarification.role, 'pm');
    assert.equal(roles.pending_dev.role, 'engineer');
    assert.equal(roles.in_dev.role, 'engineer');
    assert.equal(roles.pending_review.role, 'reviewer');
    assert.equal(roles.in_review.role, 'reviewer');
    assert.equal(roles.pending_test.role, 'tester');
    assert.equal(roles.in_test.role, 'tester');
    assert.equal(roles.needs_acceptance_clarification.role, 'pm');
    assert.equal(roles.pending_deploy.role, 'deployer');
    assert.equal(roles.deploying.role, 'deployer');
    assert.equal(roles.delivered.role, null);
    assert.equal(roles.cancelled.role, null);
    for (const status of sm.STATUSES) {
      assert.equal(typeof roles[status].responsibilities, 'string');
      assert.ok(roles[status].responsibilities.length > 0);
    }
  });

  await ok('isBuiltinDefinition: the built-in definition matches, a role override still matches, a different flow does not', async () => {
    const sm = require('./stateMachine.js');
    assert.equal(workflows.isBuiltinDefinition(sm.BUILTIN_DEFINITION), true);
    assert.equal(workflows.isBuiltinDefinition(workflows.builtinDefinition()), true);
    const overridden = workflows.builtinDefinition();
    overridden.roles = JSON.parse(JSON.stringify(overridden.roles));
    overridden.roles.pending_dev = { role: 'tester', responsibilities: 'Pick it up instead.' };
    assert.equal(workflows.isBuiltinDefinition(overridden), true);
    const custom = workflows.builtinDefinition();
    custom.states = custom.states.slice(0, 3);
    assert.equal(workflows.isBuiltinDefinition(custom), false);
    assert.equal(workflows.isBuiltinDefinition(null), false);
  });

  await ok('isBuiltinDefinition: a stored definition with reordered keys still matches, a reordered different flow does not', async () => {
    // A stored workflow row serializes its states and transitions
    // with whatever key order the JSONB round-trip produced; the
    // comparison must ignore key order (ticket 41d93d61).
    const reorderKeys = (value) => {
      if (Array.isArray(value)) return value.map(reorderKeys);
      if (value && typeof value === 'object') {
        const out = {};
        for (const key of Object.keys(value).reverse()) out[key] = reorderKeys(value[key]);
        return out;
      }
      return value;
    };
    const stored = reorderKeys(workflows.builtinDefinition());
    // Prove the test exercises the key-order difference: the raw
    // JSON strings differ, so the old string comparison would fail.
    assert.notEqual(JSON.stringify(stored.states), JSON.stringify(sm.BUILTIN_STATES));
    assert.notEqual(JSON.stringify(stored.transitions), JSON.stringify(sm.BUILTIN_DEFINITION.transitions));
    assert.equal(workflows.isBuiltinDefinition(stored), true);
    const different = reorderKeys(workflows.builtinDefinition());
    different.transitions = different.transitions.slice(0, 5);
    assert.equal(workflows.isBuiltinDefinition(different), false);
  });

  await ok('validateRolesMap: complete map passes, missing/extra/illegal entries fail', async () => {
    assert.equal(workflows.validateRolesMap(workflows.BUILTIN_WORKFLOW_ROLES).ok, true);
    const missing = rolesWith();
    delete missing.in_dev;
    assert.equal(workflows.validateRolesMap(missing).ok, false);
    const extra = rolesWith({ bogus_state: { role: 'pm', responsibilities: 'x' } });
    assert.equal(workflows.validateRolesMap(extra).ok, false);
    const badRole = rolesWith({ in_dev: { role: 'admin' } });
    assert.equal(workflows.validateRolesMap(badRole).ok, false);
    const emptyResp = rolesWith({ in_dev: { responsibilities: '   ' } });
    assert.equal(workflows.validateRolesMap(emptyResp).ok, false);
    const terminalRole = rolesWith({ delivered: { role: 'pm' } });
    assert.equal(workflows.validateRolesMap(terminalRole).ok, false);
    assert.equal(workflows.validateRolesMap(null).ok, false);
    assert.equal(workflows.validateRolesMap({}).ok, false);
  });

  await ok('a roles map using planner, worker and reporter passes validation on create and update', async () => {
    // Ticket 4b487343: the Red Team Operations workflow assigns states
    // to planner, worker and reporter. The map must validate, and an
    // Admin must be able to create a workflow with it and update a
    // workflow to it — the new roles behave like the existing ones.
    const redTeamRoles = rolesWith({
      requirement: { role: 'planner', responsibilities: 'Plan the operation' },
      in_dev: { role: 'worker', responsibilities: 'Do the work' },
      pending_review: { role: 'reporter', responsibilities: 'Report the outcome' },
    });
    assert.equal(workflows.validateRolesMap(redTeamRoles).ok, true);
    const db = new FakeDb();
    const created = await workflows.createWorkflow(db, {
      ...ADMIN, name: 'Red Team Operations', projectId: 'proj-1', roles: redTeamRoles,
    });
    assert.equal(created.ok, true, created.error || '');
    assert.equal(created.workflow.roles.requirement.role, 'planner');
    assert.equal(created.workflow.roles.in_dev.role, 'worker');
    assert.equal(created.workflow.roles.pending_review.role, 'reporter');
    const updated = await workflows.updateWorkflow(db, created.workflow.id, {
      ...ADMIN, roles: rolesWith({
        requirement: { role: 'planner', responsibilities: 'Plan the operation' },
        decomposing: { role: 'worker', responsibilities: 'Do the work' },
        in_test: { role: 'reporter', responsibilities: 'Report the outcome' },
      }),
    });
    assert.equal(updated.ok, true, updated.error || '');
    assert.equal(updated.workflow.roles.decomposing.role, 'worker');
    assert.equal(updated.workflow.roles.in_test.role, 'reporter');
  });

  await ok('Only Admin may create a workflow; PM and other roles may not', async () => {
    const db = new FakeDb();
    const byAdmin = await workflows.createWorkflow(db, {
      ...ADMIN, name: 'Strict', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES,
    });
    assert.equal(byAdmin.ok, true);
    assert.equal(byAdmin.status, 201);
    assert.equal(byAdmin.workflow.name, 'Strict');
    assert.equal(byAdmin.workflow.project_id, 'proj-1');
    assert.deepEqual(byAdmin.workflow.roles, workflows.BUILTIN_WORKFLOW_ROLES);
    const byPm = await workflows.createWorkflow(db, {
      ...PM, name: 'Loose', projectId: 'proj-2', roles: workflows.BUILTIN_WORKFLOW_ROLES,
    });
    assert.equal(byPm.ok, false);
    assert.equal(byPm.status, 403);
    assert.equal(byPm.error, 'wrong_role');
    const byEngineer = await workflows.createWorkflow(db, {
      actorId: 'dev-1', actorRoles: ['engineer'],
      name: 'Nope', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES,
    });
    assert.equal(byEngineer.ok, false);
    assert.equal(byEngineer.status, 403);
    assert.equal(byEngineer.error, 'wrong_role');
  });

  await ok('PM is refused all four workflow mutations', async () => {
    const db = new FakeDb();
    const created = await workflows.createWorkflow(db, {
      ...ADMIN, name: 'A', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES,
    });
    assert.equal(created.ok, true);
    const id = created.workflow.id;
    const create = await workflows.createWorkflow(db, {
      ...PM, name: 'B', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES,
    });
    assert.equal(create.ok, false);
    assert.equal(create.status, 403);
    assert.equal(create.error, 'wrong_role');
    const update = await workflows.updateWorkflow(db, id, { ...PM, name: 'Renamed' });
    assert.equal(update.ok, false);
    assert.equal(update.status, 403);
    assert.equal(update.error, 'wrong_role');
    const del = await workflows.deleteWorkflow(db, id, { ...PM });
    assert.equal(del.ok, false);
    assert.equal(del.status, 403);
    assert.equal(del.error, 'wrong_role');
    const setActive = await workflows.setActiveWorkflow(db, { ...PM, projectId: 'proj-1', workflowId: id });
    assert.equal(setActive.ok, false);
    assert.equal(setActive.status, 403);
    assert.equal(setActive.error, 'wrong_role');
    // Nothing was mutated: the workflow is still there, unchanged.
    assert.equal(db.workflows.length, 1);
    assert.equal(db.workflows[0].name, 'A');
  });

  await ok('guest is refused all four workflow mutations', async () => {
    const db = new FakeDb();
    const created = await workflows.createWorkflow(db, {
      ...ADMIN, name: 'A', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES,
    });
    assert.equal(created.ok, true);
    const id = created.workflow.id;
    const GUEST = { actorId: 'guest-1', actorRoles: ['guest'] };
    const create = await workflows.createWorkflow(db, {
      ...GUEST, name: 'B', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES,
    });
    assert.equal(create.ok, false);
    assert.equal(create.status, 403);
    assert.equal(create.error, 'wrong_role');
    const update = await workflows.updateWorkflow(db, id, { ...GUEST, name: 'Renamed' });
    assert.equal(update.ok, false);
    assert.equal(update.status, 403);
    assert.equal(update.error, 'wrong_role');
    const del = await workflows.deleteWorkflow(db, id, { ...GUEST });
    assert.equal(del.ok, false);
    assert.equal(del.status, 403);
    assert.equal(del.error, 'wrong_role');
    const setActive = await workflows.setActiveWorkflow(db, { ...GUEST, projectId: 'proj-1', workflowId: id });
    assert.equal(setActive.ok, false);
    assert.equal(setActive.status, 403);
    assert.equal(setActive.error, 'wrong_role');
    // Nothing was mutated: the workflow is still there, unchanged.
    assert.equal(db.workflows.length, 1);
    assert.equal(db.workflows[0].name, 'A');
  });

  await ok('create: name required, unknown project is 400, duplicate name is 409', async () => {
    const db = new FakeDb();
    const noName = await workflows.createWorkflow(db, {
      ...ADMIN, name: '   ', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES,
    });
    assert.equal(noName.ok, false);
    assert.equal(noName.status, 400);
    const unknown = await workflows.createWorkflow(db, {
      ...ADMIN, name: 'X', projectId: 'no-such-project', roles: workflows.BUILTIN_WORKFLOW_ROLES,
    });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.status, 400);
    assert.equal(unknown.error, 'unknown_project');
    const badRoles = await workflows.createWorkflow(db, {
      ...ADMIN, name: 'X', projectId: 'proj-1', roles: { requirement: { role: 'leader', responsibilities: 'x' } },
    });
    assert.equal(badRoles.ok, false);
    assert.equal(badRoles.status, 400);
    assert.equal(badRoles.error, 'invalid_roles');
    await workflows.createWorkflow(db, {
      ...ADMIN, name: 'Strict', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES,
    });
    const dup = await workflows.createWorkflow(db, {
      ...ADMIN, name: 'Strict', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES,
    });
    assert.equal(dup.ok, false);
    assert.equal(dup.status, 409);
    assert.equal(dup.error, 'workflow_name_taken');
    // The same name in another project is fine.
    const otherProject = await workflows.createWorkflow(db, {
      ...ADMIN, name: 'Strict', projectId: 'proj-2', roles: workflows.BUILTIN_WORKFLOW_ROLES,
    });
    assert.equal(otherProject.ok, true);
    assert.equal(db.workflows.length, 2);
  });

  await ok('list: unassigned callers see all, assigned callers see only their project plus the global workflows', async () => {
    const db = new FakeDb();
    db.seedGlobalFlow();
    const a = await workflows.createWorkflow(db, { ...ADMIN, name: 'A', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES });
    await workflows.createWorkflow(db, { ...ADMIN, name: 'B', projectId: 'proj-2', roles: workflows.BUILTIN_WORKFLOW_ROLES });
    const all = await workflows.listWorkflows(db, {});
    assert.equal(all.length, 3);
    const proj1 = await workflows.listWorkflows(db, { projectId: 'proj-1' });
    assert.deepEqual(proj1.map((w) => w.name).sort(), ['A', 'Default']);
    const scoped = await workflows.listWorkflows(db, { assignedProjectId: 'proj-1' });
    assert.deepEqual(scoped.map((w) => w.name).sort(), ['A', 'Default']);
    // Asking for another project while assigned returns nothing.
    assert.deepEqual(await workflows.listWorkflows(db, { projectId: 'proj-2', assignedProjectId: 'proj-1' }), []);
    void a;
  });

  await ok('get: missing is 404, cross-project is 403 out_of_scope, global is visible to all', async () => {
    const db = new FakeDb();
    const def = db.seedGlobalFlow();
    const created = await workflows.createWorkflow(db, { ...ADMIN, name: 'A', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES });
    const own = await workflows.getWorkflow(db, created.workflow.id, { assignedProjectId: 'proj-1' });
    assert.equal(own.ok, true);
    assert.equal(own.workflow.name, 'A');
    const cross = await workflows.getWorkflow(db, created.workflow.id, { assignedProjectId: 'proj-2' });
    assert.equal(cross.ok, false);
    assert.equal(cross.status, 403);
    assert.equal(cross.error, 'out_of_scope');
    const global = await workflows.getWorkflow(db, def.id, { assignedProjectId: 'proj-2' });
    assert.equal(global.ok, true);
    const missing = await workflows.getWorkflow(db, 'no-such-id', {});
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 404);
  });

  await ok('update: name and roles change; invalid roles and duplicate names are rejected', async () => {
    const db = new FakeDb();
    const created = await workflows.createWorkflow(db, { ...ADMIN, name: 'A', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES });
    const id = created.workflow.id;
    const updated = await workflows.updateWorkflow(db, id, {
      ...ADMIN, name: 'A2', roles: rolesWith({ pending_dev: { role: 'tester' } }),
    });
    assert.equal(updated.ok, true);
    assert.equal(updated.workflow.name, 'A2');
    assert.equal(updated.workflow.roles.pending_dev.role, 'tester');
    const badRoles = await workflows.updateWorkflow(db, id, { ...ADMIN, roles: { requirement: { role: 'leader', responsibilities: 'x' } } });
    assert.equal(badRoles.ok, false);
    assert.equal(badRoles.status, 400);
    assert.equal(badRoles.error, 'invalid_roles');
    await workflows.createWorkflow(db, { ...ADMIN, name: 'B', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES });
    const dup = await workflows.updateWorkflow(db, id, { ...ADMIN, name: 'B' });
    assert.equal(dup.ok, false);
    assert.equal(dup.status, 409);
    const notAdmin = await workflows.updateWorkflow(db, id, { actorId: 'dev-1', actorRoles: ['engineer'], name: 'C' });
    assert.equal(notAdmin.ok, false);
    assert.equal(notAdmin.status, 403);
    const missing = await workflows.updateWorkflow(db, 'no-such-id', { ...ADMIN, name: 'C' });
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 404);
  });

  await ok('create: multiple Global workflows are allowed', async () => {
    const db = new FakeDb();
    const first = await workflows.createWorkflow(db, {
      ...ADMIN, name: 'Global A', projectId: null, roles: workflows.BUILTIN_WORKFLOW_ROLES,
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.workflow.project_id, null);
    const second = await workflows.createWorkflow(db, {
      ...ADMIN, name: 'Global B', projectId: null, roles: workflows.BUILTIN_WORKFLOW_ROLES,
    });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(db.workflows.length, 2);
    // The same name in a project is fine too: names are unique per
    // project, and Global workflows live outside every project.
    const scoped = await workflows.createWorkflow(db, {
      ...ADMIN, name: 'Global A', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES,
    });
    assert.equal(scoped.ok, true);
  });

  await ok('update: a workflow moves to another project or to Global; unknown project is 400', async () => {
    const db = new FakeDb();
    const created = await workflows.createWorkflow(db, { ...ADMIN, name: 'A', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES });
    const id = created.workflow.id;
    const moved = await workflows.updateWorkflow(db, id, { ...ADMIN, projectId: 'proj-2' });
    assert.equal(moved.ok, true, JSON.stringify(moved));
    assert.equal(moved.workflow.project_id, 'proj-2');
    const toGlobal = await workflows.updateWorkflow(db, id, { ...ADMIN, projectId: null });
    assert.equal(toGlobal.ok, true, JSON.stringify(toGlobal));
    assert.equal(toGlobal.workflow.project_id, null);
    const unknown = await workflows.updateWorkflow(db, id, { ...ADMIN, projectId: 'no-such-project' });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.status, 400);
    assert.equal(unknown.error, 'unknown_project');
    // The failed move left the workflow Global.
    assert.equal(db.workflows.find((w) => w.id === id).project_id, null);
    // Omitting projectId leaves the project unchanged.
    const renamed = await workflows.updateWorkflow(db, id, { ...ADMIN, name: 'A2' });
    assert.equal(renamed.ok, true);
    assert.equal(renamed.workflow.project_id, null);
    assert.equal(renamed.workflow.name, 'A2');
  });

  await ok('update: moving a workflow to a project where the name is taken is 409', async () => {
    const db = new FakeDb();
    const a = await workflows.createWorkflow(db, { ...ADMIN, name: 'Same', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES });
    await workflows.createWorkflow(db, { ...ADMIN, name: 'Same', projectId: 'proj-2', roles: workflows.BUILTIN_WORKFLOW_ROLES });
    const moved = await workflows.updateWorkflow(db, a.workflow.id, { ...ADMIN, projectId: 'proj-2' });
    assert.equal(moved.ok, false);
    assert.equal(moved.status, 409);
    assert.equal(moved.error, 'workflow_name_taken');
    assert.equal(db.workflows.find((w) => w.id === a.workflow.id).project_id, 'proj-1');
  });

  await ok('update: a workflow that is a project\'s chosen workflow cannot be moved', async () => {
    const db = new FakeDb();
    const created = await workflows.createWorkflow(db, { ...ADMIN, name: 'A', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES });
    await workflows.setActiveWorkflow(db, { ...ADMIN, projectId: 'proj-1', workflowId: created.workflow.id });
    const moved = await workflows.updateWorkflow(db, created.workflow.id, { ...ADMIN, projectId: 'proj-2' });
    assert.equal(moved.ok, false);
    assert.equal(moved.status, 400);
    assert.equal(moved.error, 'workflow_in_use');
    assert.match(moved.message, /change that project's workflow first/);
    assert.equal(db.workflows.find((w) => w.id === created.workflow.id).project_id, 'proj-1');
    // Once the project chooses another workflow, the move goes through.
    await workflows.setActiveWorkflow(db, { ...ADMIN, projectId: 'proj-1', workflowId: null });
    const allowed = await workflows.updateWorkflow(db, created.workflow.id, { ...ADMIN, projectId: 'proj-2' });
    assert.equal(allowed.ok, true, JSON.stringify(allowed));
    assert.equal(allowed.workflow.project_id, 'proj-2');
  });

  await ok('89ca5517: a chosen workflow edits in place; only an actual move is refused', async () => {
    const db = new FakeDb();
    const created = await workflows.createWorkflow(db, { ...ADMIN, name: 'A', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES });
    const id = created.workflow.id;
    await workflows.setActiveWorkflow(db, { ...ADMIN, projectId: 'proj-1', workflowId: id });
    const editedStates = created.workflow.states.map((s, i) => (i === 0 ? { ...s, label: 'Requirement v2' } : s));
    // The editor payload before the fix: same project_id sent with a
    // definition edit. It must succeed and publish a new version.
    const sameProject = await workflows.updateWorkflow(db, id, {
      ...ADMIN, name: 'A', projectId: 'proj-1', states: editedStates,
    });
    assert.equal(sameProject.ok, true, JSON.stringify(sameProject));
    assert.equal(sameProject.workflow.project_id, 'proj-1');
    assert.equal(sameProject.workflow.states[0].label, 'Requirement v2');
    assert.ok(db.workflowVersions.some((v) => v.version === 2), 'definition edit publishes version 2');
    // Omitting project_id (the live workaround) keeps working.
    const omitted = await workflows.updateWorkflow(db, id, { ...ADMIN, name: 'A2' });
    assert.equal(omitted.ok, true, JSON.stringify(omitted));
    assert.equal(omitted.workflow.project_id, 'proj-1');
    // An actual move of the chosen workflow is still refused,
    // including a move to Global.
    for (const target of ['proj-2', null, '']) {
      const moved = await workflows.updateWorkflow(db, id, { ...ADMIN, projectId: target });
      assert.equal(moved.ok, false, `move to ${JSON.stringify(target)} refused`);
      assert.equal(moved.status, 400);
      assert.equal(moved.error, 'workflow_in_use');
    }
    assert.equal(db.workflows.find((w) => w.id === id).project_id, 'proj-1');
    // null/'' equivalence: a chosen Global workflow edited with
    // projectId '' or null is not a move and succeeds.
    const global = await workflows.createWorkflow(db, { ...ADMIN, name: 'G', projectId: null, roles: workflows.BUILTIN_WORKFLOW_ROLES });
    await workflows.setActiveWorkflow(db, { ...ADMIN, projectId: 'proj-2', workflowId: global.workflow.id });
    for (const same of ['', null]) {
      const edited = await workflows.updateWorkflow(db, global.workflow.id, {
        ...ADMIN, name: `G${same === '' ? '1' : '2'}`, projectId: same,
      });
      assert.equal(edited.ok, true, JSON.stringify(edited));
      assert.equal(edited.workflow.project_id, null);
    }
    // Editor source: update omits unchanged project_id, and a failed
    // save keeps the form open with the error beside Save.
    const panel = fs.readFileSync(path.join(__dirname, '..', 'src', 'WorkflowsPanel.tsx'), 'utf8');
    assert.ok(panel.includes('formProjectId !== loadedProjectId'), 'unchanged project_id omitted on update');
    assert.ok(panel.includes('setLoadedProjectId(w.project_id'), 'loaded project tracked on open');
    const catchBlock = panel.slice(panel.indexOf('} catch (err) {', panel.indexOf('async function handleSubmit')));
    assert.ok(!catchBlock.slice(0, catchBlock.indexOf('} finally')).includes('setFormOpen(false)'),
      'failed save keeps the form open with edits intact');
    assert.ok(panel.includes('className="banner error" role="alert"'), 'save error is a visible alert in the form');
  });

  await ok('set active: a project chooses its workflow; Global workflows work too; null clears it', async () => {
    const db = new FakeDb();
    db.seedGlobalFlow();
    const a = await workflows.createWorkflow(db, { ...ADMIN, name: 'A', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES });
    const b = await workflows.createWorkflow(db, { ...ADMIN, name: 'B', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES });
    const c = await workflows.createWorkflow(db, { ...ADMIN, name: 'C', projectId: 'proj-2', roles: workflows.BUILTIN_WORKFLOW_ROLES });
    const g = await workflows.createWorkflow(db, { ...ADMIN, name: 'G', projectId: null, roles: workflows.BUILTIN_WORKFLOW_ROLES });
    // No workflow chosen yet: getActiveWorkflow answers null.
    const none = await workflows.getActiveWorkflow(db, 'proj-1', {});
    assert.equal(none.ok, true);
    assert.equal(none.workflow, null);
    const setA = await workflows.setActiveWorkflow(db, { ...ADMIN, projectId: 'proj-1', workflowId: a.workflow.id });
    assert.equal(setA.ok, true);
    assert.equal(setA.workflow.name, 'A');
    let active = await workflows.getActiveWorkflow(db, 'proj-1', {});
    assert.equal(active.workflow.name, 'A');
    assert.equal(db.projects.find((p) => p.id === 'proj-1').workflow_id, a.workflow.id);
    // Choosing B replaces A, in the same project only.
    await workflows.setActiveWorkflow(db, { ...ADMIN, projectId: 'proj-1', workflowId: b.workflow.id });
    active = await workflows.getActiveWorkflow(db, 'proj-1', {});
    assert.equal(active.workflow.name, 'B');
    // Project 2 is untouched: still no workflow chosen.
    const active2 = await workflows.getActiveWorkflow(db, 'proj-2', {});
    assert.equal(active2.ok, true);
    assert.equal(active2.workflow, null);
    // A workflow from another project cannot be chosen here.
    const mismatch = await workflows.setActiveWorkflow(db, { ...ADMIN, projectId: 'proj-1', workflowId: c.workflow.id });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.status, 400);
    assert.equal(mismatch.error, 'workflow_project_mismatch');
    // A Global workflow can be chosen by any project.
    const setG = await workflows.setActiveWorkflow(db, { ...ADMIN, projectId: 'proj-1', workflowId: g.workflow.id });
    assert.equal(setG.ok, true, JSON.stringify(setG));
    assert.equal(setG.workflow.name, 'G');
    active = await workflows.getActiveWorkflow(db, 'proj-1', {});
    assert.equal(active.workflow.name, 'G');
    // Unknown project and unknown workflow.
    const unknownProject = await workflows.setActiveWorkflow(db, { ...ADMIN, projectId: 'no-such-project', workflowId: b.workflow.id });
    assert.equal(unknownProject.ok, false);
    assert.equal(unknownProject.error, 'unknown_project');
    const unknownWorkflow = await workflows.setActiveWorkflow(db, { ...ADMIN, projectId: 'proj-1', workflowId: 'no-such-id' });
    assert.equal(unknownWorkflow.ok, false);
    assert.equal(unknownWorkflow.status, 404);
    // Passing null clears the chosen workflow: back to none.
    const cleared = await workflows.setActiveWorkflow(db, { ...ADMIN, projectId: 'proj-1', workflowId: null });
    assert.equal(cleared.ok, true);
    assert.equal(cleared.workflow, null);
    active = await workflows.getActiveWorkflow(db, 'proj-1', {});
    assert.equal(active.workflow, null);
    assert.equal(db.projects.find((p) => p.id === 'proj-1').workflow_id, null);
  });

  await ok('getActiveWorkflow: unknown project is 400, cross-project is 403', async () => {
    const db = new FakeDb();
    const unknown = await workflows.getActiveWorkflow(db, 'no-such-project', {});
    assert.equal(unknown.ok, false);
    assert.equal(unknown.status, 400);
    assert.equal(unknown.error, 'unknown_project');
    const cross = await workflows.getActiveWorkflow(db, 'proj-1', { assignedProjectId: 'proj-2' });
    assert.equal(cross.ok, false);
    assert.equal(cross.status, 403);
    assert.equal(cross.error, 'out_of_scope');
  });

  await ok('getRoleMap: empty table returns built-in; chosen workflow wins; no chosen workflow means built-in', async () => {
    const empty = new FakeDb();
    assert.deepEqual(await workflows.getRoleMap(empty, 'proj-1'), workflows.BUILTIN_WORKFLOW_ROLES);
    assert.deepEqual(await workflows.getRoleMap(empty, null), workflows.BUILTIN_WORKFLOW_ROLES);

    const withChosen = new FakeDb();
    const chosen = withChosen.seedWorkflow({
      name: 'Custom',
      roles: rolesWith({ pending_dev: { role: 'tester' } }),
    });
    withChosen.projects.find((p) => p.id === 'proj-1').workflow_id = chosen.id;
    const fromChosen = await workflows.getRoleMap(withChosen, 'proj-1');
    assert.equal(fromChosen.pending_dev.role, 'tester');
    assert.equal(fromChosen.requirement.role, 'leader');
    // Another project without a chosen workflow gets the built-in map,
    // even though a Global workflow with custom roles exists.
    const other = await workflows.getRoleMap(withChosen, 'proj-2');
    assert.deepEqual(other, workflows.BUILTIN_WORKFLOW_ROLES);
    // Uncategorized tickets (null project) go straight to built-in.
    const uncategorized = await workflows.getRoleMap(withChosen, null);
    assert.deepEqual(uncategorized, workflows.BUILTIN_WORKFLOW_ROLES);
  });

  await ok('delete: free when unused; refused while a project has chosen it, allowed once the project changes', async () => {
    const db = new FakeDb();
    db.seedGlobalFlow();
    const a = await workflows.createWorkflow(db, { ...ADMIN, name: 'A', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES });
    // Unused: direct delete.
    const direct = await workflows.deleteWorkflow(db, a.workflow.id, { ...ADMIN });
    assert.equal(direct.ok, true);
    assert.equal(db.workflows.filter((w) => w.name !== 'Default').length, 0);
    // Chosen by a project: refused, still there.
    const b = await workflows.createWorkflow(db, { ...ADMIN, name: 'B', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES });
    await workflows.setActiveWorkflow(db, { ...ADMIN, projectId: 'proj-1', workflowId: b.workflow.id });
    const refused = await workflows.deleteWorkflow(db, b.workflow.id, { ...ADMIN });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 400);
    assert.equal(refused.error, 'workflow_used_by_project');
    assert.match(refused.message, /change that project's workflow first/);
    assert.equal(db.workflows.some((w) => w.id === b.workflow.id), true);
    // Once the project chooses another workflow it deletes freely.
    const c = await workflows.createWorkflow(db, { ...ADMIN, name: 'C', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES });
    await workflows.setActiveWorkflow(db, { ...ADMIN, projectId: 'proj-1', workflowId: c.workflow.id });
    const allowed = await workflows.deleteWorkflow(db, b.workflow.id, { ...ADMIN });
    assert.equal(allowed.ok, true);
    assert.equal(db.workflows.some((w) => w.id === b.workflow.id), false);
    // A Global workflow chosen by a project is refused the same way.
    const g = await workflows.createWorkflow(db, { ...ADMIN, name: 'G', projectId: null, roles: workflows.BUILTIN_WORKFLOW_ROLES });
    await workflows.setActiveWorkflow(db, { ...ADMIN, projectId: 'proj-1', workflowId: g.workflow.id });
    const refusedGlobal = await workflows.deleteWorkflow(db, g.workflow.id, { ...ADMIN });
    assert.equal(refusedGlobal.ok, false);
    assert.equal(refusedGlobal.error, 'workflow_used_by_project');
    await workflows.setActiveWorkflow(db, { ...ADMIN, projectId: 'proj-1', workflowId: null });
    const allowedGlobal = await workflows.deleteWorkflow(db, g.workflow.id, { ...ADMIN });
    assert.equal(allowedGlobal.ok, true);
  });

  await ok('delete: non-admin is refused, missing is 404, cross-project is 403', async () => {
    const db = new FakeDb();
    const created = await workflows.createWorkflow(db, { ...ADMIN, name: 'A', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES });
    const notAdmin = await workflows.deleteWorkflow(db, created.workflow.id, { actorId: 'dev-1', actorRoles: ['engineer'] });
    assert.equal(notAdmin.ok, false);
    assert.equal(notAdmin.status, 403);
    const cross = await workflows.deleteWorkflow(db, created.workflow.id, { ...ADMIN, assignedProjectId: 'proj-2' });
    assert.equal(cross.ok, false);
    assert.equal(cross.status, 403);
    assert.equal(cross.error, 'out_of_scope');
    const missing = await workflows.deleteWorkflow(db, 'no-such-id', { ...ADMIN });
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 404);
  });

  await ok('validateWorkflowDefinition: built-in definition and all three example flows validate', async () => {
    const builtin = workflows.validateWorkflowDefinition({
      states: sm.BUILTIN_STATES,
      transitions: sm.BUILTIN_DEFINITION.transitions,
      roles: workflows.BUILTIN_WORKFLOW_ROLES,
    });
    assert.equal(builtin.ok, true);
    for (const ex of examples.EXAMPLE_WORKFLOWS) {
      const check = workflows.validateWorkflowDefinition({
        states: ex.states, transitions: ex.transitions, roles: ex.roles,
      });
      assert.equal(check.ok, true, `${ex.name}: ${check.message || ''}`);
    }
  });

  await ok('validateWorkflowDefinition: a ui_ux prototype state validates', async () => {
    const check = workflows.validateWorkflowDefinition({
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
    });
    assert.equal(check.ok, true, check.message || '');
  });

  await ok('validateWorkflowDefinition: the YouTube Video Production workflow JSON validates (ticket c6bf9e9a)', async () => {
    const def = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'doc', 'youtube-video-production-workflow.json'), 'utf8'));
    const check = workflows.validateWorkflowDefinition({
      states: def.states, transitions: def.transitions, roles: def.roles,
    });
    assert.equal(check.ok, true, check.message || '');
    // 7 states, linear chain, published is the only terminal state.
    assert.deepEqual(def.states.map((s) => s.code), [
      'topic_selection', 'script', 'video_production', 'review',
      'thumbnail_title', 'upload', 'published',
    ]);
    assert.equal(def.states.filter((s) => s.is_start).length, 1);
    assert.equal(def.states.find((s) => s.is_start).code, 'topic_selection');
    assert.deepEqual(def.states.filter((s) => s.is_terminal).map((s) => s.code), ['published']);
    assert.equal(def.roles.published.role, null);
    // The linear chain plus the single review -> video_production return.
    assert.equal(def.transitions.length, 7);
    const chain = ['topic_selection', 'script', 'video_production', 'review', 'thumbnail_title', 'upload', 'published'];
    for (let i = 0; i < chain.length - 1; i++) {
      const t = def.transitions.find((x) => x.from === chain[i] && x.to === chain[i + 1]);
      assert.ok(t, `${chain[i]} -> ${chain[i + 1]} missing`);
      assert.equal(t.kind, 'forward');
    }
    const ret = def.transitions.find((t) => t.from === 'review' && t.to === 'video_production');
    assert.ok(ret, 'review -> video_production return missing');
    assert.equal(ret.kind, 'return');
    assert.equal(ret.requiresReason, true);
    assert.equal(ret.role, 'reviewer');
    // Platform roles only: the YouTube role names are a docs mapping,
    // never role values (validateWorkflowDefinition would reject them).
    const youtubeNames = ['producer', 'scriptwriter', 'designer', 'publisher'];
    for (const t of def.transitions) assert.ok(!youtubeNames.includes(t.role), `transition role ${t.role}`);
    for (const entry of Object.values(def.roles)) assert.ok(!entry.role || !youtubeNames.includes(entry.role));
    assert.deepEqual([...new Set(def.transitions.map((t) => t.role))].sort(), ['deployer', 'engineer', 'pm', 'reviewer', 'ui_ux', 'video_producer']);
    // No filming state, and the avatar intro is part of video_production.
    assert.ok(!def.states.some((s) => s.code.includes('film')));
    assert.match(def.roles.video_production.responsibilities, /avatar intro/i);
    assert.match(def.roles.video_production.responsibilities, /Dylan/);
  });

  await ok('validateWorkflowDefinition: structural failures are rejected with invalid_workflow', async () => {
    const base = examples.FLOW_WITH_CONFIRMATION;
    const bad = (mutate) => {
      const def = JSON.parse(JSON.stringify({ states: base.states, transitions: base.transitions, roles: base.roles }));
      mutate(def);
      return workflows.validateWorkflowDefinition(def);
    };
    assert.equal(bad((d) => { d.states[0].is_start = false; }).error, 'invalid_workflow'); // no start
    assert.equal(bad((d) => { d.states[1].is_start = true; }).error, 'invalid_workflow'); // two starts
    assert.equal(bad((d) => { d.states[4].is_terminal = false; }).error, 'invalid_workflow'); // no terminal
    assert.equal(bad((d) => { d.states.push({ code: 'orphan', label: 'Orphan', sort_order: 5, is_start: false, is_terminal: false }); }).error, 'invalid_workflow'); // unreachable + no outgoing
    assert.equal(bad((d) => { d.states[1].code = 'Feature Planning'; }).error, 'invalid_workflow'); // bad code
    assert.equal(bad((d) => { d.states[1].code = 'user_requirement'; }).error, 'invalid_workflow'); // duplicate code
    assert.equal(bad((d) => { d.transitions[0].to = 'no_such_state'; }).error, 'invalid_workflow'); // unknown to
    assert.equal(bad((d) => { d.transitions[0].from = d.transitions[0].to; }).error, 'invalid_workflow'); // self loop
    assert.equal(bad((d) => { d.transitions.push({ ...d.transitions[1] }); }).error, 'invalid_workflow'); // duplicate (from,to)
    assert.equal(bad((d) => { d.transitions[3].requiresReason = false; }).error, 'invalid_workflow'); // backward without reason
    assert.equal(bad((d) => { d.transitions[0].kind = 'teleport'; }).error, 'invalid_workflow'); // bad kind
    assert.equal(bad((d) => { d.transitions[0].role = 'admin'; }).error, 'invalid_workflow'); // bad role
    assert.equal(bad((d) => { delete d.roles.spec_generation; }).error, 'invalid_roles'); // roles must cover states
    assert.equal(bad((d) => { d.roles.delivered.role = 'pm'; }).error, 'invalid_roles'); // terminal needs null role
  });

  await ok('create with states/transitions: example flow A round-trips, transition roles follow the roles map', async () => {
    const db = new FakeDb();
    const ex = examples.FLOW_WITH_CONFIRMATION;
    // Deliberately send one stale transition role: the server must
    // re-derive it from the roles map on save (ch. 15).
    const transitions = JSON.parse(JSON.stringify(ex.transitions));
    transitions[1].role = 'pm'; // feature_planning's role is leader
    const created = await workflows.createWorkflow(db, {
      ...ADMIN, name: ex.name, projectId: 'proj-1',
      roles: ex.roles, states: ex.states, transitions,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.status, 201);
    assert.equal(created.workflow.states.length, 5);
    assert.equal(created.workflow.transitions.length, 5);
    const fixed = created.workflow.transitions.find((t) => t.from === 'feature_planning');
    assert.equal(fixed.role, 'leader');
    // The definition stored can be resolved back.
    const definition = await workflows.getWorkflowDefinition(db, created.workflow.id);
    assert.equal(definition.states.length, 5);
    assert.equal(definition.roles.feature_planning.role, 'leader');
    // A workflow created without states/transitions defaults to the
    // built-in definition.
    const plain = await workflows.createWorkflow(db, {
      ...ADMIN, name: 'Plain', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES,
    });
    assert.equal(plain.workflow.states.length, 14);
    assert.equal(plain.workflow.transitions.length, sm.BUILTIN_DEFINITION.transitions.length);
  });

  await ok('create with an invalid definition is 400 invalid_workflow', async () => {
    const db = new FakeDb();
    const ex = examples.FLOW_WITH_CONFIRMATION;
    const states = JSON.parse(JSON.stringify(ex.states));
    states[0].is_start = false;
    const result = await workflows.createWorkflow(db, {
      ...ADMIN, name: 'Bad', projectId: 'proj-1',
      roles: ex.roles, states, transitions: ex.transitions,
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    assert.equal(result.error, 'invalid_workflow');
    assert.equal(db.workflows.length, 0);
  });

  await ok('listWorkflowExamples returns the three example flows, each a valid definition', () => {
    const listed = workflows.listWorkflowExamples();
    assert.equal(listed.length, 3);
    assert.deepEqual(listed.map((w) => w.name), examples.EXAMPLE_WORKFLOWS.map((w) => w.name));
    // Single source of truth: the endpoint serves the fixtures
    // themselves, so the editor's templates can never drift from the
    // tested definitions.
    assert.deepEqual(listed, examples.EXAMPLE_WORKFLOWS);
    for (const ex of listed) {
      const check = workflows.validateWorkflowDefinition(ex);
      assert.equal(check.ok, true, `${ex.name}: ${check.message || ''}`);
    }
    // Returned copies are detached: mutating one must not corrupt
    // the module's fixtures for the next caller.
    listed[0].states[0].label = 'MUTATED';
    assert.notEqual(examples.EXAMPLE_WORKFLOWS[0].states[0].label, 'MUTATED');
  });

  await ok('create with empty states is rejected: a blank draft cannot be saved', async () => {
    const db = new FakeDb();
    // The editor starts new workflows blank, but the draft lives only
    // in the browser: saving an empty definition is still refused.
    const empty = await workflows.createWorkflow(db, {
      ...ADMIN, name: 'Empty', projectId: 'proj-1', roles: {}, states: [], transitions: [],
    });
    assert.equal(empty.ok, false);
    assert.equal(empty.status, 400);
    assert.equal(empty.error, 'invalid_workflow');
    assert.equal(db.workflows.length, 0);
    // Empty transitions are refused too, even with valid states.
    const ex = examples.FLOW_INCIDENT;
    const noTransitions = await workflows.createWorkflow(db, {
      ...ADMIN, name: 'No transitions', projectId: 'proj-1',
      roles: ex.roles, states: ex.states, transitions: [],
    });
    assert.equal(noTransitions.ok, false);
    assert.equal(noTransitions.status, 400);
    assert.equal(noTransitions.error, 'invalid_workflow');
    assert.equal(db.workflows.length, 0);
  });

  await ok('update: a roles-only change re-derives the stored transition roles', async () => {
    const db = new FakeDb();
    const created = await workflows.createWorkflow(db, { ...ADMIN, name: 'A', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES });
    const id = created.workflow.id;
    const updated = await workflows.updateWorkflow(db, id, {
      ...ADMIN, roles: rolesWith({ pending_dev: { role: 'tester' } }),
    });
    assert.equal(updated.ok, true);
    assert.equal(updated.workflow.roles.pending_dev.role, 'tester');
    const moved = updated.workflow.transitions.find((t) => t.from === 'pending_dev');
    assert.equal(moved.role, 'tester');
    assert.equal(updated.workflow.states.length, 14);
  });

  await ok('create/update: a backward transition keeps the role the designer gave it (ticket a0767724)', async () => {
    const db = new FakeDb();
    // The built-in flow's pending_dev -> decomposing return is
    // performed by the Leader, not by pending_dev's owner (engineer).
    // Creating a workflow from the built-in definition must keep that
    // role; re-deriving it from the roles map would silently hand the
    // return to the engineer.
    const created = await workflows.createWorkflow(db, { ...ADMIN, name: 'Built-in copy', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES });
    assert.equal(created.ok, true, JSON.stringify(created));
    const ret = created.workflow.transitions.find((t) => t.from === 'pending_dev' && t.to === 'decomposing');
    assert.ok(ret, 'the return transition must exist');
    assert.equal(ret.role, 'leader');
    assert.equal(ret.kind, 'return');
    // A roles-only update that reassigns pending_dev still keeps the
    // return with the Leader while the pickup follows the map.
    const updated = await workflows.updateWorkflow(db, created.workflow.id, {
      ...ADMIN, roles: rolesWith({ pending_dev: { role: 'tester' } }),
    });
    assert.equal(updated.ok, true, JSON.stringify(updated));
    const moved = updated.workflow.transitions.find((t) => t.from === 'pending_dev' && t.to === 'in_dev');
    assert.equal(moved.role, 'tester');
    const kept = updated.workflow.transitions.find((t) => t.from === 'pending_dev' && t.to === 'decomposing');
    assert.equal(kept.role, 'leader');
  });

  await ok('update: removing a state that has live tickets is refused; removing an unused state is fine', async () => {
    const db = new FakeDb();
    const ex = examples.FLOW_WITH_CONFIRMATION;
    const created = await workflows.createWorkflow(db, {
      ...ADMIN, name: ex.name, projectId: 'proj-1',
      roles: ex.roles, states: ex.states, transitions: ex.transitions,
    });
    const id = created.workflow.id;
    db.seedTicket({ workflow_id: id, status: 'feature_planning' });
    // Removing feature_planning while a live ticket sits in it: the
    // definition itself stays valid (a direct pickup from
    // user_requirement to user_confirmation replaces the chain), so
    // only the state_in_use guard can refuse.
    const states = JSON.parse(JSON.stringify(ex.states)).filter((s) => s.code !== 'feature_planning');
    const transitions = JSON.parse(JSON.stringify(ex.transitions)).filter(
      (t) => t.from !== 'feature_planning' && t.to !== 'feature_planning'
    );
    transitions.push({ from: 'user_requirement', to: 'user_confirmation', role: 'leader', requiresReason: false, requiresHandoff: false, kind: 'pickup', selfCheck: false });
    const roles = JSON.parse(JSON.stringify(ex.roles));
    delete roles.feature_planning;
    const refused = await workflows.updateWorkflow(db, id, { ...ADMIN, states, transitions, roles });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 400);
    assert.equal(refused.error, 'state_in_use');
    assert.match(refused.message, /feature_planning/);
    // An unused state removes cleanly: spec_generation goes, and
    // user_confirmation hands straight to delivered.
    const states2 = JSON.parse(JSON.stringify(ex.states)).filter((s) => s.code !== 'spec_generation');
    const transitions2 = JSON.parse(JSON.stringify(ex.transitions)).filter(
      (t) => t.from !== 'spec_generation' && t.to !== 'spec_generation'
    );
    transitions2.push({ from: 'user_confirmation', to: 'delivered', role: 'pm', requiresReason: false, requiresHandoff: false, kind: 'forward', selfCheck: false });
    const roles2 = JSON.parse(JSON.stringify(ex.roles));
    delete roles2.spec_generation;
    const allowed = await workflows.updateWorkflow(db, id, { ...ADMIN, states: states2, transitions: transitions2, roles: roles2 });
    assert.equal(allowed.ok, true, JSON.stringify(allowed));
    assert.equal(allowed.workflow.states.length, 4);
  });

  await ok('delete: a workflow with live tickets is refused', async () => {
    const db = new FakeDb();
    const created = await workflows.createWorkflow(db, { ...ADMIN, name: 'A', projectId: 'proj-1', roles: workflows.BUILTIN_WORKFLOW_ROLES });
    db.seedTicket({ workflow_id: created.workflow.id, status: 'requirement' });
    const refused = await workflows.deleteWorkflow(db, created.workflow.id, { ...ADMIN });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 400);
    assert.equal(refused.error, 'workflow_in_use');
    assert.equal(db.workflows.length, 1);
  });

  await ok('definitionForTicket: no workflow means built-in; a workflow means its own definition; a missing row is flagged', async () => {
    const db = new FakeDb();
    const plain = await workflows.definitionForTicket(db, { workflow_id: null });
    assert.equal(plain.missing, false);
    assert.equal(plain.definition.states.length, 14);
    const ex = examples.FLOW_INCIDENT;
    const created = await workflows.createWorkflow(db, {
      ...ADMIN, name: ex.name, projectId: 'proj-1',
      roles: ex.roles, states: ex.states, transitions: ex.transitions,
    });
    const custom = await workflows.definitionForTicket(db, { workflow_id: created.workflow.id });
    assert.equal(custom.missing, false);
    assert.equal(custom.definition.states.length, 3);
    assert.equal(custom.definition.states[0].code, 'system_event');
    const missing = await workflows.definitionForTicket(db, { workflow_id: 'no-such-workflow' });
    assert.equal(missing.missing, true);
    assert.equal(missing.definition, null);
    // getWorkflowDefinition: stored row resolves, unknown id is null.
    const resolved = await workflows.getWorkflowDefinition(db, created.workflow.id);
    assert.equal(resolved.states.length, 3);
    assert.equal(await workflows.getWorkflowDefinition(db, 'no-such-id'), null);
  });


  await ok('S2: project workflows are visible only to Project Workspace members; global ones to everyone (ticket fdc8d948)', async () => {
    const db = new FakeDb();
    const global = db.seedWorkflow({ name: 'Global flow', project_id: null });
    const inA = db.seedWorkflow({ name: 'Alpha flow', project_id: 'proj-1' });
    const inB = db.seedWorkflow({ name: 'Beta flow', project_id: 'proj-2' });
    const memberA = {
      user_id: 'u-1',
      memberships: [{ workspace_id: 'ws-a', project_id: 'proj-1', name: 'Default', is_default: true }],
      role_assignments: [], key_workspace_id: null, auth_type: 'session',
    };
    const listed = await workflows.listWorkflows(db, { actor: memberA });
    assert.deepEqual(listed.map((w) => w.id).sort(), [global.id, inA.id].sort());
    const denied = await workflows.getWorkflow(db, inB.id, { actor: memberA });
    assert.deepEqual([denied.ok, denied.status, denied.error], [false, 404, 'workflow_not_found']);
    assert.equal((await workflows.getWorkflow(db, inA.id, { actor: memberA })).ok, true);
    assert.equal((await workflows.getWorkflow(db, global.id, { actor: memberA })).ok, true);
    // Creating a workflow inside a Project the actor does not belong
    // to answers like a missing Project.
    const deniedCreate = await workflows.createWorkflow(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Sneaky', projectId: 'proj-2', actor: memberA,
    });
    assert.deepEqual([deniedCreate.ok, deniedCreate.status, deniedCreate.error], [false, 404, 'project_not_found']);
  });


  await ok('S3: creation publishes version 1; a definition edit publishes the next; a name-only edit publishes nothing (ticket 0dec4b81)', async () => {
    const db = new FakeDb();
    const created = await workflows.createWorkflow(db, {
      ...ADMIN, name: 'Versioned flow',
      roles: workflows.BUILTIN_WORKFLOW_ROLES,
      states: sm.BUILTIN_STATES,
      transitions: sm.BUILTIN_DEFINITION.transitions,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.workflow.version, 1);
    assert.equal(db.workflowVersions.length, 1);
    assert.equal(db.workflowVersions[0].published_by, 'admin-1');
    assert.equal(db.workflowVersions[0].definition.states.length, sm.BUILTIN_STATES.length);
    // Name-only edit: no new version.
    const renamed = await workflows.updateWorkflow(db, created.workflow.id, { ...ADMIN, name: 'Versioned flow v2' });
    assert.equal(renamed.ok, true, JSON.stringify(renamed));
    assert.equal(renamed.workflow.version, 1);
    assert.equal(db.workflowVersions.length, 1, 'a name-only edit publishes nothing');
    // Definition edit: version 2, snapshot carries the edit, v1 intact.
    const editedRoles = rolesWith({ pending_dev: { responsibilities: 'UPDATED RESPONSIBILITY' } });
    const updated = await workflows.updateWorkflow(db, created.workflow.id, { ...ADMIN, roles: editedRoles });
    assert.equal(updated.ok, true, JSON.stringify(updated));
    assert.equal(updated.workflow.version, 2);
    assert.equal(db.workflowVersions.length, 2);
    const v2 = db.workflowVersions.find((v) => v.version === 2);
    assert.equal(v2.definition.roles.pending_dev.responsibilities, 'UPDATED RESPONSIBILITY');
    const v1 = db.workflowVersions.find((v) => v.version === 1);
    assert.notEqual(v1.definition.roles.pending_dev.responsibilities, 'UPDATED RESPONSIBILITY');
  });

  await ok('S3: definitionForTicket resolves the ticket snapshot, not the latest publish (ticket 0dec4b81)', async () => {
    const db = new FakeDb();
    const created = await workflows.createWorkflow(db, {
      ...ADMIN, name: 'Snapshot flow',
      roles: workflows.BUILTIN_WORKFLOW_ROLES,
      states: sm.BUILTIN_STATES,
      transitions: sm.BUILTIN_DEFINITION.transitions,
    });
    const v1 = db.workflowVersions[0];
    const editedRoles = rolesWith({ pending_dev: { responsibilities: 'V2 RESPONSIBILITY' } });
    await workflows.updateWorkflow(db, created.workflow.id, { ...ADMIN, roles: editedRoles });
    const snapshotTicket = { workflow_id: created.workflow.id, workflow_version_id: v1.id };
    const resolved = await workflows.definitionForTicket(db, snapshotTicket);
    assert.equal(resolved.version, 1);
    assert.notEqual(resolved.definition.roles.pending_dev.responsibilities, 'V2 RESPONSIBILITY');
    const liveTicket = { workflow_id: created.workflow.id, workflow_version_id: null };
    const live = await workflows.definitionForTicket(db, liveTicket);
    assert.equal(live.version, null);
    assert.equal(live.definition.roles.pending_dev.responsibilities, 'V2 RESPONSIBILITY');
  });

  await ok('S3: removing a state is allowed when its tickets carry snapshots, blocked for snapshot-less tickets (ticket 0dec4b81)', async () => {
    const flow = (withExtra) => ({
      roles: {
        start: { role: 'pm', responsibilities: 'Start' },
        work: { role: 'engineer', responsibilities: 'Work' },
        ...(withExtra ? { extra: { role: 'engineer', responsibilities: 'Extra' } } : {}),
        done: { role: null, responsibilities: 'Done' },
      },
      states: [
        { code: 'start', label: 'Start', is_start: true, is_terminal: false },
        { code: 'work', label: 'Work', is_start: false, is_terminal: false },
        ...(withExtra ? [{ code: 'extra', label: 'Extra', is_start: false, is_terminal: false }] : []),
        { code: 'done', label: 'Done', is_start: false, is_terminal: true },
      ],
      transitions: [
        { from: 'start', to: 'work', role: 'pm', kind: 'forward', requiresReason: false, requiresHandoff: false },
        ...(withExtra ? [{ from: 'start', to: 'extra', role: 'pm', kind: 'forward', requiresReason: false, requiresHandoff: false }, { from: 'extra', to: 'done', role: 'engineer', kind: 'forward', requiresReason: false, requiresHandoff: false }] : []),
        { from: 'work', to: 'done', role: 'engineer', kind: 'forward', requiresReason: false, requiresHandoff: false },
      ],
    });
    const db = new FakeDb();
    const created = await workflows.createWorkflow(db, { ...ADMIN, name: 'Guard flow', ...flow(true) });
    assert.equal(created.ok, true, JSON.stringify(created));
    const v1 = db.workflowVersions[0];
    db.seedTicket({ workflow_id: created.workflow.id, status: 'extra', workflow_version_id: v1.id });
    const removed = await workflows.updateWorkflow(db, created.workflow.id, { ...ADMIN, ...flow(false) });
    assert.equal(removed.ok, true, `snapshot tickets keep running v1: ${JSON.stringify(removed)}`);
    assert.equal(removed.workflow.version, 2);
    // A snapshot-less ticket in the removed state still blocks.
    const db2 = new FakeDb();
    const created2 = await workflows.createWorkflow(db2, { ...ADMIN, name: 'Guard flow', ...flow(true) });
    db2.seedTicket({ workflow_id: created2.workflow.id, status: 'extra' });
    const blocked = await workflows.updateWorkflow(db2, created2.workflow.id, { ...ADMIN, ...flow(false) });
    assert.deepEqual([blocked.ok, blocked.status, blocked.error], [false, 400, 'state_in_use']);
  });

  await ok('S3: creating a workflow into a Project pins it in every Workspace and assigns human members only (ticket 0dec4b81)', async () => {
    const db = new FakeDb();
    db.workspaces.push(
      { id: 'ws-1', project_id: 'proj-1', name: 'Default', is_default: true },
      { id: 'ws-1b', project_id: 'proj-1', name: 'Partner', is_default: false },
    );
    db.users.push(
      { id: 'human-pm', username: 'human-pm', kind: 'human', roles: ['pm'], project_id: null, is_active: true },
      { id: 'agent-pm', username: 'agent-pm', kind: 'agent', roles: ['pm'], project_id: 'proj-1', is_active: true },
    );
    db.workspaceMembers.push(
      { workspace_id: 'ws-1', user_id: 'human-pm' },
      { workspace_id: 'ws-1', user_id: 'agent-pm' },
    );
    const created = await workflows.createWorkflow(db, {
      ...ADMIN, name: 'Topic flow', projectId: 'proj-1',
      roles: workflows.BUILTIN_WORKFLOW_ROLES,
      states: sm.BUILTIN_STATES,
      transitions: sm.BUILTIN_DEFINITION.transitions,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(db.workspacePins.length, 2, 'pinned in both Workspaces of the Project');
    assert.ok(db.workspacePins.every((p) => p.workflow_id === created.workflow.id));
    const humanSlots = db.workspaceRoleAssignments.filter((a) => a.user_id === 'human-pm');
    assert.deepEqual(humanSlots.map((a) => [a.workspace_id, a.role]), [['ws-1', 'pm']]);
    assert.equal(
      db.workspaceRoleAssignments.filter((a) => a.user_id === 'agent-pm').length, 0,
      'agent slots are explicit — never auto-granted across workflows',
    );
  });

  await ok('S3: setActiveWorkflow provisions the chosen workflow without moving an existing pin (ticket 0dec4b81)', async () => {
    const db = new FakeDb();
    db.workspaces.push({ id: 'ws-1', project_id: 'proj-1', name: 'Default', is_default: true });
    const created = await workflows.createWorkflow(db, {
      ...ADMIN, name: 'Chosen flow', projectId: 'proj-1',
      roles: workflows.BUILTIN_WORKFLOW_ROLES,
      states: sm.BUILTIN_STATES,
      transitions: sm.BUILTIN_DEFINITION.transitions,
    });
    const v1 = db.workflowVersions[0];
    assert.equal(db.workspacePins[0].workflow_version_id, v1.id);
    // Publish v2, then set active: the pin stays at v1 (template
    // default only — existing Workspaces are never re-pointed).
    const editedRoles = rolesWith({ pending_dev: { responsibilities: 'V2' } });
    await workflows.updateWorkflow(db, created.workflow.id, { ...ADMIN, roles: editedRoles });
    const set = await workflows.setActiveWorkflow(db, {
      ...ADMIN, projectId: 'proj-1', workflowId: created.workflow.id,
    });
    assert.equal(set.ok, true, JSON.stringify(set));
    assert.equal(db.workspacePins.length, 1);
    assert.equal(db.workspacePins[0].workflow_version_id, v1.id, 'existing pin unmoved');
  });

  await ok('S3: workflow versions list under the workflow visibility rule (ticket 0dec4b81)', async () => {
    const db = new FakeDb();
    const inA = db.seedWorkflow({ name: 'Alpha flow', project_id: 'proj-1' });
    db.workflowVersions.push({
      id: 'wv-a1', workflow_id: inA.id, version: 1,
      definition: { states: [], transitions: [], roles: {} },
      published_at: '2026-12-12T00:00:00.000Z', published_by: 'admin-1',
    });
    const memberA = {
      user_id: 'u-1',
      memberships: [{ workspace_id: 'ws-a', project_id: 'proj-1', name: 'Default', is_default: true }],
      role_assignments: [], key_workspace_id: null, auth_type: 'session',
    };
    const memberB = {
      user_id: 'u-2',
      memberships: [{ workspace_id: 'ws-b', project_id: 'proj-2', name: 'Default', is_default: true }],
      role_assignments: [], key_workspace_id: null, auth_type: 'session',
    };
    const listed = await workflows.listWorkflowVersions(db, inA.id, { actor: memberA });
    assert.equal(listed.ok, true, JSON.stringify(listed));
    assert.deepEqual(listed.versions.map((v) => v.version), [1]);
    const denied = await workflows.listWorkflowVersions(db, inA.id, { actor: memberB });
    assert.deepEqual([denied.ok, denied.status, denied.error], [false, 404, 'workflow_not_found']);
  });

  await ok('S3 fix: moving a workflow into a foreign Project is 404 and provisions nothing (ticket 0dec4b81)', async () => {
    const db = new FakeDb();
    const global = db.seedWorkflow({ name: 'Global flow', project_id: null });
    // The target Project has a default Workspace with a member, so a
    // move that got through would pin the workflow and write human
    // assignments there (and the route would mint agent keys).
    db.workspaces.push({
      id: 'ws-b', project_id: 'proj-2', name: 'Default', is_default: true,
      created_by: 'admin-1', created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    });
    db.users.push({
      id: 'member-b', username: 'member-b', display_name: 'Member B', kind: 'human',
      roles: ['pm'], project_id: 'proj-2', is_active: true,
    });
    db.workspaceMembers.push({ workspace_id: 'ws-b', user_id: 'member-b' });
    const outsider = {
      user_id: 'admin-9',
      memberships: [{ workspace_id: 'ws-a', project_id: 'proj-1', name: 'Default', is_default: true }],
      role_assignments: [], key_workspace_id: null, auth_type: 'session',
    };
    const denied = await workflows.updateWorkflow(db, global.id, {
      actorId: 'admin-9', actorRoles: ['admin'], projectId: 'proj-2', actor: outsider,
    });
    assert.deepEqual([denied.ok, denied.status, denied.error], [false, 404, 'project_not_found']);
    assert.equal(db.workflows.find((w) => w.id === global.id).project_id, null, 'workflow stays Global');
    assert.equal(db.workspacePins.length, 0, 'no pin provisioned');
    assert.equal(db.workspaceRoleAssignments.length, 0, 'no assignment provisioned');
    // A member admin moving it in still works and provisions.
    const member = {
      user_id: 'member-b',
      memberships: [{ workspace_id: 'ws-b', project_id: 'proj-2', name: 'Default', is_default: true }],
      role_assignments: [], key_workspace_id: null, auth_type: 'session',
    };
    const moved = await workflows.updateWorkflow(db, global.id, {
      actorId: 'member-b', actorRoles: ['admin'], projectId: 'proj-2', actor: member,
    });
    assert.equal(moved.ok, true, JSON.stringify(moved));
    assert.equal(moved.workflow.project_id, 'proj-2');
    assert.equal(db.workspacePins.length, 1, 'member move pins the workflow');
  });

  await ok('2678b0e6: requiresWaiting survives normalize, create, update and publish snapshot; editor toggle bound', async () => {
    const definition = (waiting) => ({
      roles: {
        working: { role: 'engineer', responsibilities: 'Work' },
        blocked: { role: 'engineer', responsibilities: 'Wait' },
        done: { role: null, responsibilities: 'Done' },
      },
      states: [
        { code: 'working', label: 'Working', sort_order: 0, is_start: true, is_terminal: false },
        { code: 'blocked', label: 'Blocked', sort_order: 1, is_start: false, is_terminal: false },
        { code: 'done', label: 'Done', sort_order: 2, is_start: false, is_terminal: true },
      ],
      transitions: [
        { from: 'working', to: 'blocked', role: 'engineer', kind: 'forward', requiresReason: false, requiresHandoff: false, ...(waiting === undefined ? {} : { requiresWaiting: waiting }) },
        { from: 'blocked', to: 'working', role: 'engineer', kind: 'forward', requiresReason: false, requiresHandoff: false },
        { from: 'working', to: 'done', role: 'engineer', kind: 'forward', requiresReason: false, requiresHandoff: false },
      ],
    });
    // Normalize: true/false preserved, absent reads as false.
    for (const [input, expected] of [[true, true], [false, false], [undefined, false]]) {
      const clean = workflows.normalizeDefinition(definition(input));
      assert.equal(clean.transitions[0].requiresWaiting, expected, `normalize ${input}`);
      assert.equal(clean.transitions[1].requiresWaiting, false);
    }
    // Create persists the flag and publishes it in version 1.
    const db = new FakeDb();
    const created = await workflows.createWorkflow(db, { ...ADMIN, name: 'Waiting authoring', ...definition(true) });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.workflow.transitions[0].requiresWaiting, true, 'create persists requiresWaiting');
    assert.equal(db.workflowVersions.length, 1);
    assert.equal(db.workflowVersions[0].definition.transitions[0].requiresWaiting, true,
      'publish snapshot carries requiresWaiting');
    // Update toggling it off persists and publishes version 2.
    const updated = await workflows.updateWorkflow(db, created.workflow.id, { ...ADMIN, ...definition(false) });
    assert.equal(updated.ok, true, JSON.stringify(updated));
    assert.equal(updated.workflow.transitions[0].requiresWaiting, false, 'update persists requiresWaiting=false');
    const v2 = db.workflowVersions.find((v) => v.version === 2);
    assert.equal(v2.definition.transitions[0].requiresWaiting, false, 'v2 snapshot carries the edit');
    // Editor toggle present and bound (source assertion).
    const panel = fs.readFileSync(path.join(__dirname, '..', 'src', 'WorkflowsPanel.tsx'), 'utf8');
    assert.ok(panel.includes('checked={!!t.requiresWaiting}'), 'toggle shows the flag, absent = off');
    assert.ok(panel.includes('setTransitionField(i, { requiresWaiting: e.target.checked })'), 'toggle writes the flag');
    assert.ok(panel.includes('Waiting required'), 'toggle labelled like its neighbours');
  });

  await ok('e9b1d134: actorRole survives normalize, create, publish snapshot; clearing restores default', async () => {
    const definition = (actorRole) => ({
      roles: {
        topic_selection: { role: 'engineer', responsibilities: 'Pick a topic' },
        script: { role: 'engineer', responsibilities: 'Write the script' },
        done: { role: null, responsibilities: 'Done' },
      },
      states: [
        { code: 'topic_selection', label: 'Topic selection', sort_order: 0, is_start: true, is_terminal: false },
        { code: 'script', label: 'Script', sort_order: 1, is_start: false, is_terminal: false },
        { code: 'done', label: 'Done', sort_order: 2, is_start: false, is_terminal: true },
      ],
      transitions: [
        { from: 'topic_selection', to: 'script', role: 'engineer', kind: 'forward', requiresReason: true, requiresHandoff: false, ...(actorRole === undefined ? {} : { actorRole }) },
        { from: 'script', to: 'done', role: 'engineer', kind: 'forward', requiresReason: false, requiresHandoff: false },
      ],
    });
    // Normalize: a set actorRole is preserved; absent/null stay absent
    // in storage so legacy definitions normalize byte-identically.
    assert.equal(workflows.normalizeDefinition(definition('pm')).transitions[0].actorRole, 'pm');
    for (const cleared of [undefined, null]) {
      const clean = workflows.normalizeDefinition(definition(cleared));
      assert.ok(!('actorRole' in clean.transitions[0]), `actorRole ${cleared} omitted from storage`);
      assert.equal(clean.transitions[0].role, 'engineer', 'derived source-state role stands');
    }
    // Validation: a valid workflow role (story_editor included)
    // passes; anything else fails cleanly, never silently dropped.
    assert.equal(workflows.validateWorkflowDefinition(definition('story_editor')).ok, true);
    assert.equal(workflows.validateWorkflowDefinition(definition(null)).ok, true);
    for (const bad of ['superuser', '', 42]) {
      const check = workflows.validateWorkflowDefinition(definition(bad));
      assert.equal(check.ok, false, `actorRole ${JSON.stringify(bad)} rejected`);
      assert.match(check.message, /actorRole must be one of/);
    }
    // Create persists it and publishes it in version 1.
    const db = new FakeDb();
    const created = await workflows.createWorkflow(db, { ...ADMIN, name: 'Actor role flow', ...definition('pm') });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.workflow.transitions[0].actorRole, 'pm', 'create persists actorRole');
    assert.equal(db.workflowVersions[0].definition.transitions[0].actorRole, 'pm',
      'publish snapshot carries actorRole');
    // An actorRole no state owner covers still needs a slot.
    assert.deepEqual(workflows.flowRolesFromDefinition(db.workflowVersions[0].definition), ['engineer', 'pm']);
    // Clearing it on update removes it from storage and the v2 snapshot.
    const updated = await workflows.updateWorkflow(db, created.workflow.id, { ...ADMIN, ...definition(null) });
    assert.equal(updated.ok, true, JSON.stringify(updated));
    assert.ok(!('actorRole' in updated.workflow.transitions[0]), 'clearing removes actorRole');
    const v2 = db.workflowVersions.find((v) => v.version === 2);
    assert.ok(!('actorRole' in v2.definition.transitions[0]), 'v2 snapshot carries the clear');
    // Editor selector present and bound (source assertion).
    const panel = fs.readFileSync(path.join(__dirname, '..', 'src', 'WorkflowsPanel.tsx'), 'utf8');
    assert.ok(panel.includes('value={t.actorRole || \'\'}'), 'selector shows actorRole, absent = default');
    assert.ok(panel.includes('setTransitionField(i, { actorRole: e.target.value || null })'),
      'selector writes actorRole, default clears it');
    assert.ok(panel.includes('Source state role (default)'), 'default option labelled');
    assert.ok(panel.includes('<th>Actor role</th>'), 'selector column beside the toggles');
  });

  await ok('e9b1d134: in-flight ticket keeps its snapshot actorRole rules after a new version', async () => {
    const definition = (actorRole) => ({
      roles: {
        working: { role: 'engineer', responsibilities: 'Work' },
        done: { role: null, responsibilities: 'Done' },
      },
      states: [
        { code: 'working', label: 'Working', sort_order: 0, is_start: true, is_terminal: false },
        { code: 'done', label: 'Done', sort_order: 1, is_start: false, is_terminal: true },
      ],
      transitions: [
        { from: 'working', to: 'done', role: 'engineer', kind: 'forward', requiresReason: false, requiresHandoff: false, ...(actorRole === undefined ? {} : { actorRole }) },
      ],
    });
    const db = new FakeDb();
    const created = await workflows.createWorkflow(db, { ...ADMIN, name: 'Snapshot actor role', ...definition(undefined) });
    assert.equal(created.ok, true, JSON.stringify(created));
    const v1 = db.workflowVersions.find((v) => v.version === 1);
    const updated = await workflows.updateWorkflow(db, created.workflow.id, { ...ADMIN, ...definition('pm') });
    assert.equal(updated.ok, true, JSON.stringify(updated));
    // Ticket created under v1 resolves the v1 definition: no
    // actorRole, the engineer still moves it.
    const pinned = await workflows.definitionForTicket(db, {
      workflow_id: created.workflow.id, workflow_version_id: v1.id,
    });
    assert.ok(!('actorRole' in pinned.definition.transitions[0]), 'v1 snapshot has no actorRole');
    const legacy = sm.validateTransitionFor(pinned.definition, {
      ticket: { status: 'working', developer_id: null }, actorId: 'eng-1',
      actorRoles: ['engineer'], toStatus: 'done',
    });
    assert.equal(legacy.ok, true, 'in-flight ticket unaffected by the new version');
    // A ticket on the live (v2) definition is PM-only for that move.
    const live = await workflows.definitionForTicket(db, { workflow_id: created.workflow.id });
    assert.equal(live.definition.transitions[0].actorRole, 'pm');
    const refused = sm.validateTransitionFor(live.definition, {
      ticket: { status: 'working', developer_id: null }, actorId: 'eng-1',
      actorRoles: ['engineer'], toStatus: 'done',
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.error, 'wrong_role');
  });

  await ok('443c1ca1: requiresHistory survives normalize, create, update and publish snapshot; editor bound', async () => {
    const definition = (gates) => ({
      roles: {
        working: { role: 'engineer', responsibilities: 'Work' },
        review: { role: 'reviewer', responsibilities: 'Review' },
        upload: { role: 'deployer', responsibilities: 'Upload' },
        published: { role: null, responsibilities: 'Published' },
      },
      states: [
        { code: 'working', label: 'Working', sort_order: 0, is_start: true, is_terminal: false },
        { code: 'review', label: 'Review', sort_order: 1, is_start: false, is_terminal: false },
        { code: 'upload', label: 'Upload', sort_order: 2, is_start: false, is_terminal: false },
        { code: 'published', label: 'Published', sort_order: 3, is_start: false, is_terminal: true },
      ],
      transitions: [
        { from: 'working', to: 'review', role: 'engineer', kind: 'forward', requiresReason: false, requiresHandoff: false },
        { from: 'review', to: 'upload', role: 'reviewer', kind: 'forward', requiresReason: false, requiresHandoff: false },
        { from: 'review', to: 'working', role: 'reviewer', kind: 'return', requiresReason: true, requiresHandoff: false },
        { from: 'upload', to: 'published', role: 'deployer', kind: 'forward', requiresReason: false, requiresHandoff: false, ...(gates === undefined ? {} : { requiresHistory: gates }) },
      ],
    });
    const gate = [{ from: 'review', to: 'upload' }];
    // Normalize: gates preserved and deduplicated; absent/null/empty
    // stay absent in storage so legacy definitions are unchanged.
    assert.deepEqual(
      workflows.normalizeDefinition(definition([...gate, ...gate])).transitions[3].requiresHistory,
      gate, 'duplicates deduplicated');
    for (const cleared of [undefined, null, []]) {
      const clean = workflows.normalizeDefinition(definition(cleared));
      assert.ok(!('requiresHistory' in clean.transitions[3]), `requiresHistory ${JSON.stringify(cleared)} omitted from storage`);
    }
    // Validation: defined states pass; unknown state, loop,
    // non-list and over-cap fail cleanly, never silently dropped.
    assert.equal(workflows.validateWorkflowDefinition(definition(gate)).ok, true);
    assert.equal(workflows.validateWorkflowDefinition(definition(null)).ok, true);
    for (const bad of [
      [{ from: 'review', to: 'nowhere' }],
      [{ from: 'review', to: 'review' }],
      'review->upload',
      [{ from: 'review' }],
      Array.from({ length: 11 }, (_, i) => ({ from: 'working', to: ['review', 'upload', 'published'][i % 3] }))
        .concat([{ from: 'review', to: 'published' }, { from: 'upload', to: 'review' },
          { from: 'upload', to: 'working' }, { from: 'published', to: 'working' },
          { from: 'published', to: 'review' }, { from: 'published', to: 'upload' },
          { from: 'review', to: 'working' }, { from: 'upload', to: 'published' }]),
    ]) {
      const check = workflows.validateWorkflowDefinition(definition(bad));
      assert.equal(check.ok, false, `requiresHistory ${JSON.stringify(bad)} rejected`);
      assert.match(check.message, /requiresHistory/);
    }
    // Create persists the gate and publishes it in version 1.
    const db = new FakeDb();
    const created = await workflows.createWorkflow(db, { ...ADMIN, name: 'Gated publish', ...definition(gate) });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.deepEqual(created.workflow.transitions[3].requiresHistory, gate, 'create persists requiresHistory');
    assert.deepEqual(db.workflowVersions[0].definition.transitions[3].requiresHistory, gate,
      'publish snapshot carries requiresHistory');
    // Clearing every gate on update removes it from storage and v2.
    const updated = await workflows.updateWorkflow(db, created.workflow.id, { ...ADMIN, ...definition([]) });
    assert.equal(updated.ok, true, JSON.stringify(updated));
    assert.ok(!('requiresHistory' in updated.workflow.transitions[3]), 'clearing removes requiresHistory');
    const v2 = db.workflowVersions.find((v) => v.version === 2);
    assert.ok(!('requiresHistory' in v2.definition.transitions[3]), 'v2 snapshot carries the clear');
    // Editor gate editor present and bound (source assertion).
    const panel = fs.readFileSync(path.join(__dirname, '..', 'src', 'WorkflowsPanel.tsx'), 'utf8');
    assert.ok(panel.includes('<th>Gate history required</th>'), 'gate column beside the toggles');
    assert.ok(panel.includes('onChange={(e) => addGate(i, e.target.value)}'), 'dropdown adds a gate pair');
    assert.ok(panel.includes('onClick={() => removeGate(i, gi)}'), 'chip removes a gate pair');
    assert.ok(panel.includes('data-label="Gate history required"'), 'mobile card carries the label');
  });


  console.log(`\n${passed} workflow service tests passed.`);
}

main();
