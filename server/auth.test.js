// Relay auth service unit tests (no live database needed).
// Run: node server/auth.test.js
// The service is tested against an in-memory FakeDb implementing the same
// { query, withTransaction } interface as server/database.js.
const assert = require('node:assert/strict');
const auth = require('./auth.js');
const { setLogSink } = require('./logger.js');

let passed = 0;
function ok(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((err) => { console.error(`  ✗ ${name}\n    ${err.message}`); process.exitCode = 1; });
}

// In-memory stand-in for the pg pool: understands exactly the SQL statements
// the auth service issues, nothing else.
class FakeDb {
  constructor() {
    this.users = [];
    this.sessions = [];
    this.apiKeys = [];
    // Tickets and their audit rows, for deleteUser: the endpoint
    // unassigns tickets but never touches the audit rows.
    this.tickets = [];
    this.transitions = [];
    // Projects/workflows, for createAgent into a Project (S1
    // Workspace provisioning reads them).
    this.projects = [];
    this.workflows = [];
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

  async query(text, params = []) {
    const sql = this._norm(text);

    if (sql === 'SELECT COUNT(*) AS count FROM users') {
      return { rows: [{ count: String(this.users.length) }] };
    }
    if (sql.startsWith('SELECT * FROM users WHERE LOWER(username) = LOWER($1)')) {
      const u = this.users.find((x) => x.username.toLowerCase() === String(params[0]).toLowerCase());
      return { rows: u ? [{ ...u, roles: [...u.roles] }] : [] };
    }
    if (sql.startsWith('SELECT * FROM users WHERE id = $1')) {
      const u = this.users.find((x) => x.id === params[0]);
      return { rows: u ? [{ ...u, roles: [...u.roles] }] : [] };
    }
    if (sql === 'SELECT * FROM users ORDER BY created_at ASC, id ASC') {
      return { rows: this.users.map((u) => ({ ...u, roles: [...u.roles] })) };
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
        is_active: true, // SQL sets is_active to the literal TRUE; params has no 7th value.
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      this.users.push(u);
      return { rows: [{ ...u, roles: [...u.roles] }] };
    }
    if (sql.startsWith('UPDATE users SET display_name')) {
      const u = this.users.find((x) => x.id === params[4]);
      if (!u) return { rows: [] };
      u.display_name = params[0];
      u.roles = [...params[1]];
      u.is_active = params[2];
      u.kind = params[3];
      u.updated_at = new Date().toISOString();
      return { rows: [{ ...u, roles: [...u.roles] }] };
    }
    // The kind-to-agent correction clears the password in its own
    // statement (exact match first: the generic password_hash handler
    // below would read the wrong parameter positions).
    if (sql === 'UPDATE users SET password_hash = NULL WHERE id = $1') {
      const u = this.users.find((x) => x.id === params[0]);
      if (!u) return { rows: [] };
      u.password_hash = null;
      u.updated_at = new Date().toISOString();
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
      const matches = this.apiKeys.filter(
        (k) => k.key_prefix === params[0] && !k.revoked_at
      );
      return { rows: matches.map((k) => ({ ...k })) };
    }
    // revokeApiKey (the key page's rotation path, ticket db778d3b):
    // single-key select and revoke by id.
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
    if (sql.startsWith('SELECT * FROM api_keys WHERE user_id = $1')) {
      const matches = this.apiKeys
        .filter((k) => k.user_id === params[0])
        .sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
      return { rows: matches.map((k) => ({ ...k })) };
    }
    if (sql.startsWith('SELECT user_id, MAX(last_used_at)')) {
      const byUser = new Map();
      for (const k of this.apiKeys) {
        const cur = byUser.get(k.user_id) || { user_id: k.user_id, last_used_at: null, has_active_key: false };
        if (k.last_used_at && (!cur.last_used_at || k.last_used_at > cur.last_used_at)) cur.last_used_at = k.last_used_at;
        if (!k.revoked_at) cur.has_active_key = true;
        byUser.set(k.user_id, cur);
      }
      return { rows: [...byUser.values()] };
    }
    if (sql.startsWith('SELECT * FROM projects WHERE id = $1')) {
      const p = this.projects.find((x) => x.id === params[0]);
      return { rows: p ? [{ ...p }] : [] };
    }
    if (sql.startsWith('UPDATE users SET password_hash')) {
      const u = this.users.find((x) => x.id === params[1]);
      if (!u) return { rows: [] };
      u.password_hash = params[0];
      u.updated_at = new Date().toISOString();
      return { rows: [{ ...u, roles: [...u.roles] }] };
    }
    if (sql.startsWith('INSERT INTO sessions')) {
      const s = {
        token: params[0],
        user_id: params[1],
        expires_at: params[2],
        created_at: new Date().toISOString(),
      };
      this.sessions.push(s);
      return { rows: [{ ...s }] };
    }
    if (sql.startsWith('SELECT * FROM sessions WHERE token = $1')) {
      const s = this.sessions.find((x) => x.token === params[0]);
      return { rows: s ? [{ ...s }] : [] };
    }
    if (sql.startsWith('DELETE FROM sessions WHERE token = $1')) {
      this.sessions = this.sessions.filter((x) => x.token !== params[0]);
      return { rows: [] };
    }
    if (sql.startsWith('DELETE FROM sessions WHERE user_id = $1')) {
      this.sessions = this.sessions.filter((x) => x.user_id !== params[0]);
      return { rows: [] };
    }
    if (sql.startsWith('DELETE FROM sessions WHERE expires_at < NOW()')) {
      const now = Date.now();
      this.sessions = this.sessions.filter((x) => new Date(x.expires_at).getTime() >= now);
      return { rows: [] };
    }
    // deleteUser: read the user's assigned tickets, judge each
    // against its pinned workflow definition, unassign only the
    // non-terminal ones (tickets c1ff08e3, 9d47da27). Terminal
    // tickets keep their owner, so who finished them stays visible.
    if (sql === 'SELECT id, status, workflow_id, workflow_version_id FROM tickets WHERE assignee_id = $1') {
      return {
        rows: this.tickets
          .filter((t) => t.assignee_id === params[0])
          .map((t) => ({
            id: t.id, status: t.status,
            workflow_id: t.workflow_id || null,
            workflow_version_id: t.workflow_version_id || null,
          })),
      };
    }
    if (sql === 'SELECT * FROM workflows WHERE id = $1') {
      const w = this.workflows.find((x) => x.id === params[0]);
      return { rows: w ? [{ ...w }] : [] };
    }
    if (sql === 'UPDATE tickets SET assignee_id = NULL WHERE id = ANY($1)') {
      const changed = this.tickets.filter((t) => params[0].includes(t.id));
      for (const t of changed) t.assignee_id = null;
      return { rows: changed.map((t) => ({ ...t })) };
    }
    // deleteUser: revoke the user's keys explicitly (the endpoint
    // does not rely on the ON DELETE CASCADE of the users row).
    if (sql.startsWith('UPDATE api_keys SET revoked_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND revoked_at IS NULL')) {
      const changed = this.apiKeys.filter((k) => k.user_id === params[0] && !k.revoked_at);
      const now = new Date().toISOString();
      for (const k of changed) k.revoked_at = now;
      return { rows: changed.map((k) => ({ ...k })) };
    }
    if (sql.startsWith('DELETE FROM users WHERE id = $1')) {
      const u = this.users.find((x) => x.id === params[0]);
      if (u) this.users = this.users.filter((x) => x.id !== params[0]);
      return { rows: u ? [{ ...u, roles: [...u.roles] }] : [] };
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
    throw new Error(`FakeDb: unhandled query: ${sql}`);
  }

  async withTransaction(fn) {
    const snap = JSON.stringify({ users: this.users, sessions: this.sessions, apiKeys: this.apiKeys, workspaces: this.workspaces, workspaceMembers: this.workspaceMembers, workspaceRoleAssignments: this.workspaceRoleAssignments, workflowVersions: this.workflowVersions, workspacePins: this.workspacePins, tickets: this.tickets, transitions: this.transitions });
    try {
      return await fn(this);
    } catch (err) {
      const restored = JSON.parse(snap);
      this.users = restored.users;
      this.sessions = restored.sessions;
      this.apiKeys = restored.apiKeys;
      this.workspaces = restored.workspaces;
      this.workspaceMembers = restored.workspaceMembers;
      this.workspaceRoleAssignments = restored.workspaceRoleAssignments;
      this.workflowVersions = restored.workflowVersions;
      this.workspacePins = restored.workspacePins;
      this.tickets = restored.tickets;
      this.transitions = restored.transitions;
      throw err;
    }
  }
}

function fakeReq(token) {
  return { headers: token ? { authorization: `Bearer ${token}` } : {} };
}

function fakeRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; },
  };
  return res;
}

