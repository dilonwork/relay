// Relay PM stall monitor unit tests (no live database needed).
// Run: node server/monitor.test.js
// Same pattern as tickets.test.js: an in-memory FakeDb implementing
// the { query } interface, understanding exactly the SQL the monitor
// service issues. Time is controlled: every test passes an explicit
// `now`, and seeded transition rows carry explicit created_at values,
// so the 30-minute stall rule and the 15-minute reminder cycle are
// tested at their boundaries without waiting.
const assert = require('node:assert/strict');
const monitor = require('./monitor.js');
const tickets = require('./tickets.js');
const workflows = require('./workflows.js');
const sm = require('./stateMachine.js');
const examples = require('./workflowExamples.js');

const NOW = new Date('2026-11-12T12:00:00.000Z');
function at(minutesFromNow) {
  return new Date(NOW.getTime() + minutesFromNow * 60000);
}
function iso(minutesFromNow) {
  return at(minutesFromNow).toISOString();
}

let passed = 0;
function ok(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((err) => { console.error(`  ✗ ${name}\n    ${err.message}`); process.exitCode = 1; });
}

// In-memory stand-in for the pg pool: understands exactly the SQL
// statements the monitor service issues (through tickets.js and
// directly), nothing else.
class FakeDb {
  constructor() {
    this.tickets = [];
    this.transitions = [];
    this.reminders = [];
    this.workflows = [];
    this.projects = [
      { id: 'proj-1', name: 'WebTracker', description: '', workflow_id: null },
      { id: 'proj-2', name: 'Drydock', description: '', workflow_id: null },
    ];
    this.seq = 0;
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

  // updateTicketWaiting runs in a transaction; the fake is already
  // atomic enough for the integration test below.
  async withTransaction(fn) {
    return fn(this);
  }

  async query(text, params = []) {
    const sql = this._norm(text);

    if (/^SELECT \* FROM tickets WHERE id = \$1/.test(sql)) {
      const t = this.tickets.find((x) => x.id === params[0]);
      return { rows: t ? [{ ...t }] : [] };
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
    // The monitor reads all in-scope tickets and filters by workflow
    // definition in JS (ch. 15), so the unfiltered list is needed.
    if (sql === 'SELECT * FROM tickets ORDER BY created_at ASC, id ASC') {
      return { rows: this.tickets.map((t) => ({ ...t })) };
    }
    if (sql.startsWith('SELECT ticket_id, COUNT(*)')) {
      // Task counts aggregate (ticket 0ae37c3b): listTickets carries
      // task_completed / task_total on every row. The monitor's
      // tickets have no Tasks, so the aggregate is empty and every
      // row reports 0/0.
      return { rows: [] };
    }
    if (sql === 'SELECT * FROM tickets WHERE project_id = $1 ORDER BY created_at ASC, id ASC') {
      return { rows: this.tickets.filter((t) => t.project_id === params[0]).map((t) => ({ ...t })) };
    }
    if (sql === 'SELECT * FROM tickets WHERE project_id IS NULL ORDER BY created_at ASC, id ASC') {
      return { rows: this.tickets.filter((t) => !t.project_id).map((t) => ({ ...t })) };
    }
    if (sql.startsWith('SELECT * FROM ticket_transitions WHERE ticket_id')) {
      const rows = this.transitions
        .filter((tr) => tr.ticket_id === params[0])
        .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : (a.id < b.id ? -1 : 1)));
      return { rows: rows.map((tr) => ({ ...tr })) };
    }
    // Waiting-condition write path (ticket 8e8d615a): the
    // integration test PATCHes through tickets.updateTicketWaiting
    // (applyWaiting), so the fake understands its two writes. The
    // history row is stamped one minute before NOW — "just now"
    // relative to the test clock — whatever the wall clock says.
    if (sql.startsWith('UPDATE tickets SET waiting_on')) {
      const t = this.tickets.find((x) => x.id === params[3]);
      if (!t) return { rows: [] };
      t.waiting_on = params[0];
      t.waiting_reason = params[1];
      t.waiting_since = params[2] ? iso(-1) : null;
      return { rows: [{ ...t }] };
    }
    if (sql.startsWith('INSERT INTO ticket_transitions')) {
      const tr = {
        id: `transition-${++this.seq}`,
        ticket_id: params[0], actor_id: params[1], actor_role: params[2],
        from_status: params[3], to_status: params[4], reason: params[5],
        handoff: params[6], artifacts: JSON.parse(params[7]),
        result: sql.includes("'rejected'") ? 'rejected'
          : sql.includes("'waiting'") ? 'waiting' : 'applied',
        created_at: iso(-1),
      };
      this.transitions.push(tr);
      return { rows: [{ ...tr }] };
    }
    if (sql.startsWith('SELECT * FROM monitor_reminders WHERE ticket_id = ANY($1)')) {
      return { rows: this.reminders.filter((r) => params[0].includes(r.ticket_id)).map((r) => ({ ...r })) };
    }
    if (sql.startsWith('INSERT INTO monitor_reminders')) {
      // Upsert: a leftover row from a previous stalled episode is
      // replaced (count reset to 1, escalation cleared).
      const existing = this.reminders.find((r) => r.ticket_id === params[0]);
      if (existing) {
        existing.last_transition_id = params[1];
        existing.reminder_count = 1;
        existing.last_reminded_at = params[2];
        existing.escalated_at = null;
        existing.updated_at = params[2];
        return { rows: [{ ...existing }] };
      }
      const row = {
        ticket_id: params[0],
        last_transition_id: params[1],
        reminder_count: 1,
        last_reminded_at: params[2],
        escalated_at: null,
        updated_at: params[2],
      };
      this.reminders.push(row);
      return { rows: [{ ...row }] };
    }
    if (sql.startsWith('UPDATE monitor_reminders SET reminder_count')) {
      const row = this.reminders.find((r) => r.ticket_id === params[3]);
      if (!row) return { rows: [] };
      row.reminder_count = params[0];
      row.last_reminded_at = params[1];
      row.updated_at = params[2];
      return { rows: [{ ...row }] };
    }
    if (sql.startsWith('UPDATE monitor_reminders SET escalated_at')) {
      const row = this.reminders.find((r) => r.ticket_id === params[2]);
      if (!row) return { rows: [] };
      row.escalated_at = params[0];
      row.updated_at = params[1];
      return { rows: [{ ...row }] };
    }
    if (/^SELECT \* FROM projects WHERE id = \$1/.test(sql)) {
      const p = this.projects.find((x) => x.id === params[0]);
      return { rows: p ? [{ ...p }] : [] };
    }
    // Workflow role maps (design doc ch. 19): getRoleMap reads the
    // project's chosen workflow via the project row, or the built-in
    // map when the project has chosen none.
    // Definition lookups for a ticket's own workflow (ch. 15).
    if (/^SELECT \* FROM workflows WHERE id = \$1/.test(sql)) {
      const w = this.workflows.find((x) => x.id === params[0]);
      return { rows: w ? [{ ...w }] : [] };
    }
    throw new Error(`FakeDb: unhandled query: ${sql}`);
  }
}

