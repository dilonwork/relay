// Relay project service unit tests (no live database needed).
// Run: node server/projects.test.js
// The service is tested against an in-memory FakeDb implementing the same
// { query, withTransaction } interface as server/database.js.
const assert = require('node:assert/strict');
const projects = require('./projects.js');
const auth = require('./auth.js');
const onboarding = require('./onboarding.js');
const sm = require('./stateMachine.js');
const workflows = require('./workflows.js');
const examples = require('./workflowExamples.js');

let passed = 0;
function ok(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((err) => { console.error(`  ✗ ${name}\n    ${err.message}`); process.exitCode = 1; });
}

// In-memory stand-in for the pg pool: understands exactly the SQL statements
// the project service issues, nothing else.
class FakeDb {
  constructor() {
    this.projects = [];
    this.tickets = [];
    this.users = [];
    this.apiKeys = [];
    this.workflows = [];
    this.seq = 0;
    this.workspaces = [];
    this.workspaceMembers = [];
    this.workspaceRoleAssignments = [];
    this.workflowVersions = [];
    this.workspacePins = [];
    this.documents = [];
  }

  _norm(sql) {
    return sql.replace(/\s+/g, ' ').trim();
  }

  seedTicket(id, projectId, workspaceId, workflowId) {
    const t = {
      id,
      project_id: projectId === undefined ? null : projectId,
      workspace_id: workspaceId === undefined ? null : workspaceId,
      workflow_id: workflowId === undefined ? null : workflowId,
    };
    this.tickets.push(t);
    return t;
  }

  // Seed a document for the assignTicketProject linked-document
  // consistency check (ticket fdc8d948, S2).
  seedDocument({ id, project_id = null, workspace_id = null, implementation_ticket_id = null, parent_document_id = null }) {
    const row = { id, project_id, workspace_id, implementation_ticket_id, parent_document_id };
    this.documents.push(row);
    return row;
  }