async function main() {
  console.log('Relay auth service tests:');

  await ok('setup works exactly once; the first admin holds admin and pm', async () => {
    const db = new FakeDb();
    assert.equal(await auth.setupRequired(db), true);
    const first = await auth.createFirstAdmin(db, {
      username: 'Dylan', password: 'correct horse battery staple', displayName: 'Dylan',
    });
    assert.equal(first.ok, true);
    assert.equal(first.user.username, 'dylan');
    assert.ok(first.user.roles.includes('admin'));
    assert.ok(first.user.roles.includes('pm'));
    assert.equal('password_hash' in first.user, false);
    assert.equal(await auth.setupRequired(db), false);
    const second = await auth.createFirstAdmin(db, {
      username: 'someone', password: 'correct horse battery staple', displayName: 'Someone',
    });
    assert.equal(second.ok, false);
    assert.equal(second.status, 403);
    assert.equal(second.error, 'setup_disabled');
    assert.equal(await auth.countUsers(db), 1);
  });

  await ok('login succeeds and the session authenticates; logout revokes it', async () => {
    const db = new FakeDb();
    await auth.createFirstAdmin(db, { username: 'dylan', password: 'correct horse battery staple', displayName: 'Dylan' });
    const logged = await auth.login(db, { username: 'DYLAN', password: 'correct horse battery staple' });
    assert.equal(logged.ok, true);
    assert.equal(typeof logged.token, 'string');
    assert.ok(logged.token.length >= 32);
    assert.equal(logged.user.username, 'dylan');
    assert.equal('password_hash' in logged.user, false);
    const who = await auth.authenticate(db, logged.token);
    assert.equal(who && who.username, 'dylan');
    await auth.logout(db, logged.token);
    assert.equal(await auth.authenticate(db, logged.token), null);
  });

  await ok('login failures are indistinguishable: wrong password, unknown user, inactive user', async () => {
    const db = new FakeDb();
    await auth.createFirstAdmin(db, { username: 'dylan', password: 'correct horse battery staple', displayName: 'Dylan' });
    const created = await auth.createUser(db, {
      username: 'dev', password: 'correct horse battery staple', displayName: 'Dev', roles: ['engineer'],
    });
    assert.equal(created.ok, true);
    const wrongPassword = await auth.login(db, { username: 'dylan', password: 'wrong password here' });
    const unknownUser = await auth.login(db, { username: 'nobody', password: 'correct horse battery staple' });
    assert.deepEqual(wrongPassword, unknownUser);
    assert.equal(wrongPassword.status, 401);
    assert.equal(wrongPassword.error, 'invalid_credentials');
    await auth.updateUser(db, created.user.id, { isActive: false });
    const inactive = await auth.login(db, { username: 'dev', password: 'correct horse battery staple' });
    assert.deepEqual(inactive, wrongPassword);
  });

  await ok('expired tokens and tokens of deactivated users authenticate nothing', async () => {
    const db = new FakeDb();
    await auth.createFirstAdmin(db, { username: 'dylan', password: 'correct horse battery staple', displayName: 'Dylan' });
    const logged = await auth.login(db, { username: 'dylan', password: 'correct horse battery staple' });
    assert.equal(await auth.authenticate(db, logged.token).then((u) => u.username), 'dylan');
    // Expire the session in place.
    const session = db.sessions.find((s) => s.token === logged.token);
    session.expires_at = new Date(Date.now() - 1000).toISOString();
    assert.equal(await auth.authenticate(db, logged.token), null);
    assert.equal(await auth.authenticate(db, 'not-a-real-token'), null);
    assert.equal(await auth.authenticate(db, null), null);
    // A fresh login works again, then deactivation kills the session.
    const logged2 = await auth.login(db, { username: 'dylan', password: 'correct horse battery staple' });
    assert.equal(await auth.authenticate(db, logged2.token).then((u) => u.username), 'dylan');
    const dev = await auth.createUser(db, {
      username: 'dev', password: 'correct horse battery staple', displayName: 'Dev', roles: ['engineer'],
    });
    const devLogin = await auth.login(db, { username: 'dev', password: 'correct horse battery staple' });
    assert.equal(await auth.authenticate(db, devLogin.token).then((u) => u.username), 'dev');
    await auth.updateUser(db, dev.user.id, { isActive: false });
    assert.equal(await auth.authenticate(db, devLogin.token), null);
  });

  await ok('usernames are case-insensitive and unique', async () => {
    const db = new FakeDb();
    const first = await auth.createUser(db, {
      username: 'Dev-1', password: 'correct horse battery staple', displayName: 'Dev', roles: ['engineer'],
    });
    assert.equal(first.ok, true);
    assert.equal(first.user.username, 'dev-1');
    const clash = await auth.createUser(db, {
      username: 'DEV-1', password: 'correct horse battery staple', displayName: 'Other', roles: ['tester'],
    });
    assert.equal(clash.ok, false);
    assert.equal(clash.status, 409);
    assert.equal(clash.error, 'username_taken');
    const found = await auth.findUserByUsername(db, 'DeV-1');
    assert.equal(found.id, first.user.id);
  });

  await ok('passwords are salted scrypt hashes, never stored in plaintext', async () => {
    const db = new FakeDb();
    const a = await auth.createUser(db, {
      username: 'user-a', password: 'same password here', displayName: 'A', roles: ['engineer'],
    });
    const b = await auth.createUser(db, {
      username: 'user-b', password: 'same password here', displayName: 'B', roles: ['engineer'],
    });
    const rawA = await auth.findUserByUsername(db, 'user-a');
    const rawB = await auth.findUserByUsername(db, 'user-b');
    assert.ok(rawA.password_hash.startsWith('scrypt$'));
    assert.ok(!rawA.password_hash.includes('same password here'));
    assert.notEqual(rawA.password_hash, rawB.password_hash);
    assert.equal(auth.verifyPassword('same password here', rawA.password_hash), true);
    assert.equal(auth.verifyPassword('different password', rawA.password_hash), false);
    assert.equal(auth.verifyPassword('same password here', 'not-a-hash'), false);
    assert.equal(a.user.password_hash, undefined);
    assert.equal(b.user.password_hash, undefined);
  });

  await ok('account validation: bad username, short password, unknown role', async () => {
    const db = new FakeDb();
    const badName = await auth.createUser(db, {
      username: 'has space', password: 'correct horse battery staple', displayName: 'x', roles: ['engineer'],
    });
    assert.equal(badName.status, 400);
    const shortPass = await auth.createUser(db, {
      username: 'dev', password: 'short', displayName: 'x', roles: ['engineer'],
    });
    assert.equal(shortPass.status, 400);
    const badRole = await auth.createUser(db, {
      username: 'dev', password: 'correct horse battery staple', displayName: 'x', roles: ['superuser'],
    });
    assert.equal(badRole.status, 400);
    const badRolesType = await auth.createUser(db, {
      username: 'dev', password: 'correct horse battery staple', displayName: 'x', roles: 'engineer',
    });
    assert.equal(badRolesType.status, 400);
    assert.equal(await auth.countUsers(db), 0);
  });

  await ok('one account may hold several roles', async () => {
    const db = new FakeDb();
    const res = await auth.createUser(db, {
      username: 'multi', password: 'correct horse battery staple', displayName: 'Multi', roles: ['engineer', 'reviewer'],
    });
    assert.equal(res.ok, true);
    assert.deepEqual(res.user.roles, ['engineer', 'reviewer']);
    const updated = await auth.updateUser(db, res.user.id, { roles: ['engineer', 'reviewer', 'tester'] });
    assert.deepEqual(updated.user.roles, ['engineer', 'reviewer', 'tester']);
  });

  await ok('ui_ux is a valid account role', async () => {
    const db = new FakeDb();
    const created = await auth.createUser(db, {
      username: 'ux', password: 'correct horse battery staple', displayName: 'Ux', roles: ['ui_ux'],
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.deepEqual(created.user.roles, ['ui_ux']);
    assert.equal(await auth.countUsers(db), 1);
  });

  await ok('video_producer is a valid account role', async () => {
    const db = new FakeDb();
    const created = await auth.createUser(db, {
      username: 'vp', password: 'correct horse battery staple', displayName: 'Vp', roles: ['video_producer'],
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.deepEqual(created.user.roles, ['video_producer']);
    assert.equal(await auth.countUsers(db), 1);
  });

  await ok('story_editor is a valid account role; a typo is rejected (ticket e599f389)', async () => {
    const db = new FakeDb();
    const created = await auth.createUser(db, {
      username: 'se', password: 'correct horse battery staple', displayName: 'Se', roles: ['story_editor'],
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.deepEqual(created.user.roles, ['story_editor']);
    const typo = await auth.createUser(db, {
      username: 'se2', password: 'correct horse battery staple', displayName: 'Se2', roles: ['storyeditor'],
    });
    assert.equal(typo.ok, false);
    assert.equal(typo.status, 400);
  });

  await ok('guest is a valid account role', async () => {
    const db = new FakeDb();
    const created = await auth.createUser(db, {
      username: 'guest', password: 'correct horse battery staple', displayName: 'Guest', roles: ['guest'],
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.deepEqual(created.user.roles, ['guest']);
    assert.equal(await auth.countUsers(db), 1);
  });

  await ok('public user data carries the assigned project (null when unassigned)', async () => {
    const db = new FakeDb();
    const created = await auth.createUser(db, {
      username: 'dev', password: 'correct horse battery staple', display_name: 'Dev', roles: ['engineer'],
    });
    assert.equal(created.user.project_id, null);
    // A stored assignment surfaces through the user list.
    db.users[0].project_id = 'proj-1';
    const list = await auth.listUsers(db);
    assert.equal(list[0].project_id, 'proj-1');
  });

  await ok('the last active admin cannot be deactivated or stripped of admin', async () => {
    const db = new FakeDb();
    const first = await auth.createFirstAdmin(db, { username: 'dylan', password: 'correct horse battery staple', displayName: 'Dylan' });
    const deactivate = await auth.updateUser(db, first.user.id, { isActive: false });
    assert.equal(deactivate.ok, false);
    assert.equal(deactivate.error, 'last_admin');
    const strip = await auth.updateUser(db, first.user.id, { roles: ['pm'] });
    assert.equal(strip.ok, false);
    assert.equal(strip.error, 'last_admin');
    // With a second admin, the same changes are allowed.
    const second = await auth.createUser(db, {
      username: 'admin2', password: 'correct horse battery staple', displayName: 'Second', roles: ['admin'],
    });
    assert.equal(second.ok, true);
    const deactivateOk = await auth.updateUser(db, first.user.id, { isActive: false });
    assert.equal(deactivateOk.ok, true);
    assert.equal(deactivateOk.user.is_active, false);
    const missing = await auth.updateUser(db, 'no-such-id', { displayName: 'x' });
    assert.equal(missing.status, 404);
  });

  // Remove a user or agent entirely (ticket c1ff08e3): the account row
  // is deleted, its sessions end, its in-progress tickets are
  // unassigned back to the claimable queue, and the audit rows
  // naming the user survive untouched.
  await ok('deleteUser removes the account, ends its sessions, unassigns its tickets and keeps the audit rows', async () => {
    const db = new FakeDb();
    const admin = await auth.createFirstAdmin(db, { username: 'dylan', password: 'correct horse battery staple', displayName: 'Dylan' });
    const dev = await auth.createUser(db, {
      username: 'dev', password: 'correct horse battery staple', displayName: 'Dev', roles: ['engineer'],
    });
    const logged = await auth.login(db, { username: 'dev', password: 'correct horse battery staple' });
    assert.equal(logged.ok, true);
    // A ticket in progress with this user, and an audit row naming them.
    db.tickets.push({ id: 'ticket-1', assignee_id: dev.user.id, status: 'in_dev' });
    db.transitions.push({ id: 'transition-1', ticket_id: 'ticket-1', actor_id: dev.user.id, from_status: 'pending_dev', to_status: 'in_dev' });
    const removed = await auth.deleteUser(db, dev.user.id, admin.user.id);
    assert.equal(removed.ok, true);
    assert.equal(removed.status, 200);
    assert.equal(await auth.findUserById(db, dev.user.id), null);
    assert.equal(await auth.authenticate(db, logged.token), null);
    assert.equal(db.tickets[0].assignee_id, null);
    assert.equal(db.transitions.length, 1);
    assert.equal(db.transitions[0].actor_id, dev.user.id);
  });

  await ok('deleteUser keeps the owner on delivered and cancelled tickets (ticket c1ff08e3)', async () => {
    const db = new FakeDb();
    const admin = await auth.createFirstAdmin(db, { username: 'dylan', password: 'correct horse battery staple', displayName: 'Dylan' });
    const dev = await auth.createUser(db, {
      username: 'dev', password: 'correct horse battery staple', displayName: 'Dev', roles: ['engineer'],
    });
    // One ticket in progress, one delivered and one cancelled.
    db.tickets.push({ id: 'ticket-1', assignee_id: dev.user.id, status: 'in_dev' });
    db.tickets.push({ id: 'ticket-2', assignee_id: dev.user.id, status: 'delivered' });
    db.tickets.push({ id: 'ticket-3', assignee_id: dev.user.id, status: 'cancelled' });
    const removed = await auth.deleteUser(db, dev.user.id, admin.user.id);
    assert.equal(removed.ok, true);
    // Only the in-progress ticket returns to the claimable queue; the
    // terminal tickets keep their owner, so who delivered them stays
    // visible.
    assert.equal(db.tickets[0].assignee_id, null);
    assert.equal(db.tickets[1].assignee_id, dev.user.id);
    assert.equal(db.tickets[2].assignee_id, dev.user.id);
  });

  await ok('deleteUser revokes the account API keys explicitly', async () => {
    const db = new FakeDb();
    const admin = await auth.createFirstAdmin(db, { username: 'dylan', password: 'correct horse battery staple', displayName: 'Dylan' });
    const agent = await auth.createAgent(db, { username: 'worker', displayName: 'Worker', roles: ['engineer'] });
    assert.equal(agent.ok, true);
    const keys = await auth.listApiKeys(db, agent.user.id);
    assert.equal(keys.ok, true);
    assert.equal(keys.keys.length, 1);
    assert.equal(keys.keys[0].revoked_at, null);
    const removed = await auth.deleteUser(db, agent.user.id, admin.user.id);
    assert.equal(removed.ok, true);
    // The key row was revoked by the endpoint itself, not left to the
    // ON DELETE CASCADE of the users row.
    assert.ok(db.apiKeys[0].revoked_at);
  });

  await ok('listApiKeys returns the full issuance history, revoked rows included', async () => {
    const db = new FakeDb();
    const agent = await auth.createAgent(db, { username: 'worker', displayName: 'Worker', roles: ['engineer'] });
    assert.equal(agent.ok, true);
    const second = await auth.createApiKey(db, { userId: agent.user.id, name: 'second' });
    assert.equal(second.ok, true);
    // Revoke the first key: the history the dedicated key page
    // (ticket db778d3b) shows must keep it, marked revoked.
    const revoked = await auth.revokeApiKey(db, db.apiKeys[0].id);
    assert.equal(revoked.ok, true);
    const listed = await auth.listApiKeys(db, agent.user.id);
    assert.equal(listed.ok, true);
    assert.equal(listed.keys.length, 2, 'history holds both keys');
    assert.ok(listed.keys[0].revoked_at, 'the first key shows as revoked');
    assert.equal(listed.keys[1].revoked_at, null, 'the second key shows as active');
  });

  await ok('deleteUser refuses self-removal', async () => {
    const db = new FakeDb();
    const admin = await auth.createFirstAdmin(db, { username: 'dylan', password: 'correct horse battery staple', displayName: 'Dylan' });
    const refused = await auth.deleteUser(db, admin.user.id, admin.user.id);
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 403);
    assert.equal(refused.error, 'cannot_delete_self');
    assert.notEqual(await auth.findUserById(db, admin.user.id), null);
  });

  await ok('deleteUser refuses removing the last active admin', async () => {
    const db = new FakeDb();
    const admin = await auth.createFirstAdmin(db, { username: 'dylan', password: 'correct horse battery staple', displayName: 'Dylan' });
    const dev = await auth.createUser(db, {
      username: 'dev', password: 'correct horse battery staple', displayName: 'Dev', roles: ['engineer'],
    });
    const refused = await auth.deleteUser(db, admin.user.id, dev.user.id);
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 409);
    assert.equal(refused.error, 'last_admin');
    assert.notEqual(await auth.findUserById(db, admin.user.id), null);
  });

  await ok('deleteUser reports an unknown account as not found', async () => {
    const db = new FakeDb();
    const admin = await auth.createFirstAdmin(db, { username: 'dylan', password: 'correct horse battery staple', displayName: 'Dylan' });
    const missing = await auth.deleteUser(db, 'no-such-user', admin.user.id);
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 404);
    assert.equal(missing.error, 'user_not_found');
  });

  await ok('reset password: old password stops working, new works, sessions revoked', async () => {
    const db = new FakeDb();
    await auth.createFirstAdmin(db, { username: 'dylan', password: 'correct horse battery staple', displayName: 'Dylan' });
    const created = await auth.createUser(db, {
      username: 'dev', password: 'old password here', displayName: 'Dev', roles: ['engineer'],
    });
    const logged = await auth.login(db, { username: 'dev', password: 'old password here' });
    assert.equal(logged.ok, true);
    const reset = await auth.resetPassword(db, created.user.id, 'new password here');
    assert.equal(reset.ok, true);
    assert.equal(await auth.authenticate(db, logged.token), null);
    const oldLogin = await auth.login(db, { username: 'dev', password: 'old password here' });
    assert.equal(oldLogin.ok, false);
    const newLogin = await auth.login(db, { username: 'dev', password: 'new password here' });
    assert.equal(newLogin.ok, true);
    const shortReset = await auth.resetPassword(db, created.user.id, 'short');
    assert.equal(shortReset.status, 400);
    const missingReset = await auth.resetPassword(db, 'no-such-id', 'new password here');
    assert.equal(missingReset.status, 404);
  });

  await ok('requireAuth: no token or bad token is 401, valid token attaches the user', async () => {
    const db = new FakeDb();
    await auth.createFirstAdmin(db, { username: 'dylan', password: 'correct horse battery staple', displayName: 'Dylan' });
    const logged = await auth.login(db, { username: 'dylan', password: 'correct horse battery staple' });
    const middleware = auth.requireAuth(db);

    const noTokenRes = fakeRes();
    let nextCalled = false;
    await middleware(fakeReq(null), noTokenRes, () => { nextCalled = true; });
    assert.equal(noTokenRes.statusCode, 401);
    assert.equal(noTokenRes.body.error, 'unauthorized');
    assert.equal(nextCalled, false);

    const badTokenRes = fakeRes();
    nextCalled = false;
    await middleware(fakeReq('bogus'), badTokenRes, () => { nextCalled = true; });
    assert.equal(badTokenRes.statusCode, 401);
    assert.equal(nextCalled, false);

    const goodReq = fakeReq(logged.token);
    const goodRes = fakeRes();
    nextCalled = false;
    await middleware(goodReq, goodRes, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
    assert.equal(goodReq.user.username, 'dylan');
    assert.equal(goodReq.token, logged.token);

    // Malformed Authorization header is treated as no token.
    assert.equal(auth.parseBearerToken({ headers: { authorization: 'Token abc' } }), null);
    assert.equal(auth.parseBearerToken({ headers: {} }), null);
  });

  await ok('requireAdmin: non-admin is 403, admin passes', async () => {
    const nonAdminRes = fakeRes();
    let nextCalled = false;
    auth.requireAdmin({ user: { roles: ['engineer'] } }, nonAdminRes, () => { nextCalled = true; });
    assert.equal(nonAdminRes.statusCode, 403);
    assert.equal(nonAdminRes.body.error, 'forbidden');
    assert.equal(nextCalled, false);
    const adminRes = fakeRes();
    nextCalled = false;
    auth.requireAdmin({ user: { roles: ['admin', 'pm'] } }, adminRes, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
  });

  await ok('requireAdminSession: manage-key gate is session + admin only (ticket 1640fa7e)', async () => {
    const cases = [
      // [req, status, error] — refusal order: 401 unauthenticated,
      // 403 session_required for API-key callers whatever the owner
      // role, 403 wrong_role for a signed-in non-admin.
      [{}, 401, 'unauthorized'],
      [{ user: { roles: ['admin'] }, authType: 'api_key' }, 403, 'session_required'],
      [{ user: { roles: ['engineer'] }, authType: 'api_key' }, 403, 'session_required'],
      [{ user: { roles: ['admin'] } }, 403, 'session_required'],
      [{ user: { roles: ['engineer'] }, authType: 'session' }, 403, 'wrong_role'],
      [{ user: { roles: ['pm'] }, authType: 'session' }, 403, 'wrong_role'],
    ];
    for (const [req, status, error] of cases) {
      const res = fakeRes();
      let nextCalled = false;
      auth.requireAdminSession(req, res, () => { nextCalled = true; });
      assert.equal(res.statusCode, status, JSON.stringify(req));
      assert.equal(res.body.error, error, JSON.stringify(req));
      assert.equal(nextCalled, false, 'a refused caller never reaches the handler');
      assert.ok(!JSON.stringify(res.body).includes('rl_'), 'refusal leaks no key material');
    }
    const adminRes = fakeRes();
    let nextCalled = false;
    auth.requireAdminSession(
      { user: { roles: ['admin', 'pm'] }, authType: 'session' },
      adminRes,
      () => { nextCalled = true; }
    );
    assert.equal(nextCalled, true, 'a signed-in admin passes');
  });

  await ok('requireAdminSession refusals log one secret-free line: error, path, actor (ticket 1640fa7e)', async () => {
    // Structured JSON line via server/logger.js (ticket a61209b4).
    const lines = [];
    setLogSink((text) => lines.push(text));
    try {
      const res = fakeRes();
      auth.requireAdminSession(
        {
          user: { id: 'admin-agent-1', roles: ['admin'] },
          authType: 'api_key',
          path: '/api/admin/users',
        },
        res,
        () => { throw new Error('handler must not run'); }
      );
      assert.equal(res.statusCode, 403);
      const anonRes = fakeRes();
      auth.requireAdminSession({ path: '/api/admin/users' }, anonRes, () => {});
      assert.equal(anonRes.statusCode, 401);
      // A passing caller logs nothing.
      auth.requireAdminSession(
        { user: { id: 'admin-1', roles: ['admin'] }, authType: 'session', path: '/api/admin/users' },
        fakeRes(),
        () => {}
      );
    } finally {
      setLogSink(null);
    }
    assert.equal(lines.length, 2, 'one log line per refusal, none on pass');
    const [first, second] = lines.map((line) => JSON.parse(line));
    assert.equal(first.level, 'warn');
    assert.equal(first.source, 'auth');
    assert.equal(first.msg, 'requireAdminSession refused');
    assert.equal(first.error, 'session_required');
    assert.equal(first.path, '/api/admin/users');
    assert.equal(first.actor_id, 'admin-agent-1');
    assert.equal(second.msg, 'requireAdminSession refused');
    assert.equal(second.error, 'unauthorized');
    assert.equal(second.path, '/api/admin/users');
    assert.equal(second.actor_id, null);
    for (const line of lines) {
      assert.ok(!line.includes('rl_'), 'log line carries no key material or prefix');
    }
  });

  await ok('humans are created with kind human by default; agents are created without a password', async () => {
    const db = new FakeDb();
    const human = await auth.createUser(db, {
      username: 'dev', password: 'correct horse battery staple', displayName: 'Dev', roles: ['engineer'],
    });
    assert.equal(human.ok, true);
    assert.equal(human.user.kind, 'human');
    const rawHuman = await auth.findUserByUsername(db, 'dev');
    assert.ok(rawHuman.password_hash.startsWith('scrypt$'));
    // An agent with a password is a caller mistake, not a value to store.
    const withPassword = await auth.createUser(db, {
      username: 'bot', password: 'correct horse battery staple', displayName: 'Bot', roles: ['engineer'], kind: 'agent',
    });
    assert.equal(withPassword.ok, false);
    assert.equal(withPassword.status, 400);
    const agent = await auth.createUser(db, {
      username: 'bot', displayName: 'Bot', roles: ['engineer'], kind: 'agent',
    });
    assert.equal(agent.ok, true, JSON.stringify(agent));
    assert.equal(agent.user.kind, 'agent');
    const rawAgent = await auth.findUserByUsername(db, 'bot');
    assert.equal(rawAgent.password_hash, null);
    assert.equal(agent.user.password_hash, undefined);
    const badKind = await auth.createUser(db, {
      username: 'bot2', displayName: 'Bot', roles: ['engineer'], kind: 'robot',
    });
    assert.equal(badKind.ok, false);
    assert.equal(badKind.status, 400);
    assert.equal(await auth.countUsers(db), 2);
  });

  await ok('agent accounts cannot log in by password', async () => {
    const db = new FakeDb();
    const agent = await auth.createUser(db, {
      username: 'bot', displayName: 'Bot', roles: ['engineer'], kind: 'agent',
    });
    assert.equal(agent.ok, true);
    const attempt = await auth.login(db, { username: 'bot', password: 'anything at all' });
    assert.equal(attempt.ok, false);
    assert.equal(attempt.status, 401);
    assert.equal(attempt.error, 'invalid_credentials');
    // Even a password hash left on the row must not let an agent in:
    // the kind check is the rule, not the missing hash.
    db.users[0].password_hash = auth.hashPassword('correct horse battery staple');
    const withHash = await auth.login(db, { username: 'bot', password: 'correct horse battery staple' });
    assert.equal(withHash.ok, false);
    assert.equal(withHash.status, 401);
  });

  await ok('password reset is refused for agent accounts', async () => {
    const db = new FakeDb();
    const agent = await auth.createUser(db, {
      username: 'bot', displayName: 'Bot', roles: ['engineer'], kind: 'agent',
    });
    const refused = await auth.resetPassword(db, agent.user.id, 'new password here');
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 400);
    assert.equal(refused.error, 'agent_no_password');
  });

  await ok('changing kind to agent clears the password and sessions; back to human needs a reset', async () => {
    const db = new FakeDb();
    const created = await auth.createUser(db, {
      username: 'dev', password: 'old password here', displayName: 'Dev', roles: ['engineer'],
    });
    const logged = await auth.login(db, { username: 'dev', password: 'old password here' });
    assert.equal(logged.ok, true);
    const toAgent = await auth.updateUser(db, created.user.id, { kind: 'agent' });
    assert.equal(toAgent.ok, true);
    assert.equal(toAgent.user.kind, 'agent');
    const raw = await auth.findUserByUsername(db, 'dev');
    assert.equal(raw.password_hash, null);
    assert.equal(await auth.authenticate(db, logged.token), null);
    assert.equal((await auth.login(db, { username: 'dev', password: 'old password here' })).ok, false);
    // Back to human: the account still has no password until reset.
    const toHuman = await auth.updateUser(db, created.user.id, { kind: 'human' });
    assert.equal(toHuman.ok, true);
    assert.equal(toHuman.user.kind, 'human');
    assert.equal((await auth.login(db, { username: 'dev', password: 'old password here' })).ok, false);
    const reset = await auth.resetPassword(db, created.user.id, 'new password here');
    assert.equal(reset.ok, true);
    assert.equal((await auth.login(db, { username: 'dev', password: 'new password here' })).ok, true);
    const badKind = await auth.updateUser(db, created.user.id, { kind: 'robot' });
    assert.equal(badKind.ok, false);
    assert.equal(badKind.status, 400);
  });

  await ok('createAgent creates an agent with its first key, shown once', async () => {
    const db = new FakeDb();
    const created = await auth.createAgent(db, {
      username: 'worker-1', displayName: 'Worker One', role: 'engineer',
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.status, 201);
    assert.equal(created.user.kind, 'agent');
    assert.deepEqual(created.user.roles, ['engineer']);
    assert.equal(created.user.project_id, null);
    assert.ok(created.key.startsWith('rl_'), 'key has the rl_ prefix');
    assert.equal(created.key.length, 35, 'rl_ + 32 hex chars');
    const raw = await auth.findUserByUsername(db, 'worker-1');
    assert.equal(raw.password_hash, null);
    // The key is stored hashed, and the list never shows the full key.
    const stored = db.apiKeys[0];
    assert.ok(stored.key_hash.startsWith('scrypt$'));
    assert.ok(!stored.key_hash.includes(created.key));
    const listed = await auth.listApiKeys(db, created.user.id);
    assert.equal(listed.keys.length, 1);
    assert.equal('key' in listed.keys[0], false);
    // The agent cannot log in by password.
    assert.equal((await auth.login(db, { username: 'worker-1', password: 'anything at all' })).ok, false);
    // Bad role, unknown project and duplicate username are rejected.
    const badRole = await auth.createAgent(db, { username: 'worker-2', displayName: 'W', role: 'admin' });
    assert.equal(badRole.ok, false);
    assert.equal(badRole.status, 400);
    const unknownProject = await auth.createAgent(db, {
      username: 'worker-3', displayName: 'W', role: 'engineer', projectId: 'no-such-project',
    });
    assert.equal(unknownProject.ok, false);
    assert.equal(unknownProject.status, 400);
    assert.equal(unknownProject.error, 'unknown_project');
    const duplicate = await auth.createAgent(db, {
      username: 'WORKER-1', displayName: 'W', role: 'tester',
    });
    assert.equal(duplicate.ok, false);
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.error, 'username_taken');
    assert.equal(await auth.countUsers(db), 1);
  });

  await ok('generated key names always fit 64 chars; manual over-long names still 400 (ticket 68d55f2d)', async () => {
    // Short usernames keep the plain "<username> key" name.
    assert.equal(auth.defaultApiKeyName('worker-1'), 'worker-1 key');
    assert.equal(auth.defaultApiKeyName('a'.repeat(60)), `${'a'.repeat(60)} key`);
    // Long usernames are fitted deterministically with a hash.
    const longA = 'youtube-onboarding-verify-20261213-video-production-video_producer';
    const longB = 'youtube-onboarding-verify-20261213-video-production-video_producex';
    const fittedA = auth.defaultApiKeyName(longA);
    assert.ok(fittedA.length <= 64, `fitted key name ${fittedA} fits`);
    assert.ok(fittedA.endsWith(' key'));
    assert.equal(auth.defaultApiKeyName(longA), fittedA, 'deterministic');
    assert.notEqual(auth.defaultApiKeyName(longB), fittedA, 'distinct long usernames, distinct key names');
    // A manually created agent with a maximum-length username
    // still gets its first key (the derived name is fitted).
    const db = new FakeDb();
    const username = 'a'.repeat(64);
    const created = await auth.createAgent(db, {
      username, displayName: 'Long Name Agent', role: 'engineer',
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.ok(db.apiKeys[0].name.length <= 64, 'first key name fits');
    assert.equal(db.apiKeys[0].name, auth.defaultApiKeyName(username));
    // A user-supplied over-long key name keeps the clean 400 —
    // only generated names are auto-fitted.
    const manual = await auth.createApiKey(db, {
      userId: created.user.id, name: 'x'.repeat(65),
    });
    assert.equal(manual.ok, false);
    assert.equal(manual.status, 400);
    assert.match(manual.message, /at most 64 characters/);
  });

  await ok('createAgent accepts a roles array and stores all of them (ticket bc283a0b)', async () => {
    const db = new FakeDb();
    const created = await auth.createAgent(db, {
      username: 'multi-1', displayName: 'Multi One', roles: ['engineer', 'reviewer'],
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.status, 201);
    assert.deepEqual(created.user.roles, ['engineer', 'reviewer']);
    assert.ok(created.key.startsWith('rl_'), 'key has the rl_ prefix');
    // Zero roles and a non-workflow role are rejected.
    const empty = await auth.createAgent(db, { username: 'multi-2', displayName: 'M', roles: [] });
    assert.equal(empty.ok, false);
    assert.equal(empty.status, 400);
    const badRole = await auth.createAgent(db, { username: 'multi-3', displayName: 'M', roles: ['engineer', 'admin'] });
    assert.equal(badRole.ok, false);
    assert.equal(badRole.status, 400);
    // Duplicate roles are stored once.
    const dupes = await auth.createAgent(db, { username: 'multi-4', displayName: 'M', roles: ['engineer', 'engineer'] });
    assert.equal(dupes.ok, true, JSON.stringify(dupes));
    assert.deepEqual(dupes.user.roles, ['engineer']);
    // The legacy single-role shape still works.
    const legacy = await auth.createAgent(db, { username: 'multi-5', displayName: 'M', role: 'tester' });
    assert.equal(legacy.ok, true, JSON.stringify(legacy));
    assert.deepEqual(legacy.user.roles, ['tester']);
  });

  await ok('listUsersWithKeyStatus reports key status for agents only', async () => {
    const db = new FakeDb();
    const human = await auth.createUser(db, {
      username: 'dylan', password: 'correct horse battery staple', displayName: 'Dylan', roles: ['admin', 'pm'],
    });
    const withKey = await auth.createAgent(db, { username: 'eng-1', displayName: 'Eng', role: 'engineer' });
    const revokedOnly = await auth.createAgent(db, { username: 'eng-2', displayName: 'Eng', role: 'engineer' });
    // An agent with no key at all: created directly, not via
    // createAgent (which always issues a first key).
    const noKey = await auth.createUser(db, {
      username: 'eng-3', displayName: 'Eng', roles: ['engineer'], kind: 'agent',
    });
    // Mark the first agent's key as used; revoke the second agent's key.
    db.apiKeys[0].last_used_at = '2026-11-13T10:00:00.000Z';
    db.apiKeys[1].revoked_at = '2026-11-13T11:00:00.000Z';
    const list = await auth.listUsersWithKeyStatus(db);
    assert.equal(list.length, 4);
    const byName = Object.fromEntries(list.map((u) => [u.username, u]));
    assert.equal(byName.dylan.key_status, null);
    assert.deepEqual(byName['eng-1'].key_status, { has_active_key: true, last_used_at: '2026-11-13T10:00:00.000Z' });
    assert.deepEqual(byName['eng-2'].key_status, { has_active_key: false, last_used_at: null });
    assert.deepEqual(byName['eng-3'].key_status, { has_active_key: false, last_used_at: null });
    assert.equal(human.user.kind, 'human');
    assert.equal(withKey.user.kind, 'agent');
    assert.equal(noKey.user.kind, 'agent');
    assert.equal(revokedOnly.user.kind, 'agent');
  });

  // createAgentTx skipKey (ticket 20559c3f, D2): pre-provisioning
  // creates the account WITHOUT a key; the default still creates
  // one, so every existing caller is unchanged.
  await ok('createAgentTx with skipKey creates the account with no key', async () => {
    const db = new FakeDb();
    const created = await auth.createAgentTx(db, {
      username: 'acme-support-tester', displayName: 'Acme Support Tester', role: 'tester', projectId: 'proj-1', skipKey: true,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.status, 201);
    assert.equal(created.user.username, 'acme-support-tester');
    assert.equal(created.user.kind, 'agent');
    assert.equal('key' in created, false, 'the result carries no key property at all');
    assert.equal(db.apiKeys.length, 0, 'no key row was created');
    // The default still creates a key, exactly as before.
    const withKey = await auth.createAgentTx(db, {
      username: 'acme-support-engineer', displayName: 'Acme Support Engineer', role: 'engineer', projectId: 'proj-1',
    });
    assert.equal(withKey.ok, true, JSON.stringify(withKey));
    assert.ok(withKey.key.startsWith('rl_'));
    assert.equal(db.apiKeys.length, 1);
  });

  // Ticket 46af7899: the acting admin is recorded as the new key's
  // created_by, through createAgentTx and createAgent.
  await ok('createAgentTx and createAgent record the acting admin as created_by', async () => {
    const db = new FakeDb();
    const admin = await auth.createUser(db, {
      username: 'dylan', password: 'correct horse battery staple', displayName: 'Dylan', roles: ['admin', 'pm'],
    });
    const withAdmin = await auth.createAgentTx(db, {
      username: 'acme-support-engineer', displayName: 'Acme Support Engineer', role: 'engineer', projectId: 'proj-1', createdBy: admin.user.id,
    });
    assert.equal(withAdmin.ok, true, JSON.stringify(withAdmin));
    assert.equal(db.apiKeys[0].created_by, admin.user.id, 'createAgentTx records the admin');
    const listed = await auth.listApiKeys(db, withAdmin.user.id);
    assert.equal(listed.keys[0].created_by_name, 'Dylan');
    // Without an actor the key is still issued, with no issuer.
    const plain = await auth.createAgent(db, {
      username: 'worker-1', displayName: 'Worker One', role: 'tester',
    });
    assert.equal(plain.ok, true, JSON.stringify(plain));
    assert.equal(db.apiKeys[1].created_by, null, 'no actor, no issuer');
    const withActor = await auth.createAgent(db, {
      username: 'worker-2', displayName: 'Worker Two', role: 'tester', actorId: admin.user.id,
    });
    assert.equal(withActor.ok, true, JSON.stringify(withActor));
    assert.equal(db.apiKeys[2].created_by, admin.user.id, 'createAgent records the actor');
  });

  await ok('S1: createAgent into a Project joins its default Workspace and scopes the key (ticket f9f34724)', async () => {
    const db = new FakeDb();
    const admin = await auth.createUser(db, {
      username: 'dylan', password: 'correct horse battery staple', displayName: 'Dylan', roles: ['admin', 'pm'],
    });
    db.projects.push({ id: 'proj-1', name: 'Relay', workflow_id: 'wf-default' });
    db.workflows.push({ id: 'wf-default', project_id: null, name: 'Default' });
    const created = await auth.createAgent(db, {
      username: 'relay-engineer', displayName: 'Relay Engineer', role: 'engineer',
      projectId: 'proj-1', actorId: admin.user.id,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(db.workspaces.length, 1, 'default Workspace provisioned');
    const ws = db.workspaces[0];
    assert.equal(ws.project_id, 'proj-1');
    assert.equal(ws.is_default, true);
    assert.equal(db.apiKeys[0].workspace_id, ws.id, 'first key is scoped to the default Workspace');
    const memberIds = db.workspaceMembers.map((m) => m.user_id).sort();
    assert.deepEqual(memberIds, [admin.user.id, created.user.id].sort(),
      'human admin and the new agent are members');
    const agentAssignments = db.workspaceRoleAssignments.filter((a) => a.user_id === created.user.id);
    assert.deepEqual(agentAssignments.map((a) => [a.workflow_id, a.role]), [['wf-default', 'engineer']]);
    const adminAssignments = db.workspaceRoleAssignments.filter((a) => a.user_id === admin.user.id);
    assert.deepEqual(adminAssignments.map((a) => a.role), ['pm'], 'admin is an account role, never an assignment');
  });

  await ok('S1: requireAuth attaches the actor context; a scoped key carries its Workspace (ticket f9f34724)', async () => {
    const db = new FakeDb();
    db.projects.push({ id: 'proj-1', name: 'Relay', workflow_id: 'wf-default' });
    db.workflows.push({ id: 'wf-default', project_id: null, name: 'Default' });
    const created = await auth.createAgent(db, {
      username: 'relay-engineer', displayName: 'Relay Engineer', role: 'engineer', projectId: 'proj-1',
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const middleware = auth.requireAuth(db);
    const req = { headers: { 'x-api-key': created.key } };
    const res = fakeRes();
    let nextCalled = false;
    await middleware(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
    assert.equal(req.authType, 'api_key');
    assert.equal(req.actor.user_id, created.user.id);
    assert.equal(req.actor.key_workspace_id, db.workspaces[0].id, 'key scope reaches the actor context');
    assert.equal(req.actor.memberships.length, 1);
    assert.equal(req.actor.memberships[0].workspace_id, db.workspaces[0].id);
    assert.deepEqual(req.actor.role_assignments.map((a) => a.role), ['engineer']);
    // authenticateApiKey still returns just the user (compat), and
    // the record form exposes the scope.
    const who = await auth.authenticateApiKey(db, created.key);
    assert.equal(who.username, 'relay-engineer');
    const record = await auth.authenticateApiKeyRecord(db, created.key);
    assert.equal(record.keyWorkspaceId, db.workspaces[0].id);
  });

  await ok('S1: requireAuth still authenticates when the Workspace tables are missing (ticket f9f34724)', async () => {
    // Regression test for the first-round review FAIL: actor-context
    // resolution must never fail authentication. initDb() is not
    // awaited and the server listens immediately, so while migration
    // 036 has not finished (or if it failed) workspace_members /
    // workspace_role_assignments may not exist; a valid session and
    // a valid API key must still authenticate exactly as before S1,
    // with a degraded empty actor context (key scope preserved).
    const db = new FakeDb();
    await auth.createFirstAdmin(db, { username: 'dylan', password: 'correct horse battery staple', displayName: 'Dylan' });
    const logged = await auth.login(db, { username: 'dylan', password: 'correct horse battery staple' });
    db.projects.push({ id: 'proj-1', name: 'Relay', workflow_id: 'wf-default' });
    db.workflows.push({ id: 'wf-default', project_id: null, name: 'Default' });
    const created = await auth.createAgent(db, {
      username: 'relay-engineer', displayName: 'Relay Engineer', role: 'engineer', projectId: 'proj-1',
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const scopedWorkspaceId = db.workspaces[0].id;

    // Simulate the missing Workspace tables: every actor-context
    // query throws the way Postgres would before 036 lands.
    const realQuery = db.query.bind(db);
    db.query = async (text, params) => {
      if (/workspace_members|workspace_role_assignments/.test(text)) {
        throw new Error('relation "workspace_members" does not exist');
      }
      return realQuery(text, params);
    };
    const loggedErrors = [];
    setLogSink((text) => { loggedErrors.push(text); });
    try {
      const middleware = auth.requireAuth(db);

      // Session path: valid token still attaches the user.
      const sessionReq = fakeReq(logged.token);
      const sessionRes = fakeRes();
      let sessionNext = null;
      await middleware(sessionReq, sessionRes, (err) => { sessionNext = err || 'ok'; });
      assert.equal(sessionNext, 'ok', 'session auth must not take the error path');
      assert.equal(sessionReq.user.username, 'dylan');
      assert.equal(sessionReq.authType, 'session');
      assert.deepEqual(sessionReq.actor.memberships, []);
      assert.deepEqual(sessionReq.actor.role_assignments, []);
      assert.equal(sessionReq.actor.key_workspace_id, null);

      // API-key path: valid scoped key still attaches the user and
      // keeps its Workspace scope in the degraded context.
      const keyReq = { headers: { 'x-api-key': created.key } };
      const keyRes = fakeRes();
      let keyNext = null;
      await middleware(keyReq, keyRes, (err) => { keyNext = err || 'ok'; });
      assert.equal(keyNext, 'ok', 'API-key auth must not take the error path');
      assert.equal(keyReq.user.username, 'relay-engineer');
      assert.equal(keyReq.authType, 'api_key');
      assert.deepEqual(keyReq.actor.memberships, []);
      assert.deepEqual(keyReq.actor.role_assignments, []);
      assert.equal(keyReq.actor.key_workspace_id, scopedWorkspaceId, 'key scope survives degradation');
    } finally {
      setLogSink(null);
    }
    assert.equal(loggedErrors.length, 2, 'each degraded resolution is logged');
    assert.ok(loggedErrors.every((line) => {
      const parsed = JSON.parse(line);
      return parsed.level === 'error'
        && parsed.msg.includes('actor context resolution failed');
    }));
  });

  await ok('S1: createApiKey validates an explicit Workspace scope (ticket f9f34724)', async () => {
    const db = new FakeDb();
    const agent = await auth.createUser(db, {
      username: 'agent-1', displayName: 'Agent One', roles: ['engineer'], kind: 'agent',
    });
    const bad = await auth.createApiKey(db, { userId: agent.user.id, name: '', workspaceId: 'no-such-workspace' });
    assert.equal(bad.ok, false);
    assert.equal(bad.status, 400);
    assert.equal(bad.error, 'unknown_workspace');
    assert.equal(db.apiKeys.length, 0, 'the rejected key was not stored');
    db.workspaces.push({
      id: 'ws-1', project_id: 'proj-1', name: 'Default', is_default: true, created_by: 'system',
    });
    const scoped = await auth.createApiKey(db, { userId: agent.user.id, name: '', workspaceId: 'ws-1' });
    assert.equal(scoped.ok, true, JSON.stringify(scoped));
    assert.equal(scoped.key.workspace_id, 'ws-1');
    const unscoped = await auth.createApiKey(db, { userId: agent.user.id, name: '' });
    assert.equal(unscoped.key.workspace_id, null, 'omitted scope stays legacy-unscoped until backfill');
  });


  await ok('S2: createApiKey defaults the scope to the owner Project default Workspace (ticket fdc8d948)', async () => {
    // Since S2 a NULL-scope key reaches legacy-unscoped data only,
    // so a key issued without an explicit scope for a Project agent
    // must land scoped to that Project's default Workspace —
    // otherwise admin-issued and rotated duty keys would lock the
    // agent out of its own Workspace.
    const db = new FakeDb();
    db.projects.push({ id: 'proj-1', name: 'Relay', workflow_id: 'wf-default' });
    db.workflows.push({ id: 'wf-default', project_id: null, name: 'Default' });
    const created = await auth.createAgent(db, {
      username: 'relay-engineer', displayName: 'Relay Engineer', role: 'engineer', projectId: 'proj-1',
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const second = await auth.createApiKey(db, { userId: created.user.id, name: 'second' });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.key.workspace_id, db.workspaces[0].id, 'default scope is the Project default Workspace');
    // Owner with no Project: still legacy-unscoped (decision 6).
    const drifter = await auth.createUser(db, {
      username: 'drifter', displayName: 'Drifter', roles: ['engineer'], kind: 'agent',
    });
    const drifterKey = await auth.createApiKey(db, { userId: drifter.user.id, name: '' });
    assert.equal(drifterKey.key.workspace_id, null);
  });

  await ok('S2: actor context carries auth_type, and degraded only when resolution failed (ticket fdc8d948)', async () => {
    const db = new FakeDb();
    await auth.createFirstAdmin(db, { username: 'dylan', password: 'correct horse battery staple', displayName: 'Dylan' });
    const logged = await auth.login(db, { username: 'dylan', password: 'correct horse battery staple' });
    db.projects.push({ id: 'proj-1', name: 'Relay', workflow_id: 'wf-default' });
    db.workflows.push({ id: 'wf-default', project_id: null, name: 'Default' });
    const created = await auth.createAgent(db, {
      username: 'relay-engineer', displayName: 'Relay Engineer', role: 'engineer', projectId: 'proj-1',
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const middleware = auth.requireAuth(db);
    const sessionReq = fakeReq(logged.token);
    await middleware(sessionReq, fakeRes(), () => {});
    assert.equal(sessionReq.actor.auth_type, 'session');
    assert.equal(sessionReq.actor.degraded, undefined);
    const keyReq = { headers: { 'x-api-key': created.key } };
    await middleware(keyReq, fakeRes(), () => {});
    assert.equal(keyReq.actor.auth_type, 'api_key');
    assert.equal(keyReq.actor.degraded, undefined);
    // Missing Workspace tables: degraded flag set, auth still works.
    const realQuery = db.query.bind(db);
    db.query = async (text, params) => {
      if (/workspace_members|workspace_role_assignments/.test(text)) {
        throw new Error('relation "workspace_members" does not exist');
      }
      return realQuery(text, params);
    };
    const realConsoleError = console.error;
    console.error = () => {};
    try {
      const degradedReq = { headers: { 'x-api-key': created.key } };
      await middleware(degradedReq, fakeRes(), () => {});
      assert.equal(degradedReq.actor.auth_type, 'api_key');
      assert.equal(degradedReq.actor.degraded, true);
      assert.equal(degradedReq.actor.key_workspace_id, db.workspaces[0].id);
    } finally {
      console.error = realConsoleError;
    }
  });

  await ok('S3 fix: createAgent with an explicit non-included workflow is rejected, nothing created (ticket 0dec4b81)', async () => {
    const db = new FakeDb();
    db.projects.push({ id: 'proj-1', name: 'YouTube', workflow_id: 'wf-prod' });
    db.workflows.push(
      { id: 'wf-prod', project_id: 'proj-1', name: 'Video Production' },
      { id: 'wf-topic', project_id: 'proj-1', name: 'Topic Selection' },
      { id: 'wf-foreign', project_id: 'proj-2', name: 'Foreign flow' },
    );
    // Explicitly addressing a workflow the Project does not include
    // must not silently fall back to the chosen slot.
    const rejected = await auth.createAgent(db, {
      username: 'yt-pm-x', displayName: 'YT PM X', role: 'pm',
      projectId: 'proj-1', workflowId: 'wf-foreign',
    });
    assert.deepEqual([rejected.ok, rejected.status, rejected.error], [false, 404, 'workflow_not_found']);
    assert.equal(db.users.length, 0, 'no agent created');
    assert.equal(db.apiKeys.length, 0, 'no key minted');
    assert.equal(db.workspaceRoleAssignments.length, 0, 'no slot granted');
    // An explicit included workflow grants exactly that slot.
    const created = await auth.createAgent(db, {
      username: 'yt-topic-pm', displayName: 'YT Topic PM', role: 'pm',
      projectId: 'proj-1', workflowId: 'wf-topic',
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.deepEqual(
      db.workspaceRoleAssignments.map((a) => [a.workflow_id, a.role]),
      [['wf-topic', 'pm']],
    );
  });


  await ok('9d47da27: deleteUser keeps the owner on published/feedback tickets, unassigns non-terminal', async () => {
    const db = new FakeDb();
    const admin = await auth.createFirstAdmin(db, { username: 'dylan', password: 'correct horse battery staple', displayName: 'Dylan' });
    const dev = await auth.createUser(db, {
      username: 'dev', password: 'correct horse battery staple', displayName: 'Dev', roles: ['engineer'],
    });
    db.workflows.push({
      id: 'wf-pub', project_id: 'proj-1', name: 'Publish flow',
      states: [
        { code: 'producing', is_start: true, is_terminal: false },
        { code: 'published', is_start: false, is_terminal: true },
        { code: 'feedback', is_start: false, is_terminal: true },
      ],
      transitions: [
        { from: 'producing', to: 'published', role: 'engineer' },
        { from: 'producing', to: 'feedback', role: 'engineer' },
      ],
      roles: {
        producing: { role: 'engineer', responsibilities: 'Produce' },
        published: { role: null, responsibilities: 'Done' },
        feedback: { role: null, responsibilities: 'Done' },
      },
    });
    db.tickets.push({ id: 'ticket-1', assignee_id: dev.user.id, status: 'producing', workflow_id: 'wf-pub' });
    db.tickets.push({ id: 'ticket-2', assignee_id: dev.user.id, status: 'published', workflow_id: 'wf-pub' });
    db.tickets.push({ id: 'ticket-3', assignee_id: dev.user.id, status: 'feedback', workflow_id: 'wf-pub' });
    db.tickets.push({ id: 'ticket-4', assignee_id: dev.user.id, status: 'cancelled', workflow_id: 'wf-pub' });
    const removed = await auth.deleteUser(db, dev.user.id, admin.user.id);
    assert.equal(removed.ok, true);
    assert.equal(db.tickets[0].assignee_id, null, 'non-terminal returns to the queue');
    assert.equal(db.tickets[1].assignee_id, dev.user.id, 'published keeps its owner');
    assert.equal(db.tickets[2].assignee_id, dev.user.id, 'feedback keeps its owner');
    assert.equal(db.tickets[3].assignee_id, dev.user.id, 'cancelled keeps its owner');
  });

  console.log(`\n${passed} auth service tests passed.`);
}

main();
