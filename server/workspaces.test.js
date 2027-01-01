// Relay Workspace service unit tests (ticket f9f34724, S1; no live
// database needed).
// Run: node server/workspaces.test.js
// The service is tested against an in-memory FakeDb implementing the
// same { query, withTransaction } interface as server/database.js.
// The backfill itself is SQL (migration 036, statically checked in
// migrations.test.js); here verifyBackfill is exercised against
// production-shaped seed data — multiple Projects, a multi-workflow
// Project, NULL-project legacy rows, an agent whose role exists in
// two workflows, and an unmappable key.
const assert = require('node:assert/strict');
const workspaces = require('./workspaces.js');
// S4 management operations live in projects.js (it can mint scoped
// keys through auth.js without an import cycle); they are tested
// here against the same fake.
const projects = require('./projects.js');

let passed = 0;
function ok(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((err) => { console.error(`  ✗ ${name}\n    ${err.message}`); process.exitCode = 1; });
}

class FakeDb {
  constructor() {
    this.projects = [];
    this.workflows = [];
    this.users = [];
    this.tickets = [];
    this.documents = [];
    this.apiKeys = [];
    this.workspaces = [];
    this.workspaceMembers = [];
    this.workspaceRoleAssignments = [];
    this.workflowVersions = [];
    this.workspacePins = [];
    // S4 (ticket 119cbdf3): removal tombstones. The fake applies
    // the migration-038 trigger rule on member/assignment inserts
    // below, so durability is exercised at the service level; the
    // trigger SQL itself is statically checked in
    // migrations.test.js.
    this.workspaceMemberRemovals = [];
    this.seq = 0;
  }

  _norm(sql) {
    return sql.replace(/\s+/g, ' ').trim();
  }

  seedProject(id, workflowId = null, opts = {}) {
    const p = {
      id, name: opts.name || id, description: opts.description || '',
      type: opts.type || 'internal', workflow_id: workflowId,
      archived_at: opts.archived_at || null,
      merged_into_project_id: opts.merged_into_project_id || null,
      created_at: new Date().toISOString(),
    };
    this.projects.push(p);
    return p;
  }

  seedWorkflow(id, projectId = null) {
    const w = { id, project_id: projectId, name: id };
    this.workflows.push(w);
    return w;
  }

  seedUser(id, { kind = 'agent', roles = [], projectId = null } = {}) {
    const u = {
      id, username: id, display_name: id, kind, roles: [...roles],
      project_id: projectId, is_active: true,
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    };
    this.users.push(u);
    return u;
  }

  seedWorkspace(id, projectId, isDefault = true) {
    const w = {
      id, project_id: projectId, name: 'Default', is_default: isDefault,
      created_by: 'system', created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    };
    this.workspaces.push(w);
    return w;
  }

