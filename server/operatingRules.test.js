// Relay agent-readable operating rules and own onboarding tests
// (ticket 9a6ad11b). Run: node server/operatingRules.test.js
// These are HTTP tests against the real Express app: the database
// module is swapped for an in-memory FakeDb (require.cache injection
// before the app is loaded), so no live database is needed. The app
// listens on an ephemeral port and the tests call it with fetch,
// using real API keys issued by the auth service — so routing,
// requireAuth, the scope checks and the response shapes are all
// exercised, not just the service functions.
const assert = require('node:assert/strict');
const auth = require('./auth.js');
const onboarding = require('./onboarding.js');
const { WORK_MODE_RULES, STANDING_RULES, COMMUNICATION_RULES, TESTER_ACCEPTANCE_CHECKLIST } = require('./operatingRules.js');
const workflows = require('./workflows.js');
const sm = require('./stateMachine.js');

let passed = 0;
function ok(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((err) => { console.error(`  ✗ ${name}\n    ${err.message}`); process.exitCode = 1; });
}

// In-memory stand-in for the pg pool: understands exactly the SQL
// statements the auth, onboarding and workflow services issue,
// nothing else. Copied from server/onboarding.test.js, plus the
// API-key lookup and last-used update that requireAuth issues.
class FakeDb {
  constructor() {
    this.projects = [];
    this.users = [];
    this.apiKeys = [];
    this.workflows = [];
    this.seq = 0;
    this.workspaces = [];
    this.workspaceMembers = [];
    this.workspaceRoleAssignments = [];
    this.workflowVersions = [];
    this.workspacePins = [];
    this.sessions = [];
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
    if (sql.startsWith('SELECT * FROM api_keys WHERE key_prefix = $1 AND revoked_at IS NULL')) {
      const matches = this.apiKeys.filter((k) => k.key_prefix === params[0] && !k.revoked_at);
      return { rows: matches.map((k) => ({ ...k })) };
    }
    if (sql.startsWith('SELECT * FROM api_keys WHERE user_id = $1 AND revoked_at IS NULL')) {
      const matches = this.apiKeys
        .filter((k) => k.user_id === params[0] && !k.revoked_at)
        .sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
      return { rows: matches.map((k) => ({ ...k })) };
    }
    // The key-by-id lookup and the revoke update that
    // rotateOnboardingKey issues (ticket 3c34953d).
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
    if (sql.startsWith('INSERT INTO sessions')) {
      const row = { token: params[0], user_id: params[1], expires_at: params[2] };
      this.sessions.push(row);
      return { rows: [{ ...row }] };
    }
    if (sql.startsWith('DELETE FROM sessions WHERE expires_at < NOW()')) {
      return { rows: [] };
    }
    if (sql.startsWith('SELECT * FROM sessions WHERE token = $1')) {
      const row = this.sessions.find((x) => x.token === params[0]);
      return { rows: row ? [{ ...row }] : [] };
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
    // Admin-session read-only oversight list (ticket 26fed9ef).
    if (sql.startsWith('SELECT id AS workspace_id')) {
      return {
        rows: (this.workspaces || []).map((w) => ({
          workspace_id: w.id, project_id: w.project_id, name: w.name, is_default: w.is_default,
        })),
      };
    }
    if (sql.startsWith('SELECT workspace_id, workflow_id, role FROM workspace_role_assignments')) {
      return { rows: this.workspaceRoleAssignments.filter((a) => a.user_id === params[0]).map((a) => ({ ...a })) };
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
      workflows: this.workflows,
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
      this.workflows = restored.workflows;
      throw err;
    }
  }
}

async function main() {
  console.log('Relay agent-readable operating rules tests:');

  // The app loads server/database.js at require time; swap it for
  // the FakeDb first so the HTTP tests run with no live database.
  // Each test file runs in its own node process, so this cache
  // injection cannot leak into any other suite.
  const db = new FakeDb();
  const dbPath = require.resolve('./database.js');
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: db };
  const app = require('./index.js');

