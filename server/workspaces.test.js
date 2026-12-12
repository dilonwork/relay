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
    this.seq = 0;
  }

  _norm(sql) {
    return sql.replace(/\s+/g, ' ').trim();
  }

  seedProject(id, workflowId = null) {
    const p = { id, name: id, workflow_id: workflowId, created_at: new Date().toISOString() };
    this.projects.push(p);
    return p;
  }

  seedWorkflow(id, projectId = null) {
    const w = { id, project_id: projectId, name: id };
    this.workflows.push(w);
    return w;
  }

  seedUser(id, { kind = 'agent', roles = [], projectId = null } = {}) {
    const u = { id, username: id, kind, roles: [...roles], project_id: projectId, is_active: true };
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
    if (sql.startsWith('SELECT workspace_id FROM workspace_members')) {
      return {
        rows: this.workspaceMembers
          .filter((m) => m.workspace_id === params[0] && m.user_id === params[1])
          .map((m) => ({ workspace_id: m.workspace_id })),
      };
    }
    if (sql.startsWith('SELECT role FROM workspace_role_assignments')) {
      return {
        rows: this.workspaceRoleAssignments
          .filter((a) => a.workspace_id === params[0] && a.workflow_id === params[1]
            && a.user_id === params[2] && a.role === params[3])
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
    throw new Error(`FakeDb: unhandled query: ${sql}`);
  }

  async withTransaction(fn) {
    return fn(this);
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

  console.log(`\n${passed} workspace service tests passed.`);
}

main();