// Seed a ticket whose latest applied transition was
// `transitionMinutesAgo` minutes before NOW.
function seedTicket(db, { title = 't', status, project_id = null, assignee_id = null, workflow_id = null, workspace_id = null, transitionMinutesAgo = 60, waiting_on = null, waiting_reason = null, waiting_since = null }) {
  const ticketId = `ticket-${++db.seq}`;
  const transitionId = `transition-${++db.seq}`;
  db.tickets.push({
    id: ticketId, title, status, project_id, assignee_id, workflow_id, workspace_id,
    waiting_on, waiting_reason, waiting_since,
    developer_id: null, description: '',
    created_at: iso(-180), updated_at: iso(-transitionMinutesAgo),
  });
  db.transitions.push({
    id: transitionId, ticket_id: ticketId, actor_id: 'actor-1',
    actor_role: 'leader', from_status: 'requirement', to_status: status,
    reason: '', handoff: '', artifacts: [], result: 'applied',
    created_at: iso(-transitionMinutesAgo),
  });
  return { ticketId, transitionId };
}

function seedRejected(db, ticketId, minutesAgo) {
  db.transitions.push({
    id: `transition-${++db.seq}`, ticket_id: ticketId, actor_id: 'dev-1',
    actor_role: 'engineer', from_status: 'in_dev', to_status: 'pending_review',
    reason: '', handoff: '', artifacts: [], result: 'rejected',
    created_at: iso(-minutesAgo),
  });
}

// Move a ticket: new status plus a fresh applied transition row.
function moveTicket(db, ticketId, toStatus, minutesFromNow) {
  const ticket = db.tickets.find((t) => t.id === ticketId);
  const from = ticket.status;
  ticket.status = toStatus;
  ticket.updated_at = iso(minutesFromNow);
  const transitionId = `transition-${++db.seq}`;
  db.transitions.push({
    id: transitionId, ticket_id: ticketId, actor_id: 'actor-1',
    actor_role: 'leader', from_status: from, to_status: toStatus,
    reason: '', handoff: '', artifacts: [], result: 'applied',
    created_at: iso(minutesFromNow),
  });
  return transitionId;
}

