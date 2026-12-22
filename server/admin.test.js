// Relay admin overview unit tests (no live database needed).
// Run: node server/admin.test.js
// The overview is tested against an in-memory FakeDb implementing the
// same { query } interface as server/database.js.
const assert = require('node:assert/strict');
const admin = require('./admin.js');
const onboarding = require('./onboarding.js');
const { overviewStatusGroups } = require('../src/helpers.ts');

let passed = 0;
function ok(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((err) => { console.error(`  ✗ ${name}\n    ${err.message}`); process.exitCode = 1; });
}

// In-memory stand-in for the pg pool: understands exactly the SQL
// statements the admin overview issues, nothing else.
class FakeDb {
  constructor() {
    this.users = [];
    this.tickets = [];
    this.transitions = [];
    this.projects = [];
    this.syncRows = [];
    this.workflows = [];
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

  async query(text, params = []) {
    const sql = this._norm(text);

    if (sql === 'SELECT 1 AS ok') {
      return { rows: [{ ok: 1 }] };
    }
    if (sql === 'SELECT * FROM users ORDER BY created_at ASC, id ASC') {
      return { rows: this.users.map((u) => ({ ...u, roles: [...u.roles] })) };
    }
    if (/^SELECT \* FROM users WHERE id = \$1/.test(sql)) {
      const u = this.users.find((x) => x.id === params[0]);
      return { rows: u ? [{ ...u, roles: [...u.roles] }] : [] };
    }
    if (/^SELECT \* FROM projects WHERE id = \$1/.test(sql)) {
      const p = this.projects.find((x) => x.id === params[0]);
      return { rows: p ? [{ ...p }] : [] };
    }
    if (sql.startsWith('UPDATE users SET project_id')) {
      const u = this.users.find((x) => x.id === params[1]);
      if (!u) return { rows: [] };
      u.project_id = params[0];
      u.updated_at = new Date().toISOString();
      return { rows: [{ ...u, roles: [...u.roles] }] };
    }
    if (sql === 'SELECT COUNT(*) AS count FROM ticket_transitions') {
      return { rows: [{ count: String(this.transitions.length) }] };
    }
    // Ticket rows with their Workspace and pinned workflow, so the
    // overview can count by status and name the terminal statuses
    // from the definitions (tickets fdc8d948, 9d47da27); transition
    // ticket ids and a wider recent window follow for the
    // actor-filtered path.
    if (sql === 'SELECT id, status, workspace_id, workflow_id, workflow_version_id FROM tickets') {
      return {
        rows: this.tickets.map((t) => ({
          id: t.id,
          status: t.status,
          workspace_id: t.workspace_id ?? null,
          workflow_id: t.workflow_id ?? null,
          workflow_version_id: t.workflow_version_id ?? null,
        })),
      };
    }
    if (sql === 'SELECT * FROM workflows WHERE id = $1') {
      const w = this.workflows.find((x) => x.id === params[0]);
      return { rows: w ? [{ ...w }] : [] };
    }
    if (sql === 'SELECT ticket_id FROM ticket_transitions') {
      return { rows: this.transitions.map((t) => ({ ticket_id: t.ticket_id })) };
    }
    if (sql === 'SELECT * FROM ticket_transitions ORDER BY created_at DESC, id DESC LIMIT 200') {
      const sorted = [...this.transitions].sort((a, b) =>
        b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
      return { rows: sorted.slice(0, 200).map((t) => ({ ...t })) };
    }
    if (sql === 'SELECT * FROM ticket_transitions ORDER BY created_at DESC, id DESC LIMIT 10') {
      const sorted = [...this.transitions].sort((a, b) =>
        b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
      return { rows: sorted.slice(0, 10).map((t) => ({ ...t })) };
    }
    // Onboarding sync state (ticket 474f772a): the overview lists every
    // project and every recorded sync row, stale or not.
    if (sql === 'SELECT * FROM projects ORDER BY name ASC, id ASC') {
      const sorted = [...this.projects].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      return { rows: sorted.map((p) => ({ ...p })) };
    }
    if (sql === 'SELECT * FROM agent_onboarding_sync ORDER BY project_id ASC, user_id ASC, role ASC') {
      const sorted = [...this.syncRows].sort((a, b) =>
        a.project_id.localeCompare(b.project_id) || a.user_id.localeCompare(b.user_id) || a.role.localeCompare(b.role));
      return { rows: sorted.map((r) => ({ ...r })) };
    }

    if (sql.startsWith('SELECT * FROM workspaces WHERE project_id = $1 AND is_default')) {
      const w = this.workspaces.find((x) => x.project_id === params[0] && x.is_default);
      return { rows: w ? [{ ...w }] : [] };
    }
    if (sql.startsWith('SELECT * FROM workspaces WHERE id = $1')) {
      const w = this.workspaces.find((x) => x.id === params[0]);
      return { rows: w ? [{ ...w }] : [] };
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
    const snap = JSON.stringify({ users: this.users, projects: this.projects });
    try {
      return await fn(this);
    } catch (err) {
      const restored = JSON.parse(snap);
      this.users = restored.users;
      this.projects = restored.projects;
      throw err;
    }
  }
}

function seedDb() {
  const db = new FakeDb();
  db.projects = [
    { id: 'proj-1', name: 'WebTracker', description: '' },
    { id: 'proj-2', name: 'Drydock', description: '' },
  ];
  db.users = [
    { id: 'u-1', username: 'dylan', password_hash: 'scrypt$00$00', display_name: 'Dylan', roles: ['admin', 'pm'], project_id: null, is_active: true, created_at: '2026-11-11T00:00:00.000Z', updated_at: '2026-11-11T00:00:00.000Z' },
    { id: 'u-2', username: 'dev', password_hash: 'scrypt$00$00', display_name: 'Dev', roles: ['engineer'], project_id: null, is_active: true, created_at: '2026-11-11T00:01:00.000Z', updated_at: '2026-11-11T00:01:00.000Z' },
    { id: 'u-3', username: 'old', password_hash: 'scrypt$00$00', display_name: 'Old', roles: ['tester'], project_id: null, is_active: false, created_at: '2026-11-11T00:02:00.000Z', updated_at: '2026-11-11T00:02:00.000Z' },
  ];
  db.tickets = [
    { id: 't-1', status: 'requirement' },
    { id: 't-2', status: 'in_dev' },
    { id: 't-3', status: 'in_dev' },
    { id: 't-4', status: 'delivered' },
  ];
  for (let i = 0; i < 12; i++) {
    db.transitions.push({
      id: `tr-${String(i).padStart(2, '0')}`,
      ticket_id: 't-2',
      actor_id: 'u-2',
      actor_role: 'engineer',
      from_status: 'pending_dev',
      to_status: 'in_dev',
      reason: '',
      artifacts: [],
      result: 'applied',
      created_at: `2026-11-11T00:${String(i).padStart(2, '0')}:00.000Z`,
    });
  }
  return db;
}

async function main() {
  console.log('Relay admin overview tests:');

  await ok('overview counts users, tickets by status, transitions, and DB health', async () => {
    const overview = await admin.getOverview(seedDb());
    assert.equal(overview.db.ok, true);
    assert.equal(overview.users.count, 3);
    assert.equal(overview.tickets.total, 4);
    assert.deepEqual(overview.tickets.byStatus, { requirement: 1, in_dev: 2, delivered: 1 });
    assert.equal(overview.transitions.total, 12);
  });

  await ok('overview carries onboarding sync: current version, stale agents and counts per project', async () => {
    const db = seedDb();
    const current = await onboarding.computeOnboardingVersion(db, 'proj-1');
    assert.equal(current.ok, true, JSON.stringify(current));
    db.projects.push({ id: 'proj-3', name: 'Empty', description: '' });
    db.syncRows = [
      { project_id: 'proj-1', user_id: 'u-2', role: 'engineer', synced_version: 'deadbeef0000', synced_at: '2026-12-05T00:00:00.000Z' },
      { project_id: 'proj-1', user_id: 'u-1', role: 'pm', synced_version: current.version, synced_at: '2026-12-05T00:01:00.000Z' },
      { project_id: 'proj-2', user_id: 'u-2', role: 'engineer', synced_version: null, synced_at: null },
    ];
    const overview = await admin.getOverview(db);
    const p1 = overview.onboarding_sync.projects.find((p) => p.project.id === 'proj-1');
    assert.equal(p1.version, current.version);
    assert.equal(p1.stale.length, 1);
    assert.equal(p1.stale[0].user_id, 'u-2');
    assert.equal(p1.stale[0].username, 'dev');
    assert.equal(p1.stale[0].role, 'engineer');
    assert.equal(p1.stale[0].synced_version, 'deadbeef0000');
    assert.equal(p1.stale[0].stale, true);
    assert.deepEqual(p1.counts, { total: 2, stale: 1, current: 1, never_recorded: 0 });
    const p2 = overview.onboarding_sync.projects.find((p) => p.project.id === 'proj-2');
    assert.equal(p2.stale.length, 0, 'a never-recorded row is not stale');
    assert.deepEqual(p2.counts, { total: 1, stale: 0, current: 0, never_recorded: 1 });
    const p3 = overview.onboarding_sync.projects.find((p) => p.project.id === 'proj-3');
    assert.equal(p3.stale.length, 0);
    assert.deepEqual(p3.counts, { total: 0, stale: 0, current: 0, never_recorded: 0 });
  });

  await ok('user list never includes password hashes', async () => {
    const overview = await admin.getOverview(seedDb());
    assert.equal(overview.users.list.length, 3);
    assert.ok(overview.users.list.every((u) => !('password_hash' in u)));
    assert.deepEqual(overview.users.list.map((u) => u.username), ['dylan', 'dev', 'old']);
    assert.deepEqual(overview.users.list[0].roles, ['admin', 'pm']);
    assert.equal(overview.users.list[2].is_active, false);
    // Public user data carries the assigned project (null = unassigned).
    assert.equal(overview.users.list[0].project_id, null);
  });

  await ok('assign a user to a project, move them, and clear the assignment', async () => {
    const db = seedDb();
    const assigned = await admin.assignUserProject(db, 'u-2', 'proj-1');
    assert.equal(assigned.ok, true);
    assert.equal(assigned.status, 200);
    assert.equal(assigned.user.id, 'u-2');
    assert.equal(assigned.user.project_id, 'proj-1');
    assert.equal('password_hash' in assigned.user, false);
    const moved = await admin.assignUserProject(db, 'u-2', 'proj-2');
    assert.equal(moved.ok, true);
    assert.equal(moved.user.project_id, 'proj-2');
    const cleared = await admin.assignUserProject(db, 'u-2', null);
    assert.equal(cleared.ok, true);
    assert.equal(cleared.user.project_id, null);
    const clearedBlank = await admin.assignUserProject(db, 'u-2', '   ');
    assert.equal(clearedBlank.ok, true);
    assert.equal(clearedBlank.user.project_id, null);
    // The stored row follows the returned user.
    const overview = await admin.getOverview(db);
    assert.equal(overview.users.list.find((u) => u.id === 'u-2').project_id, null);
  });

  await ok('assign rejects an unknown user (404) and an unknown project (400)', async () => {
    const db = seedDb();
    const noUser = await admin.assignUserProject(db, 'no-such-user', 'proj-1');
    assert.equal(noUser.ok, false);
    assert.equal(noUser.status, 404);
    assert.equal(noUser.error, 'user_not_found');
    const noProject = await admin.assignUserProject(db, 'u-2', 'no-such-project');
    assert.equal(noProject.ok, false);
    assert.equal(noProject.status, 400);
    assert.equal(noProject.error, 'unknown_project');
    // Failed attempts change nothing.
    assert.equal(db.users.find((u) => u.id === 'u-2').project_id, null);
  });

  await ok('recent audit entries are the newest ten, newest first', async () => {
    const overview = await admin.getOverview(seedDb());
    assert.equal(overview.transitions.recent.length, 10);
    assert.deepEqual(
      overview.transitions.recent.map((t) => t.id),
      ['tr-11', 'tr-10', 'tr-09', 'tr-08', 'tr-07', 'tr-06', 'tr-05', 'tr-04', 'tr-03', 'tr-02']
    );
  });

  await ok('overview on an empty system reports zeroes', async () => {
    const overview = await admin.getOverview(new FakeDb());
    assert.equal(overview.db.ok, true);
    assert.equal(overview.users.count, 0);
    assert.deepEqual(overview.users.list, []);
    assert.equal(overview.tickets.total, 0);
    assert.deepEqual(overview.tickets.byStatus, {});
    assert.equal(overview.transitions.total, 0);
    assert.deepEqual(overview.transitions.recent, []);
  });

  await ok('a failing health probe fails the overview', async () => {
    const db = new FakeDb();
    db.query = async (text) => {
      if (text === 'SELECT 1 AS ok') return { rows: [{ ok: 0 }] };
      throw new Error('unreachable');
    };
    await assert.rejects(admin.getOverview(db), /Database health check failed/);
  });


  await ok('S2: overview aggregates, recent transitions and onboarding sync count visible Workspaces only', async () => {
    const db = seedDb();
    // t-1/t-2 in ws-a, t-3/t-4 in ws-b; all 12 seeded transitions
    // belong to t-2 (ws-a). Add newer transitions on a ws-b ticket:
    // they must neither appear in recent nor push visible rows out.
    db.tickets[0].workspace_id = 'ws-a';
    db.tickets[1].workspace_id = 'ws-a';
    db.tickets[2].workspace_id = 'ws-b';
    db.tickets[3].workspace_id = 'ws-b';
    for (let i = 0; i < 5; i++) {
      db.transitions.push({
        id: `tr-b${i}`, ticket_id: 't-3', actor_id: 'u-2', actor_role: 'engineer',
        from_status: 'pending_dev', to_status: 'in_dev', reason: '', artifacts: [],
        result: 'applied', created_at: `2026-11-12T00:0${i}:00.000Z`,
      });
    }
    db.syncRows = [
      { project_id: 'proj-1', user_id: 'u-2', role: 'engineer', synced_version: null, synced_at: null },
      { project_id: 'proj-2', user_id: 'u-2', role: 'engineer', synced_version: null, synced_at: null },
    ];
    const memberA = {
      user_id: 'u-1',
      memberships: [{ workspace_id: 'ws-a', project_id: 'proj-1', name: 'Default', is_default: true }],
      role_assignments: [], key_workspace_id: null, auth_type: 'session',
    };
    const overview = await admin.getOverview(db, memberA);
    assert.equal(overview.tickets.total, 2, 'only ws-a tickets counted');
    assert.deepEqual(overview.tickets.byStatus, { requirement: 1, in_dev: 1 });
    assert.equal(overview.transitions.total, 12, 'ws-b transitions not counted');
    assert.ok(overview.transitions.recent.every((t) => t.ticket_id === 't-2'), 'recent shows visible tickets only');
    assert.deepEqual(
      overview.onboarding_sync.projects.map((p) => p.project.id),
      ['proj-1'],
      'sync section lists only Projects the actor belongs to',
    );
    // No actor (internal caller): full overview, as before S2.
    const full = await admin.getOverview(db);
    assert.equal(full.tickets.total, 4);
    assert.equal(full.transitions.total, 17);
  });

  await ok('26fed9ef: admin-session overview aggregates cover every Workspace (read oversight)', async () => {
    const db = seedDb();
    db.tickets[0].workspace_id = 'ws-a';
    db.tickets[1].workspace_id = 'ws-a';
    db.tickets[2].workspace_id = 'ws-b';
    db.tickets[3].workspace_id = 'ws-b';
    const adminSession = {
      user_id: 'u-1',
      memberships: [{ workspace_id: 'ws-a', project_id: 'proj-1', name: 'Default', is_default: true }],
      role_assignments: [], key_workspace_id: null, auth_type: 'session',
      admin_session: true,
      all_workspaces: [
        { workspace_id: 'ws-a', project_id: 'proj-1', name: 'Default', is_default: true },
        { workspace_id: 'ws-b', project_id: 'proj-2', name: 'youtube-james', is_default: false },
      ],
    };
    const overview = await admin.getOverview(db, adminSession);
    assert.equal(overview.tickets.total, 4, 'partner tickets counted for oversight');
    assert.deepEqual(
      overview.onboarding_sync.projects.map((p) => p.project.id).sort(),
      ['proj-1', 'proj-2'],
    );
  });

  await ok('9d47da27: overview names terminal statuses from pinned definitions, so published groups as Done', async () => {
    const db = seedDb();
    db.workflows = [{
      id: 'wf-pub',
      name: 'Publishing',
      project_id: 'proj-1',
      states: [
        { code: 'scanning', label: 'Scanning', is_start: true, is_terminal: false },
        { code: 'published', label: 'Published', is_start: false, is_terminal: true },
        { code: 'feedback', label: 'Feedback', is_start: false, is_terminal: true },
      ],
      transitions: [],
      roles: { scanning: { role: 'worker' }, published: { role: null }, feedback: { role: null } },
    }];
    db.tickets.push(
      { id: 't-pub', status: 'published', workflow_id: 'wf-pub' },
      { id: 't-scan', status: 'scanning', workflow_id: 'wf-pub' }
    );
    const overview = await admin.getOverview(db);
    assert.equal(overview.tickets.byStatus.published, 1);
    assert.ok(overview.tickets.terminalStatuses.includes('published'), 'published is terminal in its definition');
    assert.ok(overview.tickets.terminalStatuses.includes('feedback'), 'the definition terminal states are named');
    assert.ok(overview.tickets.terminalStatuses.includes('delivered'), 'built-in terminals are named');
    assert.ok(overview.tickets.terminalStatuses.includes('cancelled'), 'cancelled is universal');
    assert.ok(!overview.tickets.terminalStatuses.includes('scanning'), 'scanning stays active');
    assert.ok(!overview.tickets.terminalStatuses.includes('in_dev'), 'in_dev stays active');
    const groups = overviewStatusGroups(overview.tickets.byStatus, overview.tickets.terminalStatuses);
    const active = groups.find((g) => g.key === 'active').rows.filter((r) => r.count > 0).map((r) => r.status);
    const done = groups.find((g) => g.key === 'done').rows.filter((r) => r.count > 0).map((r) => r.status);
    assert.ok(done.includes('published'), 'published ticket groups under Done');
    assert.ok(done.includes('delivered'), 'delivered ticket groups under Done');
    assert.ok(active.includes('scanning'), 'scanning ticket groups under Active');
    assert.ok(!active.includes('published'), 'published is not Active');
  });

  console.log(`\n${passed} admin overview tests passed.`);
}

main();