  const savedPublicUrl = process.env.PUBLIC_URL;
  delete process.env.PUBLIC_URL;

  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (path, key) => fetch(`${base}${path}`, {
    headers: key ? { 'X-API-Key': key } : {},
  });
  const post = (path, key) => fetch(`${base}${path}`, {
    method: 'POST',
    headers: key ? { 'X-API-Key': key } : {},
  });
  // Signed-in session calls (ticket 1640fa7e: manage-key paths are
  // platform operations, so the admin rotate/package tests run over
  // a human admin session, not an admin-role API key).
  const getSession = (path, token) => fetch(`${base}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  const postSession = (path, token) => fetch(`${base}${path}`, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });

  try {
    // Two external projects, one engineer + one PM in Acme, one
    // engineer in Beta, plus an agent with no project assignment.
    const acme = db.seedProject('Acme Support', 'external');
    const beta = db.seedProject('Beta Works', 'external');
    db.seedGlobalWorkflow();
    const acmeEngineer = await auth.createAgent(db, {
      username: 'acme-support-engineer', displayName: 'Acme Support Engineer', role: 'engineer', projectId: acme.id,
    });
    assert.equal(acmeEngineer.ok, true, JSON.stringify(acmeEngineer));
    const engineerKey = await auth.createApiKey(db, { userId: acmeEngineer.user.id, name: 'duty' });
    assert.equal(engineerKey.ok, true, JSON.stringify(engineerKey));
    const acmePm = await auth.createAgent(db, {
      username: 'acme-support-pm', displayName: 'Acme Support PM', role: 'pm', projectId: acme.id,
    });
    assert.equal(acmePm.ok, true, JSON.stringify(acmePm));
    const pmKey = await auth.createApiKey(db, { userId: acmePm.user.id, name: 'duty' });
    assert.equal(pmKey.ok, true, JSON.stringify(pmKey));
    const betaEngineer = await auth.createAgent(db, {
      username: 'beta-works-engineer', displayName: 'Beta Works Engineer', role: 'engineer', projectId: beta.id,
    });
    assert.equal(betaEngineer.ok, true, JSON.stringify(betaEngineer));
    const betaKey = await auth.createApiKey(db, { userId: betaEngineer.user.id, name: 'duty' });
    assert.equal(betaKey.ok, true, JSON.stringify(betaKey));
    const drifter = await auth.createAgent(db, {
      username: 'drifter-engineer', displayName: 'Drifter Engineer', role: 'engineer',
    });
    assert.equal(drifter.ok, true, JSON.stringify(drifter));
    const drifterKey = await auth.createApiKey(db, { userId: drifter.user.id, name: 'duty' });
    assert.equal(drifterKey.ok, true, JSON.stringify(drifterKey));
    // An admin account for the rotate-key route tests: createAgentTx
    // takes the roles as given (no workflow-role validation), so an
    // agent holding only the admin role is seedable here.
    const admin = await auth.createAgentTx(db, {
      username: 'admin-1', displayName: 'Admin', roles: ['admin'],
    });
    assert.equal(admin.ok, true, JSON.stringify(admin));
    const adminFullKey = admin.key;
    // Workspace enforcement (ticket fdc8d948, S2): the admin
    // onboarding package and key rotation require membership in
    // the Project's default Workspace, and a scoped key reaches
    // only its Workspace — so the seeded admin agent is a member
    // of Acme's default Workspace with its key scoped there, the
    // state a provisioned admin agent would be in. (Dylan's human
    // admin session is a member of every default Workspace.)
    const acmeWorkspace = db.workspaces.find((w) => w.project_id === acme.id && w.is_default);
    assert.ok(acmeWorkspace, 'Acme default Workspace exists');
    db.workspaceMembers.push({ workspace_id: acmeWorkspace.id, user_id: admin.user.id });
    const adminKeyRow = db.apiKeys.find((k) => k.user_id === admin.user.id);
    adminKeyRow.workspace_id = acmeWorkspace.id;
    // The human admin session the manage-key routes now require
    // (ticket 1640fa7e): a signed-in admin, member of Acme's default
    // Workspace like Dylan's session is of every default Workspace.
    const humanAdmin = await auth.createUser(db, {
      username: 'dylan', password: 'correct horse battery staple',
      displayName: 'Dylan', roles: ['admin', 'pm'],
    });
    assert.equal(humanAdmin.ok, true, JSON.stringify(humanAdmin));
    db.workspaceMembers.push({ workspace_id: acmeWorkspace.id, user_id: humanAdmin.user.id });
    const adminLogin = await auth.login(db, {
      username: 'dylan', password: 'correct horse battery staple',
    });
    assert.equal(adminLogin.ok, true, JSON.stringify(adminLogin));
    const adminSessionToken = adminLogin.token;

    const engineerFullKey = engineerKey.key.key;
    const engineerPrefix = engineerKey.key.key_prefix;

    await ok('GET /api/operating-rules returns the live rule sets, identical to server/operatingRules.js', async () => {
      const res = await get('/api/operating-rules', engineerFullKey);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.deepEqual(Object.keys(body).sort(), ['communication_rules', 'standing_rules', 'work_mode_rules']);
      assert.deepEqual(body.work_mode_rules, WORK_MODE_RULES);
      assert.deepEqual(body.standing_rules, STANDING_RULES);
      assert.deepEqual(body.communication_rules, COMMUNICATION_RULES);
      assert.equal(body.work_mode_rules.length, 6);
      assert.equal(body.standing_rules.length, 10);
      assert.equal(body.communication_rules.length, 5);
      assert.deepEqual(body.work_mode_rules.map((r) => r.id), ['five-minute-check', 'one-ticket', 'clarify', 'verify-before-deliver', 'key-handling', 'interactive-evidence']);
      assert.deepEqual(body.standing_rules.map((r) => r.id), [...body.work_mode_rules.map((r) => r.id), 'english-only', 'twelve-hour-sync', 'develop-branch', 'leader-decomposition-plan']);
      assert.deepEqual(body.communication_rules.map((r) => r.id), ['ticket-handoffs', 'pm-routing', 'who-to-ask', 'duty-chats', 'sync-reference']);
    });

    await ok('getOperatingRules returns fresh copies: mutating one response leaves the next unchanged', async () => {
      const first = onboarding.getOperatingRules();
      first.work_mode_rules.push({ id: 'forged', text: 'forged' });
      first.standing_rules[0].text = 'forged';
      first.communication_rules[0].text = 'forged';
      const second = onboarding.getOperatingRules();
      assert.deepEqual(second.work_mode_rules, WORK_MODE_RULES);
      assert.deepEqual(second.standing_rules, STANDING_RULES);
      assert.deepEqual(second.communication_rules, COMMUNICATION_RULES);
    });

    await ok('GET /api/operating-rules without credentials, or with a bad key, is 401', async () => {
      const noKey = await get('/api/operating-rules');
      assert.equal(noKey.status, 401);
      assert.equal((await noKey.json()).error, 'unauthorized');
      const badKey = await get('/api/operating-rules', 'rl_0000deadbeefdeadbeefdeadbeefdeadbeef');
      assert.equal(badKey.status, 401);
      assert.equal((await badKey.json()).error, 'unauthorized');
    });

    await ok('an agent reads its own onboarding: live doc and bundle, with no key data anywhere', async () => {
      const res = await get(`/api/projects/${acme.id}/onboarding/engineer`, engineerFullKey);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.role, 'engineer');
      assert.equal(body.role_label, 'Engineer');
      assert.equal(body.project.id, acme.id);
      assert.equal(body.agent.username, 'acme-support-engineer');
      assert.ok(body.document.markdown.includes('# Onboarding — Engineer · Acme Support'));
      assert.ok(body.document.markdown.includes('The PM checks the queues hourly and notifies the responsible role chat when a ticket needs that role'));
      assert.ok(!body.document.markdown.includes('every 5 minutes'), 'the document carries no stale five-minute wording');
      assert.ok(!body.prompt_bundle.markdown.includes('every 5 minutes'), 'the bundle carries no stale five-minute wording');
      assert.ok(body.prompt_bundle.markdown.includes('# Project prompt — Acme Support'));
      // No key data of any kind: no key field, no full key, no
      // prefix, no 'rl_' substring anywhere in the response.
      assert.equal('key' in body, false);
      const raw = JSON.stringify(body);
      assert.ok(!raw.includes(engineerFullKey), 'the full key never appears');
      assert.ok(!raw.includes(engineerPrefix), 'not even the key prefix appears');
      assert.ok(!raw.includes('rl_'), 'no key material at all');
      assert.ok(!raw.includes('key_hash'), 'no hash field either');
    });

    await ok('a second role reads its own onboarding too', async () => {
      const res = await get(`/api/projects/${acme.id}/onboarding/pm`, pmKey.key.key);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.role, 'pm');
      assert.equal(body.agent.username, 'acme-support-pm');
      assert.equal('key' in body, false);
    });

    await ok('reading another project onboarding is 403 out_of_scope', async () => {
      const res = await get(`/api/projects/${beta.id}/onboarding/engineer`, engineerFullKey);
      assert.equal(res.status, 403);
      const body = await res.json();
      assert.equal(body.error, 'out_of_scope');
    });

    await ok('reading another role onboarding is 403 out_of_scope', async () => {
      const res = await get(`/api/projects/${acme.id}/onboarding/reviewer`, engineerFullKey);
      assert.equal(res.status, 403);
      const body = await res.json();
      assert.equal(body.error, 'out_of_scope');
    });

    await ok('an agent with no project assignment reads nothing: 403 out_of_scope', async () => {
      const res = await get(`/api/projects/${acme.id}/onboarding/engineer`, drifterKey.key.key);
      assert.equal(res.status, 403);
      const body = await res.json();
      assert.equal(body.error, 'out_of_scope');
    });

    await ok('the admin onboarding endpoint refuses any API key, admin-role included (ticket 1640fa7e)', async () => {
      const res = await get(`/api/admin/projects/${acme.id}/onboarding/engineer`, engineerFullKey);
      assert.equal(res.status, 403);
      assert.equal((await res.json()).error, 'session_required');
      // Even the admin-role key: key management is a platform
      // operation, so credential type decides, not owner role.
      const byAdminKey = await get(`/api/admin/projects/${acme.id}/onboarding/engineer`, adminFullKey);
      assert.equal(byAdminKey.status, 403);
      assert.equal((await byAdminKey.json()).error, 'session_required');
    });

    await ok('a signed-in admin rotates a role key over HTTP: 201 with the full key once; the old keys die and the new key works', async () => {
      const res = await postSession(`/api/admin/projects/${acme.id}/onboarding/engineer/rotate-key`, adminSessionToken);
      assert.equal(res.status, 201);
      const body = await res.json();
      assert.ok(body.key.startsWith('rl_'), 'the full key is returned');
      assert.notEqual(body.key, engineerFullKey, 'a fresh key, not the old one');
      assert.ok(!JSON.stringify(body).includes('key_hash'), 'no hash in the response');
      // Both of the engineer's old keys are dead now.
      for (const dead of [engineerFullKey, acmeEngineer.key]) {
        const check = await get('/api/operating-rules', dead);
        assert.equal(check.status, 401, 'the old key no longer authenticates');
      }
      // The fresh key works immediately.
      const live = await get('/api/operating-rules', body.key);
      assert.equal(live.status, 200);
      // The admin package now masks the fresh key.
      const pkgRes = await getSession(`/api/admin/projects/${acme.id}/onboarding/engineer`, adminSessionToken);
      assert.equal(pkgRes.status, 200);
      const pkg = await pkgRes.json();
      assert.equal(pkg.key.key_prefix, body.key_prefix);
      assert.equal('key' in pkg.key, false, 'the package still carries only the masked key');
    });

    await ok('a role key may not rotate: the rotate endpoint is session-only (403 session_required), and without credentials it is 401', async () => {
      const forbidden = await post(`/api/admin/projects/${acme.id}/onboarding/pm/rotate-key`, pmKey.key.key);
      assert.equal(forbidden.status, 403);
      assert.equal((await forbidden.json()).error, 'session_required');
      const noKey = await post(`/api/admin/projects/${acme.id}/onboarding/pm/rotate-key`);
      assert.equal(noKey.status, 401);
      assert.equal((await noKey.json()).error, 'unauthorized');
    });

    await ok('rotation over HTTP rejects a non-external project (400) and a workflow-outside role (404)', async () => {
      const internal = db.seedProject('Relay', 'internal');
      const notExternal = await postSession(`/api/admin/projects/${internal.id}/onboarding/engineer/rotate-key`, adminSessionToken);
      assert.equal(notExternal.status, 400);
      assert.equal((await notExternal.json()).error, 'not_external');
      // A narrow Product Design workflow: the engineer agent exists
      // but its role is not in the workflow.
      const design = db.seedProject('Acme Design', 'external');
      db.workflows.push({
        id: 'test-workflow-product-design',
        name: 'Product Design',
        project_id: null,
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
        transitions: [],
        created_by: 'system',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      design.workflow_id = 'test-workflow-product-design';
      const designEngineer = await auth.createAgent(db, {
        username: 'acme-design-engineer', displayName: 'Acme Design Engineer', role: 'engineer', projectId: design.id,
      });
      assert.equal(designEngineer.ok, true, JSON.stringify(designEngineer));
      const blocked = await postSession(`/api/admin/projects/${design.id}/onboarding/engineer/rotate-key`, adminSessionToken);
      assert.equal(blocked.status, 404);
      const blockedBody = await blocked.json();
      assert.equal(blockedBody.error, 'agent_not_found');
      assert.equal('key' in blockedBody, false, 'no key of any kind');
    });

    await ok('interactive-evidence gate (ticket ef4d2c6e): rule in both renderings, checklist in bundle, responsibilities carry the gate', async () => {
      const rule = WORK_MODE_RULES.find((r) => r.id === 'interactive-evidence');
      assert.ok(rule, 'rule exists in WORK_MODE_RULES');
      assert.ok(STANDING_RULES.some((r) => r.id === 'interactive-evidence'),
        'rule flows into STANDING_RULES');
      for (const phrase of ['real-path evidence', 'SPA navigation', 'never functional pass evidence',
        'never presented to Dylan for first test', 'return the ticket']) {
        assert.ok(rule.text.includes(phrase), `rule text carries: ${phrase}`);
      }
      // Both surfaces agents actually read: per-role doc (work mode)
      // and project prompt bundle (standing rules + checklist).
      const res = await get(`/api/projects/${acme.id}/onboarding/pm`, pmKey.key.key);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok(body.document.markdown.includes(rule.text), 'onboarding doc renders the rule');
      assert.ok(body.prompt_bundle.markdown.includes(rule.text), 'prompt bundle renders the rule');
      for (const line of TESTER_ACCEPTANCE_CHECKLIST) {
        if (line) assert.ok(body.prompt_bundle.markdown.includes(line),
          `bundle renders checklist line: ${line.slice(0, 60)}`);
      }
      const checklist = TESTER_ACCEPTANCE_CHECKLIST.join('\n');
      for (const field of ['Path taken', 'SPA navigation', 'Device/browser', 'Actions clicked',
        'Observed result', 'Evidence', 'Unverified items']) {
        assert.ok(checklist.includes(field), `checklist field present: ${field}`);
      }
      // Default flow responsibilities carry the gate on both sides.
      const resp = workflows.BUILTIN_WORKFLOW_ROLES;
      assert.ok(resp.pending_review.responsibilities.includes('real-path evidence'));
      assert.ok(resp.in_review.responsibilities.includes('real-path evidence'));
      assert.ok(resp.pending_test.responsibilities.includes('real-path click-through'));
      assert.ok(resp.in_test.responsibilities.includes('tester acceptance checklist'));
      assert.ok(resp.in_test.responsibilities.includes('return the ticket'));
    });

    await ok('own onboarding without credentials is 401', async () => {
      const res = await get(`/api/projects/${acme.id}/onboarding/engineer`);
      assert.equal(res.status, 401);
      assert.equal((await res.json()).error, 'unauthorized');
    });
  } finally {
    server.close();
    if (savedPublicUrl === undefined) delete process.env.PUBLIC_URL;
    else process.env.PUBLIC_URL = savedPublicUrl;
  }

  console.log(`\n${passed} agent-readable operating rules tests passed.`);
}

main();
