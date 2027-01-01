// Relay onboarding package unit tests (no live database needed).
// Run: node server/onboarding.test.js
// The service is tested against an in-memory FakeDb implementing the same
// { query, withTransaction } interface as server/database.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const auth = require('./auth.js');
const onboarding = require('./onboarding.js');
const workflows = require('./workflows.js');
const workspaces = require('./workspaces.js');
const sm = require('./stateMachine.js');

const SRC = path.join(__dirname, '..', 'src');

function readSrc(name) {
  return fs.readFileSync(path.join(SRC, name), 'utf8');
}

let passed = 0;
function ok(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((err) => { console.error(`  ✗ ${name}\n    ${err.message}`); process.exitCode = 1; });
}

// In-memory stand-in for the pg pool: understands exactly the SQL statements
// the onboarding service (and the workflow/project services it calls)
// issue, nothing else.
class FakeDb {
  constructor() {
    this.projects = [];
    this.users = [];
    this.apiKeys = [];
    this.workflows = [];
    this.syncRows = [];
    this.seq = 0;
    this.workspaces = [];
    this.workspaceMembers = [];
    this.workspaceRoleAssignments = [];
    this.workflowVersions = [];
    this.workspacePins = [];
  }

  _norm(sql) {
    return sql.replace(/\s+/g, ' ').trim();
  }

  seedProject(name, type) {
    const p = {
      id: `test-project-${++this.seq}`,
      name,
      description: '',
      type: type || 'external',
      workflow_id: null,
      created_by: 'admin-1',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this.projects.push(p);
    return p;
  }

  // Seed a workflow row directly (bypassing the service), e.g. a
  // custom flow a project may choose.
  seedWorkflow({ id, name, roles, states, transitions }) {
    const w = {
      id: id || `test-workflow-${++this.seq}`,
      name,
      project_id: null,
      roles,
      states,
      transitions: transitions || [],
      created_by: 'system',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this.workflows.push(w);
    return w;
  }

  // A narrow workflow: only pm, leader and ui_ux own states — the
  // Product Design flow from ticket 8594dd73 (Dylan's example).
  seedProductDesignWorkflow() {
    return this.seedWorkflow({
      id: 'test-workflow-product-design',
      name: 'Product Design',
      roles: {
        requirement: { role: 'pm', responsibilities: 'Write the requirement.' },
        decomposing: { role: 'leader', responsibilities: 'Break the requirement into tasks.' },
        spec_generation: { role: 'ui_ux', responsibilities: 'Generate the prototype spec.' },
      },
      states: [
        { code: 'requirement', label: 'Requirement' },
        { code: 'decomposing', label: 'Decomposing' },
        { code: 'spec_generation', label: 'Spec generation' },
      ],
    });
  }

  // The former Default row as it stands after migration 020: an
  // ordinary Global workflow named 'Default' with the built-in
  // definition — no flag makes it special anymore.
  seedGlobalWorkflow() {
    const w = {
      id: 'test-workflow-default',
      name: 'Default',
      project_id: null,
      roles: workflows.BUILTIN_WORKFLOW_ROLES,
      states: sm.BUILTIN_STATES,
      transitions: sm.BUILTIN_DEFINITION.transitions,
      created_by: 'system',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this.workflows.push(w);
    return w;
  }

  async query(text, params = []) {
    const sql = this._norm(text);

    if (/^SELECT \* FROM projects WHERE id = \$1/.test(sql)) {
      const p = this.projects.find((x) => x.id === params[0]);
      return { rows: p ? [{ ...p }] : [] };
    }
    if (sql.startsWith('SELECT * FROM users WHERE LOWER(username) = LOWER($1)')) {
      const u = this.users.find((x) => x.username.toLowerCase() === String(params[0]).toLowerCase());
      return { rows: u ? [{ ...u, roles: [...u.roles] }] : [] };
    }
    if (sql.startsWith('SELECT * FROM users WHERE id = $1')) {
      const u = this.users.find((x) => x.id === params[0]);
      return { rows: u ? [{ ...u, roles: [...u.roles] }] : [] };
    }
    if (sql.startsWith('SELECT * FROM users WHERE kind = \'agent\' AND project_id = $1')) {
      const matches = this.users
        .filter((u) => u.kind === 'agent' && u.project_id === params[0])
        .sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
      return { rows: matches.map((u) => ({ ...u, roles: [...u.roles] })) };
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
    if (sql.startsWith('SELECT * FROM api_keys WHERE user_id = $1 AND revoked_at IS NULL')) {
      const matches = this.apiKeys
        .filter((k) => k.user_id === params[0] && !k.revoked_at)
        .sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
      return { rows: matches.map((k) => ({ ...k })) };
    }
    // listApiKeys (the key page's history, ticket db778d3b): every
    // key the agent ever had, revoked rows included — unlike the
    // package query above, there is no revoked filter here.
    if (sql.startsWith('SELECT * FROM api_keys WHERE user_id = $1 ORDER BY')) {
      const matches = this.apiKeys
        .filter((k) => k.user_id === params[0])
        .sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
      return { rows: matches.map((k) => ({ ...k })) };
    }
    // The key-prefix lookup authenticateApiKey issues (ticket
    // 3c34953d: the rotation tests prove the old key dead and the new
    // key working through it), and the revoke + last-used updates.
    if (sql.startsWith('SELECT * FROM api_keys WHERE key_prefix = $1 AND revoked_at IS NULL')) {
      const matches = this.apiKeys.filter((k) => k.key_prefix === params[0] && !k.revoked_at);
      return { rows: matches.map((k) => ({ ...k })) };
    }
    if (sql.startsWith('SELECT * FROM api_keys WHERE id = $1')) {
      const k = this.apiKeys.find((x) => x.id === params[0]);
      return { rows: k ? [{ ...k }] : [] };
    }
    if (sql.startsWith('UPDATE api_keys SET revoked_at = CURRENT_TIMESTAMP WHERE id = $1')) {
      const k = this.apiKeys.find((x) => x.id === params[0]);
      if (!k) return { rows: [] };
      k.revoked_at = new Date().toISOString();
      return { rows: [{ ...k }] };
    }
    if (sql.startsWith('UPDATE api_keys SET last_used_at = CURRENT_TIMESTAMP WHERE id = $1')) {
      const k = this.apiKeys.find((x) => x.id === params[0]);
      if (!k) return { rows: [] };
      k.last_used_at = new Date().toISOString();
      return { rows: [{ ...k }] };
    }
    if (sql.startsWith('SELECT id, name FROM projects WHERE workflow_id = $1')) {
      const p = this.projects.find((x) => x.workflow_id === params[0]);
      return { rows: p ? [{ id: p.id, name: p.name }] : [] };
    }
    if (sql.startsWith('UPDATE projects SET workflow_id')) {
      const p = this.projects.find((x) => x.id === params[1]);
      if (!p) return { rows: [] };
      p.workflow_id = params[0];
      p.updated_at = new Date().toISOString();
      return { rows: [{ ...p }] };
    }
    if (sql.startsWith('SELECT * FROM workflows WHERE id = $1')) {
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
    if (sql.startsWith('INSERT INTO workflows')) {
      const w = {
        id: `test-workflow-${++this.seq}`,
        name: params[0],
        project_id: params[1],
        roles: JSON.parse(params[2]),
        states: JSON.parse(params[3]),
        transitions: JSON.parse(params[4]),
        created_by: params[5],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      this.workflows.push(w);
      return { rows: [{ ...w }] };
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
    const snap = JSON.stringify({
      projects: this.projects,
      users: this.users,
      apiKeys: this.apiKeys,
      workspaces: this.workspaces,
      workspaceMembers: this.workspaceMembers,
      workspaceRoleAssignments: this.workspaceRoleAssignments,
      workflowVersions: this.workflowVersions,
      workspacePins: this.workspacePins,
      workflows: this.workflows,
      syncRows: this.syncRows,
    });
    try {
      return await fn(this);
    } catch (err) {
      const restored = JSON.parse(snap);
      this.projects = restored.projects;
      this.users = restored.users;
      this.apiKeys = restored.apiKeys;
      this.workspaces = restored.workspaces;
      this.workspaceMembers = restored.workspaceMembers;
      this.workspaceRoleAssignments = restored.workspaceRoleAssignments;
      this.workflowVersions = restored.workflowVersions;
      this.workspacePins = restored.workspacePins;
      this.workflows = restored.workflows;
      this.syncRows = restored.syncRows;
      throw err;
    }
  }
}

async function main() {
  console.log('Relay onboarding package tests:');

  await ok('chatRoomLabel names the role room; unassigned agents say so', async () => {
    assert.equal(onboarding.chatRoomLabel('Acme Support', 'engineer'), 'Acme Support Engineer');
    assert.equal(onboarding.chatRoomLabel('Relay', 'ui_ux'), 'Relay UI&UX');
    assert.equal(onboarding.chatRoomLabel('Relay', 'video_producer'), 'Relay Video Producer');
    assert.equal(onboarding.chatRoomLabel('RedTeam', 'planner'), 'RedTeam Planner');
    assert.equal(onboarding.chatRoomLabel('RedTeam', 'worker'), 'RedTeam Worker');
    assert.equal(onboarding.chatRoomLabel('RedTeam', 'reporter'), 'RedTeam Reporter');
    assert.equal(onboarding.chatRoomLabel(null, 'pm'), 'PM (unassigned)');
    assert.equal(onboarding.chatRoomLabel('', 'tester'), 'Tester (unassigned)');
  });

  await ok('flowRolesFromDefinition returns distinct roles in state order', async () => {
    // The built-in flow: the roles map assigns each state the
    // role of its first outgoing transition.
    assert.deepEqual(
      workflows.flowRolesFromDefinition({
        states: sm.BUILTIN_STATES,
        roles: workflows.BUILTIN_WORKFLOW_ROLES,
      }),
      ['leader', 'pm', 'engineer', 'reviewer', 'tester', 'deployer']
    );
    assert.deepEqual(
      workflows.flowRolesFromDefinition({
        states: [{ code: 'a' }, { code: 'b' }, { code: 'c' }],
        roles: { a: { role: 'pm' }, b: { role: 'pm' }, c: { role: null } },
      }),
      ['pm']
    );
    assert.deepEqual(workflows.flowRolesFromDefinition(null), []);
    assert.deepEqual(workflows.flowRolesFromDefinition({}), []);
  });

  await ok('buildOnboardingDocument generates a live doc for an external project role', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    const flow = db.seedGlobalWorkflow();
    project.workflow_id = flow.id;
    const doc = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'engineer' });
    assert.equal(doc.ok, true, JSON.stringify(doc));
    assert.equal(doc.project.name, 'Acme Support');
    assert.equal(doc.role, 'engineer');
    assert.equal(doc.role_label, 'Engineer');
    assert.equal(doc.workflow_name, 'Default');
    assert.equal(doc.chat_room, 'Acme Support Engineer');
    assert.deepEqual(doc.states.map((s) => s.code), ['pending_dev', 'in_dev']);
    assert.ok(doc.document.generated_at, 'generated-at timestamp present');
    assert.ok(doc.document.markdown.includes('# Onboarding — Engineer · Acme Support'));
    assert.ok(doc.document.markdown.includes('**Flow:** Default'));
    assert.ok(doc.document.markdown.includes(`**Generated:** ${doc.document.generated_at}`));
    assert.ok(doc.document.markdown.includes('The PM checks the queues hourly and notifies the responsible role chat when a ticket needs that role'));
    assert.ok(!doc.document.markdown.includes('every 5 minutes'), 'the document carries no stale five-minute wording');
    assert.ok(doc.document.markdown.includes('**Pending dev** — Pick up the ticket and start development.'));
    assert.ok(doc.document.markdown.includes('**In dev** — Implement the plan, then hand it over for review with a handoff note.'));
    assert.ok(doc.document.markdown.includes('Open the **Acme Support Engineer** chat room'));
    assert.ok(!doc.document.markdown.includes('rl_'), 'the document never contains a token');
  });

  await ok('a project with no chosen workflow gets the built-in flow doc', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    db.seedGlobalWorkflow();
    const doc = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'engineer' });
    assert.equal(doc.ok, true, JSON.stringify(doc));
    assert.equal(doc.workflow_name, 'Built-in flow');
    assert.ok(doc.document.markdown.includes('**Flow:** Built-in flow'));
    assert.deepEqual(doc.states.map((s) => s.code), ['pending_dev', 'in_dev']);
  });

  await ok('the package returns the agent, its masked key and the live doc', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    const agent = await auth.createAgent(db, {
      username: 'acme-support-engineer', displayName: 'Acme Support Engineer', role: 'engineer', projectId: project.id,
    });
    assert.equal(agent.ok, true, JSON.stringify(agent));
    const pkg = await onboarding.getOnboardingPackage(db, { projectId: project.id, role: 'engineer' });
    assert.equal(pkg.ok, true, JSON.stringify(pkg));
    assert.equal(pkg.agent.username, 'acme-support-engineer');
    assert.equal(pkg.agent.kind, 'agent');
    assert.equal(pkg.role_label, 'Engineer');
    assert.equal(pkg.chat_room, 'Acme Support Engineer');
    // The key is masked, never the full key: only the prefix is shown.
    assert.ok(pkg.key, 'an active key exists');
    assert.equal(pkg.key.masked, `${pkg.key.key_prefix}…`);
    assert.equal('key' in pkg.key, false);
    assert.ok(!pkg.document.markdown.includes(agent.key), 'the document never contains the token');
    assert.ok(pkg.document.markdown.includes('**In dev**'));
  });

