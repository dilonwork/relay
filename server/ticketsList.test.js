// Tickets list redesign tests (ticket 7da410a5, no live database needed).
// Run: node server/ticketsList.test.js
// The helpers are the shared module src/helpers.ts, used by TicketList;
// node requires the .ts file directly (type stripping), so the tests
// exercise the exact code the component runs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  STATUS_GROUPS,
  STATUS_LABELS,
  SHORT_STATUS_LABELS,
  countTicketsByStatusGroup,
  countTicketsByTab,
  filterTicketsByStatusGroup,
  filterTicketsByTitle,
  filterTicketsByWorkspace,
  groupTicketsByProject,
  groupTicketsByStatus,
  isClarificationState,
  roleForState,
  shortStatusLabel,
  statusBadgeClass,
  statusColor,
  ticketsForTab,
} = require('../src/helpers.ts');

let passed = 0;
function ok(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((err) => { console.error(`  ✗ ${name}\n    ${err.message}`); process.exitCode = 1; });
}

const tickets = [
  { id: 't1', title: 'Fix login redirect', status: 'pending_dev' },
  { id: 't2', title: 'Fix logout crash', status: 'pending_dev' },
  { id: 't3', title: 'Add search', status: 'in_dev' },
  { id: 't4', title: 'Review auth', status: 'pending_review' },
  { id: 't5', title: 'Ship 1.0', status: 'delivered' },
  { id: 't6', title: 'Drop old flow', status: 'cancelled' },
  { id: 't7', title: 'Spec: login', status: 'requirement' },
];
const queue = [
  { id: 't1', title: 'Fix login redirect', status: 'pending_dev' },
  { id: 't7', title: 'Spec: login', status: 'requirement' },
];