const PM = { actorId: 'pm-1', actorRoles: ['pm'] };

async function main() {
  console.log('Relay PM stall monitor tests:');

  await ok('stalled: working state with no transition for over 30 minutes is listed', async () => {
    const db = new FakeDb();
    const { ticketId, transitionId } = seedTicket(db, { title: 'stuck dev', status: 'in_dev', transitionMinutesAgo: 31 });
    const rows = await monitor.listStalled(db, { now: NOW });
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.ticket_id, ticketId);
    assert.equal(row.title, 'stuck dev');
    assert.equal(row.status, 'in_dev');
    assert.equal(row.stalled_minutes, 31);
    assert.equal(row.stalled_since, iso(-31));
    assert.equal(row.reminder_count, 0);
    assert.equal(row.last_reminded_at, null);
    assert.equal(row.escalated_at, null);
    assert.equal(row.needs_reminder, true);
    assert.equal(row.needs_escalation, false);
    assert.equal(row.notify_role, 'engineer');
    assert.ok(row.next_actions.some((a) => a.to === 'pending_review'));
  });

  await ok('boundary: exactly 30 minutes is not stalled, 31 minutes is', async () => {
    const db = new FakeDb();
    seedTicket(db, { title: 'at the line', status: 'in_dev', transitionMinutesAgo: 30 });
    const { ticketId } = seedTicket(db, { title: 'past the line', status: 'in_dev', transitionMinutesAgo: 31 });
    const rows = await monitor.listStalled(db, { now: NOW });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].ticket_id, ticketId);
  });

  await ok('waiting and terminal states are not stalled, however old', async () => {
    const db = new FakeDb();
    for (const status of ['requirement', 'pending_dev', 'pending_review', 'pending_test', 'delivered']) {
      seedTicket(db, { title: status, status, transitionMinutesAgo: 180 });
    }
    const rows = await monitor.listStalled(db, { now: NOW });
    assert.equal(rows.length, 0);
  });

  await ok('needs_clarification over 30 minutes is stalled, target role is the PM', async () => {
    const db = new FakeDb();
    seedTicket(db, { title: 'waiting on pm', status: 'needs_clarification', transitionMinutesAgo: 45 });
    const rows = await monitor.listStalled(db, { now: NOW });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].notify_role, 'pm');
    assert.ok(rows[0].next_actions.some((a) => a.to === 'decomposing'));
  });

  await ok('a rejected attempt does not reset the stalled clock', async () => {
    const db = new FakeDb();
    const { ticketId } = seedTicket(db, { title: 'rejected lately', status: 'in_dev', transitionMinutesAgo: 40 });
    seedRejected(db, ticketId, 5);
    const rows = await monitor.listStalled(db, { now: NOW });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].stalled_minutes, 40);
    assert.equal(rows[0].stalled_since, iso(-40));
  });

  await ok('list is scoped to the caller assigned project', async () => {
    const db = new FakeDb();
    seedTicket(db, { title: 'a', status: 'in_dev', project_id: 'proj-1', transitionMinutesAgo: 60 });
    seedTicket(db, { title: 'b', status: 'in_dev', project_id: 'proj-2', transitionMinutesAgo: 60 });
    seedTicket(db, { title: 'c', status: 'in_dev', project_id: null, transitionMinutesAgo: 60 });
    const own = await monitor.listStalled(db, { assignedProjectId: 'proj-1', now: NOW });
    assert.equal(own.length, 1);
    assert.equal(own[0].title, 'a');
    const all = await monitor.listStalled(db, { now: NOW });
    assert.equal(all.length, 3);
  });

  await ok('reminder dedup: one reminder per 15-minute cycle', async () => {
    const db = new FakeDb();
    const { ticketId } = seedTicket(db, { title: 'slow', status: 'in_dev', transitionMinutesAgo: 60 });
    const due = async (when) => (await monitor.listStalled(db, { now: when })).find((r) => r.ticket_id === ticketId);
    assert.equal((await due(NOW)).needs_reminder, true);
    const first = await monitor.acknowledgeReminder(db, ticketId, { ...PM, now: NOW });
    assert.equal(first.ok, true);
    assert.equal(first.reminder.reminder_count, 1);
    assert.equal((await due(NOW)).needs_reminder, false);
    assert.equal((await due(at(14))).needs_reminder, false);
    assert.equal((await due(at(15))).needs_reminder, true);
    const second = await monitor.acknowledgeReminder(db, ticketId, { ...PM, now: at(15) });
    assert.equal(second.ok, true);
    assert.equal(second.reminder.reminder_count, 2);
    assert.equal((await due(at(15))).needs_reminder, false);
  });

  await ok('guest may not acknowledge reminders or escalations (read-only)', async () => {
    const db = new FakeDb();
    const { ticketId } = seedTicket(db, { title: 'slow', status: 'in_dev', transitionMinutesAgo: 60 });
    const GUEST = { actorId: 'guest-1', actorRoles: ['guest'] };
    const reminded = await monitor.acknowledgeReminder(db, ticketId, { ...GUEST, now: NOW });
    assert.equal(reminded.ok, false);
    assert.equal(reminded.status, 403);
    assert.equal(reminded.error, 'wrong_role');
    const escalated = await monitor.acknowledgeEscalation(db, ticketId, { ...GUEST, now: NOW });
    assert.equal(escalated.ok, false);
    assert.equal(escalated.status, 403);
    assert.equal(escalated.error, 'wrong_role');
    // The read side has no role gate: the stalled list is visible to
    // a guest exactly as it is to the PM.
    const stalled = await monitor.listStalled(db, { now: NOW });
    assert.equal(stalled.length, 1);
    assert.equal(stalled[0].ticket_id, ticketId);
  });

  await ok('a new episode resets the reminder count and clears the escalation', async () => {
    const db = new FakeDb();
    const { ticketId } = seedTicket(db, { title: 'moves on', status: 'in_dev', transitionMinutesAgo: 60 });
    await monitor.acknowledgeReminder(db, ticketId, { ...PM, now: NOW });
    await monitor.acknowledgeReminder(db, ticketId, { ...PM, now: at(15) });
    await monitor.acknowledgeReminder(db, ticketId, { ...PM, now: at(30) });
    await monitor.acknowledgeEscalation(db, ticketId, { ...PM, now: at(30) });
    // The ticket moves (new transition) and later stalls again.
    moveTicket(db, ticketId, 'pending_review', 31);
    moveTicket(db, ticketId, 'in_review', 32);
    const rows = await monitor.listStalled(db, { now: at(63) });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reminder_count, 0);
    assert.equal(rows[0].last_reminded_at, null);
    assert.equal(rows[0].escalated_at, null);
    assert.equal(rows[0].needs_reminder, true);
    assert.equal(rows[0].needs_escalation, false);
    const fresh = await monitor.acknowledgeReminder(db, ticketId, { ...PM, now: at(63) });
    assert.equal(fresh.ok, true);
    assert.equal(fresh.reminder.reminder_count, 1);
  });

  await ok('escalation fires after 3 reminders, exactly once', async () => {
    const db = new FakeDb();
    const { ticketId } = seedTicket(db, { title: 'really stuck', status: 'in_test', transitionMinutesAgo: 60 });
    const due = async (when) => (await monitor.listStalled(db, { now: when })).find((r) => r.ticket_id === ticketId);
    // Not due before 3 reminders.
    const early = await monitor.acknowledgeEscalation(db, ticketId, { ...PM, now: NOW });
    assert.equal(early.ok, false);
    assert.equal(early.error, 'not_due');
    await monitor.acknowledgeReminder(db, ticketId, { ...PM, now: NOW });
    await monitor.acknowledgeReminder(db, ticketId, { ...PM, now: at(15) });
    assert.equal((await due(at(15))).needs_escalation, false);
    await monitor.acknowledgeReminder(db, ticketId, { ...PM, now: at(30) });
    assert.equal((await due(at(30))).needs_escalation, true);
    const esc = await monitor.acknowledgeEscalation(db, ticketId, { ...PM, now: at(30) });
    assert.equal(esc.ok, true);
    assert.equal(esc.reminder.reminder_count, 3);
    assert.ok(esc.reminder.escalated_at);
    assert.equal((await due(at(30))).needs_escalation, false);
    // A second escalation for the same episode is refused.
    const again = await monitor.acknowledgeEscalation(db, ticketId, { ...PM, now: at(45) });
    assert.equal(again.ok, false);
    assert.equal(again.error, 'not_due');
  });

  await ok('acks are PM-only, scoped, and refuse tickets that are not stalled', async () => {
    const db = new FakeDb();
    const { ticketId } = seedTicket(db, { title: 'a', status: 'in_dev', project_id: 'proj-1', transitionMinutesAgo: 60 });
    const fresh = seedTicket(db, { title: 'fresh', status: 'in_dev', project_id: 'proj-1', transitionMinutesAgo: 5 });
    const notPm = await monitor.acknowledgeReminder(db, ticketId, { actorId: 'dev-1', actorRoles: ['engineer'], now: NOW });
    assert.equal(notPm.ok, false);
    assert.equal(notPm.status, 403);
    assert.equal(notPm.error, 'wrong_role');
    const missing = await monitor.acknowledgeReminder(db, 'no-such-ticket', { ...PM, now: NOW });
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 404);
    const notStalled = await monitor.acknowledgeReminder(db, fresh.ticketId, { ...PM, now: NOW });
    assert.equal(notStalled.ok, false);
    assert.equal(notStalled.status, 400);
    assert.equal(notStalled.error, 'not_stalled');
    const cross = await monitor.acknowledgeReminder(db, ticketId, { ...PM, assignedProjectId: 'proj-2', now: NOW });
    assert.equal(cross.ok, false);
    assert.equal(cross.status, 403);
    assert.equal(cross.error, 'out_of_scope');
    const escNotPm = await monitor.acknowledgeEscalation(db, ticketId, { actorId: 'dev-1', actorRoles: ['engineer'], now: NOW });
    assert.equal(escNotPm.ok, false);
    assert.equal(escNotPm.error, 'wrong_role');
  });

  await ok('full cycle: three reminders then escalation, exactly one reminder per poll', async () => {
    const db = new FakeDb();
    const { ticketId } = seedTicket(db, { title: 'cycle', status: 'in_dev', transitionMinutesAgo: 60 });
    // The PM agent polls every 15 minutes and acts only on what the
    // poll flags. Each poll must flag at most one reminder for this
    // ticket, and the 4th poll must flag the escalation.
    const poll = async (when) => {
      const rows = await monitor.listStalled(db, { now: when });
      return rows.find((r) => r.ticket_id === ticketId);
    };
    let sent = 0;
    let escalated = false;
    for (const when of [NOW, at(15), at(30), at(45)]) {
      const row = await poll(when);
      assert.ok(row, `ticket missing from poll at +${(when - NOW) / 60000} min`);
      if (row.needs_reminder) {
        sent++;
        const ack = await monitor.acknowledgeReminder(db, ticketId, { ...PM, now: when });
        assert.equal(ack.ok, true);
      }
      if (row.needs_escalation) {
        const esc = await monitor.acknowledgeEscalation(db, ticketId, { ...PM, now: when });
        assert.equal(esc.ok, true);
        escalated = true;
      }
      // A second poll at the same instant flags nothing new.
      const again = await poll(when);
      assert.equal(again.needs_reminder, false);
    }
    assert.equal(sent, 4);
    assert.equal(escalated, true);
    const final = await poll(at(45));
    assert.equal(final.reminder_count, 4);
    assert.equal(final.needs_escalation, false);
  });

  await ok('notify_role follows the ticket project active workflow', async () => {
    const db = new FakeDb();
    // proj-1 runs a custom workflow where in_dev belongs to the
    // reviewer instead of the engineer; a proj-2 ticket keeps the
    // built-in roles.
    db.seedActiveWorkflow('proj-1', { in_dev: { role: 'reviewer' } });
    seedTicket(db, { title: 'custom', status: 'in_dev', project_id: 'proj-1', transitionMinutesAgo: 60 });
    seedTicket(db, { title: 'default', status: 'in_dev', project_id: 'proj-2', transitionMinutesAgo: 60 });
    const rows = await monitor.listStalled(db, { now: NOW });
    assert.equal(rows.length, 2);
    const custom = rows.find((r) => r.title === 'custom');
    assert.equal(custom.notify_role, 'reviewer');
    assert.ok(custom.next_actions.some((a) => a.to === 'pending_review'));
    const plain = rows.find((r) => r.title === 'default');
    assert.equal(plain.notify_role, 'engineer');
    assert.ok(plain.next_actions.some((a) => a.to === 'pending_review'));
  });

  await ok('responsibleRole maps each stalled state to its owning role', async () => {
    assert.equal(monitor.responsibleRole('decomposing'), 'leader');
    assert.equal(monitor.responsibleRole('in_dev'), 'engineer');
    assert.equal(monitor.responsibleRole('in_review'), 'reviewer');
    assert.equal(monitor.responsibleRole('in_test'), 'tester');
    assert.equal(monitor.responsibleRole('pending_deploy'), 'deployer');
    assert.equal(monitor.responsibleRole('needs_clarification'), 'pm');
    assert.equal(monitor.responsibleRole('delivered'), null);
    assert.equal(monitor.responsibleRole('requirement'), 'leader');
  });

  await ok('custom workflow: a working state with no transition for over 30 minutes is stalled', async () => {
    const db = new FakeDb();
    const wf = db.seedCustomWorkflow(examples.FLOW_WITH_CONFIRMATION, 'proj-1');
    const { ticketId } = seedTicket(db, {
      title: 'stuck planning', status: 'feature_planning',
      project_id: 'proj-1', workflow_id: wf.id, transitionMinutesAgo: 45,
    });
    const rows = await monitor.listStalled(db, { now: NOW });
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.ticket_id, ticketId);
    assert.equal(row.stalled_minutes, 45);
    assert.equal(row.notify_role, 'leader');
    assert.ok(row.next_actions.some((a) => a.to === 'user_confirmation'));
  });

  await ok('custom workflow: queue states and terminal states are never stalled, however old', async () => {
    const db = new FakeDb();
    const wf = db.seedCustomWorkflow(examples.FLOW_WITH_CONFIRMATION, 'proj-1');
    // user_requirement waits to be claimed (outgoing pickup); delivered
    // is terminal. Neither is stuck.
    seedTicket(db, { title: 'waiting to be claimed', status: 'user_requirement', workflow_id: wf.id, transitionMinutesAgo: 180 });
    seedTicket(db, { title: 'done', status: 'delivered', workflow_id: wf.id, transitionMinutesAgo: 180 });
    const rows = await monitor.listStalled(db, { now: NOW });
    assert.equal(rows.length, 0);
  });

  await ok('custom workflow: under 30 minutes is not stalled, and the built-in list is unchanged', async () => {
    const db = new FakeDb();
    const wf = db.seedCustomWorkflow(examples.FLOW_WITH_CONFIRMATION, 'proj-1');
    seedTicket(db, { title: 'fresh', status: 'feature_planning', workflow_id: wf.id, transitionMinutesAgo: 29 });
    seedTicket(db, { title: 'built-in stuck', status: 'in_dev', transitionMinutesAgo: 60 });
    const rows = await monitor.listStalled(db, { now: NOW });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].title, 'built-in stuck');
    assert.equal(rows[0].notify_role, 'engineer');
  });

  await ok('isStalledState: built-in list for the built-in flow, generic rule for custom flows', async () => {
    const custom = {
      states: examples.FLOW_WITH_CONFIRMATION.states,
      transitions: examples.FLOW_WITH_CONFIRMATION.transitions,
      roles: examples.FLOW_WITH_CONFIRMATION.roles,
    };
    assert.equal(monitor.isStalledState(null, false, 'in_dev'), true);
    assert.equal(monitor.isStalledState(null, false, 'requirement'), false);
    assert.equal(monitor.isStalledState(null, false, 'delivered'), false);
    assert.equal(monitor.isStalledState(custom, true, 'feature_planning'), true);
    assert.equal(monitor.isStalledState(custom, true, 'user_requirement'), false);
    assert.equal(monitor.isStalledState(custom, true, 'delivered'), false);
    assert.equal(monitor.isStalledState(custom, true, 'cancelled'), false);
  });


  // ---- S2 Workspace enforcement (ticket fdc8d948) ----------------
  const s2Actor = ({ userId = 'pm-1', memberOf = [] } = {}) => ({
    user_id: userId,
    memberships: memberOf.map((id) => ({ workspace_id: id, project_id: 'proj-1', name: 'Default', is_default: true })),
    role_assignments: [],
    key_workspace_id: null,
    auth_type: 'session',
  });

  await ok('S2: stalled list excludes other Workspaces; acknowledging one is the same 404 as missing', async () => {
    const db = new FakeDb();
    const inA = seedTicket(db, { title: 'stuck in A', status: 'in_dev', workspace_id: 'ws-a', transitionMinutesAgo: 60 });
    const inB = seedTicket(db, { title: 'stuck in B', status: 'in_dev', workspace_id: 'ws-b', transitionMinutesAgo: 60 });
    seedTicket(db, { title: 'stuck legacy', status: 'in_dev', transitionMinutesAgo: 60 });
    const memberA = s2Actor({ memberOf: ['ws-a'] });
    const rows = await monitor.listStalled(db, { now: NOW, actor: memberA });
    assert.deepEqual(rows.map((r) => r.title).sort(), ['stuck in A', 'stuck legacy']);
    const denied = await monitor.acknowledgeReminder(db, inB.ticketId, { ...PM, now: NOW, actor: memberA });
    assert.deepEqual([denied.ok, denied.status, denied.error], [false, 404, 'ticket_not_found']);
    const deniedEsc = await monitor.acknowledgeEscalation(db, inB.ticketId, { ...PM, now: NOW, actor: memberA });
    assert.equal(deniedEsc.status, 404);
    const own = await monitor.acknowledgeReminder(db, inA.ticketId, { ...PM, now: NOW, actor: memberA });
    assert.equal(own.ok, true, JSON.stringify(own));
  });


  await ok('9d47da27: a published/feedback ticket is never stalled', async () => {
    const db = new FakeDb();
    const wf = db.seedCustomWorkflow({
      name: 'Publish flow',
      states: [
        { code: 'scanning', is_start: true, is_terminal: false },
        { code: 'producing', is_start: false, is_terminal: false },
        { code: 'published', is_start: false, is_terminal: true },
        { code: 'feedback', is_start: false, is_terminal: true },
      ],
      transitions: [
        { from: 'scanning', to: 'producing', role: 'worker', kind: 'forward' },
        { from: 'producing', to: 'published', role: 'engineer', kind: 'forward' },
        { from: 'producing', to: 'feedback', role: 'engineer', kind: 'forward' },
      ],
      roles: {
        scanning: { role: 'worker', responsibilities: 'Scan' },
        producing: { role: 'engineer', responsibilities: 'Produce' },
        published: { role: null, responsibilities: 'Done' },
        feedback: { role: null, responsibilities: 'Done' },
      },
    }, 'proj-1');
    seedTicket(db, { title: 'published long ago', status: 'published', project_id: 'proj-1', workflow_id: wf.id, transitionMinutesAgo: 600 });
    seedTicket(db, { title: 'feedback long ago', status: 'feedback', project_id: 'proj-1', workflow_id: wf.id, transitionMinutesAgo: 600 });
    seedTicket(db, { title: 'producing stuck', status: 'producing', project_id: 'proj-1', workflow_id: wf.id, transitionMinutesAgo: 600 });
    const rows = await monitor.listStalled(db, { now: NOW });
    assert.deepEqual(rows.map((r) => r.title), ['producing stuck']);
  });


  await ok('8e8d615a: waiting on Dylan is never stalled; agent/external surface labelled; NULL unchanged', async () => {
    const db = new FakeDb();
    seedTicket(db, {
      title: 'waiting on dylan', status: 'in_dev', transitionMinutesAgo: 600,
      waiting_on: 'dylan', waiting_reason: 'budget decision', waiting_since: iso(-300),
    });
    seedTicket(db, {
      title: 'waiting on agent', status: 'in_dev', transitionMinutesAgo: 600,
      waiting_on: 'agent', waiting_reason: 'needs reviewer answer', waiting_since: iso(-120),
    });
    seedTicket(db, {
      title: 'waiting external', status: 'in_review', transitionMinutesAgo: 600,
      waiting_on: 'external', waiting_reason: 'vendor ticket', waiting_since: iso(-45),
    });
    seedTicket(db, { title: 'plain stalled', status: 'in_dev', transitionMinutesAgo: 600 });
    seedTicket(db, { title: 'plain fresh', status: 'in_dev', transitionMinutesAgo: 10 });
    const rows = await monitor.listStalled(db, { now: NOW });
    assert.deepEqual(rows.map((r) => r.title).sort(),
      ['plain stalled', 'waiting external', 'waiting on agent'],
      'dylan wait exempt, agent/external/plain surface, fresh does not');
    const agent = rows.find((r) => r.title === 'waiting on agent');
    assert.equal(agent.waiting_on, 'agent');
    assert.equal(agent.waiting_reason, 'needs reviewer answer');
    assert.equal(agent.waiting_since, iso(-120));
    assert.equal(agent.waiting_minutes, 120);
    const external = rows.find((r) => r.title === 'waiting external');
    assert.deepEqual([external.waiting_on, external.waiting_minutes], ['external', 45]);
    const plain = rows.find((r) => r.title === 'plain stalled');
    assert.deepEqual(
      [plain.waiting_on, plain.waiting_reason, plain.waiting_since, plain.waiting_minutes],
      [null, null, null, null], 'NULL waiting keeps today\'s shape');
    assert.equal(plain.needs_reminder, true, 'NULL waiting reminder behavior unchanged');
  });

  await ok('8e8d615a: acknowledging a Dylan-waiting ticket answers not_stalled', async () => {
    const db = new FakeDb();
    const { ticketId } = seedTicket(db, {
      title: 'waiting on dylan', status: 'in_dev', transitionMinutesAgo: 600,
      waiting_on: 'dylan', waiting_reason: 'decision', waiting_since: iso(-300),
    });
    const ack = await monitor.acknowledgeReminder(db, ticketId, {
      actorId: 'pm-1', actorRoles: ['pm'], now: NOW,
    });
    assert.deepEqual([ack.ok, ack.status, ack.error], [false, 400, 'not_stalled']);
  });

  // Review fix (ticket 8e8d615a): the waiting history row used to
  // be written 'applied', so declaring a wait reset the stall
  // clock and the reminder episode — a ticket 29 minutes into a
  // working state surfaced at 59, and repeated re-declaring
  // suppressed it indefinitely. This goes through the real
  // updateTicketWaiting/applyWaiting path, not seeded rows.
  await ok('8e8d615a: declaring/clearing a wait neither delays stall surfacing nor resets the episode', async () => {
    const db = new FakeDb();
    const { ticketId } = seedTicket(db, {
      title: 'old dev', status: 'in_dev', assignee_id: 'eng-1', transitionMinutesAgo: 31,
    });
    const first = await monitor.acknowledgeReminder(db, ticketId, { ...PM, now: NOW });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.reminder.reminder_count, 1);

    const set = await tickets.updateTicketWaiting(db, ticketId, {
      actorId: 'eng-1', actorRoles: ['engineer'],
      waitingOn: 'agent', reason: 'needs reviewer answer',
    });
    assert.equal(set.ok, true, JSON.stringify(set));
    const waitingRows = db.transitions.filter((tr) => tr.ticket_id === ticketId && tr.result === 'waiting');
    assert.equal(waitingRows.length, 1, 'the declaration is audited as a waiting row');

    // Surfaces immediately, clocked from the last applied
    // transition, with the reminder episode intact.
    let rows = await monitor.listStalled(db, { now: NOW });
    assert.equal(rows.length, 1, 'still stalled right after declaring the wait');
    assert.equal(rows[0].stalled_since, iso(-31));
    assert.equal(rows[0].stalled_minutes, 31);
    assert.equal(rows[0].waiting_on, 'agent');
    assert.equal(rows[0].reminder_count, 1, 'episode not reset by the declaration');
    assert.equal(rows[0].needs_reminder, false, 'just reminded, same episode');

    // Repeated re-declaring cannot suppress it either.
    for (const [waitingOn, reason] of [['external', 'vendor ticket'], ['agent', 'still waiting']]) {
      const again = await tickets.updateTicketWaiting(db, ticketId, {
        actorId: 'pm-1', actorRoles: ['pm'], waitingOn, reason,
      });
      assert.equal(again.ok, true, JSON.stringify(again));
    }
    rows = await monitor.listStalled(db, { now: at(15) });
    assert.equal(rows.length, 1, 're-declaring does not suppress surfacing');
    assert.equal(rows[0].stalled_since, iso(-31));
    assert.equal(rows[0].reminder_count, 1);
    assert.equal(rows[0].needs_reminder, true, 'next reminder due on the original episode');
    const second = await monitor.acknowledgeReminder(db, ticketId, { ...PM, now: at(15) });
    assert.equal(second.reminder.reminder_count, 2, 'count continues, never restarts');

    // Clearing does not reset the plain stall clock.
    const cleared = await tickets.updateTicketWaiting(db, ticketId, {
      actorId: 'pm-1', actorRoles: ['pm'], waitingOn: null,
    });
    assert.equal(cleared.ok, true, JSON.stringify(cleared));
    rows = await monitor.listStalled(db, { now: at(15) });
    assert.equal(rows.length, 1, 'still stalled after clearing');
    assert.equal(rows[0].stalled_since, iso(-31));
    assert.equal(rows[0].stalled_minutes, 46);
    assert.equal(rows[0].waiting_on, null);
    assert.equal(rows[0].reminder_count, 2, 'episode survives the clear');
  });

  console.log(`\n${passed} PM stall monitor tests passed.`);
}

main();
