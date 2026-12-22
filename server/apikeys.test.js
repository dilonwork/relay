// Relay API key unit tests (no live database needed).
// Run: node server/apikeys.test.js
// Covers: key creation (full key shown once, only a hash stored), key
// authentication and role inheritance, revocation, admin-endpoint
// gating for key callers, and that session auth is unchanged.
// The service is tested against an in-memory FakeDb implementing the same
// { query, withTransaction } interface as server/database.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const auth = require('./auth.js');

let passed = 0;
function ok(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((err) => { console.error(`  ✗ ${name}\n    ${err.message}`); process.exitCode = 1; });
}

// In-memory stand-in for the pg pool: understands exactly the SQL statements
// the API key service issues (plus the user statements it needs), nothing else.
class FakeDb {
  constructor() {
    this.users = [];
    this.apiKeys = [];
    this.sessions = [];
    this.seq = 0;
    this.workspaces = [];
    this.workspaceMembers = [];
    this.workspaceRoleAssignments = [];
    this.projects = [];
    this.workflows = [];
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
    if (sql.startsWith('SELECT * FROM api_keys WHERE user_id = $1')) {
      const matches = this.apiKeys
        .filter((k) => k.user_id === params[0])
        .sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
      return { rows: matches.map((k) => ({ ...k })) };
    }
    if (sql.startsWith('SELECT * FROM api_keys WHERE id = $1')) {
      const k = this.apiKeys.find((x) => x.id === params[0]);
      return { rows: k ? [{ ...k }] : [] };
    }
    if (sql.startsWith('UPDATE api_keys SET revoked_at')) {
      const k = this.apiKeys.find((x) => x.id === params[0]);
      if (!k) return { rows: [] };
      k.revoked_at = new Date().toISOString();
      return { rows: [{ ...k }] };
    }
    if (sql.startsWith('UPDATE api_keys SET last_used_at')) {
      const k = this.apiKeys.find((x) => x.id === params[0]);
      if (k) k.last_used_at = new Date().toISOString();
      return { rows: [] };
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
    if (sql.startsWith('DELETE FROM sessions WHERE expires_at < NOW()')) {
      const now = Date.now();
      this.sessions = this.sessions.filter((x) => new Date(x.expires_at).getTime() >= now);
      return { rows: [] };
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
    const snap = JSON.stringify({ users: this.users, apiKeys: this.apiKeys, workspaces: this.workspaces, workspaceMembers: this.workspaceMembers, workspaceRoleAssignments: this.workspaceRoleAssignments, sessions: this.sessions });
    try {
      return await fn(this);
    } catch (err) {
      const restored = JSON.parse(snap);
      this.users = restored.users;
      this.apiKeys = restored.apiKeys;
      this.workspaces = restored.workspaces;
      this.workspaceMembers = restored.workspaceMembers;
      this.workspaceRoleAssignments = restored.workspaceRoleAssignments;
      this.sessions = restored.sessions;
      throw err;
    }
  }
}

function fakeReq({ bearer, apiKey } = {}) {
  const headers = {};
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  if (apiKey) headers['x-api-key'] = apiKey;
  return { headers };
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

const PASSWORD = 'correct horse battery staple';

async function main() {
  console.log('Relay API key tests:');

  await ok('create returns the full key once; only a scrypt hash is stored', async () => {
    const db = new FakeDb();
    const user = await auth.createUser(db, {
      username: 'agent-1', displayName: 'Agent One', roles: ['engineer'], kind: 'agent',
    });
    const created = await auth.createApiKey(db, { userId: user.user.id, name: 'decomposer' });
    assert.equal(created.ok, true);
    assert.equal(created.status, 201);
    assert.ok(created.key.key.startsWith('rl_'), 'key has the rl_ prefix');
    assert.equal(created.key.key.length, 35, 'rl_ + 32 hex chars');
    assert.equal(created.key.key_prefix, created.key.key.slice(0, 7));
    assert.equal('key_hash' in created.key, false, 'create response never carries the hash');
    const stored = db.apiKeys[0];
    assert.ok(stored.key_hash.startsWith('scrypt$'));
    assert.ok(!stored.key_hash.includes(created.key.key));
    assert.equal(auth.verifyPassword(created.key.key, stored.key_hash), true);
    // The list view never includes the hash or the full key.
    const listed = await auth.listApiKeys(db, user.user.id);
    assert.equal(listed.ok, true);
    assert.equal(listed.keys.length, 1);
    assert.equal('key_hash' in listed.keys[0], false);
    assert.equal('key' in listed.keys[0], false);
    assert.equal(listed.keys[0].key_prefix, created.key.key_prefix);
    assert.equal(listed.keys[0].name, 'decomposer');
  });

  await ok('a key can be issued for a video_producer account (ticket de601e61)', async () => {
    const db = new FakeDb();
    const user = await auth.createUser(db, {
      username: 'vp-1', displayName: 'Video Producer One', roles: ['video_producer'], kind: 'agent',
    });
    assert.equal(user.ok, true, JSON.stringify(user));
    const created = await auth.createApiKey(db, { userId: user.user.id, name: 'producer' });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.status, 201);
    assert.ok(created.key.key.startsWith('rl_'), 'key has the rl_ prefix');
  });

  // Ticket 46af7899: the issuing admin is recorded on each key, and
  // the list endpoint resolves the admin's name for the key page.
  await ok('createApiKey records the issuing admin; the list shows the issuer name, unknown when none', async () => {
    const db = new FakeDb();
    const admin = await auth.createUser(db, {
      username: 'dylan', password: 'correct horse battery staple', displayName: 'Dylan', roles: ['admin', 'pm'],
    });
    const agent = await auth.createUser(db, {
      username: 'agent-1', displayName: 'Agent One', roles: ['engineer'], kind: 'agent',
    });
    const issued = await auth.createApiKey(db, { userId: agent.user.id, name: 'first', createdBy: admin.user.id });
    assert.equal(issued.ok, true, JSON.stringify(issued));
    assert.equal(db.apiKeys[0].created_by, admin.user.id, 'the issuing admin is recorded');
    const listed = await auth.listApiKeys(db, agent.user.id);
    assert.equal(listed.keys.length, 1);
    assert.equal(listed.keys[0].created_by, admin.user.id);
    assert.equal(listed.keys[0].created_by_name, 'Dylan', 'the issuer name is resolved');
    // No issuer: old rows stay NULL and the list reports no name.
    const plain = await auth.createApiKey(db, { userId: agent.user.id, name: 'second' });
    assert.equal(plain.ok, true, JSON.stringify(plain));
    assert.equal(db.apiKeys[1].created_by, null, 'omitted createdBy stays NULL');
    const listed2 = await auth.listApiKeys(db, agent.user.id);
    assert.equal(listed2.keys.length, 2);
    const second = listed2.keys.find((k) => k.name === 'second');
    assert.equal(second.created_by, null);
    assert.equal(second.created_by_name, null, 'no issuer, no name');
    // A createdBy that is not a user is a 404, not a database error.
    const bad = await auth.createApiKey(db, { userId: agent.user.id, name: 'bad', createdBy: 'no-such-user' });
    assert.equal(bad.ok, false);
    assert.equal(bad.status, 404);
    assert.equal(bad.error, 'user_not_found');
    assert.equal(db.apiKeys.length, 2, 'the rejected key was not stored');
  });

  await ok('a valid key authenticates and inherits the account roles', async () => {
    const db = new FakeDb();
    const user = await auth.createUser(db, {
      username: 'agent-1', displayName: 'Agent One', roles: ['engineer', 'reviewer'], kind: 'agent',
    });
    const created = await auth.createApiKey(db, { userId: user.user.id, name: '' });
    const who = await auth.authenticateApiKey(db, created.key.key);
    assert.equal(who.username, 'agent-1');
    assert.deepEqual(who.roles, ['engineer', 'reviewer']);
    assert.equal('password_hash' in who, false);
    // The middleware accepts the key and marks how the caller authenticated.
    const middleware = auth.requireAuth(db);
    const req = fakeReq({ apiKey: created.key.key });
    const res = fakeRes();
    let nextCalled = false;
    await middleware(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
    assert.equal(req.user.username, 'agent-1');
    assert.equal(req.authType, 'api_key');
    assert.equal(req.token, null);
    // A session still authenticates the same way, marked as a session —
    // sessions belong to humans, so this login uses a human account.
    const human = await auth.createUser(db, {
      username: 'dev-1', password: PASSWORD, displayName: 'Dev One', roles: ['engineer'],
    });
    const logged = await auth.login(db, { username: 'dev-1', password: PASSWORD });
    assert.equal(logged.ok, true);
    const sessionReq = fakeReq({ bearer: logged.token });
    const sessionRes = fakeRes();
    nextCalled = false;
    await middleware(sessionReq, sessionRes, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
    assert.equal(sessionReq.authType, 'session');
    assert.equal(human.user.kind, 'human');
    // last_used_at was recorded on the key use.
    assert.ok(db.apiKeys[0].last_used_at, 'last use recorded');
  });

  await ok('a revoked key authenticates nothing; revocation is idempotent', async () => {
    const db = new FakeDb();
    const user = await auth.createUser(db, {
      username: 'agent-1', displayName: 'Agent One', roles: ['engineer'], kind: 'agent',
    });
    const created = await auth.createApiKey(db, { userId: user.user.id, name: '' });
    const revoked = await auth.revokeApiKey(db, created.key.id);
    assert.equal(revoked.ok, true);
    assert.ok(revoked.key.revoked_at);
    assert.equal(await auth.authenticateApiKey(db, created.key.key), null);
    const middleware = auth.requireAuth(db);
    const res = fakeRes();
    let nextCalled = false;
    await middleware(fakeReq({ apiKey: created.key.key }), res, () => { nextCalled = true; });
    assert.equal(res.statusCode, 401);
    assert.equal(nextCalled, false);
    // Revoking again is fine; revoking a missing key is 404.
    const again = await auth.revokeApiKey(db, created.key.id);
    assert.equal(again.ok, true);
    const missing = await auth.revokeApiKey(db, 'no-such-key');
    assert.equal(missing.status, 404);
    assert.equal(missing.error, 'api_key_not_found');
  });

  await ok('a key cannot use admin endpoints unless its account is admin', async () => {
    const db = new FakeDb();
    // The admin key belongs to an agent account holding the admin
    // role: human accounts (like the first admin from setup) cannot
    // have API keys at all, so their keys cannot reach admin
    // endpoints either — the role check below is the same either way.
    const admin = await auth.createUser(db, {
      username: 'admin-agent', displayName: 'Admin Agent', roles: ['admin', 'pm'], kind: 'agent',
    });
    assert.equal(admin.ok, true);
    const dev = await auth.createUser(db, {
      username: 'agent-1', displayName: 'Agent One', roles: ['engineer'], kind: 'agent',
    });
    const devKey = await auth.createApiKey(db, { userId: dev.user.id, name: '' });
    const adminKey = await auth.createApiKey(db, { userId: admin.user.id, name: '' });
    const middleware = auth.requireAuth(db);
    async function authedReq(key) {
      const req = fakeReq({ apiKey: key });
      const res = fakeRes();
      let nextCalled = false;
      await middleware(req, res, () => { nextCalled = true; });
      assert.equal(nextCalled, true);
      return req;
    }
    const devReq = await authedReq(devKey.key.key);
    const devRes = fakeRes();
    let nextCalled = false;
    auth.requireAdmin(devReq, devRes, () => { nextCalled = true; });
    assert.equal(devRes.statusCode, 403);
    assert.equal(nextCalled, false);
    const adminReq = await authedReq(adminKey.key.key);
    const adminRes = fakeRes();
    nextCalled = false;
    auth.requireAdmin(adminReq, adminRes, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
  });

  await ok('wrong keys and deactivated accounts authenticate nothing', async () => {
    const db = new FakeDb();
    const user = await auth.createUser(db, {
      username: 'agent-1', displayName: 'Agent One', roles: ['engineer'], kind: 'agent',
    });
    const created = await auth.createApiKey(db, { userId: user.user.id, name: '' });
    const full = created.key.key;
    // Same prefix, wrong secret: the candidate lookup finds the row, but
    // the hash does not verify.
    const tampered = full.slice(0, 10) + (full[10] === 'a' ? 'b' : 'a') + full.slice(11);
    assert.equal(await auth.authenticateApiKey(db, tampered), null);
    // Unknown prefix entirely.
    assert.equal(await auth.authenticateApiKey(db, `rl_0000${'a'.repeat(28)}`), null);
    assert.equal(await auth.authenticateApiKey(db, ''), null);
    assert.equal(await auth.authenticateApiKey(db, null), null);
    // Deactivating the account kills the key too.
    await auth.updateUser(db, user.user.id, { isActive: false });
    assert.equal(await auth.authenticateApiKey(db, full), null);
  });

  await ok('create/list for a missing account is 404; key names are validated', async () => {
    const db = new FakeDb();
    const missingCreate = await auth.createApiKey(db, { userId: 'no-such-user', name: '' });
    assert.equal(missingCreate.status, 404);
    assert.equal(missingCreate.error, 'user_not_found');
    const missingList = await auth.listApiKeys(db, 'no-such-user');
    assert.equal(missingList.status, 404);
    const user = await auth.createUser(db, {
      username: 'agent-1', displayName: 'Agent One', roles: ['engineer'], kind: 'agent',
    });
    const longName = await auth.createApiKey(db, { userId: user.user.id, name: 'x'.repeat(65) });
    assert.equal(longName.status, 400);
    assert.equal(longName.error, 'bad_request');
    const unnamed = await auth.createApiKey(db, { userId: user.user.id, name: undefined });
    assert.equal(unnamed.ok, true);
    assert.equal(unnamed.key.name, '');
  });

  await ok('human accounts cannot create API keys', async () => {
    const db = new FakeDb();
    const human = await auth.createUser(db, {
      username: 'dev-1', password: PASSWORD, displayName: 'Dev One', roles: ['engineer'],
    });
    assert.equal(human.user.kind, 'human');
    const refused = await auth.createApiKey(db, { userId: human.user.id, name: '' });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 403);
    assert.equal(refused.error, 'human_no_api_key');
    assert.equal(db.apiKeys.length, 0);
  });

  await ok('a key belonging to a human account authenticates nothing', async () => {
    const db = new FakeDb();
    const human = await auth.createUser(db, {
      username: 'dev-1', password: PASSWORD, displayName: 'Dev One', roles: ['engineer'],
    });
    // A key row for a human, planted directly: createApiKey would
    // refuse, so this is the backstop path in authenticateApiKey —
    // a key created for a human by mistake must not work.
    const fullKey = `rl_${'b'.repeat(32)}`;
    db.apiKeys.push({
      id: 'test-key-planted',
      user_id: human.user.id,
      name: 'planted',
      key_hash: auth.hashPassword(fullKey),
      key_prefix: fullKey.slice(0, 7),
      created_at: new Date().toISOString(),
      last_used_at: null,
      revoked_at: null,
    });
    assert.equal(await auth.authenticateApiKey(db, fullKey), null);
    const middleware = auth.requireAuth(db);
    const res = fakeRes();
    let nextCalled = false;
    await middleware(fakeReq({ apiKey: fullKey }), res, () => { nextCalled = true; });
    assert.equal(res.statusCode, 401);
    assert.equal(nextCalled, false);
  });

  await ok('an admin-role API key cannot manage keys: 403 session_required, nothing created/rotated/revoked (ticket 1640fa7e)', async () => {
    const db = new FakeDb();
    const admin = await auth.createUser(db, {
      username: 'admin-agent', displayName: 'Admin Agent', roles: ['admin', 'pm'], kind: 'agent',
    });
    const dev = await auth.createUser(db, {
      username: 'agent-1', displayName: 'Agent One', roles: ['engineer'], kind: 'agent',
    });
    const adminKey = await auth.createApiKey(db, { userId: admin.user.id, name: '' });
    const devKey = await auth.createApiKey(db, { userId: dev.user.id, name: '' });
    // Authenticate exactly as the routes do: requireAuth resolves the
    // key to its owner (admin role included), then the manage-key
    // gate decides on credential type, not role.
    const req = fakeReq({ apiKey: adminKey.key.key });
    const authRes = fakeRes();
    let authed = false;
    await auth.requireAuth(db)(req, authRes, () => { authed = true; });
    assert.equal(authed, true);
    assert.equal(req.authType, 'api_key');
    assert.ok(req.user.roles.includes('admin'), 'the key owner really holds admin');
    const keysBefore = db.apiKeys.map((k) => ({ id: k.id, revoked_at: k.revoked_at }));
    const res = fakeRes();
    let handlerRan = false;
    auth.requireAdminSession(req, res, () => { handlerRan = true; });
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.error, 'session_required');
    assert.equal(handlerRan, false, 'the manage-key handler never runs');
    assert.ok(!JSON.stringify(res.body).includes(devKey.key.key_prefix), 'no key prefix leaks');
    assert.deepEqual(
      db.apiKeys.map((k) => ({ id: k.id, revoked_at: k.revoked_at })),
      keysBefore,
      'no key created, rotated or revoked by the refused call'
    );
    // The same account over a signed-in session passes the gate:
    // platform operation = session + admin role.
    const sessionRes = fakeRes();
    let sessionPassed = false;
    auth.requireAdminSession(
      { user: req.user, authType: 'session' },
      sessionRes,
      () => { sessionPassed = true; }
    );
    assert.equal(sessionPassed, true);
  });

  await ok('an admin-role API key cannot create users or reset passwords: 403 session_required, nothing created or reset (ticket 1640fa7e)', async () => {
    const db = new FakeDb();
    const admin = await auth.createUser(db, {
      username: 'admin-agent', displayName: 'Admin Agent', roles: ['admin'], kind: 'agent',
    });
    const humanAdmin = await auth.createUser(db, {
      username: 'root-admin', password: PASSWORD, displayName: 'Root Admin', roles: ['admin'],
    });
    const adminKey = await auth.createApiKey(db, { userId: admin.user.id, name: '' });
    const usersBefore = db.users.map((u) => ({ id: u.id, password_hash: u.password_hash }));
    // Both credential-issuing routes sit behind the exact-POST gate
    // mounts (asserted structurally below): authenticate as the
    // admin-role key, run the gate, and the handler — createUser /
    // resetPassword — must never run.
    for (const routePath of ['/api/admin/users', `/api/admin/users/${humanAdmin.user.id}/reset-password`]) {
      const req = fakeReq({ apiKey: adminKey.key.key });
      req.path = routePath;
      let authed = false;
      await auth.requireAuth(db)(req, fakeRes(), () => { authed = true; });
      assert.equal(authed, true);
      assert.equal(req.authType, 'api_key');
      assert.ok(req.user.roles.includes('admin'), 'the key owner really holds admin');
      const res = fakeRes();
      let handlerRan = false;
      auth.requireAdminSession(req, res, () => { handlerRan = true; });
      assert.equal(res.statusCode, 403, routePath);
      assert.equal(res.body.error, 'session_required', routePath);
      assert.equal(handlerRan, false, `handler never runs: ${routePath}`);
    }
    assert.deepEqual(
      db.users.map((u) => ({ id: u.id, password_hash: u.password_hash })),
      usersBefore,
      'no user created and no password reset by the refused calls'
    );
  });

  await ok('every admin manage-key route mounts the session gate before requireAdmin (ticket 1640fa7e)', async () => {
    const indexSrc = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
    const gateAt = indexSrc.indexOf('auth.requireAdminSession');
    const adminAt = indexSrc.indexOf("app.use('/api/admin', auth.requireAdmin)");
    assert.ok(gateAt > -1, 'the manage-key gate is registered');
    assert.ok(adminAt > gateAt, 'the gate mounts before the role-only requireAdmin');
    for (const routePath of [
      '/api/admin/users/agents',
      '/api/admin/users/:id/api-keys',
      '/api/admin/api-keys',
      '/api/admin/projects/:id/onboarding/:role',
    ]) {
      assert.ok(
        indexSrc.includes(`'${routePath}'`),
        `manage-key path is gated: ${routePath}`
      );
    }
    assert.ok(
      indexSrc.includes("app.get('/api/admin/users', auth.requireAdminSession)"),
      'the key-status user list is gated as a key-metadata view'
    );
    // Credential issuance beyond keys (review return): creating a
    // user or resetting a password would let an admin-role key
    // obtain a session, so both exact-POST routes mount the gate
    // before requireAdmin too.
    for (const mount of [
      "app.post('/api/admin/users', auth.requireAdminSession)",
      "app.post('/api/admin/users/:id/reset-password', auth.requireAdminSession)",
    ]) {
      const at = indexSrc.indexOf(mount);
      assert.ok(at > -1, `credential-issuing route is gated: ${mount}`);
      assert.ok(at < adminAt, `gate mount precedes requireAdmin: ${mount}`);
    }
    // The project type flip mints shown-once keys on the external
    // branch, so a PATCH body carrying `type` passes the gate.
    assert.ok(
      indexSrc.includes("app.patch('/api/projects/:id', (req, res, next) => {")
        && indexSrc.includes('req.body.type !== undefined')
        && indexSrc.includes('return auth.requireAdminSession(req, res, next);'),
      'the project type flip is session-gated'
    );
    // The gated prefixes cover the concrete endpoints: create/list
    // per user, the all-keys list, revoke, the onboarding package
    // read and rotate-key all live under them.
    for (const route of [
      "app.post('/api/admin/users/:id/api-keys'",
      "app.get('/api/admin/users/:id/api-keys'",
      "app.get('/api/admin/api-keys'",
      "app.post('/api/admin/api-keys/:id/revoke'",
      "app.get('/api/admin/projects/:id/onboarding/:role'",
      "app.post('/api/admin/projects/:id/onboarding/:role/rotate-key'",
      "app.post('/api/admin/users/agents'",
    ]) {
      assert.ok(indexSrc.includes(route), `endpoint exists under a gated prefix: ${route}`);
    }
  });

  await ok('the client addresses package and rotate by explicit workflow_id (ticket 876916d0)', () => {
    const apiSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'api.ts'), 'utf8');
    // Both onboarding calls carry workflow_id when a workflow is
    // chosen, so a shared role's key handling names the exact slot;
    // the session gate above is unchanged by the addressing.
    const packageAt = apiSrc.indexOf('getOnboardingPackage:');
    const rotateAt = apiSrc.indexOf('rotateOnboardingKey:');
    assert.ok(packageAt !== -1 && rotateAt !== -1, 'both client calls exist');
    assert.ok(
      apiSrc.slice(packageAt, packageAt + 400).includes('?workflow_id=${encodeURIComponent(workflowId)}'),
      'package load passes workflow_id'
    );
    assert.ok(
      apiSrc.slice(rotateAt, rotateAt + 400).includes('rotate-key${workflowId ? `?workflow_id=${encodeURIComponent(workflowId)}`'),
      'rotate passes the same workflow_id'
    );
  });

  console.log(`\n${passed} API key tests passed.`);
}

main();