(async () => {
  console.log('Tickets list redesign tests:');

  await ok('tab rows filter by the tab status; Done matches delivered or cancelled', () => {
    assert.deepEqual(ticketsForTab(tickets, 'all').map((t) => t.id),
      ['t1', 't2', 't3', 't4', 't5', 't6', 't7']);
    assert.deepEqual(ticketsForTab(tickets, 'pending_dev').map((t) => t.id), ['t1', 't2']);
    assert.deepEqual(ticketsForTab(tickets, 'done').map((t) => t.id), ['t5', 't6']);
    assert.deepEqual(ticketsForTab(tickets, 'pending_review').map((t) => t.id), ['t4']);
    assert.deepEqual(ticketsForTab(tickets, 'pending_test'), []);
  });

  await ok('the Claimable tab shows the queue rows, not a status filter', () => {
    assert.deepEqual(ticketsForTab(tickets, 'claimable', queue).map((t) => t.id), ['t1', 't7']);
    assert.deepEqual(ticketsForTab(tickets, 'claimable'), []);
  });

  await ok('an unknown tab falls back to the full list', () => {
    assert.equal(ticketsForTab(tickets, 'nope').length, tickets.length);
  });

  await ok('title search is a case-insensitive substring; an empty query keeps every row', () => {
    assert.deepEqual(filterTicketsByTitle(tickets, 'login').map((t) => t.id), ['t1', 't7']);
    assert.deepEqual(filterTicketsByTitle(tickets, 'FIX').map((t) => t.id), ['t1', 't2']);
    assert.deepEqual(filterTicketsByTitle(tickets, '  fix  ').map((t) => t.id), ['t1', 't2']);
    assert.deepEqual(filterTicketsByTitle(tickets, '').map((t) => t.id),
      ['t1', 't2', 't3', 't4', 't5', 't6', 't7']);
    assert.deepEqual(filterTicketsByTitle(tickets, 'zzz'), []);
  });

  await ok('tab counts count the searched set, Claimable from the queue', () => {
    const counts = countTicketsByTab(tickets, queue, '');
    assert.equal(counts.all, 7);
    assert.equal(counts.claimable, 2);
    assert.equal(counts.pending_dev, 2);
    assert.equal(counts.done, 2);
    assert.equal(counts.pending_test, 0);
    const searched = countTicketsByTab(tickets, queue, 'login');
    assert.equal(searched.all, 2);
    assert.equal(searched.claimable, 2);
    assert.equal(searched.pending_dev, 1);
    assert.equal(searched.done, 0);
  });

  // ALL-tab redesign (ticket 506116ea): the four fixed groups cover
  // all 14 statuses exactly once, in workflow order, and the 'Other'
  // catch-all (ticket 9a0c1efe) holds every status outside them.
  const allStatuses = [
    { id: 'a1', title: 'Req', status: 'requirement' },
    { id: 'a2', title: 'Decomp', status: 'decomposing' },
    { id: 'a3', title: 'Need info', status: 'needs_clarification' },
    { id: 'a4', title: 'Pend dev', status: 'pending_dev' },
    { id: 'a5', title: 'In dev', status: 'in_dev' },
    { id: 'a6', title: 'Pend rev', status: 'pending_review' },
    { id: 'a7', title: 'In rev', status: 'in_review' },
    { id: 'a8', title: 'Pend test', status: 'pending_test' },
    { id: 'a9', title: 'In test', status: 'in_test' },
    { id: 'a10', title: 'Accept?', status: 'needs_acceptance_clarification' },
    { id: 'a11', title: 'Pend deploy', status: 'pending_deploy' },
    { id: 'a12', title: 'Deploying', status: 'deploying' },
    { id: 'a13', title: 'Done', status: 'delivered' },
    { id: 'a14', title: 'Gone', status: 'cancelled' },
  ];

  await ok('STATUS_GROUPS has five groups: four fixed covering all 14 statuses once, plus the Other catch-all', () => {
    assert.deepEqual(STATUS_GROUPS.map((g) => g.key),
      ['working', 'waiting', 'needs_attention', 'done', 'other']);
    assert.deepEqual(STATUS_GROUPS.map((g) => g.label),
      ['Working', 'Waiting', 'Needs attention', 'Done', 'Other']);
    const covered = STATUS_GROUPS.flatMap((g) => g.statuses);
    assert.equal(covered.length, 14);
    assert.equal(new Set(covered).size, 14);
    assert.deepEqual([...covered].sort(), Object.keys(STATUS_LABELS).sort());
    assert.deepEqual(STATUS_GROUPS[0].statuses,
      ['decomposing', 'in_dev', 'in_review', 'in_test', 'deploying']);
    assert.deepEqual(STATUS_GROUPS[1].statuses,
      ['requirement', 'pending_dev', 'pending_review', 'pending_test', 'pending_deploy']);
    assert.deepEqual(STATUS_GROUPS[2].statuses,
      ['needs_clarification', 'needs_acceptance_clarification']);
    assert.deepEqual(STATUS_GROUPS[3].statuses, ['delivered', 'cancelled']);
    // The 'Other' entry has no fixed statuses and is the catch-all
    // (ticket 9a0c1efe); the four fixed groups still cover the 14
    // built-in statuses exactly once.
    const other = STATUS_GROUPS[4];
    assert.equal(other.key, 'other');
    assert.equal(other.label, 'Other');
    assert.deepEqual(other.statuses, []);
    assert.equal(other.catchAll, true);
    assert.equal(STATUS_GROUPS.filter((g) => g.catchAll).length, 1);
    const fixedCovered = STATUS_GROUPS.filter((g) => !g.catchAll).flatMap((g) => g.statuses);
    assert.equal(fixedCovered.length, 14);
    assert.equal(new Set(fixedCovered).size, 14);
  });

  await ok('SHORT_STATUS_LABELS shortens only the two long labels', () => {
    assert.equal(SHORT_STATUS_LABELS.needs_clarification, 'Needs info');
    assert.equal(SHORT_STATUS_LABELS.needs_acceptance_clarification, 'Acceptance?');
    for (const [code, label] of Object.entries(STATUS_LABELS)) {
      if (code === 'needs_clarification' || code === 'needs_acceptance_clarification') continue;
      assert.equal(SHORT_STATUS_LABELS[code], label, `${code} must keep its full label`);
    }
    assert.equal(shortStatusLabel('needs_clarification'), 'Needs info');
    assert.equal(shortStatusLabel('in_dev'), 'In dev');
    assert.equal(shortStatusLabel('nope'), 'nope');
  });

  await ok('group filter keeps one group; All and unknown groups keep every row', () => {
    assert.deepEqual(filterTicketsByStatusGroup(allStatuses, 'all').map((t) => t.id),
      allStatuses.map((t) => t.id));
    assert.deepEqual(filterTicketsByStatusGroup(allStatuses, 'working').map((t) => t.id),
      ['a2', 'a5', 'a7', 'a9', 'a12']);
    assert.deepEqual(filterTicketsByStatusGroup(allStatuses, 'waiting').map((t) => t.id),
      ['a1', 'a4', 'a6', 'a8', 'a11']);
    assert.deepEqual(filterTicketsByStatusGroup(allStatuses, 'needs_attention').map((t) => t.id),
      ['a3', 'a10']);
    assert.deepEqual(filterTicketsByStatusGroup(allStatuses, 'done').map((t) => t.id),
      ['a13', 'a14']);
    assert.deepEqual(filterTicketsByStatusGroup(allStatuses, 'nope').map((t) => t.id),
      allStatuses.map((t) => t.id));
  });

  await ok('group counts count the searched set and sum to the total', () => {
    const counts = countTicketsByStatusGroup(allStatuses);
    assert.equal(counts.all, 14);
    assert.equal(counts.working, 5);
    assert.equal(counts.waiting, 5);
    assert.equal(counts.needs_attention, 2);
    assert.equal(counts.done, 2);
    assert.equal(counts.other, 0);
    // Counts follow the search: 'pend' leaves one Waiting row per
    // pending status (dev, review, test, deploy) and nothing else.
    const searched = countTicketsByStatusGroup(filterTicketsByTitle(allStatuses, 'pend'));
    assert.equal(searched.all, 4);
    assert.equal(searched.working, 0);
    assert.equal(searched.waiting, 4);
    assert.equal(searched.needs_attention, 0);
    assert.equal(searched.done, 0);
  });

  await ok('groupTicketsByStatus partitions rows into the five groups in order', () => {
    const grouped = groupTicketsByStatus(allStatuses);
    assert.deepEqual(grouped.map((g) => g.group.key),
      ['working', 'waiting', 'needs_attention', 'done', 'other']);
    assert.deepEqual(grouped[0].rows.map((t) => t.id), ['a2', 'a5', 'a7', 'a9', 'a12']);
    assert.deepEqual(grouped[3].rows.map((t) => t.id), ['a13', 'a14']);
    assert.deepEqual(grouped[4].rows.map((t) => t.id), []);
    const empty = groupTicketsByStatus([]);
    assert.equal(empty.length, 5);
    assert.ok(empty.every((g) => g.rows.length === 0));
  });

  // 'Other' catch-all (ticket 9a0c1efe): every status no fixed group
  // lists — the Prototype flow states and every custom workflow
  // state (the seven YouTube states, the Taobao product-design
  // states) — must land in 'Other', never vanish.
  const unlistedStatuses = [
    { id: 'u1', title: 'Proto req', status: 'user_requirement' },
    { id: 'u2', title: 'Proto plan', status: 'feature_planning' },
    { id: 'u3', title: 'Proto spec', status: 'spec_generation' },
    { id: 'u4', title: 'Proto pad', status: 'padding_review' },
    { id: 'u5', title: 'Proto clarify', status: 'require_clarify' },
    { id: 'u6', title: 'YT topic', status: 'topic_selection' },
    { id: 'u7', title: 'YT script', status: 'script' },
    { id: 'u8', title: 'YT video', status: 'video_production' },
    { id: 'u9', title: 'YT review', status: 'review' },
    { id: 'u10', title: 'YT thumb', status: 'thumbnail_title' },
    { id: 'u11', title: 'YT upload', status: 'upload' },
    { id: 'u12', title: 'YT published', status: 'published' },
    { id: 'u13', title: 'Taobao content', status: 'generate_product_content' },
    { id: 'u14', title: 'Taobao video', status: 'produce_product_video' },
    { id: 'u15', title: 'Taobao done', status: 'done' },
  ];

  await ok("Other catch-all (ticket 9a0c1efe): unlisted states land in Other, every ticket in exactly one group", () => {
    const mixed = [...allStatuses, ...unlistedStatuses];
    const grouped = groupTicketsByStatus(mixed);
    assert.deepEqual(grouped.map((g) => g.group.key),
      ['working', 'waiting', 'needs_attention', 'done', 'other']);
    const other = grouped.find((g) => g.group.key === 'other');
    assert.deepEqual(other.rows.map((t) => t.id), unlistedStatuses.map((t) => t.id));
    // Partition: every ticket in exactly one group, none dropped.
    const seen = grouped.flatMap((g) => g.rows.map((t) => t.id));
    assert.equal(seen.length, mixed.length);
    assert.equal(new Set(seen).size, mixed.length);
    assert.deepEqual([...seen].sort(), mixed.map((t) => t.id).sort());
  });

  await ok("Other catch-all (ticket 9a0c1efe): group counts sum to all, including in a searched set", () => {
    const mixed = [...allStatuses, ...unlistedStatuses];
    const counts = countTicketsByStatusGroup(mixed);
    assert.equal(counts.all, 29);
    assert.equal(counts.working, 5);
    assert.equal(counts.waiting, 5);
    assert.equal(counts.needs_attention, 2);
    assert.equal(counts.done, 2);
    assert.equal(counts.other, 15);
    assert.equal(counts.working + counts.waiting + counts.needs_attention + counts.done + counts.other, counts.all);
    // Counts follow the search: 'YT' leaves the seven YouTube rows,
    // all of them in Other.
    const searched = countTicketsByStatusGroup(filterTicketsByTitle(mixed, 'YT'));
    assert.equal(searched.all, 7);
    assert.equal(searched.other, 7);
    assert.equal(searched.working, 0);
    assert.equal(searched.waiting, 0);
    assert.equal(searched.needs_attention, 0);
    assert.equal(searched.done, 0);
    assert.equal(searched.working + searched.waiting + searched.needs_attention + searched.done + searched.other, searched.all);
  });

  await ok("Other catch-all (ticket 9a0c1efe): filter by Other returns exactly the unlisted tickets", () => {
    const mixed = [...allStatuses, ...unlistedStatuses];
    assert.deepEqual(filterTicketsByStatusGroup(mixed, 'other').map((t) => t.id),
      unlistedStatuses.map((t) => t.id));
    assert.deepEqual(filterTicketsByStatusGroup(mixed, 'all').map((t) => t.id),
      mixed.map((t) => t.id));
    assert.deepEqual(filterTicketsByStatusGroup(mixed, 'nope').map((t) => t.id),
      mixed.map((t) => t.id));
    // The fixed groups are unchanged on the mixed set.
    assert.deepEqual(filterTicketsByStatusGroup(mixed, 'working').map((t) => t.id),
      ['a2', 'a5', 'a7', 'a9', 'a12']);
    assert.deepEqual(filterTicketsByStatusGroup(mixed, 'done').map((t) => t.id),
      ['a13', 'a14']);
    // With no unlisted ticket, the Other filter is empty.
    assert.deepEqual(filterTicketsByStatusGroup(allStatuses, 'other'), []);
  });

  // Group-by-project (ticket 76c05e65): one group per project,
  // headed by the project name. The project ids are deliberately
  // out of alphabetical order relative to their names, so the test
  // proves the order is by name, not by id or insertion.
  const projectNames = { 'p-a': 'Atlas', 'p-r': 'Relay', 'p-z': 'Zebra' };
  const projectName = (id) => {
    assert.ok(id, 'projectName must never be called with a null id');
    return projectNames[id];
  };
  const byProject = [
    { id: 'b1', title: 'Relay work', status: 'in_dev', project_id: 'p-r' },
    { id: 'b2', title: 'Atlas work', status: 'pending_dev', project_id: 'p-a' },
    { id: 'b3', title: 'Zebra work', status: 'delivered', project_id: 'p-z' },
    { id: 'b4', title: 'More Relay', status: 'in_review', project_id: 'p-r' },
    { id: 'b5', title: 'No project', status: 'requirement', project_id: null },
    { id: 'b6', title: 'Also none', status: 'cancelled', project_id: null },
  ];

  await ok('groupTicketsByProject (ticket 76c05e65): one group per project, alphabetical, Uncategorized last, no drops', () => {
    const grouped = groupTicketsByProject(byProject, projectName);
    assert.deepEqual(grouped.map((g) => g.group.key), ['p-a', 'p-r', 'p-z', 'uncategorized']);
    assert.deepEqual(grouped.map((g) => g.group.label), ['Atlas', 'Relay', 'Zebra', 'Uncategorized']);
    assert.deepEqual(grouped[0].rows.map((t) => t.id), ['b2']);
    assert.deepEqual(grouped[1].rows.map((t) => t.id), ['b1', 'b4']);
    assert.deepEqual(grouped[2].rows.map((t) => t.id), ['b3']);
    assert.deepEqual(grouped[3].rows.map((t) => t.id), ['b5', 'b6']);
    // The group shape matches groupTicketsByStatus so the grouped
    // render can use the same code path.
    assert.deepEqual(grouped[0].group.statuses, []);
    // Partition: every ticket in exactly one group, none dropped —
    // the 9a0c1efe lesson.
    const seen = grouped.flatMap((g) => g.rows.map((t) => t.id));
    assert.equal(seen.length, byProject.length);
    assert.equal(new Set(seen).size, byProject.length);
    assert.deepEqual([...seen].sort(), byProject.map((t) => t.id).sort());
  });

  await ok('groupTicketsByProject (ticket 76c05e65): empty input returns no groups; it groups a searched/filtered set', () => {
    assert.deepEqual(groupTicketsByProject([], projectName), []);
    // The search and the status-group filter compose before the
    // grouping: the helper takes the already-filtered tickets.
    const searched = groupTicketsByProject(filterTicketsByTitle(byProject, 'relay'), projectName);
    assert.deepEqual(searched.map((g) => g.group.key), ['p-r']);
    assert.deepEqual(searched[0].rows.map((t) => t.id), ['b1', 'b4']);
    const waiting = groupTicketsByProject(filterTicketsByStatusGroup(byProject, 'waiting'), projectName);
    assert.deepEqual(waiting.map((g) => g.group.key), ['p-a', 'uncategorized']);
    assert.deepEqual(waiting.flatMap((g) => g.rows.map((t) => t.id)), ['b2', 'b5']);
  });

  await ok('group-by-project (ticket 76c05e65): TicketList switches between status and project grouping', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/TicketList.tsx'), 'utf8');
    // The mode selector sits next to the toggle, labelled "Group by",
    // options Status / Project; the toggle is labelled "Group" and keeps its meaning.
    assert.ok(!src.includes('Group by status'), 'the old checkbox label is gone');
    assert.ok(/\/>\s*Group\s*<\/label>/.test(src), 'the checkbox is labelled Group');
    assert.ok(src.includes('aria-label="Group by"'), 'the mode selector is labelled Group by');
    assert.ok(src.includes('<option value="status">Status</option>'));
    assert.ok(src.includes('<option value="project">Project</option>'));
    // The grouped computation is mode-dependent: project mode groups
    // the visible (searched/filtered) tickets by project, status mode
    // keeps the current behavior.
    assert.ok(src.includes("groupTicketsByProject(visibleTickets, projectName)"));
    assert.ok(src.includes("groupMode === 'project'"));
    assert.ok(src.includes('groupTicketsByStatus(visibleTickets)'));
    // The grouped render is shared: project groups use the same
    // header + rows + collapse as the status groups, keyed by the
    // project id, which cannot collide with the status group keys.
    assert.ok(src.includes('groupedTickets.map(({ group, rows })'));
    assert.ok(src.includes('collapsedGroups[group.key]'));
    // The mode state defaults to status.
    assert.ok(src.includes("useState<'status' | 'project'>('status')"));
    // The selector styling exists.
    const css = fs.readFileSync(path.join(__dirname, '../src/index.css'), 'utf8');
    assert.ok(css.includes('.tickets-group-mode'));
  });

  await ok('the component renders the redesign: toolbar, counts, next step everywhere, stalled dot', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/TicketList.tsx'), 'utf8');
    assert.ok(src.includes('tickets-toolbar'));
    assert.ok(src.includes('tickets-search'));
    assert.ok(src.includes('tickets-density'));
    assert.ok(src.includes('tickets-project-chip'));
    assert.ok(src.includes('<span className="count">'));
    assert.ok(src.includes("claimable' && counts.claimable > 0"));
    assert.ok(src.includes('Next step for you'));
    assert.ok(src.includes('ticket-id'));
    assert.ok(src.includes('userName('));
    // The assignee shows the display name, not the username (review
    // return, ticket 7da410a5): userName delegates to the shared
    // resolver the ticket detail uses.
    assert.ok(src.includes('resolveUserName(users, id)'));
    assert.ok(src.includes('resolveUserName,'));
    assert.ok(!src.includes('found.username'));
    assert.ok(src.includes('stalled-dot'));
    assert.ok(src.includes('ticket-card-assignee'));
    assert.ok(src.includes("ticket-compact'"));
    assert.ok(src.includes('No tickets match this search.'));
    // The Next-step column is no longer gated on the Claimable tab,
    // and the old project header is gone (the chip replaced it).
    assert.ok(!src.includes("tab === 'claimable' &&"));
    assert.ok(!src.includes('TicketProjectHeader'));
  });

  await ok('App loads all tickets plus the queue and passes them to the list', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/App.tsx'), 'utf8');
    assert.ok(src.includes('queueTickets'));
    assert.ok(src.includes('api.listTickets(undefined, projectId)'));
    assert.ok(src.includes('api.getQueue(projectId)'));
    assert.ok(src.includes('queueTickets={queueTickets}'));
    assert.ok(src.includes('users={detailUsers}'));
    assert.ok(!src.includes('loadTickets(tab)'));
  });

  await ok('styles cover the toolbar, claimable tab, stalled dot, density and cards', () => {
    const css = fs.readFileSync(path.join(__dirname, '../src/index.css'), 'utf8');
    assert.ok(css.includes('.tickets-toolbar'));
    assert.ok(css.includes('.tickets-search'));
    assert.ok(css.includes('.tickets-density'));
    assert.ok(css.includes('.tickets-project-chip'));
    assert.ok(css.includes('.tabs button.claimable'));
    assert.ok(css.includes('.ticket-id'));
    assert.ok(css.includes('.stalled-dot'));
    assert.ok(css.includes('.card.ticket-compact'));
    assert.ok(css.includes('.ticket-card-assignee'));
  });

  await ok('task progress (ticket 0ae37c3b): n/m on rows with Tasks, nothing without', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/TicketList.tsx'), 'utf8');
    assert.ok(src.includes('taskProgress(t)'), 'the list must render a task progress element per row');
    assert.ok(src.includes("`${completed} of ${total} tasks completed`"), 'the progress must carry the full text as a title attribute');
    assert.ok(src.includes('{completed}/{total}'), 'the progress must render as n/m');
    assert.ok(src.includes('if (total <= 0) return null;'), 'tickets without Tasks must show nothing extra');
    assert.ok(src.includes('t.task_total'), 'the progress must come from the list payload task_total');
    assert.ok(src.includes('t.task_completed'), 'the progress must come from the list payload task_completed');
    // Same position on desktop rows and mobile cards.
    assert.ok(src.includes('{taskProgress(t)}'), 'both the table row and the mobile card must show it');
  });

  await ok('ALL-tab redesign (ticket 506116ea): chips, group-by, expandable rows', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/TicketList.tsx'), 'utf8');
    // Chips: ALL-tab only, one chip per group plus All, counts from
    // the searched set; tapping a chip filters and scrolls to the top.
    assert.ok(src.includes('tickets-chips'));
    assert.ok(src.includes('Filter by status group'));
    assert.ok(src.includes('STATUS_GROUPS.map'));
    assert.ok(src.includes('countTicketsByStatusGroup(tabTickets)'));
    assert.ok(src.includes('filterTicketsByStatusGroup(tabTickets, groupFilter)'));
    assert.ok(src.includes("window.scrollTo({ top: 0, behavior: 'smooth' })"));
    assert.ok(src.includes("groupFilter === 'all' ? 'chip active' : 'chip'"));
    // Group-by: default on, toggle + result count in the toolbar,
    // per-group collapse, headers in workflow order on both views.
    assert.ok(src.includes("useState(true)"), 'group-by must default on');
    assert.ok(src.includes('tickets-group-toggle'));
    assert.ok(!src.includes('Group by status'), 'the old checkbox label is gone');
    assert.ok(/\/>\s*Group\s*<\/label>/.test(src), 'the checkbox is labelled Group');
    assert.ok(src.includes('tickets-result-count'));
    assert.ok(src.includes('groupTicketsByStatus(visibleTickets)'));
    assert.ok(src.includes('ticket-group-head'));
    assert.ok(src.includes('ticket-group-head-row'));
    assert.ok(src.includes('colSpan={6}'));
    // Mobile rows: 2-line collapsed rows, short labels, tap to expand
    // to the full card; the expanded card still opens the detail.
    assert.ok(src.includes('ticket-row-main'));
    assert.ok(src.includes('ticket-row-line1'));
    assert.ok(src.includes('ticket-row-line2'));
    assert.ok(src.includes('ticket-row-status'));
    assert.ok(src.includes('shortStatusLabel(t.status)'));
    assert.ok(src.includes('statusColor(t.status, { isTerminal: isTerminalTicket(t, workflowFor(t)) })'),
      'the mobile status dot is terminal-aware (ticket e54fb591)');
    assert.ok(src.includes('ticket-card-detail'));
    assert.ok(src.includes('stopPropagation()'), 'the expand toggle must not open the detail');
    assert.ok(src.includes('onClick={expanded ? () => onSelectTicket(t.id) : undefined}'));
    assert.ok(src.includes('aria-expanded={expanded}'));
    // The full label stays in the title attribute and the expanded row.
    assert.ok(src.includes('title={labelFor(t, t.status)}'));
    // Switching tabs clears the ALL-only filter and the expanded row;
    // chips + grouping never render on other tabs.
    assert.ok(src.includes('changeTab'));
    assert.ok(src.includes("isAllTab && groupBy"));
    assert.ok(src.includes('No tickets in this group match'));
  });

  await ok('ALL-tab redesign styles (ticket 506116ea): sticky toolbar, chips, group headers, rows', () => {
    const css = fs.readFileSync(path.join(__dirname, '../src/index.css'), 'utf8');
    const rule = (selector) => {
      const m = css.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`, 's'));
      assert.ok(m, `${selector} rule not found in src/index.css`);
      return m[1];
    };
    // Sticky toolbar: sticks at the viewport top; the title bar is not
    // sticky, so it scrolls away first and the toolbar never overlaps it.
    const toolbar = rule('.tickets-toolbar');
    assert.ok(toolbar.includes('position: sticky'), 'toolbar must be sticky');
    assert.ok(toolbar.includes('top: 0'), 'toolbar must stick at the viewport top');
    assert.ok(toolbar.includes('background: var(--card-bg)'), 'toolbar needs its own background');
    // Chips: one horizontally scrollable row, never wraps.
    const chips = rule('.tickets-chips');
    assert.ok(chips.includes('overflow-x: auto'), 'chip row must scroll horizontally');
    assert.ok(chips.includes('flex-wrap: nowrap'), 'chip row must never wrap');
    assert.ok(css.includes('.tickets-group-row'));
    assert.ok(css.includes('.tickets-group-toggle'));
    assert.ok(css.includes('.ticket-group-head'));
    assert.ok(css.includes('.ticket-group-head-row'));
    // Mobile rows: 2 lines in Comfortable, 1 line in Compact.
    assert.ok(css.includes('.ticket-row-main'));
    assert.ok(css.includes('.ticket-row-line1'));
    assert.ok(css.includes('.ticket-row-line2'));
    assert.ok(css.includes('.ticket-row-status'));
    assert.ok(css.includes('.ticket-card-detail'));
    assert.ok(css.includes('.card.ticket-compact .ticket-row-line2'),
      'Compact must hide the second line');
    assert.ok(css.includes('.card.ticket-compact .ticket-row-status'),
      'Compact must hide the short label');
    // The 10-tab row wraps to 2–3 lines on iPhone (spec §3.1: that
    // wrapped row is itself part of the scroll problem), so on mobile
    // it scrolls horizontally instead of wrapping; labels, counts and
    // behaviour are unchanged.
    assert.ok(css.includes('.tickets-toolbar + .tabs'));
    const tabs = css.match(/\.tickets-toolbar \+ \.tabs\s*\{([^}]*)\}/s);
    assert.ok(tabs, 'mobile tabs rule not found');
    assert.ok(tabs[1].includes('flex-wrap: nowrap'), 'mobile tab row must not wrap');
    assert.ok(tabs[1].includes('overflow-x: auto'), 'mobile tab row must scroll horizontally');
    assert.ok(css.includes('.ticket-card:not(.expanded)'),
      'collapsed rows use tighter padding so more fit on the first screen');
  });

  await ok('roleForState returns the role of the first outgoing transition from a state (ticket c1ff08e3)', async () => {
    const meta = [
      { from: 'requirement', to: 'decomposing', role: 'leader', requires_reason: false, requires_handoff: false, kind: 'forward', self_check: false },
      { from: 'pending_dev', to: 'in_dev', role: 'engineer', requires_reason: false, requires_handoff: false, kind: 'pickup', self_check: false },
      { from: 'in_dev', to: 'pending_review', role: 'engineer', requires_reason: false, requires_handoff: true, kind: 'forward', self_check: false },
      { from: 'in_review', to: 'pending_test', role: 'reviewer', requires_reason: false, requires_handoff: false, kind: 'forward', self_check: true },
    ];
    assert.equal(roleForState(meta, 'requirement'), 'leader');
    assert.equal(roleForState(meta, 'pending_dev'), 'engineer');
    assert.equal(roleForState(meta, 'in_review'), 'reviewer');
    assert.equal(roleForState(meta, 'delivered'), null);
    assert.equal(roleForState([], 'in_dev'), null);
  });

  await ok('isClarificationState is true only for states reached by clarify alone (ticket c1ff08e3)', async () => {
    const meta = [
      { from: 'decomposing', to: 'needs_clarification', role: 'leader', requires_reason: true, requires_handoff: false, kind: 'clarify', self_check: false },
      { from: 'needs_clarification', to: 'decomposing', role: 'pm', requires_reason: true, requires_handoff: false, kind: 'clarify', self_check: false },
      { from: 'in_test', to: 'needs_acceptance_clarification', role: 'tester', requires_reason: true, requires_handoff: false, kind: 'clarify', self_check: false },
      { from: 'needs_acceptance_clarification', to: 'in_test', role: 'pm', requires_reason: true, requires_handoff: false, kind: 'clarify', self_check: false },
      { from: 'requirement', to: 'decomposing', role: 'leader', requires_reason: false, requires_handoff: false, kind: 'forward', self_check: false },
    ];
    assert.equal(isClarificationState(meta, 'needs_clarification'), true);
    assert.equal(isClarificationState(meta, 'needs_acceptance_clarification'), true);
    assert.equal(isClarificationState(meta, 'decomposing'), false);
    assert.equal(isClarificationState(meta, 'requirement'), false);
    // A state reached by a clarify and by another kind is not a
    // clarification state: it can still move on its own.
    const mixed = [
      ...meta,
      { from: 'in_test', to: 'needs_clarification', role: 'tester', requires_reason: false, requires_handoff: false, kind: 'forward', self_check: false },
    ];
    assert.equal(isClarificationState(mixed, 'needs_clarification'), false);
  });

  await ok('the Workspace filter keeps one Workspace, legacy only, or everything (ticket 119cbdf3)', () => {
    const rows = [
      { id: 'a', workspace_id: 'ws-default' },
      { id: 'b', workspace_id: 'ws-joiner' },
      { id: 'c', workspace_id: null },
      { id: 'd' },
    ];
    assert.deepEqual(filterTicketsByWorkspace(rows, null).map((t) => t.id), ['a', 'b', 'c', 'd'],
      'no filter is the default experience');
    assert.deepEqual(filterTicketsByWorkspace(rows, 'all').map((t) => t.id), ['a', 'b', 'c', 'd']);
    assert.deepEqual(filterTicketsByWorkspace(rows, 'ws-joiner').map((t) => t.id), ['b']);
    assert.deepEqual(filterTicketsByWorkspace(rows, 'legacy').map((t) => t.id), ['c', 'd'],
      'legacy keeps NULL-workspace rows, including older payloads without the field');
    assert.deepEqual(filterTicketsByWorkspace(rows, 'ws-unknown'), []);
  });

  await ok('one Done colour: terminal states green, cancelled grey, active unchanged (ticket e54fb591)', () => {
    // Every non-cancelled terminal state takes the delivered green,
    // whatever its code.
    for (const code of ['published', 'feedback', 'done', 'delivered', 'reported']) {
      assert.equal(statusColor(code, { isTerminal: true }), '#1d6b3c', `${code} terminal is Done green`);
    }
    // Cancelled stays grey even though it is terminal.
    assert.equal(statusColor('cancelled', { isTerminal: true }), '#9aa7b1');
    assert.equal(statusColor('cancelled'), '#9aa7b1');
    // The terminal flag beats the table colour for a reused code:
    // in_dev is teal while active, green when a workflow ends there.
    assert.equal(statusColor('in_dev'), '#0e7c7b');
    assert.equal(statusColor('in_dev', { isTerminal: true }), '#1d6b3c');
    // Active custom states keep their deterministic hash colour, and
    // the same code without the terminal flag is not Done green by
    // name alone.
    const activeCustom = statusColor('scanning');
    assert.equal(statusColor('scanning', { isTerminal: false }), activeCustom);
    assert.equal(statusColor('published'), statusColor('published', { isTerminal: false }));
    // Built-in active colours unchanged.
    assert.equal(statusColor('pending_dev'), '#2b6cb0');
    assert.equal(statusColor('needs_clarification'), '#b7791f');
    assert.equal(statusColor('delivered'), '#1d6b3c');
    // Reverse (review return): a state named delivered that is
    // active in its pinned definition must not wear the Done green
    // or the cancelled grey — it takes a hash colour.
    const activeDelivered = statusColor('delivered', { isTerminal: false });
    assert.notEqual(activeDelivered, '#1d6b3c');
    assert.notEqual(activeDelivered, '#9aa7b1');
  });

  await ok('badge class: done-terminal shares delivered styling, label untouched (ticket e54fb591)', () => {
    assert.equal(statusBadgeClass('published', true), 'badge published done-terminal');
    assert.equal(statusBadgeClass('feedback', true), 'badge feedback done-terminal');
    assert.equal(statusBadgeClass('done', true), 'badge done done-terminal');
    assert.equal(statusBadgeClass('cancelled', true), 'badge cancelled');
    assert.equal(statusBadgeClass('in_dev', false), 'badge in_dev');
    // Reverse (review return): active delivered drops the code class
    // so the badge does not take the .badge.delivered Done tint.
    assert.equal(statusBadgeClass('delivered', false), 'badge');
    assert.equal(statusBadgeClass('delivered', true), 'badge delivered done-terminal');
    assert.equal(statusBadgeClass('scanning'), 'badge scanning');
    // The CSS rule is shared with .badge.delivered, so the tint (and
    // its dark-theme variables) is identical by construction.
    const css = fs.readFileSync(path.join(__dirname, '../src/index.css'), 'utf8');
    assert.ok(css.includes('.badge.delivered, .badge.done-terminal { background: var(--tint-green-bg); color: var(--tint-green-text); }'),
      'done-terminal badge shares the delivered tint rule');
    // List badges (desktop + expanded mobile) use the helper with the
    // ticket terminal flag; the label still comes from labelFor.
    const src = fs.readFileSync(path.join(__dirname, '../src/TicketList.tsx'), 'utf8');
    assert.equal(src.split('statusBadgeClass(t.status, isTerminalTicket(t, workflowFor(t)))').length - 1, 2,
      'both list badge sites are terminal-aware');
    assert.ok(src.includes('{labelFor(t, t.status)}'), 'badge label keeps the status name');
  });

  await ok('26fed9ef: All Tickets dropdown labels oversight scope; creation/detail offer no refused actions', () => {
    const list = fs.readFileSync(path.join(__dirname, '../src/TicketList.tsx'), 'utf8');
    assert.ok(list.includes("workspaces.some((w) => w.is_member === false) ? 'All Workspaces' : 'All my Workspaces'"),
      'dropdown label reflects admin-session oversight scope');
    assert.ok(list.includes('w.is_member === false'), 'non-member Workspaces detected from the API flag');
    assert.ok(list.includes('(read-only)'), 'partner options are marked read-only');
    const form = fs.readFileSync(path.join(__dirname, '../src/NewTicketForm.tsx'), 'utf8');
    assert.ok(form.includes('w.is_member !== false'),
      'creation picker never offers a non-member Workspace');
    const app = fs.readFileSync(path.join(__dirname, '../src/App.tsx'), 'utf8');
    assert.ok(app.includes('detailReadOnly'), 'detail view computes read-only oversight state');
    assert.ok(app.includes('isPm={isPm && !detailReadOnly}'),
      'assign-project section hidden for non-member detail');
    assert.ok(app.includes('w.is_member !== false'),
      'creation Workspace resolution ignores oversight rows');
  });

  await ok('cddf3316: read-only oversight detail hides task write controls, list stays readable', () => {
    const app = fs.readFileSync(path.join(__dirname, '../src/App.tsx'), 'utf8');
    assert.ok(app.includes('detailReadOnly={detailReadOnly}'),
      'App passes detailReadOnly into TicketDetail (single source of truth)');
    const detail = fs.readFileSync(path.join(__dirname, '../src/TicketDetail.tsx'), 'utf8');
    assert.ok(detail.includes('detailReadOnly: boolean;'), 'TicketDetail declares the prop');
    assert.ok(detail.includes('const canEditTasks = isLeader && !detailReadOnly;'),
      'task create/edit/delete require membership, not just leader role');
    assert.ok(detail.includes("const canChangeTaskStatus = !detailReadOnly && (isLeader || user.roles.includes('engineer'));"),
      'task status dropdown hidden in read-only oversight');
    // Every task write control renders behind canEditTasks: the edit
    // form, Edit/Delete buttons and the Add task form.
    assert.equal(detail.split('{canEditTasks && (').length - 1, 2,
      'Edit/Delete and Add task form gated on canEditTasks');
    assert.ok(detail.includes('{editingId === task.id && canEditTasks ? ('),
      'title edit form gated on canEditTasks');
    assert.ok(!detail.includes('{isLeader && ('), 'no ungated leader-only task control remains');
    // The list itself is ungated: heading, empty state, titles and
    // plain status text render for oversight readers too.
    assert.ok(detail.includes('<h3 className="section">Tasks</h3>'), 'tasks heading always renders');
    assert.ok(detail.includes('No tasks yet.'), 'empty state always renders');
    assert.ok(detail.includes('<span className="task-title">{task.title}</span>'),
      'task titles readable without write controls');
    assert.ok(detail.includes('<span className="muted">{task.status}</span>'),
      'task status readable as text when the dropdown is hidden');
  });

  console.log(`\n${passed} tickets list redesign tests passed.`);
})();