  async query(text, params = []) {
    const sql = this._norm(text);

    if (sql.startsWith('SELECT * FROM workspaces WHERE project_id = $1 AND is_default')) {
      const w = this.workspaces.find((x) => x.project_id === params[0] && x.is_default);
      return { rows: w ? [{ ...w }] : [] };
    }
    if (sql.startsWith('SELECT * FROM workspaces WHERE id = $1')) {
      const w = this.workspaces.find((x) => x.id === params[0]);
      return { rows: w ? [{ ...w }] : [] };
    }
    if (sql.startsWith('INSERT INTO workspaces')) {
      // S4 management creation (ticket 119cbdf3): named, non-default.
      if (sql.includes('FALSE')) {
        if (this.workspaces.some((x) => x.project_id === params[0] && x.name === params[1])) {
          const err = new Error('duplicate key value violates unique constraint');
          err.code = '23505';
          throw err;
        }
        const w = {
          id: `test-workspace-${++this.seq}`, project_id: params[0], name: params[1],
          is_default: false, created_by: params[2] ?? null,
          created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
        };
        this.workspaces.push(w);
        return { rows: [{ ...w }] };
      }
      if (this.workspaces.some((x) => x.project_id === params[0] && x.is_default)) {
        return { rows: [] };
      }
      const w = {
        id: `test-workspace-${++this.seq}`, project_id: params[0], name: 'Default',
        is_default: true, created_by: params[1] ?? null,
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      };
      this.workspaces.push(w);
      return { rows: [{ ...w }] };
    }
    if (sql.startsWith('SELECT wf.id FROM workflows wf')) {
      const project = this.projects.find((p) => p.id === params[0]);
      if (!project) return { rows: [] };
      return {
        rows: this.workflows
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
    if (sql.startsWith('SELECT * FROM users WHERE id = $1')) {
      const u = this.users.find((x) => x.id === params[0]);
      return { rows: u ? [{ ...u, roles: [...u.roles] }] : [] };
    }
    // One-click provisioning (ticket 9f8086c9): agent creation.
    if (sql.startsWith('SELECT * FROM users WHERE LOWER(username) = LOWER($1)')) {
      const u = this.users.find((x) => x.username.toLowerCase() === String(params[0]).toLowerCase());
      return { rows: u ? [{ ...u, roles: [...u.roles] }] : [] };
    }
    if (sql.startsWith('INSERT INTO users')) {
      if (this.users.some((x) => x.username.toLowerCase() === String(params[0]).toLowerCase())) {
        const err = new Error('duplicate key value violates unique constraint');
        err.code = '23505';
        throw err;
      }
      const u = {
        id: `user-${++this.seq}`, username: params[0], password_hash: params[1],
        display_name: params[2], roles: [...params[3]], kind: params[4],
        project_id: params[5], is_active: true,
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      };
      this.users.push(u);
      return { rows: [{ ...u, roles: [...u.roles] }] };
    }
    if (sql.startsWith('INSERT INTO workspace_members')) {
      // Migration 038 trigger: a tombstoned pair never re-joins
      // through any insert path (the startup backfill included).
      const tombstoned = this.workspaceMemberRemovals.some(
        (r) => r.workspace_id === params[0] && r.user_id === params[1]
      );
      if (!tombstoned
        && !this.workspaceMembers.some((m) => m.workspace_id === params[0] && m.user_id === params[1])) {
        this.workspaceMembers.push({
          workspace_id: params[0], user_id: params[1], joined_at: new Date().toISOString(),
        });
      }
      return { rows: [] };
    }
    if (sql.startsWith('INSERT INTO workspace_role_assignments')) {
      const row = { workspace_id: params[0], workflow_id: params[1], user_id: params[2], role: params[3] };
      const tombstoned = this.workspaceMemberRemovals.some(
        (r) => r.workspace_id === row.workspace_id && r.user_id === row.user_id
      );
      if (!tombstoned
        && !this.workspaceRoleAssignments.some((a) => a.workspace_id === row.workspace_id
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
    if (sql.startsWith('SELECT workspace_id FROM workspace_members')) {
      return {
        rows: this.workspaceMembers
          .filter((m) => m.workspace_id === params[0] && m.user_id === params[1])
          .map((m) => ({ workspace_id: m.workspace_id })),
      };
    }
    if (sql.startsWith('SELECT role FROM workspace_role_assignments')) {
      // Two shapes: the S2 provisioned check (workspace + workflow,
      // LIMIT 1) and a user-scoped lookup.
      return {
        rows: this.workspaceRoleAssignments
          .filter((a) => a.workspace_id === params[0] && a.workflow_id === params[1]
            && (params[2] === undefined || (a.user_id === params[2] && a.role === params[3])))
          .map((a) => ({ role: a.role })),
      };
    }
    // verifyBackfill plain selects.
    if (sql.startsWith('SELECT id FROM projects')) {
      return { rows: this.projects.map((p) => ({ id: p.id })) };
    }
    if (sql.startsWith('SELECT id, project_id, is_default FROM workspaces')) {
      return { rows: this.workspaces.map((w) => ({ id: w.id, project_id: w.project_id, is_default: w.is_default })) };
    }
    if (sql.startsWith('SELECT id, project_id, workspace_id FROM tickets')) {
      return { rows: this.tickets.map((t) => ({ ...t })) };
    }
    if (sql.startsWith('SELECT id, project_id, workspace_id FROM documents')) {
      return { rows: this.documents.map((d) => ({ ...d })) };
    }
    if (sql.startsWith('SELECT id, project_id, kind FROM users')) {
      return { rows: this.users.map((u) => ({ id: u.id, project_id: u.project_id, kind: u.kind })) };
    }
    if (sql.startsWith('SELECT workspace_id, user_id FROM workspace_members')) {
      return { rows: this.workspaceMembers.map((m) => ({ ...m })) };
    }
    if (sql.startsWith('SELECT id, key_prefix, user_id, workspace_id, revoked_at FROM api_keys')) {
      return { rows: this.apiKeys.map((k) => ({ ...k })) };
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

    // S4 management (ticket 119cbdf3).
    if (sql.startsWith('SELECT * FROM projects WHERE id = $1')) {
      const p = this.projects.find((x) => x.id === params[0]);
      return { rows: p ? [{ ...p }] : [] };
    }
    if (sql.startsWith('SELECT workspace_id, user_id, joined_at FROM workspace_members')) {
      return { rows: this.workspaceMembers.filter((m) => m.workspace_id === params[0]).map((m) => ({ ...m })) };
    }
    if (sql.startsWith('SELECT workspace_id, workflow_id, user_id, role FROM workspace_role_assignments')) {
      return { rows: this.workspaceRoleAssignments.filter((a) => a.workspace_id === params[0]).map((a) => ({ ...a })) };
    }
    if (sql.startsWith('INSERT INTO workspace_member_removals')) {
      if (!this.workspaceMemberRemovals.some((r) => r.workspace_id === params[0] && r.user_id === params[1])) {
        this.workspaceMemberRemovals.push({
          workspace_id: params[0], user_id: params[1], removed_by: params[2] ?? null,
          removed_at: new Date().toISOString(),
        });
      }
      return { rows: [] };
    }
    if (sql.startsWith('DELETE FROM workspace_member_removals')) {
      this.workspaceMemberRemovals = this.workspaceMemberRemovals.filter(
        (r) => !(r.workspace_id === params[0] && r.user_id === params[1])
      );
      return { rows: [] };
    }
    if (sql.startsWith('DELETE FROM workspace_role_assignments')) {
      // Two shapes: member removal (workspace, user) and single
      // unassign (workspace, workflow, user, role) with RETURNING.
      const before = this.workspaceRoleAssignments.length;
      if (sql.includes('RETURNING')) {
        this.workspaceRoleAssignments = this.workspaceRoleAssignments.filter((a) => !(
          a.workspace_id === params[0] && a.workflow_id === params[1]
          && a.user_id === params[2] && a.role === params[3]
        ));
      } else {
        this.workspaceRoleAssignments = this.workspaceRoleAssignments.filter((a) => !(
          a.workspace_id === params[0] && a.user_id === params[1]
        ));
      }
      const removed = before - this.workspaceRoleAssignments.length;
      return { rows: sql.includes('RETURNING') && removed > 0 ? [{ workspace_id: params[0] }] : [] };
    }
    if (sql.startsWith('DELETE FROM workspace_members')) {
      this.workspaceMembers = this.workspaceMembers.filter(
        (m) => !(m.workspace_id === params[0] && m.user_id === params[1])
      );
      return { rows: [] };
    }
    // Key authentication (ticket 96e7d046 acceptance): resolve a
    // package key to its agent exactly as the live auth path does.
    if (sql.startsWith('SELECT * FROM api_keys WHERE key_prefix = $1 AND revoked_at IS NULL')) {
      return { rows: this.apiKeys.filter((k) => k.key_prefix === params[0] && !k.revoked_at).map((k) => ({ ...k })) };
    }
    if (sql.startsWith('UPDATE api_keys SET last_used_at')) {
      const k = this.apiKeys.find((x) => x.id === params[0]);
      if (k) k.last_used_at = new Date().toISOString();
      return { rows: [] };
    }
    if (sql.startsWith('SELECT * FROM api_keys WHERE workspace_id = $1')) {
      return { rows: this.apiKeys.filter((k) => k.workspace_id === params[0]).map((k) => ({ ...k })) };
    }
    if (sql.startsWith('SELECT * FROM api_keys WHERE id = $1')) {
      const k = this.apiKeys.find((x) => x.id === params[0]);
      return { rows: k ? [{ ...k }] : [] };
    }
    if (sql.startsWith('INSERT INTO api_keys')) {
      const row = {
        id: `key-${++this.seq}`, user_id: params[0], name: params[1],
        key_hash: params[2], key_prefix: params[3], created_by: params[4],
        workspace_id: params[5], created_at: new Date().toISOString(),
        last_used_at: null, revoked_at: null,
      };
      this.apiKeys.push(row);
      return { rows: [{ ...row }] };
    }
    if (sql.startsWith('UPDATE api_keys SET revoked_at')) {
      if (sql.includes('WHERE workspace_id = $1')) {
        const rows = [];
        for (const k of this.apiKeys) {
          if (k.workspace_id === params[0] && k.user_id === params[1] && !k.revoked_at) {
            k.revoked_at = new Date().toISOString();
            rows.push({ id: k.id });
          }
        }
        return { rows };
      }
      const k = this.apiKeys.find((x) => x.id === params[0]);
      if (k && !k.revoked_at) k.revoked_at = new Date().toISOString();
      return { rows: k ? [{ ...k }] : [] };
    }
    throw new Error(`FakeDb: unhandled query: ${sql}`);
  }

  async withTransaction(fn) {
    // Faithful transaction semantics (ticket 68d55f2d): snapshot
    // every table, restore on throw — the same all-or-nothing the
    // real BEGIN/ROLLBACK gives, so a forced mid-package failure
    // can prove no half-provisioned state remains. Returning a
    // value (even an error object) commits, exactly like the
    // real client.
    const tables = [
      'projects', 'workflows', 'users', 'tickets', 'documents',
      'apiKeys', 'workspaces', 'workspaceMembers',
      'workspaceRoleAssignments', 'workflowVersions',
      'workspacePins', 'workspaceMemberRemovals',
    ];
    const snapshot = Object.fromEntries(
      tables.map((t) => [t, structuredClone(this[t])]),
    );
    const seq = this.seq;
    try {
      return await fn(this);
    } catch (err) {
      for (const t of tables) this[t] = snapshot[t];
      this.seq = seq;
      throw err;
    }
  }
}

async function main() {
  console.log('Relay Workspace service tests:');

  await ok('ensureDefaultWorkspace creates one default Workspace and is idempotent', async () => {
    const db = new FakeDb();
    db.seedProject('proj-1');
    const first = await workspaces.ensureDefaultWorkspace(db, { projectId: 'proj-1', createdBy: null });
    assert.equal(first.is_default, true);
    assert.equal(first.project_id, 'proj-1');
    const second = await workspaces.ensureDefaultWorkspace(db, { projectId: 'proj-1', createdBy: null });
    assert.equal(second.id, first.id, 'second call returns the same Workspace');
    assert.equal(db.workspaces.length, 1, 'exactly one default Workspace');
    const found = await workspaces.defaultWorkspaceForProject(db, 'proj-1');
    assert.equal(found.id, first.id);
    assert.equal(await workspaces.defaultWorkspaceForProject(db, 'no-such-project'), null);
  });

  await ok('human admins and the creator become members; account roles never become assignments', async () => {
    const db = new FakeDb();
    db.seedWorkflow('wf-global');
    db.seedProject('proj-1', 'wf-global');
    db.seedUser('dylan', { kind: 'human', roles: ['admin', 'pm'] });
    db.seedUser('guest-1', { kind: 'human', roles: ['guest'] });
    db.seedUser('pm-agent', { kind: 'agent', roles: ['pm'] });
    const ws = await workspaces.ensureDefaultWorkspace(db, { projectId: 'proj-1', createdBy: 'pm-agent' });
    const memberIds = db.workspaceMembers.filter((m) => m.workspace_id === ws.id).map((m) => m.user_id).sort();
    assert.deepEqual(memberIds, ['dylan', 'pm-agent'], 'human admin + creator are members; the guest is not');
    // Dylan's pm becomes a workflow-scoped assignment; admin does not.
    const dylanAssignments = db.workspaceRoleAssignments.filter((a) => a.user_id === 'dylan');
    assert.deepEqual(dylanAssignments.map((a) => a.role), ['pm']);
    assert.equal(dylanAssignments[0].workflow_id, 'wf-global');
    const creatorAssignments = db.workspaceRoleAssignments.filter((a) => a.user_id === 'pm-agent');
    assert.deepEqual(creatorAssignments.map((a) => a.role), ['pm']);
  });

  await ok('a synthetic creator id that names no user is skipped, not an error', async () => {
    const db = new FakeDb();
    db.seedProject('proj-1');
    const ws = await workspaces.ensureDefaultWorkspace(db, { projectId: 'proj-1', createdBy: 'system-actor' });
    assert.ok(ws.id);
    assert.equal(db.workspaceMembers.length, 0);
  });

  await ok('projectWorkflowIds is owned workflows plus the chosen workflow, nothing else', async () => {
    const db = new FakeDb();
    db.seedWorkflow('wf-global-default');
    db.seedWorkflow('wf-global-other');
    db.seedWorkflow('wf-owned-a', 'proj-1');
    db.seedWorkflow('wf-owned-b', 'proj-1');
    db.seedWorkflow('wf-other-project', 'proj-2');
    db.seedProject('proj-1', 'wf-global-default');
    db.seedProject('proj-2');
    const ids = (await workspaces.projectWorkflowIds(db, 'proj-1')).sort();
    assert.deepEqual(ids, ['wf-global-default', 'wf-owned-a', 'wf-owned-b']);
  });

  await ok('the same role in two workflows is two assignments, never interchangeable', async () => {
    const db = new FakeDb();
    db.seedWorkflow('wf-topic', 'proj-yt');
    db.seedWorkflow('wf-video', 'proj-yt');
    db.seedProject('proj-yt');
    const ws = await workspaces.ensureDefaultWorkspace(db, { projectId: 'proj-yt', createdBy: null });
    await workspaces.addWorkspaceMember(db, ws.id, 'pm-1');
    // pm in the topic-selection workflow only.
    await workspaces.addRoleAssignments(db, {
      workspaceId: ws.id, workflowIds: ['wf-topic'], userId: 'pm-1', roles: ['pm'],
    });
    assert.equal(await workspaces.isWorkspaceMember(db, 'pm-1', ws.id), true);
    assert.equal(await workspaces.isWorkspaceMember(db, 'pm-1', 'other-workspace'), false);
    assert.equal(await workspaces.hasWorkflowRole(db, {
      userId: 'pm-1', workspaceId: ws.id, workflowId: 'wf-topic', role: 'pm',
    }), true);
    assert.equal(await workspaces.hasWorkflowRole(db, {
      userId: 'pm-1', workspaceId: ws.id, workflowId: 'wf-video', role: 'pm',
    }), false, 'pm in one workflow grants nothing in the other');
  });

  await ok('addRoleAssignments filters account roles and deduplicates', async () => {
    const db = new FakeDb();
    await workspaces.addRoleAssignments(db, {
      workspaceId: 'ws-1', workflowIds: ['wf-1'], userId: 'u-1',
      roles: ['engineer', 'engineer', 'admin', 'guest', 'not-a-role'],
    });
    assert.deepEqual(db.workspaceRoleAssignments.map((a) => a.role), ['engineer']);
  });

  await ok('actor context carries memberships, role assignments and key scope', async () => {
    const db = new FakeDb();
    db.seedProject('proj-1');
    db.seedProject('proj-2');
    const ws1 = db.seedWorkspace('ws-1', 'proj-1');
    const ws2 = db.seedWorkspace('ws-2', 'proj-2');
    db.workspaceMembers.push(
      { workspace_id: ws1.id, user_id: 'agent-1' },
      { workspace_id: ws2.id, user_id: 'agent-1' }
    );
    db.workspaceRoleAssignments.push(
      { workspace_id: ws1.id, workflow_id: 'wf-1', user_id: 'agent-1', role: 'engineer' },
      { workspace_id: ws2.id, workflow_id: 'wf-2', user_id: 'agent-1', role: 'reviewer' }
    );
    const context = await workspaces.resolveActorContext(db, { id: 'agent-1' }, ws1.id);
    assert.equal(context.user_id, 'agent-1');
    assert.equal(context.key_workspace_id, ws1.id, 'scoped key scope is carried');
    assert.equal(context.memberships.length, 2);
    assert.equal(context.role_assignments.length, 2);
    assert.equal(workspaces.contextIsMember(context, ws2.id), true);
    assert.equal(workspaces.contextIsMember(context, 'ws-3'), false);
    assert.equal(workspaces.contextHasWorkflowRole(context, {
      workspaceId: ws1.id, workflowId: 'wf-1', role: 'engineer',
    }), true);
    assert.equal(workspaces.contextHasWorkflowRole(context, {
      workspaceId: ws2.id, workflowId: 'wf-1', role: 'engineer',
    }), false, 'the assignment is scoped to its Workspace and workflow');
    const sessionContext = await workspaces.resolveActorContext(db, { id: 'agent-1' }, null);
    assert.equal(sessionContext.key_workspace_id, null, 'a session has no key scope');
  });

  await ok('verifyBackfill passes on production-shaped data and reports legacy + unmappable rows', async () => {
    const db = new FakeDb();
    // Relay-like project on a chosen Global workflow, YouTube-like
    // multi-workflow project, NULL-project legacy rows, an agent
    // whose role exists in two workflows, an unmappable key.
    db.seedWorkflow('wf-default');
    db.seedWorkflow('wf-topic', 'proj-yt');
    db.seedWorkflow('wf-video', 'proj-yt');
    db.seedProject('proj-relay', 'wf-default');
    db.seedProject('proj-yt');
    db.seedWorkspace('ws-relay', 'proj-relay');
    db.seedWorkspace('ws-yt', 'proj-yt');
    db.seedUser('dylan', { kind: 'human', roles: ['admin', 'pm'] });
    db.seedUser('eng-1', { roles: ['engineer'], projectId: 'proj-relay' });
    db.seedUser('pm-yt', { roles: ['pm'], projectId: 'proj-yt' });
    db.seedUser('free-agent', { roles: ['engineer'] });
    db.workspaceMembers.push(
      { workspace_id: 'ws-relay', user_id: 'dylan' },
      { workspace_id: 'ws-relay', user_id: 'eng-1' },
      { workspace_id: 'ws-yt', user_id: 'dylan' },
      { workspace_id: 'ws-yt', user_id: 'pm-yt' }
    );
    db.tickets.push(
      { id: 't-1', project_id: 'proj-relay', workspace_id: 'ws-relay' },
      { id: 't-2', project_id: 'proj-yt', workspace_id: 'ws-yt' },
      { id: 't-legacy', project_id: null, workspace_id: null }
    );
    db.documents.push(
      { id: 'd-1', project_id: 'proj-relay', workspace_id: 'ws-relay' },
      { id: 'd-legacy', project_id: null, workspace_id: null }
    );
    db.apiKeys.push(
      { id: 'k-1', key_prefix: 'rl_aaaa', user_id: 'eng-1', workspace_id: 'ws-relay', revoked_at: null },
      { id: 'k-2', key_prefix: 'rl_bbbb', user_id: 'pm-yt', workspace_id: 'ws-yt', revoked_at: null },
      { id: 'k-free', key_prefix: 'rl_cccc', user_id: 'free-agent', workspace_id: null, revoked_at: null },
      { id: 'k-revoked', key_prefix: 'rl_dddd', user_id: 'free-agent', workspace_id: null, revoked_at: '2026-12-01T00:00:00Z' }
    );
    const result = await workspaces.verifyBackfill(db);
    assert.equal(result.ok, true, JSON.stringify(result.problems));
    assert.deepEqual(result.problems, []);
    const relay = result.projects.find((p) => p.project_id === 'proj-relay');
    assert.equal(relay.default_workspace_id, 'ws-relay');
    assert.equal(relay.tickets, 1);
    assert.equal(relay.tickets_in_default, 1);
    assert.equal(relay.documents_in_default, 1);
    assert.equal(relay.agents, 1);
    assert.equal(relay.keys_scoped, 1);
    assert.deepEqual(result.legacy, { tickets: 1, documents: 1 });
    assert.deepEqual(result.unmappable_keys.map((k) => k.id), ['k-free'],
      'only the active owner-has-no-project key is unmappable, listed by id/prefix');
    assert.equal(result.unmappable_keys[0].key_prefix, 'rl_cccc');
  });

  await ok('verifyBackfill flags a missing default, a stray ticket, a non-member agent and an unscoped key', async () => {
    const db = new FakeDb();
    db.seedProject('proj-broken');
    db.seedProject('proj-ok');
    db.seedWorkspace('ws-ok', 'proj-ok');
    db.seedUser('eng-1', { roles: ['engineer'], projectId: 'proj-ok' });
    db.tickets.push({ id: 't-stray', project_id: 'proj-ok', workspace_id: null });
    db.apiKeys.push(
      { id: 'k-unscoped', key_prefix: 'rl_eeee', user_id: 'eng-1', workspace_id: null, revoked_at: null }
    );
    const result = await workspaces.verifyBackfill(db);
    assert.equal(result.ok, false);
    assert.ok(result.problems.some((p) => p.includes('proj-broken') && p.includes('0 default Workspaces')));
    assert.ok(result.problems.some((p) => p.includes('t-stray')));
    assert.ok(result.problems.some((p) => p.includes('eng-1') && p.includes('not a member')));
    assert.ok(result.problems.some((p) => p.includes('k-unscoped')));
    assert.deepEqual(result.unmappable_keys, [], 'a project-owned unscoped key is a problem, not unmappable');
  });


  // ---- S2 enforcement helpers (ticket fdc8d948) ------------------
  // Actor contexts are built by hand here, the shape resolveActorContext
  // returns; HTTP routes pass req.actor, so these helpers are the
  // single visibility/role predicate every endpoint shares.
  const actorCtx = ({ userId = 'user-1', memberOf = [], assignments = [], keyWorkspaceId = null, authType = 'session', degraded = false } = {}) => ({
    user_id: userId,
    memberships: memberOf.map((id) => ({ workspace_id: id, project_id: `proj-${id}`, name: 'Default', is_default: true })),
    role_assignments: assignments,
    key_workspace_id: keyWorkspaceId,
    auth_type: authType,
    ...(degraded ? { degraded: true } : {}),
  });

  await ok('S2: memberWorkspaceIds — session sees its memberships, no actor means no enforcement', () => {
    assert.equal(workspaces.memberWorkspaceIds(null), null);
    assert.equal(workspaces.memberWorkspaceIds(undefined), null);
    assert.deepEqual([...workspaces.memberWorkspaceIds(actorCtx({ memberOf: ['ws-a', 'ws-b'] }))].sort(), ['ws-a', 'ws-b']);
    assert.deepEqual([...workspaces.memberWorkspaceIds(actorCtx({ memberOf: [] }))], []);
  });

  await ok('S2: a scoped key reaches only its Workspace, even when its user belongs to both (decision 6)', () => {
    const both = actorCtx({ memberOf: ['ws-a', 'ws-b'], keyWorkspaceId: 'ws-a', authType: 'api_key' });
    assert.deepEqual([...workspaces.memberWorkspaceIds(both)], ['ws-a']);
    // Membership revoked after issue: the scope alone grants nothing.
    const revoked = actorCtx({ memberOf: ['ws-b'], keyWorkspaceId: 'ws-a', authType: 'api_key' });
    assert.deepEqual([...workspaces.memberWorkspaceIds(revoked)], []);
    // Legacy NULL-scope key: no Workspace data at all.
    const legacyKey = actorCtx({ memberOf: ['ws-a'], keyWorkspaceId: null, authType: 'api_key' });
    assert.deepEqual([...workspaces.memberWorkspaceIds(legacyKey)], []);
  });

  await ok('S2: degraded actor context — scoped key keeps its scope, session fails closed to legacy', () => {
    // Workspace tables missing (migration window): memberships are
    // unknown, not known-empty. The key row itself names the scope,
    // so duty keys keep working; a session has no such anchor.
    const key = actorCtx({ memberOf: [], keyWorkspaceId: 'ws-a', authType: 'api_key', degraded: true });
    assert.deepEqual([...workspaces.memberWorkspaceIds(key)], ['ws-a']);
    const session = actorCtx({ memberOf: [], authType: 'session', degraded: true });
    assert.deepEqual([...workspaces.memberWorkspaceIds(session)], []);
  });

  await ok('S2: legacy NULL-workspace rows stay visible to every authenticated actor (decision 1)', () => {
    const legacy = { id: 't-legacy', workspace_id: null };
    const inA = { id: 't-a', workspace_id: 'ws-a' };
    const inB = { id: 't-b', workspace_id: 'ws-b' };
    const scopedA = actorCtx({ memberOf: ['ws-a', 'ws-b'], keyWorkspaceId: 'ws-a', authType: 'api_key' });
    const nullKey = actorCtx({ memberOf: ['ws-a'], keyWorkspaceId: null, authType: 'api_key' });
    const outsider = actorCtx({ memberOf: [] });
    assert.equal(workspaces.rowVisibleTo(scopedA, legacy), true);
    assert.equal(workspaces.rowVisibleTo(scopedA, inA), true);
    assert.equal(workspaces.rowVisibleTo(scopedA, inB), false);
    assert.equal(workspaces.rowVisibleTo(nullKey, legacy), true);
    assert.equal(workspaces.rowVisibleTo(nullKey, inA), false);
    assert.equal(workspaces.rowVisibleTo(outsider, legacy), true);
    assert.equal(workspaces.rowVisibleTo(outsider, inA), false);
    assert.equal(workspaces.rowVisibleTo(null, inB), true, 'no actor: internal callers unchanged');
    assert.deepEqual(
      workspaces.filterVisible(scopedA, [legacy, inA, inB]).map((r) => r.id),
      ['t-legacy', 't-a'],
    );
  });

  await ok('S2: checkScopedRole requires the (workspace, workflow, role) assignment once provisioned', async () => {
    const db = new FakeDb();
    db.workspaceRoleAssignments.push(
      { workspace_id: 'ws-a', workflow_id: 'wf-topic', user_id: 'pm-topic', role: 'pm' },
      { workspace_id: 'ws-a', workflow_id: 'wf-prod', user_id: 'pm-prod', role: 'pm' },
    );
    const topicPm = actorCtx({
      userId: 'pm-topic', memberOf: ['ws-a'],
      assignments: [{ workspace_id: 'ws-a', workflow_id: 'wf-topic', role: 'pm' }],
    });
    const prodPm = actorCtx({
      userId: 'pm-prod', memberOf: ['ws-a'],
      assignments: [{ workspace_id: 'ws-a', workflow_id: 'wf-prod', role: 'pm' }],
    });
    // Each PM holds pm in exactly one workflow of the same Workspace:
    // neither substitutes for the other.
    assert.equal((await workspaces.checkScopedRole(db, topicPm, { workspaceId: 'ws-a', workflowId: 'wf-topic', role: 'pm' })).ok, true);
    const cross = await workspaces.checkScopedRole(db, topicPm, { workspaceId: 'ws-a', workflowId: 'wf-prod', role: 'pm' });
    assert.equal(cross.ok, false);
    assert.equal(cross.status, 403);
    assert.equal(cross.error, 'wrong_role');
    assert.equal((await workspaces.checkScopedRole(db, prodPm, { workspaceId: 'ws-a', workflowId: 'wf-prod', role: 'pm' })).ok, true);
    assert.equal((await workspaces.checkScopedRole(db, prodPm, { workspaceId: 'ws-a', workflowId: 'wf-topic', role: 'pm' })).ok, false);
    // Right workflow, wrong role assignment.
    assert.equal((await workspaces.checkScopedRole(db, topicPm, { workspaceId: 'ws-a', workflowId: 'wf-topic', role: 'leader' })).ok, false);
  });

  await ok('S2: checkScopedRole falls back to account role for legacy rows and unprovisioned workflows', async () => {
    const db = new FakeDb();
    const member = actorCtx({ memberOf: ['ws-a'], assignments: [] });
    // Legacy ticket: no Workspace.
    assert.equal((await workspaces.checkScopedRole(db, member, { workspaceId: null, workflowId: 'wf-x', role: 'pm' })).ok, true);
    // Built-in flow with no workflow row to scope against.
    assert.equal((await workspaces.checkScopedRole(db, member, { workspaceId: 'ws-a', workflowId: null, role: 'pm' })).ok, true);
    // Workflow never provisioned into the Workspace (no assignment
    // rows at all): membership + account role decide, so a flow the
    // S1 backfill did not cover cannot lock every member out. Once
    // S3/S4 provision assignments, the scoped gate applies.
    assert.equal((await workspaces.checkScopedRole(db, member, { workspaceId: 'ws-a', workflowId: 'wf-global', role: 'pm' })).ok, true);
    // No actor (internal caller): unchanged.
    assert.equal((await workspaces.checkScopedRole(db, null, { workspaceId: 'ws-a', workflowId: 'wf-x', role: 'pm' })).ok, true);
  });

  await ok('S2: resolveCreationWorkspace — default, explicit, and existence-hiding rejections (decision 1)', async () => {
    const db = new FakeDb();
    db.seedWorkspace('ws-a', 'proj-a', true);
    db.seedWorkspace('ws-a2', 'proj-a', false);
    db.seedWorkspace('ws-b', 'proj-b', true);
    const memberA = actorCtx({ memberOf: ['ws-a', 'ws-a2'] });
    // Project only: resolves to the default Workspace for a member.
    let r = await workspaces.resolveCreationWorkspace(db, memberA, { projectId: 'proj-a', workspaceId: null });
    assert.deepEqual([r.ok, r.workspaceId, r.projectId], [true, 'ws-a', 'proj-a']);
    // Explicit Workspace the actor belongs to; it implies its Project.
    r = await workspaces.resolveCreationWorkspace(db, memberA, { projectId: null, workspaceId: 'ws-a2' });
    assert.deepEqual([r.ok, r.workspaceId, r.projectId], [true, 'ws-a2', 'proj-a']);
    // Non-member, nonexistent, and Project mismatch are the same 404.
    const outsider = actorCtx({ memberOf: [] });
    for (const args of [
      { projectId: 'proj-b', workspaceId: null },
      { projectId: null, workspaceId: 'ws-b' },
      { projectId: null, workspaceId: 'ws-missing' },
      { projectId: 'proj-b', workspaceId: 'ws-a' },
    ]) {
      const denied = await workspaces.resolveCreationWorkspace(db, memberA, args);
      assert.deepEqual([denied.ok, denied.status, denied.error], [false, 404, 'workspace_not_found'], JSON.stringify(args));
    }
    const deniedOutsider = await workspaces.resolveCreationWorkspace(db, outsider, { projectId: 'proj-a', workspaceId: null });
    assert.deepEqual([deniedOutsider.ok, deniedOutsider.status, deniedOutsider.error], [false, 404, 'workspace_not_found']);
    // Scoped key: member of both, scoped to A — B is unreachable.
    const scoped = actorCtx({ memberOf: ['ws-a', 'ws-b'], keyWorkspaceId: 'ws-a', authType: 'api_key' });
    assert.equal((await workspaces.resolveCreationWorkspace(db, scoped, { projectId: 'proj-b', workspaceId: null })).status, 404);
    assert.equal((await workspaces.resolveCreationWorkspace(db, scoped, { projectId: 'proj-a', workspaceId: null })).ok, true);
    // Legacy creation (no Project, no Workspace) stays legacy for
    // documents; ticket creation passes requireProject and the
    // same shape is 400 naming project_id (ticket c9765876).
    r = await workspaces.resolveCreationWorkspace(db, memberA, { projectId: null, workspaceId: null });
    assert.deepEqual([r.ok, r.workspaceId, r.projectId], [true, null, null]);
    r = await workspaces.resolveCreationWorkspace(db, memberA, { projectId: null, workspaceId: null, requireProject: true });
    assert.deepEqual([r.ok, r.status, r.error], [false, 400, 'bad_request']);
    assert.match(r.message, /project_id/);
    // requireProject with a workspace_id still resolves its Project.
    r = await workspaces.resolveCreationWorkspace(db, memberA, { projectId: null, workspaceId: 'ws-a2', requireProject: true });
    assert.deepEqual([r.ok, r.workspaceId, r.projectId], [true, 'ws-a2', 'proj-a']);
    // No actor (internal caller): bookkeeping only, default resolved.
    r = await workspaces.resolveCreationWorkspace(db, null, { projectId: 'proj-a', workspaceId: null });
    assert.deepEqual([r.ok, r.workspaceId], [true, 'ws-a']);
  });

  // Degraded write paths (S2 review defect 3): with the Workspace
  // tables missing, every query against them throws — the gate and
  // creation resolution must degrade, never 500.
  const missingTablesDb = {
    query: async () => { throw new Error('relation "workspaces" does not exist'); },
  };

  await ok('S2: checkScopedRole degrades to pass under a degraded actor — no table query, no 500', async () => {
    const degradedKey = actorCtx({ memberOf: [], keyWorkspaceId: 'ws-a', authType: 'api_key', degraded: true });
    // Assignments unknown (not known-empty): the key's preserved
    // scope already governed visibility, so the gate passes.
    assert.equal((await workspaces.checkScopedRole(missingTablesDb, degradedKey, { workspaceId: 'ws-a', workflowId: 'wf-x', role: 'pm' })).ok, true);
    const degradedSession = actorCtx({ memberOf: [], authType: 'session', degraded: true });
    assert.equal((await workspaces.checkScopedRole(missingTablesDb, degradedSession, { workspaceId: 'ws-a', workflowId: 'wf-x', role: 'pm' })).ok, true);
  });

  await ok('S2: resolveCreationWorkspace under a degraded actor lands on the key scope or fails closed 404', async () => {
    const degradedKey = actorCtx({ memberOf: [], keyWorkspaceId: 'ws-a', authType: 'api_key', degraded: true });
    // Project-only creation lands in the key's preserved scope, so
    // duty keys keep filing through the migration window.
    let r = await workspaces.resolveCreationWorkspace(missingTablesDb, degradedKey, { projectId: 'proj-a', workspaceId: null });
    assert.deepEqual([r.ok, r.workspaceId, r.projectId], [true, 'ws-a', 'proj-a']);
    // Explicitly naming its own scope is fine; any other Workspace
    // is the same existence-hiding 404 as ever.
    r = await workspaces.resolveCreationWorkspace(missingTablesDb, degradedKey, { projectId: 'proj-a', workspaceId: 'ws-a' });
    assert.deepEqual([r.ok, r.workspaceId], [true, 'ws-a']);
    r = await workspaces.resolveCreationWorkspace(missingTablesDb, degradedKey, { projectId: null, workspaceId: 'ws-b' });
    assert.deepEqual([r.ok, r.status, r.error], [false, 404, 'workspace_not_found']);
    // Degraded session and NULL-scope key have no anchor: explicit
    // 404 for Project creation, never a 500 and never legacy.
    const degradedSession = actorCtx({ memberOf: [], authType: 'session', degraded: true });
    const degradedNullKey = actorCtx({ memberOf: [], keyWorkspaceId: null, authType: 'api_key', degraded: true });
    for (const actor of [degradedSession, degradedNullKey]) {
      const denied = await workspaces.resolveCreationWorkspace(missingTablesDb, actor, { projectId: 'proj-a', workspaceId: null });
      assert.deepEqual([denied.ok, denied.status, denied.error], [false, 404, 'workspace_not_found']);
    }
    // Legacy creation needs no lookup and is unchanged.
    r = await workspaces.resolveCreationWorkspace(missingTablesDb, degradedKey, { projectId: null, workspaceId: null });
    assert.deepEqual([r.ok, r.workspaceId, r.projectId], [true, null, null]);
    // requireProject under a degraded actor (ticket c9765876):
    // neither named is 400, and a workspace_id alone cannot name
    // its Project without a lookup, so it is 400 too; naming the
    // project explicitly still lands on the key scope.
    r = await workspaces.resolveCreationWorkspace(missingTablesDb, degradedKey, { projectId: null, workspaceId: null, requireProject: true });
    assert.deepEqual([r.ok, r.status, r.error], [false, 400, 'bad_request']);
    r = await workspaces.resolveCreationWorkspace(missingTablesDb, degradedKey, { projectId: null, workspaceId: 'ws-a', requireProject: true });
    assert.deepEqual([r.ok, r.status, r.error], [false, 400, 'bad_request']);
    r = await workspaces.resolveCreationWorkspace(missingTablesDb, degradedKey, { projectId: 'proj-a', workspaceId: 'ws-a', requireProject: true });
    assert.deepEqual([r.ok, r.workspaceId, r.projectId], [true, 'ws-a', 'proj-a']);
  });


  // ---- S3 version pins (ticket 0dec4b81) ------------------------
  const s3Seed = () => {
    const db = new FakeDb();
    db.seedProject('proj-1', 'wf-prod');
    db.seedWorkflow('wf-topic', 'proj-1');
    db.seedWorkflow('wf-prod', 'proj-1');
    db.seedWorkflow('wf-other', 'proj-2');
    return db;
  };

  await ok('S3: ensureDefaultWorkspace pins every included workflow; re-ensure never moves a pin after a publish (ticket 0dec4b81)', async () => {
    const db = s3Seed();
    const ws = await workspaces.ensureDefaultWorkspace(db, { projectId: 'proj-1', createdBy: 'admin-1' });
    assert.equal(db.workspacePins.length, 2, 'both included workflows pinned');
    assert.deepEqual(db.workspacePins.map((p) => p.workflow_id).sort(), ['wf-prod', 'wf-topic']);
    assert.equal(db.workflowVersions.length, 2, 'version 1 published for each');
    // Publish v2 of wf-topic; re-ensuring must not move the pin.
    const topic = db.workflows.find((w) => w.id === 'wf-topic');
    await workspaces.publishWorkflowVersion(db, {
      workflowId: 'wf-topic',
      definition: { states: [], transitions: [], roles: {} },
      publishedBy: 'admin-1',
    });
    assert.equal(db.workflowVersions.filter((v) => v.workflow_id === 'wf-topic').length, 2);
    await workspaces.ensureDefaultWorkspace(db, { projectId: 'proj-1', createdBy: 'admin-1' });
    const pin = db.workspacePins.find((p) => p.workflow_id === 'wf-topic');
    const v1 = db.workflowVersions.find((v) => v.workflow_id === 'wf-topic' && v.version === 1);
    assert.equal(pin.workflow_version_id, v1.id, 'publishing changes nothing existing');
    assert.equal(topic.id, 'wf-topic');
    assert.equal(ws.is_default, true);
  });

  await ok('S3: upgradeWorkspacePin gates — admin, membership, included workflow, version ownership, degraded (ticket 0dec4b81)', async () => {
    const db = s3Seed();
    const ws = await workspaces.ensureDefaultWorkspace(db, { projectId: 'proj-1', createdBy: 'admin-1' });
    const member = actorCtx({ userId: 'admin-1', memberOf: [ws.id] });
    const outsider = actorCtx({ userId: 'admin-2', memberOf: ['ws-elsewhere'] });
    const base = { actorId: 'admin-1', projectId: 'proj-1', workspaceId: ws.id, workflowId: 'wf-topic' };
    const nonAdmin = await workspaces.upgradeWorkspacePin(db, { ...base, actorRoles: ['pm'], actor: member });
    assert.deepEqual([nonAdmin.ok, nonAdmin.status, nonAdmin.error], [false, 403, 'wrong_role']);
    const nonMember = await workspaces.upgradeWorkspacePin(db, { ...base, actorRoles: ['admin'], actor: outsider });
    assert.deepEqual([nonMember.ok, nonMember.status, nonMember.error], [false, 404, 'workspace_not_found']);
    const wrongProject = await workspaces.upgradeWorkspacePin(db, {
      ...base, projectId: 'proj-2', actorRoles: ['admin'], actor: member,
    });
    assert.deepEqual([wrongProject.ok, wrongProject.status], [false, 404]);
    const notIncluded = await workspaces.upgradeWorkspacePin(db, {
      ...base, workflowId: 'wf-other', actorRoles: ['admin'], actor: member,
    });
    assert.deepEqual([notIncluded.ok, notIncluded.status, notIncluded.error], [false, 404, 'workflow_not_found']);
    const prodVersion = db.workflowVersions.find((v) => v.workflow_id === 'wf-prod');
    const mismatch = await workspaces.upgradeWorkspacePin(db, {
      ...base, workflowVersionId: prodVersion.id, actorRoles: ['admin'], actor: member,
    });
    assert.deepEqual([mismatch.ok, mismatch.status, mismatch.error], [false, 400, 'unknown_workflow_version']);
    const degraded = await workspaces.upgradeWorkspacePin(db, {
      ...base, actorRoles: ['admin'], actor: actorCtx({ userId: 'admin-1', memberOf: [ws.id], degraded: true }),
    });
    assert.deepEqual([degraded.ok, degraded.status, degraded.error], [false, 404, 'workspace_not_found']);
  });

  await ok('S3: explicit upgrade moves the pin to latest, assigns human members, leaves agent slots alone (ticket 0dec4b81)', async () => {
    const db = s3Seed();
    db.seedUser('human-pm', { kind: 'human', roles: ['pm'] });
    db.seedUser('agent-pm', { kind: 'agent', roles: ['pm'], projectId: 'proj-1' });
    const ws = await workspaces.ensureDefaultWorkspace(db, { projectId: 'proj-1', createdBy: 'admin-1' });
    db.workspaceMembers.push(
      { workspace_id: ws.id, user_id: 'human-pm' },
      { workspace_id: ws.id, user_id: 'agent-pm' },
    );
    await workspaces.publishWorkflowVersion(db, {
      workflowId: 'wf-topic',
      definition: { states: [], transitions: [], roles: {} },
      publishedBy: 'admin-1',
    });
    const member = actorCtx({ userId: 'admin-1', memberOf: [ws.id] });
    const upgraded = await workspaces.upgradeWorkspacePin(db, {
      actorId: 'admin-1', actorRoles: ['admin'], projectId: 'proj-1',
      workspaceId: ws.id, workflowId: 'wf-topic', actor: member,
    });
    assert.equal(upgraded.ok, true, JSON.stringify(upgraded));
    assert.equal(upgraded.pin.version, 2);
    const listed = await workspaces.listWorkspacePins(db, {
      projectId: 'proj-1', workspaceId: ws.id, actor: member,
    });
    assert.equal(listed.ok, true, JSON.stringify(listed));
    const byWorkflow = Object.fromEntries(listed.pins.map((p) => [p.workflow_id, p.version]));
    assert.deepEqual(byWorkflow, { 'wf-topic': 2, 'wf-prod': 1 });
    assert.ok(db.workspaceRoleAssignments.some(
      (a) => a.user_id === 'human-pm' && a.workflow_id === 'wf-topic' && a.role === 'pm'
    ), 'human member gains the upgraded workflow slot');
    assert.equal(
      db.workspaceRoleAssignments.filter((a) => a.user_id === 'agent-pm').length, 0,
      'agent slots stay explicit',
    );
    const deniedList = await workspaces.listWorkspacePins(db, {
      projectId: 'proj-1', workspaceId: ws.id, actor: actorCtx({ memberOf: ['ws-elsewhere'] }),
    });
    assert.deepEqual([deniedList.ok, deniedList.status], [false, 404]);
  });

  // ---- S4 management (ticket 119cbdf3) --------------------------
  // A multi-workflow Project with a default Workspace (Dylan, human
  // admin + PM) and a joiner PM who belongs to nothing yet.
  const s4Seed = async () => {
    const db = new FakeDb();
    db.seedProject('proj-1', 'wf-prod');
    const topic = db.seedWorkflow('wf-topic', 'proj-1');
    topic.states = [
      { code: 'scanning', label: 'Scanning', sort_order: 1, is_start: true, is_terminal: false },
      { code: 'decision', label: 'Decision', sort_order: 2, is_start: false, is_terminal: false },
    ];
    topic.roles = { scanning: { role: 'worker' }, decision: { role: 'pm' } };
    topic.transitions = [];
    const prod = db.seedWorkflow('wf-prod', 'proj-1');
    prod.states = [
      { code: 'script', label: 'Script', sort_order: 1, is_start: true, is_terminal: false },
      { code: 'review', label: 'Review', sort_order: 2, is_start: false, is_terminal: false },
    ];
    prod.roles = { script: { role: 'engineer' }, review: { role: 'reviewer' } };
    prod.transitions = [];
    db.seedWorkflow('wf-other', 'proj-2');
    db.seedUser('dylan', { kind: 'human', roles: ['admin', 'pm'] });
    db.seedUser('joiner', { kind: 'human', roles: ['pm'] });
    db.seedUser('eng-human', { kind: 'human', roles: ['engineer'] });
    db.seedUser('agent-eng', { kind: 'agent', roles: ['engineer'], projectId: 'proj-1' });
    const defaultWs = await workspaces.ensureDefaultWorkspace(db, { projectId: 'proj-1', createdBy: 'dylan' });
    return { db, defaultWs };
  };
  // An actor context resolved from the fake's current state, the
  // shape resolveActorContext returns.
  const s4Actor = (db, userId, { authType = 'session', keyWorkspaceId = null } = {}) => ({
    user_id: userId,
    memberships: db.workspaceMembers
      .filter((m) => m.user_id === userId)
      .map((m) => {
        const w = db.workspaces.find((x) => x.id === m.workspace_id);
        return { workspace_id: w.id, project_id: w.project_id, name: w.name, is_default: w.is_default };
      }),
    role_assignments: db.workspaceRoleAssignments
      .filter((a) => a.user_id === userId)
      .map((a) => ({ workspace_id: a.workspace_id, workflow_id: a.workflow_id, role: a.role })),
    key_workspace_id: keyWorkspaceId,
    auth_type: authType,
  });

  await ok('S4: a joiner creates their own Workspace, staffed and pinned, without seeing the default (ticket 119cbdf3)', async () => {
    const { db, defaultWs } = await s4Seed();
    const joiner = s4Actor(db, 'joiner');
    const created = await projects.createWorkspace(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', name: 'Joiner Team', actor: joiner,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.status, 201);
    const ws = created.workspace;
    assert.equal(ws.is_default, false);
    assert.equal(ws.can_manage, true, 'creator manages through their pm assignment');
    // Creator is the only member: human admins join default
    // Workspaces only (decision 2), never a joiner's Workspace.
    assert.deepEqual(
      db.workspaceMembers.filter((m) => m.workspace_id === ws.id).map((m) => m.user_id),
      ['joiner'],
    );
    // Own workflow roles assigned in every included workflow; pins
    // at each included workflow's latest version.
    assert.deepEqual(
      db.workspaceRoleAssignments.filter((a) => a.workspace_id === ws.id && a.user_id === 'joiner')
        .map((a) => `${a.workflow_id}:${a.role}`).sort(),
      ['wf-prod:pm', 'wf-topic:pm'],
    );
    assert.deepEqual(
      db.workspacePins.filter((p) => p.workspace_id === ws.id).map((p) => p.workflow_id).sort(),
      ['wf-prod', 'wf-topic'],
    );
    // Listing is membership-scoped both ways: the joiner does not
    // learn the default Workspace exists, Dylan does not learn the
    // joiner's does (decision 3/4, no maintainer break-glass).
    const joinerList = await projects.listProjectWorkspaces(db, {
      projectId: 'proj-1', actor: s4Actor(db, 'joiner'), actorRoles: ['pm'],
    });
    assert.deepEqual(joinerList.workspaces.map((w) => w.id), [ws.id]);
    const dylanList = await projects.listProjectWorkspaces(db, {
      projectId: 'proj-1', actor: s4Actor(db, 'dylan'), actorRoles: ['admin', 'pm'],
    });
    assert.deepEqual(dylanList.workspaces.map((w) => w.id), [defaultWs.id]);
    // Name collision, API key, wrong role, missing Project.
    const dupe = await projects.createWorkspace(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', name: 'Joiner Team', actor: s4Actor(db, 'joiner'),
    });
    assert.deepEqual([dupe.ok, dupe.status, dupe.error], [false, 409, 'workspace_name_taken']);
    const byKey = await projects.createWorkspace(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', name: 'Key Team',
      actor: s4Actor(db, 'joiner', { authType: 'api_key', keyWorkspaceId: ws.id }),
    });
    assert.deepEqual([byKey.ok, byKey.status, byKey.error], [false, 403, 'api_key_cannot_create_workspace']);
    const byEngineer = await projects.createWorkspace(db, {
      actorId: 'eng-human', actorRoles: ['engineer'], projectId: 'proj-1', name: 'Eng Team',
      actor: s4Actor(db, 'eng-human'),
    });
    assert.deepEqual([byEngineer.ok, byEngineer.status, byEngineer.error], [false, 403, 'wrong_role']);
    const noProject = await projects.createWorkspace(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-nope', name: 'Nowhere',
      actor: s4Actor(db, 'joiner'),
    });
    assert.deepEqual([noProject.ok, noProject.status, noProject.error], [false, 404, 'project_not_found']);
    assert.equal(db.workspaces.filter((w) => !w.is_default).length, 1, 'refusals create nothing');
  });

  await ok('S4: workspace detail is member-only; a non-member admin gets the same 404 (ticket 119cbdf3)', async () => {
    const { db, defaultWs } = await s4Seed();
    const created = await projects.createWorkspace(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', name: 'Joiner Team',
      actor: s4Actor(db, 'joiner'),
    });
    const ws = created.workspace;
    const detail = await projects.getWorkspaceDetail(db, {
      projectId: 'proj-1', workspaceId: ws.id, actor: s4Actor(db, 'joiner'), actorRoles: ['pm'],
    });
    assert.equal(detail.ok, true, JSON.stringify(detail));
    assert.equal(detail.workspace.can_manage, true);
    assert.deepEqual(detail.members.map((m) => m.user_id), ['joiner']);
    assert.deepEqual(
      Object.fromEntries(detail.workflows.map((w) => [w.workflow_id, w.roles])),
      { 'wf-topic': ['worker', 'pm'], 'wf-prod': ['engineer', 'reviewer'] },
      'slot roles come from the pinned definitions',
    );
    assert.equal(detail.pins.length, 2);
    assert.deepEqual(detail.keys, []);
    const adminPeek = await projects.getWorkspaceDetail(db, {
      projectId: 'proj-1', workspaceId: ws.id, actor: s4Actor(db, 'dylan'), actorRoles: ['admin', 'pm'],
    });
    assert.deepEqual([adminPeek.ok, adminPeek.status, adminPeek.error], [false, 404, 'workspace_not_found'],
      'maintainer/admin non-member: no break-glass read');
    const joinerPeek = await projects.getWorkspaceDetail(db, {
      projectId: 'proj-1', workspaceId: defaultWs.id, actor: s4Actor(db, 'joiner'), actorRoles: ['pm'],
    });
    assert.deepEqual([joinerPeek.ok, joinerPeek.status], [false, 404]);
  });

  await ok('S4: staffing slots is explicit — agents get no automatic slot, humans get their own roles (ticket 119cbdf3)', async () => {
    const { db } = await s4Seed();
    const created = await projects.createWorkspace(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', name: 'Joiner Team',
      actor: s4Actor(db, 'joiner'),
    });
    const ws = created.workspace;
    const mgr = () => s4Actor(db, 'joiner');
    const added = await projects.addWorkspaceMember(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      userId: 'agent-eng', actor: mgr(),
    });
    assert.equal(added.ok, true, JSON.stringify(added));
    assert.equal(
      db.workspaceRoleAssignments.filter((a) => a.workspace_id === ws.id && a.user_id === 'agent-eng').length,
      0, 'agent member holds no slot until explicitly assigned',
    );
    const assigned = await projects.assignWorkspaceRole(db, {
      actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      userId: 'agent-eng', workflowId: 'wf-prod', role: 'engineer', actor: mgr(),
    });
    assert.equal(assigned.ok, true, JSON.stringify(assigned));
    const badSlot = await projects.assignWorkspaceRole(db, {
      actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      userId: 'agent-eng', workflowId: 'wf-prod', role: 'worker', actor: mgr(),
    });
    assert.deepEqual([badSlot.ok, badSlot.status, badSlot.error], [false, 400, 'unknown_role_slot'],
      'worker is not a slot of the production workflow');
    const foreign = await projects.assignWorkspaceRole(db, {
      actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      userId: 'agent-eng', workflowId: 'wf-other', role: 'engineer', actor: mgr(),
    });
    assert.deepEqual([foreign.ok, foreign.status, foreign.error], [false, 404, 'workflow_not_found']);
    const nonMember = await projects.assignWorkspaceRole(db, {
      actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      userId: 'eng-human', workflowId: 'wf-prod', role: 'engineer', actor: mgr(),
    });
    assert.deepEqual([nonMember.ok, nonMember.status, nonMember.error], [false, 400, 'not_a_member']);
    const unassigned = await projects.unassignWorkspaceRole(db, {
      actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      userId: 'agent-eng', workflowId: 'wf-prod', role: 'engineer', actor: mgr(),
    });
    assert.equal(unassigned.ok, true, JSON.stringify(unassigned));
    const unassignAgain = await projects.unassignWorkspaceRole(db, {
      actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      userId: 'agent-eng', workflowId: 'wf-prod', role: 'engineer', actor: mgr(),
    });
    assert.deepEqual([unassignAgain.ok, unassignAgain.status, unassignAgain.error],
      [false, 404, 'assignment_not_found']);
    // Human member: own workflow roles provisioned across included
    // workflows, the S1/S3 human rule.
    await projects.addWorkspaceMember(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      userId: 'eng-human', actor: mgr(),
    });
    assert.deepEqual(
      db.workspaceRoleAssignments.filter((a) => a.workspace_id === ws.id && a.user_id === 'eng-human')
        .map((a) => `${a.workflow_id}:${a.role}`).sort(),
      ['wf-prod:engineer', 'wf-topic:engineer'],
    );
    // A non-manager member and an API key cannot manage.
    const byMember = await projects.addWorkspaceMember(db, {
      actorId: 'eng-human', actorRoles: ['engineer'], projectId: 'proj-1', workspaceId: ws.id,
      userId: 'dylan', actor: s4Actor(db, 'eng-human'),
    });
    assert.deepEqual([byMember.ok, byMember.status, byMember.error], [false, 403, 'wrong_role']);
    const byKey = await projects.addWorkspaceMember(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      userId: 'dylan', actor: s4Actor(db, 'joiner', { authType: 'api_key', keyWorkspaceId: ws.id }),
    });
    assert.deepEqual([byKey.ok, byKey.status, byKey.error], [false, 403, 'session_required']);
  });

  await ok('S4: scoped keys are shown once, listed by prefix only, and revoke is Workspace-scoped (ticket 119cbdf3)', async () => {
    const { db, defaultWs } = await s4Seed();
    const created = await projects.createWorkspace(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', name: 'Joiner Team',
      actor: s4Actor(db, 'joiner'),
    });
    const ws = created.workspace;
    const mgr = () => s4Actor(db, 'joiner');
    await projects.addWorkspaceMember(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      userId: 'agent-eng', actor: mgr(),
    });
    const issued = await projects.issueWorkspaceKey(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      userId: 'agent-eng', actor: mgr(),
    });
    assert.equal(issued.ok, true, JSON.stringify(issued));
    assert.equal(issued.status, 201);
    assert.ok(issued.key.key.startsWith('rl_'), 'full key shown once at issuance');
    assert.equal(issued.key.workspace_id, ws.id, 'key is scoped to the Workspace');
    const stored = db.apiKeys.find((k) => k.id === issued.key.id);
    assert.notEqual(stored.key_hash, issued.key.key, 'only the hash is stored');
    assert.ok(!JSON.stringify(stored).includes(issued.key.key), 'plaintext key nowhere in the row');
    const detail = await projects.getWorkspaceDetail(db, {
      projectId: 'proj-1', workspaceId: ws.id, actor: mgr(), actorRoles: ['pm'],
    });
    assert.equal(detail.keys.length, 1);
    assert.equal(detail.keys[0].key, undefined, 'listings never re-serve the full key');
    assert.equal(detail.keys[0].key_prefix, issued.key.key_prefix);
    // Humans hold no keys; non-members hold no scoped key.
    await projects.addWorkspaceMember(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      userId: 'eng-human', actor: mgr(),
    });
    const humanKey = await projects.issueWorkspaceKey(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      userId: 'eng-human', actor: mgr(),
    });
    assert.deepEqual([humanKey.ok, humanKey.status, humanKey.error], [false, 403, 'human_no_api_key']);
    const outsiderKey = await projects.issueWorkspaceKey(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      userId: 'dylan', actor: mgr(),
    });
    assert.deepEqual([outsiderKey.ok, outsiderKey.status, outsiderKey.error], [false, 400, 'not_a_member']);
    // Revoking another Workspace's key answers the same 404 as a
    // nonexistent key, and revokes nothing.
    db.apiKeys.push({
      id: 'key-default', user_id: 'agent-eng', name: 'default key', key_hash: 'x',
      key_prefix: 'rl_zzzz', created_by: 'dylan', workspace_id: defaultWs.id,
      created_at: new Date().toISOString(), last_used_at: null, revoked_at: null,
    });
    const foreignRevoke = await projects.revokeWorkspaceKey(db, {
      actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      keyId: 'key-default', actor: mgr(),
    });
    assert.deepEqual([foreignRevoke.ok, foreignRevoke.status, foreignRevoke.error],
      [false, 404, 'api_key_not_found']);
    assert.equal(db.apiKeys.find((k) => k.id === 'key-default').revoked_at, null);
    const revoked = await projects.revokeWorkspaceKey(db, {
      actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      keyId: issued.key.id, actor: mgr(),
    });
    assert.equal(revoked.ok, true, JSON.stringify(revoked));
    assert.ok(db.apiKeys.find((k) => k.id === issued.key.id).revoked_at, 'key revoked');
  });

  await ok('S4: member removal is durable — tombstone blocks backfill resurrection, re-adding clears it (ticket 119cbdf3)', async () => {
    const { db, defaultWs } = await s4Seed();
    const created = await projects.createWorkspace(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', name: 'Joiner Team',
      actor: s4Actor(db, 'joiner'),
    });
    const ws = created.workspace;
    const mgr = () => s4Actor(db, 'joiner');
    await projects.addWorkspaceMember(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      userId: 'agent-eng', actor: mgr(),
    });
    await projects.assignWorkspaceRole(db, {
      actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      userId: 'agent-eng', workflowId: 'wf-prod', role: 'engineer', actor: mgr(),
    });
    const issued = await projects.issueWorkspaceKey(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      userId: 'agent-eng', actor: mgr(),
    });
    assert.equal(issued.ok, true, JSON.stringify(issued));
    const removed = await projects.removeWorkspaceMember(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      userId: 'agent-eng', actor: mgr(),
    });
    assert.equal(removed.ok, true, JSON.stringify(removed));
    assert.equal(removed.revoked_keys, 1, 'scoped keys revoked on removal');
    assert.equal(await workspaces.isWorkspaceMember(db, 'agent-eng', ws.id), false);
    assert.equal(
      db.workspaceRoleAssignments.filter((a) => a.workspace_id === ws.id && a.user_id === 'agent-eng').length,
      0, 'assignments deleted',
    );
    assert.ok(db.apiKeys.find((k) => k.id === issued.key.id).revoked_at);
    // Simulate the migration-036 startup backfill re-inserting the
    // membership and assignments: the tombstone (migration 038
    // trigger, modeled by the fake) keeps the removal durable.
    await workspaces.addWorkspaceMember(db, ws.id, 'agent-eng');
    await workspaces.addSlotAssignments(db, {
      workspaceId: ws.id, userId: 'agent-eng',
      slots: [{ workflowId: 'wf-prod', role: 'engineer' }],
    });
    assert.equal(await workspaces.isWorkspaceMember(db, 'agent-eng', ws.id), false,
      'backfill cannot resurrect a removed member');
    assert.equal(
      db.workspaceRoleAssignments.filter((a) => a.workspace_id === ws.id && a.user_id === 'agent-eng').length,
      0, 'backfill cannot resurrect removed assignments',
    );
    // Explicit re-adding clears the tombstone and works.
    const readded = await projects.addWorkspaceMember(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      userId: 'agent-eng', actor: mgr(),
    });
    assert.equal(readded.ok, true, JSON.stringify(readded));
    assert.equal(await workspaces.isWorkspaceMember(db, 'agent-eng', ws.id), true);
    assert.equal(db.workspaceMemberRemovals.length, 0, 'tombstone cleared on re-add');
    // Guards: self-removal, non-member, human admin from default.
    const selfRemove = await projects.removeWorkspaceMember(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      userId: 'joiner', actor: mgr(),
    });
    assert.deepEqual([selfRemove.ok, selfRemove.status, selfRemove.error],
      [false, 400, 'cannot_remove_self']);
    const ghostRemove = await projects.removeWorkspaceMember(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      userId: 'eng-human', actor: mgr(),
    });
    assert.deepEqual([ghostRemove.ok, ghostRemove.status, ghostRemove.error],
      [false, 404, 'member_not_found']);
    db.seedUser('admin-2', { kind: 'human', roles: ['admin'] });
    db.workspaceMembers.push({ workspace_id: defaultWs.id, user_id: 'admin-2' });
    const adminRemove = await projects.removeWorkspaceMember(db, {
      actorId: 'dylan', actorRoles: ['admin', 'pm'], projectId: 'proj-1', workspaceId: defaultWs.id,
      userId: 'admin-2', actor: s4Actor(db, 'dylan'),
    });
    assert.deepEqual([adminRemove.ok, adminRemove.status, adminRemove.error],
      [false, 400, 'cannot_remove_admin_from_default']);
  });

  await ok('S4: a pm-assignment manager upgrades their own Workspace pin; a plain member cannot (ticket 119cbdf3)', async () => {
    const { db } = await s4Seed();
    const created = await projects.createWorkspace(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', name: 'Joiner Team',
      actor: s4Actor(db, 'joiner'),
    });
    const ws = created.workspace;
    await workspaces.publishWorkflowVersion(db, {
      workflowId: 'wf-topic',
      definition: { states: [], transitions: [], roles: {} },
      publishedBy: 'dylan',
    });
    const upgraded = await workspaces.upgradeWorkspacePin(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      workflowId: 'wf-topic', actor: s4Actor(db, 'joiner'),
    });
    assert.equal(upgraded.ok, true, JSON.stringify(upgraded));
    assert.equal(upgraded.pin.version, 2, 'joiner manager moves the pin without an admin');
    await projects.addWorkspaceMember(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      userId: 'eng-human', actor: s4Actor(db, 'joiner'),
    });
    const denied = await workspaces.upgradeWorkspacePin(db, {
      actorId: 'eng-human', actorRoles: ['engineer'], projectId: 'proj-1', workspaceId: ws.id,
      workflowId: 'wf-topic', actor: s4Actor(db, 'eng-human'),
    });
    assert.deepEqual([denied.ok, denied.status, denied.error], [false, 403, 'wrong_role']);
  });

  await ok('S4: pin upgrade is session-only — an API-key manager is refused, pin unmoved (ticket 119cbdf3)', async () => {
    const { db } = await s4Seed();
    const created = await projects.createWorkspace(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', name: 'Joiner Team',
      actor: s4Actor(db, 'joiner'),
    });
    const ws = created.workspace;
    await workspaces.publishWorkflowVersion(db, {
      workflowId: 'wf-topic',
      definition: { states: [], transitions: [], roles: {} },
      publishedBy: 'dylan',
    });
    const pinVersion = () => {
      const pin = db.workspacePins.find(
        (p) => p.workspace_id === ws.id && p.workflow_id === 'wf-topic',
      );
      return db.workflowVersions.find((v) => v.id === pin.workflow_version_id).version;
    };
    assert.equal(pinVersion(), 1, 'pin starts at v1');
    // The joiner's own scoped key: member + pm assignment, so the
    // manager gate alone would pass — the session gate must refuse.
    const byKey = await workspaces.upgradeWorkspacePin(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      workflowId: 'wf-topic',
      actor: s4Actor(db, 'joiner', { authType: 'api_key', keyWorkspaceId: ws.id }),
    });
    assert.deepEqual([byKey.ok, byKey.status, byKey.error], [false, 403, 'session_required']);
    assert.equal(pinVersion(), 1, 'refused upgrade does not move the pin');
    // Visibility still resolves first: a key that cannot see the
    // Workspace hears the same 404 as a nonexistent one, no leak.
    const invisible = await workspaces.upgradeWorkspacePin(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      workflowId: 'wf-topic',
      actor: s4Actor(db, 'joiner', { authType: 'api_key', keyWorkspaceId: null }),
    });
    assert.deepEqual([invisible.ok, invisible.status, invisible.error],
      [false, 404, 'workspace_not_found']);
    assert.equal(pinVersion(), 1);
    // The same manager over a session still upgrades.
    const bySession = await workspaces.upgradeWorkspacePin(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', workspaceId: ws.id,
      workflowId: 'wf-topic', actor: s4Actor(db, 'joiner'),
    });
    assert.equal(bySession.ok, true, JSON.stringify(bySession));
    assert.equal(bySession.pin.version, 2);
    assert.equal(pinVersion(), 2);
  });

  await ok('S4: listMyWorkspaces feeds the selector — session memberships, scoped key one, legacy/degraded none (ticket 119cbdf3)', async () => {
    const { db, defaultWs } = await s4Seed();
    const created = await projects.createWorkspace(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', name: 'Joiner Team',
      actor: s4Actor(db, 'joiner'),
    });
    const mine = await projects.listMyWorkspaces(db, {
      actor: s4Actor(db, 'joiner'), actorRoles: ['pm'],
    });
    assert.deepEqual(mine.workspaces.map((w) => w.id), [created.workspace.id]);
    assert.equal(mine.workspaces[0].project_name, 'proj-1');
    assert.equal(mine.workspaces[0].can_manage, true);
    const dylanMine = await projects.listMyWorkspaces(db, {
      actor: s4Actor(db, 'dylan'), actorRoles: ['admin', 'pm'],
    });
    assert.deepEqual(dylanMine.workspaces.map((w) => w.id), [defaultWs.id]);
    const keyMine = await projects.listMyWorkspaces(db, {
      actor: s4Actor(db, 'joiner', { authType: 'api_key', keyWorkspaceId: created.workspace.id }),
      actorRoles: ['pm'],
    });
    assert.deepEqual(keyMine.workspaces.map((w) => w.id), [created.workspace.id]);
    const legacyMine = await projects.listMyWorkspaces(db, {
      actor: s4Actor(db, 'joiner', { authType: 'api_key', keyWorkspaceId: null }),
      actorRoles: ['pm'],
    });
    assert.deepEqual(legacyMine.workspaces, [], 'legacy-unscoped key belongs to no Workspace');
  });

  // ---- Admin-session read-only oversight (ticket 26fed9ef) ------
  await ok('26fed9ef: resolveActorContext carries oversight only for a human admin session', async () => {
    const db = new FakeDb();
    db.seedProject('proj-1');
    db.seedProject('proj-2');
    db.seedWorkspace('ws-1', 'proj-1');
    db.seedWorkspace('ws-partner', 'proj-2');
    db.workspaceMembers.push({ workspace_id: 'ws-1', user_id: 'dylan' });
    const admin = { id: 'dylan', kind: 'human', roles: ['admin', 'pm'] };
    const session = await workspaces.resolveActorContext(db, admin, null, 'session');
    assert.equal(session.admin_session, true);
    assert.deepEqual(session.all_workspaces.map((w) => w.workspace_id).sort(), ['ws-1', 'ws-partner']);
    // Admin-owned API keys (scoped or legacy) never carry it.
    for (const keyScope of ['ws-1', null]) {
      const key = await workspaces.resolveActorContext(db, admin, keyScope, 'api_key');
      assert.equal(key.admin_session, false);
      assert.deepEqual(key.all_workspaces, []);
    }
    // Non-admin session and agent-kind admin session: no widening.
    const pm = await workspaces.resolveActorContext(db, { id: 'pm-1', kind: 'human', roles: ['pm'] }, null, 'session');
    assert.equal(pm.admin_session, false);
    assert.deepEqual(pm.all_workspaces, []);
    const agentAdmin = await workspaces.resolveActorContext(db, { id: 'agent-admin', kind: 'agent', roles: ['admin'] }, null, 'session');
    assert.equal(agentAdmin.admin_session, false);
    assert.deepEqual(agentAdmin.all_workspaces, []);
  });

  await ok('26fed9ef: read set widens for admin session only; member set and member helpers never do', () => {
    const admin = {
      user_id: 'dylan',
      memberships: [{ workspace_id: 'ws-a', project_id: 'proj-a', name: 'Default', is_default: true }],
      role_assignments: [],
      key_workspace_id: null,
      auth_type: 'session',
      admin_session: true,
      all_workspaces: [
        { workspace_id: 'ws-a', project_id: 'proj-a', name: 'Default', is_default: true },
        { workspace_id: 'ws-b', project_id: 'proj-b', name: 'youtube-james', is_default: false },
      ],
    };
    assert.deepEqual([...workspaces.memberWorkspaceIds(admin)], ['ws-a']);
    assert.deepEqual([...workspaces.readVisibleWorkspaceIds(admin)].sort(), ['ws-a', 'ws-b']);
    assert.equal(workspaces.rowVisibleTo(admin, { workspace_id: 'ws-b' }), true, 'read oversight');
    assert.equal(workspaces.memberRowVisibleTo(admin, { workspace_id: 'ws-b' }), false, 'mutation gate stays member-only');
    assert.deepEqual([...workspaces.actorProjectIds(admin)].sort(), ['proj-a', 'proj-b']);
    assert.deepEqual([...workspaces.memberActorProjectIds(admin)], ['proj-a']);
    // Degraded fails closed even with the flag/list present.
    const degraded = { ...admin, degraded: true };
    assert.deepEqual([...workspaces.readVisibleWorkspaceIds(degraded)], ['ws-a']);
    assert.deepEqual([...workspaces.actorProjectIds(degraded)], ['proj-a']);
  });

  await ok('26fed9ef: listMyWorkspaces lists partner Workspaces for admin session, marked non-member and unmanageable', async () => {
    const { db, defaultWs } = await s4Seed();
    const created = await projects.createWorkspace(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-1', name: 'youtube-james',
      actor: s4Actor(db, 'joiner'),
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const adminActor = await workspaces.resolveActorContext(
      db, { id: 'dylan', kind: 'human', roles: ['admin', 'pm'] }, null, 'session'
    );
    const mine = await projects.listMyWorkspaces(db, { actor: adminActor, actorRoles: ['admin', 'pm'] });
    const byId = new Map(mine.workspaces.map((w) => [w.id, w]));
    assert.deepEqual([...byId.keys()].sort(), [created.workspace.id, defaultWs.id].sort());
    assert.equal(byId.get(defaultWs.id).is_member, true);
    assert.equal(byId.get(created.workspace.id).is_member, false, 'membership marked, never faked');
    assert.equal(byId.get(created.workspace.id).can_manage, false);
    // Pin list/upgrade and workspace detail stay membership-gated:
    // the same 404 as a nonexistent Workspace.
    const pins = await workspaces.listWorkspacePins(db, {
      projectId: 'proj-1', workspaceId: created.workspace.id, actor: adminActor,
    });
    assert.deepEqual([pins.ok, pins.status, pins.error], [false, 404, 'workspace_not_found']);
    const upgrade = await workspaces.upgradeWorkspacePin(db, {
      actorId: 'dylan', actorRoles: ['admin', 'pm'], projectId: 'proj-1',
      workspaceId: created.workspace.id, workflowId: 'wf-topic', actor: adminActor,
    });
    assert.deepEqual([upgrade.ok, upgrade.status, upgrade.error], [false, 404, 'workspace_not_found']);
    const detail = await projects.getWorkspaceDetail(db, {
      projectId: 'proj-1', workspaceId: created.workspace.id,
      actor: adminActor, actorRoles: ['admin', 'pm'],
    });
    assert.equal(detail.ok, false);
    assert.equal(detail.status, 404);
    // Project workspace list is a read: partner row listed, marked.
    const listed = await projects.listProjectWorkspaces(db, {
      projectId: 'proj-1', actor: adminActor, actorRoles: ['admin', 'pm'],
    });
    const partner = listed.workspaces.find((w) => w.id === created.workspace.id);
    assert.ok(partner, 'admin session lists the partner Workspace');
    assert.equal(partner.is_member, false);
    assert.equal(partner.can_manage, false);
  });

  // ---- One-click slot provisioning (ticket 9f8086c9) -----------
  // An external two-workflow Project shaped like YouTube after the
  // S5 merge: Topic Selection (worker/planner/pm) + Video
  // Production (pm/engineer/video_producer/reviewer/ui_ux/
  // deployer) — nine slots, two PMs. A joiner PM creates their own
  // Workspace (staffed with their own pm slots only).
  const s6Seed = async ({
    type = 'external', projectName = 'YouTube', workspaceName = 'Partner Team',
    topicName = 'Topic Selection', prodName = 'Video Production',
  } = {}) => {
    const db = new FakeDb();
    db.seedProject('proj-yt', 'wf-prod', { name: projectName, type });
    const def = (pairs) => ({
      states: [
        ...pairs.map(([code, label], i) => ({
          code, label, sort_order: i + 1, is_start: i === 0, is_terminal: false,
        })),
        { code: 'done', label: 'Done', sort_order: pairs.length + 1, is_start: false, is_terminal: true },
      ],
      roles: Object.fromEntries([
        ...pairs.map(([code, , role]) => [code, { role, responsibilities: `Own ${code}.` }]),
        ['done', { role: null, responsibilities: 'Terminal.' }],
      ]),
      transitions: pairs.map(([code], i) => ({
        from: code,
        to: i + 1 < pairs.length ? pairs[i + 1][0] : 'done',
        role: pairs[i][2], kind: 'forward', requiresReason: false, requiresHandoff: false,
      })),
    });
    const topic = db.seedWorkflow('wf-topic', 'proj-yt');
    topic.name = topicName;
    Object.assign(topic, def([
      ['scanning', 'Scanning', 'worker'],
      ['scoring', 'Scoring', 'planner'],
      ['decision', 'Decision', 'pm'],
    ]));
    const prod = db.seedWorkflow('wf-prod', 'proj-yt');
    prod.name = prodName;
    Object.assign(prod, def([
      ['script', 'Script', 'pm'],
      ['production', 'Production', 'engineer'],
      ['video', 'Video', 'video_producer'],
      ['review', 'Review', 'reviewer'],
      ['thumbnail', 'Thumbnail', 'ui_ux'],
      ['upload', 'Upload', 'deployer'],
    ]));
    db.seedUser('dylan', { kind: 'human', roles: ['admin', 'pm'] });
    db.seedUser('joiner', { kind: 'human', roles: ['pm'] });
    db.seedUser('member-eng', { kind: 'human', roles: ['engineer'] });
    const defaultWs = await workspaces.ensureDefaultWorkspace(db, { projectId: 'proj-yt', createdBy: 'dylan' });
    const created = await projects.createWorkspace(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-yt', name: workspaceName,
      actor: s4Actor(db, 'joiner'),
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    return { db, defaultWs, ws: created.workspace };
  };
  const provision = (db, ws, actor, actorId = 'joiner', actorRoles = ['pm']) => projects.provisionWorkspaceSlots(db, {
    actorId, actorRoles, projectId: 'proj-yt', workspaceId: ws.id,
    origin: 'http://relay.test', actor,
  });

  await ok('S6: one click provisions all nine slots with scoped keys and onboarding documents (ticket 9f8086c9)', async () => {
    const { db, ws } = await s6Seed();
    const result = await provision(db, ws, s4Actor(db, 'joiner'));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.status, 201);
    assert.equal(result.provisioned.length, 9, 'nine slots across two workflows');
    assert.deepEqual(result.skipped, []);
    const slots = result.provisioned.map((s) => `${s.workflow_id}:${s.role}`).sort();
    assert.deepEqual(slots, [
      'wf-prod:deployer', 'wf-prod:engineer', 'wf-prod:pm', 'wf-prod:reviewer',
      'wf-prod:ui_ux', 'wf-prod:video_producer',
      'wf-topic:planner', 'wf-topic:pm', 'wf-topic:worker',
    ]);
    // The two PM slots are different agents (the human creator
    // holding pm assignments does not fill them).
    const pms = result.provisioned.filter((s) => s.role === 'pm');
    assert.equal(pms.length, 2);
    assert.notEqual(pms[0].user_id, pms[1].user_id);
    assert.notEqual(pms[0].username, pms[1].username);
    for (const slot of result.provisioned) {
      const user = db.users.find((u) => u.id === slot.user_id);
      assert.equal(user.kind, 'agent');
      assert.equal(user.project_id, 'proj-yt');
      assert.ok(db.workspaceMembers.some((m) => m.workspace_id === ws.id && m.user_id === slot.user_id),
        'agent is a Workspace member');
      assert.ok(db.workspaceRoleAssignments.some((a) => a.workspace_id === ws.id
        && a.workflow_id === slot.workflow_id && a.user_id === slot.user_id && a.role === slot.role),
      'agent holds exactly its slot');
      const keyRow = db.apiKeys.find((k) => k.user_id === slot.user_id);
      assert.equal(keyRow.workspace_id, ws.id, 'key scoped to the Workspace');
      assert.ok(slot.key && slot.key.length > 10, 'full key shown once in the response');
      assert.ok(!JSON.stringify(keyRow).includes(slot.key), 'full key never stored');
      assert.ok(slot.onboarding.markdown.includes(slot.workflow_name), 'onboarding document per slot');
      assert.ok(slot.onboarding.prompt_bundle.markdown.length > 0, 'prompt bundle included');
      assert.ok(result.package_markdown.includes(slot.username), 'package names the agent');
      assert.ok(result.package_markdown.includes(slot.key), 'package carries the shown-once key');
    }
    // Shown once: the management detail serves prefixes only.
    const detail = await projects.getWorkspaceDetail(db, {
      projectId: 'proj-yt', workspaceId: ws.id, actor: s4Actor(db, 'joiner'), actorRoles: ['pm'],
    });
    assert.equal(detail.keys.length, 9);
    for (const slot of result.provisioned) {
      assert.ok(!JSON.stringify(detail.keys).includes(slot.key), 'detail never re-serves a full key');
    }
  });

  // Simulated zero-basis acceptance (ticket 96e7d046): provision a
  // fresh partner Workspace, then act as the partner Muse holding
  // ONLY package_markdown — parse the base URL, usernames, chat
  // rooms and keys out of it, verify each key authenticates as its
  // slot, and confirm the isolation the package promises.
  await ok('zero-basis acceptance: package alone sets up a working partner team (ticket 96e7d046)', async () => {
    const { db, ws, defaultWs } = await s6Seed();
    const result = await provision(db, ws, s4Actor(db, 'joiner'));
    assert.equal(result.ok, true, JSON.stringify(result));
    const pkg = result.package_markdown;

    // The package teaches setup before it lists any key.
    assert.ok(pkg.indexOf('Start here — setup for a fresh Muse') < pkg.indexOf('## Provisioned agents'),
      'setup guide precedes the keys');
    assert.ok(pkg.includes('**Base URL:** http://relay.test'), 'package names the base URL');
    assert.ok(pkg.includes('install -m 600'), 'key-file storage step present');
    assert.ok(pkg.includes('relay-helper.sh'), 'helper script present');
    assert.ok(pkg.includes('two separate verified steps'), 'claim/transition discipline present');
    assert.ok(pkg.includes('checks the queues hourly'), 'duty loop present');
    assert.ok(pkg.includes('Workspace isolation is absolute'), 'isolation expectations present');

    // Parse slots from the package text alone: username + key.
    const parsed = [...pkg.matchAll(/- \*\*Username:\*\* (\S+)[\s\S]*?- \*\*API key \(shown once\):\*\* (\S+)/g)]
      .map((m) => ({ username: m[1], key: m[2] }));
    assert.equal(parsed.length, 9, 'nine slots parse out of the package');
    const auth = require('./auth.js');
    for (const slot of parsed) {
      assert.ok(pkg.includes(`~/.relay-${slot.username}-api-key`), `key file named for ${slot.username}`);
      const record = await auth.authenticateApiKeyRecord(db, slot.key);
      assert.ok(record, `key from the package authenticates: ${slot.username}`);
      assert.equal(record.user.username, slot.username, 'key belongs to its slot agent');
      assert.equal(record.keyWorkspaceId, ws.id, 'key scoped to the partner Workspace');
      // Isolation as promised: the partner key sees its Workspace
      // only, never the default Workspace of the same Project.
      const actor = await workspaces.resolveActorContext(db, record.user, record.keyWorkspaceId, 'api_key');
      const visible = workspaces.memberWorkspaceIds(actor);
      assert.ok(visible.has(ws.id), 'partner Workspace visible');
      assert.ok(!visible.has(defaultWs.id), 'default Workspace invisible to the partner key');
    }
    // Both PM chats are named distinctly in the setup map.
    assert.ok(pkg.includes('YouTube Topic Selection PM'), 'topic PM chat named');
    assert.ok(pkg.includes('YouTube Video Production PM'), 'production PM chat named');
  });

  await ok('S6: gate order — foreign 404, api_key 403 session_required, plain member 403 wrong_role (ticket 9f8086c9)', async () => {
    const { db, ws, defaultWs } = await s6Seed();
    // Non-member admin: the same 404 as a nonexistent Workspace.
    const foreign = await provision(db, ws, s4Actor(db, 'dylan'), 'dylan', ['admin', 'pm']);
    assert.deepEqual([foreign.ok, foreign.status, foreign.error], [false, 404, 'workspace_not_found']);
    // The manager's own scoped key: visible, but keys never mint keys.
    const byKey = await provision(db, ws, s4Actor(db, 'joiner', { authType: 'api_key', keyWorkspaceId: ws.id }));
    assert.deepEqual([byKey.ok, byKey.status, byKey.error], [false, 403, 'session_required']);
    // A plain member (no admin role, no pm assignment): wrong_role.
    await projects.addWorkspaceMember(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-yt', workspaceId: ws.id,
      userId: 'member-eng', actor: s4Actor(db, 'joiner'),
    });
    const plain = await provision(db, ws, s4Actor(db, 'member-eng'), 'member-eng', ['engineer']);
    assert.deepEqual([plain.ok, plain.status, plain.error], [false, 403, 'wrong_role']);
    // A degraded actor fails closed with the 404, never a 500.
    const degraded = await provision(db, ws, {
      ...s4Actor(db, 'joiner'), degraded: true, memberships: [], role_assignments: [],
    });
    assert.deepEqual([degraded.ok, degraded.status], [false, 404]);
    assert.equal(db.users.filter((u) => u.kind === 'agent').length, 0, 'refusals create nothing');
    assert.equal(db.apiKeys.length, 0, 'refusals mint nothing');
    assert.ok(defaultWs.id !== ws.id);
  });

  await ok('S6: idempotent re-run provisions nothing and mints no new keys (ticket 9f8086c9)', async () => {
    const { db, ws } = await s6Seed();
    const first = await provision(db, ws, s4Actor(db, 'joiner'));
    assert.equal(first.provisioned.length, 9);
    const usersAfter = db.users.length;
    const keysAfter = db.apiKeys.length;
    const second = await provision(db, ws, s4Actor(db, 'joiner'));
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.status, 200);
    assert.deepEqual(second.provisioned, []);
    assert.equal(second.skipped.length, 9, 'every slot reported staffed');
    assert.ok(second.skipped.every((s) => s.held_by), 'skipped slots name their holder');
    assert.equal(db.users.length, usersAfter, 'no duplicate agents');
    assert.equal(db.apiKeys.length, keysAfter, 'no re-issued keys');
    for (const slot of first.provisioned) {
      assert.ok(!second.package_markdown.includes(slot.key), 're-run package carries no keys');
    }
  });

  await ok('long names: the live shape provisions nine slots with fitted usernames and key names (ticket 68d55f2d)', async () => {
    // The exact live failure: YouTube + onboarding-verify-20261213
    // + Video Production + video_producer composed a 66-char
    // username and the first key mint failed the whole package
    // with "Key name must be at most 64 characters".
    const seedOpts = { workspaceName: 'onboarding-verify-20261213' };
    const { db, ws } = await s6Seed(seedOpts);
    const result = await provision(db, ws, s4Actor(db, 'joiner'));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.status, 201);
    assert.equal(result.provisioned.length, 9, 'all nine slots provision');
    const usernames = result.provisioned.map((s) => s.username);
    assert.equal(new Set(usernames).size, 9, 'usernames unique');
    for (const slot of result.provisioned) {
      assert.ok(slot.username.length <= 60,
        `username ${slot.username} (${slot.username.length}) fits the generated cap`);
      assert.ok(slot.username.endsWith(`-${slot.role}`), 'role tail stays readable');
      const keyRow = db.apiKeys.find((k) => k.user_id === slot.user_id);
      assert.ok(keyRow.name.length <= 64,
        `key name ${keyRow.name} (${keyRow.name.length}) fits the limit`);
      assert.equal(keyRow.name, `${slot.username} key`, 'short-enough usernames keep the plain key name');
    }
    // Deterministic: a fresh seed with the same names reproduces
    // the same usernames (no random component in the fitting).
    const again = await s6Seed(seedOpts);
    const rerun = await provision(again.db, again.ws, s4Actor(again.db, 'joiner'));
    assert.deepEqual(
      rerun.provisioned.map((s) => s.username).sort(),
      [...usernames].sort(),
      'fitted usernames are deterministic across runs',
    );
    // Idempotent re-run on the first seed provisions nothing.
    const second = await provision(db, ws, s4Actor(db, 'joiner'));
    assert.equal(second.status, 200);
    assert.deepEqual(second.provisioned, []);
    assert.equal(second.skipped.length, 9);
  });

  await ok('long names: extreme project/workspace/workflow names still provision (ticket 68d55f2d)', async () => {
    const { db, ws } = await s6Seed({
      projectName: 'A Very Long Project Name For Length Testing Purposes',
      workspaceName: 'an-extremely-long-partner-workspace-name-20261213',
      topicName: 'Topic Selection And Candidate Scoring Workflow',
      prodName: 'Video Production And Publishing Workflow',
    });
    const result = await provision(db, ws, s4Actor(db, 'joiner'));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.provisioned.length, 9);
    const usernames = result.provisioned.map((s) => s.username);
    assert.equal(new Set(usernames).size, 9, 'usernames unique under truncation');
    for (const slot of result.provisioned) {
      assert.ok(slot.username.length <= 60, `username ${slot.username} fits`);
      assert.ok(slot.username.endsWith(`-${slot.role}`), 'role tail stays readable');
      const keyRow = db.apiKeys.find((k) => k.user_id === slot.user_id);
      assert.ok(keyRow.name.length <= 64, `key name ${keyRow.name} fits`);
    }
  });

  await ok('atomicity: a forced mid-package failure leaves no half-provisioned state (ticket 68d55f2d)', async () => {
    const { db, ws } = await s6Seed({ workspaceName: 'onboarding-verify-20261213' });
    const before = {
      users: db.users.length,
      members: db.workspaceMembers.length,
      assignments: db.workspaceRoleAssignments.length,
      keys: db.apiKeys.length,
      documents: db.documents.length,
    };
    // Fail the fifth key mint: four slots are fully created
    // inside the transaction when the failure hits.
    const realQuery = db.query.bind(db);
    let keyInserts = 0;
    db.query = async (text, params) => {
      if (String(text).includes('INSERT INTO api_keys')) {
        keyInserts++;
        if (keyInserts === 5) throw new Error('forced mid-package failure');
      }
      return realQuery(text, params);
    };
    await assert.rejects(
      provision(db, ws, s4Actor(db, 'joiner')),
      /forced mid-package failure/,
    );
    db.query = realQuery;
    assert.equal(db.users.length, before.users, 'no agent accounts remain');
    assert.equal(db.workspaceMembers.length, before.members, 'no memberships remain');
    assert.equal(db.workspaceRoleAssignments.length, before.assignments, 'no assignments remain');
    assert.equal(db.apiKeys.length, before.keys, 'no keys remain');
    assert.equal(db.documents.length, before.documents, 'no onboarding documents remain');
    // And the package can simply be retried afterwards.
    const retry = await provision(db, ws, s4Actor(db, 'joiner'));
    assert.equal(retry.ok, true, JSON.stringify(retry));
    assert.equal(retry.provisioned.length, 9, 'retry provisions all nine slots');
  });

  await ok('S6: a slot held by an active agent is skipped; a deactivated holder does not fill it (ticket 9f8086c9)', async () => {
    const { db, ws } = await s6Seed();
    // Pre-staff the production engineer slot with an existing agent.
    db.seedUser('existing-eng', { kind: 'agent', roles: ['engineer'], projectId: 'proj-yt' });
    await projects.addWorkspaceMember(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-yt', workspaceId: ws.id,
      userId: 'existing-eng', actor: s4Actor(db, 'joiner'),
    });
    await projects.assignWorkspaceRole(db, {
      actorRoles: ['pm'], projectId: 'proj-yt', workspaceId: ws.id,
      userId: 'existing-eng', workflowId: 'wf-prod', role: 'engineer', actor: s4Actor(db, 'joiner'),
    });
    // A deactivated agent holding the worker slot does not fill it.
    const dead = db.seedUser('dead-worker', { kind: 'agent', roles: ['worker'], projectId: 'proj-yt' });
    dead.is_active = false;
    await projects.addWorkspaceMember(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-yt', workspaceId: ws.id,
      userId: 'dead-worker', actor: s4Actor(db, 'joiner'),
    });
    await projects.assignWorkspaceRole(db, {
      actorRoles: ['pm'], projectId: 'proj-yt', workspaceId: ws.id,
      userId: 'dead-worker', workflowId: 'wf-topic', role: 'worker', actor: s4Actor(db, 'joiner'),
    });
    const result = await provision(db, ws, s4Actor(db, 'joiner'));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.provisioned.length, 8);
    assert.deepEqual(
      result.skipped.map((s) => `${s.workflow_id}:${s.role}:${s.held_by}`),
      ['wf-prod:engineer:existing-eng'],
    );
    assert.ok(result.provisioned.some((s) => s.workflow_id === 'wf-topic' && s.role === 'worker'),
      'deactivated holder replaced by a fresh agent');
    assert.equal(db.apiKeys.filter((k) => k.user_id === 'existing-eng').length, 0,
      'skipped slot gets no new key');
  });

  await ok('S6: a provisioned key reaches only its Workspace (ticket 9f8086c9)', async () => {
    const { db, ws, defaultWs } = await s6Seed();
    const result = await provision(db, ws, s4Actor(db, 'joiner'));
    const pm = result.provisioned.find((s) => s.workflow_id === 'wf-topic' && s.role === 'pm');
    const keyActor = s4Actor(db, pm.user_id, { authType: 'api_key', keyWorkspaceId: ws.id });
    assert.deepEqual(
      [...workspaces.memberWorkspaceIds(keyActor)], [ws.id],
      'scoped key sees its one Workspace, never the default',
    );
    assert.equal(workspaces.rowVisibleTo(keyActor, { workspace_id: ws.id }), true);
    assert.equal(workspaces.rowVisibleTo(keyActor, { workspace_id: defaultWs.id }), false);
    // And the key cannot provision (session-only), even as the PM.
    const selfProvision = await provision(db, ws, keyActor, pm.user_id, ['pm']);
    assert.deepEqual([selfProvision.ok, selfProvision.status, selfProvision.error],
      [false, 403, 'session_required'], 'a partner PM agent cannot self-provision');
  });

  await ok('S6: internal Project provisions agents and keys without onboarding documents (ticket 9f8086c9)', async () => {
    const { db, ws } = await s6Seed({ type: 'internal' });
    const result = await provision(db, ws, s4Actor(db, 'joiner'));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.provisioned.length, 9);
    assert.ok(result.provisioned.every((s) => s.onboarding === null),
      'onboarding documents are an external-Project surface');
    assert.ok(result.provisioned.every((s) => s.key), 'keys still shown once');
    assert.ok(!result.package_markdown.includes('Project prompt bundle'));
  });

  await ok('story_editor slot derives from the pinned definition: v2 provisions ten, v1 stays nine (ticket e599f389)', async () => {
    // Partner-pinned v1 (the s6 seed, no story_editor anywhere):
    // provisioning derives exactly the nine v1 slots, unaffected.
    const v1 = await s6Seed();
    const v1Result = await provision(v1.db, v1.ws, s4Actor(v1.db, 'joiner'));
    assert.equal(v1Result.ok, true, JSON.stringify(v1Result));
    assert.equal(v1Result.provisioned.length, 9, 'v1 pin provisions nine slots');
    assert.ok(!v1Result.provisioned.some((s) => s.role === 'story_editor'), 'no story_editor slot in v1');

    // A v2-shaped definition naming story_editor validates and the
    // slot count follows the definition (no hardcoded nine).
    const workflowsSvc = require('./workflows.js');
    const check = workflowsSvc.validateWorkflowDefinition({
      states: [
        { code: 'script', label: 'Script', is_start: true, is_terminal: false },
        { code: 'narrative_polish', label: 'Narrative polish', is_start: false, is_terminal: false },
        { code: 'done', label: 'Done', is_start: false, is_terminal: true },
      ],
      transitions: [
        { from: 'script', to: 'narrative_polish', role: 'engineer', kind: 'forward', requiresReason: false, requiresHandoff: false },
        { from: 'narrative_polish', to: 'done', role: 'story_editor', kind: 'forward', requiresReason: false, requiresHandoff: true },
      ],
      roles: {
        script: { role: 'engineer', responsibilities: 'Write the script.' },
        narrative_polish: { role: 'story_editor', responsibilities: 'Frame the story and polish the narrative.' },
        done: { role: null, responsibilities: 'Terminal.' },
      },
    });
    assert.equal(check.ok, true, JSON.stringify(check));

    // Provisioning a Workspace pinned to a v2-shaped production
    // definition (story_editor state added) yields the tenth slot.
    const db = new FakeDb();
    db.seedProject('proj-yt', 'wf-prod', { name: 'YouTube', type: 'external' });
    const pairs = [
      ['script', 'Script', 'pm'],
      ['story', 'Story framing', 'story_editor'],
      ['production', 'Production', 'engineer'],
      ['video', 'Video', 'video_producer'],
      ['review', 'Review', 'reviewer'],
      ['thumbnail', 'Thumbnail', 'ui_ux'],
      ['upload', 'Upload', 'deployer'],
    ];
    const prod = db.seedWorkflow('wf-prod', 'proj-yt');
    prod.name = 'Video Production';
    Object.assign(prod, {
      states: [
        ...pairs.map(([code, label], i) => ({ code, label, sort_order: i + 1, is_start: i === 0, is_terminal: false })),
        { code: 'done', label: 'Done', sort_order: pairs.length + 1, is_start: false, is_terminal: true },
      ],
      roles: Object.fromEntries([
        ...pairs.map(([code, , role]) => [code, { role, responsibilities: `Own ${code}.` }]),
        ['done', { role: null, responsibilities: 'Terminal.' }],
      ]),
      transitions: pairs.map(([code], i) => ({
        from: code,
        to: i + 1 < pairs.length ? pairs[i + 1][0] : 'done',
        role: pairs[i][2], kind: 'forward', requiresReason: false, requiresHandoff: false,
      })),
    });
    const topic = db.seedWorkflow('wf-topic', 'proj-yt');
    topic.name = 'Topic Selection';
    const topicPairs = [['scanning', 'Scanning', 'worker'], ['scoring', 'Scoring', 'planner'], ['decision', 'Decision', 'pm']];
    Object.assign(topic, {
      states: [
        ...topicPairs.map(([code, label], i) => ({ code, label, sort_order: i + 1, is_start: i === 0, is_terminal: false })),
        { code: 'done', label: 'Done', sort_order: topicPairs.length + 1, is_start: false, is_terminal: true },
      ],
      roles: Object.fromEntries([
        ...topicPairs.map(([code, , role]) => [code, { role, responsibilities: `Own ${code}.` }]),
        ['done', { role: null, responsibilities: 'Terminal.' }],
      ]),
      transitions: topicPairs.map(([code], i) => ({
        from: code,
        to: i + 1 < topicPairs.length ? topicPairs[i + 1][0] : 'done',
        role: topicPairs[i][2], kind: 'forward', requiresReason: false, requiresHandoff: false,
      })),
    });
    db.seedUser('joiner', { kind: 'human', roles: ['pm'] });
    const created = await projects.createWorkspace(db, {
      actorId: 'joiner', actorRoles: ['pm'], projectId: 'proj-yt', name: 'Default Team',
      actor: s4Actor(db, 'joiner'),
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const result = await provision(db, created.workspace, s4Actor(db, 'joiner'));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.provisioned.length, 10, 'ten slots once flow v2 names story_editor');
    const storySlot = result.provisioned.find((s) => s.role === 'story_editor');
    assert.ok(storySlot, 'story_editor slot provisioned');
    assert.equal(storySlot.workflow_id, 'wf-prod');
    assert.ok(storySlot.key && storySlot.key.length > 10, 'scoped key issued for the story_editor slot');
    assert.ok(storySlot.onboarding.markdown.includes('Story Editor'), 'onboarding document names Story Editor');
  });

  await ok('S6: an archived Project provisions nothing (ticket 9f8086c9)', async () => {
    const { db, ws } = await s6Seed();
    const project = db.projects.find((p) => p.id === 'proj-yt');
    project.archived_at = new Date().toISOString();
    project.merged_into_project_id = 'proj-canonical';
    const result = await provision(db, ws, s4Actor(db, 'joiner'));
    assert.deepEqual([result.ok, result.status, result.error], [false, 409, 'project_archived']);
    assert.equal(db.users.filter((u) => u.kind === 'agent').length, 0);
    assert.equal(db.apiKeys.length, 0);
  });

  console.log(`\n${passed} workspace service tests passed.`);
}

main();