  await ok('the package returns the active agent when an older deactivated agent holds the role', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    // The older engineer agent was deactivated; a flip provisioned a
    // fresh one to replace it (the flip never reactivates the old
    // one). The package must name the agent whose key still works.
    const old = await auth.createAgent(db, {
      username: 'acme-support-engineer', displayName: 'Acme Support Engineer', role: 'engineer', projectId: project.id,
    });
    assert.equal(old.ok, true, JSON.stringify(old));
    db.users.find((u) => u.id === old.user.id).is_active = false;
    const fresh = await auth.createAgent(db, {
      username: 'acme-support-engineer-2', displayName: 'Acme Support Engineer', role: 'engineer', projectId: project.id,
    });
    assert.equal(fresh.ok, true, JSON.stringify(fresh));
    const pkg = await onboarding.getOnboardingPackage(db, { projectId: project.id, role: 'engineer' });
    assert.equal(pkg.ok, true, JSON.stringify(pkg));
    assert.equal(pkg.agent.id, fresh.user.id, 'the package names the active agent, not the deactivated one');
    assert.equal(pkg.agent.username, 'acme-support-engineer-2');
    // The key belongs to the fresh agent: the deactivated agent's key
    // is dead (resolveApiKey returns null for a deactivated user).
    const freshKey = db.apiKeys.find((k) => k.user_id === fresh.user.id);
    assert.equal(pkg.key.key_prefix, freshKey.key_prefix);
  });

  await ok('Regenerate reflects a workflow edit', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    // A project workflow, set active: the package follows it, not the built-in flow.
    const created = await workflows.createWorkflow(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Acme flow', projectId: project.id,
      roles: workflows.BUILTIN_WORKFLOW_ROLES,
      states: sm.BUILTIN_STATES,
      transitions: sm.BUILTIN_DEFINITION.transitions,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const setActive = await workflows.setActiveWorkflow(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: project.id, workflowId: created.workflow.id,
    });
    assert.equal(setActive.ok, true, JSON.stringify(setActive));
    const before = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'engineer' });
    assert.equal(before.ok, true, JSON.stringify(before));
    assert.equal(before.workflow_name, 'Acme flow');
    assert.ok(before.document.markdown.includes('Pick up the ticket and start development.'));
    assert.ok(!before.document.markdown.includes('UPDATED RESPONSIBILITY'));
    // Edit the workflow: change one responsibilities sentence.
    const editedRoles = JSON.parse(JSON.stringify(workflows.BUILTIN_WORKFLOW_ROLES));
    editedRoles.pending_dev.responsibilities = 'UPDATED RESPONSIBILITY: pick up and start.';
    const updated = await workflows.updateWorkflow(db, created.workflow.id, {
      actorId: 'admin-1', actorRoles: ['admin'], roles: editedRoles,
    });
    assert.equal(updated.ok, true, JSON.stringify(updated));
    // Regenerate (the same call again) re-reads the live definitions.
    const after = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'engineer' });
    assert.equal(after.ok, true, JSON.stringify(after));
    assert.ok(after.document.markdown.includes('UPDATED RESPONSIBILITY: pick up and start.'));
    assert.ok(!after.document.markdown.includes('Pick up the ticket and start development.'));
  });

  await ok('buildProjectPromptBundle assembles the whole project context in one document', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    project.description = 'External client project.';
    const flow = db.seedGlobalWorkflow();
    project.workflow_id = flow.id;
    const saved = process.env.PUBLIC_URL;
    try {
      delete process.env.PUBLIC_URL;
      const bundle = await onboarding.buildProjectPromptBundle(db, {
        projectId: project.id,
        baseUrl: 'http://relay.example:3000/',
      });
      assert.equal(bundle.ok, true, JSON.stringify(bundle));
      assert.equal(bundle.workflow_name, 'Default');
      assert.equal(bundle.base_url, 'http://relay.example:3000');
      assert.deepEqual(bundle.roles, ['leader', 'pm', 'engineer', 'reviewer', 'tester', 'deployer']);
      assert.ok(bundle.bundle.generated_at, 'generated-at timestamp present');
      const md = bundle.bundle.markdown;
      assert.ok(md.includes('# Project prompt — Acme Support'));
      assert.ok(md.includes('External client project.'), 'bundle carries the project purpose');
      assert.ok(md.includes('**Base URL:** http://relay.example:3000'));
      assert.ok(md.includes(`**Generated:** ${bundle.bundle.generated_at}`));
      assert.ok(md.includes('### Engineer'), 'bundle groups states by role');
      assert.ok(md.includes('**Pending dev** — Pick up the ticket and start development.'));
      assert.ok(md.includes('**In dev** — Implement the plan, then hand it over for review with a handoff note.'));
      assert.ok(md.includes('### Transitions'), 'bundle lists the transitions');
      assert.ok(md.includes('**In dev** → **Pending review**'));
      assert.ok(md.includes('requires a handoff note'), 'bundle flags handoff-required transitions');
      assert.ok(md.includes('Terminal states: Delivered, Cancelled'), 'bundle names the terminal states');
      assert.ok(md.includes('The PM checks the queues hourly and notifies the responsible role chat when a ticket needs that role'), 'bundle carries the standing rules');
      assert.ok(!md.includes('every 5 minutes'), 'the bundle carries no stale five-minute wording');
      assert.ok(md.includes('Relay is English-only'), 'bundle carries the English-only rule');
      assert.ok(md.includes('every 12 hours'), 'bundle carries the 12-hour rules sync');
      assert.ok(md.includes('develop branch'), 'bundle carries the develop-branch rule');
      assert.ok(md.includes('`X-API-Key`'), 'bundle explains header auth');
      assert.ok(md.includes('GET http://relay.example:3000/api/queue'), 'bundle lists endpoints with the base URL');
      assert.ok(md.includes('POST http://relay.example:3000/api/tickets/:id/transitions'), 'bundle lists the transition endpoint');
      assert.ok(md.includes('POST http://relay.example:3000/api/tickets/:id/claim'), 'bundle lists the claim endpoint (ticket c1ff08e3)');
      assert.ok(!md.includes('rl_'), 'the bundle never contains a token');
      assert.ok(md.includes('You are joining the project **Acme Support**'), 'bundle names the assignment');
    } finally {
      if (saved === undefined) delete process.env.PUBLIC_URL;
      else process.env.PUBLIC_URL = saved;
    }
  });

  await ok('the bundle uses the request origin when no base URL is configured', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    db.seedGlobalWorkflow();
    const saved = process.env.PUBLIC_URL;
    try {
      delete process.env.PUBLIC_URL;
      const bundle = await onboarding.buildProjectPromptBundle(db, {
        projectId: project.id,
        origin: 'http://129.146.97.44:3000',
      });
      assert.equal(bundle.ok, true, JSON.stringify(bundle));
      assert.equal(bundle.base_url, 'http://129.146.97.44:3000');
      assert.ok(bundle.bundle.markdown.includes('GET http://129.146.97.44:3000/api/queue'));
    } finally {
      if (saved === undefined) delete process.env.PUBLIC_URL;
      else process.env.PUBLIC_URL = saved;
    }
  });

  await ok('the bundle reflects a workflow edit on regeneration', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    const created = await workflows.createWorkflow(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Acme flow', projectId: project.id,
      roles: workflows.BUILTIN_WORKFLOW_ROLES,
      states: sm.BUILTIN_STATES,
      transitions: sm.BUILTIN_DEFINITION.transitions,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const setActive = await workflows.setActiveWorkflow(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: project.id, workflowId: created.workflow.id,
    });
    assert.equal(setActive.ok, true, JSON.stringify(setActive));
    const before = await onboarding.buildProjectPromptBundle(db, { projectId: project.id, baseUrl: 'http://localhost:3000' });
    assert.equal(before.ok, true, JSON.stringify(before));
    assert.equal(before.workflow_name, 'Acme flow');
    assert.ok(before.bundle.markdown.includes('Pick up the ticket and start development.'));
    assert.ok(!before.bundle.markdown.includes('UPDATED RESPONSIBILITY'));
    const editedRoles = JSON.parse(JSON.stringify(workflows.BUILTIN_WORKFLOW_ROLES));
    editedRoles.pending_dev.responsibilities = 'UPDATED RESPONSIBILITY: pick up and start.';
    const updated = await workflows.updateWorkflow(db, created.workflow.id, {
      actorId: 'admin-1', actorRoles: ['admin'], roles: editedRoles,
    });
    assert.equal(updated.ok, true, JSON.stringify(updated));
    const after = await onboarding.buildProjectPromptBundle(db, { projectId: project.id, baseUrl: 'http://localhost:3000' });
    assert.equal(after.ok, true, JSON.stringify(after));
    assert.ok(after.bundle.markdown.includes('UPDATED RESPONSIBILITY: pick up and start.'));
    assert.ok(!after.bundle.markdown.includes('Pick up the ticket and start development.'));
  });

  await ok('the package carries the prompt bundle with no token in it', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    const agent = await auth.createAgent(db, {
      username: 'acme-support-engineer', displayName: 'Acme Support Engineer', role: 'engineer', projectId: project.id,
    });
    assert.equal(agent.ok, true, JSON.stringify(agent));
    const saved = process.env.PUBLIC_URL;
    try {
      delete process.env.PUBLIC_URL;
      const pkg = await onboarding.getOnboardingPackage(db, { projectId: project.id, role: 'engineer' });
      assert.equal(pkg.ok, true, JSON.stringify(pkg));
      assert.ok(pkg.prompt_bundle, 'package carries the bundle');
      assert.equal(pkg.prompt_bundle.base_url, 'http://localhost:3000');
      assert.ok(pkg.prompt_bundle.markdown.includes('# Project prompt — Acme Support'));
      assert.ok(pkg.prompt_bundle.generated_at, 'bundle carries a generated-at timestamp');
      assert.ok(!pkg.prompt_bundle.markdown.includes(agent.key), 'the bundle never contains the token');
      assert.ok(!pkg.prompt_bundle.markdown.includes(pkg.key.masked), 'the bundle carries no key value at all');
    } finally {
      if (saved === undefined) delete process.env.PUBLIC_URL;
      else process.env.PUBLIC_URL = saved;
    }
  });

  await ok('the bundle rejects internal and unknown projects', async () => {
    const db = new FakeDb();
    const internal = db.seedProject('Relay', 'internal');
    const notExternal = await onboarding.buildProjectPromptBundle(db, { projectId: internal.id, baseUrl: 'http://localhost:3000' });
    assert.equal(notExternal.ok, false);
    assert.equal(notExternal.status, 400);
    assert.equal(notExternal.error, 'not_external');
    const unknown = await onboarding.buildProjectPromptBundle(db, { projectId: 'no-such-project', baseUrl: 'http://localhost:3000' });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.status, 400);
    assert.equal(unknown.error, 'unknown_project');
  });

  await ok('internal projects, unknown projects and unknown roles are rejected; a missing agent is 404', async () => {
    const db = new FakeDb();
    const internal = db.seedProject('Relay', 'internal');
    const external = db.seedProject('Acme Support', 'external');
    const notExternal = await onboarding.buildOnboardingDocument(db, { projectId: internal.id, role: 'engineer' });
    assert.equal(notExternal.ok, false);
    assert.equal(notExternal.status, 400);
    assert.equal(notExternal.error, 'not_external');
    const unknownProject = await onboarding.buildOnboardingDocument(db, { projectId: 'no-such-project', role: 'engineer' });
    assert.equal(unknownProject.ok, false);
    assert.equal(unknownProject.status, 400);
    assert.equal(unknownProject.error, 'unknown_project');
    const badRole = await onboarding.buildOnboardingDocument(db, { projectId: external.id, role: 'superuser' });
    assert.equal(badRole.ok, false);
    assert.equal(badRole.status, 400);
    const noAgent = await onboarding.getOnboardingPackage(db, { projectId: external.id, role: 'engineer' });
    assert.equal(noAgent.ok, false);
    assert.equal(noAgent.status, 404);
    assert.equal(noAgent.error, 'agent_not_found');
  });

  await ok('a narrow workflow serves packages only for its roles; other roles get 404 agent_not_found on both endpoints', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Design', 'external');
    const flow = db.seedProductDesignWorkflow();
    project.workflow_id = flow.id;
    // Agents for the workflow roles — plus an engineer agent left
    // over from a previous, broader workflow (the case Dylan
    // reported): the account stays, but its role is not in this
    // workflow, so it gets no package and no key.
    for (const role of ['pm', 'leader', 'ui_ux']) {
      const agent = await auth.createAgent(db, {
        username: `acme-design-${role}`, displayName: `Acme Design ${onboarding.roleLabel(role)}`, role, projectId: project.id,
      });
      assert.equal(agent.ok, true, JSON.stringify(agent));
    }
    const engineer = await auth.createAgent(db, {
      username: 'acme-design-engineer', displayName: 'Acme Design Engineer', role: 'engineer', projectId: project.id,
    });
    assert.equal(engineer.ok, true, JSON.stringify(engineer));
    // In-workflow roles get their packages, keys masked as before.
    for (const role of ['pm', 'leader', 'ui_ux']) {
      const pkg = await onboarding.getOnboardingPackage(db, { projectId: project.id, role });
      assert.equal(pkg.ok, true, JSON.stringify(pkg));
      assert.ok(pkg.key, 'an active key exists');
      assert.equal(pkg.key.masked, `${pkg.key.key_prefix}…`);
    }
    // The unmapped role gets 404 on the admin endpoint — no package,
    // no key (not even masked), no document, no bundle — even though
    // a live agent with an active key holds that role.
    const blocked = await onboarding.getOnboardingPackage(db, { projectId: project.id, role: 'engineer' });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 404);
    assert.equal(blocked.error, 'agent_not_found');
    assert.equal('key' in blocked, false, 'no key of any kind');
    assert.equal('document' in blocked, false, 'no document');
    assert.equal('prompt_bundle' in blocked, false, 'no bundle');
    // Same on the agent endpoint: the engineer agent asks for its
    // own package and is refused the same way.
    const own = await onboarding.getOwnOnboardingPackage(db, {
      actor: db.users.find((u) => u.id === engineer.user.id), projectId: project.id, role: 'engineer',
    });
    assert.equal(own.ok, false);
    assert.equal(own.status, 404);
    assert.equal(own.error, 'agent_not_found');
    // And the document builder itself refuses the role.
    const doc = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'engineer' });
    assert.equal(doc.ok, false);
    assert.equal(doc.status, 404);
    assert.equal(doc.error, 'agent_not_found');
    // Ordering: an invalid role is still 400, not 404.
    const badRole = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'superuser' });
    assert.equal(badRole.ok, false);
    assert.equal(badRole.status, 400);
    assert.equal(badRole.error, 'bad_request');
  });

  await ok('a video_producer agent on a project with a video state gets its onboarding package (ticket de601e61)', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Video', 'external');
    // A narrow workflow: only pm, scriptwriter and video_producer
    // own states — the video_producer owns video_production.
    const flow = db.seedWorkflow({
      id: 'test-workflow-video',
      name: 'Video Production',
      roles: {
        topic_selection: { role: 'producer', responsibilities: 'Pick the topic.' },
        script: { role: 'scriptwriter', responsibilities: 'Write the script.' },
        video_production: { role: 'video_producer', responsibilities: 'Find matching images online, assemble them into a video, and add subtitles.' },
      },
      states: [
        { code: 'topic_selection', label: 'Topic selection' },
        { code: 'script', label: 'Script' },
        { code: 'video_production', label: 'Video production' },
      ],
    });
    project.workflow_id = flow.id;
    const agent = await auth.createAgent(db, {
      username: 'acme-video-video-producer', displayName: 'Acme Video Video Producer', role: 'video_producer', projectId: project.id,
    });
    assert.equal(agent.ok, true, JSON.stringify(agent));
    const pkg = await onboarding.getOnboardingPackage(db, { projectId: project.id, role: 'video_producer' });
    assert.equal(pkg.ok, true, JSON.stringify(pkg));
    assert.equal(pkg.role, 'video_producer');
    assert.equal(pkg.role_label, 'Video Producer');
    const doc = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'video_producer' });
    assert.equal(doc.ok, true, JSON.stringify(doc));
    assert.ok(doc.document.markdown.includes('Video Producer'), 'the document names the role');
  });

  await ok('a story_editor agent on a project with a story state gets its onboarding package (ticket e599f389)', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Story', 'external');
    // A narrow flow v2 shape: story_editor owns the narrative polish
    // state; duties come from the definition, not platform text.
    const flow = db.seedWorkflow({
      id: 'test-workflow-story',
      name: 'Video Production v2',
      roles: {
        script: { role: 'engineer', responsibilities: 'Write the script.' },
        narrative_polish: { role: 'story_editor', responsibilities: 'Frame the story and polish the narrative.' },
      },
      states: [
        { code: 'script', label: 'Script' },
        { code: 'narrative_polish', label: 'Narrative polish' },
      ],
    });
    project.workflow_id = flow.id;
    const agent = await auth.createAgent(db, {
      username: 'acme-story-story-editor', displayName: 'Acme Story Story Editor', role: 'story_editor', projectId: project.id,
    });
    assert.equal(agent.ok, true, JSON.stringify(agent));
    const pkg = await onboarding.getOnboardingPackage(db, { projectId: project.id, role: 'story_editor' });
    assert.equal(pkg.ok, true, JSON.stringify(pkg));
    assert.equal(pkg.role, 'story_editor');
    assert.equal(pkg.role_label, 'Story Editor');
    const doc = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'story_editor' });
    assert.equal(doc.ok, true, JSON.stringify(doc));
    assert.ok(doc.document.markdown.includes('Story Editor'), 'the document names the role');
    assert.ok(doc.document.markdown.includes('Frame the story and polish the narrative.'), 'duties come from the definition');
  });

  await ok('a project with no chosen workflow serves the built-in roles but not roles outside them', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    db.seedGlobalWorkflow();
    // A ui_ux agent exists (created by hand, not by the workflow),
    // but ui_ux owns no state in the built-in flow, so it gets no
    // package — the fallback is the built-in definition, same as
    // creation.
    const uiux = await auth.createAgent(db, {
      username: 'acme-support-ui-ux', displayName: 'Acme Support UI&UX', role: 'ui_ux', projectId: project.id,
    });
    assert.equal(uiux.ok, true, JSON.stringify(uiux));
    const blocked = await onboarding.getOnboardingPackage(db, { projectId: project.id, role: 'ui_ux' });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 404);
    assert.equal(blocked.error, 'agent_not_found');
    // A built-in role still gets its package.
    const engineer = await auth.createAgent(db, {
      username: 'acme-support-engineer', displayName: 'Acme Support Engineer', role: 'engineer', projectId: project.id,
    });
    assert.equal(engineer.ok, true, JSON.stringify(engineer));
    const pkg = await onboarding.getOnboardingPackage(db, { projectId: project.id, role: 'engineer' });
    assert.equal(pkg.ok, true, JSON.stringify(pkg));
    assert.equal(pkg.workflow_name, 'Built-in flow');
  });

  await ok('the panel lists workflow roles from the active workflow, not agent roles', () => {
    const panel = readSrc('OnboardingPanel.tsx');
    // The role list comes from the selected included workflow
    // (ticket 0dec4b81, S3: multi-workflow Projects address the
    // package per workflow), with the built-in fallback when the
    // Project includes none.
    assert.match(panel, /includedWorkflows\(projectId, projects, workflows\)/, 'the panel derives included workflows');
    assert.match(panel, /flowRoles\(selected\)/, 'roles derive from the selected workflow');
    assert.match(panel, /builtinFlowRoles\(workflows\)/, 'built-in fallback kept');
    // The old derivation — roles from the project's agent accounts —
    // is gone: agents created under a previous workflow must not
    // surface their roles here.
    assert.doesNotMatch(panel, /flatMap\(\(u\) => u\.roles\)/, 'roles no longer come from project agents');
    // When the selected role leaves the workflow, the selection
    // resets to the first workflow role.
    assert.match(panel, /!workflowRoles\.includes\(role\)/, 'selection resets when the role leaves the list');
    assert.match(panel, /setRole\(workflowRoles\[0\]\)/, 'reset picks the first workflow role');
    assert.match(panel, /workflow assigns no roles/, 'the empty state names the workflow, not agents');
  });

  await ok('rotation returns a fresh working key; the old key stops working and exactly one key stays live', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    const agent = await auth.createAgent(db, {
      username: 'acme-support-engineer', displayName: 'Acme Support Engineer', role: 'engineer', projectId: project.id,
    });
    assert.equal(agent.ok, true, JSON.stringify(agent));
    const oldFullKey = agent.key;
    const before = db.apiKeys.filter((k) => k.user_id === agent.user.id && !k.revoked_at);
    assert.equal(before.length, 1, 'one live key before rotation');
    const rotated = await onboarding.rotateOnboardingKey(db, { projectId: project.id, role: 'engineer' });
    assert.equal(rotated.ok, true, JSON.stringify(rotated));
    assert.equal(rotated.status, 201);
    assert.ok(rotated.key.key.startsWith('rl_'), 'the full key is returned');
    assert.notEqual(rotated.key.key, oldFullKey, 'a fresh key, not the old one');
    assert.ok(!JSON.stringify(rotated).includes('key_hash'), 'no hash in the response');
    // The old key is dead the moment the rotation returns.
    assert.equal(await auth.authenticateApiKey(db, oldFullKey), null, 'the old key no longer authenticates');
    // The new key works immediately.
    const who = await auth.authenticateApiKey(db, rotated.key.key);
    assert.ok(who, 'the new key authenticates');
    assert.equal(who.username, 'acme-support-engineer');
    // Exactly one live key afterwards: the agent is never keyless
    // and never has two live keys.
    const after = db.apiKeys.filter((k) => k.user_id === agent.user.id && !k.revoked_at);
    assert.equal(after.length, 1, 'exactly one live key after rotation');
    assert.equal(after[0].key_prefix, rotated.key.key_prefix);
    const dead = db.apiKeys.find((k) => k.key_prefix === auth.apiKeyPrefix(oldFullKey));
    assert.ok(dead.revoked_at, 'the old key row carries revoked_at');
  });

  await ok('rotation records the acting admin as the new key\'s created_by (ticket 46af7899)', async () => {
    const db = new FakeDb();
    const admin = await auth.createUser(db, {
      username: 'dylan', password: 'correct horse battery staple', displayName: 'Dylan', roles: ['admin', 'pm'],
    });
    const project = db.seedProject('Acme Support', 'external');
    const agent = await auth.createAgent(db, {
      username: 'acme-support-engineer', displayName: 'Acme Support Engineer', role: 'engineer', projectId: project.id,
    });
    assert.equal(agent.ok, true, JSON.stringify(agent));
    const rotated = await onboarding.rotateOnboardingKey(db, { projectId: project.id, role: 'engineer', actorId: admin.user.id });
    assert.equal(rotated.ok, true, JSON.stringify(rotated));
    const live = db.apiKeys.filter((k) => k.user_id === agent.user.id && !k.revoked_at);
    assert.equal(live.length, 1);
    assert.equal(live[0].created_by, admin.user.id, 'the rotation records who pressed the button');
    const listed = await auth.listApiKeys(db, agent.user.id);
    assert.equal(listed.keys.find((k) => !k.revoked_at).created_by_name, 'Dylan');
  });

  await ok('rotation is atomic: a failure mid-rotation leaves the old key alive', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    const agent = await auth.createAgent(db, {
      username: 'acme-support-engineer', displayName: 'Acme Support Engineer', role: 'engineer', projectId: project.id,
    });
    assert.equal(agent.ok, true, JSON.stringify(agent));
    const oldFullKey = agent.key;
    // Break key creation after the revoke has run: the transaction
    // must roll the revoke back, so the old key keeps working.
    const realCreate = auth.createApiKey;
    auth.createApiKey = async () => { throw new Error('injected key-creation failure'); };
    try {
      await assert.rejects(
        onboarding.rotateOnboardingKey(db, { projectId: project.id, role: 'engineer' }),
        /injected key-creation failure/
      );
    } finally {
      auth.createApiKey = realCreate;
    }
    // The failed rotation changed nothing: the old key still works,
    // it is still the only live key, and no fresh key row exists.
    const who = await auth.authenticateApiKey(db, oldFullKey);
    assert.ok(who, 'the old key still authenticates after the rollback');
    assert.equal(who.username, 'acme-support-engineer');
    const live = db.apiKeys.filter((k) => k.user_id === agent.user.id && !k.revoked_at);
    assert.equal(live.length, 1, 'still exactly one live key');
    assert.equal(live[0].key_prefix, auth.apiKeyPrefix(oldFullKey), 'it is the old key, not a fresh one');
    assert.equal(db.apiKeys.filter((k) => k.user_id === agent.user.id).length, 1, 'no fresh key row was written');
  });

  await ok('rotation is atomic on the return path, and a long username rotates with a fitted key name (ticket 68d55f2d)', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    const agent = await auth.createAgent(db, {
      username: 'acme-support-engineer', displayName: 'Acme Support Engineer', role: 'engineer', projectId: project.id,
    });
    assert.equal(agent.ok, true, JSON.stringify(agent));
    const oldFullKey = agent.key;
    // Return-path atomicity: key creation answering an error
    // object (not throwing) AFTER the revoke has run must still
    // abort the transaction, leaving the old key alive.
    const realCreate = auth.createApiKey;
    auth.createApiKey = async () => ({
      ok: false, status: 400, error: 'bad_request', message: 'injected return-path failure',
    });
    let failed;
    try {
      failed = await onboarding.rotateOnboardingKey(db, { projectId: project.id, role: 'engineer' });
    } finally {
      auth.createApiKey = realCreate;
    }
    assert.equal(failed.ok, false);
    assert.equal(failed.status, 400);
    assert.equal('key' in failed, false, 'no key of any kind');
    const who = await auth.authenticateApiKey(db, oldFullKey);
    assert.ok(who, 'the old key still authenticates after the failed rotation');
    assert.equal(db.apiKeys.filter((k) => k.user_id === agent.user.id).length, 1, 'no fresh key row was written');
    // A 61-character username once made the rotation's key name
    // `${username} key` 65 characters and rotation impossible
    // (the agent predates the limit; its key was issued under a
    // shorter name). The generated name is now fitted
    // (auth.defaultApiKeyName), so rotation succeeds.
    db.users.find((u) => u.id === agent.user.id).username = 'a'.repeat(61);
    const rotated = await onboarding.rotateOnboardingKey(db, { projectId: project.id, role: 'engineer' });
    assert.equal(rotated.ok, true, JSON.stringify(rotated));
    assert.ok(rotated.key.name.length <= 64, `rotated key name ${rotated.key.name} fits the limit`);
    assert.equal(rotated.key.name, auth.defaultApiKeyName('a'.repeat(61)));
    assert.equal(await auth.authenticateApiKey(db, oldFullKey), null, 'the old key is revoked');
    const whoNew = await auth.authenticateApiKey(db, rotated.key.key);
    assert.ok(whoNew, 'the fresh key authenticates');
    const live = db.apiKeys.filter((k) => k.user_id === agent.user.id && !k.revoked_at);
    assert.equal(live.length, 1, 'exactly one live key after rotation');
  });

  await ok('rotation for a workflow-outside role returns 404 and leaves the old key alone', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Design', 'external');
    const flow = db.seedProductDesignWorkflow();
    project.workflow_id = flow.id;
    const engineer = await auth.createAgent(db, {
      username: 'acme-design-engineer', displayName: 'Acme Design Engineer', role: 'engineer', projectId: project.id,
    });
    assert.equal(engineer.ok, true, JSON.stringify(engineer));
    const blocked = await onboarding.rotateOnboardingKey(db, { projectId: project.id, role: 'engineer' });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 404);
    assert.equal(blocked.error, 'agent_not_found');
    assert.equal('key' in blocked, false, 'no key of any kind');
    // The refused rotation touched nothing: the old key still works.
    assert.ok(await auth.authenticateApiKey(db, engineer.key), 'the old key still authenticates');
    assert.equal(db.apiKeys.filter((k) => k.user_id === engineer.user.id && !k.revoked_at).length, 1);
    // A role inside the narrow workflow rotates fine.
    const pm = await auth.createAgent(db, {
      username: 'acme-design-pm', displayName: 'Acme Design PM', role: 'pm', projectId: project.id,
    });
    assert.equal(pm.ok, true, JSON.stringify(pm));
    const rotated = await onboarding.rotateOnboardingKey(db, { projectId: project.id, role: 'pm' });
    assert.equal(rotated.ok, true, JSON.stringify(rotated));
    assert.equal(rotated.status, 201);
  });

  await ok('rotation rejects internal and unknown projects, unknown roles, and a missing or deactivated agent', async () => {
    const db = new FakeDb();
    const internal = db.seedProject('Relay', 'internal');
    const external = db.seedProject('Acme Support', 'external');
    const notExternal = await onboarding.rotateOnboardingKey(db, { projectId: internal.id, role: 'engineer' });
    assert.equal(notExternal.ok, false);
    assert.equal(notExternal.status, 400);
    assert.equal(notExternal.error, 'not_external');
    const unknownProject = await onboarding.rotateOnboardingKey(db, { projectId: 'no-such-project', role: 'engineer' });
    assert.equal(unknownProject.ok, false);
    assert.equal(unknownProject.status, 400);
    assert.equal(unknownProject.error, 'unknown_project');
    const badRole = await onboarding.rotateOnboardingKey(db, { projectId: external.id, role: 'superuser' });
    assert.equal(badRole.ok, false);
    assert.equal(badRole.status, 400);
    assert.equal(badRole.error, 'bad_request');
    const noAgent = await onboarding.rotateOnboardingKey(db, { projectId: external.id, role: 'engineer' });
    assert.equal(noAgent.ok, false);
    assert.equal(noAgent.status, 404);
    assert.equal(noAgent.error, 'agent_not_found');
    // A deactivated agent counts as missing: no key is created.
    const agent = await auth.createAgent(db, {
      username: 'acme-support-engineer', displayName: 'Acme Support Engineer', role: 'engineer', projectId: external.id,
    });
    assert.equal(agent.ok, true, JSON.stringify(agent));
    db.users.find((u) => u.id === agent.user.id).is_active = false;
    const keysBefore = db.apiKeys.length;
    const deactivated = await onboarding.rotateOnboardingKey(db, { projectId: external.id, role: 'engineer' });
    assert.equal(deactivated.ok, false);
    assert.equal(deactivated.status, 404);
    assert.equal(deactivated.error, 'agent_not_found');
    assert.equal(db.apiKeys.length, keysBefore, 'no key created for a deactivated agent');
  });

  await ok('the rotated key never appears in the package, document or bundle', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    const agent = await auth.createAgent(db, {
      username: 'acme-support-engineer', displayName: 'Acme Support Engineer', role: 'engineer', projectId: project.id,
    });
    assert.equal(agent.ok, true, JSON.stringify(agent));
    const rotated = await onboarding.rotateOnboardingKey(db, { projectId: project.id, role: 'engineer' });
    assert.equal(rotated.ok, true, JSON.stringify(rotated));
    const newFullKey = rotated.key.key;
    const pkg = await onboarding.getOnboardingPackage(db, { projectId: project.id, role: 'engineer' });
    assert.equal(pkg.ok, true, JSON.stringify(pkg));
    assert.equal(pkg.key.masked, `${rotated.key.key_prefix}…`, 'the package now masks the fresh key');
    assert.ok(!pkg.document.markdown.includes(newFullKey), 'the document never contains the rotated key');
    assert.ok(!pkg.prompt_bundle.markdown.includes(newFullKey), 'the bundle never contains the rotated key');
    assert.ok(!pkg.prompt_bundle.markdown.includes(agent.key), 'the bundle never contained the old key either');
    assert.ok(!JSON.stringify(pkg).includes(newFullKey), 'the full key lives nowhere in the package');
  });

  await ok('the key page data path: the package resolves the agent and the key list is the issuance history', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    const agent = await auth.createAgent(db, {
      username: 'acme-support-engineer', displayName: 'Acme Support Engineer', role: 'engineer', projectId: project.id,
    });
    assert.equal(agent.ok, true, JSON.stringify(agent));
    // One rotation: the agent now has two keys, one revoked.
    const rotated = await onboarding.rotateOnboardingKey(db, { projectId: project.id, role: 'engineer' });
    assert.equal(rotated.ok, true, JSON.stringify(rotated));
    // The key page resolves the agent through the package (which
    // also enforces the workflow-role gate) and reads the history
    // through the per-user key list — no new backend route.
    const pkg = await onboarding.getOnboardingPackage(db, { projectId: project.id, role: 'engineer' });
    assert.equal(pkg.ok, true, JSON.stringify(pkg));
    assert.equal(pkg.agent.id, agent.user.id, 'the package names the agent');
    const listed = await auth.listApiKeys(db, pkg.agent.id);
    assert.equal(listed.ok, true, JSON.stringify(listed));
    assert.equal(listed.keys.length, 2, 'history holds both keys');
    const oldKey = listed.keys.find((k) => k.key_prefix === auth.apiKeyPrefix(agent.key));
    const newKey = listed.keys.find((k) => k.key_prefix === rotated.key.key_prefix);
    assert.ok(oldKey, 'the old key is in the history');
    assert.ok(oldKey.revoked_at, 'the old key shows as revoked in the history');
    assert.ok(newKey, 'the new key is in the history');
    assert.equal(newKey.revoked_at, null, 'the new key shows as active');
    assert.equal(pkg.key.key_prefix, rotated.key.key_prefix, 'the package masks the fresh key');
  });

  await ok('the dedicated key page rotates the key with confirmation and shows the new key once with copy', () => {
    const page = readSrc('AgentKeyPage.tsx');
    const apiSrc = readSrc('api.ts');
    // The client call hits the rotate endpoint.
    assert.match(apiSrc, /rotateOnboardingKey: \(projectId: string, role: string/, 'api exposes rotateOnboardingKey');
    assert.match(apiSrc, /onboarding\/\$\{encodeURIComponent\(role\)\}\/rotate-key/, 'the client call hits the rotate-key endpoint');
    // The page resolves the agent through the package (which
    // enforces the workflow-role gate) and reads the history
    // through the per-user key list — no new backend route.
    // Ticket 876916d0: both calls carry the addressed workflow
    // explicitly, so a shared role can never resolve to the wrong
    // workflow's slot agent.
    assert.match(page, /api\.getOnboardingPackage\(projectId, role, addressed \|\| undefined\)/, 'the page resolves the agent through the package, workflow addressed');
    assert.match(page, /api\.adminListApiKeys\(/, 'the page reads the key list for history');
    assert.match(page, /api\.rotateOnboardingKey\(projectId, role, addressedWorkflowId \|\| undefined\)/, 'the page calls the rotate endpoint with the same workflow');
    // Two-step confirmation: the first click only arms it, and the
    // warning names the consequence (the old key stops working).
    assert.match(page, /Confirm rotate/, 'rotation asks for confirmation');
    assert.match(page, /invalidates the old key immediately/, 'the confirmation names the consequence');
    // One-time display: the fresh key is shown in its own panel
    // with its own copy button, and it closes only when the admin
    // confirms it is saved (D2 pattern — see the test below).
    assert.match(page, /rotatedKey/, 'the page holds the one-time key in state');
    assert.match(page, /Copy key/, 'the fresh key has its own copy button');
    assert.match(page, /New key — shown only once/, 'the display says the key is shown once');
    // History: every key, newest first, with revoked state.
    assert.match(page, /Issuance history/, 'the page shows the issuance history');
    assert.match(page, /Revoked/, 'revoked keys are marked in the history');
    // Ticket 46af7899: the history names the issuing admin, and a
    // key with no issuer (old rows, deleted admin) reads "unknown".
    assert.match(page, /Issued by/, 'the history names the issuing admin');
    assert.match(page, /created_by_name/, 'the issuer name comes from the key list');
    assert.match(page, /'unknown'/, 'no issuer reads unknown, not blank');
    // Back to the onboarding tab.
    assert.match(page, /Back to onboarding/, 'the page links back to onboarding');
  });

  await ok('the key page one-time display follows the AdminApiKeys pattern: confirm to close, warn on leaving', () => {
    const page = readSrc('AgentKeyPage.tsx');
    // D2 pattern: the fresh key closes only by confirming it is
    // saved — the Reviewer ruled D2 governs over D3's looser
    // "same one-time display" wording.
    assert.match(page, /New key — shown only once/, 'the one-time panel names itself');
    assert.match(page, /I have saved this key/, 'the panel closes by confirming the key is saved');
    assert.match(page, /disabled=\{!keyCopied\}/, 'confirm is disabled until the key is copied');
    assert.match(page, /The Copy button enables/, 'the panel explains copy enables confirm');
    assert.match(page, /function handleSavedKey/, 'saved confirmation exists');
    // Copied latches until saved: no timer resets it, or the
    // confirm would re-disable itself.
    assert.doesNotMatch(page, /keyCopyTimer/, 'no copy timer to re-disable the confirm');
    assert.doesNotMatch(page, /setTimeout/, 'nothing resets the copied flag');
    // Leaving with an unsaved key warns instead of silently
    // discarding it.
    assert.match(page, /You have not saved the new key yet/, 'the leave warning names the unsaved key');
    assert.match(page, /Stay and copy it/, 'staying keeps the key on screen');
    assert.match(page, /Leave without saving/, 'leaving without saving is an explicit choice');
    // Back is intercepted while a key is unsaved; it never calls
    // onBack directly.
    assert.doesNotMatch(page, /onClick=\{onBack\}/, 'Back never navigates directly');
    assert.match(page, /function handleBack/, 'Back goes through the leave check');
    assert.match(page, /hasUnsavedKey/, 'the leave check reads the unsaved state');
    // Rotating is disabled while a key is unsaved, so a second
    // rotation cannot silently lose it.
    assert.match(page, /disabled=\{rotating \|\| loading \|\| rotatedKey !== null\}/, 'Rotate is disabled while a key is unsaved');
    // The silent clear is gone: the one-time key is only cleared
    // by the four deliberate sites — the mount reset in loadPage,
    // the rotation-failure path, "I have saved this key", and
    // "Leave without saving". A fifth clear would be a silent loss
    // coming back.
    const clears = (page.match(/setRotatedKey\(null\)/g) || []).length;
    assert.equal(clears, 4, `expected 4 setRotatedKey(null) calls, found ${clears}`);
  });

  await ok('the onboarding view shows no key material and links to the dedicated key page', () => {
    const panel = readSrc('OnboardingPanel.tsx');
    // No key UI left in the onboarding view: no rotate action, no
    // one-time key state, no masked key display.
    assert.doesNotMatch(panel, /Rotate key/, 'no rotate action in the onboarding view');
    assert.doesNotMatch(panel, /rotatedKey/, 'no one-time key state in the onboarding view');
    assert.doesNotMatch(panel, /pkg\.key/, 'the onboarding view never reads the package key');
    assert.doesNotMatch(panel, /masked/, 'no masked key display in the onboarding view');
    // Instead it links to the dedicated key page.
    assert.match(panel, /Manage API keys/, 'the onboarding view links to the key page');
    assert.match(panel, /viewToHash\(\s*'admin-onboarding-keys'/, 'the link goes to the key page route');
    // Ticket 876916d0: the currently selected workflow rides in the
    // hash, so the key page addresses that workflow's exact slot.
    assert.match(panel, /workflowId \? `\$\{projectId\}\/\$\{workflowId\}\/\$\{role\}`/, 'the link carries the selected workflow');
  });

  await ok('the key page route round-trips through the hash', () => {
    const { viewToHash, hashToView } = require('../src/viewHash.ts');
    assert.equal(viewToHash('admin-onboarding-keys', 'pid-1/engineer'), '#/admin/onboarding/keys/pid-1/engineer');
    assert.deepEqual(hashToView('#/admin/onboarding/keys/pid-1/engineer'), { view: 'admin-onboarding-keys', selectedId: 'pid-1/engineer' });
    assert.equal(viewToHash('admin-onboarding-keys', 'pid-1/engineer'), '#/admin/onboarding/keys/pid-1/engineer');
    // Ticket 876916d0: the workflow-carrying form round-trips too,
    // landing on the exact slot.
    assert.equal(
      viewToHash('admin-onboarding-keys', 'pid-1/wf-topic/pm'),
      '#/admin/onboarding/keys/pid-1/wf-topic/pm'
    );
    assert.deepEqual(hashToView('#/admin/onboarding/keys/pid-1/wf-topic/pm'), {
      view: 'admin-onboarding-keys',
      selectedId: 'pid-1/wf-topic/pm',
    });
    // Without the required parts it is not a key page.
    assert.equal(viewToHash('admin-onboarding-keys'), '#/admin/onboarding');
    assert.equal(hashToView('#/admin/onboarding/keys/pid-1'), null);
    assert.equal(hashToView('#/admin/onboarding/keys'), null);
    // Six segments is the workflow form; seven is not a key page.
    assert.equal(hashToView('#/admin/onboarding/keys/pid-1/wf-topic/pm/extra'), null);
  });

  await ok('App renders the key page for the key-page view', () => {
    const app = readSrc('App.tsx');
    assert.match(app, /import AgentKeyPage from '\.\/AgentKeyPage'/, 'App imports the key page');
    assert.match(app, /mainView === 'admin-onboarding-keys'/, 'App renders the key page for its view');
    assert.match(app, /keyPageTarget\(mainView, selectedId\)/, 'App parses the project and role from the hash');
    // Ticket 876916d0: App hands the hash workflow to the page and
    // rewrites the hash when the page switches workflow.
    assert.match(app, /workflowId=\{keyTarget\.workflowId\}/, 'App passes the hash workflow to the key page');
    assert.match(app, /onSelectWorkflow=/, 'App rewrites the target on workflow switch');
    assert.match(app, /onBack=\{\(\) => setMainView\('admin-onboarding'\)\}/, 'the key page links back to onboarding');
  });

  await ok('the key page requires an explicit workflow for a shared role (ticket 876916d0)', () => {
    const page = readSrc('AgentKeyPage.tsx');
    // Carriers are derived from the included workflows carrying the
    // role; more than one with no workflow named means the selector
    // decides — the load returns before any package call, so no key
    // status is shown and nothing can rotate until chosen.
    assert.match(page, /includedWorkflows\(projectId, projects, workflows\)/, 'carriers come from the included workflows');
    assert.match(page, /needsWorkflowChoice/, 'the shared-without-selection state exists');
    const gateAt = page.indexOf('if (!workflowId && carrying.length > 1)');
    const packageAt = page.indexOf('api.getOnboardingPackage(');
    assert.ok(gateAt !== -1 && packageAt !== -1 && gateAt < packageAt, 'the choice gate runs before the package load');
    assert.match(page, /Select a workflow…/, 'the selector asks for a choice');
    assert.match(page, /nothing is shown or rotated until you choose/, 'the page says why it waits');
    // The selector only appears for a shared role — unique-carrier
    // and single-workflow pages render as before, no selector noise.
    assert.match(page, /carriers\.length > 1 && \(/, 'selector renders only when the role is shared');
    // The addressed workflow and agent are named prominently before
    // any rotate.
    assert.match(page, /Workflow: <strong>\{pkg\.workflow_name\}<\/strong>/, 'the workflow is named');
    assert.match(page, /agent: <strong>\{pkg\.agent\.username\}<\/strong>/, 'the agent username is named');
    // Switching workflow is a fresh target: the load depends on the
    // workflow and clears package, keys, confirm and copy state; an
    // unsaved shown-once key warns before the switch completes.
    assert.match(page, /\[projectId, workflowId, role\]/, 'the load re-runs per workflow');
    assert.match(page, /function handleSelectWorkflow/, 'switching goes through the guard');
    assert.match(page, /setPendingWorkflowId\(nextWorkflowId\)/, 'an unsaved key parks the switch behind the warning');
    assert.match(page, /onSelectWorkflow\(target\)/, 'discarding completes the parked switch');
  });

  await ok('the key page remounts per target so stale load/rotate responses cannot land (ticket 876916d0)', () => {
    const app = readSrc('App.tsx');
    const page = readSrc('AgentKeyPage.tsx');
    // The selector is disabled during a load/rotate, but Back/Forward
    // or a manual hash edit can still switch target mid-flight. App
    // keys the page by the packed target, so a switch remounts it and
    // the older load/rotate resolving last is discarded with the old
    // instance instead of overwriting the new target's package, keys,
    // addressed workflow, or shown-once key.
    assert.match(
      app,
      /<AgentKeyPage\s+key=\{selectedId\}/,
      'App remounts the key page per packed target'
    );
    // Shown-once protection does not regress: the selector switch and
    // Back still warn on an unsaved key before the target changes, so
    // the remount only happens after the admin discards or saves it.
    assert.match(page, /if \(hasUnsavedKey\) \{\s+setPendingWorkflowId\(nextWorkflowId\);/, 'a selector switch with an unsaved key warns first');
    assert.match(page, /function handleBack\(\) \{\s+if \(hasUnsavedKey\) \{/, 'Back with an unsaved key warns first');
  });

  await ok('computePackageVersion is stable for identical inputs and changes when any input changes', async () => {
    const definition = {
      states: sm.BUILTIN_STATES,
      transitions: sm.BUILTIN_DEFINITION.transitions,
      roles: workflows.BUILTIN_WORKFLOW_ROLES,
    };
    const project = { id: 'proj-1', name: 'Acme Support', type: 'external' };
    const v1 = onboarding.computePackageVersion({ definition, project });
    assert.match(v1, /^[0-9a-f]{12}$/, 'version is 12 hex chars');
    assert.equal(onboarding.computePackageVersion({ definition, project }), v1, 'identical inputs hash identically');
    // Key order in the stored definition must not matter: a row
    // serialized in a different order hashes the same.
    const reordered = { roles: definition.roles, transitions: definition.transitions, states: definition.states };
    assert.equal(onboarding.computePackageVersion({ definition: reordered, project }), v1, 'key order does not change the hash');
    const otherStates = { ...definition, states: [...definition.states, { code: 'extra', label: 'Extra' }] };
    assert.notEqual(onboarding.computePackageVersion({ definition: otherStates, project }), v1, 'a state change changes the version');
    const otherTransitions = {
      ...definition,
      transitions: [...definition.transitions, { from: 'in_dev', to: 'pending_review', role: 'engineer', kind: 'forward' }],
    };
    assert.notEqual(onboarding.computePackageVersion({ definition: otherTransitions, project }), v1, 'a transition change changes the version');
    const otherRoles = {
      ...definition,
      roles: { ...definition.roles, in_dev: { role: 'reviewer', responsibilities: 'Review it.' } },
    };
    assert.notEqual(onboarding.computePackageVersion({ definition: otherRoles, project }), v1, 'a responsibilities change changes the version');
    assert.notEqual(onboarding.computePackageVersion({ definition, project: { ...project, name: 'Other' } }), v1, 'a project rename changes the version');
    assert.notEqual(onboarding.computePackageVersion({ definition, project: { ...project, type: 'internal' } }), v1, 'a project type change changes the version');
    assert.notEqual(
      onboarding.computePackageVersion({ definition, project, rules: { work_mode: [], standing: [] } }),
      v1,
      'a rules change changes the version'
    );
  });

  await ok('the document, the bundle and the package carry the same version', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    const flow = db.seedGlobalWorkflow();
    project.workflow_id = flow.id;
    const agent = await auth.createAgent(db, {
      username: 'acme-support-engineer', displayName: 'Acme Support Engineer', role: 'engineer', projectId: project.id,
    });
    assert.equal(agent.ok, true, JSON.stringify(agent));
    const doc = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'engineer' });
    assert.equal(doc.ok, true, JSON.stringify(doc));
    assert.match(doc.version, /^[0-9a-f]{12}$/);
    assert.equal(doc.document.version, doc.version);
    assert.ok(doc.document.markdown.includes(`**Version:** ${doc.version}`));
    const bundle = await onboarding.buildProjectPromptBundle(db, { projectId: project.id, baseUrl: 'http://localhost:3000' });
    assert.equal(bundle.ok, true, JSON.stringify(bundle));
    assert.equal(bundle.version, doc.version, 'same inputs, same version');
    assert.equal(bundle.bundle.version, doc.version);
    assert.ok(bundle.bundle.markdown.includes(`**Version:** ${doc.version}`));
    const pkg = await onboarding.getOnboardingPackage(db, { projectId: project.id, role: 'engineer' });
    assert.equal(pkg.ok, true, JSON.stringify(pkg));
    assert.equal(pkg.version, doc.version);
    assert.equal(pkg.prompt_bundle.version, doc.version);
    const current = await onboarding.computeOnboardingVersion(db, project.id);
    assert.equal(current.ok, true, JSON.stringify(current));
    assert.equal(current.version, doc.version);
  });

  await ok('a workflow edit changes the version on regenerate', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    const created = await workflows.createWorkflow(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Acme flow', projectId: project.id,
      roles: workflows.BUILTIN_WORKFLOW_ROLES,
      states: sm.BUILTIN_STATES,
      transitions: sm.BUILTIN_DEFINITION.transitions,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const setActive = await workflows.setActiveWorkflow(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: project.id, workflowId: created.workflow.id,
    });
    assert.equal(setActive.ok, true, JSON.stringify(setActive));
    const before = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'engineer' });
    assert.equal(before.ok, true, JSON.stringify(before));
    const editedRoles = JSON.parse(JSON.stringify(workflows.BUILTIN_WORKFLOW_ROLES));
    editedRoles.pending_dev.responsibilities = 'UPDATED RESPONSIBILITY: pick up and start.';
    const updated = await workflows.updateWorkflow(db, created.workflow.id, {
      actorId: 'admin-1', actorRoles: ['admin'], roles: editedRoles,
    });
    assert.equal(updated.ok, true, JSON.stringify(updated));
    const after = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'engineer' });
    assert.equal(after.ok, true, JSON.stringify(after));
    assert.notEqual(after.version, before.version, 'the version follows the workflow edit');
    assert.ok(after.document.markdown.includes('UPDATED RESPONSIBILITY: pick up and start.'));
  });

  await ok('checkOnboardingVersion: a stale reported version is 403 with the current version', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    const flow = db.seedGlobalWorkflow();
    project.workflow_id = flow.id;
    const agent = await auth.createAgent(db, {
      username: 'acme-support-engineer', displayName: 'Acme Support Engineer', role: 'engineer', projectId: project.id,
    });
    assert.equal(agent.ok, true, JSON.stringify(agent));
    const current = await onboarding.computeOnboardingVersion(db, project.id);
    assert.equal(current.ok, true, JSON.stringify(current));
    const res = await onboarding.checkOnboardingVersion(db, {
      projectId: project.id, userId: agent.user.id, role: 'engineer', reportedVersion: 'deadbeef0000',
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 403);
    assert.equal(res.error, 'onboarding_stale');
    assert.equal(res.current_version, current.version);
    assert.ok(res.message.includes(current.version), 'the agent is told the current version to fetch');
    assert.equal(db.syncRows.length, 0, 'a rejected check writes no row');
  });

  await ok('checkOnboardingVersion: a matching reported version proceeds and records the sync row', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    const flow = db.seedGlobalWorkflow();
    project.workflow_id = flow.id;
    const agent = await auth.createAgent(db, {
      username: 'acme-support-engineer', displayName: 'Acme Support Engineer', role: 'engineer', projectId: project.id,
    });
    assert.equal(agent.ok, true, JSON.stringify(agent));
    const current = await onboarding.computeOnboardingVersion(db, project.id);
    const res = await onboarding.checkOnboardingVersion(db, {
      projectId: project.id, userId: agent.user.id, role: 'engineer', reportedVersion: current.version,
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    const row = await onboarding.getSyncRow(db, { projectId: project.id, userId: agent.user.id, role: 'engineer' });
    assert.ok(row, 'the sync row is recorded');
    assert.equal(row.synced_version, current.version);
    assert.ok(row.synced_at, 'synced_at is set');
  });

  await ok('checkOnboardingVersion: no version and no row is grandfathered and writes nothing', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    const flow = db.seedGlobalWorkflow();
    project.workflow_id = flow.id;
    const agent = await auth.createAgent(db, {
      username: 'acme-support-engineer', displayName: 'Acme Support Engineer', role: 'engineer', projectId: project.id,
    });
    assert.equal(agent.ok, true, JSON.stringify(agent));
    const res = await onboarding.checkOnboardingVersion(db, {
      projectId: project.id, userId: agent.user.id, role: 'engineer',
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(db.syncRows.length, 0, 'grandfathered: the agent has not read a version, so none is written');
  });

  await ok('checkOnboardingVersion: a stored stale version blocks until the agent re-syncs', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    const flow = db.seedGlobalWorkflow();
    project.workflow_id = flow.id;
    const agent = await auth.createAgent(db, {
      username: 'acme-support-engineer', displayName: 'Acme Support Engineer', role: 'engineer', projectId: project.id,
    });
    assert.equal(agent.ok, true, JSON.stringify(agent));
    const current = await onboarding.computeOnboardingVersion(db, project.id);
    // The agent synced an old version before a workflow change.
    await onboarding.recordSyncVersion(db, {
      projectId: project.id, userId: agent.user.id, role: 'engineer', version: 'deadbeef0000',
    });
    const blocked = await onboarding.checkOnboardingVersion(db, {
      projectId: project.id, userId: agent.user.id, role: 'engineer',
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error, 'onboarding_stale');
    assert.equal(blocked.current_version, current.version);
    // Re-syncing (reporting the current version) unblocks it and
    // updates the stored row.
    const unblocked = await onboarding.checkOnboardingVersion(db, {
      projectId: project.id, userId: agent.user.id, role: 'engineer', reportedVersion: current.version,
    });
    assert.equal(unblocked.ok, true, JSON.stringify(unblocked));
    const row = await onboarding.getSyncRow(db, { projectId: project.id, userId: agent.user.id, role: 'engineer' });
    assert.equal(row.synced_version, current.version);
  });

  await ok('recordTransitionVersion records a matching version and ignores a stale one', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    const flow = db.seedGlobalWorkflow();
    project.workflow_id = flow.id;
    const agent = await auth.createAgent(db, {
      username: 'acme-support-engineer', displayName: 'Acme Support Engineer', role: 'engineer', projectId: project.id,
    });
    assert.equal(agent.ok, true, JSON.stringify(agent));
    const current = await onboarding.computeOnboardingVersion(db, project.id);
    // A stale version on a transition is ignored, never blocks, never writes.
    await onboarding.recordTransitionVersion(db, {
      projectId: project.id, userId: agent.user.id, role: 'engineer', reportedVersion: 'deadbeef0000',
    });
    assert.equal(db.syncRows.length, 0);
    // A current version is recorded.
    await onboarding.recordTransitionVersion(db, {
      projectId: project.id, userId: agent.user.id, role: 'engineer', reportedVersion: current.version,
    });
    const row = await onboarding.getSyncRow(db, { projectId: project.id, userId: agent.user.id, role: 'engineer' });
    assert.ok(row);
    assert.equal(row.synced_version, current.version);
    // No version at all is a no-op.
    await onboarding.recordTransitionVersion(db, {
      projectId: project.id, userId: agent.user.id, role: 'engineer',
    });
    assert.equal(db.syncRows.length, 1);
  });

  // One-agent mode (ticket 20559c3f, D4/D4b): the project carries
  // onboarding_mode (migration 030, default 'platform'); the
  // document, the bundle and the package carry the mode, and the
  // one-agent versions are the full platform content plus the flow
  // section, with only the key-source sentences substituted.
  await ok('the package carries the onboarding mode, defaulting to platform', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    const flow = db.seedGlobalWorkflow();
    project.workflow_id = flow.id;
    const agent = await auth.createAgent(db, {
      username: 'acme-support-engineer', displayName: 'Acme Support Engineer', role: 'engineer', projectId: project.id,
    });
    assert.equal(agent.ok, true, JSON.stringify(agent));
    // A row with no mode column value reads as 'platform'.
    assert.equal(project.onboarding_mode, undefined);
    const pkg = await onboarding.getOnboardingPackage(db, { projectId: project.id, role: 'engineer' });
    assert.equal(pkg.ok, true, JSON.stringify(pkg));
    assert.equal(pkg.mode, 'platform');
    const doc = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'engineer' });
    assert.equal(doc.mode, 'platform');
    const bundle = await onboarding.buildProjectPromptBundle(db, { projectId: project.id });
    assert.equal(bundle.mode, 'platform');
    // An unknown value is also 'platform', never an error.
    project.onboarding_mode = 'bogus';
    const bogus = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'engineer' });
    assert.equal(bogus.mode, 'platform');
    assert.ok(!bogus.document.markdown.includes('One-agent mode'));
    // 'one-agent' carries through the document, the bundle and the package.
    project.onboarding_mode = 'one-agent';
    const oneAgentDoc = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'engineer' });
    assert.equal(oneAgentDoc.mode, 'one-agent');
    const oneAgentBundle = await onboarding.buildProjectPromptBundle(db, { projectId: project.id });
    assert.equal(oneAgentBundle.mode, 'one-agent');
    const oneAgentPkg = await onboarding.getOnboardingPackage(db, { projectId: project.id, role: 'engineer' });
    assert.equal(oneAgentPkg.mode, 'one-agent');
  });

  await ok('the platform document and bundle are unchanged by the mode column', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    const flow = db.seedGlobalWorkflow();
    project.workflow_id = flow.id;
    // Generated-at differs per call; the version does not (the
    // fingerprint is mode-agnostic). Normalize the timestamp line
    // so the comparison is about content.
    const norm = (md) => md.replace(/^- \*\*Generated:\*\* .*$/m, '- **Generated:** X');
    const doc1 = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'engineer' });
    const bundle1 = await onboarding.buildProjectPromptBundle(db, { projectId: project.id });
    assert.ok(doc1.document.markdown.includes('**Flow:** Default'));
    assert.ok(!doc1.document.markdown.includes('One-agent mode'));
    assert.ok(bundle1.bundle.markdown.includes('Your API key was handed to you with this package — it was shown once when the project was created'));
    assert.ok(bundle1.bundle.markdown.includes('Your role agent account and your API key are in the handoff that came with this bundle.'));
    assert.ok(!bundle1.bundle.markdown.includes('Dylan will provide your API key in this chatroom'));
    // Flip to one-agent and back: the platform output is identical.
    project.onboarding_mode = 'one-agent';
    await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'engineer' });
    project.onboarding_mode = 'platform';
    const doc2 = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'engineer' });
    const bundle2 = await onboarding.buildProjectPromptBundle(db, { projectId: project.id });
    assert.equal(norm(doc2.document.markdown), norm(doc1.document.markdown), 'platform doc is stable across a mode round-trip');
    assert.equal(norm(bundle2.bundle.markdown), norm(bundle1.bundle.markdown), 'platform bundle is stable across a mode round-trip');
    assert.equal(doc2.version, doc1.version, 'the version is mode-agnostic');
    assert.equal(bundle2.version, bundle1.version);
  });

  await ok('the one-agent document carries the full content plus the flow section (D4b)', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    project.onboarding_mode = 'one-agent';
    const flow = db.seedGlobalWorkflow();
    project.workflow_id = flow.id;
    // Build the platform reference by flipping the mode on the same
    // project: same live inputs, so the comparison is exact.
    project.onboarding_mode = 'platform';
    const platform = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'engineer' });
    const platformBundle = await onboarding.buildProjectPromptBundle(db, { projectId: project.id });
    project.onboarding_mode = 'one-agent';
    const oneAgent = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'engineer' });
    const oneAgentBundle = await onboarding.buildProjectPromptBundle(db, { projectId: project.id });
    assert.equal(oneAgent.mode, 'one-agent');
    const norm = (md) => md.replace(/^- \*\*Generated:\*\* .*$/m, '- **Generated:** X');
    const platformMd = norm(platform.document.markdown);
    const oneAgentMd = norm(oneAgent.document.markdown);
    // The flow section is ADDITIVE: the one-agent document starts
    // with the whole platform document, nothing removed.
    assert.ok(oneAgentMd.startsWith(platformMd), 'one-agent doc contains the full platform doc');
    assert.ok(oneAgentMd.includes('## One-agent mode (split chatrooms)'), 'the flow section appears');
    // Every platform section header and responsibility is present.
    for (const header of ['# Onboarding — Engineer · Acme Support', '## Your work mode', '## What you own in this flow', '## How to reach the team']) {
      assert.ok(oneAgentMd.includes(header), `one-agent doc keeps ${header}`);
    }
    assert.ok(oneAgentMd.includes('**Pending dev** — Pick up the ticket and start development.'));
    assert.ok(oneAgentMd.includes('**In dev** — Implement the plan, then hand it over for review with a handoff note.'));
    // The flow spells out the handoff end to end, with the strict
    // key handling rules (D3) and the rotation pointer (D4).
    assert.ok(oneAgentMd.includes('Dylan announces in the main chat'));
    assert.ok(oneAgentMd.includes('Take the key from that ONE message only'));
    assert.ok(oneAgentMd.includes('Never repeat, quote, echo, or log the key anywhere else'));
    assert.ok(oneAgentMd.includes('GET /api/auth/me'));
    assert.ok(oneAgentMd.includes('key installed and verified'));
    assert.ok(oneAgentMd.includes('dedicated API key page'));
    assert.ok(!oneAgentMd.includes('rl_'), 'the one-agent document never contains a token');
    // The bundle: every platform section is present in both modes.
    const platformBundleMd = norm(platformBundle.bundle.markdown);
    const oneAgentBundleMd = norm(oneAgentBundle.bundle.markdown);
    for (const header of ['# Project prompt — Acme Support', '## Project', '## Workflow: Default', '## Standing operating rules', '## Connecting to the platform', '## Your assignment', '### Engineer', '### Transitions']) {
      assert.ok(oneAgentBundleMd.includes(header), `one-agent bundle keeps ${header}`);
    }
    assert.ok(oneAgentBundleMd.includes('**Pending dev** — Pick up the ticket and start development.'));
    assert.ok(oneAgentBundleMd.includes('The PM checks the queues hourly and notifies the responsible role chat when a ticket needs that role'), 'one-agent bundle keeps the standing rules');
    assert.ok(!oneAgentBundleMd.includes('every 5 minutes'), 'the one-agent bundle carries no stale five-minute wording');
    // The ONLY substitutions are the key-source sentences.
    assert.ok(!oneAgentBundleMd.includes('Your API key was handed to you with this package'));
    assert.ok(!oneAgentBundleMd.includes('it was shown once when the project was created'));
    assert.ok(!oneAgentBundleMd.includes('Your role agent account and your API key are in the handoff that came with this bundle.'));
    assert.ok(oneAgentBundleMd.includes('Dylan will provide your API key in this chatroom; store it in your key file only, never in chat logs'));
    assert.ok(oneAgentBundleMd.includes('Your role agent account was pre-provisioned for this project; Dylan will provide your API key in this chatroom.'));
    assert.ok(oneAgentBundleMd.includes('send it in the `X-API-Key` header on every request'), 'the auth instruction is identical');
    assert.ok(!oneAgentBundleMd.includes('rl_'), 'the one-agent bundle never contains a token');
    assert.ok(!platformBundleMd.includes('Dylan will provide your API key in this chatroom'));
    // The version is the same in both modes.
    assert.equal(oneAgent.version, platform.version);
    assert.equal(oneAgentBundle.version, platformBundle.version);
  });

  await ok('the workflow-role gate applies identically in one-agent mode', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    project.onboarding_mode = 'one-agent';
    const narrow = db.seedProductDesignWorkflow();
    project.workflow_id = narrow.id;
    // 'engineer' owns no state in the Product Design flow: 404 in
    // one-agent mode, exactly as in platform mode (ticket 8594dd73).
    const blocked = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'engineer' });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 404);
    assert.equal(blocked.error, 'agent_not_found');
    project.onboarding_mode = 'platform';
    const blockedPlatform = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'engineer' });
    assert.equal(blockedPlatform.ok, false);
    assert.equal(blockedPlatform.status, 404);
    // A role in the flow is served in one-agent mode too.
    project.onboarding_mode = 'one-agent';
    const served = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'ui_ux' });
    assert.equal(served.ok, true, JSON.stringify(served));
    assert.ok(served.document.markdown.includes('## One-agent mode (split chatrooms)'));
  });

  // "How agents communicate" (ticket 38a0ed30): the document gains
  // a section whose first half is the role's next step, computed
  // from the LIVE workflow, and whose second half is the static
  // mechanism text from COMMUNICATION_RULES. The bundle gains the
  // static half only. The twelve-hour sync rule is referenced by
  // name, not restated.
  const TWELVE_HOUR_TEXT = 'Re-read your onboarding package every 12 hours: the rules and the workflow can change, and the live document is always current.';
  const sectionOf = (md) => {
    const start = md.indexOf('## How agents communicate');
    assert.ok(start !== -1, 'the communication section must exist');
    const next = md.indexOf('\n## ', start + 1);
    return next === -1 ? md.slice(start) : md.slice(start, next);
  };

  await ok('the document carries a How agents communicate section with the live next step (ticket 38a0ed30)', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    const flow = db.seedGlobalWorkflow();
    project.workflow_id = flow.id;
    const doc = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'engineer' });
    assert.equal(doc.ok, true, JSON.stringify(doc));
    const md = doc.document.markdown;
    // Order: after "What you own", before "How to reach the team".
    const comm = md.indexOf('## How agents communicate');
    assert.ok(comm > md.indexOf('## What you own in this flow'), 'the section follows What you own');
    assert.ok(comm < md.indexOf('## How to reach the team'), 'the section precedes How to reach the team');
    // The dynamic next step, computed from the live workflow: the
    // engineer's three moves, with the handoff / reason flags.
    assert.ok(md.includes('- **Pending dev** → **In dev** — Engineer (pickup)'), 'pickup step');
    assert.ok(md.includes('- **In dev** → **Pending review** — Reviewer (forward); requires a handoff note'), 'forward step with handoff');
    assert.ok(md.includes('- **In dev** → **Needs clarification** — PM (clarify); requires a reason'), 'clarify step with reason');
    assert.ok(md.includes('Your next step, from the states you own in this flow:'), 'the next-step intro');
    // The static half, in order: handoffs, PM routing, who to ask,
    // duty chats, sync reference.
    const section = sectionOf(md);
    const handoffs = section.indexOf('Work passes between roles through ticket states');
    const routing = section.indexOf('The PM checks the queues hourly');
    const ask = section.indexOf('If you are stuck, ask the PM in the project chatroom');
    const chats = section.indexOf('One chatroom per role agent');
    const sync = section.indexOf('the twelve-hour sync rule in the standing rules');
    assert.ok(handoffs !== -1 && routing !== -1 && ask !== -1 && chats !== -1 && sync !== -1, 'all five static bullets present');
    assert.ok(handoffs < routing && routing < ask && ask < chats && chats < sync, 'static bullets in order');
    assert.ok(section.indexOf('Your next step') < handoffs, 'the next step comes before the static bullets');
    // The twelve-hour sync rule is referenced, not duplicated: the
    // document carries no standing rules, so the full sentence must
    // not appear anywhere in it.
    assert.ok(md.includes('twelve-hour sync rule'), 'the rule is named');
    assert.ok(!md.includes(TWELVE_HOUR_TEXT), 'the full rule text is not duplicated in the document');
  });

  await ok('the next step differs by role and follows a custom workflow (ticket 38a0ed30)', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    const flow = db.seedGlobalWorkflow();
    project.workflow_id = flow.id;
    // The PM owns the two clarification states, not the requirement
    // (the Leader takes requirement → decomposing): its next steps
    // are the two clarifications back to the flow.
    const pm = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'pm' });
    assert.equal(pm.ok, true, JSON.stringify(pm));
    assert.ok(pm.document.markdown.includes('- **Needs clarification** → **Decomposing** — Leader (clarify); requires a reason'));
    assert.ok(pm.document.markdown.includes('- **Needs acceptance clarification** → **In test** — Tester (clarify); requires a reason'));
    assert.ok(!pm.document.markdown.includes('**Pending review** →'), 'the PM doc has no reviewer step');
    // The deployer ends at a terminal state: the step says so.
    const deployer = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'deployer' });
    assert.equal(deployer.ok, true, JSON.stringify(deployer));
    assert.ok(deployer.document.markdown.includes('- **Deploying** → **Delivered** — terminal, no further action.'));
    assert.ok(deployer.document.markdown.includes('- **Deploying** → **In test** — Tester (return); requires a reason'));
    // A custom workflow with different roles renders its own next
    // steps: a planner hands a draft to a worker, the worker
    // finishes it (terminal).
    const custom = db.seedWorkflow({
      id: 'test-workflow-trio',
      name: 'Trio',
      roles: {
        draft: { role: 'planner', responsibilities: 'Draft it.' },
        review: { role: 'worker', responsibilities: 'Work it.' },
        done: { role: null, responsibilities: 'Done.' },
      },
      states: [
        { code: 'draft', label: 'Draft', is_start: true, is_terminal: false },
        { code: 'review', label: 'Review', is_start: false, is_terminal: false },
        { code: 'done', label: 'Done', is_start: false, is_terminal: true },
      ],
      transitions: [
        { from: 'draft', to: 'review', role: 'planner', kind: 'forward', requiresHandoff: true, requiresReason: false },
        { from: 'review', to: 'done', role: 'worker', kind: 'forward', requiresHandoff: false, requiresReason: false },
      ],
    });
    project.workflow_id = custom.id;
    const planner = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'planner' });
    assert.equal(planner.ok, true, JSON.stringify(planner));
    assert.ok(planner.document.markdown.includes('- **Draft** → **Review** — Worker (forward); requires a handoff note'));
    assert.ok(!planner.document.markdown.includes('Reviewer'), 'no built-in role leaks into the custom doc');
    const worker = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'worker' });
    assert.equal(worker.ok, true, JSON.stringify(worker));
    assert.ok(worker.document.markdown.includes('- **Review** → **Done** — terminal, no further action.'));
  });

  await ok('a workflow edit changes the next step on regenerate (ticket 38a0ed30)', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    const created = await workflows.createWorkflow(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Acme flow', projectId: project.id,
      roles: workflows.BUILTIN_WORKFLOW_ROLES,
      states: sm.BUILTIN_STATES,
      transitions: sm.BUILTIN_DEFINITION.transitions,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const setActive = await workflows.setActiveWorkflow(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: project.id, workflowId: created.workflow.id,
    });
    assert.equal(setActive.ok, true, JSON.stringify(setActive));
    const before = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'engineer' });
    assert.equal(before.ok, true, JSON.stringify(before));
    assert.ok(before.document.markdown.includes('- **In dev** → **Pending review** — Reviewer (forward); requires a handoff note'));
    // Reassign In dev to the reviewer: the engineer's next step
    // loses the handover, the reviewer's gains it.
    const editedRoles = JSON.parse(JSON.stringify(workflows.BUILTIN_WORKFLOW_ROLES));
    editedRoles.in_dev.role = 'reviewer';
    const updated = await workflows.updateWorkflow(db, created.workflow.id, {
      actorId: 'admin-1', actorRoles: ['admin'], roles: editedRoles,
    });
    assert.equal(updated.ok, true, JSON.stringify(updated));
    const engineerAfter = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'engineer' });
    assert.equal(engineerAfter.ok, true, JSON.stringify(engineerAfter));
    // The pickup step is still there, but the destination owner
    // changed: the ticket now lands in a reviewer-owned state.
    assert.ok(engineerAfter.document.markdown.includes('- **Pending dev** → **In dev** — Reviewer (pickup)'));
    assert.ok(!engineerAfter.document.markdown.includes('- **In dev** → **Pending review**'), 'the engineer no longer hands In dev over');
    const reviewerAfter = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'reviewer' });
    assert.equal(reviewerAfter.ok, true, JSON.stringify(reviewerAfter));
    assert.ok(reviewerAfter.document.markdown.includes('- **In dev** → **Pending review** — Reviewer (forward); requires a handoff note'));
  });

  await ok('the bundle carries the static communication section, without a per-role next step (ticket 38a0ed30)', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    const flow = db.seedGlobalWorkflow();
    project.workflow_id = flow.id;
    const bundle = await onboarding.buildProjectPromptBundle(db, { projectId: project.id, baseUrl: 'http://localhost:3000' });
    assert.equal(bundle.ok, true, JSON.stringify(bundle));
    const md = bundle.bundle.markdown;
    const section = sectionOf(md);
    assert.ok(section.includes('Work passes between roles through ticket states'), 'handoffs bullet');
    assert.ok(section.includes('The PM checks the queues hourly'), 'PM routing bullet');
    assert.ok(section.includes('If you are stuck, ask the PM in the project chatroom'), 'who-to-ask bullet');
    assert.ok(section.includes('One chatroom per role agent'), 'duty-chat bullet');
    assert.ok(section.includes('the twelve-hour sync rule in the standing rules'), 'sync reference bullet');
    assert.ok(!md.includes('Your next step'), 'the bundle carries no per-role next step');
    // The twelve-hour sync rule is referenced, not duplicated, in
    // the section itself — the bundle also carries the full rule in
    // its standing-rules list, so the check is scoped to the section.
    assert.ok(!section.includes(TWELVE_HOUR_TEXT), 'the section does not restate the full rule');
    // The section is identical in both modes: the bundle is the same
    // for every role agent.
    project.onboarding_mode = 'one-agent';
    const oneAgent = await onboarding.buildProjectPromptBundle(db, { projectId: project.id, baseUrl: 'http://localhost:3000' });
    assert.equal(sectionOf(oneAgent.bundle.markdown), section, 'the communication section is mode-identical');
    project.onboarding_mode = 'platform';
    const doc = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'engineer' });
    project.onboarding_mode = 'one-agent';
    const oneAgentDoc = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'engineer' });
    assert.equal(sectionOf(oneAgentDoc.document.markdown), sectionOf(doc.document.markdown), 'the document section is mode-identical');
  });

  await ok('the version follows a communication-rules change (ticket 38a0ed30)', async () => {
    const definition = {
      states: sm.BUILTIN_STATES,
      transitions: sm.BUILTIN_DEFINITION.transitions,
      roles: workflows.BUILTIN_WORKFLOW_ROLES,
    };
    const project = { id: 'proj-1', name: 'Acme Support', type: 'external' };
    const v1 = onboarding.computePackageVersion({ definition, project });
    assert.match(v1, /^[0-9a-f]{12}$/, 'version is 12 hex chars');
    // The default fingerprint includes the communication rules: an
    // override without them hashes differently.
    const { WORK_MODE_RULES, STANDING_RULES } = require('./operatingRules.js');
    assert.notEqual(
      onboarding.computePackageVersion({ definition, project, rules: { work_mode: WORK_MODE_RULES, standing: STANDING_RULES } }),
      v1,
      'rules without the communication set hash differently'
    );
    assert.notEqual(
      onboarding.computePackageVersion({ definition, project, rules: { work_mode: WORK_MODE_RULES, standing: STANDING_RULES, communication: [] } }),
      v1,
      'an emptied communication set changes the version'
    );
    assert.equal(
      onboarding.computePackageVersion({ definition, project, rules: { work_mode: WORK_MODE_RULES, standing: STANDING_RULES, communication: require('./operatingRules.js').COMMUNICATION_RULES } }),
      v1,
      'the same communication rules hash identically'
    );
  });


  // ---- S2 Workspace enforcement (ticket fdc8d948) ----------------
  const s2Actor = ({ userId = 'admin-1', memberOf = [], keyWorkspaceId = null, authType = 'session' } = {}) => ({
    user_id: userId,
    memberships: memberOf.map((id) => ({ workspace_id: id, project_id: 'proj-x', name: 'Default', is_default: true })),
    role_assignments: [],
    key_workspace_id: keyWorkspaceId,
    auth_type: authType,
  });

  await ok('S2: admin package and key rotation require default-Workspace membership; rotated key is scoped', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    const agent = await auth.createAgent(db, {
      username: 'acme-support-engineer', displayName: 'Acme Support Engineer', role: 'engineer', projectId: project.id,
    });
    assert.equal(agent.ok, true, JSON.stringify(agent));
    const workspace = db.workspaces.find((w) => w.project_id === project.id && w.is_default);
    assert.ok(workspace, 'default Workspace exists');
    // Non-member admin: the package (agent + masked key) and
    // rotation answer like a missing Project — no break-glass.
    const outsider = s2Actor({ memberOf: [] });
    const deniedPkg = await onboarding.getOnboardingPackage(db, { projectId: project.id, role: 'engineer', actor: outsider });
    assert.deepEqual([deniedPkg.ok, deniedPkg.status, deniedPkg.error], [false, 404, 'project_not_found']);
    const deniedRotate = await onboarding.rotateOnboardingKey(db, { projectId: project.id, role: 'engineer', actorId: 'admin-1', actor: outsider });
    assert.deepEqual([deniedRotate.ok, deniedRotate.status, deniedRotate.error], [false, 404, 'project_not_found']);
    // Member admin (Dylan's session is in every default Workspace):
    // package reads, rotation works, and the fresh key is scoped to
    // the default Workspace so the agent keeps reaching its data.
    const member = s2Actor({ memberOf: [workspace.id] });
    const pkg = await onboarding.getOnboardingPackage(db, { projectId: project.id, role: 'engineer', actor: member });
    assert.equal(pkg.ok, true, JSON.stringify(pkg));
    const rotated = await onboarding.rotateOnboardingKey(db, { projectId: project.id, role: 'engineer', actorId: agent.user.id, actor: member });
    assert.equal(rotated.ok, true, JSON.stringify(rotated));
    const freshKey = db.apiKeys.find((k) => k.user_id === agent.user.id && !k.revoked_at);
    assert.equal(freshKey.workspace_id, workspace.id, 'rotated key scoped to the default Workspace');
  });

  await ok('S2: own onboarding requires Workspace membership; a key scoped elsewhere is out of scope', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    const agent = await auth.createAgent(db, {
      username: 'acme-support-engineer', displayName: 'Acme Support Engineer', role: 'engineer', projectId: project.id,
    });
    assert.equal(agent.ok, true, JSON.stringify(agent));
    const workspace = db.workspaces.find((w) => w.project_id === project.id && w.is_default);
    const actorUser = db.users.find((u) => u.id === agent.user.id);
    const membership = [{ workspace_id: workspace.id, project_id: project.id, name: 'Default', is_default: true }];
    // Assigned to the Project but member of no Workspace: refused.
    const noMembership = {
      user_id: agent.user.id, memberships: [], role_assignments: [],
      key_workspace_id: null, auth_type: 'session',
    };
    const denied = await onboarding.getOwnOnboardingPackage(db, {
      actor: actorUser, actorContext: noMembership, projectId: project.id, role: 'engineer',
    });
    assert.deepEqual([denied.ok, denied.status, denied.error], [false, 403, 'out_of_scope']);
    // Key scoped to another Workspace: refused even as a member.
    const scopedElsewhere = {
      user_id: agent.user.id, memberships: membership, role_assignments: [],
      key_workspace_id: 'ws-elsewhere', auth_type: 'api_key',
    };
    const deniedScoped = await onboarding.getOwnOnboardingPackage(db, {
      actor: actorUser, actorContext: scopedElsewhere, projectId: project.id, role: 'engineer',
    });
    assert.equal(deniedScoped.status, 403);
    // Duty shape — member, key scoped to the default Workspace: reads.
    const duty = {
      user_id: agent.user.id, memberships: membership, role_assignments: [],
      key_workspace_id: workspace.id, auth_type: 'api_key',
    };
    const own = await onboarding.getOwnOnboardingPackage(db, {
      actor: actorUser, actorContext: duty, projectId: project.id, role: 'engineer',
    });
    assert.equal(own.ok, true, JSON.stringify(own));
  });

  await ok('S2: degraded actor fails the admin onboarding gate closed with 404 — never a 500', async () => {
    const db = new FakeDb();
    const project = db.seedProject('Acme Support', 'external');
    const agent = await auth.createAgent(db, {
      username: 'acme-support-engineer', displayName: 'Acme Support Engineer', role: 'engineer', projectId: project.id,
    });
    assert.equal(agent.ok, true, JSON.stringify(agent));
    // Migration window: Workspace-table queries throw. The admin
    // package and key rotation are not duty paths; they fail
    // closed with the explicit 404 instead of throwing.
    const originalQuery = db.query.bind(db);
    db.query = async (text, params) => {
      if (/FROM workspaces|workspace_members|workspace_role_assignments/.test(text)) {
        throw new Error('relation "workspaces" does not exist');
      }
      return originalQuery(text, params);
    };
    const degraded = {
      user_id: 'admin-1', memberships: [], role_assignments: [],
      key_workspace_id: null, auth_type: 'session', degraded: true,
    };
    const pkg = await onboarding.getOnboardingPackage(db, { projectId: project.id, role: 'engineer', actor: degraded });
    assert.deepEqual([pkg.ok, pkg.status, pkg.error], [false, 404, 'project_not_found']);
    const rotated = await onboarding.rotateOnboardingKey(db, { projectId: project.id, role: 'engineer', actorId: 'admin-1', actor: degraded });
    assert.deepEqual([rotated.ok, rotated.status, rotated.error], [false, 404, 'project_not_found']);
  });


  // ---- S3 multi-workflow onboarding (ticket 0dec4b81) ----
  const s3TopicFlow = {
    roles: {
      scanning: { role: 'worker', responsibilities: 'Scan candidates.' },
      decision: { role: 'pm', responsibilities: 'Decide the topic.' },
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
  const s3ProdFlow = {
    roles: {
      topic_selection: { role: 'pm', responsibilities: 'Confirm the topic.' },
      script: { role: 'engineer', responsibilities: 'Write the script.' },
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
  };
  const s3YouTube = async () => {
    const db = new FakeDb();
    const project = db.seedProject('YouTube', 'external');
    db.workspaces.push({
      id: 'ws-yt', project_id: project.id, name: 'Default', is_default: true,
      created_by: 'admin-1', created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    });
    const topic = await workflows.createWorkflow(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Topic Selection', projectId: project.id, ...s3TopicFlow,
    });
    assert.equal(topic.ok, true, JSON.stringify(topic));
    const prod = await workflows.createWorkflow(db, {
      actorId: 'admin-1', actorRoles: ['admin'], name: 'Video Production', projectId: project.id, ...s3ProdFlow,
    });
    assert.equal(prod.ok, true, JSON.stringify(prod));
    project.workflow_id = prod.workflow.id;
    return { db, project, topic: topic.workflow, prod: prod.workflow };
  };

  await ok('S3: the document is addressed per included workflow — role gate, chat room, version fields (ticket 0dec4b81)', async () => {
    const { db, project, topic, prod } = await s3YouTube();
    const topicPm = await onboarding.buildOnboardingDocument(db, {
      projectId: project.id, role: 'pm', workflowId: topic.id,
    });
    assert.equal(topicPm.ok, true, JSON.stringify(topicPm));
    assert.equal(topicPm.workflow_name, 'Topic Selection');
    assert.equal(topicPm.workflow_id, topic.id);
    assert.equal(topicPm.workflow_version, 1);
    assert.equal(topicPm.chat_room, 'YouTube Topic Selection PM');
    assert.ok(topicPm.document.markdown.includes('Decide the topic.'));
    const prodPm = await onboarding.buildOnboardingDocument(db, {
      projectId: project.id, role: 'pm', workflowId: prod.id,
    });
    assert.equal(prodPm.chat_room, 'YouTube Video Production PM');
    assert.ok(prodPm.document.markdown.includes('Confirm the topic.'));
    // A role only one workflow uses is served only there.
    const workerTopic = await onboarding.buildOnboardingDocument(db, {
      projectId: project.id, role: 'worker', workflowId: topic.id,
    });
    assert.equal(workerTopic.ok, true, JSON.stringify(workerTopic));
    const workerProd = await onboarding.buildOnboardingDocument(db, {
      projectId: project.id, role: 'worker', workflowId: prod.id,
    });
    assert.deepEqual([workerProd.ok, workerProd.status, workerProd.error], [false, 404, 'agent_not_found']);
    // A workflow the Project does not include is a plain 404.
    const stranger = await onboarding.buildOnboardingDocument(db, {
      projectId: project.id, role: 'pm', workflowId: 'no-such-workflow',
    });
    assert.deepEqual([stranger.ok, stranger.status, stranger.error], [false, 404, 'workflow_not_found']);
    // Unaddressed keeps the chosen-workflow default.
    const unaddressed = await onboarding.buildOnboardingDocument(db, { projectId: project.id, role: 'pm' });
    assert.equal(unaddressed.workflow_id, prod.id);
  });

  await ok('S3: the bundle carries one Workflow section per included workflow (ticket 0dec4b81)', async () => {
    const { db, project } = await s3YouTube();
    const bundle = await onboarding.buildProjectPromptBundle(db, { projectId: project.id, baseUrl: 'http://localhost:3000' });
    assert.equal(bundle.ok, true, JSON.stringify(bundle));
    assert.ok(bundle.bundle.markdown.includes('## Workflow: Topic Selection'));
    assert.ok(bundle.bundle.markdown.includes('## Workflow: Video Production'));
    assert.ok(bundle.bundle.markdown.includes('Scan candidates.'));
    assert.ok(bundle.bundle.markdown.includes('Write the script.'));
    assert.deepEqual([...bundle.roles].sort(), ['engineer', 'pm', 'worker']);
    assert.deepEqual(bundle.workflows.map((w) => [w.name, w.version]), [['Topic Selection', 1], ['Video Production', 1]]);
  });

  await ok('S3: publishing does not move the onboarding fingerprint; the pin upgrade does (ticket 0dec4b81)', async () => {
    const { db, project, topic } = await s3YouTube();
    const before = await onboarding.buildOnboardingDocument(db, {
      projectId: project.id, role: 'pm', workflowId: topic.id,
    });
    assert.equal(before.ok, true, JSON.stringify(before));
    const editedRoles = JSON.parse(JSON.stringify(s3TopicFlow.roles));
    editedRoles.decision.responsibilities = 'Decide the topic, V2.';
    const updated = await workflows.updateWorkflow(db, topic.id, {
      actorId: 'admin-1', actorRoles: ['admin'], roles: editedRoles,
    });
    assert.equal(updated.workflow.version, 2);
    const afterPublish = await onboarding.buildOnboardingDocument(db, {
      projectId: project.id, role: 'pm', workflowId: topic.id,
    });
    assert.equal(afterPublish.version, before.version, 'publish alone does not stale agents');
    assert.ok(!afterPublish.document.markdown.includes('V2'), 'document still pinned at v1');
    const admin = {
      user_id: 'admin-1',
      memberships: [{ workspace_id: 'ws-yt', project_id: project.id, name: 'Default', is_default: true }],
      role_assignments: [], key_workspace_id: null, auth_type: 'session',
    };
    const upgraded = await workspaces.upgradeWorkspacePin(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: project.id,
      workspaceId: 'ws-yt', workflowId: topic.id, actor: admin,
    });
    assert.equal(upgraded.ok, true, JSON.stringify(upgraded));
    const afterUpgrade = await onboarding.buildOnboardingDocument(db, {
      projectId: project.id, role: 'pm', workflowId: topic.id,
    });
    assert.notEqual(afterUpgrade.version, before.version, 'upgrade stales agents until re-fetch');
    assert.ok(afterUpgrade.document.markdown.includes('Decide the topic, V2.'));
    assert.equal(afterUpgrade.workflow_version, 2);
  });

  await ok('S3: the package names the addressed workflow slot agent, not the oldest PM (ticket 0dec4b81)', async () => {
    const { db, project, topic, prod } = await s3YouTube();
    const prodPm = await auth.createAgent(db, {
      username: 'youtube-pm', displayName: 'YouTube PM', role: 'pm', projectId: project.id,
    });
    assert.equal(prodPm.ok, true, JSON.stringify(prodPm));
    const topicPm = await auth.createAgent(db, {
      username: 'youtube-pm-2', displayName: 'YouTube PM 2', role: 'pm', projectId: project.id,
    });
    assert.equal(topicPm.ok, true, JSON.stringify(topicPm));
    db.workspaceRoleAssignments.push(
      { workspace_id: 'ws-yt', workflow_id: prod.id, user_id: prodPm.user.id, role: 'pm' },
      { workspace_id: 'ws-yt', workflow_id: topic.id, user_id: topicPm.user.id, role: 'pm' },
    );
    const topicPkg = await onboarding.getOnboardingPackage(db, {
      projectId: project.id, role: 'pm', workflowId: topic.id,
    });
    assert.equal(topicPkg.ok, true, JSON.stringify(topicPkg));
    assert.equal(topicPkg.agent.username, 'youtube-pm-2', 'topic slot holder, though newer');
    assert.equal(topicPkg.workflow_id, topic.id);
    const prodPkg = await onboarding.getOnboardingPackage(db, {
      projectId: project.id, role: 'pm', workflowId: prod.id,
    });
    assert.equal(prodPkg.agent.username, 'youtube-pm');
    // Own package addressing: the topic PM reads its own workflow doc.
    const own = await onboarding.getOwnOnboardingPackage(db, {
      actor: db.users.find((u) => u.id === topicPm.user.id),
      actorContext: {
        user_id: topicPm.user.id,
        memberships: [{ workspace_id: 'ws-yt', project_id: project.id, name: 'Default', is_default: true }],
        role_assignments: [{ workspace_id: 'ws-yt', workflow_id: topic.id, role: 'pm' }],
        key_workspace_id: 'ws-yt', auth_type: 'api_key',
      },
      projectId: project.id, role: 'pm', workflowId: topic.id,
    });
    assert.equal(own.ok, true, JSON.stringify(own));
    assert.equal(own.workflow_name, 'Topic Selection');
    assert.equal(own.key, undefined, 'own package carries no key');
  });

  await ok('S3 fix: addressed onboarding with no slot holder 404s and never touches the other workflow agent (ticket 0dec4b81)', async () => {
    const { db, project, topic, prod } = await s3YouTube();
    // Only the Video Production PM exists; the Topic Selection PM
    // slot is absent.
    const prodPm = await auth.createAgent(db, {
      username: 'youtube-pm', displayName: 'YouTube PM', role: 'pm', projectId: project.id,
    });
    assert.equal(prodPm.ok, true, JSON.stringify(prodPm));
    db.workspaceRoleAssignments.push(
      { workspace_id: 'ws-yt', workflow_id: prod.id, user_id: prodPm.user.id, role: 'pm' },
    );
    const pkg = await onboarding.getOnboardingPackage(db, {
      projectId: project.id, role: 'pm', workflowId: topic.id,
    });
    assert.deepEqual([pkg.ok, pkg.status, pkg.error], [false, 404, 'agent_not_found']);
    const rotated = await onboarding.rotateOnboardingKey(db, {
      projectId: project.id, role: 'pm', workflowId: topic.id,
    });
    assert.deepEqual([rotated.ok, rotated.status, rotated.error], [false, 404, 'agent_not_found']);
    // The production PM's key was not revoked or re-issued.
    const prodKeys = db.apiKeys.filter((k) => k.user_id === prodPm.user.id);
    assert.equal(prodKeys.length, 1);
    assert.equal(prodKeys[0].revoked_at, null, 'other workflow key untouched');
    assert.ok(await auth.authenticateApiKey(db, prodPm.key), 'production PM key still works');
    // Addressing the workflow whose slot holder exists still works.
    const prodPkg = await onboarding.getOnboardingPackage(db, {
      projectId: project.id, role: 'pm', workflowId: prod.id,
    });
    assert.equal(prodPkg.ok, true, JSON.stringify(prodPkg));
    assert.equal(prodPkg.agent.username, 'youtube-pm');
  });

  // Zero-basis completeness (ticket 96e7d046): the setup guide, the
  // bundle, and the per-slot document together must carry every
  // instruction a fresh Muse needs — and every endpoint they name
  // must be a real route. The checklist mirrors the ticket's audit
  // points 1-4.
  await ok('zero-basis package: setup guide, bundle, and slot document are self-sufficient (ticket 96e7d046)', async () => {
    const db = new FakeDb();
    const project = db.seedProject('YouTube', 'external');
    const flow = db.seedGlobalWorkflow();
    project.workflow_id = flow.id;
    const base = 'https://relay.example';
    const guide = onboarding.partnerSetupLines({
      base,
      projectName: 'YouTube',
      workspaceName: 'Partner Team',
      slots: [
        { username: 'youtube-partner-topic-pm', chat_room: 'YouTube Topic Selection PM', staffed: false },
        { username: 'youtube-partner-prod-pm', chat_room: 'YouTube Video Production PM', staffed: true },
      ],
    }).join('\n');
    const bundle = await onboarding.buildProjectPromptBundle(db, { projectId: project.id, baseUrl: base });
    assert.equal(bundle.ok, true, JSON.stringify(bundle));
    const doc = await onboarding.buildOnboardingDocument(db, {
      projectId: project.id, role: 'engineer', origin: base,
    });
    assert.equal(doc.ok, true, JSON.stringify(doc));
    const pkg = `${guide}\n${bundle.bundle.markdown}\n${doc.document.markdown}`;

    // 1. Self-contained setup: what Relay is, https base, 0600 key
    // files, one chat per role, helper pattern, separate-step
    // claim/transition, one ticket at a time, English-only.
    for (const needle of [
      'Start here — setup for a fresh Muse',
      'Relay is a ticket system',
      base,
      'install -m 600',
      'chmod 600',
      'one chat per role',
      'YouTube Topic Selection PM',
      '~/.relay-youtube-partner-topic-pm-api-key',
      'already staffed — no new key in this package',
      'relay-helper.sh',
      'key is read inside this script',
      'never use `curl -k`',
      './relay-helper.sh me',
      'two separate verified steps',
      '409 already_assigned',
      '403 dependency_unmet',
      '403 onboarding_stale',
      'one ticket at a time',
      'English-only',
    ]) {
      assert.ok(pkg.includes(needle), `package carries: ${needle}`);
    }
    // 2. Workflow semantics and handoff rules.
    for (const needle of [
      'ambiguous_workflow',
      'handoff_from_ticket_id',
      '403 wrong_role',
      'needs_clarification'.replace('needs_clarification', 'clarification'),
      'human owner first',
      'depends_on',
    ]) {
      assert.ok(pkg.includes(needle), `package carries: ${needle}`);
    }
    // 3. Duty loop and stalls.
    for (const needle of [
      'checks the queues hourly',
      '/api/monitor/stalled',
      'over an hour is stalled',
      'every 12 hours',
      `/api/projects/${project.id}/onboarding/engineer`,
    ]) {
      assert.ok(pkg.includes(needle), `package carries: ${needle}`);
    }
    // 4. Safety: shown once, rotation path, isolation, session-only.
    for (const needle of [
      'shown exactly once',
      'rotate it',
      'Workspace isolation is absolute',
      '403 session_required',
      'Never paste a key into chat',
    ]) {
      assert.ok(pkg.includes(needle), `package carries: ${needle}`);
    }
    // The guide itself never repeats a key value: slots are named
    // by username and key-file path only.
    assert.ok(!guide.includes('API key (shown once):'), 'guide carries no key values');

    // Every endpoint the package names is a real route.
    const indexSrc = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
    for (const route of [
      '/api/auth/me', '/api/queue', '/api/tickets', '/api/tickets/:id',
      '/api/tickets/:id/claim', '/api/tickets/:id/transitions',
      '/api/meta/transitions', '/api/operating-rules', '/api/health',
      '/api/monitor/stalled',
    ]) {
      assert.ok(indexSrc.includes(`'${route}'`), `route exists: ${route}`);
      assert.ok(pkg.includes(route), `package names: ${route}`);
    }
    // The own-onboarding re-fetch route is named with concrete ids.
    assert.ok(indexSrc.includes("'/api/projects/:id/onboarding/:role'"), 'route exists: own onboarding');
    assert.ok(pkg.includes(`/api/projects/${project.id}/onboarding/engineer`), 'package names own onboarding');

    // The helper script in the guide is syntactically valid bash.
    const { execFileSync } = require('node:child_process');
    const blocks = [...guide.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]);
    assert.ok(blocks.length >= 2, 'guide carries copy-paste bash blocks');
    for (const block of blocks) {
      execFileSync('bash', ['-n'], { input: block });
    }
    const helper = blocks.find((b) => b.includes('relay-helper') || b.includes('KEY_FILE'));
    assert.ok(helper, 'helper script block present');
    for (const sub of ['me)', 'queue)', 'get)', 'claim)', 'transition)', 'create)']) {
      assert.ok(helper.includes(sub), `helper subcommand: ${sub}`);
    }
    assert.ok(!helper.includes('curl -k'), 'helper never skips TLS verification');
    assert.ok(!/echo.*\$KEY/.test(helper), 'helper never prints the key');
    // Create guard in the script itself (ticket c9765876 review):
    // parses the JSON and refuses missing project_id/workflow_id
    // before sending, then read-back verifies the created ticket.
    assert.ok(helper.includes('create refused: JSON must include project_id and workflow_id'),
      'helper create refuses missing project_id/workflow_id');
    assert.ok(helper.includes('d.get("project_id") and d.get("workflow_id")'),
      'helper create checks both fields before posting');
    assert.ok(helper.includes('"$BASE/api/tickets/$tid"'),
      'helper create reads the created ticket back');
    assert.ok(helper.includes('read-back verification failed'),
      'helper create escalates an unreadable create instead of recreating');
  });

  // Manage key view data path matrix (ticket 1640fa7e): the admin
  // Manage key page (admin-onboarding-keys) loads the package by
  // project + role only — no workflow_id — then the agent's key
  // list, and rotates through the same addressing. Every combination
  // must answer a clean result, never throw (the reported 500).
  await ok('manage-key matrix: multi-workflow role in the non-chosen workflow resolves uniquely (ticket 1640fa7e)', async () => {
    const { db, project, topic } = await s3YouTube();
    const worker = await auth.createAgent(db, {
      username: 'youtube-worker', displayName: 'YouTube Worker', role: 'worker', projectId: project.id,
    });
    assert.equal(worker.ok, true, JSON.stringify(worker));
    db.workspaceRoleAssignments.push(
      { workspace_id: 'ws-yt', workflow_id: topic.id, user_id: worker.user.id, role: 'worker' },
    );
    // No workflow_id, exactly as the Manage key page calls it: worker
    // lives only in Topic Selection while Video Production is chosen.
    const pkg = await onboarding.getOnboardingPackage(db, { projectId: project.id, role: 'worker' });
    assert.equal(pkg.ok, true, JSON.stringify(pkg));
    assert.equal(pkg.workflow_id, topic.id);
    assert.equal(pkg.agent.username, 'youtube-worker');
    assert.ok(pkg.key && pkg.key.masked, 'masked key metadata present');
    const listed = await auth.listApiKeys(db, pkg.agent.id);
    assert.equal(listed.ok, true);
    assert.equal(listed.keys.length, 1);
    // Rotation through the same unaddressed path rotates this slot
    // agent's key and no one else's.
    const rotated = await onboarding.rotateOnboardingKey(db, { projectId: project.id, role: 'worker' });
    assert.equal(rotated.ok, true, JSON.stringify(rotated));
    assert.equal(rotated.status, 201);
    assert.equal(await auth.authenticateApiKey(db, worker.key), null, 'old worker key dead');
    const who = await auth.authenticateApiKey(db, rotated.key.key);
    assert.equal(who.username, 'youtube-worker');
  });

  await ok('manage-key matrix: shared role keeps chosen default; absent role/agent/key answer cleanly (ticket 1640fa7e)', async () => {
    const { db, project, topic, prod } = await s3YouTube();
    const prodPm = await auth.createAgent(db, {
      username: 'youtube-pm', displayName: 'YouTube PM', role: 'pm', projectId: project.id,
    });
    const topicPm = await auth.createAgent(db, {
      username: 'youtube-pm-2', displayName: 'YouTube PM 2', role: 'pm', projectId: project.id,
    });
    db.workspaceRoleAssignments.push(
      { workspace_id: 'ws-yt', workflow_id: prod.id, user_id: prodPm.user.id, role: 'pm' },
      { workspace_id: 'ws-yt', workflow_id: topic.id, user_id: topicPm.user.id, role: 'pm' },
    );
    // pm is carried by both workflows: unaddressed keeps the chosen
    // workflow (Video Production) — explicit addressing still wins.
    const pkg = await onboarding.getOnboardingPackage(db, { projectId: project.id, role: 'pm' });
    assert.equal(pkg.ok, true, JSON.stringify(pkg));
    assert.equal(pkg.workflow_id, prod.id);
    // A role in no included workflow: clean 404, never a throw.
    const absent = await onboarding.getOnboardingPackage(db, { projectId: project.id, role: 'ui_ux' });
    assert.deepEqual([absent.ok, absent.status, absent.error], [false, 404, 'agent_not_found']);
    const absentRotate = await onboarding.rotateOnboardingKey(db, { projectId: project.id, role: 'ui_ux' });
    assert.deepEqual([absentRotate.ok, absentRotate.status, absentRotate.error], [false, 404, 'agent_not_found']);
    // Agent with no key yet: package carries key null; rotation
    // issues the first key.
    const engineer = await auth.createAgent(db, {
      username: 'youtube-engineer', displayName: 'YouTube Engineer', role: 'engineer', projectId: project.id,
    });
    db.apiKeys = db.apiKeys.filter((k) => k.user_id !== engineer.user.id);
    const noKeyPkg = await onboarding.getOnboardingPackage(db, { projectId: project.id, role: 'engineer' });
    assert.equal(noKeyPkg.ok, true, JSON.stringify(noKeyPkg));
    assert.equal(noKeyPkg.key, null, 'no active key reads as null, not a 500');
    const issued = await onboarding.rotateOnboardingKey(db, { projectId: project.id, role: 'engineer' });
    assert.equal(issued.ok, true, JSON.stringify(issued));
    assert.ok(await auth.authenticateApiKey(db, issued.key.key), 'first key works');
    // Only a deactivated agent for the role: clean 404 both ways.
    db.users.find((u) => u.id === engineer.user.id).is_active = false;
    const deadPkg = await onboarding.getOnboardingPackage(db, { projectId: project.id, role: 'engineer' });
    assert.deepEqual([deadPkg.ok, deadPkg.status, deadPkg.error], [false, 404, 'agent_not_found']);
    const deadRotate = await onboarding.rotateOnboardingKey(db, { projectId: project.id, role: 'engineer' });
    assert.deepEqual([deadRotate.ok, deadRotate.status, deadRotate.error], [false, 404, 'agent_not_found']);
  });

  await ok('exact workflow addressing: shared pm package and rotate hit distinct slots; invalid workflow 404s (ticket 876916d0)', async () => {
    const { db, project, topic, prod } = await s3YouTube();
    const prodPm = await auth.createAgent(db, {
      username: 'youtube-pm', displayName: 'YouTube PM', role: 'pm', projectId: project.id,
    });
    const topicPm = await auth.createAgent(db, {
      username: 'youtube-pm-2', displayName: 'YouTube PM 2', role: 'pm', projectId: project.id,
    });
    db.workspaceRoleAssignments.push(
      { workspace_id: 'ws-yt', workflow_id: prod.id, user_id: prodPm.user.id, role: 'pm' },
      { workspace_id: 'ws-yt', workflow_id: topic.id, user_id: topicPm.user.id, role: 'pm' },
    );
    // Package: each explicit workflow names its own slot agent.
    const topicPkg = await onboarding.getOnboardingPackage(db, {
      projectId: project.id, role: 'pm', workflowId: topic.id,
    });
    assert.equal(topicPkg.agent.username, 'youtube-pm-2');
    assert.equal(topicPkg.workflow_name, 'Topic Selection');
    const prodPkg = await onboarding.getOnboardingPackage(db, {
      projectId: project.id, role: 'pm', workflowId: prod.id,
    });
    assert.equal(prodPkg.agent.username, 'youtube-pm');
    assert.equal(prodPkg.workflow_name, 'Video Production');
    // Rotate: explicit Topic Selection rotates only the topic PM;
    // the production PM key keeps working.
    const rotated = await onboarding.rotateOnboardingKey(db, {
      projectId: project.id, role: 'pm', workflowId: topic.id,
    });
    assert.equal(rotated.ok, true, JSON.stringify(rotated));
    assert.equal(await auth.authenticateApiKey(db, topicPm.key), null, 'old topic key dead');
    const who = await auth.authenticateApiKey(db, rotated.key.key);
    assert.equal(who.username, 'youtube-pm-2', 'fresh key belongs to the topic slot');
    assert.ok(await auth.authenticateApiKey(db, prodPm.key), 'production PM key untouched');
    // Invalid / foreign workflow id: clean 404 on both calls, never
    // a fallback to another slot, and nothing rotates.
    const badPkg = await onboarding.getOnboardingPackage(db, {
      projectId: project.id, role: 'pm', workflowId: 'no-such-workflow',
    });
    assert.deepEqual([badPkg.ok, badPkg.status], [false, 404]);
    const badRotate = await onboarding.rotateOnboardingKey(db, {
      projectId: project.id, role: 'pm', workflowId: 'no-such-workflow',
    });
    assert.deepEqual([badRotate.ok, badRotate.status], [false, 404]);
    assert.ok(await auth.authenticateApiKey(db, prodPm.key), 'still untouched after invalid rotate');
    assert.ok(await auth.authenticateApiKey(db, rotated.key.key), 'topic key still live after invalid rotate');
  });

  console.log(`\n${passed} onboarding package tests passed.`);
}

main();