  seedUser(username) {
    const u = {
      id: `test-user-${++this.seq}`,
      username,
      password_hash: null,
      display_name: username,
      roles: ['engineer'],
      kind: 'agent',
      project_id: null,
      is_active: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this.users.push(u);
    return u;
  }

  // Ticket 46af7899: provisioning records the acting admin as the new
  // key's created_by, and createApiKey validates that the admin exists
  // — so the standard test actors are real user rows here (human
  // admins, like Dylan), not synthetic ids. Seeding the actor creates
  // no key and assigns it to no project; it only makes the id valid
  // for the created_by lookup. Tests that never provision never seed.
  seedActor(id, roles) {
    const u = {
      id,
      username: id,
      password_hash: 'seeded',
      display_name: id,
      roles: [...roles],
      kind: 'human',
      project_id: null,
      is_active: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this.users.push(u);
    return u;
  }

  // Seed a Global workflow row directly (bypassing the service), e.g.
  // the former Default row or a custom flow a project may choose.
  seedWorkflow({ id, project_id = null, name, roles, states, transitions }) {
    const w = {
      id: id || `test-workflow-${++this.seq}`,
      name,
      project_id,
      roles: roles || workflows.BUILTIN_WORKFLOW_ROLES,
      states: states || sm.BUILTIN_STATES,
      transitions: transitions || sm.BUILTIN_DEFINITION.transitions,
      created_by: 'system',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this.workflows.push(w);
    return w;
  }

  // The former Default row as it stands after migration 020: an
  // ordinary Global workflow named 'Default' with the built-in
  // definition — no flag makes it special anymore.
  seedGlobalWorkflow() {
    return this.seedWorkflow({ id: 'test-workflow-default', name: 'Default' });
  }

  async query(text, params = []) {
    const sql = this._norm(text);

    if (sql.startsWith('INSERT INTO projects')) {
      if (this.projects.some((p) => p.name === params[0])) {
        const err = new Error('duplicate key value violates unique constraint "idx_projects_name"');
        err.code = '23505';
        throw err;
      }
      const p = {
        id: `test-project-${++this.seq}`,
        name: params[0],
        description: params[1],
        type: params[2],
        // The real INSERT omits onboarding_mode, so migration 030's
        // DEFAULT 'platform' applies — the fake mirrors that.
        onboarding_mode: 'platform',
        workflow_id: params[3] === undefined ? null : params[3],
        created_by: params[4],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      this.projects.push(p);
      return { rows: [{ ...p }] };
    }
    if (sql.startsWith('SELECT p.*,')) {
      // Project list (ticket fdc8d948, S2): agent_count from SQL,
      // ticket_count computed by the service from the ticket rows
      // below so Workspace visibility can filter it.
      return {
        rows: this.projects.map((p) => ({
          ...p,
          agent_count: this.users.filter((u) => u.project_id === p.id && u.kind === 'agent').length,
        })),
      };
    }
    if (sql === 'SELECT project_id, workspace_id FROM tickets WHERE project_id IS NOT NULL') {
      return {
        rows: this.tickets
          .filter((t) => t.project_id)
          .map((t) => ({ project_id: t.project_id, workspace_id: t.workspace_id ?? null })),
      };
    }
    if (sql.startsWith('SELECT * FROM users WHERE LOWER(username) = LOWER($1)')) {
      const u = this.users.find((x) => x.username.toLowerCase() === String(params[0]).toLowerCase());
      return { rows: u ? [{ ...u, roles: [...u.roles] }] : [] };
    }
    if (sql.startsWith('SELECT * FROM users WHERE id = $1')) {
      const u = this.users.find((x) => x.id === params[0]);
      return { rows: u ? [{ ...u, roles: [...u.roles] }] : [] };
    }
    if (sql.startsWith('INSERT INTO users')) {
      const u = {
        id: `test-user-${++this.seq}`,
        username: params[0],
        password_hash: params[1],
        display_name: params[2],
        roles: [...params[3]],
        kind: params[4],
        project_id: params[5] || null,
        is_active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      this.users.push(u);
      return { rows: [{ ...u, roles: [...u.roles] }] };
    }
    if (sql.startsWith('INSERT INTO api_keys')) {
      const k = {
        id: `test-key-${++this.seq}`,
        user_id: params[0],
        name: params[1],
        key_hash: params[2],
        key_prefix: params[3],
        created_by: params[4] ?? null,
        workspace_id: params[5] ?? null,
        created_at: new Date().toISOString(),
        last_used_at: null,
        revoked_at: null,
      };
      this.apiKeys.push(k);
      return { rows: [{ ...k }] };
    }
    if (sql.startsWith('SELECT * FROM api_keys WHERE key_prefix')) {
      return { rows: this.apiKeys.filter((k) => k.key_prefix === params[0] && !k.revoked_at).map((k) => ({ ...k })) };
    }
    // listApiKeys (the key page's history, ticket 46af7899): every key
    // the agent ever had, revoked rows included.
    if (sql.startsWith('SELECT * FROM api_keys WHERE user_id = $1 ORDER BY')) {
      const matches = this.apiKeys
        .filter((k) => k.user_id === params[0])
        .sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
      return { rows: matches.map((k) => ({ ...k })) };
    }
    if (sql.startsWith('UPDATE api_keys SET last_used_at')) {
      const k = this.apiKeys.find((x) => x.id === params[0]);
      if (k) k.last_used_at = new Date().toISOString();
      return { rows: [] };
    }
    if (sql.startsWith('SELECT * FROM workflows WHERE id = $1')) {
      const w = this.workflows.find((x) => x.id === params[0]);
      return { rows: w ? [{ ...w }] : [] };
    }
    if (/^SELECT \* FROM projects WHERE id = \$1/.test(sql)) {
      const p = this.projects.find((x) => x.id === params[0]);
      return { rows: p ? [{ ...p }] : [] };
    }
    if (/^SELECT \* FROM tickets WHERE id = \$1 FOR UPDATE/.test(sql)) {
      const t = this.tickets.find((x) => x.id === params[0]);
      return { rows: t ? [{ ...t }] : [] };
    }
    if (sql.startsWith('UPDATE tickets SET project_id')) {
      // S1 (ticket f9f34724): workspace_id follows the project —
      // params are [projectId, workspaceId, ticketId].
      const t = this.tickets.find((x) => x.id === params[2]);
      if (!t) return { rows: [] };
      t.project_id = params[0];
      t.workspace_id = params[1];
      return { rows: [{ ...t }] };
    }
    if (sql.startsWith('UPDATE projects SET type')) {
      const p = this.projects.find((x) => x.id === params[1]);
      if (!p) return { rows: [] };
      p.type = params[0];
      p.updated_at = new Date().toISOString();
      return { rows: [{ ...p }] };
    }
    if (sql.startsWith('UPDATE projects SET onboarding_mode')) {
      const p = this.projects.find((x) => x.id === params[1]);
      if (!p) return { rows: [] };
      p.onboarding_mode = params[0];
      p.updated_at = new Date().toISOString();
      return { rows: [{ ...p }] };
    }
    if (sql.startsWith('SELECT * FROM users WHERE project_id')) {
      const rows = this.users.filter((u) => u.project_id === params[0] && u.kind === params[1]);
      return { rows: rows.map((u) => ({ ...u, roles: [...u.roles] })) };
    }
    // Workspace tables (ticket f9f34724, S1): default Workspace
    // provisioning, membership, workflow-scoped role assignments,
    // and the actor-context reads behind requireAuth.
    if (sql.startsWith('SELECT * FROM workspaces WHERE project_id = $1 AND is_default')) {
      const w = this.workspaces.find((x) => x.project_id === params[0] && x.is_default);
      return { rows: w ? [{ ...w }] : [] };
    }
    if (sql.startsWith('SELECT * FROM workspaces WHERE id = $1')) {
      const w = this.workspaces.find((x) => x.id === params[0]);
      return { rows: w ? [{ ...w }] : [] };
    }
    if (sql.startsWith('INSERT INTO workspaces')) {
      // S4 management creation (ticket 119cbdf3): a non-default
      // Workspace with an explicit name; params are project, name,
      // creator. Name uniqueness per Project is the 23505 the
      // service maps to workspace_name_taken.
      if (sql.includes('FALSE')) {
        if (this.workspaces.some((x) => x.project_id === params[0] && x.name === params[1])) {
          const err = new Error('duplicate key value violates unique constraint');
          err.code = '23505';
          throw err;
        }
        const w = {
          id: `test-workspace-${++this.seq}`,
          project_id: params[0],
          name: params[1],
          is_default: false,
          created_by: params[2] ?? null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        this.workspaces.push(w);
        return { rows: [{ ...w }] };
      }
      // ON CONFLICT DO NOTHING: one default Workspace per Project.
      if (this.workspaces.some((x) => x.project_id === params[0] && x.is_default)) {
        return { rows: [] };
      }
      const w = {
        id: `test-workspace-${++this.seq}`,
        project_id: params[0],
        name: 'Default',
        is_default: true,
        created_by: params[1] ?? null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      this.workspaces.push(w);
      return { rows: [{ ...w }] };
    }
    if (sql.startsWith('SELECT wf.id FROM workflows wf')) {
      const project = (this.projects || []).find((p) => p.id === params[0]);
      if (!project) return { rows: [] };
      return {
        rows: (this.workflows || [])
          .filter((wf) => wf.project_id === project.id || wf.id === project.workflow_id)
          .map((wf) => ({ id: wf.id })),
      };
    }
    if (sql.startsWith("SELECT * FROM users WHERE kind = 'human'")) {
      return {
        rows: this.users
          .filter((u) => u.kind === 'human' && u.roles.includes('admin'))
          .map((u) => ({ ...u, roles: [...u.roles] })),
      };
    }
    if (sql.startsWith('INSERT INTO workspace_members')) {
      if (!this.workspaceMembers.some((m) => m.workspace_id === params[0] && m.user_id === params[1])) {
        this.workspaceMembers.push({
          workspace_id: params[0], user_id: params[1], joined_at: new Date().toISOString(),
        });
      }
      return { rows: [] };
    }
    if (sql.startsWith('INSERT INTO workspace_role_assignments')) {
      const row = { workspace_id: params[0], workflow_id: params[1], user_id: params[2], role: params[3] };
      if (!this.workspaceRoleAssignments.some((a) => a.workspace_id === row.workspace_id
        && a.workflow_id === row.workflow_id && a.user_id === row.user_id && a.role === row.role)) {
        this.workspaceRoleAssignments.push(row);
      }
      return { rows: [] };
    }
    if (sql.startsWith('SELECT w.id AS workspace_id')) {
      return {
        rows: this.workspaceMembers
          .filter((m) => m.user_id === params[0])
          .map((m) => this.workspaces.find((x) => x.id === m.workspace_id))
          .filter(Boolean)
          .map((w) => ({ workspace_id: w.id, project_id: w.project_id, name: w.name, is_default: w.is_default })),
      };
    }
    if (sql.startsWith('SELECT workspace_id, workflow_id, role FROM workspace_role_assignments')) {
      return { rows: this.workspaceRoleAssignments.filter((a) => a.user_id === params[0]).map((a) => ({ ...a })) };
    }
    // Admin-session read-only oversight list (ticket 26fed9ef).
    if (sql.startsWith('SELECT id AS workspace_id')) {
      return {
        rows: this.workspaces.map((w) => ({
          workspace_id: w.id, project_id: w.project_id, name: w.name, is_default: w.is_default,
        })),
      };
    }
    if (sql.startsWith('SELECT role FROM workspace_role_assignments WHERE workspace_id = $1')) {
      const rows = this.workspaceRoleAssignments
        .filter((a) => a.workspace_id === params[0] && a.workflow_id === params[1])
        .slice(0, 1)
        .map((a) => ({ role: a.role }));
      return { rows };
    }
    if (sql.startsWith('UPDATE documents SET project_id')) {
      // Linked-document consistency on assign (ticket fdc8d948, S2):
      // params are [projectId, workspaceId, ticketId, sourceWorkspaceId];
      // the prototype linked to the ticket and its attached plans
      // follow from the source Workspace only.
      const linkedIds = this.documents
        .filter((d) => d.implementation_ticket_id === params[2])
        .map((d) => d.id);
      for (const d of this.documents) {
        const inSource = (d.workspace_id || null) === (params[3] || null);
        if (inSource && (d.implementation_ticket_id === params[2] || linkedIds.includes(d.parent_document_id))) {
          d.project_id = params[0];
          d.workspace_id = params[1];
        }
      }
      return { rows: [] };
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
    // Workspace detail reads (ticket 1640fa7e): member rows and the
    // keys scoped to the Workspace.
    if (sql.startsWith('SELECT workspace_id, user_id, joined_at FROM workspace_members')) {
      return { rows: this.workspaceMembers.filter((m) => m.workspace_id === params[0]).map((m) => ({ ...m })) };
    }
    if (sql.startsWith('SELECT workspace_id, workflow_id, user_id, role FROM workspace_role_assignments')) {
      return { rows: this.workspaceRoleAssignments.filter((a) => a.workspace_id === params[0]).map((a) => ({ ...a })) };
    }
    if (sql.startsWith('SELECT * FROM api_keys WHERE workspace_id = $1')) {
      return { rows: this.apiKeys.filter((k) => k.workspace_id === params[0]).map((k) => ({ ...k })) };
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

    if (sql.startsWith('INSERT INTO workflows')) {
      const row = {
        id: `test-workflow-${++this.seq}`, name: params[0], project_id: params[1],
        roles: JSON.parse(params[2]), states: JSON.parse(params[3]),
        transitions: JSON.parse(params[4]), created_by: params[5],
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      };
      this.workflows.push(row);
      return { rows: [{ ...row }] };
    }
    if (sql.startsWith('UPDATE workflows SET name = $1, project_id = $2')) {
      const w = this.workflows.find((x) => x.id === params[5]);
      if (!w) return { rows: [] };
      w.name = params[0];
      w.project_id = params[1];
      w.roles = JSON.parse(params[2]);
      w.states = JSON.parse(params[3]);
      w.transitions = JSON.parse(params[4]);
      w.updated_at = new Date().toISOString();
      return { rows: [{ ...w }] };
    }
    throw new Error(`FakeDb: unhandled query: ${sql}`);
  }

  async withTransaction(fn) {
    const snap = JSON.stringify({
      projects: this.projects,
      tickets: this.tickets,
      users: this.users,
      apiKeys: this.apiKeys,
      workspaces: this.workspaces,
      workspaceMembers: this.workspaceMembers,
      workspaceRoleAssignments: this.workspaceRoleAssignments,
      workflowVersions: this.workflowVersions,
      workspacePins: this.workspacePins,
      workflows: this.workflows,
      documents: this.documents,
    });
    try {
      return await fn(this);
    } catch (err) {
      const restored = JSON.parse(snap);
      this.projects = restored.projects;
      this.tickets = restored.tickets;
      this.users = restored.users;
      this.apiKeys = restored.apiKeys;
      this.workspaces = restored.workspaces;
      this.workspaceMembers = restored.workspaceMembers;
      this.workspaceRoleAssignments = restored.workspaceRoleAssignments;
      this.workflowVersions = restored.workflowVersions;
      this.workspacePins = restored.workspacePins;
      this.workflows = restored.workflows;
      this.documents = restored.documents;
      throw err;
    }
  }
}

async function main() {
  console.log('Relay project service tests:');

  await ok('PM and Admin may create a project', async () => {
    const db = new FakeDb();
    const byPm = await projects.createProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'],
      name: 'WebTracker', description: 'Stock tracker.',
    });
    assert.equal(byPm.ok, true);
    assert.equal(byPm.status, 201);
    assert.equal(byPm.project.name, 'WebTracker');
    assert.equal(byPm.project.description, 'Stock tracker.');
    assert.equal(byPm.project.created_by, 'pm-1');
    // No workflow chosen: the project stores workflow_id null.
    assert.equal(byPm.project.workflow_id, null);
    // Type defaults to internal, and internal creation creates no agents.
    assert.equal(byPm.project.type, 'internal');
    assert.deepEqual(byPm.agents, []);
    const byAdmin = await projects.createProject(db, {
      actorId: 'admin-1', actorRoles: ['admin'],
      name: 'Drydock', description: 'Server fleet manager.',
    });
    assert.equal(byAdmin.ok, true);
    assert.equal(byAdmin.project.name, 'Drydock');
  });

  await ok('other roles may not create a project', async () => {
    const db = new FakeDb();
    for (const role of ['leader', 'engineer', 'reviewer', 'tester', 'deployer', 'guest']) {
      const res = await projects.createProject(db, {
        actorId: 'u-1', actorRoles: [role], name: 'X', description: '',
      });
      assert.equal(res.ok, false);
      assert.equal(res.status, 403);
      assert.equal(res.error, 'wrong_role');
    }
    assert.equal(db.projects.length, 0);
  });

  await ok('blank name and missing actor are rejected without a project', async () => {
    const db = new FakeDb();
    const noName = await projects.createProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], name: '   ', description: '',
    });
    assert.equal(noName.ok, false);
    assert.equal(noName.status, 400);
    const noActor = await projects.createProject(db, {
      actorId: '', actorRoles: ['pm'], name: 'X', description: '',
    });
    assert.equal(noActor.ok, false);
    assert.equal(noActor.status, 400);
    assert.equal(db.projects.length, 0);
  });

  await ok('duplicate project name is 409', async () => {
    const db = new FakeDb();
    const first = await projects.createProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], name: 'WebTracker', description: '',
    });
    assert.equal(first.ok, true);
    const dup = await projects.createProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], name: 'WebTracker', description: 'again',
    });
    assert.equal(dup.ok, false);
    assert.equal(dup.status, 409);
    assert.equal(dup.error, 'project_name_taken');
    assert.equal(db.projects.length, 1);
  });

  await ok('list returns projects with ticket counts; get returns one or null', async () => {
    const db = new FakeDb();
    const a = await projects.createProject(db, { actorId: 'pm-1', actorRoles: ['pm'], name: 'A', description: '' });
    const b = await projects.createProject(db, { actorId: 'pm-1', actorRoles: ['pm'], name: 'B', description: '' });
    db.seedTicket('t-1', a.project.id);
    db.seedTicket('t-2', a.project.id);
    db.seedTicket('t-3', null);
    const list = await projects.listProjects(db);
    assert.equal(list.length, 2);
    assert.equal(list[0].name, 'A');
    assert.equal(list[0].ticket_count, 2);
    assert.equal(list[1].name, 'B');
    assert.equal(list[1].ticket_count, 0);
    const one = await projects.getProject(db, b.project.id);
    assert.equal(one.name, 'B');
    assert.equal(await projects.getProject(db, 'no-such-id'), null);
  });

  await ok('PM assigns a ticket to a project and back to uncategorized', async () => {
    const db = new FakeDb();
    const p = await projects.createProject(db, { actorId: 'pm-1', actorRoles: ['pm'], name: 'A', description: '' });
    db.seedTicket('t-1', null);
    const assigned = await projects.assignTicketProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], ticketId: 't-1', projectId: p.project.id,
    });
    assert.equal(assigned.ok, true);
    assert.equal(assigned.ticket.project_id, p.project.id);
    const cleared = await projects.assignTicketProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], ticketId: 't-1', projectId: null,
    });
    assert.equal(cleared.ok, true);
    assert.equal(cleared.ticket.project_id, null);
    const clearedBlank = await projects.assignTicketProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], ticketId: 't-1', projectId: '   ',
    });
    assert.equal(clearedBlank.ok, true);
    assert.equal(clearedBlank.ticket.project_id, null);
  });

  await ok('creation with a workflow stores it as the project\'s chosen workflow', async () => {
    const db = new FakeDb();
    const global = db.seedWorkflow({ name: 'Incident flow', roles: examples.FLOW_INCIDENT.roles, states: examples.FLOW_INCIDENT.states, transitions: examples.FLOW_INCIDENT.transitions });
    const scoped = db.seedWorkflow({ name: 'Scoped', project_id: 'other-project' });
    const chosen = await projects.createProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], name: 'Acme Support', description: '', type: 'internal', workflowId: global.id,
    });
    assert.equal(chosen.ok, true, JSON.stringify(chosen));
    assert.equal(chosen.project.workflow_id, global.id);
    // A project-scoped workflow of another project cannot be chosen:
    // at creation the project does not exist yet, so only Global
    // workflows are choosable.
    const mismatch = await projects.createProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], name: 'Other', description: '', type: 'internal', workflowId: scoped.id,
    });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.status, 400);
    assert.equal(mismatch.error, 'workflow_project_mismatch');
    assert.equal(db.projects.length, 1);
    // An unknown workflow is 404.
    const unknown = await projects.createProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], name: 'Third', description: '', type: 'internal', workflowId: 'no-such-workflow',
    });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.status, 404);
    assert.equal(unknown.error, 'workflow_not_found');
    assert.equal(db.projects.length, 1);
  });

  await ok('external creation with a chosen workflow creates agents from that flow', async () => {
    const db = new FakeDb();
    db.seedActor('pm-1', ['pm']);
    const incident = db.seedWorkflow({ name: 'Incident flow', roles: examples.FLOW_INCIDENT.roles, states: examples.FLOW_INCIDENT.states, transitions: examples.FLOW_INCIDENT.transitions });
    const res = await projects.createProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], name: 'Acme Support', description: 'External client project.', type: 'external', workflowId: incident.id,
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.project.workflow_id, incident.id);
    // The incident flow has two roles (pm, engineer), in state order.
    assert.deepEqual(res.agents.map((a) => a.user.roles[0]), ['pm', 'engineer']);
    assert.deepEqual(res.agents.map((a) => a.user.username), ['acme-support-pm', 'acme-support-engineer']);
    const byRole = Object.fromEntries(res.agents.map((a) => [a.user.roles[0], a]));
    assert.ok(byRole.pm.onboarding.markdown.includes('**System event**'), 'pm doc lists its states');
    assert.ok(byRole.engineer.onboarding.markdown.includes('**Create incident**'), 'engineer doc lists its states');
    assert.ok(byRole.pm.onboarding.markdown.includes('**Flow:** Incident flow'), 'doc names the chosen flow');
  });

  await ok('external creation creates one agent per built-in flow role, each with a key and onboarding package', async () => {
    const db = new FakeDb();
    db.seedActor('pm-1', ['pm']);
    const res = await projects.createProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], name: 'Acme Support', description: 'External client project.', type: 'external',
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.status, 201);
    assert.equal(res.project.type, 'external');
    // The built-in flow's roles, in state order: the roles map assigns
    // each state the role of its first outgoing transition, so
    // 'requirement' belongs to the Leader (requirement -> decomposing)
    // and the PM owns the two clarification states. Six role agents.
    assert.deepEqual(
      res.agents.map((a) => a.user.roles[0]),
      ['leader', 'pm', 'engineer', 'reviewer', 'tester', 'deployer']
    );
    assert.deepEqual(
      res.agents.map((a) => a.user.username),
      [
        'acme-support-leader', 'acme-support-pm', 'acme-support-engineer',
        'acme-support-reviewer', 'acme-support-tester', 'acme-support-deployer',
      ]
    );
    const keys = new Set();
    for (const a of res.agents) {
      assert.equal(a.user.kind, 'agent');
      assert.equal(a.user.project_id, res.project.id);
      assert.equal(a.user.display_name, `Acme Support ${{ pm: 'PM', leader: 'Leader', engineer: 'Engineer', reviewer: 'Reviewer', tester: 'Tester', deployer: 'Deployer' }[a.user.roles[0]]}`);
      assert.ok(a.key.startsWith('rl_'), 'key has the rl_ prefix');
      assert.equal(a.key.length, 35, 'rl_ + 32 hex chars');
      assert.ok(!keys.has(a.key), 'each agent has its own key');
      keys.add(a.key);
      // The onboarding package: live document plus chat-room label.
      // The document never contains the token.
      assert.ok(a.onboarding.markdown.includes('Acme Support'), 'doc names the project');
      assert.ok(a.onboarding.markdown.includes('Generated:'), 'doc carries a generated-at timestamp');
      assert.ok(!a.onboarding.markdown.includes(a.key), 'doc never contains the token');
      assert.equal(a.onboarding.chat_room, `Acme Support ${{ pm: 'PM', leader: 'Leader', engineer: 'Engineer', reviewer: 'Reviewer', tester: 'Tester', deployer: 'Deployer' }[a.user.roles[0]]}`);
    }
    const byRole = Object.fromEntries(res.agents.map((a) => [a.user.roles[0], a]));
    assert.ok(byRole.engineer.onboarding.markdown.includes('**Pending dev**'), 'engineer doc lists its states');
    assert.ok(byRole.engineer.onboarding.markdown.includes('**In dev**'), 'engineer doc lists its states');
    assert.ok(byRole.pm.onboarding.markdown.includes('**Needs clarification**'), 'pm doc lists its states');
    assert.ok(byRole.leader.onboarding.markdown.includes('**Requirement**'), 'leader doc lists its states');
    assert.ok(byRole.deployer.onboarding.markdown.includes('**Pending deploy**'), 'deployer doc lists its states');
    // Stored, not just returned: six agent users and six hashed keys.
    assert.equal(db.users.filter((u) => u.kind === 'agent').length, 6);
    assert.ok(db.users.filter((u) => u.kind === 'agent').every((u) => u.password_hash === null));
    assert.equal(db.apiKeys.length, 6);
    assert.ok(db.apiKeys.every((k) => k.key_hash.startsWith('scrypt$')));
    const list = await projects.listProjects(db);
    assert.equal(list[0].agent_count, 6);
  });

  await ok('external creation attaches the same prompt bundle to every role agent', async () => {
    const db = new FakeDb();
    db.seedActor('pm-1', ['pm']);
    const saved = process.env.PUBLIC_URL;
    try {
      delete process.env.PUBLIC_URL;
      const res = await projects.createProject(db, {
        actorId: 'pm-1', actorRoles: ['pm'], name: 'Acme Support', description: 'External client project.', type: 'external',
        origin: 'http://129.146.97.44:3000',
      });
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.agents.length, 6);
      const first = res.agents[0].onboarding.prompt_bundle;
      assert.ok(first, 'each agent package carries the bundle');
      assert.equal(first.base_url, 'http://129.146.97.44:3000');
      assert.ok(first.generated_at, 'bundle carries a generated-at timestamp');
      assert.ok(first.markdown.includes('# Project prompt — Acme Support'));
      assert.ok(first.markdown.includes('External client project.'));
      assert.ok(first.markdown.includes('GET http://129.146.97.44:3000/api/queue'));
      for (const a of res.agents) {
        // One bundle per project, not per role: identical text for all.
        assert.equal(a.onboarding.prompt_bundle.markdown, first.markdown, 'bundle is identical for every role agent');
        assert.ok(!a.onboarding.prompt_bundle.markdown.includes(a.key), 'bundle never contains the token');
      }
    } finally {
      if (saved === undefined) delete process.env.PUBLIC_URL;
      else process.env.PUBLIC_URL = saved;
    }
  });

  await ok('internal creation creates no agents', async () => {
    const db = new FakeDb();
    const res = await projects.createProject(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Relay', description: '', type: 'internal',
    });
    assert.equal(res.ok, true);
    assert.deepEqual(res.agents, []);
    assert.equal(db.users.length, 0);
    assert.equal(db.apiKeys.length, 0);
  });

  await ok('a taken agent username gets a numeric suffix', async () => {
    const db = new FakeDb();
    db.seedActor('pm-1', ['pm']);
    db.seedUser('acme-support-engineer');
    const res = await projects.createProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], name: 'Acme Support', description: '', type: 'external',
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    const engineer = res.agents.find((a) => a.user.roles[0] === 'engineer');
    assert.equal(engineer.user.username, 'acme-support-engineer-2');
    assert.equal(db.users.length, 8);
  });

  await ok('external creation with a long project name fits usernames and key names (ticket 68d55f2d)', async () => {
    const db = new FakeDb();
    db.seedActor('pm-1', ['pm']);
    const res = await projects.createProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'],
      name: 'A Very Long External Project Name For Length Testing',
      description: '', type: 'external',
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.agents.length, 6);
    const usernames = res.agents.map((a) => a.user.username);
    assert.equal(new Set(usernames).size, 6, 'usernames unique under truncation');
    for (const a of res.agents) {
      assert.ok(a.user.username.length <= 60,
        `username ${a.user.username} (${a.user.username.length}) fits the generated cap`);
      assert.ok(a.user.username.endsWith(`-${a.user.roles[0]}`), 'role tail stays readable');
      const keyRow = db.apiKeys.find((k) => k.user_id === a.user.id);
      assert.ok(keyRow.name.length <= 64, `key name ${keyRow.name} fits the limit`);
    }
    // Fitting is deterministic and leaves short bases untouched.
    assert.equal(projects.fitAgentUsernameBase('acme-support-engineer', 60), 'acme-support-engineer');
    const longBase = 'youtube-onboarding-verify-20261213-video-production-video_producer';
    const fitted = projects.fitAgentUsernameBase(longBase, 60);
    assert.ok(fitted.length <= 60);
    assert.ok(fitted.endsWith('-video_producer'));
    assert.equal(projects.fitAgentUsernameBase(longBase, 60), fitted, 'deterministic');
    assert.notEqual(
      projects.fitAgentUsernameBase(longBase.replace(/.$/, 'x'), 60),
      fitted,
      'distinct long bases fit to distinct usernames',
    );
  });

  await ok('external creation rolls back when no free username exists for a role', async () => {
    const db = new FakeDb();
    db.seedActor('pm-1', ['pm']);
    // Block every candidate for the engineer agent: the plain name
    // plus -2 through -10. PM and Leader agents are created first,
    // so a rollback must remove them too.
    db.seedUser('acme-support-engineer');
    for (let i = 2; i <= 10; i++) db.seedUser(`acme-support-engineer-${i}`);
    const res = await projects.createProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], name: 'Acme Support', description: '', type: 'external',
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 409);
    assert.equal(res.error, 'username_taken');
    assert.equal(db.projects.length, 0, 'the project must not survive a failed agent creation');
    assert.equal(db.users.length, 11, 'no role agent may survive a failed creation');
    assert.equal(db.apiKeys.length, 0);
  });

  await ok('invalid project type is rejected without a project', async () => {
    const db = new FakeDb();
    const res = await projects.createProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], name: 'X', description: '', type: 'global',
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
    assert.equal(db.projects.length, 0);
  });

  await ok('list returns type and agent counts', async () => {
    const db = new FakeDb();
    const internal = await projects.createProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], name: 'Relay', description: '', type: 'internal',
    });
    db.seedActor('pm-1', ['pm']);
    const external = await projects.createProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], name: 'Acme Support', description: '', type: 'external',
    });
    const list = await projects.listProjects(db);
    assert.equal(list.length, 2);
    assert.equal(list[0].type, 'internal');
    assert.equal(list[0].agent_count, 0);
    assert.equal(list[1].type, 'external');
    assert.equal(list[1].agent_count, 6);
    assert.equal(internal.project.id, list[0].id);
    assert.equal(external.project.id, list[1].id);
  });

  await ok('assign is PM only; unknown project is 400; unknown ticket is 404', async () => {
    const db = new FakeDb();
    const p = await projects.createProject(db, { actorId: 'pm-1', actorRoles: ['pm'], name: 'A', description: '' });
    db.seedTicket('t-1', null);
    const byLeader = await projects.assignTicketProject(db, {
      actorId: 'leader-1', actorRoles: ['leader'], ticketId: 't-1', projectId: p.project.id,
    });
    assert.equal(byLeader.ok, false);
    assert.equal(byLeader.status, 403);
    assert.equal(byLeader.error, 'wrong_role');
    const byGuest = await projects.assignTicketProject(db, {
      actorId: 'guest-1', actorRoles: ['guest'], ticketId: 't-1', projectId: p.project.id,
    });
    assert.equal(byGuest.ok, false);
    assert.equal(byGuest.status, 403);
    assert.equal(byGuest.error, 'wrong_role');
    const unknownProject = await projects.assignTicketProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], ticketId: 't-1', projectId: 'no-such-project',
    });
    assert.equal(unknownProject.ok, false);
    assert.equal(unknownProject.status, 400);
    assert.equal(unknownProject.error, 'unknown_project');
    const unknownTicket = await projects.assignTicketProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], ticketId: 'no-such-ticket', projectId: p.project.id,
    });
    assert.equal(unknownTicket.ok, false);
    assert.equal(unknownTicket.status, 404);
    assert.equal(unknownTicket.error, 'ticket_not_found');
    // The ticket was never moved by the failed attempts.
    assert.equal(db.tickets[0].project_id, null);
  });

  await ok('admin flips an internal project to external, creating the role agents with keys and onboarding', async () => {
    const db = new FakeDb();
    db.seedActor('admin-1', ['admin']);
    const created = await projects.createProject(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Acme Support', description: 'External client project.', type: 'internal',
    });
    assert.equal(created.ok, true);
    assert.deepEqual(created.agents, []);
    const flipped = await projects.updateProjectType(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: created.project.id, type: 'external',
      origin: 'http://129.146.97.44:3000',
    });
    assert.equal(flipped.ok, true, JSON.stringify(flipped));
    assert.equal(flipped.status, 200);
    assert.equal(flipped.project.id, created.project.id);
    assert.equal(flipped.project.type, 'external');
    // Same agents as creating external: six, one per built-in flow
    // role, each with its own key and onboarding package.
    assert.deepEqual(
      flipped.agents.map((a) => a.user.roles[0]),
      ['leader', 'pm', 'engineer', 'reviewer', 'tester', 'deployer']
    );
    assert.deepEqual(
      flipped.agents.map((a) => a.user.username),
      [
        'acme-support-leader', 'acme-support-pm', 'acme-support-engineer',
        'acme-support-reviewer', 'acme-support-tester', 'acme-support-deployer',
      ]
    );
    for (const a of flipped.agents) {
      assert.ok(a.key.startsWith('rl_'), 'key has the rl_ prefix');
      assert.ok(a.onboarding.markdown.includes('Acme Support'), 'doc names the project');
      assert.ok(!a.onboarding.markdown.includes(a.key), 'doc never contains the token');
    }
    assert.equal(db.users.length, 7);
    assert.equal(db.apiKeys.length, 6);
    const list = await projects.listProjects(db);
    assert.equal(list[0].type, 'external');
    assert.equal(list[0].agent_count, 6);
  });

  await ok('an admin-role API key cannot flip a project to external: 403 session_required, zero agents/keys (ticket 1640fa7e)', async () => {
    const db = new FakeDb();
    db.seedActor('admin-1', ['admin']);
    const created = await projects.createProject(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Acme Support', description: '', type: 'internal',
    });
    assert.equal(created.ok, true);
    const usersBefore = db.users.length;
    const keysBefore = db.apiKeys.length;
    // The flip to external mints shown-once keys, so credential
    // type decides, not the admin role the key owner holds.
    const refused = await projects.updateProjectType(db, {
      actorId: 'admin-1', actorRoles: ['admin'],
      actor: { user_id: 'admin-1', auth_type: 'api_key' },
      projectId: created.project.id, type: 'external',
      origin: 'http://129.146.97.44:3000',
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 403);
    assert.equal(refused.error, 'session_required');
    assert.equal(db.users.length, usersBefore, 'zero agents created');
    assert.equal(db.apiKeys.length, keysBefore, 'zero keys created');
    const list = await projects.listProjects(db);
    assert.equal(list[0].type, 'internal', 'the project was not flipped');
    // The same admin over a signed-in session flips successfully.
    const flipped = await projects.updateProjectType(db, {
      actorId: 'admin-1', actorRoles: ['admin'],
      actor: { user_id: 'admin-1', auth_type: 'session' },
      projectId: created.project.id, type: 'external',
      origin: 'http://129.146.97.44:3000',
    });
    assert.equal(flipped.ok, true, JSON.stringify(flipped));
    assert.equal(flipped.agents.length, 6);
  });

  await ok('admin flips an external project to internal: agents and keys stay, onboarding stops, tickets undisturbed', async () => {
    const db = new FakeDb();
    db.seedActor('admin-1', ['admin']);
    const created = await projects.createProject(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Acme Support', description: '', type: 'external',
      origin: 'http://129.146.97.44:3000',
    });
    assert.equal(created.ok, true);
    const engineer = created.agents.find((a) => a.user.roles[0] === 'engineer');
    // An in-progress ticket assigned to a role agent.
    db.tickets.push({ id: 't-1', project_id: created.project.id, assignee_id: engineer.user.id });
    const keyHashesBefore = db.apiKeys.map((k) => k.key_hash);
    const flipped = await projects.updateProjectType(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: created.project.id, type: 'internal',
    });
    assert.equal(flipped.ok, true, JSON.stringify(flipped));
    assert.equal(flipped.status, 200);
    assert.equal(flipped.project.type, 'internal');
    assert.deepEqual(flipped.agents, []);
    // D1: the agents and their keys are intact — nothing is lost.
    assert.equal(db.users.length, 7);
    assert.equal(db.apiKeys.length, 6);
    assert.deepEqual(db.apiKeys.map((k) => k.key_hash), keyHashesBefore);
    assert.equal(db.tickets[0].assignee_id, engineer.user.id, 'the ticket keeps its assignee');
    // The type flip itself stops external onboarding: both builders
    // answer not_external for an internal project.
    const doc = await onboarding.buildOnboardingDocument(db, { projectId: created.project.id, role: 'engineer' });
    assert.equal(doc.ok, false);
    assert.equal(doc.error, 'not_external');
    const bundle = await onboarding.buildProjectPromptBundle(db, { projectId: created.project.id, origin: 'http://129.146.97.44:3000' });
    assert.equal(bundle.ok, false);
    assert.equal(bundle.error, 'not_external');
  });

  await ok('re-flipping external -> internal -> external creates no duplicates and re-issues no keys', async () => {
    const db = new FakeDb();
    db.seedActor('admin-1', ['admin']);
    const created = await projects.createProject(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Acme Support', description: '', type: 'external',
      origin: 'http://129.146.97.44:3000',
    });
    assert.equal(created.ok, true);
    const keysBefore = created.agents.map((a) => a.key);
    const keyHashesBefore = db.apiKeys.map((k) => k.key_hash);
    const toInternal = await projects.updateProjectType(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: created.project.id, type: 'internal',
    });
    assert.equal(toInternal.ok, true);
    const back = await projects.updateProjectType(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: created.project.id, type: 'external',
      origin: 'http://129.146.97.44:3000',
    });
    assert.equal(back.ok, true, JSON.stringify(back));
    assert.equal(back.project.type, 'external');
    // Idempotent: every role already has an agent, so no new agent
    // is created and no key is re-issued.
    assert.deepEqual(back.agents, []);
    assert.equal(db.users.length, 7, 'no duplicate agents');
    assert.equal(db.apiKeys.length, 6, 'no re-issued keys');
    assert.deepEqual(db.apiKeys.map((k) => k.key_hash), keyHashesBefore);
    assert.deepEqual(keysBefore.length, 6);
  });

  await ok('a deactivated role agent is replaced on re-flip; active role agents are not duplicated or re-issued', async () => {
    const db = new FakeDb();
    db.seedActor('admin-1', ['admin']);
    const created = await projects.createProject(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Acme Support', description: '', type: 'external',
      origin: 'http://129.146.97.44:3000',
    });
    assert.equal(created.ok, true);
    const engineer = created.agents.find((a) => a.user.roles[0] === 'engineer');
    const keyHashesBefore = db.apiKeys.map((k) => k.key_hash);
    // The engineer agent is deactivated (an admin action outside the
    // flip): its key is dead from here on, so the role counts as
    // missing even though an agent row still exists for it.
    db.users.find((u) => u.id === engineer.user.id).is_active = false;
    const toInternal = await projects.updateProjectType(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: created.project.id, type: 'internal',
    });
    assert.equal(toInternal.ok, true);
    const back = await projects.updateProjectType(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: created.project.id, type: 'external',
      origin: 'http://129.146.97.44:3000',
    });
    assert.equal(back.ok, true, JSON.stringify(back));
    assert.equal(back.project.type, 'external');
    // Only the deactivated engineer role is provisioned fresh.
    assert.equal(back.agents.length, 1);
    assert.equal(back.agents[0].user.roles[0], 'engineer');
    assert.notEqual(back.agents[0].user.id, engineer.user.id, 'a fresh agent, not the deactivated one');
    // The old username is still taken, so the fresh agent takes the
    // numeric suffix; it gets its own one-time key and onboarding.
    assert.equal(back.agents[0].user.username, 'acme-support-engineer-2');
    assert.ok(back.agents[0].key.startsWith('rl_'), 'the fresh agent gets a one-time key');
    assert.ok(back.agents[0].onboarding.markdown.includes('Acme Support'), 'the fresh agent gets its onboarding package');
    assert.equal(db.users.length, 8, 'the deactivated agent plus six live ones');
    assert.equal(db.apiKeys.length, 7, 'one fresh key; the other five keys are untouched');
    for (const h of keyHashesBefore) {
      assert.ok(db.apiKeys.some((k) => k.key_hash === h), 'no original key is lost');
    }
    // The deactivated agent stays deactivated — the flip never
    // reactivates it.
    assert.equal(db.users.find((u) => u.id === engineer.user.id).is_active, false);
  });

  await ok('flipping to external creates only the missing role agents', async () => {
    const db = new FakeDb();
    db.seedActor('admin-1', ['admin']);
    const created = await projects.createProject(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Acme Support', description: '', type: 'internal',
    });
    assert.equal(created.ok, true);
    // A manually created engineer agent already assigned to the
    // project: the flip must not duplicate it.
    const manual = db.seedUser('acme-support-engineer');
    manual.project_id = created.project.id;
    const flipped = await projects.updateProjectType(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: created.project.id, type: 'external',
      origin: 'http://129.146.97.44:3000',
    });
    assert.equal(flipped.ok, true, JSON.stringify(flipped));
    assert.deepEqual(
      flipped.agents.map((a) => a.user.roles[0]),
      ['leader', 'pm', 'reviewer', 'tester', 'deployer']
    );
    assert.equal(db.users.length, 7, 'one manual agent plus five new ones');
    assert.equal(db.users.filter((u) => u.roles.includes('engineer')).length, 1, 'the engineer agent is not duplicated');
    assert.equal(db.apiKeys.length, 5, 'only the five new agents get keys');
  });

  await ok('flipping to the same type is a no-op', async () => {
    const db = new FakeDb();
    const created = await projects.createProject(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Relay', description: '', type: 'internal',
    });
    const same = await projects.updateProjectType(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: created.project.id, type: 'internal',
    });
    assert.equal(same.ok, true);
    assert.equal(same.status, 200);
    assert.equal(same.project.id, created.project.id);
    assert.equal(same.project.type, 'internal');
    assert.deepEqual(same.agents, []);
    assert.equal(db.users.length, 0, 'no agents created by a no-op flip');
    db.seedActor('admin-1', ['admin']);
    const external = await projects.createProject(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Acme Support', description: '', type: 'external',
      origin: 'http://129.146.97.44:3000',
    });
    const sameExternal = await projects.updateProjectType(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: external.project.id, type: 'external',
      origin: 'http://129.146.97.44:3000',
    });
    assert.equal(sameExternal.ok, true);
    assert.deepEqual(sameExternal.agents, []);
    assert.equal(db.users.length, 7, 'no duplicate agents from a no-op flip');
    assert.equal(db.apiKeys.length, 6);
  });

  await ok('only an admin may change a project type', async () => {
    const db = new FakeDb();
    const created = await projects.createProject(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Relay', description: '', type: 'internal',
    });
    for (const role of ['pm', 'leader', 'engineer', 'reviewer', 'tester', 'deployer', 'guest']) {
      const res = await projects.updateProjectType(db, {
        actorId: 'u-1', actorRoles: [role], projectId: created.project.id, type: 'external',
      });
      assert.equal(res.ok, false);
      assert.equal(res.status, 403);
      assert.equal(res.error, 'wrong_role');
    }
    const after = await projects.getProject(db, created.project.id);
    assert.equal(after.type, 'internal', 'failed flips leave the type alone');
    assert.equal(db.users.length, 0);
  });

  await ok('unknown project is 404; invalid type is 400', async () => {
    const db = new FakeDb();
    const created = await projects.createProject(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Relay', description: '', type: 'internal',
    });
    const unknown = await projects.updateProjectType(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: 'no-such-project', type: 'external',
    });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.status, 404);
    assert.equal(unknown.error, 'project_not_found');
    const badType = await projects.updateProjectType(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: created.project.id, type: 'global',
    });
    assert.equal(badType.ok, false);
    assert.equal(badType.status, 400);
    const missingType = await projects.updateProjectType(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: created.project.id, type: undefined,
    });
    assert.equal(missingType.ok, false);
    assert.equal(missingType.status, 400);
    const after = await projects.getProject(db, created.project.id);
    assert.equal(after.type, 'internal');
  });

  await ok('flipping to external with a chosen workflow creates agents from that flow', async () => {
    const db = new FakeDb();
    const incident = db.seedWorkflow({ name: 'Incident flow', roles: examples.FLOW_INCIDENT.roles, states: examples.FLOW_INCIDENT.states, transitions: examples.FLOW_INCIDENT.transitions });
    const created = await projects.createProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], name: 'Acme Support', description: '', type: 'internal', workflowId: incident.id,
    });
    assert.equal(created.ok, true);
    db.seedActor('admin-1', ['admin']);
    const flipped = await projects.updateProjectType(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: created.project.id, type: 'external',
      origin: 'http://129.146.97.44:3000',
    });
    assert.equal(flipped.ok, true, JSON.stringify(flipped));
    assert.deepEqual(flipped.agents.map((a) => a.user.roles[0]), ['pm', 'engineer']);
    assert.deepEqual(flipped.agents.map((a) => a.user.username), ['acme-support-pm', 'acme-support-engineer']);
  });

  await ok('a failed external flip rolls back the type change too', async () => {
    const db = new FakeDb();
    db.seedActor('admin-1', ['admin']);
    const created = await projects.createProject(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Acme Support', description: '', type: 'internal',
    });
    // Block every candidate for the engineer agent: the plain name
    // plus -2 through -10. The flip updates the type first, so a
    // rollback must undo that as well as the agents created first.
    db.seedUser('acme-support-engineer');
    for (let i = 2; i <= 10; i++) db.seedUser(`acme-support-engineer-${i}`);
    const res = await projects.updateProjectType(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: created.project.id, type: 'external',
      origin: 'http://129.146.97.44:3000',
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 409);
    assert.equal(res.error, 'username_taken');
    const after = await projects.getProject(db, created.project.id);
    assert.equal(after.type, 'internal', 'the type flip must not survive a failed provisioning');
    assert.equal(db.users.length, 11, 'no role agent may survive a failed flip');
    assert.equal(db.apiKeys.length, 0);
  });

  await ok('creation and flip on a narrow workflow provision agents and keys only for that workflow roles (ticket 8594dd73 D3)', async () => {
    const incident = (db) => db.seedWorkflow({ name: 'Incident flow', roles: examples.FLOW_INCIDENT.roles, states: examples.FLOW_INCIDENT.states, transitions: examples.FLOW_INCIDENT.transitions });
    // Direct creation on the narrow workflow: only pm and engineer
    // get agents and keys — no agent or key for any other role.
    const db = new FakeDb();
    db.seedActor('pm-1', ['pm']);
    incident(db);
    const created = await projects.createProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], name: 'Acme Support', description: '', type: 'external', workflowId: db.workflows[0].id,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.deepEqual(created.agents.map((a) => a.user.roles[0]), ['pm', 'engineer']);
    assert.equal(db.users.length, 3, 'no agents for roles outside the workflow');
    assert.equal(db.apiKeys.length, 2, 'no keys for roles outside the workflow');
    // Same for the type flip: an internal project on the narrow
    // workflow flips to external with the same two roles only.
    const db2 = new FakeDb();
    incident(db2);
    const internal = await projects.createProject(db2, {
      actorId: 'pm-1', actorRoles: ['pm'], name: 'Acme Support', description: '', type: 'internal', workflowId: db2.workflows[0].id,
    });
    assert.equal(internal.ok, true);
    db2.seedActor('admin-1', ['admin']);
    const flipped = await projects.updateProjectType(db2, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: internal.project.id, type: 'external',
      origin: 'http://129.146.97.44:3000',
    });
    assert.equal(flipped.ok, true, JSON.stringify(flipped));
    assert.deepEqual(flipped.agents.map((a) => a.user.roles[0]), ['pm', 'engineer']);
    assert.equal(db2.users.length, 3, 'no agents for roles outside the workflow');
    assert.equal(db2.apiKeys.length, 2, 'no keys for roles outside the workflow');
  });

  // Onboarding mode (ticket 20559c3f, D4): PATCH /api/projects/:id
  // accepts onboarding_mode, admin-only, validated, and the mode
  // change creates no agents and issues no keys.
  await ok('updateProjectOnboardingMode flips the mode and is a no-op on the same value', async () => {
    const db = new FakeDb();
    db.seedActor('pm-1', ['pm']);
    const created = await projects.createProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], name: 'Acme Support', description: '', type: 'external', workflowId: null,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const project = created.project;
    assert.equal(project.onboarding_mode, 'platform', 'a new project defaults to platform');
    const flipped = await projects.updateProjectOnboardingMode(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: project.id, onboardingMode: 'one-agent',
    });
    assert.equal(flipped.ok, true, JSON.stringify(flipped));
    assert.equal(flipped.project.onboarding_mode, 'one-agent');
    assert.equal(flipped.project.type, 'external', 'the type is untouched');
    assert.equal(db.users.length, 7, 'flipping the mode creates no agents');
    assert.equal(db.apiKeys.length, 6, 'flipping the mode issues no keys');
    // Same mode again: no-op, unchanged project.
    const noop = await projects.updateProjectOnboardingMode(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: project.id, onboardingMode: 'one-agent',
    });
    assert.equal(noop.ok, true, JSON.stringify(noop));
    assert.equal(noop.project.onboarding_mode, 'one-agent');
    const back = await projects.updateProjectOnboardingMode(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: project.id, onboardingMode: 'platform',
    });
    assert.equal(back.ok, true, JSON.stringify(back));
    assert.equal(back.project.onboarding_mode, 'platform');
  });

  await ok('updateProjectOnboardingMode rejects non-admins, bad modes, and unknown projects', async () => {
    const db = new FakeDb();
    db.seedActor('pm-1', ['pm']);
    const created = await projects.createProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], name: 'Acme Support', description: '', type: 'external', workflowId: null,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const project = created.project;
    const nonAdmin = await projects.updateProjectOnboardingMode(db, {
      actorId: 'pm-1', actorRoles: ['pm'], projectId: project.id, onboardingMode: 'one-agent',
    });
    assert.equal(nonAdmin.ok, false);
    assert.equal(nonAdmin.status, 403);
    assert.equal(nonAdmin.error, 'wrong_role');
    const badMode = await projects.updateProjectOnboardingMode(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: project.id, onboardingMode: 'chatroom',
    });
    assert.equal(badMode.ok, false);
    assert.equal(badMode.status, 400);
    const noActor = await projects.updateProjectOnboardingMode(db, {
      actorId: '', actorRoles: ['admin'], projectId: project.id, onboardingMode: 'one-agent',
    });
    assert.equal(noActor.ok, false);
    assert.equal(noActor.status, 400);
    const unknown = await projects.updateProjectOnboardingMode(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: 'no-such-project', onboardingMode: 'one-agent',
    });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.status, 404);
    assert.equal(unknown.error, 'project_not_found');
    // Nothing was written by the rejections.
    const after = await projects.getProject(db, project.id);
    assert.ok(after);
    assert.equal(after.onboarding_mode, 'platform');
  });

  // Pre-provisioning (ticket 20559c3f, D2/D5): the account is
  // created with NO key, the key is minted later via the existing
  // create-key endpoint, and it authenticates (last_used_at set).
  await ok('preprovisionProjectAgent creates an account with no key, then a minted key binds it', async () => {
    const db = new FakeDb();
    db.seedActor('pm-1', ['pm']);
    // An external project on the Incident flow (pm, engineer): the
    // tester role is not provisioned at creation, so pre-provisioning
    // it is the announcement step of one-agent mode.
    const incident = db.seedWorkflow({ name: 'Incident flow', roles: examples.FLOW_INCIDENT.roles, states: examples.FLOW_INCIDENT.states, transitions: examples.FLOW_INCIDENT.transitions });
    const created = await projects.createProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], name: 'Acme Support', description: '', type: 'external', workflowId: incident.id,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const project = created.project;
    const keysBefore = db.apiKeys.length;
    assert.equal(keysBefore, 2, 'creation provisioned pm and engineer only');
    const provisioned = await projects.preprovisionProjectAgent(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: project.id, role: 'tester',
    });
    assert.equal(provisioned.ok, true, JSON.stringify(provisioned));
    assert.equal(provisioned.status, 201);
    assert.equal(provisioned.user.username, 'acme-support-tester');
    assert.deepEqual(provisioned.user.roles, ['tester']);
    assert.equal(provisioned.user.project_id, project.id);
    assert.equal(provisioned.user.kind, 'agent');
    assert.equal('key' in provisioned, false, 'the response carries no key property at all');
    assert.equal(db.apiKeys.length, keysBefore, 'no key row was created');
    // At binding, the admin mints the key via the existing endpoint
    // (the route enforces admin; the service is createApiKey).
    const minted = await auth.createApiKey(db, {
      userId: provisioned.user.id, name: 'tester key',
    });
    assert.equal(minted.ok, true, JSON.stringify(minted));
    assert.equal(minted.status, 201);
    assert.ok(minted.key.key.startsWith('rl_'));
    assert.equal(db.apiKeys.length, keysBefore + 1);
    // The minted key authenticates and records last use (D5: the
    // key page shows last used; NULL means binding incomplete).
    const authn = await auth.authenticateApiKey(db, minted.key.key);
    assert.ok(authn, 'the minted key authenticates');
    assert.equal(authn.id, provisioned.user.id);
    const keyRow = db.apiKeys.find((k) => k.id === minted.key.id);
    assert.ok(keyRow.last_used_at, 'last_used_at is set after the first use');
  });

  await ok('preprovisionProjectAgent rejects duplicates, non-external projects, bad roles, and non-admins', async () => {
    const db = new FakeDb();
    db.seedActor('pm-1', ['pm']);
    const created = await projects.createProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], name: 'Acme Support', description: '', type: 'external', workflowId: null,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const project = created.project;
    // The external creation already provisioned an engineer (with a key).
    const duplicate = await projects.preprovisionProjectAgent(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: project.id, role: 'engineer',
    });
    assert.equal(duplicate.ok, false);
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.error, 'username_taken');
    const badRole = await projects.preprovisionProjectAgent(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: project.id, role: 'admin',
    });
    assert.equal(badRole.ok, false);
    assert.equal(badRole.status, 400);
    const nonAdmin = await projects.preprovisionProjectAgent(db, {
      actorId: 'pm-1', actorRoles: ['pm'], projectId: project.id, role: 'tester',
    });
    assert.equal(nonAdmin.ok, false);
    assert.equal(nonAdmin.status, 403);
    assert.equal(nonAdmin.error, 'wrong_role');
    const unknown = await projects.preprovisionProjectAgent(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: 'no-such-project', role: 'tester',
    });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.status, 404);
    assert.equal(unknown.error, 'project_not_found');
    // An internal project is not external.
    const internal = await projects.createProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], name: 'Internal Tooling', description: '', type: 'internal', workflowId: null,
    });
    assert.equal(internal.ok, true, JSON.stringify(internal));
    const notExternal = await projects.preprovisionProjectAgent(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: internal.project.id, role: 'tester',
    });
    assert.equal(notExternal.ok, false);
    assert.equal(notExternal.status, 400);
    assert.equal(notExternal.error, 'not_external');
  });

  await ok('preprovisioning a role whose only agent is deactivated proceeds with a suffixed username', async () => {
    const db = new FakeDb();
    db.seedActor('pm-1', ['pm']);
    const created = await projects.createProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], name: 'Acme Support', description: '', type: 'external', workflowId: null,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const project = created.project;
    const engineer = db.users.find((u) => u.username === 'acme-support-engineer');
    assert.ok(engineer);
    engineer.is_active = false;
    const provisioned = await projects.preprovisionProjectAgent(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: project.id, role: 'engineer',
    });
    assert.equal(provisioned.ok, true, JSON.stringify(provisioned));
    assert.equal(provisioned.user.username, 'acme-support-engineer-2');
    assert.equal('key' in provisioned, false);
    assert.equal(db.apiKeys.length, 6, 'no new key row: the deactivated agent keeps its (dead) key');
  });

  // Ticket 46af7899: provisioning records the acting admin as each
  // new key's created_by; the list endpoint resolves the issuer name.
  await ok('external creation and the type flip record the acting admin as each key\'s created_by (ticket 46af7899)', async () => {
    const db = new FakeDb();
    db.seedActor('pm-1', ['pm']);
    const created = await projects.createProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], name: 'Acme Support', description: '', type: 'external',
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(db.apiKeys.length, 6);
    assert.ok(db.apiKeys.every((k) => k.created_by === 'pm-1'), 'every provisioned key names the acting admin');
    const listed = await auth.listApiKeys(db, created.agents[0].user.id);
    assert.equal(listed.keys[0].created_by_name, 'pm-1', 'the issuer name resolves from the admin row');
    // The flip path records the flipping admin the same way.
    const db2 = new FakeDb();
    db2.seedActor('admin-1', ['admin']);
    const internal = await projects.createProject(db2, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Acme Support', description: '', type: 'internal',
    });
    assert.equal(internal.ok, true);
    const flipped = await projects.updateProjectType(db2, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: internal.project.id, type: 'external',
      origin: 'http://129.146.97.44:3000',
    });
    assert.equal(flipped.ok, true, JSON.stringify(flipped));
    assert.ok(db2.apiKeys.every((k) => k.created_by === 'admin-1'), 'the flip records the flipping admin');
  });

  await ok('S1: creating a Project provisions its default Workspace in the same transaction (ticket f9f34724)', async () => {
    const db = new FakeDb();
    db.seedActor('admin-1', ['admin', 'pm']);
    db.seedGlobalWorkflow();
    const created = await projects.createProject(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Relay', description: '', type: 'internal', workflowId: 'test-workflow-default',
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(db.workspaces.length, 1, 'exactly one default Workspace');
    const ws = db.workspaces[0];
    assert.equal(ws.project_id, created.project.id);
    assert.equal(ws.is_default, true);
    assert.deepEqual(db.workspaceMembers.map((m) => m.user_id), ['admin-1'],
      'the human admin creator is a member');
    assert.deepEqual(db.workspaceRoleAssignments.map((a) => [a.workflow_id, a.role]),
      [['test-workflow-default', 'pm']], 'pm is workflow-scoped; admin never is');
  });

  await ok('S1: external Project agents join the default Workspace with scoped keys (ticket f9f34724)', async () => {
    const db = new FakeDb();
    db.seedActor('admin-1', ['admin']);
    db.seedGlobalWorkflow();
    const created = await projects.createProject(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Acme Support', description: '', type: 'external', workflowId: 'test-workflow-default',
      origin: 'http://129.146.97.44:3000',
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(db.workspaces.length, 1);
    const ws = db.workspaces[0];
    const agents = db.users.filter((u) => u.kind === 'agent');
    assert.ok(agents.length > 0);
    for (const agent of agents) {
      assert.ok(db.workspaceMembers.some((m) => m.workspace_id === ws.id && m.user_id === agent.id),
        `${agent.username} is a member of the default Workspace`);
      assert.ok(db.workspaceRoleAssignments.some((a) => a.workspace_id === ws.id
        && a.user_id === agent.id && a.role === agent.roles[0]),
      `${agent.username} holds a workflow-scoped assignment for its role`);
    }
    assert.ok(db.apiKeys.length > 0);
    assert.ok(db.apiKeys.every((k) => k.workspace_id === ws.id), 'every provisioned key is scoped');
  });

  await ok('S1: assigning a ticket to a Project moves it into the default Workspace (ticket f9f34724)', async () => {
    const db = new FakeDb();
    db.seedActor('pm-1', ['pm']);
    db.seedGlobalWorkflow();
    const created = await projects.createProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], name: 'Relay', description: '', type: 'internal',
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    db.tickets.push({ id: 't-1', project_id: null, workspace_id: null });
    const assigned = await projects.assignTicketProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], ticketId: 't-1', projectId: created.project.id,
    });
    assert.equal(assigned.ok, true, JSON.stringify(assigned));
    assert.equal(db.tickets[0].project_id, created.project.id);
    assert.equal(db.tickets[0].workspace_id, db.workspaces[0].id, 'workspace follows the project');
    const cleared = await projects.assignTicketProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], ticketId: 't-1', projectId: null,
    });
    assert.equal(cleared.ok, true, JSON.stringify(cleared));
    assert.equal(db.tickets[0].project_id, null);
    assert.equal(db.tickets[0].workspace_id, null, 'clearing the project returns the ticket to legacy scope');
  });

  await ok('S1: pre-provisioning a Project agent joins the default Workspace (ticket f9f34724)', async () => {
    const db = new FakeDb();
    db.seedActor('admin-1', ['admin']);
    db.seedGlobalWorkflow();
    const created = await projects.createProject(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Acme Support', description: '', type: 'external', workflowId: 'test-workflow-default',
      origin: 'http://129.146.97.44:3000',
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    // Simulate a role agent that does not exist yet (e.g. the
    // workflow gained the role after creation).
    const missing = db.users.find((u) => u.kind === 'agent' && u.roles.includes('engineer'));
    db.users = db.users.filter((u) => u.id !== missing.id);
    db.workspaceMembers = db.workspaceMembers.filter((m) => m.user_id !== missing.id);
    db.workspaceRoleAssignments = db.workspaceRoleAssignments.filter((a) => a.user_id !== missing.id);
    const provisioned = await projects.preprovisionProjectAgent(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: created.project.id, role: 'engineer',
    });
    assert.equal(provisioned.ok, true, JSON.stringify(provisioned));
    const ws = db.workspaces[0];
    const agent = db.users.find((u) => u.kind === 'agent' && u.roles.includes('engineer'));
    assert.ok(db.workspaceMembers.some((m) => m.workspace_id === ws.id && m.user_id === agent.id));
    assert.ok(db.workspaceRoleAssignments.some((a) => a.user_id === agent.id && a.role === 'engineer'));
    // No key is issued at pre-provision time (skipKey); the binding
    // flow mints it later and the backfill scopes it.
  });


  // ---- S2 Workspace enforcement (ticket fdc8d948) ----------------
  const s2Actor = ({ userId = 'user-1', memberOf = [], assignments = [], keyWorkspaceId = null, authType = 'session', adminSession = false, allWorkspaces = [] } = {}) => ({
    user_id: userId,
    memberships: memberOf.map((id) => ({ workspace_id: id, project_id: 'proj-x', name: 'Default', is_default: true })),
    role_assignments: assignments,
    key_workspace_id: keyWorkspaceId,
    auth_type: authType,
    admin_session: adminSession,
    all_workspaces: allWorkspaces,
  });

  await ok('S2: project list ticket_count counts only tickets the actor can see — no count leakage', async () => {
    const db = new FakeDb();
    const a = await projects.createProject(db, { actorId: 'pm-1', actorRoles: ['pm'], name: 'Alpha', description: '' });
    const b = await projects.createProject(db, { actorId: 'pm-1', actorRoles: ['pm'], name: 'Beta', description: '' });
    const wsA = db.workspaces.find((w) => w.project_id === a.project.id && w.is_default);
    const wsB = db.workspaces.find((w) => w.project_id === b.project.id && w.is_default);
    db.seedTicket('t-a1', a.project.id, wsA.id);
    db.seedTicket('t-a2', a.project.id, wsA.id);
    db.seedTicket('t-b1', b.project.id, wsB.id);
    db.seedTicket('t-b2', b.project.id, wsB.id);
    db.seedTicket('t-b3', b.project.id, wsB.id);
    // Member of Alpha only: Beta is listed as a template, but its
    // ticket count reads 0 — the 3 private tickets do not leak.
    const memberA = s2Actor({ memberOf: [wsA.id] });
    const listed = await projects.listProjects(db, memberA);
    assert.equal(listed.find((p) => p.id === a.project.id).ticket_count, 2);
    assert.equal(listed.find((p) => p.id === b.project.id).ticket_count, 0);
    // Member of both, key scoped to Alpha: same filtered counts.
    const scoped = s2Actor({ memberOf: [wsA.id, wsB.id], keyWorkspaceId: wsA.id, authType: 'api_key' });
    const scopedList = await projects.listProjects(db, scoped);
    assert.equal(scopedList.find((p) => p.id === b.project.id).ticket_count, 0);
    // No actor (internal caller): full counts, as before S2.
    const full = await projects.listProjects(db);
    assert.equal(full.find((p) => p.id === b.project.id).ticket_count, 3);
  });

  await ok('S2: assignTicketProject requires ticket visibility and target Workspace membership', async () => {
    const db = new FakeDb();
    const a = await projects.createProject(db, { actorId: 'pm-1', actorRoles: ['pm'], name: 'Alpha', description: '' });
    const b = await projects.createProject(db, { actorId: 'pm-1', actorRoles: ['pm'], name: 'Beta', description: '' });
    const wsA = db.workspaces.find((w) => w.project_id === a.project.id && w.is_default);
    const wsB = db.workspaces.find((w) => w.project_id === b.project.id && w.is_default);
    db.seedTicket('t-in-b', b.project.id, wsB.id);
    db.seedTicket('t-legacy', null, null);
    const memberA = s2Actor({ userId: 'pm-a', memberOf: [wsA.id] });
    // Ticket in Beta is invisible: same 404 as a missing ticket.
    const invisible = await projects.assignTicketProject(db, {
      actorId: 'pm-a', actorRoles: ['pm'], ticketId: 't-in-b', projectId: a.project.id, actor: memberA,
    });
    assert.deepEqual([invisible.ok, invisible.status, invisible.error], [false, 404, 'ticket_not_found']);
    // Filing a visible ticket into Beta (not a member): 404.
    const foreign = await projects.assignTicketProject(db, {
      actorId: 'pm-a', actorRoles: ['pm'], ticketId: 't-legacy', projectId: b.project.id, actor: memberA,
    });
    assert.deepEqual([foreign.ok, foreign.status, foreign.error], [false, 404, 'workspace_not_found']);
    // Filing into Alpha works and syncs the Workspace.
    const filed = await projects.assignTicketProject(db, {
      actorId: 'pm-a', actorRoles: ['pm'], ticketId: 't-legacy', projectId: a.project.id, actor: memberA,
    });
    assert.equal(filed.ok, true, JSON.stringify(filed));
    assert.equal(filed.ticket.workspace_id, wsA.id);
  });

  await ok('26fed9ef: admin-session counts include partner Workspaces; assign/manage refusals unchanged', async () => {
    const db = new FakeDb();
    const a = await projects.createProject(db, { actorId: 'pm-1', actorRoles: ['pm'], name: 'Alpha', description: '' });
    const b = await projects.createProject(db, { actorId: 'pm-1', actorRoles: ['pm'], name: 'Beta', description: '' });
    const wsA = db.workspaces.find((w) => w.project_id === a.project.id && w.is_default);
    const wsB = db.workspaces.find((w) => w.project_id === b.project.id && w.is_default);
    db.seedTicket('t-a1', a.project.id, wsA.id);
    db.seedTicket('t-b1', b.project.id, wsB.id);
    db.seedTicket('t-b2', b.project.id, wsB.id);
    const admin = s2Actor({
      userId: 'dylan', memberOf: [wsA.id], adminSession: true,
      allWorkspaces: db.workspaces.map((w) => ({
        workspace_id: w.id, project_id: w.project_id, name: w.name, is_default: w.is_default,
      })),
    });
    // Counts agree with the widened read list.
    const listed = await projects.listProjects(db, admin);
    assert.equal(listed.find((p) => p.id === a.project.id).ticket_count, 1);
    assert.equal(listed.find((p) => p.id === b.project.id).ticket_count, 2);
    // Moving the partner ticket (session-admin exception included)
    // and filing into the partner Workspace stay 404.
    const moveOut = await projects.assignTicketProject(db, {
      actorId: 'dylan', actorRoles: ['admin', 'pm'], ticketId: 't-b1', projectId: a.project.id, actor: admin,
    });
    assert.deepEqual([moveOut.ok, moveOut.status, moveOut.error], [false, 404, 'ticket_not_found']);
    db.seedTicket('t-legacy', null, null);
    const moveIn = await projects.assignTicketProject(db, {
      actorId: 'dylan', actorRoles: ['admin', 'pm'], ticketId: 't-legacy', projectId: b.project.id, actor: admin,
    });
    assert.deepEqual([moveIn.ok, moveIn.status, moveIn.error], [false, 404, 'workspace_not_found']);
    // Membership management in the partner Workspace: same 404.
    const addMember = await projects.addWorkspaceMember(db, {
      actorId: 'dylan', actorRoles: ['admin', 'pm'], projectId: b.project.id,
      workspaceId: wsB.id, userId: 'dylan', actor: admin,
    });
    assert.equal(addMember.ok, false);
    assert.equal(addMember.status, 404);
    const issueKey = await projects.issueWorkspaceKey(db, {
      actorId: 'dylan', actorRoles: ['admin', 'pm'], projectId: b.project.id,
      workspaceId: wsB.id, userId: 'dylan', actor: admin,
    });
    assert.equal(issueKey.ok, false);
    assert.equal(issueKey.status, 404);
  });

  await ok('S2: API-key actors cannot create projects — scoped or NULL-scope, internal or external; session unchanged', async () => {
    const db = new FakeDb();
    db.seedActor('admin-1', ['admin']);
    const scopedPmKey = s2Actor({ userId: 'pm-1', memberOf: ['ws-home'], keyWorkspaceId: 'ws-home', authType: 'api_key' });
    const nullScopePmKey = s2Actor({ userId: 'pm-1', memberOf: [], keyWorkspaceId: null, authType: 'api_key' });
    for (const [actor, type] of [
      [scopedPmKey, 'internal'],
      [scopedPmKey, 'external'],
      [nullScopePmKey, 'internal'],
      [nullScopePmKey, 'external'],
    ]) {
      const denied = await projects.createProject(db, {
        actorId: 'pm-1', actorRoles: ['pm'], name: `Nope ${type}`, description: '', type, actor,
      });
      assert.deepEqual([denied.ok, denied.status, denied.error], [false, 403, 'api_key_cannot_create_project'], type);
    }
    // Nothing was minted by the refused creations.
    assert.equal(db.projects.length, 0, 'no project created');
    assert.equal(db.workspaces.length, 0, 'no Workspace created');
    assert.equal(db.apiKeys.length, 0, 'no keys created');
    assert.equal(db.users.filter((u) => u.kind === 'agent').length, 0, 'no role agents created');
    // Session PM/Admin creation is unchanged; external keys are
    // returned to the session actor.
    const sessionPm = s2Actor({ userId: 'pm-1', memberOf: [] });
    const internal = await projects.createProject(db, {
      actorId: 'pm-1', actorRoles: ['pm'], name: 'Session Internal', description: '', actor: sessionPm,
    });
    assert.equal(internal.ok, true, JSON.stringify(internal));
    const sessionAdmin = s2Actor({ userId: 'admin-1', memberOf: [] });
    const external = await projects.createProject(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Session External', description: '', type: 'external', actor: sessionAdmin,
    });
    assert.equal(external.ok, true, JSON.stringify(external));
    assert.ok(external.agents.length > 0, 'role agents provisioned for the session');
    assert.ok(external.agents.every((a) => a.key), 'fresh keys returned to the session actor');
  });

  await ok('S2: assignTicketProject gates — source/target pm assignment, no downgrade to legacy, linked documents follow', async () => {
    const db = new FakeDb();
    const a = await projects.createProject(db, { actorId: 'pm-1', actorRoles: ['pm'], name: 'Alpha', description: '' });
    const b = await projects.createProject(db, { actorId: 'pm-1', actorRoles: ['pm'], name: 'Beta', description: '' });
    const wsA = db.workspaces.find((w) => w.project_id === a.project.id && w.is_default);
    const wsB = db.workspaces.find((w) => w.project_id === b.project.id && w.is_default);
    // wf-1 is provisioned into both Workspaces; pm-a holds pm in
    // both, pm-b is a member of both with no assignment.
    db.workspaceRoleAssignments.push(
      { workspace_id: wsA.id, workflow_id: 'wf-1', user_id: 'pm-a', role: 'pm' },
      { workspace_id: wsB.id, workflow_id: 'wf-1', user_id: 'pm-a', role: 'pm' },
    );
    const pmBoth = s2Actor({
      userId: 'pm-a', memberOf: [wsA.id, wsB.id],
      assignments: [
        { workspace_id: wsA.id, workflow_id: 'wf-1', role: 'pm' },
        { workspace_id: wsB.id, workflow_id: 'wf-1', role: 'pm' },
      ],
    });
    const memberNonPm = s2Actor({ userId: 'pm-b', memberOf: [wsA.id, wsB.id], assignments: [] });
    db.seedTicket('t-in-a', a.project.id, wsA.id, 'wf-1');
    db.seedDocument({ id: 'doc-proto', project_id: a.project.id, workspace_id: wsA.id, implementation_ticket_id: 't-in-a' });
    db.seedDocument({ id: 'doc-plan', project_id: a.project.id, workspace_id: wsA.id, parent_document_id: 'doc-proto' });

    // Member without the pm assignment cannot move the ticket.
    const byMember = await projects.assignTicketProject(db, {
      actorId: 'pm-b', actorRoles: ['pm'], ticketId: 't-in-a', projectId: b.project.id, actor: memberNonPm,
    });
    assert.deepEqual([byMember.ok, byMember.status, byMember.error], [false, 403, 'wrong_role']);
    assert.equal(db.tickets.find((t) => t.id === 't-in-a').workspace_id, wsA.id, 'ticket not moved');

    // No downgrade: a scoped ticket cannot go back to uncategorized,
    // even for its Workspace PM.
    const downgrade = await projects.assignTicketProject(db, {
      actorId: 'pm-a', actorRoles: ['pm'], ticketId: 't-in-a', projectId: null, actor: pmBoth,
    });
    assert.deepEqual([downgrade.ok, downgrade.status, downgrade.error], [false, 400, 'uncategorized_not_allowed']);
    assert.equal(db.tickets.find((t) => t.id === 't-in-a').project_id, a.project.id, 'ticket not downgraded');

    // Legitimate PM move between the two Workspaces succeeds;
    // workspace_id updates and the linked prototype + its plan follow.
    const moved = await projects.assignTicketProject(db, {
      actorId: 'pm-a', actorRoles: ['pm'], ticketId: 't-in-a', projectId: b.project.id, actor: pmBoth,
    });
    assert.equal(moved.ok, true, JSON.stringify(moved));
    assert.deepEqual([moved.ticket.project_id, moved.ticket.workspace_id], [b.project.id, wsB.id]);
    for (const docId of ['doc-proto', 'doc-plan']) {
      const doc = db.documents.find((d) => d.id === docId);
      assert.deepEqual([doc.project_id, doc.workspace_id], [b.project.id, wsB.id], `${docId} follows the ticket`);
    }

    // Moving into a Workspace the actor does not belong to: the
    // same 404 as a nonexistent Workspace — no existence leak.
    db.seedTicket('t2-in-a', a.project.id, wsA.id, 'wf-1');
    const pmAOnly = s2Actor({
      userId: 'pm-a', memberOf: [wsA.id],
      assignments: [{ workspace_id: wsA.id, workflow_id: 'wf-1', role: 'pm' }],
    });
    const foreign = await projects.assignTicketProject(db, {
      actorId: 'pm-a', actorRoles: ['pm'], ticketId: 't2-in-a', projectId: b.project.id, actor: pmAOnly,
    });
    assert.deepEqual([foreign.ok, foreign.status, foreign.error], [false, 404, 'workspace_not_found']);
    assert.equal(db.tickets.find((t) => t.id === 't2-in-a').workspace_id, wsA.id, 'ticket not moved');

    // A session admin who is a member may move without a pm
    // assignment; an admin API key gets no such exception.
    const sessionAdmin = s2Actor({ userId: 'admin-1', memberOf: [wsA.id, wsB.id], assignments: [] });
    const byAdmin = await projects.assignTicketProject(db, {
      actorId: 'admin-1', actorRoles: ['admin'], ticketId: 't2-in-a', projectId: b.project.id, actor: sessionAdmin,
    });
    assert.equal(byAdmin.ok, true, JSON.stringify(byAdmin));
    assert.equal(byAdmin.ticket.workspace_id, wsB.id);
    db.seedTicket('t3-in-a', a.project.id, wsA.id, 'wf-1');
    const adminKey = s2Actor({
      userId: 'admin-1', memberOf: [wsA.id, wsB.id], assignments: [],
      keyWorkspaceId: wsA.id, authType: 'api_key',
    });
    const byAdminKey = await projects.assignTicketProject(db, {
      actorId: 'admin-1', actorRoles: ['admin'], ticketId: 't3-in-a', projectId: b.project.id, actor: adminKey,
    });
    assert.deepEqual([byAdminKey.ok, byAdminKey.status, byAdminKey.error], [false, 403, 'wrong_role']);
  });

  await ok('S2: legacy ticket moving in requires the target pm assignment; legacy to uncategorized stays a no-op', async () => {
    const db = new FakeDb();
    const a = await projects.createProject(db, { actorId: 'pm-1', actorRoles: ['pm'], name: 'Alpha', description: '' });
    const wsA = db.workspaces.find((w) => w.project_id === a.project.id && w.is_default);
    db.workspaceRoleAssignments.push(
      { workspace_id: wsA.id, workflow_id: 'wf-1', user_id: 'pm-a', role: 'pm' },
    );
    db.seedTicket('t-legacy', null, null, 'wf-1');
    db.seedDocument({ id: 'doc-legacy-link', project_id: null, workspace_id: null, implementation_ticket_id: 't-legacy' });
    const memberNonPm = s2Actor({ userId: 'pm-b', memberOf: [wsA.id], assignments: [] });
    const denied = await projects.assignTicketProject(db, {
      actorId: 'pm-b', actorRoles: ['pm'], ticketId: 't-legacy', projectId: a.project.id, actor: memberNonPm,
    });
    assert.deepEqual([denied.ok, denied.status, denied.error], [false, 403, 'wrong_role']);
    assert.equal(db.tickets.find((t) => t.id === 't-legacy').workspace_id, null, 'legacy ticket not filed');
    // The target Workspace PM files it in; the linked legacy
    // document follows into the Workspace.
    const targetPm = s2Actor({
      userId: 'pm-a', memberOf: [wsA.id],
      assignments: [{ workspace_id: wsA.id, workflow_id: 'wf-1', role: 'pm' }],
    });
    const filed = await projects.assignTicketProject(db, {
      actorId: 'pm-a', actorRoles: ['pm'], ticketId: 't-legacy', projectId: a.project.id, actor: targetPm,
    });
    assert.equal(filed.ok, true, JSON.stringify(filed));
    assert.deepEqual([filed.ticket.project_id, filed.ticket.workspace_id], [a.project.id, wsA.id]);
    const doc = db.documents.find((d) => d.id === 'doc-legacy-link');
    assert.deepEqual([doc.project_id, doc.workspace_id], [a.project.id, wsA.id], 'linked document follows');
    // A legacy ticket assigned to uncategorized is unchanged (it is
    // already legacy; only scoped tickets cannot downgrade).
    db.seedTicket('t-legacy-2', null, null, 'wf-1');
    const noop = await projects.assignTicketProject(db, {
      actorId: 'pm-a', actorRoles: ['pm'], ticketId: 't-legacy-2', projectId: null, actor: targetPm,
    });
    assert.equal(noop.ok, true, JSON.stringify(noop));
    assert.deepEqual([noop.ticket.project_id, noop.ticket.workspace_id], [null, null]);
  });


  // ---- S3 multi-workflow provisioning (ticket 0dec4b81) ----
  const s3TopicDef = {
    roles: {
      scanning: { role: 'worker', responsibilities: 'Scan.' },
      decision: { role: 'pm', responsibilities: 'Decide.' },
      feedback: { role: null, responsibilities: 'Done.' },
    },
    states: [
      { code: 'scanning', label: 'Scanning', is_start: true, is_terminal: false },
      { code: 'decision', label: 'Decision', is_start: false, is_terminal: false },
      { code: 'feedback', label: 'Feedback', is_start: false, is_terminal: true },
    ],
    transitions: [
      { from: 'scanning', to: 'decision', role: 'worker', kind: 'forward', requiresReason: false, requiresHandoff: false },
      { from: 'decision', to: 'feedback', role: 'pm', kind: 'forward', requiresReason: false, requiresHandoff: false },
    ],
  };

  await ok('S3: a workflow added to an external Project provisions its own slot agents and scoped keys; no cross-grant (ticket 0dec4b81)', async () => {
    const db = new FakeDb();
    db.seedActor('admin-1', ['admin']);
    const flow = db.seedGlobalWorkflow();
    const created = await projects.createProject(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'YouTube', description: '',
      type: 'external', workflowId: flow.id,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const project = created.project;
    const workspace = db.workspaces.find((w) => w.project_id === project.id);
    // Creation agents hold the chosen workflow's slot only.
    assert.ok(db.workspaceRoleAssignments.length > 0);
    assert.ok(db.workspaceRoleAssignments.every((a) => a.workflow_id === flow.id));
    const pmAgent = created.agents.find((a) => a.user.roles.includes('pm'));
    // Add a second workflow (the route then calls
    // provisionWorkflowAgents; here the service pair is exercised).
    const topic = await workflows.createWorkflow(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Topic Selection',
      projectId: project.id, ...s3TopicDef,
    });
    assert.equal(topic.ok, true, JSON.stringify(topic));
    const provisioned = await projects.provisionWorkflowAgents(db, {
      projectId: project.id, workflowId: topic.workflow.id, actorId: 'admin-1',
    });
    assert.equal(provisioned.ok, true, JSON.stringify(provisioned));
    assert.deepEqual(
      provisioned.agents.map((a) => a.user.roles[0]).sort(), ['pm', 'worker'],
      'one agent per flow role of the new workflow',
    );
    const topicPm = provisioned.agents.find((a) => a.user.roles.includes('pm'));
    assert.notEqual(topicPm.user.id, pmAgent.user.id, 'a different PM per workflow');
    assert.ok(topicPm.key, 'fresh key shown once');
    const topicKey = db.apiKeys.find((k) => k.user_id === topicPm.user.id);
    assert.equal(topicKey.workspace_id, workspace.id, 'key scoped to the Workspace');
    assert.ok(topicPm.onboarding.markdown.includes('Topic Selection'));
    assert.equal(topicPm.onboarding.chat_room, 'YouTube Topic Selection PM');
    // The original PM gained no topic slot.
    assert.equal(
      db.workspaceRoleAssignments.filter(
        (a) => a.user_id === pmAgent.user.id && a.workflow_id === topic.workflow.id
      ).length, 0,
    );
    // Idempotent: a second call provisions nothing.
    const again = await projects.provisionWorkflowAgents(db, {
      projectId: project.id, workflowId: topic.workflow.id, actorId: 'admin-1',
    });
    assert.deepEqual(again.agents, []);
  });

  await ok('S3: provisionWorkflowAgents is a no-op for internal projects (ticket 0dec4b81)', async () => {
    const db = new FakeDb();
    db.seedActor('admin-1', ['admin']);
    const created = await projects.createProject(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Relay', description: '', type: 'internal',
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const topic = await workflows.createWorkflow(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Topic Selection',
      projectId: created.project.id, ...s3TopicDef,
    });
    assert.equal(topic.ok, true, JSON.stringify(topic));
    const provisioned = await projects.provisionWorkflowAgents(db, {
      projectId: created.project.id, workflowId: topic.workflow.id, actorId: 'admin-1',
    });
    assert.deepEqual([provisioned.ok, provisioned.agents], [true, []]);
  });

  await ok('S3: flipping a multi-workflow Project to external provisions every missing slot (ticket 0dec4b81)', async () => {
    const db = new FakeDb();
    db.seedActor('admin-1', ['admin']);
    const created = await projects.createProject(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'YouTube', description: '', type: 'internal',
    });
    const project = created.project;
    const topic = await workflows.createWorkflow(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Topic Selection',
      projectId: project.id, ...s3TopicDef,
    });
    assert.equal(topic.ok, true, JSON.stringify(topic));
    const prod = await workflows.createWorkflow(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Video Production',
      projectId: project.id,
      roles: {
        topic_selection: { role: 'pm', responsibilities: 'Confirm.' },
        script: { role: 'engineer', responsibilities: 'Write.' },
        published: { role: null, responsibilities: 'Done.' },
      },
      states: [
        { code: 'topic_selection', label: 'Topic selection', is_start: true, is_terminal: false },
        { code: 'script', label: 'Script', is_start: false, is_terminal: false },
        { code: 'published', label: 'Published', is_start: false, is_terminal: true },
      ],
      transitions: [
        { from: 'topic_selection', to: 'script', role: 'pm', kind: 'forward', requiresReason: false, requiresHandoff: false },
        { from: 'script', to: 'published', role: 'engineer', kind: 'forward', requiresReason: false, requiresHandoff: false },
      ],
    });
    assert.equal(prod.ok, true, JSON.stringify(prod));
    const flipped = await projects.updateProjectType(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: project.id, type: 'external',
    });
    assert.equal(flipped.ok, true, JSON.stringify(flipped));
    // Slots: topic worker + topic pm + prod pm + prod engineer.
    assert.equal(flipped.agents.length, 4, JSON.stringify(flipped.agents.map((a) => a.user.username)));
    const pms = flipped.agents.filter((a) => a.user.roles.includes('pm'));
    assert.equal(pms.length, 2, 'one PM agent per workflow');
    assert.notEqual(pms[0].user.id, pms[1].user.id);
    assert.deepEqual(pms.map((a) => a.workflow_id).sort(), [prod.workflow.id, topic.workflow.id].sort());
    // Re-flip provisions nothing new.
    await projects.updateProjectType(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: project.id, type: 'internal',
    });
    const back = await projects.updateProjectType(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: project.id, type: 'external',
    });
    assert.deepEqual(back.agents, []);
  });

  await ok('S3: workflow-addressed pre-provisioning is per slot, not per role (ticket 0dec4b81)', async () => {
    const db = new FakeDb();
    db.seedActor('admin-1', ['admin']);
    const flow = db.seedGlobalWorkflow();
    const created = await projects.createProject(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'YouTube', description: '',
      type: 'external', workflowId: flow.id,
    });
    const project = created.project;
    const topic = await workflows.createWorkflow(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Topic Selection',
      projectId: project.id, ...s3TopicDef,
    });
    assert.equal(topic.ok, true, JSON.stringify(topic));
    // A PM agent exists (chosen workflow) — the topic PM slot is
    // still free and pre-provisionable.
    const provisioned = await projects.preprovisionProjectAgent(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: project.id,
      role: 'pm', workflowId: topic.workflow.id,
    });
    assert.equal(provisioned.ok, true, JSON.stringify(provisioned));
    assert.equal(provisioned.workflow_id, topic.workflow.id);
    const duplicate = await projects.preprovisionProjectAgent(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: project.id,
      role: 'pm', workflowId: topic.workflow.id,
    });
    assert.deepEqual([duplicate.ok, duplicate.status, duplicate.error], [false, 409, 'username_taken']);
    const wrongRole = await projects.preprovisionProjectAgent(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: project.id,
      role: 'engineer', workflowId: topic.workflow.id,
    });
    assert.deepEqual([wrongRole.ok, wrongRole.status, wrongRole.error], [false, 404, 'agent_not_found']);
    const notIncluded = await projects.preprovisionProjectAgent(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: project.id,
      role: 'pm', workflowId: 'no-such-workflow',
    });
    assert.deepEqual([notIncluded.ok, notIncluded.status, notIncluded.error], [false, 404, 'workflow_not_found']);
  });

  await ok('S3 fix: unaddressed pre-provisioning in a multi-workflow Project is ambiguous, never a cross-grant (ticket 0dec4b81)', async () => {
    const db = new FakeDb();
    db.seedActor('admin-1', ['admin']);
    const flow = db.seedGlobalWorkflow();
    const created = await projects.createProject(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'YouTube', description: '',
      type: 'external', workflowId: flow.id,
    });
    const project = created.project;
    const topic = await workflows.createWorkflow(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Topic Selection',
      projectId: project.id, ...s3TopicDef,
    });
    assert.equal(topic.ok, true, JSON.stringify(topic));
    const usersBefore = db.users.length;
    const assignmentsBefore = db.workspaceRoleAssignments.length;
    // pm is a slot in both included workflows: unaddressed refuses
    // and creates nothing — no agent silently becomes both PMs.
    const ambiguous = await projects.preprovisionProjectAgent(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: project.id, role: 'pm',
    });
    assert.deepEqual([ambiguous.ok, ambiguous.status, ambiguous.error], [false, 400, 'ambiguous_workflow']);
    assert.match(ambiguous.message, /Topic Selection/);
    assert.equal(db.users.length, usersBefore, 'no agent created');
    assert.equal(db.workspaceRoleAssignments.length, assignmentsBefore, 'no slot granted');
    // worker exists in only one included workflow: unaddressed is
    // unambiguous and grants exactly that slot.
    const worker = await projects.preprovisionProjectAgent(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: project.id, role: 'worker',
    });
    assert.equal(worker.ok, true, JSON.stringify(worker));
    const granted = db.workspaceRoleAssignments.filter((a) => a.user_id === worker.user.id);
    assert.deepEqual(granted.map((a) => [a.workflow_id, a.role]), [[topic.workflow.id, 'worker']]);
  });

  await ok('S5: assignTicketProject refuses a merged/archived target Project (decision 7)', async () => {
    const db = new FakeDb();
    const canonical = await projects.createProject(db, { actorId: 'pm-1', actorRoles: ['pm'], name: 'YouTube', description: '' });
    const archived = await projects.createProject(db, { actorId: 'pm-1', actorRoles: ['pm'], name: 'YouTube Topic Selection', description: '' });
    const wsCanonical = db.workspaces.find((w) => w.project_id === canonical.project.id && w.is_default);
    const wsArchived = db.workspaces.find((w) => w.project_id === archived.project.id && w.is_default);
    // The merge script marks the source Project merged/archived.
    const archivedRow = db.projects.find((p) => p.id === archived.project.id);
    archivedRow.archived_at = '2026-12-13T00:00:00.000Z';
    archivedRow.merged_into_project_id = canonical.project.id;
    db.seedTicket('t-legacy', null, null);
    const member = s2Actor({ userId: 'pm-a', memberOf: [wsCanonical.id, wsArchived.id] });
    const denied = await projects.assignTicketProject(db, {
      actorId: 'pm-a', actorRoles: ['pm'], ticketId: 't-legacy', projectId: archived.project.id, actor: member,
    });
    assert.deepEqual([denied.ok, denied.status, denied.error], [false, 409, 'project_archived']);
    assert.match(denied.message, new RegExp(canonical.project.id), 'message names the canonical project');
    const ticket = db.tickets.find((t) => t.id === 't-legacy');
    assert.equal(ticket.project_id, null, 'ticket did not move');
    // Assigning into the canonical Project still works.
    const filed = await projects.assignTicketProject(db, {
      actorId: 'pm-a', actorRoles: ['pm'], ticketId: 't-legacy', projectId: canonical.project.id, actor: member,
    });
    assert.equal(filed.ok, true, JSON.stringify(filed));
    assert.equal(filed.ticket.workspace_id, wsCanonical.id);
  });

  await ok('S5: createWorkspace refuses a merged/archived Project template (decision 7)', async () => {
    const db = new FakeDb();
    const canonical = await projects.createProject(db, { actorId: 'pm-1', actorRoles: ['pm'], name: 'YouTube', description: '' });
    const archived = await projects.createProject(db, { actorId: 'pm-1', actorRoles: ['pm'], name: 'YouTube Topic Selection', description: '' });
    const archivedRow = db.projects.find((p) => p.id === archived.project.id);
    archivedRow.archived_at = '2026-12-13T00:00:00.000Z';
    archivedRow.merged_into_project_id = canonical.project.id;
    const session = s2Actor({ userId: 'pm-1', memberOf: [] });
    const denied = await projects.createWorkspace(db, {
      actorId: 'pm-1', actorRoles: ['pm'], projectId: archived.project.id, name: 'Joiner', actor: session,
    });
    assert.deepEqual([denied.ok, denied.status, denied.error], [false, 409, 'project_archived']);
    assert.equal(
      db.workspaces.filter((w) => w.project_id === archived.project.id).length, 1,
      'only the archived default Workspace exists; no tenant minted',
    );
    // The canonical template still takes joiner Workspaces.
    const created = await projects.createWorkspace(db, {
      actorId: 'pm-1', actorRoles: ['pm'], projectId: canonical.project.id, name: 'Joiner', actor: session,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
  });

  await ok('manage-key: Workspace detail serves key metadata to sessions only, never to an API key (ticket 1640fa7e)', async () => {
    const db = new FakeDb();
    const created = await projects.createProject(db, { actorId: 'pm-1', actorRoles: ['pm'], name: 'Alpha', description: '' });
    const ws = db.workspaces.find((w) => w.project_id === created.project.id && w.is_default);
    db.apiKeys.push({
      id: 'test-key-scoped', user_id: 'agent-1', name: 'scoped',
      key_hash: 'hash', key_prefix: 'rl_abcd', created_by: null,
      workspace_id: ws.id, created_at: new Date().toISOString(),
      last_used_at: null, revoked_at: null,
    });
    const session = s2Actor({ userId: 'pm-1', memberOf: [ws.id] });
    const detail = await projects.getWorkspaceDetail(db, {
      projectId: created.project.id, workspaceId: ws.id, actor: session, actorRoles: ['pm'],
    });
    assert.equal(detail.ok, true, JSON.stringify(detail));
    assert.equal(detail.keys.length, 1, 'a signed-in member session sees scoped key metadata');
    assert.equal(detail.keys[0].key_prefix, 'rl_abcd');
    // The same membership over an API key scoped to this Workspace:
    // detail still reads, but key metadata is a platform operation.
    const byKey = s2Actor({ userId: 'agent-1', memberOf: [ws.id], keyWorkspaceId: ws.id, authType: 'api_key' });
    const keyDetail = await projects.getWorkspaceDetail(db, {
      projectId: created.project.id, workspaceId: ws.id, actor: byKey, actorRoles: ['engineer'],
    });
    assert.equal(keyDetail.ok, true, JSON.stringify(keyDetail));
    assert.deepEqual(keyDetail.keys, [], 'an API-key caller receives no key metadata');
    assert.ok(!JSON.stringify(keyDetail).includes('rl_abcd'), 'no prefix leaks to a key caller');
    // A foreign Workspace answers the same 404 as a nonexistent one.
    const foreign = s2Actor({ userId: 'outsider', memberOf: [] });
    const foreignDetail = await projects.getWorkspaceDetail(db, {
      projectId: created.project.id, workspaceId: ws.id, actor: foreign, actorRoles: ['admin'],
    });
    const missingDetail = await projects.getWorkspaceDetail(db, {
      projectId: created.project.id, workspaceId: 'no-such-workspace', actor: foreign, actorRoles: ['admin'],
    });
    assert.deepEqual(
      [foreignDetail.status, foreignDetail.error],
      [missingDetail.status, missingDetail.error],
      'foreign and nonexistent Workspaces are indistinguishable'
    );
  });

  console.log(`\n${passed} project service tests passed.`);
}

main();
